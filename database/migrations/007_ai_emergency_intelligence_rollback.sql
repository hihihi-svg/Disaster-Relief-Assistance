-- =============================================================================
-- RELIEFX DATABASE MIGRATION ROLLBACK SCRIPT
-- Rollback for: 007_ai_emergency_intelligence.sql
-- =============================================================================

USE reliefx_db;

DROP TABLE IF EXISTS ai_processing_audit_logs;
DROP TABLE IF EXISTS ai_response_recommendations;
DROP TABLE IF EXISTS incident_duplicate_candidates;
DROP TABLE IF EXISTS ai_report_assessments;
DROP TABLE IF EXISTS emergency_reports;
