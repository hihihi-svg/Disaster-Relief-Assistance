-- =============================================================================
-- ROLLBACK SCRIPT FOR Migration 006_external_facilities_and_geo.sql
-- =============================================================================

USE reliefx_db;

DROP TABLE IF EXISTS external_facilities;

SET @rc_lat = (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'reliefx_db' AND TABLE_NAME = 'relief_centers' AND COLUMN_NAME = 'latitude');
SET @stmt = IF(@rc_lat > 0, 'ALTER TABLE relief_centers DROP COLUMN latitude, DROP COLUMN longitude', 'SELECT "skip rc"');
PREPARE exec_sql FROM @stmt; EXECUTE exec_sql; DEALLOCATE PREPARE exec_sql;

SET @shel_lat = (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'reliefx_db' AND TABLE_NAME = 'shelters' AND COLUMN_NAME = 'latitude');
SET @stmt = IF(@shel_lat > 0, 'ALTER TABLE shelters DROP COLUMN latitude, DROP COLUMN longitude, DROP COLUMN osm_id', 'SELECT "skip shel"');
PREPARE exec_sql FROM @stmt; EXECUTE exec_sql; DEALLOCATE PREPARE exec_sql;

SET @hosp_lat = (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'reliefx_db' AND TABLE_NAME = 'hospitals' AND COLUMN_NAME = 'latitude');
SET @stmt = IF(@hosp_lat > 0, 'ALTER TABLE hospitals DROP COLUMN latitude, DROP COLUMN longitude, DROP COLUMN osm_id', 'SELECT "skip hosp"');
PREPARE exec_sql FROM @stmt; EXECUTE exec_sql; DEALLOCATE PREPARE exec_sql;
