-- =============================================================================
-- RELIEFX — MIGRATION 009: LOCALITY-AWARE VOLUNTEER MANAGEMENT & MATCHING
-- Additive-only schema enhancement reusing existing `volunteers`, `users`,
-- `skills`, `volunteer_skills`, `volunteer_request_assignment`, and
-- `operation_volunteers` tables (ZERO duplicate tables).
-- =============================================================================

-- 1. Seed additional regional disaster-response skills (idempotent)
INSERT IGNORE INTO skills (skill_name) VALUES
    ('Landslide Rescue'),
    ('Flood Relief'),
    ('Paramedic & Trauma Care'),
    ('Boat Operation'),
    ('Chainsaw & Road Clearance'),
    ('Community Counseling & Translation');

-- 2. Extend existing `volunteers` table with structured locality, availability,
--    certification status, workload limit, and explicit DEMO/SIMULATED flags
ALTER TABLE volunteers
    ADD COLUMN locality VARCHAR(120) NULL AFTER vol_area,
    ADD COLUMN taluk VARCHAR(100) NULL AFTER locality,
    ADD COLUMN district VARCHAR(100) NULL AFTER taluk,
    ADD COLUMN state VARCHAR(80) NOT NULL DEFAULT 'Karnataka' AFTER district,
    ADD COLUMN country VARCHAR(80) NOT NULL DEFAULT 'India' AFTER state,
    ADD COLUMN pin_code VARCHAR(12) NULL AFTER country,
    ADD COLUMN location_accuracy VARCHAR(60) NOT NULL DEFAULT 'approximate_locality' AFTER current_longitude,
    ADD COLUMN location_source VARCHAR(80) NOT NULL DEFAULT 'admin_entry' AFTER location_accuracy,
    ADD COLUMN certification_status ENUM('None', 'Pending', 'Verified', 'Expired') NOT NULL DEFAULT 'None' AFTER certifications,
    ADD COLUMN is_available TINYINT(1) NOT NULL DEFAULT 1 AFTER availability,
    ADD COLUMN max_concurrent_assignments TINYINT UNSIGNED NOT NULL DEFAULT 2 AFTER is_available,
    ADD COLUMN is_demo TINYINT(1) NOT NULL DEFAULT 0 AFTER verification_status,
    ADD COLUMN demo_label VARCHAR(80) NULL AFTER is_demo,
    ADD INDEX idx_volunteers_locality_hierarchy (district, taluk, locality),
    ADD INDEX idx_volunteers_geo_coords (current_latitude, current_longitude),
    ADD INDEX idx_volunteers_match_filter (status, is_available, verification_status, is_demo);
