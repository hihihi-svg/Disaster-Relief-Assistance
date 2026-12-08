-- =============================================================================
-- RELIEFX DATABASE MIGRATION SCRIPT
-- Migration: 007_ai_emergency_intelligence.sql
-- Purpose:
--   Additive relational tables for Phase 3 Step 5 — AI-Powered Emergency
--   Intelligence Engine (offline-first intake, structured extraction, triage,
--   duplicate candidates, human-in-the-loop recommendations, and audit trail).
--   Preserves ALL existing Phase 1 / Phase 2 tables and constraints untouched.
-- Reversible via 007_ai_emergency_intelligence_rollback.sql.
-- =============================================================================

USE reliefx_db;

-- -----------------------------------------------------------------------------
-- 1. EMERGENCY_REPORTS (Channel-agnostic normalized report intake)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS emergency_reports (
    report_id INT AUTO_INCREMENT PRIMARY KEY,
    channel ENUM('web', 'sms', 'whatsapp', 'voice', 'phone_call', 'api') NOT NULL DEFAULT 'web',
    channel_message_id VARCHAR(120) NULL,
    submitted_by_user_id INT NULL,
    reporter_name VARCHAR(120) NULL,
    reporter_contact VARCHAR(120) NULL,
    raw_message TEXT NOT NULL,
    reported_location_text VARCHAR(255) NULL,
    reported_latitude DECIMAL(9,6) NULL,
    reported_longitude DECIMAL(9,6) NULL,
    reported_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    ai_processing_status ENUM('Pending', 'Processing', 'Completed', 'Failed', 'Needs_Review') NOT NULL DEFAULT 'Pending',
    linked_request_id INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_er_user FOREIGN KEY (submitted_by_user_id)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_er_request FOREIGN KEY (linked_request_id)
        REFERENCES requests(request_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_er_status_time (ai_processing_status, reported_at),
    INDEX idx_er_channel (channel, channel_message_id)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 2. AI_REPORT_ASSESSMENTS (Structured extraction, triage, geo context & provenance)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_report_assessments (
    assessment_id INT AUTO_INCREMENT PRIMARY KEY,
    report_id INT NOT NULL,
    provider_used VARCHAR(64) NOT NULL,
    model_name VARCHAR(120) NOT NULL,
    used_fallback TINYINT(1) NOT NULL DEFAULT 0,
    fallback_reason VARCHAR(500) NULL,
    extraction_json JSON NOT NULL,
    triage_priority ENUM('Critical', 'High', 'Medium', 'Low', 'Needs review') NOT NULL DEFAULT 'Needs review',
    triage_json JSON NOT NULL,
    geospatial_json JSON NULL,
    confidence_score DECIMAL(4,3) NOT NULL DEFAULT 0.000,
    uncertainty_flags_json JSON NULL,
    processed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_ara_report FOREIGN KEY (report_id)
        REFERENCES emergency_reports(report_id) ON DELETE CASCADE ON UPDATE CASCADE,
    INDEX idx_ara_report_time (report_id, processed_at),
    INDEX idx_ara_priority (triage_priority)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 3. INCIDENT_DUPLICATE_CANDIDATES (Preserves originals; human review & merge)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS incident_duplicate_candidates (
    candidate_id INT AUTO_INCREMENT PRIMARY KEY,
    report_id INT NOT NULL,
    matched_report_id INT NOT NULL,
    similarity_score DECIMAL(4,3) NOT NULL,
    confidence_score DECIMAL(4,3) NOT NULL DEFAULT 0.000,
    matching_reasons_json JSON NOT NULL,
    review_status ENUM('Pending', 'Confirmed_Duplicate', 'Merged', 'Dismissed') NOT NULL DEFAULT 'Pending',
    reviewed_by INT NULL,
    reviewed_at TIMESTAMP NULL,
    review_notes VARCHAR(500) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_dup_pair (report_id, matched_report_id),
    CONSTRAINT fk_idc_report FOREIGN KEY (report_id)
        REFERENCES emergency_reports(report_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_idc_matched FOREIGN KEY (matched_report_id)
        REFERENCES emergency_reports(report_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_idc_reviewer FOREIGN KEY (reviewed_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_idc_status (review_status)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 4. AI_RESPONSE_RECOMMENDATIONS (Human-in-the-loop approval required)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_response_recommendations (
    recommendation_id INT AUTO_INCREMENT PRIMARY KEY,
    report_id INT NOT NULL,
    assessment_id INT NULL,
    recommendation_type VARCHAR(64) NOT NULL,
    title VARCHAR(200) NOT NULL,
    recommendation_text TEXT NOT NULL,
    reasoning TEXT NOT NULL,
    supporting_data_json JSON NULL,
    confidence_score DECIMAL(4,3) NOT NULL DEFAULT 0.000,
    uncertainty_notes TEXT NULL,
    data_freshness VARCHAR(120) NULL,
    requires_human_approval TINYINT(1) NOT NULL DEFAULT 1,
    approval_status ENUM('Pending_Review', 'Approved', 'Rejected', 'Modified') NOT NULL DEFAULT 'Pending_Review',
    reviewed_by INT NULL,
    reviewed_at TIMESTAMP NULL,
    review_notes VARCHAR(500) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_arr_report FOREIGN KEY (report_id)
        REFERENCES emergency_reports(report_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_arr_assessment FOREIGN KEY (assessment_id)
        REFERENCES ai_report_assessments(assessment_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_arr_reviewer FOREIGN KEY (reviewed_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_arr_report_status (report_id, approval_status)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 5. AI_PROCESSING_AUDIT_LOGS (Immutable audit trail of AI & human decisions)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_processing_audit_logs (
    audit_id INT AUTO_INCREMENT PRIMARY KEY,
    report_id INT NOT NULL,
    action VARCHAR(80) NOT NULL,
    actor_user_id INT NULL,
    provider_used VARCHAR(64) NULL,
    model_name VARCHAR(120) NULL,
    details_json JSON NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_apal_report FOREIGN KEY (report_id)
        REFERENCES emergency_reports(report_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_apal_actor FOREIGN KEY (actor_user_id)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_apal_report_time (report_id, created_at)
) ENGINE=InnoDB;
