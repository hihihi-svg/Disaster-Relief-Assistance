# ReliefX — Implementation Roadmap

## 1. Completed Milestones

### Phase 1 — Core DBMS Foundation (Completed)
- Normalized MySQL 8 (`InnoDB`) schema (`users`, `resource_types`, `organizations`, `hospitals`, `shelters`, `relief_centers`, `volunteers`, `vehicles`, `requests`, `resources`, `donations`, `contacts`).
- Session-based authentication with `bcrypt` hashing, RBAC (`Admin`, `Volunteer`, `User`), and BOLA protections.
- Public emergency aid request submission and basic admin dashboard.

### Phase 2A — Core Operational Gaps (Completed)
- `volunteer_request_assignment` table and admin volunteer-to-request assignment workflow.
- ACID InnoDB transactions (`START TRANSACTION` / `SELECT ... FOR UPDATE` / `COMMIT` / `ROLLBACK`) for resource stock allocation (`resource_allocations`).
- Admin interfaces for Resource Inventory, Donations, Relief Centers, database-driven dashboard KPIs/filtering, and `request_status_history`.

### Phase 2B — Full Operational Modules (Completed)
- Admin CRUD for **Organizations**, **Vehicles**, **Hospitals**, and **Shelters** (with capacity and occupancy tracking).
- Authenticated **Volunteer Portal** showing assigned tasks with status updates.
- ACID **Vehicle Dispatch** workflow (`vehicle_dispatches`) with automatic vehicle status transitions (`available` ↔ `in-use`).
- Validated token-based **Password Reset** flow (`password_reset_tokens`) replacing the earlier static stub.
- Public navigation links connecting volunteer registration and donation workflows.

### Phase 2C (Phases A–F) — Real-World Data Integration & Operational Relief Workflow (Completed)
- **Phase A (Audit & Design):** Audited all 17 existing tables, APIs, tests, and live external API access/licensing (HDX, Overpass, ReliefWeb v2, data.gov.in, ISRO/NRSC NDEM).
- **Phase B (Disaster Ingestion & Provenance):** Added `data_import_runs` and `disaster_events` (`005_disaster_ingestion_and_operations.sql`), live HDX CKAN connector, env-gated ReliefWeb v2 & data.gov.in connectors, NDEM non-scraping refusal, RFC-4180 CSV & JSON manual import, SHA-256 deduplication without overwriting admin verification, and Historical vs. Current classification.
- **Phase C (Verification & Relief Operations):** Added `relief_operations` and `operation_audit_logs`, admin verification with historical override guard, verified-only operation creation, and population source-note enforcement.
- **Phase D (Facility Discovery & Interactive Map):** Added `external_facilities` and nullable geo/OSM columns (`006_external_facilities_and_geo.sql`), multi-mirror OSM Overpass connector with ODbL attribution and manual OSM JSON/GeoJSON/CSV fallback, Haversine straight-line nearby facility search (with non-road disclaimer), admin facility verification & promotion to `hospitals`/`shelters` without inventing capacities, and Leaflet 1.9.4 interactive map in the Admin Dashboard.
- **Phase E (End-to-End Relief Operations Integration):** Connected `relief_operations` to `requests` (`operation_id`), ACID inventory allocation (`operation_resource_allocations` with rollback & cancellation restore), `operation_volunteers`, delivery confirmation (auto-completing linked requests), and `vehicle_dispatches` (`operation_id` auto-propagation).
- **Phase F (Verification & Documentation):** Added 14-scenario integration suite (`tests/disaster_operations.test.js`), verified **50/50** automated tests (`npm test`), executed the 10-step live end-to-end acceptance scenario (`scripts/run_acceptance_scenario.js` — **10/10 passed**), and authored project documentation.

---

## 2. Reversible Database Migrations & Rollback Plan

All Phase 2C schema additions are strictly additive and reversible using `database/run_migration.js`:

| Migration | Purpose | Rollback Script |
| :--- | :--- | :--- |
| `database/migrations/005_disaster_ingestion_and_operations.sql` | Creates `data_import_runs`, `disaster_events`, `relief_operations`, `operation_volunteers`, `operation_resource_allocations`, `operation_audit_logs`; adds nullable `operation_id` to `requests` and `vehicle_dispatches`. | `database/migrations/005_disaster_ingestion_and_operations_rollback.sql` |
| `database/migrations/006_external_facilities_and_geo.sql` | Creates `external_facilities`; adds nullable `latitude`, `longitude`, `osm_id` to `hospitals` & `shelters`, and `latitude`, `longitude` to `relief_centers`. | `database/migrations/006_external_facilities_and_geo_rollback.sql` |

To roll back Phase 2C cleanly in reverse order:
```powershell
node database/run_migration.js database/migrations/006_external_facilities_and_geo_rollback.sql
node database/run_migration.js database/migrations/005_disaster_ingestion_and_operations_rollback.sql
```

---

## 3. Phase 3 / Future Scope (Beyond Phase 2 Academic Boundary)

The following items from later sections of the CD252IA Synopsis are **intentionally excluded** from Phase 2 and reserved for Phase 3:
1. **Polyglot Persistence (Synopsis Section 5):** Optional MongoDB document store for high-volume telemetry, unstructured field media, and raw webhook payloads alongside MySQL relational records.
2. **Optimization & Intelligent Assistance (Synopsis Section 7):** OR-Tools CP-SAT multi-constraint allocation solver, road-network routing (OSRM/Valhalla), and audited natural-language query assistance (NL2SQL).
3. **Production Operations Hardening:** Dedicated self-hosted Overpass mirror (eliminating public Overpass 502/rate-limit contention), approved ReliefWeb v2 `appname` registration, `data.gov.in` API credentials, and live SMTP delivery for password reset tokens.
