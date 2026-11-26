-- =============================================================================
-- RELIEFX CANONICAL DATABASE SCHEMA
-- Database: reliefx_db
-- Engine: InnoDB | Character Set: utf8mb4 | Collation: utf8mb4_unicode_ci
-- Normalized to 3NF / 1NF Volunteer Skills Decomposition
-- =============================================================================

CREATE DATABASE IF NOT EXISTS reliefx_db
    CHARACTER SET utf8mb4
    COLLATE utf8mb4_unicode_ci;

USE reliefx_db;

-- -----------------------------------------------------------------------------
-- 1. USERS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
    user_id INT AUTO_INCREMENT PRIMARY KEY,
    fname VARCHAR(100) NOT NULL,
    email VARCHAR(100) NOT NULL UNIQUE,
    username VARCHAR(100) NOT NULL UNIQUE,
    password VARCHAR(200) NOT NULL,
    role VARCHAR(20) NOT NULL DEFAULT 'Victim',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_user_role CHECK (role IN ('Victim', 'Volunteer', 'Organization', 'Admin'))
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 2. RESOURCE TYPES (Lookup Catalog)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS resource_types (
    resource_id INT AUTO_INCREMENT PRIMARY KEY,
    resource_name VARCHAR(50) NOT NULL UNIQUE
) ENGINE=InnoDB;

-- Baseline catalog seed
INSERT INTO resource_types (resource_name)
VALUES ('WATER'), ('FOOD'), ('MEDICINE'), ('CLOTHING'), ('SHELTER'), ('FIRST AID KIT')
ON DUPLICATE KEY UPDATE resource_name = VALUES(resource_name);

-- -----------------------------------------------------------------------------
-- 3. SKILLS (Normalized 1NF Catalog for Volunteers)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS skills (
    skill_id INT AUTO_INCREMENT PRIMARY KEY,
    skill_name VARCHAR(100) NOT NULL UNIQUE
) ENGINE=InnoDB;

-- Baseline skills seed
INSERT INTO skills (skill_name)
VALUES 
    ('First Aid & CPR'),
    ('Search & Rescue'),
    ('Emergency Medical Assistance'),
    ('Logistics & Inventory Distribution'),
    ('Heavy Vehicle Driving & Transport'),
    ('Shelter Operations Management'),
    ('Community Food Preparation & Relief'),
    ('Emergency Radio & Telecommunications')
ON DUPLICATE KEY UPDATE skill_name = VALUES(skill_name);

-- -----------------------------------------------------------------------------
-- 4. ORGANIZATIONS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS organizations (
    organization_id INT AUTO_INCREMENT PRIMARY KEY,
    organization_name VARCHAR(100) NOT NULL,
    organization_type ENUM('NGO', 'Government', 'International', 'Medical', 'Educational', 'Private', 'Other') NOT NULL,
    contact_person VARCHAR(100) NOT NULL,
    cp_email VARCHAR(100) NOT NULL,
    cp_phone VARCHAR(20) NOT NULL,
    address VARCHAR(150) NOT NULL,
    organization_description VARCHAR(255),
    website VARCHAR(100),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- 5. REQUESTS (Emergency Aid Submissions)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS requests (
    request_id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    victim_name VARCHAR(100) NOT NULL,
    resource_id INT NOT NULL,
    quantity INT NOT NULL,
    priority ENUM('LOW', 'MEDIUM', 'HIGH', 'CRITICAL') NOT NULL DEFAULT 'MEDIUM',
    location VARCHAR(150) NOT NULL,
    additional_notes TEXT,
    requested_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    status ENUM('Pending', 'Processing', 'Completed') NOT NULL DEFAULT 'Pending',
    CONSTRAINT fk_requests_user FOREIGN KEY (user_id) 
        REFERENCES users(user_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_requests_resource FOREIGN KEY (resource_id) 
        REFERENCES resource_types(resource_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT chk_requests_quantity CHECK (quantity > 0)
) ENGINE=InnoDB;

CREATE INDEX idx_requests_user ON requests(user_id);
CREATE INDEX idx_requests_resource ON requests(resource_id);
CREATE INDEX idx_requests_status_date ON requests(status, requested_date);

-- -----------------------------------------------------------------------------
-- 6. DONATIONS (Monetary and Material Contributions)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS donations (
    donation_id INT AUTO_INCREMENT PRIMARY KEY,
    donar_name VARCHAR(100) NOT NULL,
    donar_email VARCHAR(100),
    donar_phone VARCHAR(20),
    donar_organization_name VARCHAR(100),
    resource_id INT,
    donation_type ENUM('WATER', 'FOOD', 'MEDICINE', 'CLOTHING', 'SHELTER', 'FIRST AID KIT', 'MONEY') NOT NULL,
    donation_amount INT DEFAULT 0,
    donation_type_qty INT DEFAULT 0,
    description VARCHAR(255),
    status ENUM('Sent', 'Processed') NOT NULL DEFAULT 'Sent',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_donations_resource FOREIGN KEY (resource_id) 
        REFERENCES resource_types(resource_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT chk_donations_amount CHECK (donation_amount >= 0),
    CONSTRAINT chk_donations_qty CHECK (donation_type_qty >= 0)
) ENGINE=InnoDB;

CREATE INDEX idx_donations_resource ON donations(resource_id);
CREATE INDEX idx_donations_type ON donations(donation_type);
CREATE INDEX idx_donations_status ON donations(status);

-- -----------------------------------------------------------------------------
-- 7. VOLUNTEERS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS volunteers (
    volunteer_id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    vol_org VARCHAR(100),
    availability ENUM('Full-time', 'Part-time', 'Weekends only', 'On-call') NOT NULL DEFAULT 'On-call',
    vol_area VARCHAR(100),
    status ENUM('Active', 'Inactive', 'Currently on mission') NOT NULL DEFAULT 'Active',
    emg_name VARCHAR(100) NOT NULL,
    emg_number VARCHAR(20) NOT NULL,
    registered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_volunteers_user FOREIGN KEY (user_id) 
        REFERENCES users(user_id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE INDEX idx_volunteers_user ON volunteers(user_id);
CREATE INDEX idx_volunteers_status ON volunteers(status);

-- -----------------------------------------------------------------------------
-- 8. VOLUNTEER_SKILLS (Decomposed 1NF Junction Table)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS volunteer_skills (
    volunteer_id INT NOT NULL,
    skill_id INT NOT NULL,
    assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (volunteer_id, skill_id),
    CONSTRAINT fk_vol_skills_vol FOREIGN KEY (volunteer_id) 
        REFERENCES volunteers(volunteer_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_vol_skills_skill FOREIGN KEY (skill_id) 
        REFERENCES skills(skill_id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE INDEX idx_vol_skills_skill ON volunteer_skills(skill_id);

-- -----------------------------------------------------------------------------
-- 9. VEHICLES
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS vehicles (
    vehicle_id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    vehicle_type ENUM('ambulance', 'truck', 'boat', 'helicopter', 'other') NOT NULL,
    registration_number VARCHAR(50) NOT NULL UNIQUE,
    capacity INT NOT NULL,
    veh_org_id INT,
    current_location VARCHAR(100),
    veh_status ENUM('available', 'in-use', 'maintenance') NOT NULL DEFAULT 'available',
    vehicle_specifications VARCHAR(255),
    driver_name VARCHAR(100),
    driver_contact VARCHAR(20),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_vehicles_user FOREIGN KEY (user_id) 
        REFERENCES users(user_id) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT fk_vehicles_org FOREIGN KEY (veh_org_id) 
        REFERENCES organizations(organization_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT chk_vehicles_capacity CHECK (capacity > 0)
) ENGINE=InnoDB;

CREATE INDEX idx_vehicles_user ON vehicles(user_id);
CREATE INDEX idx_vehicles_org ON vehicles(veh_org_id);
CREATE INDEX idx_vehicles_status ON vehicles(veh_status);

-- -----------------------------------------------------------------------------
-- 10. HOSPITALS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hospitals (
    hospital_id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    capacity INT NOT NULL DEFAULT 0,
    current_occupancy INT NOT NULL DEFAULT 0,
    contact_person VARCHAR(100),
    phone VARCHAR(20) NOT NULL,
    email VARCHAR(100),
    location VARCHAR(150) NOT NULL,
    registration_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_hospitals_capacity CHECK (capacity >= 0),
    CONSTRAINT chk_hospitals_occupancy CHECK (current_occupancy >= 0)
) ENGINE=InnoDB;

CREATE INDEX idx_hospitals_location ON hospitals(location);

-- -----------------------------------------------------------------------------
-- 11. SHELTERS
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shelters (
    shelter_id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    capacity INT NOT NULL DEFAULT 0,
    current_occupancy INT NOT NULL DEFAULT 0,
    contact_person VARCHAR(100),
    phone VARCHAR(20) NOT NULL,
    email VARCHAR(100),
    address VARCHAR(150) NOT NULL,
    registration_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_shelters_capacity CHECK (capacity >= 0),
    CONSTRAINT chk_shelters_occupancy CHECK (current_occupancy >= 0)
) ENGINE=InnoDB;

CREATE INDEX idx_shelters_address ON shelters(address);

-- -----------------------------------------------------------------------------
-- 12. RESOURCES (Warehouse Inventory)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS resources (
    id INT AUTO_INCREMENT PRIMARY KEY,
    resource_id INT NOT NULL,
    quantity INT NOT NULL DEFAULT 0,
    unit VARCHAR(20) NOT NULL,
    expiry_date DATE,
    location VARCHAR(100) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_resources_type FOREIGN KEY (resource_id) 
        REFERENCES resource_types(resource_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT chk_resources_qty CHECK (quantity >= 0)
) ENGINE=InnoDB;

CREATE INDEX idx_resources_type ON resources(resource_id);
CREATE INDEX idx_resources_location ON resources(location);

-- -----------------------------------------------------------------------------
-- 13. RELIEF CENTERS (Facility Coordination)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS relief_centers (
    id INT AUTO_INCREMENT PRIMARY KEY,
    center_name VARCHAR(100),
    location VARCHAR(150),
    hos_id INT,
    res_id INT,
    shel_id INT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_relief_centers_hospital FOREIGN KEY (hos_id) 
        REFERENCES hospitals(hospital_id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_relief_centers_resource FOREIGN KEY (res_id) 
        REFERENCES resources(id) ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT fk_relief_centers_shelter FOREIGN KEY (shel_id) 
        REFERENCES shelters(shelter_id) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB;

CREATE INDEX idx_relief_centers_hospital ON relief_centers(hos_id);
CREATE INDEX idx_relief_centers_shelter ON relief_centers(shel_id);
CREATE INDEX idx_relief_centers_resource ON relief_centers(res_id);
