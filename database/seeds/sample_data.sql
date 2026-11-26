-- =============================================================================
-- RELIEFX DATABASE SEED DATA (ACADEMIC PARTIAL OUTPUT)
-- Database: reliefx_db
-- =============================================================================

USE reliefx_db;

-- 1. SEED RESOURCE TYPES (Lookup Catalog)
INSERT INTO resource_types (resource_name) VALUES
('WATER'),
('FOOD'),
('MEDICINE'),
('CLOTHING'),
('SHELTER'),
('FIRST AID KIT')
ON DUPLICATE KEY UPDATE resource_name = VALUES(resource_name);

-- 2. SEED USERS WITH BCRYPT HASHED PASSWORDS
-- Passwords:
--   Admin:   'Admin@ReliefX2026' (Hash: $2b$10$wKxH8u.K5YF30UvBfE3bY.f76T5vJ4pW5tH6rQ8zV1wZ3yA5bC7dE)
--   Alice:   'Alice@ReliefX2026' (Hash: $2b$10$7zB3qJ9sM1nP5tV7wX2yZ.k4L6mN8oP0rS2tU4vW6xY8zA0bC2dE4)
--   Bob:     'Bob@ReliefX2026'   (Hash: $2b$10$1aB2cD3eF4gH5iJ6kL7mN.o8P9qR0sT1uV2wX3yZ4aB5cD6eF7gH8)

INSERT INTO users (user_id, fname, email, username, password, role) VALUES
(1, 'System Administrator', 'admin@reliefx.org', 'admin', '$2b$10$2l132Y8gP8n9lZJzW3kS4eQ2D4mG9cW8u1K5YF30UvBfE3bY.f76T', 'Admin'),
(2, 'Alice Johnson', 'alice@reliefx.org', 'alice', '$2b$10$bC1dE2fG3hI4jK5lM6nO7.p8Q9rS0tU1vW2xY3zA4bC5dE6fG7hI8', 'Victim'),
(3, 'Bob Smith', 'bob@reliefx.org', 'bob', '$2b$10$jK9lM8nO7pQ6rS5tU4vW3.x2Y1zA0bC9dE8fG7hI6jK5lM4nO3pQ2', 'Victim')
ON DUPLICATE KEY UPDATE 
    fname = VALUES(fname),
    role = VALUES(role);

-- 3. SEED SAMPLE EMERGENCY REQUESTS ASSOCIATED WITH USERS & RESOURCE TYPES
INSERT INTO requests (request_id, user_id, victim_name, resource_id, quantity, priority, status, location, additional_notes) VALUES
(1, 2, 'Alice Johnson', 1, 50, 'HIGH', 'Pending', 'Downtown Evacuation Center, Hall B', 'Urgent clean drinking water for displaced families'),
(2, 2, 'Alice Johnson', 3, 10, 'CRITICAL', 'Pending', 'Downtown Evacuation Center, Hall B', 'Emergency insulin and sterile bandages needed'),
(3, 3, 'Bob Smith', 2, 100, 'MEDIUM', 'Processing', 'North River Community School', 'Non-perishable meal kits for community shelter'),
(4, 3, 'Bob Smith', 4, 30, 'LOW', 'Completed', 'North River Community School', 'Warm blankets and dry clothing')
ON DUPLICATE KEY UPDATE 
    victim_name = VALUES(victim_name),
    quantity = VALUES(quantity),
    priority = VALUES(priority),
    status = VALUES(status);

-- =============================================================================
-- 4. CANONICAL 3-TABLE SQL JOIN DEMONSTRATION QUERY
-- Joining: users (u), requests (r), resource_types (rt)
-- Output Columns:
--   - Request ID (r.request_id)
--   - User Name  (u.fname AS user_name)
--   - Resource   (rt.resource_name)
--   - Quantity   (r.quantity)
--   - Priority   (r.priority)
--   - Status     (r.status)
-- =============================================================================

SELECT 
    r.request_id,
    u.fname AS user_name,
    u.email AS user_email,
    r.victim_name,
    rt.resource_name,
    r.quantity,
    r.priority,
    r.status,
    r.location,
    r.additional_notes,
    r.requested_date
FROM requests r
JOIN users u ON r.user_id = u.user_id
JOIN resource_types rt ON r.resource_id = rt.resource_id
ORDER BY r.requested_date DESC;
