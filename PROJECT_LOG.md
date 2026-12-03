# ReliefX — Project Change Log

## Phase 2C: Real-World Data Integration & Operational Relief Workflow (Phases A–F)

### Summary of Architectural Changes
Extended the existing Node.js / Express 5 / MySQL 8 ReliefX platform with authentic external disaster data ingestion, real-world OpenStreetMap facility discovery, interactive mapping, and full end-to-end relief operation coordination—without introducing NoSQL databases, AI/ML, or breaking any pre-existing authentication, RBAC, BOLA, or ACID workflows.

---

### Newly Created Files
| File | Phase | Description |
| :--- | :---: | :--- |
| `database/run_migration.js` | B | Reusable SQL statement splitter and migration runner for MySQL. |
| `database/migrations/005_disaster_ingestion_and_operations.sql` | B–C | Adds 6 tables (`data_import_runs`, `disaster_events`, `relief_operations`, `operation_volunteers`, `operation_resource_allocations`, `operation_audit_logs`) and nullable `operation_id` FKs on `requests` and `vehicle_dispatches`. |
| `database/migrations/005_disaster_ingestion_and_operations_rollback.sql` | B–C | Reversible rollback script for migration `005`. |
| `database/migrations/006_external_facilities_and_geo.sql` | D | Adds `external_facilities` and nullable `latitude`, `longitude`, `osm_id` columns on `hospitals`/`shelters` and `latitude`, `longitude` on `relief_centers`. |
| `database/migrations/006_external_facilities_and_geo_rollback.sql` | D | Reversible rollback script for migration `006`. |
| `services/disasterIngestionService.js` | B | HDX CKAN live fetcher (5-min cache/cooldown), env-gated ReliefWeb v2 & data.gov.in connectors, NDEM non-scraping guard, RFC-4180 CSV & JSON manual importer, SHA-256 deduplication, and Historical/Current classification. |
| `services/facilityDiscoveryService.js` | D | Multi-mirror OSM Overpass connector (10-min cache, ODbL attribution), manual OSM JSON/Overpass/GeoJSON/CSV importer, straight-line Haversine proximity calculator, admin verification, and safe promotion to `hospitals`/`shelters`. |
| `services/operationsService.js` | C, E | Event verification (historical override guard), verified-only relief operation creation, request linking, ACID InnoDB `SELECT ... FOR UPDATE` operation resource allocation (`COMMIT`/`ROLLBACK` + cancellation restore), delivery confirmation, volunteer assignment, closure, and audit logging. |
| `routes/disasterOperationsRoutes.js` | B–E | Admin-protected Express router mounted under `/dashboard` exposing disaster ingestion, verification, relief operations, facility discovery, nearby search, and promotion endpoints. |
| `public/js/disaster-operations.js` | C–E | Frontend controller for *Disaster Operations* workspace and *Facility Discovery & Map* (Leaflet 1.9.4 with `© OpenStreetMap contributors` ODbL attribution and zero victim PII). |
| `tests/disaster_operations.test.js` | F | Automated integration test suite covering all 14 Section 11 test scenarios. |
| `scripts/run_acceptance_scenario.js` | F | Live 10-step end-to-end acceptance runner using live MySQL + live HDX CKAN API. |
| `PROJECT_OVERVIEW.md`, `IMPLEMENTATION_ROADMAP.md`, `PROJECT_LOG.md`, `TESTING_LOG.md` | F | Architecture, roadmap, change log, and verified test documentation. |

---

### Modified Existing Files
| File | Phase | Changes Made |
| :--- | :---: | :--- |
| `database/schema.sql` | B–D | Appended all 7 new tables and additive columns so canonical schema reflects all 24 InnoDB tables. |
| `.env.example` | B, D | Documented optional empty env vars (`RELIEFWEB_APPNAME`, `DATA_GOV_IN_API_KEY`, `DATA_GOV_IN_RESOURCE_ID`, `OVERPASS_API_URL`). |
| `index.js` | B–E | Mounted `createDisasterOperationsRouter(db)` under `/dashboard` (inheriting `isAdmin` middleware before generic `:entityType/:id` routes); updated `POST /dashboard/requests/:id/dispatch` to auto-propagate `requests.operation_id` onto `vehicle_dispatches`. |
| `dashboard.html` | C–E | Loaded Leaflet 1.9.4 CSS/JS, added *Disaster Operations* (`data-tab="disaster-ops"`) and *Facility Discovery & Map* (`data-tab="facility-map"`) sidebar items and panels, and included `/js/disaster-operations.js`. |

---

### Key Engineering Decisions & Observed Limitations
1. **Overpass API Upstream Capacity (HTTP 502/500):** During live verification, public Overpass mirrors (`overpass-api.de`, `overpass.kumi.systems`) returned transient HTTP 502/500 responses under server load. ReliefX logs failures cleanly in `data_import_runs`, surfaces a clear UI notice, and supports documented manual OSM Overpass JSON / GeoJSON / CSV import as a compliant fallback.
2. **ReliefWeb API v2 Appname Policy:** ReliefWeb v2 returns HTTP 400 without an officially approved `appname`. ReliefX blocks missing or generic appnames (`test`, `demo`, `reliefx`, etc.) until `RELIEFWEB_APPNAME` is configured by the operator.
3. **ISRO/NRSC NDEM Restrictions:** NDEM is an access-controlled government portal. ReliefX explicitly refuses automated scraping and instructs operators to use legally downloaded datasets via manual CSV/JSON import with provenance metadata.
4. **Express `isAdmin` Behavior on Anonymous Requests:** Browser navigation (`GET /dashboard/disasters` without `Content-Type: application/json`) redirects `302` to `/login`; JSON API clients receive `401 Unauthorized`; authenticated non-admin (`Victim`) sessions receive `403 Forbidden`.
5. **No Invented Facility Capacities:** Promoting an OpenStreetMap facility into `hospitals` or `shelters` preserves coordinates and `osm_id` while setting `capacity = 0` (unverified) until an administrator enters verified operational counts.

---

## Data Synchronization & Live Update Bug Fix Pass

### Key Fixes Applied
- **No-Cache API Enforcement (`index.js`):** Disabled weak ETags and set `Cache-Control: no-store` on all dynamic API endpoints.
- **Public-to-MySQL Synchronization (`index.js`, `index.html`, `reliefcenters.html`, `volunteer.html`, `requesthelp.html`, `checkstatus.html`):** Added `GET /api/public/overview` (zero victim PII, excludes historical/unverified disasters) and `GET /api/public/organizations`; replaced all hardcoded alerts, relief centers, map pins, and stats on `index.html` with live MySQL data; upgraded `reliefcenters.html` forms to live AJAX with instant table refresh; fixed `?edit=` deep-link loading in `requesthelp.html`; fixed public donation ENUM/status values and vehicle organization dropdown in `volunteer.html`.
- **Cross-Module Live Refresh Bus (`public/js/main.js`, `dashboard.html`, `public/js/disaster-operations.js`, `volunteer-portal.html`):** Added `ReliefXBroadcast` (`BroadcastChannel` + `localStorage` fallback) and deduplicated `ReliefXSync.refresh(scope)` orchestrator so any mutation immediately refreshes all dependent tables, stat cards, dropdowns, operation workspace, and map markers across open tabs without manual reload.
- **CRUD & Propagation Fixes (`index.js`, `services/operationsService.js`, `routes/disasterOperationsRoutes.js`, `dashboard.html`):** Fixed Vehicle edit wiping `veh_org_id`/`vehicle_specifications`; added Admin Users create/edit & Admin Volunteers tab; added `affectedRows === 0` 404 checks and latest persisted `record` returns; added `operation_assignments` to `GET /api/volunteer/me` and `volunteer-portal.html`; centralized `syncVolunteerMissionStatus` across request completion, request deletion, volunteer unassignment, and operation closure; added `PUT /dashboard/operations/:id` and `DELETE /dashboard/disasters/:eventId`.
