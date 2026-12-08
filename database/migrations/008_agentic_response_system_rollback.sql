-- =============================================================================
-- RELIEFX DATABASE ROLLBACK SCRIPT
-- Rollback for Migration: 008_agentic_response_system.sql
-- Safely removes only Migration 008 additions without touching Phase 1/2 or 007.
-- =============================================================================

USE reliefx_db;

DROP TABLE IF EXISTS local_geo_facilities;
DROP TABLE IF EXISTS local_geo_hazard_zones;
DROP TABLE IF EXISTS dispatch_notifications;
DROP TABLE IF EXISTS response_plan_actions;
DROP TABLE IF EXISTS response_plans;
DROP TABLE IF EXISTS agent_tool_audit_logs;
DROP TABLE IF EXISTS agent_sessions;
DROP TABLE IF EXISTS emergency_report_audio;

ALTER TABLE vehicles
    DROP FOREIGN KEY fk_vehicles_driver,
    DROP COLUMN driver_id,
    DROP COLUMN equipment_list,
    DROP COLUMN readiness_status,
    DROP COLUMN last_inspected_at,
    DROP COLUMN latitude,
    DROP COLUMN longitude;

DROP TABLE IF EXISTS drivers;

ALTER TABLE volunteers
    DROP COLUMN phone,
    DROP COLUMN certifications,
    DROP COLUMN specialization,
    DROP COLUMN verification_status,
    DROP COLUMN current_latitude,
    DROP COLUMN current_longitude,
    DROP COLUMN last_location_updated_at;
