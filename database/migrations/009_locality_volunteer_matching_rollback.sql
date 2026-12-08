-- =============================================================================
-- RELIEFX — ROLLBACK FOR MIGRATION 009
-- Safely removes additive locality/demo columns and indexes from `volunteers`.
-- =============================================================================

ALTER TABLE volunteers
    DROP INDEX idx_volunteers_locality_hierarchy,
    DROP INDEX idx_volunteers_geo_coords,
    DROP INDEX idx_volunteers_match_filter,
    DROP COLUMN demo_label,
    DROP COLUMN is_demo,
    DROP COLUMN max_concurrent_assignments,
    DROP COLUMN is_available,
    DROP COLUMN certification_status,
    DROP COLUMN location_source,
    DROP COLUMN location_accuracy,
    DROP COLUMN pin_code,
    DROP COLUMN country,
    DROP COLUMN state,
    DROP COLUMN district,
    DROP COLUMN taluk,
    DROP COLUMN locality;
