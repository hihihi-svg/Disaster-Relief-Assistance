# RELIEFX — DATABASE DESIGN SPECIFICATION

## 1. System Overview
**Database:** `reliefx_db`  
**Storage Engine:** MySQL InnoDB  
**Character Set:** `utf8mb4` (Collation: `utf8mb4_unicode_ci`)  
**Design Paradigm:** 3NF Relational Architecture with First Normal Form (1NF) Volunteer Skills Decomposition  

---

## 2. Final Relational Schema Notation

```sql
users(user_id [PK], fname, email [UQ], username [UQ], password, created_at)

resource_types(resource_id [PK], resource_name [UQ])

skills(skill_id [PK], skill_name [UQ])

organizations(organization_id [PK], organization_name, organization_type, contact_person, cp_email, cp_phone, address, organization_description, website, created_at)

requests(request_id [PK], user_id [FK -> users.user_id], victim_name, resource_id [FK -> resource_types.resource_id], quantity, priority, location, additional_notes, requested_date, status)

donations(donation_id [PK], donar_name, donar_email, donar_phone, donar_organization_name, resource_id [FK -> resource_types.resource_id], donation_type, donation_amount, donation_type_qty, description, status, created_at)

volunteers(volunteer_id [PK], user_id [FK -> users.user_id], vol_org, availability, vol_area, status, emg_name, emg_number, registered_at)

volunteer_skills(volunteer_id [PK, FK -> volunteers.volunteer_id], skill_id [PK, FK -> skills.skill_id], assigned_at)

vehicles(vehicle_id [PK], user_id [FK -> users.user_id], vehicle_type, registration_number [UQ], capacity, veh_org_id [FK -> organizations.organization_id], current_location, veh_status, vehicle_specifications, driver_name, driver_contact, created_at)

hospitals(hospital_id [PK], name, capacity, current_occupancy, contact_person, phone, email, location, registration_date)

shelters(shelter_id [PK], name, capacity, current_occupancy, contact_person, phone, email, address, registration_date)

resources(id [PK], resource_id [FK -> resource_types.resource_id], quantity, unit, expiry_date, location, created_at)

relief_centers(id [PK], center_name, location, hos_id [FK -> hospitals.hospital_id], res_id [FK -> resources.id], shel_id [FK -> shelters.shelter_id], created_at)
```

---

## 3. Entity-Relationship Diagram (Mermaid)

```mermaid
erDiagram
    users ||--o{ requests : "submits"
    users ||--o{ volunteers : "enrolls_as"
    users ||--o{ vehicles : "registers"
    resource_types ||--o{ requests : "classifies"
    resource_types ||--o{ resources : "categorizes"
    resource_types ||--o{ donations : "item_type"
    volunteers ||--o{ volunteer_skills : "possesses"
    skills ||--o{ volunteer_skills : "required_by"
    organizations ||--o{ vehicles : "operates"
    hospitals ||--o{ relief_centers : "hosts"
    shelters ||--o{ relief_centers : "hosts"
    resources ||--o{ relief_centers : "stocked_at"

    users {
        int user_id PK
        varchar fname
        varchar email UK
        varchar username UK
        varchar password
        timestamp created_at
    }

    resource_types {
        int resource_id PK
        varchar resource_name UK
    }

    skills {
        int skill_id PK
        varchar skill_name UK
    }

    organizations {
        int organization_id PK
        varchar organization_name
        enum organization_type
        varchar contact_person
        varchar cp_email
        varchar cp_phone
        varchar address
        varchar organization_description
        varchar website
        timestamp created_at
    }

    requests {
        int request_id PK
        int user_id FK
        varchar victim_name
        int resource_id FK
        int quantity
        enum priority
        varchar location
        text additional_notes
        timestamp requested_date
        enum status
    }

    donations {
        int donation_id PK
        varchar donar_name
        varchar donar_email
        varchar donar_phone
        varchar donar_organization_name
        int resource_id FK
        enum donation_type
        int donation_amount
        int donation_type_qty
        varchar description
        enum status
        timestamp created_at
    }

    volunteers {
        int volunteer_id PK
        int user_id FK
        varchar vol_org
        enum availability
        varchar vol_area
        enum status
        varchar emg_name
        varchar emg_number
        timestamp registered_at
    }

    volunteer_skills {
        int volunteer_id PK, FK
        int skill_id PK, FK
        timestamp assigned_at
    }

    vehicles {
        int vehicle_id PK
        int user_id FK
        enum vehicle_type
        varchar registration_number UK
        int capacity
        int veh_org_id FK
        varchar current_location
        enum veh_status
        varchar vehicle_specifications
        varchar driver_name
        varchar driver_contact
        timestamp created_at
    }

    hospitals {
        int hospital_id PK
        varchar name
        int capacity
        int current_occupancy
        varchar contact_person
        varchar phone
        varchar email
        varchar location
        timestamp registration_date
    }

    shelters {
        int shelter_id PK
        varchar name
        int capacity
        int current_occupancy
        varchar contact_person
        varchar phone
        varchar email
        varchar address
        timestamp registration_date
    }

    resources {
        int id PK
        int resource_id FK
        int quantity
        varchar unit
        date expiry_date
        varchar location
        timestamp created_at
    }

    relief_centers {
        int id PK
        varchar center_name
        varchar location
        int hos_id FK
        int res_id FK
        int shel_id FK
        timestamp created_at
    }
```

---

## 4. Normalization Decisions & Proofs

### 4.1 First Normal Form (1NF) — Skills Decomposition
- **Violation in Reference Design:** The legacy `volunteers` table contained a single `skills VARCHAR(100)` column holding non-atomic comma-separated strings (e.g. `'First Aid, Driving, Medical'`).
  - *Consequences:* Inability to create index lookups for specific qualifications, inability to enforce domain integrity, and necessity of slow `LIKE '%skill%'` pattern matching.
- **Normalized 1NF Resolution:**
  - Created standalone catalog table `skills(skill_id, skill_name)` where each skill is an atomic row.
  - Created junction table `volunteer_skills(volunteer_id, skill_id)` with composite primary key `(volunteer_id, skill_id)`.
  - Enables true many-to-many cardinality: one volunteer can hold many skills; one skill can belong to many volunteers.

### 4.2 Second Normal Form (2NF)
- A table is in 2NF if it is in 1NF and all non-key attributes are fully functionally dependent on the entire primary key.
- In `volunteer_skills`, the only non-key attribute is `assigned_at`, which depends strictly on the composite key `(volunteer_id, skill_id)`.
- All other tables possess single-column surrogate primary keys (`user_id`, `request_id`, `vehicle_id`, etc.), naturally satisfying 2NF.

### 4.3 Third Normal Form (3NF)
- A table is in 3NF if it is in 2NF and has no transitive functional dependencies ($X \rightarrow Y$ where $Y$ is not a candidate key and $X$ is not a superkey).
- `requests`: Attributes (`victim_name`, `quantity`, `priority`, `location`, `status`) depend directly on `request_id`.
- `vehicles`: Physical attributes (`vehicle_type`, `registration_number`, `capacity`) depend directly on `vehicle_id`. The owning agency is linked via foreign key `veh_org_id`, avoiding transitivity.
- `resources`: Stock item (`quantity`, `unit`, `expiry_date`, `location`) depends on `id`, while categorization points to `resource_types(resource_id)`.

---

## 5. Referential Integrity & Cascading Rules

| Relationship | Source Table.Column | Target Table.Column | ON DELETE | ON UPDATE | Semantic Justification |
|---|---|---|---|---|---|
| User Emergency Requests | `requests.user_id` | `users.user_id` | `CASCADE` | `CASCADE` | If a user account is deleted, their associated requests cascade. |
| Request Resource Type | `requests.resource_id` | `resource_types.resource_id` | `RESTRICT` | `CASCADE` | Cannot delete a resource type that active requests depend upon. |
| Volunteer Account Link | `volunteers.user_id` | `users.user_id` | `CASCADE` | `CASCADE` | Volunteer profile is bound to user existence. |
| Volunteer Skills Link | `volunteer_skills.volunteer_id` | `volunteers.volunteer_id` | `CASCADE` | `CASCADE` | Deleting a volunteer removes their skill assignments. |
| Skill Catalog Link | `volunteer_skills.skill_id` | `skills.skill_id` | `CASCADE` | `CASCADE` | Deleting a skill from catalog cleans up assignments. |
| Vehicle Owner Link | `vehicles.user_id` | `users.user_id` | `CASCADE` | `CASCADE` | Vehicle registration bound to registering user. |
| Vehicle Agency Link | `vehicles.veh_org_id` | `organizations.organization_id` | `SET NULL` | `CASCADE` | Dissolving an organization sets vehicle affiliation to NULL, preserving the vehicle asset. |
| Donation Resource Link | `donations.resource_id` | `resource_types.resource_id` | `SET NULL` | `CASCADE` | Modifying resource types retains the donation record. |
| Supply Resource Type | `resources.resource_id` | `resource_types.resource_id` | `RESTRICT` | `CASCADE` | Cannot drop a resource category with physical inventory in warehouse. |
| Relief Center Hospital | `relief_centers.hos_id` | `hospitals.hospital_id` | `SET NULL` | `CASCADE` | Deleting a hospital unlinks facility without destroying relief center record. |
| Relief Center Shelter | `relief_centers.shel_id` | `shelters.shelter_id` | `SET NULL` | `CASCADE` | Deleting a shelter unlinks facility without destroying relief center record. |
| Relief Center Inventory | `relief_centers.res_id` | `resources.id` | `SET NULL` | `CASCADE` | Depleting warehouse stock unlinks reference without destroying center record. |

---

## 6. Indexing & Query Optimization Strategy

| Index Name | Table | Indexed Column(s) | Query Type & Purpose |
|---|---|---|---|
| `idx_requests_user` | `requests` | `user_id` | Speeds up `GET /get-requests?email=...` user lookup join. |
| `idx_requests_status_date` | `requests` | `status, requested_date` | Accelerates dashboard metrics and `ORDER BY requested_date DESC LIMIT 5`. |
| `idx_requests_resource` | `requests` | `resource_id` | Optimizes category joins with `resource_types`. |
| `idx_volunteers_user` | `volunteers` | `user_id` | Speeds up volunteer identity checks. |
| `idx_volunteers_status` | `volunteers` | `status` | Speeds up active volunteer counts in `/dashboard/stats`. |
| `idx_vol_skills_skill` | `volunteer_skills` | `skill_id` | Accelerates filtering volunteers qualified for a specific skill. |
| `idx_vehicles_user` | `vehicles` | `user_id` | Speeds up `/vehicles/user/:userId` profile queries. |
| `idx_vehicles_org` | `vehicles` | `veh_org_id` | Optimizes `LEFT JOIN organizations` fleet queries. |
| `idx_vehicles_status` | `vehicles` | `veh_status` | Speeds up available transport counts in `/dashboard/stats`. |
| `idx_donations_type` | `donations` | `donation_type` | Speeds up `SUM(donation_amount) WHERE donation_type = 'MONEY'`. |
| `idx_hospitals_location` | `hospitals` | `location` | Enables rapid geographic facility matching. |
| `idx_shelters_address` | `shelters` | `address` | Enables rapid shelter location filtering. |
| `idx_resources_type` | `resources` | `resource_id` | Speeds up warehouse stock queries by item type. |
| `idx_relief_centers_hospital` | `relief_centers` | `hos_id` | Optimizes multi-facility coordination joins. |

---

## 7. Migration and Backup Protocol
1. **Pre-flight Dump:** Always run `mysqldump -u root -p reliefx_db > backup.sql` before applying migrations.
2. **Idempotence:** Migration `001_normalize_schema.sql` detects existing tables and columns dynamically.
3. **Legacy Preservation:** The raw comma-separated string in `volunteers.skills` is copied to `_backup_volunteers_skills_legacy` before any alteration.
