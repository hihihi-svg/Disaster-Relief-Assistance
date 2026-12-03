-- =============================================================================
-- RELIEFX DATABASE MIGRATION SCRIPT
-- Migration: 006_external_facilities_and_geo.sql
-- Purpose:
--   1. external_facilities — staged OSM / external emergency facilities with provenance
--      (NEVER invents bed capacity, occupancy, or medical operating status)
--   2. Safe additive nullable geo/OSM columns on hospitals, shelters, and relief_centers
-- Safe, idempotent, and reversible (see 006_external_facilities_and_geo_rollback.sql).
-- =============================================================================

USE reliefx_db;

-- -----------------------------------------------------------------------------
-- 1. EXTERNAL_FACILITIES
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

-- -----------------------------------------------------------------------------
-- 2. SAFE ADDITIVE GEO / OSM COLUMNS ON HOSPITALS, SHELTERS & RELIEF_CENTERS
-- -----------------------------------------------------------------------------
SET @hosp_lat = (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'reliefx_db' AND TABLE_NAME = 'hospitals' AND COLUMN_NAME = 'latitude');
SET @stmt = IF(@hosp_lat = 0,
    'ALTER TABLE hospitals ADD COLUMN latitude DECIMAL(9,6) NULL AFTER location, ADD COLUMN longitude DECIMAL(9,6) NULL AFTER latitude, ADD COLUMN osm_id VARCHAR(64) NULL AFTER longitude',
    'SELECT "hospitals geo cols already exist" AS info'
);
PREPARE exec_sql FROM @stmt; EXECUTE exec_sql; DEALLOCATE PREPARE exec_sql;

SET @shel_lat = (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'reliefx_db' AND TABLE_NAME = 'shelters' AND COLUMN_NAME = 'latitude');
SET @stmt = IF(@shel_lat = 0,
    'ALTER TABLE shelters ADD COLUMN latitude DECIMAL(9,6) NULL AFTER address, ADD COLUMN longitude DECIMAL(9,6) NULL AFTER latitude, ADD COLUMN osm_id VARCHAR(64) NULL AFTER longitude',
    'SELECT "shelters geo cols already exist" AS info'
);
PREPARE exec_sql FROM @stmt; EXECUTE exec_sql; DEALLOCATE PREPARE exec_sql;

SET @rc_lat = (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'reliefx_db' AND TABLE_NAME = 'relief_centers' AND COLUMN_NAME = 'latitude');
SET @stmt = IF(@rc_lat = 0,
    'ALTER TABLE relief_centers ADD COLUMN latitude DECIMAL(9,6) NULL AFTER location, ADD COLUMN longitude DECIMAL(9,6) NULL AFTER latitude',
    'SELECT "relief_centers geo cols already exist" AS info'
);
PREPARE exec_sql FROM @stmt; EXECUTE exec_sql; DEALLOCATE PREPARE exec_sql;
