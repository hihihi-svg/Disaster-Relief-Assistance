+-- =============================================================================
-- RELIEFX CANONICAL DATABASE SCHEMA
-- Database: reliefx_db
-- Engine: InnoDB | Character Set: utf8mb4 | Collation: utf8mb4_unicode_ci
-- Normalized to 3NF / 1NF Volunteer Skills Decomposition
-- =============================================================================

CREATE DATABASE IF NOT EXISTS reliefx_db
    CHARACTER SET utf8mb4
    COLLATE utf8mb4_unicode_ci;

USE reliefx_db;

-- -----------------------------------------------------------------------------
-- 1. USERS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
    user_id INT AUTO_INCREMENT PRIMARY KEY,
    fname VARCHAR(100) NOT NULL,
    email VARCHAR(100) NOT NULL UNIQUE,
    username VARCHAR(100) NOT NULL UNIQUE,
    password VARCHAR(200) NOT NULL,
    role VARCHAR(20) NOT NULL DEFAULT 'Victim',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_user_role CHECK (role IN ('Victim', 'Volunteer', 'Organization', 'Admin'))
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 2. RESOURCE TYPES (Lookup Catalog)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS resource_types (
    resource_id INT AUTO_INCREMENT PRIMARY KEY,
    resource_name VARCHAR(50) NOT NULL UNIQUE
) ENGINE=InnoDB;

-- Baseline catalog seed
INSERT INTO resource_types (resource_name)
VALUES ('WATER'), ('FOOD'), ('MEDICINE'), ('CLOTHING'), ('SHELTER'), ('FIRST AID KIT')
ON DUPLICATE KEY UPDATE resource_name = VALUES(resource_name);

-- -----------------------------------------------------------------------------
-- 3. SKILLS (Normalized 1NF Catalog for Volunteers)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS skills (
    skill_id INT AUTO_INCREMENT PRIMARY KEY,
    skill_name VARCHAR(100) NOT NULL UNIQUE
) ENGINE=InnoDB;

-- Baseline skills seed
INSERT INTO skills (skill_name)
VALUES 
    ('First Aid & CPR'),
    ('Search & Rescue'),
    ('Emergency Medical Assistance'),
    ('Logistics & Inventory Distribution'),
    ('Heavy Vehicle Driving & Transport'),
    ('Shelter Operations Management'),
    ('Community Food Preparation & Relief'),
    ('Emergency Radio & Telecommunications')
ON DUPLICATE KEY UPDATE skill_name = VALUES(skill_name);

-- -----------------------------------------------------------------------------
-- 4. ORGANIZATIONS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS organizations (
    organization_id INT AUTO_INCREMENT PRIMARY KEY,
    organization_name VARCHAR(100) NOT NULL,
    organization_type ENUM('NGO', 'Government', 'International', 'Medical', 'Educational', 'Private', 'Other') NOT NULL,
    contact_person VARCHAR(100) NOT NULL,
    cp_email VARCHAR(100) NOT NULL,
    cp_phone VARCHAR(20) NOT NULL,
    address VARCHAR(150) NOT NULL,
    organization_description VARCHAR(255),
    website VARCHAR(100),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 5. REQUESTS (Emergency Aid Submissions)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS requests (
    request_id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    victim_name VARCHAR(100) NOT NULL,
    resource_id INT NOT NULL,
    quantity INT NOT NULL,
    priority ENUM('LOW', 'MEDIUM', 'HIGH', 'CRITICAL') NOT NULL DEFAULT 'MEDIUM',
    location VARCHAR(150) NOT NULL,
    additional_notes TEXT,
    requested_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    status ENUM('Pending', 'Processing', 'Completed') NOT NULL DEFAULT 'Pending',
    CONSTRAINT fk_requests_user FOREIGN KEY (user_id) 
        REFERENCES users(user_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_requests_resource FOREIGN KEY (resource_id) 
        REFERENCES resource_types(resource_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT chk_requests_quantity CHECK (quantity > 0)
) ENGINE=InnoDB;

CREATE INDEX idx_requests_user ON requests(user_id);
CREATE INDEX idx_requests_resource ON requests(resource_id);
CREATE INDEX idx_requests_status_date ON requests(status, requested_date);

-- -----------------------------------------------------------------------------
-- 6. DONATIONS (Monetary and Material Contributions)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS donations (
    donation_id INT AUTO_INCREMENT PRIMARY KEY,
    donar_name VARCHAR(100) NOT NULL,
    donar_email VARCHAR(100),
    donar_phone VARCHAR(20),
    donar_organization_name VARCHAR(100),
    resource_id INT,
    donation_type ENUM('WATER', 'FOOD', 'MEDICINE', 'CLOTHING', 'SHELTER', 'FIRST AID KIT', 'MONEY') NOT NULL,
    donation_amount INT DEFAULT 0,
    donation_type_qty INT DEFAULT 0,
    description VARCHAR(255),
    status ENUM('Sent', 'Processed') NOT NULL DEFAULT 'Sent',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_donations_resource FOREIGN KEY (resource_id) 
        REFERENCES resource_types(resource_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT chk_donations_amount CHECK (donation_amount >= 0),
    CONSTRAINT chk_donations_qty CHECK (donation_type_qty >= 0)
) ENGINE=InnoDB;

CREATE INDEX idx_donations_resource ON donations(resource_id);
CREATE INDEX idx_donations_type ON donations(donation_type);
CREATE INDEX idx_donations_status ON donations(status);

-- -----------------------------------------------------------------------------
-- 7. VOLUNTEERS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS volunteers (
    volunteer_id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    vol_org VARCHAR(100),
    availability ENUM('Full-time', 'Part-time', 'Weekends only', 'On-call') NOT NULL DEFAULT 'On-call',
    vol_area VARCHAR(100),
    status ENUM('Active', 'Inactive', 'Currently on mission') NOT NULL DEFAULT 'Active',
    emg_name VARCHAR(100) NOT NULL,
    emg_number VARCHAR(20) NOT NULL,
    registered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_volunteers_user FOREIGN KEY (user_id) 
        REFERENCES users(user_id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE INDEX idx_volunteers_user ON volunteers(user_id);
CREATE INDEX idx_volunteers_status ON volunteers(status);

-- -----------------------------------------------------------------------------
-- 8. VOLUNTEER_SKILLS (Decomposed 1NF Junction Table)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS volunteer_skills (
    volunteer_id INT NOT NULL,
    skill_id INT NOT NULL,
    assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (volunteer_id, skill_id),
    CONSTRAINT fk_vol_skills_vol FOREIGN KEY (volunteer_id) 
        REFERENCES volunteers(volunteer_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_vol_skills_skill FOREIGN KEY (skill_id) 
        REFERENCES skills(skill_id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE INDEX idx_vol_skills_skill ON volunteer_skills(skill_id);

-- -----------------------------------------------------------------------------
-- 9. VEHICLES
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS vehicles (
    vehicle_id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    vehicle_type ENUM('ambulance', 'truck', 'boat', 'helicopter', 'other') NOT NULL,
    registration_number VARCHAR(50) NOT NULL UNIQUE,
    capacity INT NOT NULL,
    veh_org_id INT,
    current_location VARCHAR(100),
    veh_status ENUM('available', 'in-use', 'maintenance') NOT NULL DEFAULT 'available',
    vehicle_specifications VARCHAR(255),
    driver_name VARCHAR(100),
    driver_contact VARCHAR(20),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_vehicles_user FOREIGN KEY (user_id) 
        REFERENCES users(user_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_vehicles_org FOREIGN KEY (veh_org_id) 
        REFERENCES organizations(organization_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT chk_vehicles_capacity CHECK (capacity > 0)
) ENGINE=InnoDB;

CREATE INDEX idx_vehicles_user ON vehicles(user_id);
CREATE INDEX idx_vehicles_org ON vehicles(veh_org_id);
CREATE INDEX idx_vehicles_status ON vehicles(veh_status);

-- -----------------------------------------------------------------------------
-- 10. HOSPITALS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hospitals (
    hospital_id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    capacity INT NOT NULL DEFAULT 0,
    current_occupancy INT NOT NULL DEFAULT 0,
    contact_person VARCHAR(100),
    phone VARCHAR(20) NOT NULL,
    email VARCHAR(100),
    location VARCHAR(150) NOT NULL,
    registration_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_hospitals_capacity CHECK (capacity >= 0),
    CONSTRAINT chk_hospitals_occupancy CHECK (current_occupancy >= 0)
) ENGINE=InnoDB;

CREATE INDEX idx_hospitals_location ON hospitals(location);

-- -----------------------------------------------------------------------------
-- 11. SHELTERS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shelters (
    shelter_id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    capacity INT NOT NULL DEFAULT 0,
    current_occupancy INT NOT NULL DEFAULT 0,
    contact_person VARCHAR(100),
    phone VARCHAR(20) NOT NULL,
    email VARCHAR(100),
    address VARCHAR(150) NOT NULL,
    registration_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_shelters_capacity CHECK (capacity >= 0),
    CONSTRAINT chk_shelters_occupancy CHECK (current_occupancy >= 0)
) ENGINE=InnoDB;

CREATE INDEX idx_shelters_address ON shelters(address);

-- -----------------------------------------------------------------------------
-- 12. RESOURCES (Warehouse Inventory)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS resources (
    id INT AUTO_INCREMENT PRIMARY KEY,
    resource_id INT NOT NULL,
    quantity INT NOT NULL DEFAULT 0,
    unit VARCHAR(20) NOT NULL,
    expiry_date DATE,
    location VARCHAR(100) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_resources_type FOREIGN KEY (resource_id) 
        REFERENCES resource_types(resource_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT chk_resources_qty CHECK (quantity >= 0)
) ENGINE=InnoDB;

CREATE INDEX idx_resources_type ON resources(resource_id);
CREATE INDEX idx_resources_location ON resources(location);

-- -----------------------------------------------------------------------------
-- 13. RELIEF CENTERS (Facility Coordination)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS relief_centers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    center_name VARCHAR(100),
    location VARCHAR(150),
    hos_id INT,
    res_id INT,
    shel_id INT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_relief_centers_hospital FOREIGN KEY (hos_id) 
        REFERENCES hospitals(hospital_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_relief_centers_resource FOREIGN KEY (res_id) 
        REFERENCES resources(id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_relief_centers_shelter FOREIGN KEY (shel_id) 
        REFERENCES shelters(shelter_id) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE INDEX idx_relief_centers_hospital ON relief_centers(hos_id);
CREATE INDEX idx_relief_centers_shelter ON relief_centers(shel_id);
CREATE INDEX idx_relief_centers_resource ON relief_centers(res_id);

-- -----------------------------------------------------------------------------
-- 14. VOLUNTEER_REQUEST_ASSIGNMENT (M:N Bridge Table)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS volunteer_request_assignment (
    volunteer_id INT NOT NULL,
    request_id INT NOT NULL,
    assigned_by INT NULL,
    assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    notes VARCHAR(255) NULL,
    PRIMARY KEY (volunteer_id, request_id),
    CONSTRAINT fk_vra_volunteer FOREIGN KEY (volunteer_id)
        REFERENCES volunteers(volunteer_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_vra_request FOREIGN KEY (request_id)
        REFERENCES requests(request_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_vra_assigned_by FOREIGN KEY (assigned_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_vra_request (request_id)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 15. REQUEST_STATUS_HISTORY (Relational Request Fulfillment Audit Trail)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS request_status_history (
    history_id INT AUTO_INCREMENT PRIMARY KEY,
    request_id INT NOT NULL,
    old_status VARCHAR(30) NULL,
    new_status VARCHAR(30) NOT NULL,
    changed_by INT NULL,
    notes VARCHAR(255) NULL,
    changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_rsh_request FOREIGN KEY (request_id)
        REFERENCES requests(request_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_rsh_user FOREIGN KEY (changed_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_rsh_request_date (request_id, changed_at)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 16. VEHICLE_DISPATCHES (Request-to-Vehicle Dispatch History)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS vehicle_dispatches (
    dispatch_id INT AUTO_INCREMENT PRIMARY KEY,
    request_id INT NOT NULL,
    vehicle_id INT NOT NULL,
    dispatched_by INT NULL,
    dispatch_status ENUM('Dispatched', 'En Route', 'Delivered', 'Cancelled') NOT NULL DEFAULT 'Dispatched',
    notes VARCHAR(255) NULL,
    dispatched_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMP NULL,
    CONSTRAINT fk_vd_request FOREIGN KEY (request_id)
        REFERENCES requests(request_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_vd_vehicle FOREIGN KEY (vehicle_id)
        REFERENCES vehicles(vehicle_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_vd_user FOREIGN KEY (dispatched_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_vd_request (request_id),
    INDEX idx_vd_vehicle_status (vehicle_id, dispatch_status)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 17. PASSWORD_RESET_TOKENS (Validated Password Reset Flow)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token_id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    expires_at DATETIME NOT NULL,
    used_at DATETIME NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_prt_user FOREIGN KEY (user_id)
        REFERENCES users(user_id) ON DELETE CASCADE ON UPDATE CASCADE,
    INDEX idx_prt_user (user_id),
    INDEX idx_prt_expires (expires_at)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 18. DATA_IMPORT_RUNS (External Ingestion Provenance & Error Log)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS data_import_runs (
    run_id INT AUTO_INCREMENT PRIMARY KEY,
    source_name VARCHAR(120) NOT NULL,
    import_mode ENUM('API', 'Manual CSV', 'Manual JSON') NOT NULL DEFAULT 'API',
    status ENUM('Running', 'Success', 'Partial', 'Failed') NOT NULL DEFAULT 'Running',
    records_fetched INT NOT NULL DEFAULT 0,
    records_inserted INT NOT NULL DEFAULT 0,
    records_duplicate INT NOT NULL DEFAULT 0,
    records_failed INT NOT NULL DEFAULT 0,
    error_message TEXT NULL,
    triggered_by INT NULL,
    started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMP NULL,
    CONSTRAINT fk_dir_user FOREIGN KEY (triggered_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_dir_source_started (source_name, started_at)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 19. DISASTER_EVENTS (Normalized External & Historical Disaster Records)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS disaster_events (
    event_id INT AUTO_INCREMENT PRIMARY KEY,
    import_run_id INT NULL,
    source_name VARCHAR(120) NOT NULL,
    source_url VARCHAR(500) NULL,
    source_license VARCHAR(160) NULL,
    external_id VARCHAR(160) NULL,
    dedup_key CHAR(64) NOT NULL UNIQUE,
    title VARCHAR(255) NOT NULL,
    disaster_type VARCHAR(80) NOT NULL DEFAULT 'General Disaster',
    country VARCHAR(80) NOT NULL DEFAULT 'India',
    state_region VARCHAR(120) NULL,
    district VARCHAR(120) NULL,
    location_text VARCHAR(255) NULL,
    latitude DECIMAL(9,6) NULL,
    longitude DECIMAL(9,6) NULL,
    event_date DATE NULL,
    retrieved_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    event_classification ENUM('Historical', 'Current Reported', 'Verified Operational', 'Unverified External') NOT NULL DEFAULT 'Unverified External',
    verification_status ENUM('Pending Review', 'Verified', 'Rejected', 'Marked Historical') NOT NULL DEFAULT 'Pending Review',
    verified_by INT NULL,
    verified_at TIMESTAMP NULL,
    verification_notes VARCHAR(500) NULL,
    summary TEXT NULL,
    CONSTRAINT fk_de_run FOREIGN KEY (import_run_id)
        REFERENCES data_import_runs(run_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_de_verifier FOREIGN KEY (verified_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_de_source_ext (source_name, external_id),
    INDEX idx_de_class_status (event_classification, verification_status),
    INDEX idx_de_event_date (event_date)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 20. RELIEF_OPERATIONS (Admin-Verified Active & Closed Operations)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS relief_operations (
    operation_id INT AUTO_INCREMENT PRIMARY KEY,
    event_id INT NOT NULL,
    operation_name VARCHAR(180) NOT NULL,
    affected_districts VARCHAR(255) NOT NULL,
    affected_locations VARCHAR(255) NULL,
    severity ENUM('LOW', 'MEDIUM', 'HIGH', 'CRITICAL') NOT NULL DEFAULT 'HIGH',
    estimated_affected_population INT NULL,
    population_source_note VARCHAR(255) NULL,
    latitude DECIMAL(9,6) NULL,
    longitude DECIMAL(9,6) NULL,
    status ENUM('Active', 'Monitoring', 'Closed') NOT NULL DEFAULT 'Active',
    created_by INT NULL,
    closed_by INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    closed_at TIMESTAMP NULL,
    closure_notes TEXT NULL,
    CONSTRAINT fk_ro_event FOREIGN KEY (event_id)
        REFERENCES disaster_events(event_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_ro_creator FOREIGN KEY (created_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_ro_closer FOREIGN KEY (closed_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT chk_ro_pop CHECK (estimated_affected_population IS NULL OR estimated_affected_population >= 0),
    INDEX idx_ro_event (event_id),
    INDEX idx_ro_status (status)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 21. OPERATION_VOLUNTEERS (M:N Volunteer Assignment to Operations)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS operation_volunteers (
    operation_id INT NOT NULL,
    volunteer_id INT NOT NULL,
    assigned_by INT NULL,
    role_note VARCHAR(255) NULL,
    assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (operation_id, volunteer_id),
    CONSTRAINT fk_ov_operation FOREIGN KEY (operation_id)
        REFERENCES relief_operations(operation_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_ov_volunteer FOREIGN KEY (volunteer_id)
        REFERENCES volunteers(volunteer_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_ov_assigned_by FOREIGN KEY (assigned_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 22. OPERATION_RESOURCE_ALLOCATIONS (ACID Operation Inventory Allocations)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS operation_resource_allocations (
    allocation_id INT AUTO_INCREMENT PRIMARY KEY,
    operation_id INT NOT NULL,
    request_id INT NULL,
    resource_item_id INT NOT NULL,
    quantity_allocated INT NOT NULL,
    destination_type ENUM('Hospital', 'Shelter', 'Relief Centre', 'Affected Area') NOT NULL DEFAULT 'Affected Area',
    destination_hospital_id INT NULL,
    destination_shelter_id INT NULL,
    destination_center_id INT NULL,
    destination_label VARCHAR(200) NOT NULL,
    delivery_status ENUM('Allocated', 'Dispatched', 'Delivered', 'Cancelled') NOT NULL DEFAULT 'Allocated',
    allocated_by INT NULL,
    allocated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    delivered_at TIMESTAMP NULL,
    notes VARCHAR(255) NULL,
    CONSTRAINT fk_ora_operation FOREIGN KEY (operation_id)
        REFERENCES relief_operations(operation_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_ora_request FOREIGN KEY (request_id)
        REFERENCES requests(request_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_ora_resource FOREIGN KEY (resource_item_id)
        REFERENCES resources(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_ora_hospital FOREIGN KEY (destination_hospital_id)
        REFERENCES hospitals(hospital_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_ora_shelter FOREIGN KEY (destination_shelter_id)
        REFERENCES shelters(shelter_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_ora_center FOREIGN KEY (destination_center_id)
        REFERENCES relief_centers(id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_ora_user FOREIGN KEY (allocated_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT chk_ora_qty CHECK (quantity_allocated > 0),
    INDEX idx_ora_operation (operation_id),
    INDEX idx_ora_status (delivery_status)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 23. OPERATION_AUDIT_LOGS (Relational Admin Action Audit Trail)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS operation_audit_logs (
    audit_id INT AUTO_INCREMENT PRIMARY KEY,
    entity_type VARCHAR(50) NOT NULL,
    entity_id INT NOT NULL,
    action VARCHAR(80) NOT NULL,
    actor_user_id INT NULL,
    details TEXT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_oal_actor FOREIGN KEY (actor_user_id)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_oal_entity (entity_type, entity_id),
    INDEX idx_oal_created (created_at)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 24. EXTERNAL_FACILITIES (Staged OpenStreetMap / External Facility Discovery)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS external_facilities (
    ext_facility_id INT AUTO_INCREMENT PRIMARY KEY,
    import_run_id INT NULL,
    osm_id VARCHAR(64) NOT NULL,
    osm_type ENUM('node', 'way', 'relation', 'external') NOT NULL DEFAULT 'node',
    source_name VARCHAR(120) NOT NULL DEFAULT 'OpenStreetMap (Overpass API)',
    source_url VARCHAR(500) NULL,
    source_license VARCHAR(160) NOT NULL DEFAULT 'ODbL — © OpenStreetMap contributors',
    facility_name VARCHAR(180) NOT NULL,
    facility_type ENUM('hospital', 'clinic', 'shelter', 'emergency_facility') NOT NULL DEFAULT 'hospital',
    latitude DECIMAL(9,6) NOT NULL,
    longitude DECIMAL(9,6) NOT NULL,
    address VARCHAR(255) NULL,
    locality VARCHAR(150) NULL,
    verification_status ENUM('Unverified', 'Verified', 'Rejected') NOT NULL DEFAULT 'Unverified',
    promoted_hospital_id INT NULL,
    promoted_shelter_id INT NULL,
    imported_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    verified_by INT NULL,
    verified_at TIMESTAMP NULL,
    notes VARCHAR(500) NULL,
    UNIQUE KEY uq_ext_osm (osm_type, osm_id),
    CONSTRAINT fk_ef_run FOREIGN KEY (import_run_id)
        REFERENCES data_import_runs(run_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_ef_hosp FOREIGN KEY (promoted_hospital_id)
        REFERENCES hospitals(hospital_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_ef_shel FOREIGN KEY (promoted_shelter_id)
        REFERENCES shelters(shelter_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_ef_verifier FOREIGN KEY (verified_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_ef_type_status (facility_type, verification_status),
    INDEX idx_ef_coords (latitude, longitude)
) ENGINE=InnoDB;
