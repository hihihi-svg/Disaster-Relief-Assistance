-- =============================================================================
-- RELIEFX DATABASE MIGRATION SCRIPT
-- Migration: 008_agentic_response_system.sql
-- Purpose:
--   Phase 3 Complete AI Replacement & Offline-First Agentic Disaster Response:
--   1. Volunteer & Driver/Vehicle registry extensions (preserves Phase 2 schema)
--   2. Local audio attachment & offline STT transcription metadata
--   3. Agentic AI sessions & strict tool-execution audit trail
--   4. Consolidated response plans, actionable assignments & full dispatch lifecycle
--   5. Offline-capable notification queue & acknowledgement tracking
--   6. Local MySQL geospatial cache synced with MongoDB Atlas for true offline ops
-- Preserves all Phase 1/2 tables, historical emergency_reports, and audit logs.
-- Reversible via 008_agentic_response_system_rollback.sql.
-- =============================================================================

USE reliefx_db;

-- -----------------------------------------------------------------------------
-- 1. ENSURE FULL DISASTER-RESPONSE SKILLS CATALOG
-- -----------------------------------------------------------------------------
INSERT INTO skills (skill_name)
VALUES
    ('First Aid & CPR'),
    ('Emergency Medical Assistance'),
    ('Water Rescue'),
    ('Search & Rescue'),
    ('Logistics & Inventory Distribution'),
    ('Community Food Preparation & Relief'),
    ('Shelter Operations Management'),
    ('Heavy Vehicle Driving & Transport')
ON DUPLICATE KEY UPDATE skill_name = VALUES(skill_name);

-- -----------------------------------------------------------------------------
-- 2. EXTEND VOLUNTEERS REGISTRY (ADDITIVE, NULL-SAFE)
-- -----------------------------------------------------------------------------
ALTER TABLE volunteers
    ADD COLUMN phone VARCHAR(30) NULL AFTER vol_area,
    ADD COLUMN certifications VARCHAR(500) NULL AFTER phone,
    ADD COLUMN specialization VARCHAR(120) NULL AFTER certifications,
    ADD COLUMN verification_status ENUM('Unverified', 'Verified', 'Suspended') NOT NULL DEFAULT 'Unverified' AFTER specialization,
    ADD COLUMN current_latitude DECIMAL(9,6) NULL AFTER verification_status,
    ADD COLUMN current_longitude DECIMAL(9,6) NULL AFTER current_latitude,
    ADD COLUMN last_location_updated_at TIMESTAMP NULL AFTER current_longitude;

-- -----------------------------------------------------------------------------
-- 3. DRIVERS REGISTRY & VEHICLE READINESS EXTENSIONS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS drivers (
    driver_id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    full_name VARCHAR(120) NOT NULL,
    phone VARCHAR(30) NOT NULL,
    license_number VARCHAR(64) NOT NULL UNIQUE,
    license_type VARCHAR(60) NOT NULL DEFAULT 'Commercial / Emergency',
    availability_status ENUM('Available', 'Assigned', 'On_Mission', 'Off_Duty', 'Unavailable') NOT NULL DEFAULT 'Available',
    verification_status ENUM('Unverified', 'Verified', 'Suspended') NOT NULL DEFAULT 'Unverified',
    current_location VARCHAR(150) NULL,
    organization_id INT NULL,
    notes VARCHAR(500) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_drivers_user FOREIGN KEY (user_id)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_drivers_org FOREIGN KEY (organization_id)
        REFERENCES organizations(organization_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_drivers_avail_verif (availability_status, verification_status)
) ENGINE=InnoDB;

ALTER TABLE vehicles
    ADD COLUMN driver_id INT NULL AFTER driver_contact,
    ADD COLUMN equipment_list VARCHAR(500) NULL AFTER vehicle_specifications,
    ADD COLUMN readiness_status ENUM('Ready', 'Needs_Inspection', 'Maintenance', 'Out_of_Service') NOT NULL DEFAULT 'Ready' AFTER veh_status,
    ADD COLUMN last_inspected_at TIMESTAMP NULL AFTER readiness_status,
    ADD COLUMN latitude DECIMAL(9,6) NULL AFTER current_location,
    ADD COLUMN longitude DECIMAL(9,6) NULL AFTER latitude,
    ADD CONSTRAINT fk_vehicles_driver FOREIGN KEY (driver_id)
        REFERENCES drivers(driver_id) ON DELETE SET NULL ON UPDATE CASCADE;

-- -----------------------------------------------------------------------------
-- 4. LOCAL AUDIO UPLOADS & SPEECH-TO-TEXT TRANSCRIPTION RECORDS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS emergency_report_audio (
    audio_id INT AUTO_INCREMENT PRIMARY KEY,
    report_id INT NOT NULL,
    stored_filename VARCHAR(255) NOT NULL,
    original_filename VARCHAR(255) NOT NULL,
    mime_type VARCHAR(100) NOT NULL,
    file_size_bytes INT NOT NULL,
    sha256_hash CHAR(64) NOT NULL,
    transcript_text TEXT NULL,
    transcription_engine VARCHAR(80) NULL,
    transcription_status ENUM('Pending', 'Transcribed', 'Failed') NOT NULL DEFAULT 'Pending',
    transcription_error VARCHAR(500) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_era_report FOREIGN KEY (report_id)
        REFERENCES emergency_reports(report_id) ON DELETE CASCADE ON UPDATE CASCADE,
    INDEX idx_era_report (report_id)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 5. AGENTIC AI SESSIONS & TOOL EXECUTION AUDIT LOGS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_sessions (
    session_id INT AUTO_INCREMENT PRIMARY KEY,
    report_id INT NOT NULL,
    admin_user_id INT NULL,
    model_name VARCHAR(120) NOT NULL,
    agent_mode ENUM('ollama_agent', 'offline_degraded') NOT NULL DEFAULT 'ollama_agent',
    session_status ENUM('Active', 'Needs_Clarification', 'Plan_Generated', 'Approved', 'Executed', 'Closed') NOT NULL DEFAULT 'Active',
    messages_json JSON NOT NULL,
    structured_report_json JSON NULL,
    clarification_questions_json JSON NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_as_report FOREIGN KEY (report_id)
        REFERENCES emergency_reports(report_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_as_admin FOREIGN KEY (admin_user_id)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_as_report (report_id, updated_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS agent_tool_audit_logs (
    tool_log_id INT AUTO_INCREMENT PRIMARY KEY,
    session_id INT NULL,
    report_id INT NULL,
    tool_name VARCHAR(80) NOT NULL,
    arguments_json JSON NULL,
    result_summary_json JSON NULL,
    execution_status ENUM('Success', 'Validation_Error', 'Auth_Denied', 'Error') NOT NULL DEFAULT 'Success',
    latency_ms INT NOT NULL DEFAULT 0,
    actor_user_id INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_atal_session FOREIGN KEY (session_id)
        REFERENCES agent_sessions(session_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_atal_report FOREIGN KEY (report_id)
        REFERENCES emergency_reports(report_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_atal_actor FOREIGN KEY (actor_user_id)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_atal_report_time (report_id, created_at),
    INDEX idx_atal_tool (tool_name)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 6. CONSOLIDATED RESPONSE PLANS & GRANULAR DISPATCH ACTIONS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS response_plans (
    plan_id INT AUTO_INCREMENT PRIMARY KEY,
    report_id INT NOT NULL,
    session_id INT NULL,
    emergency_title VARCHAR(220) NOT NULL,
    disaster_type VARCHAR(80) NOT NULL DEFAULT 'unknown',
    location_text VARCHAR(255) NULL,
    priority ENUM('Critical', 'High', 'Medium', 'Low') NOT NULL DEFAULT 'Medium',
    emergency_summary TEXT NOT NULL,
    reported_needs_json JSON NOT NULL,
    geospatial_findings_json JSON NULL,
    resource_analysis_json JSON NULL,
    gaps_json JSON NULL,
    plan_status ENUM('Proposed', 'Awaiting_Approval', 'Approved', 'Partially_Approved', 'Rejected', 'Executing', 'Completed', 'Cancelled') NOT NULL DEFAULT 'Awaiting_Approval',
    approved_by INT NULL,
    approved_at TIMESTAMP NULL,
    approval_notes VARCHAR(500) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_rp_report FOREIGN KEY (report_id)
        REFERENCES emergency_reports(report_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_rp_session FOREIGN KEY (session_id)
        REFERENCES agent_sessions(session_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_rp_approver FOREIGN KEY (approved_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_rp_report_status (report_id, plan_status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS response_plan_actions (
    action_id INT AUTO_INCREMENT PRIMARY KEY,
    plan_id INT NOT NULL,
    report_id INT NOT NULL,
    action_type ENUM('volunteer_assignment', 'vehicle_dispatch', 'resource_allocation', 'operational_request', 'facility_coordination') NOT NULL,
    target_entity_type VARCHAR(40) NOT NULL,
    target_entity_id INT NULL,
    secondary_entity_id INT NULL,
    title VARCHAR(220) NOT NULL,
    details_json JSON NULL,
    requested_qty INT NULL,
    available_qty INT NULL,
    proposed_qty INT NULL,
    approved_qty INT NULL,
    dispatched_qty INT NULL,
    action_status ENUM('Proposed', 'Awaiting_Approval', 'Approved', 'Assigned', 'Acknowledged', 'En_Route', 'Arrived', 'Completed', 'Cancelled', 'Rejected', 'Failed') NOT NULL DEFAULT 'Awaiting_Approval',
    linked_request_id INT NULL,
    linked_dispatch_id INT NULL,
    linked_allocation_id INT NULL,
    approved_by INT NULL,
    approved_at TIMESTAMP NULL,
    executed_at TIMESTAMP NULL,
    completed_at TIMESTAMP NULL,
    status_notes VARCHAR(500) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_rpa_plan FOREIGN KEY (plan_id)
        REFERENCES response_plans(plan_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_rpa_report FOREIGN KEY (report_id)
        REFERENCES emergency_reports(report_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_rpa_request FOREIGN KEY (linked_request_id)
        REFERENCES requests(request_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_rpa_dispatch FOREIGN KEY (linked_dispatch_id)
        REFERENCES vehicle_dispatches(dispatch_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_rpa_approver FOREIGN KEY (approved_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_rpa_plan_status (plan_id, action_status),
    INDEX idx_rpa_type_target (action_type, target_entity_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS dispatch_notifications (
    notification_id INT AUTO_INCREMENT PRIMARY KEY,
    plan_id INT NULL,
    action_id INT NULL,
    recipient_type ENUM('volunteer', 'driver', 'coordinator') NOT NULL,
    recipient_id INT NULL,
    recipient_name VARCHAR(120) NOT NULL,
    recipient_contact VARCHAR(120) NULL,
    channel ENUM('portal', 'sms_queue', 'phone_log', 'in_app') NOT NULL DEFAULT 'portal',
    message_text TEXT NOT NULL,
    delivery_status ENUM('Queued_Offline', 'Sent', 'Acknowledged', 'Declined', 'Failed') NOT NULL DEFAULT 'Queued_Offline',
    acknowledged_at TIMESTAMP NULL,
    acknowledgement_notes VARCHAR(500) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_dn_plan FOREIGN KEY (plan_id)
        REFERENCES response_plans(plan_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_dn_action FOREIGN KEY (action_id)
        REFERENCES response_plan_actions(action_id) ON DELETE CASCADE ON UPDATE CASCADE,
    INDEX idx_dn_status (delivery_status, created_at),
    INDEX idx_dn_recipient (recipient_type, recipient_id)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 7. LOCAL OFFLINE GEOSPATIAL CACHE (SYNCED WITH MONGODB ATLAS WHEN ONLINE)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS local_geo_hazard_zones (
    zone_id VARCHAR(120) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    hazard_type VARCHAR(60) NOT NULL,
    severity VARCHAR(30) NOT NULL,
    status VARCHAR(30) NOT NULL,
    verification_status VARCHAR(30) NOT NULL,
    geometry_classification VARCHAR(60) NULL,
    geometry_json JSON NOT NULL,
    bbox_min_lon DECIMAL(10,6) NOT NULL,
    bbox_min_lat DECIMAL(10,6) NOT NULL,
    bbox_max_lon DECIMAL(10,6) NOT NULL,
    bbox_max_lat DECIMAL(10,6) NOT NULL,
    source_json JSON NULL,
    synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_lghz_bbox (bbox_min_lon, bbox_max_lon, bbox_min_lat, bbox_max_lat),
    INDEX idx_lghz_type_status (hazard_type, status, verification_status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS local_geo_facilities (
    facility_key VARCHAR(120) PRIMARY KEY,
    source_table VARCHAR(60) NOT NULL,
    source_id VARCHAR(60) NOT NULL,
    source_type VARCHAR(60) NOT NULL,
    name VARCHAR(220) NOT NULL,
    address VARCHAR(255) NULL,
    locality VARCHAR(150) NULL,
    latitude DECIMAL(9,6) NOT NULL,
    longitude DECIMAL(9,6) NOT NULL,
    verification_status VARCHAR(30) NOT NULL,
    is_operational TINYINT(1) NOT NULL DEFAULT 0,
    source_json JSON NULL,
    synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_lgf_coords (latitude, longitude),
    INDEX idx_lgf_verif (is_operational, verification_status)
) ENGINE=InnoDB;
