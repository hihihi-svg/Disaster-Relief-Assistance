# ReliefX — Project Overview

> **Academic Prototype Notice:** ReliefX is an academic disaster-management and humanitarian logistics prototype developed for **RV College of Engineering®, Bengaluru — Department of CSE (AI & ML), Database Management Systems (CD252IA)**. It is **not** an officially deployed government emergency response system and must not be used as a live life-safety dispatch platform.

---

## 1. System Summary

ReliefX is a centralized relational web application built with **Node.js, Express 5, vanilla HTML/CSS/JavaScript, Leaflet 1.9.4, and MySQL 8 (InnoDB)**. It unifies emergency aid request intake, multi-agency resource inventory management, volunteer deployment, transit vehicle dispatch, hospital/shelter/relief-center administration, and authentic external disaster and facility data ingestion under a single ACID-compliant relational schema.

### Architectural Constraints Preserved
- **MySQL Only (Phase 2):** All 24 operational and provenance tables reside in MySQL 8 (`InnoDB`). No MongoDB, Atlas, Mongoose, or NoSQL database is used.
- **No AI / ML / Advanced Routing:** No predictive models, LLMs, or turn-by-turn road routing are included. Proximity calculations strictly use **straight-line Haversine distance** and explicitly label results as *not road travel distance*.
- **Security & Integrity:** `bcrypt` password hashing, `express-session` authentication, Role-Based Access Control (`Admin`, `Volunteer`, `Victim` / `User`), Broken Object Level Authorization (BOLA) protections on user/volunteer resources, and InnoDB ACID transactions (`START TRANSACTION` / `SELECT ... FOR UPDATE` / `COMMIT` / `ROLLBACK`) for stock allocation and vehicle dispatch.

---

## 2. Database Schema Overview (24 MySQL InnoDB Tables)

Canonical schema: `database/schema.sql`

### Core Master & User Tables
1. `users` — Accounts, `bcrypt` password hashes, role (`Admin`, `Volunteer`, `User`).
2. `password_reset_tokens` — Expiring single-use hashed password reset tokens.
3. `resource_types` — Normalized catalog (`Water`, `Food`, `Medicine`, `Clothing`, `Shelter`, `First Aid Kit`).
4. `organizations` — Partner NGOs, government agencies, medical groups, and private entities.
5. `hospitals` — Hospital registry with capacities, availability, and additive nullable geo/OSM columns (`latitude`, `longitude`, `osm_id`).
6. `shelters` — Shelter registry with capacities, occupancy, and additive nullable geo/OSM columns (`latitude`, `longitude`, `osm_id`).
7. `relief_centers` — Distribution hubs with additive nullable coordinates (`latitude`, `longitude`).
8. `volunteers` — Registered volunteers, skills, availability (`Full-time`, `Part-time`, `On-call`), and status.
9. `vehicles` — Transit fleet (`ambulance`, `truck`, `boat`, `helicopter`) and live availability (`available`, `in-use`, `maintenance`).

### Operational Relief Workflow Tables
10. `requests` — Victim/user emergency aid requests (`LOW`–`CRITICAL`), status lifecycle, and additive nullable `operation_id` FK.
11. `request_status_history` — Auditable request status transitions.
12. `resources` — Inventory pool quantities by resource type and relief center.
13. `resource_allocations` — ACID-transacted direct request allocations.
14. `volunteer_request_assignment` — Direct volunteer-to-request assignments and task progress.
15. `vehicle_dispatches` — ACID-transacted vehicle dispatch logs with additive nullable `operation_id` FK.
16. `donations` — Monetary and in-kind donation records.
17. `contacts` — Public inquiry submissions.

### Real-World Data Integration & Relief Operations Tables (Migrations 005 & 006)
18. `data_import_runs` — Ingestion execution history, source name, fetch/insert/duplicate/failure counts, timestamps, and error diagnostics.
19. `disaster_events` — Normalized external or manual disaster records with `source_name`, `source_url`, `external_id`, `dedup_key` (SHA-256), `license_info`, `event_date`, `retrieved_at`, `event_classification` (`Historical`, `Current Reported`, `Unverified External`), and admin `verification_status`.
20. `relief_operations` — Verified operational responses anchored to a `disaster_events` record (verified-only guard; optional population notes require `population_source_note`).
21. `operation_volunteers` — Volunteer assignments scoped to a relief operation.
22. `operation_resource_allocations` — ACID-transacted stock deductions tied to an operation (and optionally a linked request), with automatic stock restoration on `Cancelled`.
23. `operation_audit_logs` — Append-only operational audit trail (verification, operation creation, request linking, allocations, deliveries, closure).
24. `external_facilities` — Publicly mapped OpenStreetMap facilities (`osm_type`, `osm_id`, coordinates, attribution, verification status) with optional admin promotion into `hospitals` or `shelters` without inventing capacities or occupancy.

---

## 3. Data Provenance & Integrity Classification

ReliefX strictly separates data by provenance and never invents real-world coordinates, hospital bed counts, occupancies, stock quantities, casualties, or organization records:

| Category | Examples in ReliefX | Provenance & Handling |
| :--- | :--- | :--- |
| **Real External Data** | HDX CKAN India disaster datasets (e.g., *India Floods: Flood Proxy Map, Sep 2019*, CC BY, `data.humdata.org`); OpenStreetMap facilities (e.g., `Victoria Hospital`, OSM Way `245849830`, ODbL) | Stored with original `source_name`, `source_url`, `external_id`, `license_info`, and `retrieved_at`. Classified automatically as `Historical` (>90 days old), `Current Reported`, or `Unverified External`. Never auto-activated without admin verification. |
| **Admin-Entered Operational Data** | Relief operations, verified status overrides, resource inventory quantities, shelter/hospital capacities, vehicle fleet records, volunteer assignments, dispatches | Entered and verified inside authenticated `/dashboard` admin workflows; protected by RBAC, ACID transactions, and `operation_audit_logs`. Promoted OSM facilities default to `0` (unverified) capacity until an administrator enters verified figures. |
| **Simulated / Demonstration Data** | Academic acceptance exercise requests, test inventory batches, historical exercise verification overrides | Explicitly tagged in admin notes (e.g., `HISTORICAL_OVERRIDE` / academic exercise remarks) and never presented as live government emergency alerts. |

---

## 4. External Data Sources, Licensing & Access Controls

| Source | Status in ReliefX | Auth / Access Model | License / Attribution |
| :--- | :--- | :--- | :--- |
| **Humanitarian Data Exchange (HDX) CKAN API** | **Live API Active** (`https://data.humdata.org/api/3/action/package_search`) | Public read-only API; 5-minute cache & cooldown | Per-dataset license stored in `license_info` (e.g., CC BY) |
| **OpenStreetMap Overpass API** | **Live API Active + Manual Import Fallback** (multi-mirror with 10-min cache) | Public Overpass mirrors; upstream 502/500 capacity errors logged cleanly with documented OSM JSON/GeoJSON/CSV manual import fallback | `© OpenStreetMap contributors` (ODbL) displayed on map and stored per facility |
| **ReliefWeb API v2** | **Env-Gated Connector** (`RELIEFWEB_APPNAME`) | Requires an approved `appname` from ReliefWeb; generic/missing appnames are explicitly rejected | ReliefWeb Terms of Use / source attribution |
| **data.gov.in (OGD India)** | **Env-Gated Connector** (`DATA_GOV_IN_API_KEY`, `DATA_GOV_IN_RESOURCE_ID`) | Requires official API key & resource ID | Government Open Data License – India (GODL-India) |
| **ISRO / NRSC NDEM & Space-Based DM** | **Manual CSV/JSON Import Only** | Restricted government portal; automated scraping is explicitly refused in code (`services/disasterIngestionService.js`) | User-provided legal download provenance recorded on import |

---

## 5. Privacy & Safety Controls

- **No Victim PII on Maps or External Records:** The Leaflet Facility Discovery & Map view renders only verified/discovered public facilities and verified disaster operation locations. Victim names, emails, phone numbers, and personal request notes are never plotted on maps or exported to external services.
- **Historical Data Guard:** Events older than 90 days are classified `Historical` and cannot be verified into active relief operations unless an administrator supplies an explicit historical/exercise override reason.
- **Verified-Only Operations:** Relief operations cannot be created from unverified external records.

---

## 6. Key Application Entry Points

- **Public Portal:** `http://localhost:3000/` (request submission, volunteer signup, donation portal, login/password reset)
- **Admin Dashboard:** `http://localhost:3000/dashboard` (requires `Admin` login — includes *Disaster Operations* and *Facility Discovery & Map* tabs)
- **Volunteer Portal:** `http://localhost:3000/volunteer-portal.html` (requires `Volunteer` login)
- **Backend Entry:** `index.js`, `routes/disasterOperationsRoutes.js`
- **Services:** `services/disasterIngestionService.js`, `services/facilityDiscoveryService.js`, `services/operationsService.js`
