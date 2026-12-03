-- =============================================================================
-- RELIEFX DATABASE MIGRATION SCRIPT
-- Migration: 005_disaster_ingestion_and_operations.sql
-- Purpose:
--   1. data_import_runs — provenance, freshness, and error logging for external imports
--   2. disaster_events — normalized external/imported disasters with dedup & verification
--   3. relief_operations — admin-verified operational disaster responses
--   4. operation_volunteers — M:N assignment of volunteers to operations
--   5. operation_resource_allocations — ACID-backed inventory allocation to operations/facilities
--   6. operation_audit_logs — relational audit trail for admin verification & operations
--   7. Additive nullable operation_id FKs on requests & vehicle_dispatches
-- Safe, idempotent, and reversible (see 005_disaster_ingestion_and_operations_rollback.sql).
-- =============================================================================

USE reliefx_db;

-- -----------------------------------------------------------------------------
-- 1. DATA_IMPORT_RUNS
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
-- 2. DISASTER_EVENTS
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
    event_classification ENUM(
        'Historical',
        'Current Reported',
        'Verified Operational',
        'Unverified External'
    ) NOT NULL DEFAULT 'Unverified External',
    verification_status ENUM(
        'Pending Review',
        'Verified',
        'Rejected',
        'Marked Historical'
    ) NOT NULL DEFAULT 'Pending Review',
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
-- 3. RELIEF_OPERATIONS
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
-- 4. OPERATION_VOLUNTEERS (M:N)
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
-- 5. OPERATION_RESOURCE_ALLOCATIONS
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
-- 6. OPERATION_AUDIT_LOGS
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
-- 7. SAFE ADDITIVE NULLABLE COLUMNS ON EXISTING TABLES
-- -----------------------------------------------------------------------------
SET @req_op_col = (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = 'reliefx_db' AND TABLE_NAME = 'requests' AND COLUMN_NAME = 'operation_id'
);
SET @stmt = IF(@req_op_col = 0,
    'ALTER TABLE requests ADD COLUMN operation_id INT NULL AFTER user_id, ADD INDEX idx_requests_operation (operation_id), ADD CONSTRAINT fk_requests_operation FOREIGN KEY (operation_id) REFERENCES relief_operations(operation_id) ON DELETE SET NULL ON UPDATE CASCADE',
    'SELECT "requests.operation_id already exists" AS info'
);
PREPARE exec_sql FROM @stmt;
EXECUTE exec_sql;
DEALLOCATE PREPARE exec_sql;

SET @vd_op_col = (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = 'reliefx_db' AND TABLE_NAME = 'vehicle_dispatches' AND COLUMN_NAME = 'operation_id'
);
SET @stmt = IF(@vd_op_col = 0,
    'ALTER TABLE vehicle_dispatches ADD COLUMN operation_id INT NULL AFTER request_id, ADD INDEX idx_vd_operation (operation_id), ADD CONSTRAINT fk_vd_operation FOREIGN KEY (operation_id) REFERENCES relief_operations(operation_id) ON DELETE SET NULL ON UPDATE CASCADE',
    'SELECT "vehicle_dispatches.operation_id already exists" AS info'
);
PREPARE exec_sql FROM @stmt;
EXECUTE exec_sql;
DEALLOCATE PREPARE exec_sql;
