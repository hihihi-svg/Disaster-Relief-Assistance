-- =============================================================================
-- RELIEFX DATABASE MIGRATION SCRIPT
-- Migration: 003_phase2_workflows.sql
-- Purpose:
--   1. Create volunteer_request_assignment (M:N bridge table matching ER & 3NF/BCNF)
--   2. Create request_status_history (relational audit trail for request lifecycle)
-- Safe and idempotent execution on MySQL 8+ InnoDB.
-- =============================================================================

USE reliefx_db;

-- -----------------------------------------------------------------------------
-- 1. VOLUNTEER_REQUEST_ASSIGNMENT (M:N Bridge Table)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS volunteer_request_assignment (
    volunteer_id INT NOT NULL,
    request_id INT NOT NULL,
    assigned_by INT NULL,
    assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    notes VARCHAR(255) NULL,
    PRIMARY KEY (volunteer_id, request_id),
    CONSTRAINT fk_vra_volunteer FOREIGN KEY (volunteer_id)
        REFERENCES volunteers(volunteer_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_vra_request FOREIGN KEY (request_id)
        REFERENCES requests(request_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_vra_assigned_by FOREIGN KEY (assigned_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_vra_request (request_id)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 2. REQUEST_STATUS_HISTORY (Relational Request Fulfillment Audit Trail)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS request_status_history (
    history_id INT AUTO_INCREMENT PRIMARY KEY,
    request_id INT NOT NULL,
    old_status VARCHAR(30) NULL,
    new_status VARCHAR(30) NOT NULL,
    changed_by INT NULL,
    notes VARCHAR(255) NULL,
    changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_rsh_request FOREIGN KEY (request_id)
        REFERENCES requests(request_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_rsh_user FOREIGN KEY (changed_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_rsh_request_date (request_id, changed_at)
) ENGINE=InnoDB;

-- Seed initial status history for existing requests that do not have any entry yet
INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes, changed_at)
SELECT r.request_id, NULL, r.status, r.user_id, 'Initial request status baseline', r.requested_date
FROM requests r
WHERE NOT EXISTS (
    SELECT 1 FROM request_status_history h WHERE h.request_id = r.request_id
);
