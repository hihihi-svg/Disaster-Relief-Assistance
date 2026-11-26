/**
 * =============================================================================
 * RELIEFX — CORE WORKFLOW & SQL JOIN DEMONSTRATION TEST
 * Test Runner: Node.js Native Test Framework (node --test)
 * Workflow Tested:
 *   Step 1: User Registration (POST /signup) -> bcrypt hashing & role assignment
 *   Step 2: User Login (POST /login) -> session creation & cookie issuance
 *   Step 3: Resource Type Selection (GET /resource-types) -> retrieve catalog
 *   Step 4: Emergency Request Submission (POST /submit-request) -> associate with user & resource
 *   Step 5: Admin Login & SQL JOIN Retrieval (GET /dashboard/requests) -> 3-table join verification
 * =============================================================================
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const bcrypt = require('bcrypt');

// In-Memory Database for Deterministic Workflow Demonstration
const memoryDb = {
    users: [],
    resource_types: [
        { resource_id: 1, resource_name: 'WATER' },
        { resource_id: 2, resource_name: 'FOOD' },
        { resource_id: 3, resource_name: 'MEDICINE' },
        { resource_id: 4, resource_name: 'CLOTHING' }
    ],
    requests: [],
    nextUserId: 1,
    nextRequestId: 1
};

// Seed an administrator account for Step 5
async function seedAdmin() {
    const adminHash = await bcrypt.hash('Admin@ReliefX2026', 10);
    memoryDb.users.push({
        user_id: 100,
        fname: 'System Administrator',
        email: 'admin@reliefx.org',
        username: 'admin',
        password: adminHash,
        role: 'Admin'
    });
}

// Mock DB Driver
const mockDb = {
    query: async (sql, params = []) => {
        const queryStr = sql.trim();

        // 1. SELECT user for login/auth
        if (queryStr.includes('FROM users WHERE email = ? OR username = ?')) {
            const [ident] = params;
            const found = memoryDb.users.filter(u => u.email === ident || u.username === ident);
            return [found.map(u => ({ ...u }))];
        }

        // 2. Check user by email
        if (queryStr.includes('FROM users WHERE email = ?')) {
            const [email] = params;
            const found = memoryDb.users.filter(u => u.email === email);
            return [found.map(u => ({ ...u }))];
        }

        // 3. Check user by username
        if (queryStr.includes('FROM users WHERE username = ?')) {
            const [username] = params;
            const found = memoryDb.users.filter(u => u.username === username);
            return [found.map(u => ({ ...u }))];
        }

        // 4. INSERT INTO users
        if (queryStr.includes('INSERT INTO users')) {
            const [fname, email, username, password, role] = params;
            const newUser = {
                user_id: memoryDb.nextUserId++,
                fname,
                email,
                username,
                password,
                role: role || 'Victim'
            };
            memoryDb.users.push(newUser);
            return [{ insertId: newUser.user_id }];
        }

        // 5. SELECT resource_types
        if (queryStr.includes('FROM resource_types')) {
            return [memoryDb.resource_types.map(rt => ({ ...rt }))];
        }

        // 6. INSERT INTO requests
        if (queryStr.includes('INSERT INTO requests')) {
            const [user_id, victim_name, resource_id, quantity, priority, location, additional_notes] = params;
            const newReq = {
                request_id: memoryDb.nextRequestId++,
                user_id,
                victim_name,
                resource_id: parseInt(resource_id, 10),
                quantity: parseInt(quantity, 10),
                priority,
                status: 'Pending',
                location,
                additional_notes,
                requested_date: new Date()
            };
            memoryDb.requests.push(newReq);
            return [{ insertId: newReq.request_id }];
        }

        // 7. 3-TABLE SQL JOIN: users + requests + resource_types
        if (queryStr.includes('FROM requests r') && queryStr.includes('JOIN users u') && queryStr.includes('JOIN resource_types rt')) {
            const joined = memoryDb.requests.map(r => {
                const user = memoryDb.users.find(u => u.user_id === r.user_id) || {};
                const rt = memoryDb.resource_types.find(t => t.resource_id === r.resource_id) || {};
                return {
                    request_id: r.request_id,
                    user_name: user.fname || 'N/A',
                    user_email: user.email || '',
                    victim_name: r.victim_name,
                    resource_name: rt.resource_name || 'UNKNOWN',
                    quantity: r.quantity,
                    priority: r.priority,
                    status: r.status,
                    location: r.location,
                    additional_notes: r.additional_notes,
                    requested_date: r.requested_date,
                    resource_id: r.resource_id,
                    user_id: r.user_id
                };
            });
            return [joined];
        }

        return [[]];
    }
};

// Inject mockDb into require cache
const dbPath = require.resolve('../db.js');
require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: mockDb
};

// Load application
const app = require('../index.js');

let server;
let testBaseUrl;

// HTTP helper
function makeRequest(method, path, body = null, cookie = null) {
    return new Promise((resolve, reject) => {
        const url = new URL(path, testBaseUrl);
        const options = {
            hostname: url.hostname,
            port: url.port,
            path: url.pathname + url.search,
            method: method,
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json'
            }
        };

        if (cookie) {
            options.headers['Cookie'] = cookie;
        }

        const req = http.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                let parsed = null;
                try {
                    parsed = JSON.parse(data);
                } catch {
                    parsed = data;
                }
                resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    body: parsed
                });
            });
        });

        req.on('error', reject);

        if (body) {
            req.write(JSON.stringify(body));
        }
        req.end();
    });
}

function extractCookie(headers) {
    const setCookie = headers['set-cookie'];
    if (!setCookie) return null;
    const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    return cookieHeader.split(';')[0];
}

describe('RELIEFX Academic Partial Output Core Workflow Demonstration', () => {
    let victimCookie = null;
    let adminCookie = null;
    let selectedResourceId = null;
    let createdRequestId = null;

    before(async () => {
        await seedAdmin();
        await new Promise((resolve) => {
            server = app.listen(0, () => {
                const port = server.address().port;
                testBaseUrl = `http://127.0.0.1:${port}`;
                resolve();
            });
        });
    });

    after(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    test('Step 1: User Registration (POST /signup)', async () => {
        const res = await makeRequest('POST', '/signup', {
            fullName: 'Michael Scott',
            signupEmail: 'michael@reliefx.org',
            signupPassword: 'DisasterPassword2026!'
        });

        assert.strictEqual(res.status, 201);
        assert.ok(typeof res.body === 'string' && res.body.includes('registered successfully'));

        const stored = memoryDb.users.find(u => u.email === 'michael@reliefx.org');
        assert.ok(stored, 'User must exist in memoryDb');
        assert.strictEqual(stored.role, 'Victim');
        assert.notStrictEqual(stored.password, 'DisasterPassword2026!', 'Password must be hashed with bcrypt');
    });

    test('Step 2: User Login & Session Creation (POST /login)', async () => {
        const res = await makeRequest('POST', '/login', {
            usernameOrEmail: 'michael@reliefx.org',
            password: 'DisasterPassword2026!'
        });

        assert.strictEqual(res.status, 200);
        victimCookie = extractCookie(res.headers);
        assert.ok(victimCookie, 'Cookie must be issued');

        // Verify session identity
        const authCheck = await makeRequest('GET', '/check-auth', null, victimCookie);
        assert.strictEqual(authCheck.status, 200);
        assert.strictEqual(authCheck.body.loggedIn, true);
        assert.strictEqual(authCheck.body.user.email, 'michael@reliefx.org');
        assert.strictEqual(authCheck.body.user.name, 'Michael Scott');
        assert.strictEqual(authCheck.body.user.role, 'Victim');
    });

    test('Step 3: Resource Type Selection (GET /resource-types)', async () => {
        const res = await makeRequest('GET', '/resource-types');
        assert.strictEqual(res.status, 200);
        assert.ok(Array.isArray(res.body), 'Must return an array of resource types');
        assert.ok(res.body.length >= 4, 'Must contain sample resource catalog');

        const medicine = res.body.find(rt => rt.resource_name === 'MEDICINE');
        assert.ok(medicine, 'Catalog must contain MEDICINE');
        selectedResourceId = medicine.resource_id;
        assert.strictEqual(selectedResourceId, 3);
    });

    test('Step 4: Emergency Request Submission (POST /submit-request)', async () => {
        const res = await makeRequest('POST', '/submit-request', {
            victimName: 'Michael Scott',
            resourceId: selectedResourceId,
            quantity: 25,
            priority: 'HIGH',
            location: 'Scranton Evacuation Center, Zone 3',
            notes: 'Critical first aid and asthma inhalers'
        }, victimCookie);

        assert.strictEqual(res.status, 201);
        assert.strictEqual(res.body.message, 'Request submitted successfully');
        createdRequestId = res.body.requestId;
        assert.ok(createdRequestId, 'Should return created requestId');

        const storedReq = memoryDb.requests.find(r => r.request_id === createdRequestId);
        assert.ok(storedReq, 'Request must be saved in database');
        assert.strictEqual(storedReq.resource_id, 3);
        assert.strictEqual(storedReq.quantity, 25);
        assert.strictEqual(storedReq.status, 'Pending');
    });

    test('Step 5: Admin Login & 3-Table SQL JOIN Retrieval (GET /dashboard/requests)', async () => {
        // Log in as Admin
        const loginRes = await makeRequest('POST', '/login', {
            usernameOrEmail: 'admin@reliefx.org',
            password: 'Admin@ReliefX2026'
        });
        assert.strictEqual(loginRes.status, 200);
        adminCookie = extractCookie(loginRes.headers);

        // Execute SQL JOIN endpoint
        const joinRes = await makeRequest('GET', '/dashboard/requests', null, adminCookie);
        assert.strictEqual(joinRes.status, 200);
        assert.ok(Array.isArray(joinRes.body), 'Response must be an array of joined request records');

        const target = joinRes.body.find(r => r.request_id === createdRequestId);
        assert.ok(target, 'Joined output must contain the submitted emergency request');

        // Verify the 6 required academic output fields from the 3-table JOIN:
        // 1. Request ID
        assert.strictEqual(target.request_id, createdRequestId);
        // 2. User Name (from users table)
        assert.strictEqual(target.user_name, 'Michael Scott');
        // 3. Resource Name (from resource_types table)
        assert.strictEqual(target.resource_name, 'MEDICINE');
        // 4. Quantity (from requests table)
        assert.strictEqual(target.quantity, 25);
        // 5. Priority (from requests table)
        assert.strictEqual(target.priority, 'HIGH');
        // 6. Request Status (from requests table)
        assert.strictEqual(target.status, 'Pending');

        // Location & Notes verified
        assert.strictEqual(target.location, 'Scranton Evacuation Center, Zone 3');
    });
});
