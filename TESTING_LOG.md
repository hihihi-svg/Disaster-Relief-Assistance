# ReliefX — Testing & Verification Log

All results recorded below were **genuinely executed** against the live local MySQL 8 database (`reliefx_db`) and external APIs (HDX CKAN API, Overpass mirrors). No results were mocked or fabricated.

---

## 1. Automated Test Suite (`npm test`)

**Command:** `npm test` (executed with local MySQL network access)  
**Result:** **50 / 50 PASSED (0 failed)** across all 6 test suites.

| Test Suite | Status | Coverage Summary |
| :--- | :---: | :--- |
| `tests/disaster_operations.test.js` | **PASS** | All 14 Section 11 scenarios: (1) HDX/external ingestion normalization & `data_import_runs`, (2) SHA-256 deduplication without overwriting admin verification, (3) Manual CSV/JSON import with RFC-4180 quoting, (4) Env-gated ReliefWeb v2 / data.gov.in / NDEM non-scraping refusal, (5) Historical (>90 days) classification & override guard, (6) Verified-only operation creation guard & population source-note guard, (7) Request-to-operation linking, (8) ACID inventory allocation (`COMMIT`, insufficient-stock `ROLLBACK`, cancellation stock restoration), (9) Volunteer assignment to operation, (10) Delivery confirmation auto-completing linked request, (11) OSM Overpass fallback & manual OSM JSON/GeoJSON/CSV import with ODbL attribution, (12) Straight-line Haversine nearby facility search with non-road disclaimer, (13) Safe facility promotion to `hospitals`/`shelters` without inventing capacities, (14) Admin RBAC enforcement (`Victim` → `403`, anonymous JSON → `401`, anonymous browser nav → `302`). |
| `tests/modules.test.js` | **PASS** | Organizations, Vehicles, Hospitals, Shelters CRUD & persistence. |
| `tests/phase2_operational.test.js` | **PASS** | Volunteer assignments, ACID direct allocations, Inventory, Donations, Relief Centers, KPIs & status history. |
| `tests/phase2_workflows.test.js` | **PASS** | Volunteer Portal task updates, ACID Vehicle Dispatch workflow, Password Reset token lifecycle. |
| `tests/security.test.js` | **PASS** | Auth, `bcrypt`, RBAC, BOLA protection, input validation. |
| `tests/workflow.test.js` | **PASS** | Core public request submission and end-to-end user workflow. |

---

## 2. Live 10-Step Final Acceptance Scenario

**Command:** `node scripts/run_acceptance_scenario.js`  
**Result:** **10 / 10 STEPS PASSED** against live MySQL `reliefx_db` and live HDX CKAN API.

| Step | Operation | Verified Outcome | Data Provenance |
| :---: | :--- | :--- | :--- |
| **1** | Live Disaster Ingestion (HDX CKAN API) | `HTTP 200` · `Run #1` · Fetched: `5`, Inserted: `5`, Duplicates: `0`. Selected `event_id: 5` — **"India Floods: Flood Proxy Map, Sep 2019"** (`HDX (Earth Observatory of Singapore)`, License: `CC BY`, URL: `https://data.humdata.org/dataset/eos-rs-india-floods-sep-2019`, Classified: `Historical`). | **Real External Data** (live HDX API) |
| **2** | Admin Verification (Historical Override) | `HTTP 200` · Status updated to `Verified Operational` with explicit academic historical exercise override note and admin exercise coordinates. | **Admin-Entered / Exercise Override** |
| **3** | Create Relief Operation | `HTTP 201` · Created `operation_id: 1` anchored to verified `event_id: 5`. | **Admin-Entered Operational Data** |
| **4** | Link Emergency Aid Request | `HTTP 200` · Linked `request_id: 17` to `operation_id: 1`. | **Simulated / Demo Request** |
| **5** | Facility Discovery & Nearby Search | Live Overpass returned upstream 502 (logged cleanly in `data_import_runs`) → documented manual OSM export imported **`Victoria Hospital (OSM Way 245849830)`** (`ext_facility_id: 1`, ODbL attribution, capacity left `0`/unverified) → Haversine nearby search located it at **`2.43 km` straight-line** (explicitly labeled non-road distance). | **Real External OSM Metadata** (manual fallback) |
| **6** | ACID Inventory Allocation | `HTTP 201` · Created `Allocation #1` under InnoDB `SELECT ... FOR UPDATE`; stock deducted **`500 → 498`**. | **Admin-Entered Inventory (ACID)** |
| **7** | Volunteer Assignment | Operation-Volunteer `HTTP 201` · Request-Volunteer `HTTP 201`. | **Admin-Entered Operational Data** |
| **8** | ACID Vehicle Dispatch | `HTTP 201` · Created `Dispatch #2` with `operation_id: 1` auto-propagated; vehicle marked `in-use`. | **Admin-Entered Operational Data (ACID)** |
| **9** | Delivery Confirmation | Dispatch `HTTP 200` (vehicle freed to `available`) · Allocation `HTTP 200` (`request_id: 17` transitioned to `Completed`). | **Admin-Entered Operational Data** |
| **10** | Operation Closure & Cleanup | `HTTP 200` · Final Status: `Closed` · Linked Reqs: `1` · Allocations: `1` · Volunteers: `1` · Dispatches: `1` · Audit Logs: `5`. Test stock (`500`) and volunteer status (`Active`) cleanly restored after scenario completion. | **Audited Operational Lifecycle** |

---

## 3. Database Migration Verification

- `node database/run_migration.js database/migrations/005_disaster_ingestion_and_operations.sql` — **17/17 SQL statements succeeded**.
- `node database/run_migration.js database/migrations/006_external_facilities_and_geo.sql` — **17/17 SQL statements succeeded**.
- Verified total live tables in `reliefx_db`: **24 InnoDB tables** (17 original + 7 new).

---

## 4. How to Re-Run Verification

```powershell
# Run full automated test suite (all 6 suites, 50 tests)
npm test

# Run live 10-step end-to-end acceptance walkthrough
node scripts/run_acceptance_scenario.js
```

---

## 5. Data Synchronization & Live Propagation Verification (Post-Fix)

**Command:** `npm test` (live MySQL `reliefx_db` + all 7 suites)  
**Result:** **56 / 56 PASSED (0 failed)** in `3.21s`.

- Added `tests/data_sync.test.js` (6 live-MySQL end-to-end tests) verifying:
  1. `Cache-Control: no-store` on `/dashboard/stats` and `/api/public/overview`.
  2. Users CRUD + password hash omission + `404` on missing entity IDs.
  3. Organizations, Hospitals, Shelters & Relief Centres CRUD propagating live `occupancy_ratio` and preserved coordinates to joined Relief Centres and `/api/public/overview`.
  4. Public `POST /donations` normalization (`status='received'` → `'Sent'`) and Admin `PUT /dashboard/donations/:id` immediately updating `/dashboard/stats` `totalDonations`.
  5. Vehicle edit preserving `veh_org_id` & `vehicle_specifications` when omitted; ACID dispatch/delivery immediately syncing `veh_status`, `activeDispatches`, and `totalVehicles`.
  6. Disaster verification, Relief Operation CRUD, ACID operation stock allocation + cancellation stock restoration (`20 → 8 → 20`), Volunteer Portal sync (both `assignments` AND `operation_assignments` + automatic `Currently on mission` → `Active` release), historical exclusion from public alerts, and zero victim PII in `/api/public/overview`.
