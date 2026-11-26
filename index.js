const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express = require('express');
const bcrypt = require('bcrypt');
const session = require('express-session');
const db = require('./db');
const app = express();
const port = process.env.PORT || 3000;

// Middleware
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Session secret validation
const sessionSecret = process.env.SESSION_SECRET;
const isPlaceholderSecret = !sessionSecret || 
    sessionSecret === 'replace_with_a_long_random_secret' || 
    sessionSecret === 'your_secret_key';

if (process.env.NODE_ENV === 'production' && isPlaceholderSecret) {
    console.error('FATAL: A strong, unique SESSION_SECRET environment variable is required in production.');
    process.exit(1);
}

if (isPlaceholderSecret) {
    console.warn('WARNING: Running with default development session secret. Configure SESSION_SECRET in .env for security.');
}

// Session configuration with security hardening
// NOTE: MemoryStore is utilized for development/testing.
// In production, configure a persistent, distributed store (e.g. express-mysql-session or connect-redis)
// to prevent memory leaks and maintain session state across restarts/clusters.
app.use(session({
    name: 'reliefx_session_id', // Obscure framework cookie signature (replaces connect.sid)
    secret: sessionSecret || 'reliefx_development_secret_key_change_in_production_987654321',  
    resave: false,
    saveUninitialized: false, // Prevent persisting empty unauthenticated sessions
    cookie: { 
        httpOnly: true, // Prevent cross-site scripting (XSS) cookie theft
        sameSite: 'lax', // CSRF defense while permitting standard top-level navigation
        secure: process.env.NODE_ENV === 'production', // Enforce HTTPS-only transmission in production
        maxAge: 24 * 60 * 60 * 1000 // 24-hour expiration
    }
}));

// =============================================================================
// AUTHENTICATION & ROLE-BASED ACCESS CONTROL (RBAC) MIDDLEWARE
// Supported Roles: 'Admin', 'Volunteer', 'Victim', 'Organization'
// =============================================================================

const isAuthenticated = (req, res, next) => {
    if (req.session && req.session.user && req.session.user.user_id) {
        return next();
    }
    if (req.xhr || req.headers['content-type']?.includes('application/json') || req.path.startsWith('/dashboard/')) {
        return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }
    res.redirect('/login');
};

const isAdmin = (req, res, next) => {
    if (!req.session || !req.session.user || !req.session.user.user_id) {
        if (req.xhr || req.headers['content-type']?.includes('application/json') || req.path.startsWith('/dashboard/')) {
            return res.status(401).json({ error: 'Unauthorized: Authentication required' });
        }
        return res.redirect('/login');
    }
    if (req.session.user.role === 'Admin') {
        return next();
    }
    if (req.xhr || req.headers['content-type']?.includes('application/json') || req.path.startsWith('/dashboard/')) {
        return res.status(403).json({ error: 'Forbidden: Administrator privileges required' });
    }
    res.status(403).send('Forbidden: Administrator privileges required.');
};

const isVolunteer = (req, res, next) => {
    if (!req.session || !req.session.user || !req.session.user.user_id) {
        return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }
    if (req.session.user.role === 'Volunteer' || req.session.user.role === 'Admin') {
        return next();
    }
    res.status(403).json({ error: 'Forbidden: Volunteer privileges required' });
};

const isVictim = (req, res, next) => {
    if (!req.session || !req.session.user || !req.session.user.user_id) {
        return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }
    if (req.session.user.role === 'Victim' || req.session.user.role === 'Admin') {
        return next();
    }
    res.status(403).json({ error: 'Forbidden: Victim privileges required' });
};

// Routes for HTML files
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/signup', (req, res) => res.sendFile(path.join(__dirname, 'signup.html')));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'loginpage.html')));
app.get('/requesthelp', (req, res) => res.sendFile(path.join(__dirname, 'requesthelp.html')));
app.get('/checkstatus', (req, res) => res.sendFile(path.join(__dirname, 'checkstatus.html')));
app.get('/volunteer', (req, res) => res.sendFile(path.join(__dirname, 'volunteer.html')));
app.get('/about', (req, res) => res.sendFile(path.join(__dirname, 'about.html')));
app.get('/reliefcenters', (req, res) => res.sendFile(path.join(__dirname, 'reliefcenters.html')));

// Dashboard administrative access guard (protects HTML page and all /dashboard/* endpoints)
app.use('/dashboard', isAdmin);
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'dashboard.html')));

// Test DB connection
app.get('/test-db', async (req, res) => {
    try {
        const [results] = await db.query('SELECT 1 + 1 AS result');
        res.send(`DB is working! Result: ${results[0].result}`);
    } catch (err) {
        console.error('Database error:', err);
        res.status(500).send('DB connection failed');
    }
});

// Login endpoint
app.post('/login', async (req, res) => {
    const { usernameOrEmail, password } = req.body;

    if (!usernameOrEmail || !password) {
        return res.status(400).send('Username/email and password are required');
    }

    try {
        const [results] = await db.query(
            'SELECT user_id, fname, email, username, password, role FROM users WHERE email = ? OR username = ?',
            [usernameOrEmail, usernameOrEmail]
        );

        if (results.length === 0) {
            return res.status(401).send('Invalid username/email or password');
        }

        const user = results[0];
        let isMatch = false;

        // Detect if stored password is a bcrypt hash ($2a$, $2b$, $2y$)
        const isBcryptHash = user.password && /^\$2[aby]\$\d{2}\$/.test(user.password);

        if (isBcryptHash) {
            isMatch = await bcrypt.compare(password, user.password);
        } else {
            // Transitional verification for legacy accounts: verify plaintext and auto-upgrade to bcrypt
            if (password === user.password) {
                isMatch = true;
                try {
                    const upgradedHash = await bcrypt.hash(password, 10);
                    await db.query('UPDATE users SET password = ? WHERE user_id = ?', [upgradedHash, user.user_id]);
                } catch (upgradeErr) {
                    console.error('Password hash upgrade failed:', upgradeErr.message);
                }
            }
        }

        if (!isMatch) {
            return res.status(401).send('Invalid username/email or password');
        }

        // Regenerate session ID to mitigate session fixation attacks
        req.session.regenerate((err) => {
            if (err) {
                console.error('Session regeneration error:', err);
                return res.status(500).send('Internal server error');
            }

            // Set user session with role
            req.session.user = {
                user_id: user.user_id,
                name: user.fname,
                email: user.email,
                username: user.username,
                role: user.role || 'Victim'
            };

            req.session.save((saveErr) => {
                if (saveErr) {
                    console.error('Session save error:', saveErr);
                    return res.status(500).send('Internal server error');
                }

                if (req.headers['content-type']?.includes('application/json') || req.xhr) {
                    return res.status(200).json({ 
                        message: 'Login successful',
                        user: {
                            user_id: user.user_id,
                            name: user.fname,
                            email: user.email,
                            username: user.username,
                            role: user.role || 'Victim'
                        }
                    });
                }
                res.redirect('/');
            });
        });
    } catch (err) {
        console.error('Login error:', err);
        res.status(500).send('Internal server error');
    }
});

// Signup endpoint
app.post('/signup', async (req, res) => {
    const { fullName, signupEmail, signupPassword, role } = req.body;

    if (!fullName || !signupEmail || !signupPassword) {
        return res.status(400).send('All fields are required.');
    }

    // Security: Prohibit self-assignment of Admin privileges during public signup
    if (role && role.toLowerCase() === 'admin') {
        return res.status(403).send('Self-assignment of Admin role is prohibited.');
    }

    // Role validation: support Victim, Volunteer, Organization; default to Victim
    const validRoles = ['Victim', 'Volunteer', 'Organization'];
    const assignedRole = (role && validRoles.includes(role)) ? role : 'Victim';

    try {
        const [rows] = await db.query('SELECT user_id FROM users WHERE email = ?', [signupEmail]);

        if (rows.length > 0) {
            return res.status(409).send('User already exists with this email.');
        }

        const username = signupEmail.split('@')[0];
        const [usernameCheck] = await db.query('SELECT user_id FROM users WHERE username = ?', [username]);
        const finalUsername = usernameCheck.length > 0 ? `${username}${Math.floor(Math.random() * 1000)}` : username;
        const hashedPassword = await bcrypt.hash(signupPassword, 10);

        await db.query(
            'INSERT INTO users (fname, email, username, password, role) VALUES (?, ?, ?, ?, ?)',
            [fullName, signupEmail, finalUsername, hashedPassword, assignedRole]
        );

        res.status(201).send('User registered successfully.');
    } catch (error) {
        console.error('Signup error:', error);
        res.status(500).send('Error during signup. Please try again.');
    }
});

// Submit request endpoint (single instance)
app.post('/submit-request', async (req, res) => {
    const { email, victimName, resourceId, quantity, priority, location, notes } = req.body;

    if (!victimName || !resourceId || !quantity || !priority) {
        return res.status(400).json({ error: 'All required fields must be filled' });
    }

    try {
        let userId = null;

        // Priority 1: Check authenticated session
        if (req.session && req.session.user && req.session.user.user_id) {
            userId = req.session.user.user_id;
        } else if (email) {
            // Priority 2: Lookup user by provided email
            const [userRows] = await db.query('SELECT user_id FROM users WHERE email = ?', [email]);
            if (userRows.length > 0) {
                userId = userRows[0].user_id;
            }
        }

        if (!userId) {
            return res.status(400).json({ error: 'User identification required. Please log in or provide a registered email.' });
        }

        const [result] = await db.query(
            'INSERT INTO requests (user_id, victim_name, resource_id, quantity, priority, location, additional_notes) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [userId, victimName, resourceId, quantity, priority.toUpperCase(), location || '', notes || '']
        );

        res.status(201).json({ 
            message: 'Request submitted successfully',
            requestId: result.insertId
        });
    } catch (error) {
        console.error('Error submitting request:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get requests by email (single instance)
app.get('/get-requests', async (req, res) => {
    const email = req.query.email;

    if (!email) {
        return res.status(400).json({ error: 'Email is required' });
    }

    try {
        const [results] = await db.query(`
            SELECT r.request_id, r.victim_name, rt.resource_name, r.quantity, r.priority, 
                   r.location, r.additional_notes, r.requested_date, r.status, rt.resource_id
            FROM requests r
            JOIN users u ON r.user_id = u.user_id
            JOIN resource_types rt ON r.resource_id = rt.resource_id
            WHERE u.email = ?
            ORDER BY r.requested_date DESC
        `, [email]);

        res.json(results);
    } catch (error) {
        console.error('Error fetching requests:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get single request details
app.get('/get-request/:id', async (req, res) => {
    const requestId = req.params.id;

    try {
        const [results] = await db.query(`
            SELECT r.request_id, r.victim_name, rt.resource_name, r.quantity, r.priority, 
                   r.location, r.additional_notes, r.requested_date, r.status, u.email, rt.resource_id
            FROM requests r
            JOIN users u ON r.user_id = u.user_id
            JOIN resource_types rt ON r.resource_id = rt.resource_id
            WHERE r.request_id = ?
        `, [requestId]);

        if (results.length === 0) {
            return res.status(404).json({ error: 'Request not found' });
        }

        res.json(results[0]);
    } catch (error) {
        console.error('Error fetching request details:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Update request (BOLA Protected: requires authenticated session and ownership/admin authorization)
app.put('/update-request/:id', isAuthenticated, async (req, res) => {
    const requestId = req.params.id;
    const { victimName, resourceId, quantity, priority, location, notes } = req.body;

    if (!victimName || !resourceId || !quantity || !priority) {
        return res.status(400).json({ error: 'All required fields must be filled' });
    }

    try {
        // 1. Fetch target request and verify existence
        const [requestRows] = await db.query('SELECT * FROM requests WHERE request_id = ?', [requestId]);

        if (requestRows.length === 0) {
            return res.status(404).json({ error: 'Request not found' });
        }

        const targetRequest = requestRows[0];
        const sessionUser = req.session.user;

        // 2. Strict authorization: only request owner or Admin can modify
        const isOwner = sessionUser.user_id === targetRequest.user_id;
        const isAdminUser = sessionUser.role === 'Admin';

        if (!isOwner && !isAdminUser) {
            return res.status(403).json({ error: 'Forbidden: You do not have permission to edit this request' });
        }

        // 3. Parameterized execution
        await db.query(`
            UPDATE requests 
            SET victim_name = ?, resource_id = ?, quantity = ?, priority = ?, 
                location = ?, additional_notes = ? 
            WHERE request_id = ?
        `, [victimName, resourceId, quantity, priority.toUpperCase(), location || '', notes || '', requestId]);

        res.json({ message: 'Request updated successfully' });
    } catch (error) {
        console.error('Error updating request:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Delete request (BOLA Protected: requires authenticated session and ownership/admin authorization)
app.delete('/delete-request/:id', isAuthenticated, async (req, res) => {
    const requestId = req.params.id;

    try {
        // 1. Fetch target request and verify existence
        const [requestRows] = await db.query('SELECT * FROM requests WHERE request_id = ?', [requestId]);

        if (requestRows.length === 0) {
            return res.status(404).json({ error: 'Request not found' });
        }

        const targetRequest = requestRows[0];
        const sessionUser = req.session.user;

        // 2. Strict authorization: only request owner or Admin can delete
        const isOwner = sessionUser.user_id === targetRequest.user_id;
        const isAdminUser = sessionUser.role === 'Admin';

        if (!isOwner && !isAdminUser) {
            return res.status(403).json({ error: 'Forbidden: You do not have permission to delete this request' });
        }

        // 3. Parameterized deletion
        await db.query('DELETE FROM requests WHERE request_id = ?', [requestId]);
        res.json({ message: 'Request deleted successfully' });
    } catch (error) {
        console.error('Error deleting request:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Password reset endpoint
app.post('/reset-password', async (req, res) => {
    const { email } = req.body;

    if (!email) {
        return res.status(400).send('Email is required');
    }

    try {
        const [rows] = await db.query('SELECT * FROM users WHERE email = ?', [email]);

        if (rows.length === 0) {
            return res.status(200).send('If your email exists in our database, you will receive a password reset link');
        }

        res.status(200).send('Password reset link sent to your email');
    } catch (error) {
        console.error('Password reset error:', error);
        res.status(500).send('Error processing password reset request');
    }
});

// Logout endpoints (GET and POST) with full session destruction & cookie purging
const handleLogout = (req, res) => {
    if (req.session) {
        req.session.destroy((err) => {
            if (err) {
                console.error('Error destroying session:', err);
                return res.status(500).send('Error logging out');
            }
            res.clearCookie('reliefx_session_id', { path: '/' });
            res.clearCookie('connect.sid', { path: '/' });

            if (req.headers['content-type']?.includes('application/json') || req.xhr) {
                return res.status(200).json({ message: 'Logged out successfully' });
            }
            res.redirect('/login');
        });
    } else {
        res.redirect('/login');
    }
};

app.get('/logout', handleLogout);
app.post('/logout', handleLogout);

//volunteer.html

// Serve static files from the public directory
app.use(express.static('public'));

// Check if user exists endpoint
app.get('/users/check', async (req, res) => {
    const email = req.query.email;

    if (!email) {
        return res.status(400).json({ error: 'Email is required' });
    }

    try {
        const [rows] = await db.query('SELECT user_id FROM users WHERE email = ?', [email]);
        if (rows.length > 0) {
            res.json({ user_id: rows[0].user_id });
        } else {
            res.json({});
        }
    } catch (error) {
        console.error('Error checking user:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Organizations API endpoints - with better error handling and debugging
app.post('/organizations', async (req, res) => {
    console.log('Received organization data:', req.body);
    
    const { 
        organization_name, 
        organization_type, 
        contact_person, 
        cp_email, 
        cp_phone, 
        address, 
        website, 
        organization_description 
    } = req.body;

    // Check each required field individually
    const missingFields = [];
    if (!organization_name) missingFields.push('organization_name');
    if (!organization_type) missingFields.push('organization_type');
    if (!contact_person) missingFields.push('contact_person');
    if (!cp_email) missingFields.push('cp_email');
    if (!cp_phone) missingFields.push('cp_phone');
    if (!address) missingFields.push('address');
    
    if (missingFields.length > 0) {
        console.log('Missing fields:', missingFields);
        return res.status(400).json({ 
            error: `Missing required fields: ${missingFields.join(', ')}`,
            missingFields 
        });
    }

    try {
        const [result] = await db.query(
            'INSERT INTO organizations (organization_name, organization_type, contact_person, cp_email, cp_phone, address, website, organization_description) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [organization_name, organization_type, contact_person, cp_email, cp_phone, address, website || '', organization_description || '']
        );

        console.log('Organization inserted successfully:', result.insertId);
        
        res.status(201).json({ 
            message: 'Organization registered successfully',
            organization_id: result.insertId
        });
    } catch (error) {
        console.error('Error registering organization:', error);
        if (error.code === 'ER_DUP_ENTRY') {
            res.status(409).json({ error: 'This organization already exists' });
        } else {
            res.status(500).json({ error: 'Internal server error', details: error.message });
        }
    }
});

// Donations API endpoints
app.post('/donations', async (req, res) => {
    const { 
        donar_name, 
        donar_email, 
        donar_phone, 
        donar_organization_name, 
        resource_id, 
        donation_type, 
        donation_amount, 
        donation_type_qty, 
        description, 
        status 
    } = req.body;

    // Validate required fields
    if (!donar_name || !donation_type) {
        return res.status(400).json({ error: 'All required fields must be filled' });
    }

    try {
        const [result] = await db.query(
            'INSERT INTO donations (donar_name, donar_email, donar_phone, donar_organization_name, resource_id, donation_type, donation_amount, donation_type_qty, description, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [donar_name, donar_email, donar_phone, donar_organization_name, resource_id, donation_type, donation_amount, donation_type_qty, description, status]
        );

        res.status(201).json({ 
            message: 'Donation submitted successfully',
            donation_id: result.insertId
        });
    } catch (error) {
        console.error('Error submitting donation:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Volunteer API endpoints
app.post('/volunteers', async (req, res) => {
    const { 
        user_id, 
        vol_org, 
        skills, 
        availability, 
        vol_area, 
        status, 
        emg_name, 
        emg_number 
    } = req.body;

    // Validate required fields
    if (!user_id || !skills || !availability || !status || !emg_name || !emg_number) {
        return res.status(400).json({ error: 'All required fields must be filled' });
    }

    try {
        // Check if user exists
        const [userCheck] = await db.query('SELECT user_id FROM users WHERE user_id = ?', [user_id]);
        if (userCheck.length === 0) {
            return res.status(404).json({ error: 'User not found' });
        }

        // Insert into normalized volunteers table
        const [result] = await db.query(
            'INSERT INTO volunteers (user_id, vol_org, availability, vol_area, status, emg_name, emg_number) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [user_id, vol_org || null, availability, vol_area || null, status, emg_name, emg_number]
        );
        const volunteerId = result.insertId;

        // Process and link skills in normalized 1NF junction table (volunteer_skills)
        let skillList = [];
        if (Array.isArray(skills)) {
            skillList = skills;
        } else if (typeof skills === 'string') {
            skillList = skills.split(',').map(s => s.trim()).filter(Boolean);
        }

        for (const skillName of skillList) {
            await db.query('INSERT IGNORE INTO skills (skill_name) VALUES (?)', [skillName]);
            const [skillRow] = await db.query('SELECT skill_id FROM skills WHERE skill_name = ?', [skillName]);
            if (skillRow.length > 0) {
                await db.query('INSERT IGNORE INTO volunteer_skills (volunteer_id, skill_id) VALUES (?, ?)', [volunteerId, skillRow[0].skill_id]);
            }
        }

        res.status(201).json({ 
            message: 'Volunteer registered successfully',
            volunteer_id: volunteerId
        });
    } catch (error) {
        console.error('Error registering volunteer:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get volunteers by user ID (reconstructs skills CSV via GROUP_CONCAT for frontend contract)
app.get('/volunteers/user/:userId', async (req, res) => {
    const userId = req.params.userId;

    try {
        const [results] = await db.query(`
            SELECT v.volunteer_id, v.user_id, v.vol_org, v.availability, v.vol_area, v.status, v.emg_name, v.emg_number,
                   COALESCE(GROUP_CONCAT(s.skill_name SEPARATOR ', '), '') AS skills
            FROM volunteers v
            LEFT JOIN volunteer_skills vs ON v.volunteer_id = vs.volunteer_id
            LEFT JOIN skills s ON vs.skill_id = s.skill_id
            WHERE v.user_id = ?
            GROUP BY v.volunteer_id
        `, [userId]);

        res.json(results);
    } catch (error) {
        console.error('Error fetching volunteers:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Update volunteer status
app.put('/volunteers/:id', async (req, res) => {
    const volunteerId = req.params.id;
    const { availability, status } = req.body;

    if (!availability || !status) {
        return res.status(400).json({ error: 'Availability and status are required' });
    }

    try {
        await db.query(
            'UPDATE volunteers SET availability = ?, status = ? WHERE volunteer_id = ?',
            [availability, status, volunteerId]
        );

        res.json({ message: 'Volunteer record updated successfully' });
    } catch (error) {
        console.error('Error updating volunteer:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Delete volunteer (cascades to volunteer_skills via FK)
app.delete('/volunteers/:id', async (req, res) => {
    const volunteerId = req.params.id;

    try {
        await db.query('DELETE FROM volunteers WHERE volunteer_id = ?', [volunteerId]);
        res.json({ message: 'Volunteer record deleted successfully' });
    } catch (error) {
        console.error('Error deleting volunteer:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Vehicle API endpoints
// Vehicle API endpoints
app.post('/vehicles', async (req, res) => {
    console.log('Received vehicle data:', req.body);
    
    const { 
        user_id, 
        vehicle_type, 
        registration_number, 
        capacity, 
        veh_org_id, 
        current_location, 
        veh_status, 
        vehicle_specifications, 
        driver_name, 
        driver_contact 
    } = req.body;

    // Validate required fields
    const missingFields = [];
    if (!user_id) missingFields.push('user_id');
    if (!vehicle_type) missingFields.push('vehicle_type');
    if (!registration_number) missingFields.push('registration_number');
    if (!capacity) missingFields.push('capacity');
    if (!veh_status) missingFields.push('veh_status');
    
    if (missingFields.length > 0) {
        console.log('Missing fields:', missingFields);
        return res.status(400).json({ 
            error: 'All required fields must be filled',
            missingFields
        });
    }

    try {
        // Check if user exists
        const [userCheck] = await db.query('SELECT user_id FROM users WHERE user_id = ?', [user_id]);
        if (userCheck.length === 0) {
            console.log(`User not found: ${user_id}`);
            return res.status(404).json({ error: 'User not found' });
        }

        // Check if registration number is already in use
        const [regCheck] = await db.query('SELECT vehicle_id FROM vehicles WHERE registration_number = ?', [registration_number]);
        if (regCheck.length > 0) {
            console.log(`Registration number already in use: ${registration_number}`);
            return res.status(409).json({ error: 'Vehicle registration number already in use' });
        }

        // Insert vehicle record - setting veh_org_id to NULL if not provided
        const [result] = await db.query(
            'INSERT INTO vehicles (user_id, vehicle_type, registration_number, capacity, veh_org_id, current_location, veh_status, vehicle_specifications, driver_name, driver_contact) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
                user_id, 
                vehicle_type, 
                registration_number, 
                capacity, 
                veh_org_id || null, 
                current_location || '', 
                veh_status, 
                vehicle_specifications || '', 
                driver_name || '', 
                driver_contact || ''
            ]
        );

        console.log('Vehicle inserted successfully:', result.insertId);

        res.status(201).json({ 
            message: 'Vehicle registered successfully',
            vehicle_id: result.insertId
        });
    } catch (error) {
        console.error('Error registering vehicle:', error);
        
        let errorMessage = 'Internal server error';
        let statusCode = 500;
        
        // Handle specific database errors
        if (error.code === 'ER_NO_REFERENCED_ROW_2') {
            errorMessage = 'Referenced organization does not exist';
            statusCode = 400;
        } else if (error.code === 'ER_DUP_ENTRY') {
            errorMessage = 'This vehicle is already registered';
            statusCode = 409;
        }
        
        res.status(statusCode).json({ 
            error: errorMessage,
            details: error.message
        });
    }
});

// Get vehicles by user ID
app.get('/vehicles/user/:userId', async (req, res) => {
    const userId = req.params.userId;

    try {
        const [results] = await db.query(`
            SELECT v.*, o.organization_name
            FROM vehicles v
            LEFT JOIN organizations o ON v.veh_org_id = o.organization_id
            WHERE v.user_id = ?
        `, [userId]);

        res.json(results);
    } catch (error) {
        console.error('Error fetching vehicles:', error);
        res.status(500).json({ error: 'Internal server error', details: error.message });
    }
});


// Update vehicle status
app.put('/vehicles/:id', async (req, res) => {
    const vehicleId = req.params.id;
    const { veh_status } = req.body;

    if (!veh_status) {
        return res.status(400).json({ error: 'Status is required' });
    }

    try {
        // Check if vehicle exists
        const [vehicleCheck] = await db.query('SELECT vehicle_id FROM vehicles WHERE vehicle_id = ?', [vehicleId]);
        if (vehicleCheck.length === 0) {
            return res.status(404).json({ error: 'Vehicle not found' });
        }

        await db.query(
            'UPDATE vehicles SET veh_status = ? WHERE vehicle_id = ?',
            [veh_status, vehicleId]
        );

        res.json({ message: 'Vehicle record updated successfully' });
    } catch (error) {
        console.error('Error updating vehicle:', error);
        res.status(500).json({ error: 'Internal server error', details: error.message });
    }
});

// Delete vehicle
app.delete('/vehicles/:id', async (req, res) => {
    const vehicleId = req.params.id;

    try {
        // Check if vehicle exists
        const [vehicleCheck] = await db.query('SELECT vehicle_id FROM vehicles WHERE vehicle_id = ?', [vehicleId]);
        if (vehicleCheck.length === 0) {
            return res.status(404).json({ error: 'Vehicle not found' });
        }

        await db.query('DELETE FROM vehicles WHERE vehicle_id = ?', [vehicleId]);
        res.json({ message: 'Vehicle record deleted successfully' });
    } catch (error) {
        console.error('Error deleting vehicle:', error);
        res.status(500).json({ error: 'Internal server error', details: error.message });
    }
});

// Check if user is authenticated
app.get('/check-auth', (req, res) => {
    if (req.session && req.session.user) {
        return res.json({ 
            loggedIn: true,
            user: {
                user_id: req.session.user.user_id,
                name: req.session.user.name,
                email: req.session.user.email,
                username: req.session.user.username,
                role: req.session.user.role
            }
        });
    }
    return res.json({ loggedIn: false });
});

// Middleware to handle .html requests
app.use((req, res, next) => {
    if (req.path.endsWith('.html')) {
        const newPath = req.path.replace('.html', '');
        return res.redirect(newPath);
    }
    next();
});

// Relief Center nnRoutes
// Fetch hospitals
app.get('/hospitals', async (req, res) => {
    try {
        const [results] = await db.query(`
            SELECT name, capacity, current_occupancy, contact_person, phone, location
            FROM hospitals
        `);
        res.json(results);
    } catch (error) {
        console.error('Error fetching hospitals:', error);
        res.status(500).json({ error: 'Failed to fetch hospitals' });
    }
});

// Fetch shelters
app.get('/shelters', async (req, res) => {
    try {
        const [results] = await db.query(`
            SELECT name, capacity, current_occupancy, contact_person, phone, address
            FROM shelters
        `);
        res.json(results);
    } catch (error) {
        console.error('Error fetching shelters:', error);
        res.status(500).json({ error: 'Failed to fetch shelters' });
    }
});

// Fetch resources
app.get('/resources', async (req, res) => {
    try {
        const [results] = await db.query(`
            SELECT r.id, rt.resource_name, r.quantity, r.unit, r.expiry_date, r.location
            FROM resources r
            JOIN resource_types rt ON r.resource_id = rt.resource_id
        `);
        res.json(results);
    } catch (error) {
        console.error('Error fetching resources:', error);
        res.status(500).json({ error: 'Failed to fetch resources' });
    }
});

// Hospital registration endpoint
app.post('/hospitals', async (req, res) => {
    const { name, capacity, current_occupancy, contact_person, phone, email, location } = req.body;

    try {
        await db.query(
            'INSERT INTO hospitals (name, capacity, current_occupancy, contact_person, phone, email, location) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [name, capacity, current_occupancy, contact_person, phone, email, location]
        );
        res.redirect('/reliefcenters?success=true');
    } catch (error) {
        console.error('Error adding hospital:', error);
        res.redirect('/reliefcenters?error=Error%20adding%20hospital');
    }
});

// Add this route to handle both /reliefcenters and /reliefcenters.html
app.get('/reliefcenters', (req, res) => {
    // Check if the request is for .html
    if (req.path.endsWith('.html')) {
        return res.redirect('/reliefcenters');
    }
    res.sendFile(path.join(__dirname, 'reliefcenters.html'));
});

// Shelter registration endpoint
app.post('/shelters', async (req, res) => {
    const { name, capacity, current_occupancy, contact_person, phone, email, address } = req.body;

    try {
        await db.query(
            'INSERT INTO shelters (name, capacity, current_occupancy, contact_person, phone, email, address) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [name, capacity, current_occupancy, contact_person, phone, email, address]
        );
        res.redirect('/reliefcenters?success=true');
    } catch (error) {
        console.error('Error adding shelter:', error);
        res.redirect('/reliefcenters?error=Error%20adding%20shelter');
    }
});

// Resource registration endpoint
app.post('/resources', async (req, res) => {
    const { resource_id, quantity, unit, expiry_date, location } = req.body;

    try {
        await db.query(
            'INSERT INTO resources (resource_id, quantity, unit, expiry_date, location) VALUES (?, ?, ?, ?, ?)',
            [resource_id, quantity, unit, expiry_date, location]
        );
        res.redirect('/reliefcenters?success=true');
    } catch (error) {
        console.error('Error adding resource:', error);
        res.redirect('/reliefcenters?error=Error%20adding%20resource');
    }
});

// Dashboard statistics
app.get('/dashboard/stats', async (req, res) => {
    try {
        // Get total users count
        const [usersCount] = await db.query('SELECT COUNT(*) as count FROM users');
        
        // Get total requests count
        const [allRequestsCount] = await db.query('SELECT COUNT(*) as count FROM requests');
        
        // Get pending requests count
        const [requestsCount] = await db.query('SELECT COUNT(*) as count FROM requests WHERE status = "Pending"');
        
        // Get resource catalog types count
        const [resourceTypesCount] = await db.query('SELECT COUNT(*) as count FROM resource_types');
        
        // Get total resources count
        const [resourcesCount] = await db.query('SELECT COUNT(*) as count FROM resources');
        
        // Get active volunteers count
        const [volunteersCount] = await db.query('SELECT COUNT(*) as count FROM volunteers WHERE status = "Active"');
        
        // Get total donation amount (only when type is MONEY)
        const [donationsAmount] = await db.query('SELECT SUM(donation_amount) as total FROM donations WHERE donation_type = "MONEY"');
        
        // Get total vehicles count
        const [vehiclesCount] = await db.query('SELECT COUNT(*) as count FROM vehicles WHERE veh_status = "available"');

        // Extended DBMS counts
        let totalReliefCenters = 0;
        let totalOrganizations = 0;
        let totalDonationsCount = 0;
        try {
            const [centers] = await db.query('SELECT COUNT(*) as count FROM relief_centers');
            totalReliefCenters = centers[0].count;
        } catch (e) {}
        try {
            const [orgs] = await db.query('SELECT COUNT(*) as count FROM organizations');
            totalOrganizations = orgs[0].count;
        } catch (e) {}
        try {
            const [dons] = await db.query('SELECT COUNT(*) as count FROM donations');
            totalDonationsCount = dons[0].count;
        } catch (e) {}

        res.json({
            totalUsers: usersCount[0].count,
            totalAllRequests: allRequestsCount[0].count,
            totalRequests: requestsCount[0].count,
            totalCatalog: resourceTypesCount[0].count,
            totalResources: resourcesCount[0].count,
            totalVolunteers: volunteersCount[0].count,
            totalDonations: donationsAmount[0].total || 0,
            totalDonationsCount: totalDonationsCount,
            totalReliefCenters: totalReliefCenters,
            totalOrganizations: totalOrganizations,
            totalVehicles: vehiclesCount[0].count
        });
    } catch (error) {
        console.error('Error fetching dashboard stats:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Recent activities for dashboard
app.get('/dashboard/recent-activities', async (req, res) => {
    try {
        // Get recent requests
        const [requests] = await db.query(`
            SELECT 
                'New resource request' as activity,
                u.fname as user,
                rt.resource_name as type,
                r.requested_date as time,
                r.status
            FROM requests r
            JOIN users u ON r.user_id = u.user_id
            JOIN resource_types rt ON r.resource_id = rt.resource_id
            ORDER BY r.requested_date DESC
            LIMIT 5
        `);
        
        // Format the results for the dashboard
        const activities = requests.map(req => ({
            activity: req.activity,
            user: req.user,
            type: req.type,
            time: formatDateTime(req.time),
            status: req.status
        }));
        
        res.json(activities);
    } catch (error) {
        console.error('Error fetching recent activities:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all users for dashboard
app.get('/dashboard/users', async (req, res) => {
    try {
        const [users] = await db.query('SELECT user_id, fname, email, username, role FROM users');
        res.json(users);
    } catch (error) {
        console.error('Error fetching users:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all requests with joined user and resource details for dashboard (3-table SQL JOIN demonstration)
app.get('/dashboard/requests', async (req, res) => {
    try {
        const [requests] = await db.query(`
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
                r.requested_date, 
                rt.resource_id,
                u.user_id
            FROM requests r
            JOIN users u ON r.user_id = u.user_id
            JOIN resource_types rt ON r.resource_id = rt.resource_id
            ORDER BY r.requested_date DESC
        `);
        res.json(requests);
    } catch (error) {
        console.error('Error fetching requests:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all resources with resource names and low stock status for dashboard
app.get('/dashboard/resources', async (req, res) => {
    try {
        const { resource_id, location, low_stock } = req.query;
        let query = `
            SELECT r.id, r.resource_id, rt.resource_name, r.quantity, r.unit, r.location, r.expiry_date,
                   CASE WHEN r.quantity <= 10 THEN 1 ELSE 0 END AS is_low_stock
            FROM resources r
            JOIN resource_types rt ON r.resource_id = rt.resource_id
            WHERE 1=1
        `;
        const params = [];
        if (resource_id) {
            query += ' AND r.resource_id = ?';
            params.push(resource_id);
        }
        if (location) {
            query += ' AND r.location LIKE ?';
            params.push(`%${location}%`);
        }
        if (low_stock === 'true' || low_stock === '1') {
            query += ' AND r.quantity <= 10';
        }
        query += ' ORDER BY r.id DESC';
        const [resources] = await db.query(query, params);
        res.json(resources);
    } catch (error) {
        console.error('Error fetching resources:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all donations with joined resource and request details for dashboard
app.get('/dashboard/donations', async (req, res) => {
    try {
        const [donations] = await db.query(`
            SELECT d.donation_id, d.donar_name, d.donar_email, d.donar_phone, d.donar_organization_name, 
                   d.resource_id, rt.resource_name, d.request_id, req.victim_name, req.location AS request_location,
                   d.donation_type, d.donation_amount, d.donation_type_qty, d.description, d.status, d.created_at
            FROM donations d
            LEFT JOIN resource_types rt ON d.resource_id = rt.resource_id
            LEFT JOIN requests req ON d.request_id = req.request_id
            ORDER BY d.created_at DESC
        `);
        res.json(donations);
    } catch (error) {
        console.error('Error fetching donations:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all volunteers with user names, skills, and organizations for dashboard
app.get('/dashboard/volunteers', async (req, res) => {
    try {
        const [volunteers] = await db.query(`
            SELECT v.volunteer_id, v.user_id, u.fname AS user_name, u.email AS user_email, 
                   v.organization_id, COALESCE(o.organization_name, v.vol_org) AS organization_name, v.vol_org,
                   COALESCE(GROUP_CONCAT(s.skill_name SEPARATOR ', '), '') AS skills,
                   v.availability, v.vol_area, v.status, v.emg_name, v.emg_number, v.registered_at
            FROM volunteers v
            JOIN users u ON v.user_id = u.user_id
            LEFT JOIN organizations o ON v.organization_id = o.organization_id
            LEFT JOIN volunteer_skills vs ON v.volunteer_id = vs.volunteer_id
            LEFT JOIN skills s ON vs.skill_id = s.skill_id
            GROUP BY v.volunteer_id, u.fname, u.email, v.organization_id, o.organization_name
            ORDER BY v.volunteer_id DESC
        `);
        res.json(volunteers);
    } catch (error) {
        console.error('Error fetching volunteers:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all relief centers with joined shelter, hospital, and resource info
app.get('/dashboard/reliefcenters', async (req, res) => {
    try {
        const [centers] = await db.query(`
            SELECT rc.id AS center_id, rc.center_name, rc.location AS center_location,
                   s.shelter_id, s.name AS shelter_name, s.capacity AS shelter_capacity, s.current_occupancy AS shelter_occupancy,
                   h.hospital_id, h.name AS hospital_name, h.capacity AS hospital_capacity, h.current_occupancy AS hospital_occupancy,
                   res.id AS resource_item_id, rt.resource_name, res.quantity AS resource_quantity, rc.created_at
            FROM relief_centers rc
            LEFT JOIN shelters s ON rc.shel_id = s.shelter_id
            LEFT JOIN hospitals h ON rc.hos_id = h.hospital_id
            LEFT JOIN resources res ON rc.res_id = res.id
            LEFT JOIN resource_types rt ON res.resource_id = rt.resource_id
            ORDER BY rc.id DESC
        `);
        res.json(centers);
    } catch (error) {
        console.error('Error fetching relief centers:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all vehicles for dashboard
app.get('/dashboard/vehicles', async (req, res) => {
    try {
        const [vehicles] = await db.query(`
            SELECT v.vehicle_id, v.vehicle_type, v.registration_number, v.capacity, 
                   o.organization_name, v.current_location, v.veh_status, v.driver_name, v.driver_contact
            FROM vehicles v
            LEFT JOIN organizations o ON v.veh_org_id = o.organization_id
        `);
        res.json(vehicles);
    } catch (error) {
        console.error('Error fetching vehicles:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all organizations for dashboard
app.get('/dashboard/organizations', async (req, res) => {
    try {
        const [organizations] = await db.query(`
            SELECT organization_id, organization_name, organization_type, contact_person, 
                   cp_email, cp_phone, address, website
            FROM organizations
        `);
        res.json(organizations);
    } catch (error) {
        console.error('Error fetching organizations:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all hospitals for dashboard
app.get('/dashboard/hospitals', async (req, res) => {
    try {
        const [hospitals] = await db.query(`
            SELECT hospital_id, name, capacity, current_occupancy, contact_person, 
                   phone, email, location
            FROM hospitals
        `);
        res.json(hospitals);
    } catch (error) {
        console.error('Error fetching hospitals:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all shelters for dashboard
app.get('/dashboard/shelters', async (req, res) => {
    try {
        const [shelters] = await db.query(`
            SELECT shelter_id, name, capacity, current_occupancy, contact_person, 
                   phone, email, address
            FROM shelters
        `);
        res.json(shelters);
    } catch (error) {
        console.error('Error fetching shelters:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get resource types for form options
app.get('/resource-types', async (req, res) => {
    try {
        const [resourceTypes] = await db.query('SELECT resource_id, resource_name FROM resource_types');
        res.json(resourceTypes);
    } catch (error) {
        console.error('Error fetching resource types:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Helper function to format date time
function formatDateTime(date) {
    const d = new Date(date);
    const now = new Date();
    
    // Check if it's today
    if (d.toDateString() === now.toDateString()) {
        return `Today, ${d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}`;
    }
    
    // Check if it's yesterday
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) {
        return `Yesterday, ${d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}`;
    }
    
    // Otherwise return the date and time
    return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}`;
}

// Get single entity by ID
app.get('/dashboard/:entityType/:id', async (req, res) => {
    const { entityType, id } = req.params;
    
    try {
        let query = '';
        switch(entityType) {
            case 'users':
                query = 'SELECT * FROM users WHERE user_id = ?';
                break;
            case 'requests':
                query = `
                    SELECT r.*, rt.resource_name
                    FROM requests r
                    JOIN resource_types rt ON r.resource_id = rt.resource_id
                    WHERE r.request_id = ?
                `;
                break;
            case 'resources':
                query = `
                    SELECT r.*, rt.resource_name
                    FROM resources r
                    JOIN resource_types rt ON r.resource_id = rt.resource_id
                    WHERE r.id = ?
                `;
                break;
            case 'donations':
                query = 'SELECT * FROM donations WHERE donation_id = ?';
                break;
            case 'volunteers':
                query = `
                    SELECT v.*, u.fname as user_name,
                           COALESCE(GROUP_CONCAT(s.skill_name SEPARATOR ', '), '') as skills
                    FROM volunteers v
                    JOIN users u ON v.user_id = u.user_id
                    LEFT JOIN volunteer_skills vs ON v.volunteer_id = vs.volunteer_id
                    LEFT JOIN skills s ON vs.skill_id = s.skill_id
                    WHERE v.volunteer_id = ?
                    GROUP BY v.volunteer_id, u.fname
                `;
                break;
            case 'vehicles':
                query = `
                    SELECT v.*, o.organization_name
                    FROM vehicles v
                    LEFT JOIN organizations o ON v.veh_org_id = o.organization_id
                    WHERE v.vehicle_id = ?
                `;
                break;
            case 'organizations':
                query = 'SELECT * FROM organizations WHERE organization_id = ?';
                break;
            case 'hospitals':
                query = 'SELECT * FROM hospitals WHERE hospital_id = ?';
                break;
            case 'shelters':
                query = 'SELECT * FROM shelters WHERE shelter_id = ?';
                break;
            default:
                return res.status(400).json({ error: 'Invalid entity type' });
        }
        
        const [results] = await db.query(query, [id]);
        
        if (results.length === 0) {
            return res.status(404).json({ error: 'Entity not found' });
        }
        
        res.json(results[0]);
    } catch (error) {
        console.error(`Error fetching ${entityType} details:`, error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Update entity by ID
app.put('/dashboard/:entityType/:id', async (req, res) => {
    const { entityType, id } = req.params;
    const updateData = req.body;
    
    try {
        let query = '';
        let params = [];
        
        switch(entityType) {
            case 'resources':
                if (updateData.quantity !== undefined && updateData.quantity < 0) {
                    return res.status(400).json({ error: 'Quantity must be a non-negative number' });
                }
                query = 'UPDATE resources SET quantity = ?, unit = ?, location = ?, expiry_date = ? WHERE id = ?';
                params = [updateData.quantity, updateData.unit, updateData.location, updateData.expiry_date || null, id];
                break;
                
            case 'donations':
                query = `
                    UPDATE donations 
                    SET status = ?, description = ? 
                    WHERE donation_id = ?
                `;
                params = [updateData.status, updateData.description || null, id];
                break;

            case 'reliefcenters':
                query = `
                    UPDATE relief_centers
                    SET center_name = ?, location = ?, hos_id = ?, res_id = ?, shel_id = ?
                    WHERE id = ?
                `;
                params = [
                    updateData.center_name, updateData.location,
                    updateData.hos_id || updateData.hospital_id || null,
                    updateData.res_id || updateData.resource_id || null,
                    updateData.shel_id || updateData.shelter_id || null,
                    id
                ];
                break;
                
            case 'requests':
                query = `
                    UPDATE requests 
                    SET victim_name = ?, quantity = ?, priority = ?, status = ?, 
                        location = ?, additional_notes = ? 
                    WHERE request_id = ?
                `;
                params = [
                    updateData.victim_name, updateData.quantity, updateData.priority, 
                    updateData.status, updateData.location, updateData.additional_notes, id
                ];
                break;
                
            case 'vehicles':
                query = `
                    UPDATE vehicles 
                    SET vehicle_type = ?, registration_number = ?, capacity = ?, 
                        current_location = ?, veh_status = ?, driver_name = ?, driver_contact = ? 
                    WHERE vehicle_id = ?
                `;
                params = [
                    updateData.vehicle_type, updateData.registration_number, updateData.capacity,
                    updateData.current_location, updateData.veh_status, updateData.driver_name,
                    updateData.driver_contact, id
                ];
                break;
                
            case 'volunteers':
                query = `
                    UPDATE volunteers 
                    SET vol_org = ?, availability = ?, vol_area = ?, 
                        status = ?, emg_name = ?, emg_number = ? 
                    WHERE volunteer_id = ?
                `;
                params = [
                    updateData.vol_org, updateData.availability,
                    updateData.vol_area, updateData.status, updateData.emg_name,
                    updateData.emg_number, id
                ];
                break;
                
            case 'hospitals':
                query = `
                    UPDATE hospitals 
                    SET name = ?, capacity = ?, current_occupancy = ?, 
                        contact_person = ?, phone = ?, email = ?, location = ? 
                    WHERE hospital_id = ?
                `;
                params = [
                    updateData.name, updateData.capacity, updateData.current_occupancy,
                    updateData.contact_person, updateData.phone, updateData.email,
                    updateData.location, id
                ];
                break;
                
            case 'organizations':
                query = `
                    UPDATE organizations 
                    SET organization_name = ?, organization_type = ?, contact_person = ?, 
                        cp_email = ?, cp_phone = ?, address = ?, website = ? 
                    WHERE organization_id = ?
                `;
                params = [
                    updateData.organization_name, updateData.organization_type, updateData.contact_person,
                    updateData.cp_email, updateData.cp_phone, updateData.address,
                    updateData.website, id
                ];
                break;
                
            case 'shelters':
                query = `
                    UPDATE shelters 
                    SET name = ?, capacity = ?, current_occupancy = ?, 
                        contact_person = ?, phone = ?, email = ?, address = ? 
                    WHERE shelter_id = ?
                `;
                params = [
                    updateData.name, updateData.capacity, updateData.current_occupancy,
                    updateData.contact_person, updateData.phone, updateData.email,
                    updateData.address, id
                ];
                break;
                
            // More cases can be added for other entity types
                
            default:
                return res.status(400).json({ error: 'Update not implemented for this entity type' });
        }
        
        await db.query(query, params);

        // If volunteer skills were provided in updateData, synchronize volunteer_skills junction table
        if (entityType === 'volunteers' && updateData.skills !== undefined) {
            await db.query('DELETE FROM volunteer_skills WHERE volunteer_id = ?', [id]);
            let skillList = [];
            if (Array.isArray(updateData.skills)) {
                skillList = updateData.skills;
            } else if (typeof updateData.skills === 'string') {
                skillList = updateData.skills.split(',').map(s => s.trim()).filter(Boolean);
            }
            for (const skillName of skillList) {
                await db.query('INSERT IGNORE INTO skills (skill_name) VALUES (?)', [skillName]);
                const [skillRow] = await db.query('SELECT skill_id FROM skills WHERE skill_name = ?', [skillName]);
                if (skillRow.length > 0) {
                    await db.query('INSERT IGNORE INTO volunteer_skills (volunteer_id, skill_id) VALUES (?, ?)', [id, skillRow[0].skill_id]);
                }
            }
        }

        res.json({ message: `${entityType.slice(0, -1)} updated successfully` });
    } catch (error) {
        console.error(`Error updating ${entityType}:`, error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Delete entity by ID
app.delete('/dashboard/:entityType/:id', async (req, res) => {
    const { entityType, id } = req.params;
    
    try {
        let query = '';
        
        switch(entityType) {
            case 'users':
                query = 'DELETE FROM users WHERE user_id = ?';
                break;
            case 'requests':
                query = 'DELETE FROM requests WHERE request_id = ?';
                break;
            case 'resources':
                query = 'DELETE FROM resources WHERE id = ?';
                break;
            case 'donations':
                query = 'DELETE FROM donations WHERE donation_id = ?';
                break;
            case 'volunteers':
                query = 'DELETE FROM volunteers WHERE volunteer_id = ?';
                break;
            case 'vehicles':
                query = 'DELETE FROM vehicles WHERE vehicle_id = ?';
                break;
            case 'organizations':
                query = 'DELETE FROM organizations WHERE organization_id = ?';
                break;
            case 'hospitals':
                query = 'DELETE FROM hospitals WHERE hospital_id = ?';
                break;
            case 'shelters':
                query = 'DELETE FROM shelters WHERE shelter_id = ?';
                break;
            case 'reliefcenters':
                query = 'DELETE FROM relief_centers WHERE id = ?';
                break;
            default:
                return res.status(400).json({ error: 'Invalid entity type' });
        }
        
        await db.query(query, [id]);
        res.json({ message: `${entityType.slice(0, -1)} deleted successfully` });
    } catch (error) {
        console.error(`Error deleting ${entityType}:`, error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Create new entity
app.post('/dashboard/:entityType', async (req, res) => {
    const { entityType } = req.params;
    const entityData = req.body;
    
    try {
        let query = '';
        let params = [];
        
        switch(entityType) {
            case 'resources':
                if (!entityData.resource_id || entityData.quantity === undefined || !entityData.unit || !entityData.location) {
                    return res.status(400).json({ error: 'Missing required resource fields' });
                }
                if (Number(entityData.quantity) < 0) {
                    return res.status(400).json({ error: 'Quantity must be a non-negative number' });
                }
                query = 'INSERT INTO resources (resource_id, quantity, unit, location, expiry_date) VALUES (?, ?, ?, ?, ?)';
                params = [
                    entityData.resource_id,
                    entityData.quantity,
                    entityData.unit,
                    entityData.location,
                    entityData.expiry_date || null
                ];
                break;
                
            case 'organizations':
                if (!entityData.organization_name || !entityData.organization_type || !entityData.contact_person || !entityData.cp_email || !entityData.cp_phone || !entityData.address) {
                    return res.status(400).json({ error: 'Missing required organization fields' });
                }
                query = 'INSERT INTO organizations (organization_name, organization_type, contact_person, cp_email, cp_phone, address, website) VALUES (?, ?, ?, ?, ?, ?, ?)';
                params = [
                    entityData.organization_name,
                    entityData.organization_type,
                    entityData.contact_person,
                    entityData.cp_email,
                    entityData.cp_phone,
                    entityData.address,
                    entityData.website || null
                ];
                break;

            case 'donations':
                if (!entityData.donar_name || !entityData.donation_type) {
                    return res.status(400).json({ error: 'Missing required donation fields' });
                }
                query = `
                    INSERT INTO donations 
                    (donar_name, donar_email, donar_phone, donar_organization_name, resource_id, request_id, donation_type, donation_amount, donation_type_qty, description, status) 
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `;
                params = [
                    entityData.donar_name,
                    entityData.donar_email || null,
                    entityData.donar_phone || null,
                    entityData.donar_organization_name || null,
                    entityData.resource_id || null,
                    entityData.request_id || null,
                    entityData.donation_type,
                    entityData.donation_amount || 0,
                    entityData.donation_type_qty || 0,
                    entityData.description || null,
                    entityData.status || 'Sent'
                ];
                break;

            case 'volunteers':
                if (!entityData.user_id) {
                    return res.status(400).json({ error: 'User ID is required to link volunteer' });
                }
                query = `
                    INSERT INTO volunteers 
                    (user_id, organization_id, vol_org, availability, vol_area, status, emg_name, emg_number) 
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                `;
                params = [
                    entityData.user_id,
                    entityData.organization_id || null,
                    entityData.vol_org || null,
                    entityData.availability || 'On-call',
                    entityData.vol_area || '',
                    entityData.status || 'Active',
                    entityData.emg_name || 'Emergency Contact',
                    entityData.emg_number || '000-000-0000'
                ];
                break;

            case 'reliefcenters':
                if (!entityData.center_name || !entityData.location) {
                    return res.status(400).json({ error: 'Center name and location are required' });
                }
                query = 'INSERT INTO relief_centers (center_name, location, hos_id, res_id, shel_id) VALUES (?, ?, ?, ?, ?)';
                params = [
                    entityData.center_name,
                    entityData.location,
                    entityData.hos_id || entityData.hospital_id || null,
                    entityData.res_id || entityData.resource_id || null,
                    entityData.shel_id || entityData.shelter_id || null
                ];
                break;

            case 'requests':
                if (!entityData.victim_name || !entityData.resource_id || !entityData.quantity || !entityData.location) {
                    return res.status(400).json({ error: 'Missing required request fields' });
                }
                const reqUserId = entityData.user_id || (req.session && req.session.user ? req.session.user.id : 1);
                query = 'INSERT INTO requests (victim_name, user_id, resource_id, quantity, priority, status, location, additional_notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
                params = [
                    entityData.victim_name,
                    reqUserId,
                    entityData.resource_id,
                    entityData.quantity,
                    entityData.priority || 'MEDIUM',
                    entityData.status || 'Pending',
                    entityData.location,
                    entityData.additional_notes || null
                ];
                break;

            case 'vehicles':
                if (!entityData.vehicle_type || !entityData.registration_number || !entityData.capacity) {
                    return res.status(400).json({ error: 'Missing required vehicle fields' });
                }
                query = 'INSERT INTO vehicles (vehicle_type, registration_number, capacity, current_location, veh_status, driver_name, driver_contact) VALUES (?, ?, ?, ?, ?, ?, ?)';
                params = [
                    entityData.vehicle_type,
                    entityData.registration_number,
                    entityData.capacity,
                    entityData.current_location || '',
                    entityData.veh_status || 'available',
                    entityData.driver_name || null,
                    entityData.driver_contact || null
                ];
                break;

            default:
                return res.status(400).json({ error: 'Create not implemented for this entity type' });
        }
        
        const [result] = await db.query(query, params);

        // If volunteer skills were provided in entityData, synchronize volunteer_skills junction table
        if (entityType === 'volunteers' && entityData.skills) {
            let skillList = [];
            if (Array.isArray(entityData.skills)) {
                skillList = entityData.skills;
            } else if (typeof entityData.skills === 'string') {
                skillList = entityData.skills.split(',').map(s => s.trim()).filter(Boolean);
            }
            for (const skillName of skillList) {
                await db.query('INSERT IGNORE INTO skills (skill_name) VALUES (?)', [skillName]);
                const [skillRow] = await db.query('SELECT skill_id FROM skills WHERE skill_name = ?', [skillName]);
                if (skillRow.length > 0) {
                    await db.query('INSERT IGNORE INTO volunteer_skills (volunteer_id, skill_id) VALUES (?, ?)', [result.insertId, skillRow[0].skill_id]);
                }
            }
        }
        res.status(201).json({ 
            message: `${entityType.slice(0, -1)} created successfully`,
            id: result.insertId
        });
    } catch (error) {
        console.error(`Error creating ${entityType}:`, error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Error handler
app.use((err, req, res, next) => {
    console.error(err.stack);
    res.status(500).send('Something broke!');
});

// Conditionally listen when executed directly
if (require.main === module) {
    app.listen(port, () => {
        console.log(`Server is running at http://localhost:${port}`);
    });
}

module.exports = app;

