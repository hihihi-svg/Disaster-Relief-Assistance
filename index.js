const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express = require('express');
const bcrypt = require('bcrypt');
const session = require('express-session');
const db = require('./db');
const { createDisasterOperationsRouter } = require('./routes/disasterOperationsRoutes');
const {
    createEmergencyReportIntakeRouter,
    createAgenticResponseAdminRouter
} = require('./routes/agenticResponseRoutes');
const { syncVolunteerMissionStatus, syncVolunteersForRequest } = require('./services/operationsService');
const { parseCoordinate } = require('./services/disasterIngestionService');
const app = express();
const port = process.env.PORT || 3000;

// Disable weak ETags and prevent stale browser caching on all dynamic API responses
app.set('etag', false);

// Middleware
app.use(express.urlencoded({ extended: true, limit: '20mb' }));
app.use(express.json({ limit: '20mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Enforce fresh database reads (no stale browser/proxy cache) on API & dynamic endpoints
app.use((req, res, next) => {
    const p = req.path || '';
    const isDynamicApi =
        p.startsWith('/dashboard/') ||
        p.startsWith('/api/') ||
        p === '/check-auth' ||
        p === '/resource-types' ||
        p === '/get-requests' ||
        p.startsWith('/get-request/') ||
        p.startsWith('/request-history/') ||
        p.startsWith('/emergency-report-status/') ||
        p === '/hospitals' ||
        p === '/shelters' ||
        p === '/resources' ||
        p === '/donations' ||
        p === '/organizations' ||
        p.startsWith('/volunteers') ||
        p.startsWith('/vehicles') ||
        p.startsWith('/users/');
    if (isDynamicApi) {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
    }
    next();
});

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
    const wantsJson = req.xhr || req.headers['content-type']?.includes('application/json') || req.headers.accept?.includes('application/json') || (req.path || '').startsWith('/dashboard/');
    if (!req.session || !req.session.user || !req.session.user.user_id) {
        if (wantsJson) {
            return res.status(401).json({ error: 'Unauthorized: Authentication required' });
        }
        return res.redirect('/login');
    }
    if (req.session.user.role === 'Admin') {
        return next();
    }
    if (wantsJson) {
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

// Avoid noisy browser 404 console errors for /favicon.ico
app.get('/favicon.ico', (req, res) => res.status(204).end());

// Routes for HTML files
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/signup', (req, res) => res.sendFile(path.join(__dirname, 'signup.html')));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'loginpage.html')));
app.get('/requesthelp', (req, res) => res.sendFile(path.join(__dirname, 'requesthelp.html')));
app.get('/checkstatus', (req, res) => res.sendFile(path.join(__dirname, 'checkstatus.html')));
app.get('/volunteer', (req, res) => res.sendFile(path.join(__dirname, 'volunteer.html')));
app.get('/volunteer-portal', isAuthenticated, (req, res) => res.sendFile(path.join(__dirname, 'volunteer-portal.html')));
app.get('/about', (req, res) => res.sendFile(path.join(__dirname, 'about.html')));
app.get('/reliefcenters', (req, res) => res.sendFile(path.join(__dirname, 'reliefcenters.html')));

// Channel-agnostic emergency report intake (offline-first MySQL persistence)
app.use('/api/emergency-reports', createEmergencyReportIntakeRouter(db));

// Dashboard administrative access guard (protects HTML page and all /dashboard/* endpoints)
app.use('/dashboard', isAdmin);
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'dashboard.html')));
app.use('/dashboard', createDisasterOperationsRouter(db));
app.use('/dashboard/agent', createAgenticResponseAdminRouter(db));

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

        // Log initial status transition in relational history table
        try {
            await db.query(
                'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
                [result.insertId, null, 'Pending', userId, 'Emergency request submitted']
            );
        } catch (histErr) {
            console.warn('Status history insert skipped:', histErr.message);
        }

        res.status(201).json({ 
            message: 'Request submitted successfully',
            requestId: result.insertId
        });
    } catch (error) {
        console.error('Error submitting request:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get requests by email (merges operational requests AND user-submitted emergency reports with live plan status)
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

        const combined = Array.isArray(results) ? results.map(r => ({ ...r, is_emergency_report: false })) : [];

        // Also include emergency reports submitted via the homepage text/audio intake (not yet linked to a `requests` row)
        try {
            const [erRows] = await db.query(`
                SELECT er.report_id, er.reporter_name, er.reporter_contact, er.raw_message,
                       er.reported_location_text, er.reported_at, er.ai_processing_status, er.linked_request_id,
                       COALESCE(u.fname, er.reporter_name, 'Reporter') AS display_name,
                       rp.plan_id, rp.emergency_title, rp.disaster_type, rp.location_text,
                       rp.priority AS plan_priority, rp.plan_status, rp.emergency_summary,
                       (SELECT COUNT(*) FROM response_plan_actions rpa WHERE rpa.plan_id = rp.plan_id) AS actions_count
                FROM emergency_reports er
                LEFT JOIN users u ON er.submitted_by_user_id = u.user_id
                LEFT JOIN response_plans rp ON rp.plan_id = (
                    SELECT MAX(p2.plan_id) FROM response_plans p2 WHERE p2.report_id = er.report_id
                )
                WHERE (LOWER(u.email) = LOWER(?) OR LOWER(er.reporter_contact) = LOWER(?))
                  AND er.linked_request_id IS NULL
                ORDER BY er.reported_at DESC
                LIMIT 50
            `, [email, email]);

            const statusMap = {
                Proposed: 'Pending Approval',
                Awaiting_Approval: 'Pending Approval',
                Approved: 'Approved',
                Partially_Approved: 'Approved',
                Executing: 'Processing',
                Completed: 'Completed',
                Rejected: 'Rejected',
                Cancelled: 'Cancelled'
            };

            if (Array.isArray(erRows)) {
                for (const er of erRows) {
                    const mappedStatus = er.plan_status ? (statusMap[er.plan_status] || er.plan_status) : 'Pending';
                    const disLabel = er.disaster_type && er.disaster_type !== 'unknown'
                        ? `${er.disaster_type.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())} Relief`
                        : 'Emergency Assistance';
                    combined.push({
                        request_id: `ER-${er.report_id}`,
                        report_id: er.report_id,
                        plan_id: er.plan_id || null,
                        is_emergency_report: true,
                        victim_name: er.display_name,
                        resource_name: `${disLabel} (AI Plan)`,
                        quantity: Number(er.actions_count || 1),
                        priority: String(er.plan_priority || 'MEDIUM').toUpperCase(),
                        location: er.location_text || er.reported_location_text || 'Location pending',
                        additional_notes: er.emergency_summary || er.raw_message,
                        requested_date: er.reported_at,
                        status: mappedStatus,
                        plan_status: er.plan_status || 'Pending'
                    });
                }
            }
        } catch (_) {
            // Gracefully ignore when running against minimal Phase 1/2 mock DBs without emergency_reports
        }

        combined.sort((a, b) => new Date(b.requested_date || 0).getTime() - new Date(a.requested_date || 0).getTime());
        res.json(combined);
    } catch (error) {
        console.error('Error fetching requests:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Status history timeline for a user-submitted emergency report (used on /checkstatus)
app.get('/emergency-report-status/:reportId', async (req, res) => {
    const reportId = parseInt(req.params.reportId, 10);
    const email = String(req.query.email || '').trim().toLowerCase();
    const sessUser = req.session && req.session.user;

    if (!Number.isInteger(reportId) || reportId <= 0) {
        return res.status(400).json({ error: 'Valid report ID required' });
    }

    try {
        const [rows] = await db.query(`
            SELECT er.report_id, er.submitted_by_user_id, er.reporter_contact, u.email AS owner_email
            FROM emergency_reports er
            LEFT JOIN users u ON er.submitted_by_user_id = u.user_id
            WHERE er.report_id = ?
        `, [reportId]);
        if (rows.length === 0) return res.status(404).json({ error: 'Emergency report not found' });
        const rep = rows[0];

        const isAdminUser = sessUser && sessUser.role === 'Admin';
        const isSessionOwner = sessUser && (
            (rep.submitted_by_user_id && Number(rep.submitted_by_user_id) === Number(sessUser.user_id)) ||
            (rep.owner_email && rep.owner_email.toLowerCase() === String(sessUser.email || '').toLowerCase()) ||
            (rep.reporter_contact && rep.reporter_contact.toLowerCase() === String(sessUser.email || '').toLowerCase())
        );
        const isEmailMatch = email && (
            (rep.owner_email && rep.owner_email.toLowerCase() === email) ||
            (rep.reporter_contact && rep.reporter_contact.toLowerCase() === email)
        );

        if (!isAdminUser && !isSessionOwner && !isEmailMatch) {
            return res.status(403).json({ error: 'Forbidden: You can only view status history for your own emergency report' });
        }

        const [logs] = await db.query(`
            SELECT action, created_at, details_json
            FROM ai_processing_audit_logs
            WHERE report_id = ?
            ORDER BY created_at DESC, audit_id DESC
            LIMIT 25
        `, [reportId]);

        const labelMap = {
            report_submitted: 'Emergency Report Submitted',
            agent_response_plan_generated: 'AI Response Plan Generated (Awaiting Coordinator Approval)',
            plan_volunteers_added: 'Local Volunteers Added to Response Plan',
            plan_action_approved: 'Relief Action Approved',
            plan_action_rejected: 'Relief Action Rejected',
            response_plan_approved: 'Full Response Plan Approved by Coordinator',
            response_plan_rejected: 'Response Plan Rejected',
            response_plan_executed: 'Relief Dispatches & Resource Allocations Executed',
            dispatch_action_status_updated: 'Field Dispatch Progress Updated'
        };

        res.json(logs.map(l => {
            let det = {};
            try { det = typeof l.details_json === 'string' ? JSON.parse(l.details_json) : (l.details_json || {}); } catch (_) {}
            return {
                old_status: null,
                new_status: labelMap[l.action] || l.action,
                changed_at: l.created_at,
                notes: det.notes || det.planStatus || (det.proposedActionsCount ? `${det.proposedActionsCount} relief action(s) proposed` : '')
            };
        }));
    } catch (error) {
        console.error('Error fetching emergency report status history:', error);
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

// Get request status history (owner by email/session or Admin)
app.get('/request-history/:id', async (req, res) => {
    const requestId = req.params.id;
    const email = req.query.email;

    try {
        const [reqRows] = await db.query(
            'SELECT r.request_id, r.user_id, u.email FROM requests r JOIN users u ON r.user_id = u.user_id WHERE r.request_id = ?',
            [requestId]
        );
        if (reqRows.length === 0) {
            return res.status(404).json({ error: 'Request not found' });
        }
        const target = reqRows[0];
        const sessionUser = req.session && req.session.user;
        const isAuthorized =
            (sessionUser && (sessionUser.role === 'Admin' || sessionUser.user_id === target.user_id)) ||
            (email && email.toLowerCase() === (target.email || '').toLowerCase());

        if (!isAuthorized) {
            return res.status(403).json({ error: 'Forbidden: Provide matching email or log in as owner/admin' });
        }

        const [history] = await db.query(`
            SELECT h.history_id, h.request_id, h.old_status, h.new_status, h.notes, h.changed_at,
                   COALESCE(u.fname, 'System') AS changed_by_name
            FROM request_status_history h
            LEFT JOIN users u ON h.changed_by = u.user_id
            WHERE h.request_id = ?
            ORDER BY h.changed_at DESC, h.history_id DESC
        `, [requestId]);

        res.json(history);
    } catch (error) {
        console.error('Error fetching request history:', error);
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

// =============================================================================
// PASSWORD RESET (VALIDATED TOKEN-BACKED FLOW USING password_reset_tokens)
// =============================================================================

app.post('/reset-password', async (req, res) => {
    const email = req.body.email ? String(req.body.email).trim() : '';

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'A valid email address is required' });
    }

    try {
        const [rows] = await db.query('SELECT user_id, email FROM users WHERE email = ?', [email]);

        if (rows.length === 0) {
            return res.status(200).json({
                message: 'If your email exists in our database, a password reset token has been generated.'
            });
        }

        const user = rows[0];
        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

        await db.query(
            'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
            [user.user_id, tokenHash, expiresAt]
        );

        const payload = {
            message: 'Password reset token generated. Enter the token and your new password within 15 minutes.',
            expiresInMinutes: 15
        };
        if (process.env.NODE_ENV !== 'production') {
            payload.resetToken = rawToken;
        }
        res.status(200).json(payload);
    } catch (error) {
        console.error('Password reset error:', error);
        res.status(500).json({ error: 'Error processing password reset request' });
    }
});

app.post('/reset-password/confirm', async (req, res) => {
    const token = req.body.token ? String(req.body.token).trim() : '';
    const newPassword = req.body.newPassword ? String(req.body.newPassword) : '';

    if (!token) {
        return res.status(400).json({ error: 'Reset token is required' });
    }
    if (newPassword.length < 8) {
        return res.status(400).json({ error: 'New password must be at least 8 characters long' });
    }

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    let conn;
    try {
        conn = await db.getConnection();
        await conn.beginTransaction();

        const [rows] = await conn.query(
            'SELECT token_id, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = ? FOR UPDATE',
            [tokenHash]
        );

        if (rows.length === 0) {
            await conn.rollback();
            return res.status(400).json({ error: 'Invalid password reset token' });
        }

        const tokenRow = rows[0];
        if (tokenRow.used_at) {
            await conn.rollback();
            return res.status(400).json({ error: 'This password reset token has already been used' });
        }
        if (new Date(tokenRow.expires_at) < new Date()) {
            await conn.rollback();
            return res.status(400).json({ error: 'This password reset token has expired' });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await conn.query('UPDATE users SET password = ? WHERE user_id = ?', [hashedPassword, tokenRow.user_id]);
        await conn.query('UPDATE password_reset_tokens SET used_at = NOW() WHERE token_id = ?', [tokenRow.token_id]);

        await conn.commit();
        res.status(200).json({ message: 'Password has been reset successfully. You can now log in.' });
    } catch (error) {
        if (conn) {
            try { await conn.rollback(); } catch (e) {}
        }
        console.error('Password reset confirm error:', error);
        res.status(500).json({ error: 'Failed to reset password' });
    } finally {
        if (conn) conn.release();
    }
});

// =============================================================================
// VOLUNTEER PORTAL APIs (Authenticated & BOLA-Protected)
// =============================================================================

async function resolveVolunteerAccess(req, res, next) {
    if (!req.session || !req.session.user || !req.session.user.user_id) {
        return res.status(401).json({ error: 'Unauthorized: Authentication required' });
    }
    try {
        const userId = req.session.user.user_id;
        const [volRows] = await db.query(`
            SELECT v.volunteer_id, v.user_id, v.vol_org, v.organization_id, v.availability, v.vol_area,
                   v.status, v.emg_name, v.emg_number,
                   COALESCE(o.organization_name, v.vol_org, 'Independent') AS organization_name,
                   COALESCE(GROUP_CONCAT(s.skill_name SEPARATOR ', '), '') AS skills
            FROM volunteers v
            LEFT JOIN organizations o ON v.organization_id = o.organization_id
            LEFT JOIN volunteer_skills vs ON v.volunteer_id = vs.volunteer_id
            LEFT JOIN skills s ON vs.skill_id = s.skill_id
            WHERE v.user_id = ?
            GROUP BY v.volunteer_id, v.user_id, v.vol_org, v.organization_id, v.availability,
                     v.vol_area, v.status, v.emg_name, v.emg_number, o.organization_name
        `, [userId]);

        const isRoleAllowed = req.session.user.role === 'Volunteer' || req.session.user.role === 'Admin';
        if (volRows.length === 0 && !isRoleAllowed) {
            return res.status(403).json({ error: 'Forbidden: Volunteer profile or Volunteer role required' });
        }

        req.volunteerProfiles = volRows;
        return next();
    } catch (error) {
        console.error('Volunteer access check error:', error);
        return res.status(500).json({ error: 'Internal server error' });
    }
}

app.get('/api/volunteer/me', resolveVolunteerAccess, async (req, res) => {
    try {
        const sessionUser = req.session.user;
        const profiles = req.volunteerProfiles || [];
        const volunteerIds = profiles.map(p => p.volunteer_id);

        let assignments = [];
        if (volunteerIds.length > 0) {
            const placeholders = volunteerIds.map(() => '?').join(',');
            const [rows] = await db.query(`
                SELECT vra.volunteer_id, vra.request_id, vra.assigned_at, vra.notes AS assignment_notes,
                       r.victim_name, r.quantity, r.priority, r.status, r.location, r.additional_notes, r.requested_date,
                       rt.resource_name, u.fname AS requester_name, u.email AS requester_email
                FROM volunteer_request_assignment vra
                JOIN requests r ON vra.request_id = r.request_id
                JOIN resource_types rt ON r.resource_id = rt.resource_id
                JOIN users u ON r.user_id = u.user_id
                WHERE vra.volunteer_id IN (${placeholders})
                ORDER BY vra.assigned_at DESC
            `, volunteerIds);
            assignments = rows;
        } else if (sessionUser.role === 'Admin') {
            const [rows] = await db.query(`
                SELECT vra.volunteer_id, vra.request_id, vra.assigned_at, vra.notes AS assignment_notes,
                       r.victim_name, r.quantity, r.priority, r.status, r.location, r.additional_notes, r.requested_date,
                       rt.resource_name, u.fname AS requester_name, vu.fname AS volunteer_name
                FROM volunteer_request_assignment vra
                JOIN requests r ON vra.request_id = r.request_id
                JOIN resource_types rt ON r.resource_id = rt.resource_id
                JOIN users u ON r.user_id = u.user_id
                JOIN volunteers v ON vra.volunteer_id = v.volunteer_id
                JOIN users vu ON v.user_id = vu.user_id
                ORDER BY vra.assigned_at DESC
            `);
            assignments = rows;
        }

        let operationAssignments = [];
        if (volunteerIds.length > 0) {
            const placeholders = volunteerIds.map(() => '?').join(',');
            try {
                const [opRows] = await db.query(`
                    SELECT ov.operation_id, ov.volunteer_id, ov.role_note, ov.assigned_at,
                           ro.operation_name, ro.affected_districts, ro.affected_locations, ro.severity, ro.status AS operation_status,
                           de.title AS event_title, de.disaster_type, de.source_name
                    FROM operation_volunteers ov
                    JOIN relief_operations ro ON ov.operation_id = ro.operation_id
                    JOIN disaster_events de ON ro.event_id = de.event_id
                    WHERE ov.volunteer_id IN (${placeholders})
                    ORDER BY FIELD(ro.status, 'Active', 'Monitoring', 'Closed'), ov.assigned_at DESC
                `, volunteerIds);
                operationAssignments = opRows;
            } catch (e) {}
        } else if (sessionUser.role === 'Admin') {
            try {
                const [opRows] = await db.query(`
                    SELECT ov.operation_id, ov.volunteer_id, ov.role_note, ov.assigned_at,
                           ro.operation_name, ro.affected_districts, ro.affected_locations, ro.severity, ro.status AS operation_status,
                           de.title AS event_title, de.disaster_type, de.source_name, vu.fname AS volunteer_name
                    FROM operation_volunteers ov
                    JOIN relief_operations ro ON ov.operation_id = ro.operation_id
                    JOIN disaster_events de ON ro.event_id = de.event_id
                    JOIN volunteers v ON ov.volunteer_id = v.volunteer_id
                    JOIN users vu ON v.user_id = vu.user_id
                    ORDER BY FIELD(ro.status, 'Active', 'Monitoring', 'Closed'), ov.assigned_at DESC
                `);
                operationAssignments = opRows;
            } catch (e) {}
        }

        res.json({
            user: sessionUser,
            volunteer: profiles[0] || null,
            assignments,
            operation_assignments: operationAssignments
        });
    } catch (error) {
        console.error('Error loading volunteer portal data:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.put('/api/volunteer/me/status', resolveVolunteerAccess, async (req, res) => {
    const profiles = req.volunteerProfiles || [];
    if (profiles.length === 0) {
        return res.status(404).json({ error: 'No volunteer registration found for this account' });
    }
    const { availability, status } = req.body;
    const validAvailability = ['Full-time', 'Part-time', 'Weekends only', 'On-call'];
    const validStatus = ['Active', 'Inactive', 'Currently on mission'];

    if (!availability || !validAvailability.includes(availability) || !status || !validStatus.includes(status)) {
        return res.status(400).json({ error: 'Valid availability and status values are required' });
    }

    try {
        await db.query(
            'UPDATE volunteers SET availability = ?, status = ? WHERE volunteer_id = ?',
            [availability, status, profiles[0].volunteer_id]
        );
        res.json({ message: 'Volunteer profile status updated successfully', availability, status });
    } catch (error) {
        console.error('Error updating volunteer self status:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.put('/api/volunteer/assignments/:requestId/status', resolveVolunteerAccess, async (req, res) => {
    const requestId = parseInt(req.params.requestId, 10);
    const newStatus = req.body.status ? String(req.body.status).trim() : '';
    const notes = req.body.notes ? String(req.body.notes).trim() : '';
    const validTaskStatuses = ['Processing', 'Completed'];

    if (!requestId || !validTaskStatuses.includes(newStatus)) {
        return res.status(400).json({ error: 'Valid requestId and status (Processing or Completed) are required' });
    }

    try {
        const sessionUser = req.session.user;
        const volunteerIds = (req.volunteerProfiles || []).map(p => p.volunteer_id);

        // Strict BOLA check: volunteer must be explicitly assigned to this request (unless Admin)
        if (sessionUser.role !== 'Admin') {
            if (volunteerIds.length === 0) {
                return res.status(403).json({ error: 'Forbidden: You are not assigned to this request' });
            }
            const placeholders = volunteerIds.map(() => '?').join(',');
            const [assigned] = await db.query(
                `SELECT volunteer_id FROM volunteer_request_assignment WHERE request_id = ? AND volunteer_id IN (${placeholders})`,
                [requestId, ...volunteerIds]
            );
            if (assigned.length === 0) {
                return res.status(403).json({ error: 'Forbidden: You are not assigned to this request' });
            }
        }

        const [reqRows] = await db.query('SELECT request_id, status FROM requests WHERE request_id = ?', [requestId]);
        if (reqRows.length === 0) {
            return res.status(404).json({ error: 'Emergency request not found' });
        }

        const oldStatus = reqRows[0].status;
        await db.query('UPDATE requests SET status = ? WHERE request_id = ?', [newStatus, requestId]);

        try {
            await db.query(
                'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
                [requestId, oldStatus, newStatus, sessionUser.user_id, notes || `Volunteer field update to ${newStatus}`]
            );
        } catch (e) {}

        if (newStatus === 'Completed') {
            await syncVolunteersForRequest(db, requestId);
        }

        res.json({
            message: `Task status updated to ${newStatus}`,
            request_id: requestId,
            previous_status: oldStatus,
            new_status: newStatus
        });
    } catch (error) {
        console.error('Error updating assigned task status:', error);
        res.status(500).json({ error: 'Internal server error' });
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

// =============================================================================
// PUBLIC SYNCHRONIZED DATA ENDPOINTS (ZERO VICTIM PII, VERIFIED DATA ONLY)
// =============================================================================

app.get('/api/public/overview', async (req, res) => {
    try {
        const [
            [completedReqRows],
            [activeVolRows],
            [totalVolRows],
            [orgRows],
            [centerCountRows],
            [hospCountRows],
            [shelCountRows],
            [activeOpsCountRows],
            [activeOps],
            [verifiedStandaloneEvents],
            [hospitals],
            [shelters],
            [reliefCenters],
            [verifiedExtFacs]
        ] = await Promise.all([
            db.query('SELECT COUNT(*) AS count FROM requests WHERE status = "Completed"'),
            db.query('SELECT COUNT(*) AS count FROM volunteers WHERE status IN ("Active", "Currently on mission")'),
            db.query('SELECT COUNT(*) AS count FROM volunteers'),
            db.query('SELECT COUNT(*) AS count FROM organizations'),
            db.query('SELECT COUNT(*) AS count FROM relief_centers'),
            db.query('SELECT COUNT(*) AS count FROM hospitals'),
            db.query('SELECT COUNT(*) AS count FROM shelters'),
            db.query('SELECT COUNT(*) AS count FROM relief_operations WHERE status IN ("Active", "Monitoring")').catch(() => [[{ count: 0 }]]),
            db.query(`
                SELECT ro.operation_id, ro.event_id, ro.operation_name, ro.affected_districts, ro.affected_locations,
                       ro.severity, ro.status, ro.latitude, ro.longitude, ro.created_at,
                       de.title AS event_title, de.disaster_type, de.source_name, de.source_url, de.source_license,
                       de.event_date, de.retrieved_at, de.event_classification, de.verification_status
                FROM relief_operations ro
                JOIN disaster_events de ON ro.event_id = de.event_id
                WHERE ro.status IN ('Active', 'Monitoring')
                  AND de.verification_status = 'Verified'
                  AND de.event_classification = 'Verified Operational'
                ORDER BY FIELD(ro.severity, 'CRITICAL', 'HIGH', 'MEDIUM', 'LOW'), ro.created_at DESC
                LIMIT 12
            `).catch(() => [[]]),
            db.query(`
                SELECT de.event_id, de.title, de.disaster_type, de.state_region, de.district, de.location_text,
                       de.source_name, de.source_url, de.source_license, de.event_date, de.retrieved_at,
                       de.event_classification, de.verification_status, de.latitude, de.longitude, de.summary
                FROM disaster_events de
                WHERE de.verification_status = 'Verified'
                  AND de.event_classification = 'Verified Operational'
                  AND NOT EXISTS (
                      SELECT 1 FROM relief_operations ro
                      WHERE ro.event_id = de.event_id AND ro.status IN ('Active', 'Monitoring')
                  )
                ORDER BY de.verified_at DESC, de.event_id DESC
                LIMIT 6
            `).catch(() => [[]]),
            db.query(`
                SELECT hospital_id, name, capacity, current_occupancy, contact_person, phone, location, latitude, longitude, osm_id
                FROM hospitals
                ORDER BY hospital_id DESC
            `),
            db.query(`
                SELECT shelter_id, name, capacity, current_occupancy, contact_person, phone, address, latitude, longitude, osm_id
                FROM shelters
                ORDER BY shelter_id DESC
            `),
            db.query(`
                SELECT rc.id AS center_id, rc.center_name, rc.location, rc.latitude, rc.longitude,
                       s.name AS shelter_name, s.capacity AS shelter_capacity, s.current_occupancy AS shelter_occupancy,
                       h.name AS hospital_name, h.capacity AS hospital_capacity, h.current_occupancy AS hospital_occupancy,
                       rt.resource_name, res.quantity AS resource_quantity, res.unit AS resource_unit
                FROM relief_centers rc
                LEFT JOIN shelters s ON rc.shel_id = s.shelter_id
                LEFT JOIN hospitals h ON rc.hos_id = h.hospital_id
                LEFT JOIN resources res ON rc.res_id = res.id
                LEFT JOIN resource_types rt ON res.resource_id = rt.resource_id
                ORDER BY rc.id DESC
            `),
            db.query(`
                SELECT ext_facility_id, facility_name, facility_type, latitude, longitude, address, locality, osm_id, source_name, source_license
                FROM external_facilities
                WHERE verification_status = 'Verified'
                  AND promoted_hospital_id IS NULL
                  AND promoted_shelter_id IS NULL
                ORDER BY ext_facility_id DESC
            `).catch(() => [[]])
        ]);

        const enrichRatio = (row) => {
            const cap = Number(row.capacity || 0);
            const occ = Number(row.current_occupancy || 0);
            return { ...row, occupancy_ratio: cap > 0 ? Math.round((occ / cap) * 100) : 0 };
        };

        const activeAlerts = [
            ...activeOps.map(op => ({
                alert_kind: 'operation',
                operation_id: op.operation_id,
                event_id: op.event_id,
                title: op.operation_name,
                disaster_type: op.disaster_type,
                severity: op.severity,
                status: op.status,
                location: op.affected_districts || op.affected_locations || 'India',
                event_date: op.event_date,
                source_name: op.source_name,
                source_url: op.source_url,
                source_license: op.source_license,
                event_classification: op.event_classification,
                verification_status: op.verification_status,
                latitude: op.latitude,
                longitude: op.longitude
            })),
            ...verifiedStandaloneEvents.map(ev => ({
                alert_kind: 'verified_event',
                operation_id: null,
                event_id: ev.event_id,
                title: ev.title,
                disaster_type: ev.disaster_type,
                severity: 'HIGH',
                status: 'Verified Operational',
                location: ev.location_text || [ev.district, ev.state_region].filter(Boolean).join(', ') || 'India',
                event_date: ev.event_date,
                source_name: ev.source_name,
                source_url: ev.source_url,
                source_license: ev.source_license,
                event_classification: ev.event_classification,
                verification_status: ev.verification_status,
                latitude: ev.latitude,
                longitude: ev.longitude
            }))
        ];

        res.json({
            generated_at: new Date().toISOString(),
            disclaimer: 'ReliefX is an academic disaster-management prototype, not an officially deployed government emergency response system. Only Admin-verified operational alerts and public facilities are shown; historical archives and victim PII are excluded.',
            attribution: '© OpenStreetMap contributors (ODbL)',
            tile_url: process.env.OSM_TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
            stats: {
                completedRequests: completedReqRows[0].count || 0,
                activeVolunteers: activeVolRows[0].count || 0,
                totalVolunteers: totalVolRows[0].count || 0,
                totalOrganizations: orgRows[0].count || 0,
                totalReliefCenters: centerCountRows[0].count || 0,
                totalHospitals: hospCountRows[0].count || 0,
                totalShelters: shelCountRows[0].count || 0,
                activeOperations: (activeOpsCountRows[0] && activeOpsCountRows[0].count) || 0
            },
            active_alerts: activeAlerts,
            map_data: {
                hospitals: hospitals.map(enrichRatio),
                shelters: shelters.map(enrichRatio),
                relief_centers: reliefCenters,
                verified_external_facilities: verifiedExtFacs,
                active_operations: activeOps.filter(o => o.latitude !== null && o.longitude !== null)
            }
        });
    } catch (error) {
        console.error('Error building public overview:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.get('/api/public/organizations', async (req, res) => {
    try {
        const [rows] = await db.query(
            'SELECT organization_id, organization_name, organization_type FROM organizations ORDER BY organization_name ASC'
        );
        res.json(rows);
    } catch (error) {
        console.error('Error fetching public organizations:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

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

    const numericTypeMap = {
        '1': 'WATER',
        '2': 'FOOD',
        '3': 'MEDICINE',
        '4': 'CLOTHING',
        '5': 'SHELTER',
        '6': 'FIRST AID KIT'
    };
    const validDonationTypes = ['WATER', 'FOOD', 'MEDICINE', 'CLOTHING', 'SHELTER', 'FIRST AID KIT', 'MONEY'];
    const rawType = String(donation_type).trim();
    const normalizedType = numericTypeMap[rawType] || rawType.toUpperCase();
    if (!validDonationTypes.includes(normalizedType)) {
        return res.status(400).json({ error: `Invalid donation_type. Must be one of: ${validDonationTypes.join(', ')}` });
    }

    const rawStatus = status ? String(status).trim().toLowerCase() : 'sent';
    const normalizedStatus = rawStatus === 'processed' ? 'Processed' : 'Sent';
    const cleanResourceId = (resource_id !== undefined && resource_id !== null && String(resource_id).trim() !== '')
        ? parseInt(resource_id, 10)
        : null;
    const cleanAmount = Math.max(0, Math.round(Number(donation_amount || 0)));
    const cleanQty = Math.max(0, Math.round(Number(donation_type_qty || 0)));

    try {
        const [result] = await db.query(
            'INSERT INTO donations (donar_name, donar_email, donar_phone, donar_organization_name, resource_id, donation_type, donation_amount, donation_type_qty, description, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
                String(donar_name).trim(),
                donar_email ? String(donar_email).trim() : null,
                donar_phone ? String(donar_phone).trim() : null,
                donar_organization_name ? String(donar_organization_name).trim() : null,
                Number.isInteger(cleanResourceId) ? cleanResourceId : null,
                normalizedType,
                Number.isFinite(cleanAmount) ? cleanAmount : 0,
                Number.isFinite(cleanQty) ? cleanQty : 0,
                description ? String(description).trim() : null,
                normalizedStatus
            ]
        );

        const [rows] = await db.query('SELECT * FROM donations WHERE donation_id = ?', [result.insertId]);
        res.status(201).json({
            message: 'Donation submitted successfully',
            donation_id: result.insertId,
            record: rows[0] || null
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
        const [upd] = await db.query(
            'UPDATE volunteers SET availability = ?, status = ? WHERE volunteer_id = ?',
            [availability, status, volunteerId]
        );
        if (!upd || upd.affectedRows === 0) {
            return res.status(404).json({ error: 'Volunteer not found' });
        }

        const [rows] = await db.query('SELECT * FROM volunteers WHERE volunteer_id = ?', [volunteerId]);
        res.json({ message: 'Volunteer record updated successfully', record: rows[0] || null });
    } catch (error) {
        console.error('Error updating volunteer:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Delete volunteer (cascades to volunteer_skills via FK)
app.delete('/volunteers/:id', async (req, res) => {
    const volunteerId = req.params.id;

    try {
        const [del] = await db.query('DELETE FROM volunteers WHERE volunteer_id = ?', [volunteerId]);
        if (!del || del.affectedRows === 0) {
            return res.status(404).json({ error: 'Volunteer not found' });
        }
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
app.get('/check-auth', async (req, res) => {
    if (req.session && req.session.user) {
        let hasVolunteerProfile = req.session.user.role === 'Volunteer' || req.session.user.role === 'Admin';
        if (!hasVolunteerProfile) {
            try {
                const [volRows] = await db.query('SELECT volunteer_id FROM volunteers WHERE user_id = ? LIMIT 1', [req.session.user.user_id]);
                if (volRows && volRows.length > 0) hasVolunteerProfile = true;
            } catch (e) {}
        }
        return res.json({ 
            loggedIn: true,
            user: {
                user_id: req.session.user.user_id,
                name: req.session.user.name,
                email: req.session.user.email,
                username: req.session.user.username,
                role: req.session.user.role,
                hasVolunteerProfile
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

// Relief Center Routes
// Fetch hospitals
app.get('/hospitals', async (req, res) => {
    try {
        const [results] = await db.query(`
            SELECT hospital_id, name, capacity, current_occupancy, contact_person, phone, location, latitude, longitude, osm_id
            FROM hospitals
            ORDER BY hospital_id DESC
        `);
        res.json(results.map(h => ({
            ...h,
            occupancy_ratio: h.capacity > 0 ? Math.round((h.current_occupancy / h.capacity) * 100) : 0
        })));
    } catch (error) {
        console.error('Error fetching hospitals:', error);
        res.status(500).json({ error: 'Failed to fetch hospitals' });
    }
});

// Fetch shelters
app.get('/shelters', async (req, res) => {
    try {
        const [results] = await db.query(`
            SELECT shelter_id, name, capacity, current_occupancy, contact_person, phone, address, latitude, longitude, osm_id
            FROM shelters
            ORDER BY shelter_id DESC
        `);
        res.json(results.map(s => ({
            ...s,
            occupancy_ratio: s.capacity > 0 ? Math.round((s.current_occupancy / s.capacity) * 100) : 0
        })));
    } catch (error) {
        console.error('Error fetching shelters:', error);
        res.status(500).json({ error: 'Failed to fetch shelters' });
    }
});

// Fetch resources
app.get('/resources', async (req, res) => {
    try {
        const [results] = await db.query(`
            SELECT r.id, r.resource_id, rt.resource_name, r.quantity, r.unit, r.expiry_date, r.location
            FROM resources r
            JOIN resource_types rt ON r.resource_id = rt.resource_id
            ORDER BY r.id DESC
        `);
        res.json(results);
    } catch (error) {
        console.error('Error fetching resources:', error);
        res.status(500).json({ error: 'Failed to fetch resources' });
    }
});

// Hospital registration endpoint (supports both JSON fetch and HTML form POST)
app.post('/hospitals', async (req, res) => {
    const wantsJson = req.xhr || req.headers['content-type']?.includes('application/json') || req.headers.accept?.includes('application/json');
    const { name, capacity, current_occupancy, contact_person, phone, email, location, latitude, longitude } = req.body;
    const cap = Number(capacity || 0);
    const occ = Number(current_occupancy || 0);
    const lat = parseCoordinate(latitude, -90, 90);
    const lon = parseCoordinate(longitude, -180, 180);

    if (!name || !phone || !location || isNaN(cap) || cap < 0 || isNaN(occ) || occ < 0 || occ > cap) {
        const errMsg = occ > cap ? 'Current occupancy cannot exceed total capacity' : 'Valid hospital name, phone, location, and non-negative capacity/occupancy are required';
        if (wantsJson) return res.status(400).json({ error: errMsg });
        return res.redirect('/reliefcenters?error=' + encodeURIComponent(errMsg));
    }

    try {
        const [result] = await db.query(
            'INSERT INTO hospitals (name, capacity, current_occupancy, contact_person, phone, email, location, latitude, longitude) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [name, cap, occ, contact_person || null, phone, email || null, location, lat, lon]
        );
        if (wantsJson) {
            const [rows] = await db.query('SELECT * FROM hospitals WHERE hospital_id = ?', [result.insertId]);
            return res.status(201).json({ message: 'Hospital registered successfully', hospital_id: result.insertId, record: rows[0] || null });
        }
        res.redirect('/reliefcenters?success=true');
    } catch (error) {
        console.error('Error adding hospital:', error);
        if (wantsJson) return res.status(500).json({ error: 'Error adding hospital' });
        res.redirect('/reliefcenters?error=Error%20adding%20hospital');
    }
});

// Shelter registration endpoint (supports both JSON fetch and HTML form POST)
app.post('/shelters', async (req, res) => {
    const wantsJson = req.xhr || req.headers['content-type']?.includes('application/json') || req.headers.accept?.includes('application/json');
    const { name, capacity, current_occupancy, contact_person, phone, email, address, latitude, longitude } = req.body;
    const cap = Number(capacity || 0);
    const occ = Number(current_occupancy || 0);
    const lat = parseCoordinate(latitude, -90, 90);
    const lon = parseCoordinate(longitude, -180, 180);

    if (!name || !phone || !address || isNaN(cap) || cap < 0 || isNaN(occ) || occ < 0 || occ > cap) {
        const errMsg = occ > cap ? 'Current occupancy cannot exceed total capacity' : 'Valid shelter name, phone, address, and non-negative capacity/occupancy are required';
        if (wantsJson) return res.status(400).json({ error: errMsg });
        return res.redirect('/reliefcenters?error=' + encodeURIComponent(errMsg));
    }

    try {
        const [result] = await db.query(
            'INSERT INTO shelters (name, capacity, current_occupancy, contact_person, phone, email, address, latitude, longitude) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [name, cap, occ, contact_person || null, phone, email || null, address, lat, lon]
        );
        if (wantsJson) {
            const [rows] = await db.query('SELECT * FROM shelters WHERE shelter_id = ?', [result.insertId]);
            return res.status(201).json({ message: 'Shelter registered successfully', shelter_id: result.insertId, record: rows[0] || null });
        }
        res.redirect('/reliefcenters?success=true');
    } catch (error) {
        console.error('Error adding shelter:', error);
        if (wantsJson) return res.status(500).json({ error: 'Error adding shelter' });
        res.redirect('/reliefcenters?error=Error%20adding%20shelter');
    }
});

// Resource registration endpoint (supports both JSON fetch and HTML form POST)
app.post('/resources', async (req, res) => {
    const wantsJson = req.xhr || req.headers['content-type']?.includes('application/json') || req.headers.accept?.includes('application/json');
    const { resource_id, quantity, unit, expiry_date, location } = req.body;
    const qty = Number(quantity);

    if (!resource_id || isNaN(qty) || qty < 0 || !unit || !location) {
        const errMsg = 'Valid resource type, non-negative quantity, unit, and location are required';
        if (wantsJson) return res.status(400).json({ error: errMsg });
        return res.redirect('/reliefcenters?error=' + encodeURIComponent(errMsg));
    }

    try {
        const [result] = await db.query(
            'INSERT INTO resources (resource_id, quantity, unit, expiry_date, location) VALUES (?, ?, ?, ?, ?)',
            [resource_id, qty, unit, expiry_date || null, location]
        );
        if (wantsJson) {
            const [rows] = await db.query(
                'SELECT r.id, r.resource_id, rt.resource_name, r.quantity, r.unit, r.expiry_date, r.location FROM resources r JOIN resource_types rt ON r.resource_id = rt.resource_id WHERE r.id = ?',
                [result.insertId]
            );
            return res.status(201).json({ message: 'Resource registered successfully', id: result.insertId, record: rows[0] || null });
        }
        res.redirect('/reliefcenters?success=true');
    } catch (error) {
        console.error('Error adding resource:', error);
        if (wantsJson) return res.status(500).json({ error: 'Error adding resource' });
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
        
        // Get active responders count (Active + Currently on mission)
        const [volunteersCount] = await db.query('SELECT COUNT(*) as count FROM volunteers WHERE status IN ("Active", "Currently on mission")');
        
        // Get total donation amount (only when type is MONEY)
        const [donationsAmount] = await db.query('SELECT SUM(donation_amount) as total FROM donations WHERE donation_type = "MONEY"');
        
        // Get total vehicles count
        const [vehiclesCount] = await db.query('SELECT COUNT(*) as count FROM vehicles WHERE veh_status = "available"');

        // Extended DBMS counts
        let totalReliefCenters = 0;
        let totalOrganizations = 0;
        let totalDonationsCount = 0;
        let processingRequests = 0;
        let completedRequests = 0;
        let lowStockResources = 0;
        let totalAssignedVolunteers = 0;
        let totalHospitals = 0;
        let totalShelters = 0;
        let activeDispatches = 0;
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
        try {
            const [proc] = await db.query('SELECT COUNT(*) as count FROM requests WHERE status = "Processing"');
            processingRequests = proc[0].count;
        } catch (e) {}
        try {
            const [comp] = await db.query('SELECT COUNT(*) as count FROM requests WHERE status = "Completed"');
            completedRequests = comp[0].count;
        } catch (e) {}
        try {
            const [low] = await db.query('SELECT COUNT(*) as count FROM resources WHERE quantity <= 10');
            lowStockResources = low[0].count;
        } catch (e) {}
        try {
            const [assigned] = await db.query('SELECT COUNT(*) as count FROM volunteer_request_assignment');
            totalAssignedVolunteers = Number(assigned[0].count || 0);
        } catch (e) {}
        try {
            const [opAssigned] = await db.query('SELECT COUNT(*) as count FROM operation_volunteers');
            totalAssignedVolunteers += Number(opAssigned[0].count || 0);
        } catch (e) {}
        try {
            const [hosp] = await db.query('SELECT COUNT(*) as count FROM hospitals');
            totalHospitals = hosp[0].count;
        } catch (e) {}
        try {
            const [shel] = await db.query('SELECT COUNT(*) as count FROM shelters');
            totalShelters = shel[0].count;
        } catch (e) {}
        try {
            const [disp] = await db.query('SELECT COUNT(*) as count FROM vehicle_dispatches WHERE dispatch_status IN ("Dispatched", "En Route")');
            activeDispatches = disp[0].count;
        } catch (e) {}

        let activeOperations = 0;
        let verifiedDisasters = 0;
        let totalDisasters = 0;
        let verifiedExternalFacilities = 0;
        try {
            const [ops] = await db.query('SELECT COUNT(*) as count FROM relief_operations WHERE status IN ("Active", "Monitoring")');
            activeOperations = ops[0].count;
        } catch (e) {}
        try {
            const [vd] = await db.query('SELECT COUNT(*) as count FROM disaster_events WHERE verification_status = "Verified" AND event_classification = "Verified Operational"');
            verifiedDisasters = vd[0].count;
        } catch (e) {}
        try {
            const [td] = await db.query('SELECT COUNT(*) as count FROM disaster_events');
            totalDisasters = td[0].count;
        } catch (e) {}
        try {
            const [ef] = await db.query('SELECT COUNT(*) as count FROM external_facilities WHERE verification_status = "Verified"');
            verifiedExternalFacilities = ef[0].count;
        } catch (e) {}

        res.json({
            totalUsers: usersCount[0].count,
            totalAllRequests: allRequestsCount[0].count,
            totalRequests: requestsCount[0].count,
            processingRequests: processingRequests,
            completedRequests: completedRequests,
            totalCatalog: resourceTypesCount[0].count,
            totalResources: resourcesCount[0].count,
            lowStockResources: lowStockResources,
            totalVolunteers: volunteersCount[0].count,
            totalAssignedVolunteers: totalAssignedVolunteers,
            totalDonations: Number(donationsAmount[0].total || 0),
            totalDonationsCount: totalDonationsCount,
            totalReliefCenters: totalReliefCenters,
            totalOrganizations: totalOrganizations,
            totalVehicles: vehiclesCount[0].count,
            totalHospitals: totalHospitals,
            totalShelters: totalShelters,
            activeDispatches: activeDispatches,
            activeOperations: activeOperations,
            verifiedDisasters: verifiedDisasters,
            totalDisasters: totalDisasters,
            verifiedExternalFacilities: verifiedExternalFacilities
        });
    } catch (error) {
        console.error('Error fetching dashboard stats:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Recent activities for dashboard (from request_status_history with fallback to requests)
app.get('/dashboard/recent-activities', async (req, res) => {
    try {
        const search = req.query.search ? req.query.search.trim() : '';
        let historyRows = [];
        try {
            let histQuery = `
                SELECT
                    COALESCE(h.notes, CONCAT('Status changed to ', h.new_status)) AS activity,
                    COALESCE(u.fname, r.victim_name, 'System') AS user,
                    rt.resource_name AS type,
                    h.changed_at AS time,
                    h.new_status AS status,
                    h.request_id
                FROM request_status_history h
                JOIN requests r ON h.request_id = r.request_id
                JOIN resource_types rt ON r.resource_id = rt.resource_id
                LEFT JOIN users u ON h.changed_by = u.user_id
                WHERE 1=1
            `;
            const params = [];
            if (search) {
                histQuery += ' AND (h.notes LIKE ? OR u.fname LIKE ? OR r.victim_name LIKE ? OR rt.resource_name LIKE ? OR h.new_status LIKE ?)';
                const like = `%${search}%`;
                params.push(like, like, like, like, like);
            }
            histQuery += ' ORDER BY h.changed_at DESC, h.history_id DESC LIMIT 10';
            const [rows] = await db.query(histQuery, params);
            historyRows = rows;
        } catch (e) {}

        if (historyRows.length > 0) {
            return res.json(historyRows.map(row => ({
                activity: `Req #${row.request_id}: ${row.activity}`,
                user: row.user,
                type: row.type,
                time: formatDateTime(row.time),
                status: row.status
            })));
        }

        // Fallback to recent requests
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
        
        const activities = requests.map(item => ({
            activity: item.activity,
            user: item.user,
            type: item.type,
            time: formatDateTime(item.time),
            status: item.status
        }));
        
        res.json(activities);
    } catch (error) {
        console.error('Error fetching recent activities:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all users for dashboard (supports search & role filter)
app.get('/dashboard/users', async (req, res) => {
    try {
        const { search, role } = req.query;
        let query = 'SELECT user_id, fname, email, username, role FROM users WHERE 1=1';
        const params = [];
        if (role) {
            query += ' AND role = ?';
            params.push(role);
        }
        if (search) {
            query += ' AND (fname LIKE ? OR email LIKE ? OR username LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like, like);
        }
        query += ' ORDER BY user_id ASC';
        const [users] = await db.query(query, params);
        res.json(users);
    } catch (error) {
        console.error('Error fetching users:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all requests with joined user, resource, and assigned volunteer details (3-table SQL JOIN + filters)
app.get('/dashboard/requests', async (req, res) => {
    try {
        const { status, priority, search } = req.query;
        let query = `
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
            WHERE 1=1
        `;
        const params = [];
        if (status) {
            query += ' AND r.status = ?';
            params.push(status);
        }
        if (priority) {
            query += ' AND r.priority = ?';
            params.push(priority.toUpperCase());
        }
        if (search) {
            query += ' AND (r.victim_name LIKE ? OR u.fname LIKE ? OR rt.resource_name LIKE ? OR r.location LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like, like, like);
        }
        query += ' ORDER BY r.requested_date DESC';

        const [requests] = await db.query(query, params);

        // Attach assigned volunteers from volunteer_request_assignment bridge table
        try {
            const [assignments] = await db.query(`
                SELECT vra.request_id, vra.volunteer_id, vra.assigned_at, vra.notes,
                       u.fname AS volunteer_name, v.availability, v.status AS volunteer_status
                FROM volunteer_request_assignment vra
                JOIN volunteers v ON vra.volunteer_id = v.volunteer_id
                JOIN users u ON v.user_id = u.user_id
                ORDER BY vra.assigned_at DESC
            `);
            const byRequest = new Map();
            for (const a of assignments) {
                if (!byRequest.has(a.request_id)) byRequest.set(a.request_id, []);
                byRequest.get(a.request_id).push(a);
            }
            for (const r of requests) {
                r.assigned_volunteers = byRequest.get(r.request_id) || [];
            }
        } catch (assignErr) {
            for (const r of requests) {
                r.assigned_volunteers = [];
            }
        }

        // Attach active/historical vehicle dispatches per request
        try {
            const [dispatches] = await db.query(`
                SELECT vd.dispatch_id, vd.request_id, vd.vehicle_id, vd.dispatch_status, vd.dispatched_at, vd.completed_at, vd.notes,
                       v.vehicle_type, v.registration_number, v.driver_name
                FROM vehicle_dispatches vd
                JOIN vehicles v ON vd.vehicle_id = v.vehicle_id
                ORDER BY vd.dispatched_at DESC
            `);
            const byReqDisp = new Map();
            for (const d of dispatches) {
                if (!byReqDisp.has(d.request_id)) byReqDisp.set(d.request_id, []);
                byReqDisp.get(d.request_id).push(d);
            }
            for (const r of requests) {
                r.dispatches = byReqDisp.get(r.request_id) || [];
            }
        } catch (dispErr) {
            for (const r of requests) {
                r.dispatches = [];
            }
        }

        res.json(requests);
    } catch (error) {
        console.error('Error fetching requests:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// =============================================================================
// FEATURE 1: VOLUNTEER-REQUEST ASSIGNMENT (M:N bridge table)
// =============================================================================

app.get('/dashboard/requests/:id/volunteers', async (req, res) => {
    const requestId = req.params.id;
    try {
        const [assignments] = await db.query(`
            SELECT vra.volunteer_id, vra.request_id, vra.assigned_at, vra.notes,
                   u.fname AS volunteer_name, u.email AS volunteer_email,
                   v.availability, v.vol_area, v.status AS volunteer_status,
                   COALESCE(GROUP_CONCAT(s.skill_name SEPARATOR ', '), '') AS skills
            FROM volunteer_request_assignment vra
            JOIN volunteers v ON vra.volunteer_id = v.volunteer_id
            JOIN users u ON v.user_id = u.user_id
            LEFT JOIN volunteer_skills vs ON v.volunteer_id = vs.volunteer_id
            LEFT JOIN skills s ON vs.skill_id = s.skill_id
            WHERE vra.request_id = ?
            GROUP BY vra.volunteer_id, vra.request_id, vra.assigned_at, vra.notes,
                     u.fname, u.email, v.availability, v.vol_area, v.status
            ORDER BY vra.assigned_at DESC
        `, [requestId]);
        res.json(assignments);
    } catch (error) {
        console.error('Error fetching assigned volunteers:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.post('/dashboard/requests/:id/volunteers', async (req, res) => {
    const requestId = parseInt(req.params.id, 10);
    const volunteerId = parseInt(req.body.volunteer_id, 10);
    const notes = req.body.notes ? String(req.body.notes).trim() : null;
    const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;

    if (!requestId || !volunteerId) {
        return res.status(400).json({ error: 'Valid request_id and volunteer_id are required' });
    }

    try {
        const [reqRows] = await db.query('SELECT request_id, status FROM requests WHERE request_id = ?', [requestId]);
        if (reqRows.length === 0) {
            return res.status(404).json({ error: 'Emergency request not found' });
        }

        const [volRows] = await db.query('SELECT volunteer_id, status FROM volunteers WHERE volunteer_id = ?', [volunteerId]);
        if (volRows.length === 0) {
            return res.status(404).json({ error: 'Volunteer not found' });
        }

        const [existing] = await db.query(
            'SELECT volunteer_id FROM volunteer_request_assignment WHERE volunteer_id = ? AND request_id = ?',
            [volunteerId, requestId]
        );
        if (existing.length > 0) {
            return res.status(409).json({ error: 'Volunteer is already assigned to this request' });
        }

        await db.query(
            'INSERT INTO volunteer_request_assignment (volunteer_id, request_id, assigned_by, notes) VALUES (?, ?, ?, ?)',
            [volunteerId, requestId, adminUserId, notes]
        );

        await db.query('UPDATE volunteers SET status = ? WHERE volunteer_id = ?', ['Currently on mission', volunteerId]);

        const oldStatus = reqRows[0].status;
        if (oldStatus === 'Pending') {
            await db.query('UPDATE requests SET status = ? WHERE request_id = ?', ['Processing', requestId]);
            try {
                await db.query(
                    'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
                    [requestId, oldStatus, 'Processing', adminUserId, `Volunteer #${volunteerId} assigned${notes ? ': ' + notes : ''}`]
                );
            } catch (e) {}
        } else {
            try {
                await db.query(
                    'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
                    [requestId, oldStatus, oldStatus, adminUserId, `Volunteer #${volunteerId} assigned${notes ? ': ' + notes : ''}`]
                );
            } catch (e) {}
        }

        res.status(201).json({
            message: 'Volunteer assigned to request successfully',
            request_id: requestId,
            volunteer_id: volunteerId
        });
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({ error: 'Volunteer is already assigned to this request' });
        }
        console.error('Error assigning volunteer:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.delete('/dashboard/requests/:id/volunteers/:volunteerId', async (req, res) => {
    const requestId = parseInt(req.params.id, 10);
    const volunteerId = parseInt(req.params.volunteerId, 10);
    const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;

    try {
        const [delRes] = await db.query(
            'DELETE FROM volunteer_request_assignment WHERE volunteer_id = ? AND request_id = ?',
            [volunteerId, requestId]
        );
        if (!delRes || delRes.affectedRows === 0) {
            return res.status(404).json({ error: 'Volunteer assignment not found' });
        }

        const nextVolStatus = await syncVolunteerMissionStatus(db, volunteerId);

        try {
            const [reqRows] = await db.query('SELECT status FROM requests WHERE request_id = ?', [requestId]);
            const curStatus = reqRows.length > 0 ? reqRows[0].status : 'Processing';
            await db.query(
                'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
                [requestId, curStatus, curStatus, adminUserId, `Volunteer #${volunteerId} unassigned`]
            );
        } catch (e) {}

        res.json({ message: 'Volunteer unassigned successfully', volunteer_status: nextVolStatus });
    } catch (error) {
        console.error('Error unassigning volunteer:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// =============================================================================
// FEATURE 2: ACID TRANSACTIONAL RESOURCE ALLOCATION & FULFILLMENT
// Uses InnoDB row locks (SELECT ... FOR UPDATE), validation, COMMIT & ROLLBACK
// =============================================================================

app.post('/dashboard/requests/:id/allocate', async (req, res) => {
    const requestId = parseInt(req.params.id, 10);
    const resourceItemId = parseInt(req.body.resource_item_id, 10);
    const requestedAllocQty = req.body.quantity !== undefined ? parseInt(req.body.quantity, 10) : null;
    const markCompleted = req.body.mark_completed !== false;
    const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;

    if (!requestId || !resourceItemId) {
        return res.status(400).json({ error: 'request_id and resource_item_id are required' });
    }
    if (requestedAllocQty !== null && (!Number.isInteger(requestedAllocQty) || requestedAllocQty <= 0)) {
        return res.status(400).json({ error: 'Allocation quantity must be a positive integer' });
    }

    let conn;
    try {
        conn = await db.getConnection();
        await conn.beginTransaction();

        // 1. Lock emergency request row
        const [reqRows] = await conn.query(
            'SELECT request_id, resource_id, quantity, status, victim_name FROM requests WHERE request_id = ? FOR UPDATE',
            [requestId]
        );
        if (reqRows.length === 0) {
            await conn.rollback();
            return res.status(404).json({ error: 'Emergency request not found' });
        }
        const targetReq = reqRows[0];
        if (targetReq.status === 'Completed') {
            await conn.rollback();
            return res.status(409).json({ error: 'Request is already completed' });
        }

        const allocQty = requestedAllocQty !== null ? requestedAllocQty : targetReq.quantity;
        if (!Number.isInteger(allocQty) || allocQty <= 0) {
            await conn.rollback();
            return res.status(400).json({ error: 'Allocation quantity must be a positive integer' });
        }

        // 2. Lock resource inventory batch row
        const [resRows] = await conn.query(
            `SELECT r.id, r.resource_id, r.quantity, r.unit, r.location, r.expiry_date, rt.resource_name
             FROM resources r
             JOIN resource_types rt ON r.resource_id = rt.resource_id
             WHERE r.id = ? FOR UPDATE`,
            [resourceItemId]
        );
        if (resRows.length === 0) {
            await conn.rollback();
            return res.status(404).json({ error: 'Resource inventory batch not found' });
        }
        const batch = resRows[0];

        // 3. Validate resource category match
        if (batch.resource_id !== targetReq.resource_id) {
            await conn.rollback();
            return res.status(400).json({ error: 'Selected resource batch does not match the requested resource type' });
        }

        // 4. Validate expiry date
        if (batch.expiry_date) {
            const expiry = new Date(batch.expiry_date);
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            if (!isNaN(expiry.getTime()) && expiry < today) {
                await conn.rollback();
                return res.status(400).json({ error: 'Cannot allocate from an expired resource batch' });
            }
        }

        // 5. Validate sufficient inventory stock
        if (batch.quantity < allocQty) {
            await conn.rollback();
            return res.status(409).json({
                error: `Insufficient stock in ${batch.location}: available ${batch.quantity} ${batch.unit}, needed ${allocQty}`
            });
        }

        // 6. Deduct stock atomically
        const [updateRes] = await conn.query(
            'UPDATE resources SET quantity = quantity - ? WHERE id = ? AND quantity >= ?',
            [allocQty, resourceItemId, allocQty]
        );
        if (!updateRes || updateRes.affectedRows !== 1) {
            await conn.rollback();
            return res.status(409).json({ error: 'Concurrent stock conflict detected; transaction rolled back' });
        }

        // 7. Update request fulfillment status
        const oldStatus = targetReq.status;
        const newStatus = (markCompleted && allocQty >= targetReq.quantity) ? 'Completed' : 'Processing';
        await conn.query('UPDATE requests SET status = ? WHERE request_id = ?', [newStatus, requestId]);

        // 8. Record allocation & status transition in relational history inside the same transaction
        const noteText = `Allocated ${allocQty} ${batch.unit} of ${batch.resource_name} from Batch #${batch.id} (${batch.location})`;
        await conn.query(
            'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
            [requestId, oldStatus, newStatus, adminUserId, noteText]
        );

        if (newStatus === 'Completed') {
            await syncVolunteersForRequest(conn, requestId);
        }

        await conn.commit();

        res.status(200).json({
            message: 'Resources allocated and committed successfully',
            request_id: requestId,
            resource_item_id: resourceItemId,
            allocated_quantity: allocQty,
            remaining_stock: batch.quantity - allocQty,
            previous_status: oldStatus,
            new_status: newStatus
        });
    } catch (error) {
        if (conn) {
            try { await conn.rollback(); } catch (rbErr) { console.error('Rollback error:', rbErr); }
        }
        console.error('ACID allocation transaction failed:', error);
        res.status(500).json({ error: 'Transaction failed and was rolled back' });
    } finally {
        if (conn) conn.release();
    }
});

// =============================================================================
// FEATURE 7: ADMIN REQUEST STATUS HISTORY
// =============================================================================

app.get('/dashboard/requests/:id/history', async (req, res) => {
    const requestId = req.params.id;
    try {
        const [history] = await db.query(`
            SELECT h.history_id, h.request_id, h.old_status, h.new_status, h.notes, h.changed_at,
                   COALESCE(u.fname, 'System') AS changed_by_name
            FROM request_status_history h
            LEFT JOIN users u ON h.changed_by = u.user_id
            WHERE h.request_id = ?
            ORDER BY h.changed_at DESC, h.history_id DESC
        `, [requestId]);
        res.json(history);
    } catch (error) {
        console.error('Error fetching request status history:', error);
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

// Get all donations with joined resource and request details for dashboard (supports search/status/type filters)
app.get('/dashboard/donations', async (req, res) => {
    try {
        const { search, status, donation_type } = req.query;
        let query = `
            SELECT d.donation_id, d.donar_name, d.donar_email, d.donar_phone, d.donar_organization_name, 
                   d.resource_id, rt.resource_name, d.request_id, req.victim_name, req.location AS request_location,
                   d.donation_type, d.donation_amount, d.donation_type_qty, d.description, d.status, d.created_at
            FROM donations d
            LEFT JOIN resource_types rt ON d.resource_id = rt.resource_id
            LEFT JOIN requests req ON d.request_id = req.request_id
            WHERE 1=1
        `;
        const params = [];
        if (status) {
            query += ' AND d.status = ?';
            params.push(status);
        }
        if (donation_type) {
            query += ' AND d.donation_type = ?';
            params.push(donation_type);
        }
        if (search) {
            query += ' AND (d.donar_name LIKE ? OR d.donar_organization_name LIKE ? OR d.donar_email LIKE ? OR d.description LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like, like, like);
        }
        query += ' ORDER BY d.created_at DESC';
        const [donations] = await db.query(query, params);
        res.json(donations);
    } catch (error) {
        console.error('Error fetching donations:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all volunteers with user names, skills, and organizations for dashboard (supports search/status/availability filters)
app.get('/dashboard/volunteers', async (req, res) => {
    try {
        const { search, status, availability } = req.query;
        let query = `
            SELECT v.volunteer_id, v.user_id, u.fname AS user_name, u.email AS user_email, 
                   v.organization_id, COALESCE(o.organization_name, v.vol_org) AS organization_name, v.vol_org,
                   COALESCE(GROUP_CONCAT(DISTINCT s.skill_name SEPARATOR ', '), '') AS skills,
                   v.availability, v.vol_area, v.status, v.emg_name, v.emg_number, v.registered_at
            FROM volunteers v
            JOIN users u ON v.user_id = u.user_id
            LEFT JOIN organizations o ON v.organization_id = o.organization_id
            LEFT JOIN volunteer_skills vs ON v.volunteer_id = vs.volunteer_id
            LEFT JOIN skills s ON vs.skill_id = s.skill_id
            WHERE 1=1
        `;
        const params = [];
        if (status) {
            query += ' AND v.status = ?';
            params.push(status);
        }
        if (availability) {
            query += ' AND v.availability = ?';
            params.push(availability);
        }
        if (search) {
            query += ' AND (u.fname LIKE ? OR u.email LIKE ? OR v.vol_area LIKE ? OR o.organization_name LIKE ? OR v.vol_org LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like, like, like, like);
        }
        query += `
            GROUP BY v.volunteer_id, v.user_id, u.fname, u.email, v.organization_id, o.organization_name,
                     v.vol_org, v.availability, v.vol_area, v.status, v.emg_name, v.emg_number, v.registered_at
            ORDER BY v.volunteer_id DESC
        `;
        const [volunteers] = await db.query(query, params);
        res.json(volunteers);
    } catch (error) {
        console.error('Error fetching volunteers:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all relief centers with joined shelter, hospital, and resource info (supports search)
app.get('/dashboard/reliefcenters', async (req, res) => {
    try {
        const { search } = req.query;
        let query = `
            SELECT rc.id AS center_id, rc.center_name, rc.location AS center_location, rc.latitude, rc.longitude,
                   s.shelter_id, s.name AS shelter_name, s.capacity AS shelter_capacity, s.current_occupancy AS shelter_occupancy,
                   h.hospital_id, h.name AS hospital_name, h.capacity AS hospital_capacity, h.current_occupancy AS hospital_occupancy,
                   res.id AS resource_item_id, rt.resource_name, res.quantity AS resource_quantity, rc.created_at
            FROM relief_centers rc
            LEFT JOIN shelters s ON rc.shel_id = s.shelter_id
            LEFT JOIN hospitals h ON rc.hos_id = h.hospital_id
            LEFT JOIN resources res ON rc.res_id = res.id
            LEFT JOIN resource_types rt ON res.resource_id = rt.resource_id
            WHERE 1=1
        `;
        const params = [];
        if (search) {
            query += ' AND (rc.center_name LIKE ? OR rc.location LIKE ? OR s.name LIKE ? OR h.name LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like, like, like);
        }
        query += ' ORDER BY rc.id DESC';
        const [centers] = await db.query(query, params);
        res.json(centers);
    } catch (error) {
        console.error('Error fetching relief centers:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all vehicles for dashboard (supports search, status, type filters)
app.get('/dashboard/vehicles', async (req, res) => {
    try {
        const { search, veh_status, vehicle_type } = req.query;
        let query = `
            SELECT v.vehicle_id, v.user_id, v.vehicle_type, v.registration_number, v.capacity,
                   v.veh_org_id, o.organization_name, v.current_location, v.veh_status,
                   v.vehicle_specifications, v.driver_name, v.driver_contact, v.created_at
            FROM vehicles v
            LEFT JOIN organizations o ON v.veh_org_id = o.organization_id
            WHERE 1=1
        `;
        const params = [];
        if (veh_status) {
            query += ' AND v.veh_status = ?';
            params.push(veh_status);
        }
        if (vehicle_type) {
            query += ' AND v.vehicle_type = ?';
            params.push(vehicle_type);
        }
        if (search) {
            query += ' AND (v.registration_number LIKE ? OR v.current_location LIKE ? OR v.driver_name LIKE ? OR o.organization_name LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like, like, like);
        }
        query += ' ORDER BY v.vehicle_id DESC';
        const [vehicles] = await db.query(query, params);
        res.json(vehicles);
    } catch (error) {
        console.error('Error fetching vehicles:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// =============================================================================
// VEHICLE DISPATCH WORKFLOW & RELATIONAL DISPATCH HISTORY (ACID Transactions)
// =============================================================================

app.get('/dashboard/dispatches', async (req, res) => {
    try {
        const { status, request_id, vehicle_id } = req.query;
        let query = `
            SELECT vd.dispatch_id, vd.request_id, vd.vehicle_id, vd.dispatch_status, vd.notes,
                   vd.dispatched_at, vd.completed_at,
                   v.vehicle_type, v.registration_number, v.driver_name, v.driver_contact,
                   r.victim_name, r.location AS request_location, r.priority, r.status AS request_status,
                   rt.resource_name, COALESCE(u.fname, 'System') AS dispatched_by_name
            FROM vehicle_dispatches vd
            JOIN vehicles v ON vd.vehicle_id = v.vehicle_id
            JOIN requests r ON vd.request_id = r.request_id
            JOIN resource_types rt ON r.resource_id = rt.resource_id
            LEFT JOIN users u ON vd.dispatched_by = u.user_id
            WHERE 1=1
        `;
        const params = [];
        if (status) {
            query += ' AND vd.dispatch_status = ?';
            params.push(status);
        }
        if (request_id) {
            query += ' AND vd.request_id = ?';
            params.push(request_id);
        }
        if (vehicle_id) {
            query += ' AND vd.vehicle_id = ?';
            params.push(vehicle_id);
        }
        query += ' ORDER BY vd.dispatched_at DESC, vd.dispatch_id DESC';
        const [rows] = await db.query(query, params);
        res.json(rows);
    } catch (error) {
        console.error('Error fetching dispatches:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.get('/dashboard/requests/:id/dispatches', async (req, res) => {
    try {
        const [rows] = await db.query(`
            SELECT vd.dispatch_id, vd.request_id, vd.vehicle_id, vd.dispatch_status, vd.notes,
                   vd.dispatched_at, vd.completed_at,
                   v.vehicle_type, v.registration_number, v.driver_name, v.driver_contact, v.veh_status,
                   COALESCE(u.fname, 'System') AS dispatched_by_name
            FROM vehicle_dispatches vd
            JOIN vehicles v ON vd.vehicle_id = v.vehicle_id
            LEFT JOIN users u ON vd.dispatched_by = u.user_id
            WHERE vd.request_id = ?
            ORDER BY vd.dispatched_at DESC, vd.dispatch_id DESC
        `, [req.params.id]);
        res.json(rows);
    } catch (error) {
        console.error('Error fetching request dispatches:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.post('/dashboard/requests/:id/dispatch', async (req, res) => {
    const requestId = parseInt(req.params.id, 10);
    const vehicleId = parseInt(req.body.vehicle_id, 10);
    const notes = req.body.notes ? String(req.body.notes).trim() : null;
    const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;

    if (!requestId || !vehicleId) {
        return res.status(400).json({ error: 'Valid request_id and vehicle_id are required' });
    }

    let conn;
    try {
        conn = await db.getConnection();
        await conn.beginTransaction();

        const [reqRows] = await conn.query(
            'SELECT request_id, status, victim_name, location, operation_id FROM requests WHERE request_id = ? FOR UPDATE',
            [requestId]
        );
        if (reqRows.length === 0) {
            await conn.rollback();
            return res.status(404).json({ error: 'Emergency request not found' });
        }
        if (reqRows[0].status === 'Completed') {
            await conn.rollback();
            return res.status(409).json({ error: 'Cannot dispatch a vehicle to an already completed request' });
        }

        const [vehRows] = await conn.query(
            'SELECT vehicle_id, vehicle_type, registration_number, veh_status FROM vehicles WHERE vehicle_id = ? FOR UPDATE',
            [vehicleId]
        );
        if (vehRows.length === 0) {
            await conn.rollback();
            return res.status(404).json({ error: 'Vehicle not found' });
        }
        if (vehRows[0].veh_status !== 'available') {
            await conn.rollback();
            return res.status(409).json({
                error: `Vehicle ${vehRows[0].registration_number} is currently '${vehRows[0].veh_status}' and unavailable for dispatch`
            });
        }

        const [dispRes] = await conn.query(
            'INSERT INTO vehicle_dispatches (request_id, vehicle_id, dispatched_by, dispatch_status, notes) VALUES (?, ?, ?, ?, ?)',
            [requestId, vehicleId, adminUserId, 'Dispatched', notes]
        );

        const linkedOpId = req.body.operation_id || reqRows[0].operation_id || null;
        if (linkedOpId) {
            try {
                await conn.query('UPDATE vehicle_dispatches SET operation_id = ? WHERE dispatch_id = ?', [linkedOpId, dispRes.insertId]);
            } catch (e) {}
        }

        await conn.query('UPDATE vehicles SET veh_status = ? WHERE vehicle_id = ?', ['in-use', vehicleId]);

        const oldStatus = reqRows[0].status;
        const newStatus = oldStatus === 'Pending' ? 'Processing' : oldStatus;
        if (newStatus !== oldStatus) {
            await conn.query('UPDATE requests SET status = ? WHERE request_id = ?', [newStatus, requestId]);
        }

        await conn.query(
            'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
            [
                requestId,
                oldStatus,
                newStatus,
                adminUserId,
                `Dispatched ${vehRows[0].vehicle_type} (${vehRows[0].registration_number})${notes ? ': ' + notes : ''}`
            ]
        );

        await conn.commit();
        res.status(201).json({
            message: 'Vehicle dispatched successfully',
            dispatch_id: dispRes.insertId,
            request_id: requestId,
            vehicle_id: vehicleId,
            dispatch_status: 'Dispatched'
        });
    } catch (error) {
        if (conn) {
            try { await conn.rollback(); } catch (e) {}
        }
        console.error('Vehicle dispatch transaction failed:', error);
        res.status(500).json({ error: 'Vehicle dispatch failed and was rolled back' });
    } finally {
        if (conn) conn.release();
    }
});

app.put('/dashboard/dispatches/:dispatchId', async (req, res) => {
    const dispatchId = parseInt(req.params.dispatchId, 10);
    const dispatchStatus = req.body.dispatch_status ? String(req.body.dispatch_status).trim() : '';
    const notes = req.body.notes !== undefined ? String(req.body.notes).trim() : null;
    const validStatuses = ['Dispatched', 'En Route', 'Delivered', 'Cancelled'];
    const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;

    if (!dispatchId || !validStatuses.includes(dispatchStatus)) {
        return res.status(400).json({ error: 'Valid dispatch_id and dispatch_status (Dispatched, En Route, Delivered, Cancelled) are required' });
    }

    let conn;
    try {
        conn = await db.getConnection();
        await conn.beginTransaction();

        const [dispRows] = await conn.query(
            'SELECT dispatch_id, request_id, vehicle_id, dispatch_status FROM vehicle_dispatches WHERE dispatch_id = ? FOR UPDATE',
            [dispatchId]
        );
        if (dispRows.length === 0) {
            await conn.rollback();
            return res.status(404).json({ error: 'Dispatch record not found' });
        }

        const current = dispRows[0];
        const isTerminal = dispatchStatus === 'Delivered' || dispatchStatus === 'Cancelled';

        await conn.query(
            'UPDATE vehicle_dispatches SET dispatch_status = ?, notes = COALESCE(?, notes), completed_at = ? WHERE dispatch_id = ?',
            [dispatchStatus, notes, isTerminal ? new Date() : null, dispatchId]
        );

        if (isTerminal) {
            const [otherActive] = await conn.query(
                'SELECT COUNT(*) AS cnt FROM vehicle_dispatches WHERE vehicle_id = ? AND dispatch_id <> ? AND dispatch_status IN ("Dispatched", "En Route")',
                [current.vehicle_id, dispatchId]
            );
            if (otherActive.length > 0 && otherActive[0].cnt === 0) {
                await conn.query('UPDATE vehicles SET veh_status = ? WHERE vehicle_id = ?', ['available', current.vehicle_id]);
            }
        }

        const [reqRows] = await conn.query('SELECT status FROM requests WHERE request_id = ?', [current.request_id]);
        const curReqStatus = reqRows.length > 0 ? reqRows[0].status : 'Processing';
        await conn.query(
            'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
            [current.request_id, curReqStatus, curReqStatus, adminUserId, `Vehicle Dispatch #${dispatchId} marked ${dispatchStatus}${notes ? ': ' + notes : ''}`]
        );

        await conn.commit();
        res.json({
            message: `Dispatch #${dispatchId} updated to ${dispatchStatus}`,
            dispatch_id: dispatchId,
            dispatch_status: dispatchStatus
        });
    } catch (error) {
        if (conn) {
            try { await conn.rollback(); } catch (e) {}
        }
        console.error('Error updating dispatch status:', error);
        res.status(500).json({ error: 'Failed to update dispatch status' });
    } finally {
        if (conn) conn.release();
    }
});

// Get all organizations for dashboard (supports search & organization_type filter)
app.get('/dashboard/organizations', async (req, res) => {
    try {
        const { search, organization_type } = req.query;
        let query = `
            SELECT organization_id, organization_name, organization_type, contact_person, 
                   cp_email, cp_phone, address, organization_description, website, created_at
            FROM organizations
            WHERE 1=1
        `;
        const params = [];
        if (organization_type) {
            query += ' AND organization_type = ?';
            params.push(organization_type);
        }
        if (search) {
            query += ' AND (organization_name LIKE ? OR contact_person LIKE ? OR cp_email LIKE ? OR address LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like, like, like);
        }
        query += ' ORDER BY organization_id DESC';
        const [organizations] = await db.query(query, params);
        res.json(organizations);
    } catch (error) {
        console.error('Error fetching organizations:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all hospitals for dashboard (supports search)
app.get('/dashboard/hospitals', async (req, res) => {
    try {
        const { search } = req.query;
        let query = `
            SELECT hospital_id, name, capacity, current_occupancy, contact_person, 
                   phone, email, location, latitude, longitude, osm_id, registration_date
            FROM hospitals
            WHERE 1=1
        `;
        const params = [];
        if (search) {
            query += ' AND (name LIKE ? OR location LIKE ? OR contact_person LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like, like);
        }
        query += ' ORDER BY hospital_id DESC';
        const [hospitals] = await db.query(query, params);
        res.json(hospitals.map(h => ({
            ...h,
            occupancy_ratio: h.capacity > 0 ? Math.round((h.current_occupancy / h.capacity) * 100) : 0
        })));
    } catch (error) {
        console.error('Error fetching hospitals:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all shelters for dashboard (supports search)
app.get('/dashboard/shelters', async (req, res) => {
    try {
        const { search } = req.query;
        let query = `
            SELECT shelter_id, name, capacity, current_occupancy, contact_person, 
                   phone, email, address, latitude, longitude, osm_id, registration_date
            FROM shelters
            WHERE 1=1
        `;
        const params = [];
        if (search) {
            query += ' AND (name LIKE ? OR address LIKE ? OR contact_person LIKE ?)';
            const like = `%${search}%`;
            params.push(like, like, like);
        }
        query += ' ORDER BY shelter_id DESC';
        const [shelters] = await db.query(query, params);
        res.json(shelters.map(s => ({
            ...s,
            occupancy_ratio: s.capacity > 0 ? Math.round((s.current_occupancy / s.capacity) * 100) : 0
        })));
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

// Helper to fetch latest persisted single entity by type & ID (never exposes password hashes)
async function fetchEntityById(entityType, id) {
    let query = '';
    switch (entityType) {
        case 'users':
            query = 'SELECT user_id, fname, email, username, role, created_at FROM users WHERE user_id = ?';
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
                SELECT v.*, u.fname as user_name, u.email as user_email,
                       COALESCE(o.organization_name, v.vol_org) AS organization_name,
                       COALESCE(GROUP_CONCAT(s.skill_name SEPARATOR ', '), '') as skills
                FROM volunteers v
                JOIN users u ON v.user_id = u.user_id
                LEFT JOIN organizations o ON v.organization_id = o.organization_id
                LEFT JOIN volunteer_skills vs ON v.volunteer_id = vs.volunteer_id
                LEFT JOIN skills s ON vs.skill_id = s.skill_id
                WHERE v.volunteer_id = ?
                GROUP BY v.volunteer_id, u.fname, u.email, o.organization_name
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
        case 'reliefcenters':
            query = `
                SELECT rc.id AS center_id, rc.center_name, rc.location, rc.location AS center_location,
                       rc.latitude, rc.longitude,
                       rc.shel_id AS shelter_id, rc.hos_id AS hospital_id, rc.res_id AS resource_id,
                       s.name AS shelter_name, h.name AS hospital_name, rt.resource_name, res.quantity AS resource_quantity
                FROM relief_centers rc
                LEFT JOIN shelters s ON rc.shel_id = s.shelter_id
                LEFT JOIN hospitals h ON rc.hos_id = h.hospital_id
                LEFT JOIN resources res ON rc.res_id = res.id
                LEFT JOIN resource_types rt ON res.resource_id = rt.resource_id
                WHERE rc.id = ?
            `;
            break;
        default:
            return { invalid: true };
    }
    const [results] = await db.query(query, [id]);
    return { record: results[0] || null };
}

// Get single entity by ID
app.get('/dashboard/:entityType/:id', async (req, res) => {
    const { entityType, id } = req.params;
    try {
        const { invalid, record } = await fetchEntityById(entityType, id);
        if (invalid) return res.status(400).json({ error: 'Invalid entity type' });
        if (!record) return res.status(404).json({ error: 'Entity not found' });
        res.json(record);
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
        let previousRequestStatus = null;
        
        switch(entityType) {
            case 'users': {
                const validRoles = ['Victim', 'Volunteer', 'Organization', 'Admin'];
                const [curRows] = await db.query('SELECT user_id, fname, email, username, role FROM users WHERE user_id = ?', [id]);
                if (curRows.length === 0) return res.status(404).json({ error: 'User not found' });
                const cur = curRows[0];
                const nextName = updateData.fname !== undefined ? String(updateData.fname).trim() : cur.fname;
                const nextEmail = updateData.email !== undefined ? String(updateData.email).trim() : cur.email;
                const nextUsername = updateData.username !== undefined ? String(updateData.username).trim() : cur.username;
                const nextRole = updateData.role !== undefined ? String(updateData.role).trim() : cur.role;
                if (!nextName || !nextEmail || !nextUsername) {
                    return res.status(400).json({ error: 'Name, email, and username are required' });
                }
                if (!validRoles.includes(nextRole)) {
                    return res.status(400).json({ error: 'Invalid role' });
                }
                query = 'UPDATE users SET fname = ?, email = ?, username = ?, role = ? WHERE user_id = ?';
                params = [nextName, nextEmail, nextUsername, nextRole, id];
                break;
            }

            case 'resources':
                if (updateData.quantity !== undefined && Number(updateData.quantity) < 0) {
                    return res.status(400).json({ error: 'Quantity must be a non-negative number' });
                }
                query = 'UPDATE resources SET quantity = ?, unit = ?, location = ?, expiry_date = ? WHERE id = ?';
                params = [Number(updateData.quantity), updateData.unit, updateData.location, updateData.expiry_date || null, id];
                break;
                
            case 'donations': {
                const hasExtendedFields =
                    updateData.donar_name !== undefined ||
                    updateData.donation_type !== undefined ||
                    updateData.donation_amount !== undefined ||
                    updateData.donation_type_qty !== undefined;
                if (!hasExtendedFields) {
                    query = `
                        UPDATE donations 
                        SET status = ?, description = COALESCE(?, description)
                        WHERE donation_id = ?
                    `;
                    params = [updateData.status, updateData.description !== undefined ? (updateData.description || null) : null, id];
                } else {
                    const [curRows] = await db.query('SELECT * FROM donations WHERE donation_id = ?', [id]);
                    if (curRows.length === 0) return res.status(404).json({ error: 'Donation not found' });
                    const cur = curRows[0];
                    const nextStatus = updateData.status || cur.status;
                    const nextDesc = updateData.description !== undefined ? (updateData.description || null) : cur.description;
                    const nextName = updateData.donar_name !== undefined ? updateData.donar_name : cur.donar_name;
                    const nextType = updateData.donation_type !== undefined ? updateData.donation_type : cur.donation_type;
                    const nextAmt = updateData.donation_amount !== undefined ? Math.max(0, Number(updateData.donation_amount || 0)) : cur.donation_amount;
                    const nextQty = updateData.donation_type_qty !== undefined ? Math.max(0, Number(updateData.donation_type_qty || 0)) : cur.donation_type_qty;
                    query = `
                        UPDATE donations 
                        SET status = ?, description = ?, donar_name = ?, donation_type = ?, donation_amount = ?, donation_type_qty = ? 
                        WHERE donation_id = ?
                    `;
                    params = [nextStatus, nextDesc, nextName, nextType, nextAmt, nextQty, id];
                }
                break;
            }

            case 'reliefcenters': {
                const [curRows] = await db.query('SELECT latitude, longitude FROM relief_centers WHERE id = ?', [id]);
                if (curRows.length === 0) return res.status(404).json({ error: 'Relief centre not found' });
                const nextLat = updateData.latitude !== undefined ? parseCoordinate(updateData.latitude, -90, 90) : curRows[0].latitude;
                const nextLon = updateData.longitude !== undefined ? parseCoordinate(updateData.longitude, -180, 180) : curRows[0].longitude;
                query = `
                    UPDATE relief_centers
                    SET center_name = ?, location = ?, hos_id = ?, res_id = ?, shel_id = ?, latitude = ?, longitude = ?
                    WHERE id = ?
                `;
                params = [
                    updateData.center_name, updateData.location,
                    updateData.hos_id || updateData.hospital_id || null,
                    updateData.res_id || updateData.resource_id || null,
                    updateData.shel_id || updateData.shelter_id || null,
                    nextLat, nextLon,
                    id
                ];
                break;
            }
                
            case 'requests': {
                const [oldRows] = await db.query('SELECT status FROM requests WHERE request_id = ?', [id]);
                if (oldRows.length === 0) return res.status(404).json({ error: 'Request not found' });
                previousRequestStatus = oldRows[0].status;
                query = `
                    UPDATE requests 
                    SET victim_name = ?, quantity = ?, priority = ?, status = ?, 
                        location = ?, additional_notes = ? 
                    WHERE request_id = ?
                `;
                params = [
                    updateData.victim_name, Number(updateData.quantity), updateData.priority, 
                    updateData.status, updateData.location, updateData.additional_notes || null, id
                ];
                break;
            }
                
            case 'vehicles': {
                if (updateData.capacity !== undefined && Number(updateData.capacity) <= 0) {
                    return res.status(400).json({ error: 'Vehicle capacity must be greater than 0' });
                }
                const [curRows] = await db.query('SELECT veh_org_id, vehicle_specifications FROM vehicles WHERE vehicle_id = ?', [id]);
                if (curRows.length === 0) return res.status(404).json({ error: 'Vehicle not found' });
                const nextOrgId = updateData.veh_org_id !== undefined
                    ? (updateData.veh_org_id === '' || updateData.veh_org_id === null ? null : Number(updateData.veh_org_id))
                    : curRows[0].veh_org_id;
                const nextSpecs = updateData.vehicle_specifications !== undefined
                    ? (updateData.vehicle_specifications || '')
                    : (curRows[0].vehicle_specifications || '');
                query = `
                    UPDATE vehicles 
                    SET vehicle_type = ?, registration_number = ?, capacity = ?, veh_org_id = ?,
                        current_location = ?, veh_status = ?, vehicle_specifications = ?, driver_name = ?, driver_contact = ? 
                    WHERE vehicle_id = ?
                `;
                params = [
                    updateData.vehicle_type, updateData.registration_number, Number(updateData.capacity),
                    nextOrgId, updateData.current_location || '', updateData.veh_status || 'available',
                    nextSpecs, updateData.driver_name || '', updateData.driver_contact || '', id
                ];
                break;
            }
                
            case 'volunteers':
                query = `
                    UPDATE volunteers 
                    SET vol_org = ?, availability = ?, vol_area = ?, 
                        status = ?, emg_name = ?, emg_number = ? 
                    WHERE volunteer_id = ?
                `;
                params = [
                    updateData.vol_org || null, updateData.availability,
                    updateData.vol_area || null, updateData.status, updateData.emg_name,
                    updateData.emg_number, id
                ];
                break;
                
            case 'hospitals': {
                const cap = Number(updateData.capacity);
                const occ = Number(updateData.current_occupancy);
                if (isNaN(cap) || cap < 0 || isNaN(occ) || occ < 0) {
                    return res.status(400).json({ error: 'Capacity and occupancy must be non-negative numbers' });
                }
                if (occ > cap) {
                    return res.status(400).json({ error: 'Current occupancy cannot exceed total capacity' });
                }
                const [curRows] = await db.query('SELECT latitude, longitude FROM hospitals WHERE hospital_id = ?', [id]);
                if (curRows.length === 0) return res.status(404).json({ error: 'Hospital not found' });
                const nextLat = updateData.latitude !== undefined ? parseCoordinate(updateData.latitude, -90, 90) : curRows[0].latitude;
                const nextLon = updateData.longitude !== undefined ? parseCoordinate(updateData.longitude, -180, 180) : curRows[0].longitude;
                query = `
                    UPDATE hospitals 
                    SET name = ?, capacity = ?, current_occupancy = ?, 
                        contact_person = ?, phone = ?, email = ?, location = ?, latitude = ?, longitude = ? 
                    WHERE hospital_id = ?
                `;
                params = [
                    updateData.name, cap, occ,
                    updateData.contact_person || null, updateData.phone, updateData.email || null,
                    updateData.location, nextLat, nextLon, id
                ];
                break;
            }
                
            case 'organizations':
                query = `
                    UPDATE organizations 
                    SET organization_name = ?, organization_type = ?, contact_person = ?, 
                        cp_email = ?, cp_phone = ?, address = ?, organization_description = ?, website = ? 
                    WHERE organization_id = ?
                `;
                params = [
                    updateData.organization_name, updateData.organization_type, updateData.contact_person,
                    updateData.cp_email, updateData.cp_phone, updateData.address,
                    updateData.organization_description || null, updateData.website || null, id
                ];
                break;
                
            case 'shelters': {
                const cap = Number(updateData.capacity);
                const occ = Number(updateData.current_occupancy);
                if (isNaN(cap) || cap < 0 || isNaN(occ) || occ < 0) {
                    return res.status(400).json({ error: 'Capacity and occupancy must be non-negative numbers' });
                }
                if (occ > cap) {
                    return res.status(400).json({ error: 'Current occupancy cannot exceed total capacity' });
                }
                const [curRows] = await db.query('SELECT latitude, longitude FROM shelters WHERE shelter_id = ?', [id]);
                if (curRows.length === 0) return res.status(404).json({ error: 'Shelter not found' });
                const nextLat = updateData.latitude !== undefined ? parseCoordinate(updateData.latitude, -90, 90) : curRows[0].latitude;
                const nextLon = updateData.longitude !== undefined ? parseCoordinate(updateData.longitude, -180, 180) : curRows[0].longitude;
                query = `
                    UPDATE shelters 
                    SET name = ?, capacity = ?, current_occupancy = ?, 
                        contact_person = ?, phone = ?, email = ?, address = ?, latitude = ?, longitude = ? 
                    WHERE shelter_id = ?
                `;
                params = [
                    updateData.name, cap, occ,
                    updateData.contact_person || null, updateData.phone, updateData.email || null,
                    updateData.address, nextLat, nextLon, id
                ];
                break;
            }
                
            default:
                return res.status(400).json({ error: 'Update not implemented for this entity type' });
        }

        const [updRes] = await db.query(query, params);
        if (!updRes || updRes.affectedRows === 0) {
            return res.status(404).json({ error: 'Entity not found' });
        }

        // Log request status transitions in request_status_history and sync volunteer mission status
        if (entityType === 'requests' && updateData.status && updateData.status !== previousRequestStatus) {
            try {
                const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
                await db.query(
                    'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
                    [id, previousRequestStatus, updateData.status, adminUserId, updateData.status_notes || 'Updated via Admin Dashboard']
                );
            } catch (histErr) {
                console.warn('Status history update log skipped:', histErr.message);
            }
            if (updateData.status === 'Completed' || previousRequestStatus === 'Completed') {
                await syncVolunteersForRequest(db, id);
            }
        }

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

        const { record } = await fetchEntityById(entityType, id);
        res.json({ message: `${entityType.slice(0, -1)} updated successfully`, record });
    } catch (error) {
        console.error(`Error updating ${entityType}:`, error);
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({ error: 'Duplicate unique value (e.g., registration number or email already exists)' });
        }
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Delete entity by ID
app.delete('/dashboard/:entityType/:id', async (req, res) => {
    const { entityType, id } = req.params;
    
    try {
        let query = '';
        let assignedVolIdsToSync = [];
        
        switch(entityType) {
            case 'users':
                query = 'DELETE FROM users WHERE user_id = ?';
                break;
            case 'requests': {
                const [vRows] = await db.query('SELECT volunteer_id FROM volunteer_request_assignment WHERE request_id = ?', [id]);
                assignedVolIdsToSync = vRows.map(v => v.volunteer_id);
                query = 'DELETE FROM requests WHERE request_id = ?';
                break;
            }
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
        
        const [delRes] = await db.query(query, [id]);
        if (!delRes || delRes.affectedRows === 0) {
            return res.status(404).json({ error: 'Entity not found' });
        }

        for (const vid of assignedVolIdsToSync) {
            await syncVolunteerMissionStatus(db, vid);
        }

        res.json({ message: `${entityType.slice(0, -1)} deleted successfully` });
    } catch (error) {
        console.error(`Error deleting ${entityType}:`, error);
        if (error.code === 'ER_ROW_IS_REFERENCED_2') {
            return res.status(409).json({ error: 'Cannot delete record because it is referenced by active related records' });
        }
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
            case 'users': {
                const validRoles = ['Victim', 'Volunteer', 'Organization', 'Admin'];
                if (!entityData.fname || !entityData.email || !entityData.password) {
                    return res.status(400).json({ error: 'Name, email, and password are required' });
                }
                const role = validRoles.includes(entityData.role) ? entityData.role : 'Victim';
                const username = (entityData.username && String(entityData.username).trim()) || String(entityData.email).split('@')[0];
                const hashed = await bcrypt.hash(String(entityData.password), 10);
                query = 'INSERT INTO users (fname, email, username, password, role) VALUES (?, ?, ?, ?, ?)';
                params = [String(entityData.fname).trim(), String(entityData.email).trim(), username, hashed, role];
                break;
            }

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
                    Number(entityData.quantity),
                    entityData.unit,
                    entityData.location,
                    entityData.expiry_date || null
                ];
                break;
                
            case 'organizations':
                if (!entityData.organization_name || !entityData.organization_type || !entityData.contact_person || !entityData.cp_email || !entityData.cp_phone || !entityData.address) {
                    return res.status(400).json({ error: 'Missing required organization fields' });
                }
                query = 'INSERT INTO organizations (organization_name, organization_type, contact_person, cp_email, cp_phone, address, organization_description, website) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
                params = [
                    entityData.organization_name,
                    entityData.organization_type,
                    entityData.contact_person,
                    entityData.cp_email,
                    entityData.cp_phone,
                    entityData.address,
                    entityData.organization_description || null,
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
                    Number(entityData.donation_amount || 0),
                    Number(entityData.donation_type_qty || 0),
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

            case 'reliefcenters': {
                if (!entityData.center_name || !entityData.location) {
                    return res.status(400).json({ error: 'Center name and location are required' });
                }
                const lat = parseCoordinate(entityData.latitude, -90, 90);
                const lon = parseCoordinate(entityData.longitude, -180, 180);
                query = 'INSERT INTO relief_centers (center_name, location, hos_id, res_id, shel_id, latitude, longitude) VALUES (?, ?, ?, ?, ?, ?, ?)';
                params = [
                    entityData.center_name,
                    entityData.location,
                    entityData.hos_id || entityData.hospital_id || null,
                    entityData.res_id || entityData.resource_id || null,
                    entityData.shel_id || entityData.shelter_id || null,
                    lat,
                    lon
                ];
                break;
            }

            case 'requests':
                if (!entityData.victim_name || !entityData.resource_id || !entityData.quantity || !entityData.location) {
                    return res.status(400).json({ error: 'Missing required request fields' });
                }
                const reqUserId = entityData.user_id || (req.session && req.session.user ? (req.session.user.user_id || req.session.user.id) : 1);
                query = 'INSERT INTO requests (victim_name, user_id, resource_id, quantity, priority, status, location, additional_notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
                params = [
                    entityData.victim_name,
                    reqUserId,
                    entityData.resource_id,
                    Number(entityData.quantity),
                    entityData.priority || 'MEDIUM',
                    entityData.status || 'Pending',
                    entityData.location,
                    entityData.additional_notes || null
                ];
                break;

            case 'vehicles': {
                if (!entityData.vehicle_type || !entityData.registration_number || !entityData.capacity) {
                    return res.status(400).json({ error: 'Missing required vehicle fields' });
                }
                if (Number(entityData.capacity) <= 0) {
                    return res.status(400).json({ error: 'Vehicle capacity must be greater than 0' });
                }
                const vehUserId = entityData.user_id || (req.session && req.session.user ? (req.session.user.user_id || req.session.user.id) : 1);
                query = 'INSERT INTO vehicles (user_id, vehicle_type, registration_number, capacity, veh_org_id, current_location, veh_status, vehicle_specifications, driver_name, driver_contact) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
                params = [
                    vehUserId,
                    entityData.vehicle_type,
                    entityData.registration_number.trim(),
                    Number(entityData.capacity),
                    entityData.veh_org_id || null,
                    entityData.current_location || '',
                    entityData.veh_status || 'available',
                    entityData.vehicle_specifications || '',
                    entityData.driver_name || '',
                    entityData.driver_contact || ''
                ];
                break;
            }

            case 'hospitals': {
                if (!entityData.name || !entityData.phone || !entityData.location) {
                    return res.status(400).json({ error: 'Hospital name, phone, and location are required' });
                }
                const cap = Number(entityData.capacity ?? 0);
                const occ = Number(entityData.current_occupancy ?? 0);
                if (isNaN(cap) || cap < 0 || isNaN(occ) || occ < 0) {
                    return res.status(400).json({ error: 'Capacity and occupancy must be non-negative numbers' });
                }
                if (occ > cap) {
                    return res.status(400).json({ error: 'Current occupancy cannot exceed total capacity' });
                }
                const lat = parseCoordinate(entityData.latitude, -90, 90);
                const lon = parseCoordinate(entityData.longitude, -180, 180);
                query = 'INSERT INTO hospitals (name, capacity, current_occupancy, contact_person, phone, email, location, latitude, longitude) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';
                params = [
                    entityData.name,
                    cap,
                    occ,
                    entityData.contact_person || null,
                    entityData.phone,
                    entityData.email || null,
                    entityData.location,
                    lat,
                    lon
                ];
                break;
            }

            case 'shelters': {
                if (!entityData.name || !entityData.phone || !entityData.address) {
                    return res.status(400).json({ error: 'Shelter name, phone, and address are required' });
                }
                const cap = Number(entityData.capacity ?? 0);
                const occ = Number(entityData.current_occupancy ?? 0);
                if (isNaN(cap) || cap < 0 || isNaN(occ) || occ < 0) {
                    return res.status(400).json({ error: 'Capacity and occupancy must be non-negative numbers' });
                }
                if (occ > cap) {
                    return res.status(400).json({ error: 'Current occupancy cannot exceed total capacity' });
                }
                const lat = parseCoordinate(entityData.latitude, -90, 90);
                const lon = parseCoordinate(entityData.longitude, -180, 180);
                query = 'INSERT INTO shelters (name, capacity, current_occupancy, contact_person, phone, email, address, latitude, longitude) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';
                params = [
                    entityData.name,
                    cap,
                    occ,
                    entityData.contact_person || null,
                    entityData.phone,
                    entityData.email || null,
                    entityData.address,
                    lat,
                    lon
                ];
                break;
            }

            default:
                return res.status(400).json({ error: 'Create not implemented for this entity type' });
        }
        
        const [result] = await db.query(query, params);

        if (entityType === 'requests') {
            try {
                const adminUserId = (req.session && req.session.user && req.session.user.user_id) || null;
                await db.query(
                    'INSERT INTO request_status_history (request_id, old_status, new_status, changed_by, notes) VALUES (?, ?, ?, ?, ?)',
                    [result.insertId, null, entityData.status || 'Pending', adminUserId, 'Created via Admin Dashboard']
                );
            } catch (e) {}
        }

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
        const { record } = await fetchEntityById(entityType, result.insertId);
        res.status(201).json({ 
            message: `${entityType.slice(0, -1)} created successfully`,
            id: result.insertId,
            record
        });
    } catch (error) {
        console.error(`Error creating ${entityType}:`, error);
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({ error: 'Duplicate unique value (e.g., registration number or email already exists)' });
        }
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

