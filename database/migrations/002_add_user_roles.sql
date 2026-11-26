-- =============================================================================
-- RELIEFX DATABASE MIGRATION SCRIPT
-- Migration: 002_add_user_roles.sql
-- Purpose: Add role column to users table with CHECK constraint.
-- Safe and idempotent execution.
-- =============================================================================

USE reliefx_db;

-- 1. Add role column to users table if not already present
SET @col_exists = (
    SELECT COUNT(*) 
    FROM INFORMATION_SCHEMA.COLUMNS 
    WHERE TABLE_SCHEMA = 'reliefx_db' 
      AND TABLE_NAME = 'users' 
      AND COLUMN_NAME = 'role'
);

SET @stmt = IF(@col_exists = 0,
    'ALTER TABLE users ADD COLUMN role VARCHAR(20) NOT NULL DEFAULT ''Victim'' AFTER password',
    'SELECT "Column role already exists in users table" AS info'
);
PREPARE exec_sql FROM @stmt;
EXECUTE exec_sql;
DEALLOCATE PREPARE exec_sql;

-- 2. Add CHECK constraint on role column to enforce valid system roles
SET @chk_exists = (
    SELECT COUNT(*) 
    FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS 
    WHERE TABLE_SCHEMA = 'reliefx_db' 
      AND TABLE_NAME = 'users' 
      AND CONSTRAINT_NAME = 'chk_user_role'
);

SET @stmt = IF(@chk_exists = 0,
    'ALTER TABLE users ADD CONSTRAINT chk_user_role CHECK (role IN (''Victim'', ''Volunteer'', ''Organization'', ''Admin''))',
    'SELECT "Constraint chk_user_role already exists in users table" AS info'
);
PREPARE exec_sql FROM @stmt;
EXECUTE exec_sql;
DEALLOCATE PREPARE exec_sql;

-- 3. Verify column and constraint configuration
SELECT COLUMN_NAME, DATA_TYPE, COLUMN_DEFAULT, IS_NULLABLE 
FROM INFORMATION_SCHEMA.COLUMNS 
WHERE TABLE_SCHEMA = 'reliefx_db' 
  AND TABLE_NAME = 'users' 
  AND COLUMN_NAME = 'role';
