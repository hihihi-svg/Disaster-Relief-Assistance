-- =============================================================================
-- RELIEFX MIGRATION 001: NORMALIZE SCHEMA & 1NF SKILLS DECOMPOSITION
-- Version: 001
-- Target Database: reliefx_db
-- Description: Migrates legacy table structures to canonical lowercase snake_case,
--              decomposes volunteer skills from comma-separated strings into
--              normalized skills and volunteer_skills junction tables (1NF),
--              and adds missing cascading foreign keys and performance indexes.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- PRE-MIGRATION BACKUP PROCEDURE (Execute via CLI before running this script)
-- -----------------------------------------------------------------------------
-- Windows / Linux Terminal:
-- mysqldump -u root -p --single-transaction --routines --triggers reliefx_db > reliefx_db_backup_pre_migration_001.sql
-- -----------------------------------------------------------------------------

USE reliefx_db;

SET FOREIGN_KEY_CHECKS = 0;

-- -----------------------------------------------------------------------------
-- STEP 1: RENAME LEGACY TABLES TO CANONICAL LOWERCASE SNAKE_CASE (IF PRESENT)
-- -----------------------------------------------------------------------------
DROP PROCEDURE IF EXISTS sp_safe_rename_table;
DELIMITER $$
CREATE PROCEDURE sp_safe_rename_table(IN old_tbl VARCHAR(64), IN new_tbl VARCHAR(64))
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = DATABASE() AND table_name = old_tbl
    ) AND NOT EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = DATABASE() AND table_name = new_tbl
    ) THEN
        SET @sql = CONCAT('RENAME TABLE `', old_tbl, '` TO `', new_tbl, '`');
        PREPARE stmt FROM @sql;
        EXECUTE stmt;
        DEALLOCATE PREPARE stmt;
    END IF;
END$$
DELIMITER ;

CALL sp_safe_rename_table('Users', 'users');
CALL sp_safe_rename_table('ResourceType', 'resource_types');
CALL sp_safe_rename_table('resourcetype', 'resource_types');
CALL sp_safe_rename_table('Requests', 'requests');
CALL sp_safe_rename_table('Organizations', 'organizations');
CALL sp_safe_rename_table('Donations', 'donations');
CALL sp_safe_rename_table('Volunteer', 'volunteers');
CALL sp_safe_rename_table('volunteer', 'volunteers');
CALL sp_safe_rename_table('Vehicles', 'vehicles');
CALL sp_safe_rename_table('Hospitals', 'hospitals');
CALL sp_safe_rename_table('Shelters', 'shelters');
CALL sp_safe_rename_table('Resources', 'resources');
CALL sp_safe_rename_table('ReliefCenters', 'relief_centers');

DROP PROCEDURE IF EXISTS sp_safe_rename_table;

-- -----------------------------------------------------------------------------
-- STEP 2: CREATE NORMALIZED SKILL TABLES (1NF)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS skills (
    skill_id INT AUTO_INCREMENT PRIMARY KEY,
    skill_name VARCHAR(100) NOT NULL UNIQUE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS volunteer_skills (
    volunteer_id INT NOT NULL,
    skill_id INT NOT NULL,
    assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (volunteer_id, skill_id),
    CONSTRAINT fk_migration_vol_skills_vol FOREIGN KEY (volunteer_id) 
        REFERENCES volunteers(volunteer_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_migration_vol_skills_skill FOREIGN KEY (skill_id) 
        REFERENCES skills(skill_id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- STEP 3: MIGRATE COMMA-SEPARATED SKILLS INTO NORMALIZED JUNCTION TABLE
-- -----------------------------------------------------------------------------
DROP PROCEDURE IF EXISTS sp_migrate_volunteer_skills;
DELIMITER $$
CREATE PROCEDURE sp_migrate_volunteer_skills()
BEGIN
    DECLARE done INT DEFAULT FALSE;
    DECLARE v_vol_id INT;
    DECLARE v_skills_str VARCHAR(255);
    DECLARE v_single_skill VARCHAR(100);
    DECLARE v_comma_pos INT;
    DECLARE v_skill_id INT;
    
    -- Cursor over volunteers that have skills data
    DECLARE cur_vols CURSOR FOR 
        SELECT volunteer_id, skills 
        FROM volunteers 
        WHERE skills IS NOT NULL AND TRIM(skills) != '';
    DECLARE CONTINUE HANDLER FOR NOT FOUND SET done = TRUE;

    -- Backup legacy skills before altering column
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = DATABASE() AND table_name = 'volunteers' AND column_name = 'skills'
    ) THEN
        CREATE TABLE IF NOT EXISTS _backup_volunteers_skills_legacy (
            volunteer_id INT PRIMARY KEY,
            skills_raw VARCHAR(255),
            migrated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );

        INSERT IGNORE INTO _backup_volunteers_skills_legacy (volunteer_id, skills_raw)
        SELECT volunteer_id, skills FROM volunteers WHERE skills IS NOT NULL;

        OPEN cur_vols;
        read_loop: LOOP
            FETCH cur_vols INTO v_vol_id, v_skills_str;
            IF done THEN
                LEAVE read_loop;
            END IF;

            -- String parsing loop for comma-separated tokens
            WHILE CHAR_LENGTH(v_skills_str) > 0 DO
                SET v_comma_pos = LOCATE(',', v_skills_str);
                IF v_comma_pos > 0 THEN
                    SET v_single_skill = TRIM(SUBSTRING(v_skills_str, 1, v_comma_pos - 1));
                    SET v_skills_str = SUBSTRING(v_skills_str, v_comma_pos + 1);
                ELSE
                    SET v_single_skill = TRIM(v_skills_str);
                    SET v_skills_str = '';
                END IF;

                IF CHAR_LENGTH(v_single_skill) > 0 THEN
                    -- Insert skill if new
                    INSERT IGNORE INTO skills (skill_name) VALUES (v_single_skill);
                    SELECT skill_id INTO v_skill_id FROM skills WHERE skill_name = v_single_skill LIMIT 1;
                    
                    -- Link volunteer to skill
                    INSERT IGNORE INTO volunteer_skills (volunteer_id, skill_id) 
                    VALUES (v_vol_id, v_skill_id);
                END IF;
            END WHILE;
        END LOOP;
        CLOSE cur_vols;
    END IF;
END$$
DELIMITER ;

CALL sp_migrate_volunteer_skills();
DROP PROCEDURE IF EXISTS sp_migrate_volunteer_skills;

-- -----------------------------------------------------------------------------
-- STEP 4: ADD UNIQUE AND CHECK CONSTRAINTS SAFELY
-- -----------------------------------------------------------------------------
-- Ensure vehicles registration is unique
DROP PROCEDURE IF EXISTS sp_add_vehicle_unique;
DELIMITER $$
CREATE PROCEDURE sp_add_vehicle_unique()
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.table_constraints 
        WHERE table_schema = DATABASE() AND table_name = 'vehicles' AND constraint_name = 'uq_vehicles_registration'
    ) THEN
        ALTER TABLE vehicles ADD CONSTRAINT uq_vehicles_registration UNIQUE (registration_number);
    END IF;
END$$
DELIMITER ;
CALL sp_add_vehicle_unique();
DROP PROCEDURE IF EXISTS sp_add_vehicle_unique;

-- -----------------------------------------------------------------------------
-- STEP 5: ENSURE ESSENTIAL INDEXES EXIST
-- -----------------------------------------------------------------------------
DROP PROCEDURE IF EXISTS sp_add_index_if_missing;
DELIMITER $$
CREATE PROCEDURE sp_add_index_if_missing(IN tbl_name VARCHAR(64), IN idx_name VARCHAR(64), IN col_defs VARCHAR(255))
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.statistics 
        WHERE table_schema = DATABASE() AND table_name = tbl_name AND index_name = idx_name
    ) THEN
        SET @sql = CONCAT('CREATE INDEX `', idx_name, '` ON `', tbl_name, '` (', col_defs, ')');
        PREPARE stmt FROM @sql;
        EXECUTE stmt;
        DEALLOCATE PREPARE stmt;
    END IF;
END$$
DELIMITER ;

CALL sp_add_index_if_missing('requests', 'idx_requests_user', 'user_id');
CALL sp_add_index_if_missing('requests', 'idx_requests_resource', 'resource_id');
CALL sp_add_index_if_missing('requests', 'idx_requests_status_date', 'status, requested_date');
CALL sp_add_index_if_missing('donations', 'idx_donations_resource', 'resource_id');
CALL sp_add_index_if_missing('donations', 'idx_donations_type', 'donation_type');
CALL sp_add_index_if_missing('volunteers', 'idx_volunteers_user', 'user_id');
CALL sp_add_index_if_missing('vehicles', 'idx_vehicles_user', 'user_id');
CALL sp_add_index_if_missing('vehicles', 'idx_vehicles_org', 'veh_org_id');
CALL sp_add_index_if_missing('resources', 'idx_resources_type', 'resource_id');

DROP PROCEDURE IF EXISTS sp_add_index_if_missing;

SET FOREIGN_KEY_CHECKS = 1;

-- Verification query
SELECT 'Migration 001 completed successfully. Database normalized.' AS status;
