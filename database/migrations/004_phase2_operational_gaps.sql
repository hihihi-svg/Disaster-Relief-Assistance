-- =============================================================================
-- RELIEFX DATABASE MIGRATION SCRIPT
-- Migration: 004_phase2_operational_gaps.sql
-- Purpose:
--   1. Create vehicle_dispatches (relational request-to-vehicle dispatch history)
--   2. Create password_reset_tokens (secure SHA-256 token-backed password reset)
-- Safe and idempotent execution on MySQL 8+ InnoDB.
-- =============================================================================

USE reliefx_db;

-- -----------------------------------------------------------------------------
-- 1. VEHICLE_DISPATCHES (Request-to-Vehicle Dispatch History)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS vehicle_dispatches (
    dispatch_id INT AUTO_INCREMENT PRIMARY KEY,
    request_id INT NOT NULL,
    vehicle_id INT NOT NULL,
    dispatched_by INT NULL,
    dispatch_status ENUM('Dispatched', 'En Route', 'Delivered', 'Cancelled') NOT NULL DEFAULT 'Dispatched',
    notes VARCHAR(255) NULL,
    dispatched_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    completed_at TIMESTAMP NULL,
    CONSTRAINT fk_vd_request FOREIGN KEY (request_id)
        REFERENCES requests(request_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_vd_vehicle FOREIGN KEY (vehicle_id)
        REFERENCES vehicles(vehicle_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT fk_vd_user FOREIGN KEY (dispatched_by)
        REFERENCES users(user_id) ON DELETE SET NULL ON UPDATE CASCADE,
    INDEX idx_vd_request (request_id),
    INDEX idx_vd_vehicle_status (vehicle_id, dispatch_status)
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 2. PASSWORD_RESET_TOKENS (Validated Password Reset Flow)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token_id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    expires_at DATETIME NOT NULL,
    used_at DATETIME NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_prt_user FOREIGN KEY (user_id)
        REFERENCES users(user_id) ON DELETE CASCADE ON UPDATE CASCADE,
    INDEX idx_prt_user (user_id),
    INDEX idx_prt_expires (expires_at)
) ENGINE=InnoDB;
