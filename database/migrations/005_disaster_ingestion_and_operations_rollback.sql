-- =============================================================================
-- ROLLBACK SCRIPT FOR Migration 005_disaster_ingestion_and_operations.sql
-- Safely reverses all schema additions while preserving original 17 tables.
-- =============================================================================

USE reliefx_db;

SET @vd_fk = (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
    WHERE TABLE_SCHEMA = 'reliefx_db' AND TABLE_NAME = 'vehicle_dispatches' AND CONSTRAINT_NAME = 'fk_vd_operation'
);
SET @stmt = IF(@vd_fk > 0, 'ALTER TABLE vehicle_dispatches DROP FOREIGN KEY fk_vd_operation, DROP COLUMN operation_id', 'SELECT "skip vd"');
PREPARE exec_sql FROM @stmt; EXECUTE exec_sql; DEALLOCATE PREPARE exec_sql;

SET @req_fk = (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
    WHERE TABLE_SCHEMA = 'reliefx_db' AND TABLE_NAME = 'requests' AND CONSTRAINT_NAME = 'fk_requests_operation'
);
SET @stmt = IF(@req_fk > 0, 'ALTER TABLE requests DROP FOREIGN KEY fk_requests_operation, DROP COLUMN operation_id', 'SELECT "skip req"');
PREPARE exec_sql FROM @stmt; EXECUTE exec_sql; DEALLOCATE PREPARE exec_sql;

DROP TABLE IF EXISTS operation_audit_logs;
DROP TABLE IF EXISTS operation_resource_allocations;
DROP TABLE IF EXISTS operation_volunteers;
DROP TABLE IF EXISTS relief_operations;
DROP TABLE IF EXISTS disaster_events;
DROP TABLE IF EXISTS data_import_runs;
