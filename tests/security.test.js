/**
 * =============================================================================
 * RELIEFX AUTOMATED SECURITY & RBAC TEST SUITE
 * Test Runner: Node.js Native Test Framework (node --test)
 * Requirements Covered:
 *   1. Successful registration
 *   2. Password stored as bcrypt hash
 *   3. Successful login
 *   4. Invalid password rejection
 *   5. Session creation
 *   6. Session invalidation after logout
 *   7. Anonymous dashboard access rejection
 *   8. Victim attempting admin access
 *   9. Admin access success
 *  10. Victim updating own request
 *  11. Victim attempting to update another user's request (BOLA rejection)
 *  12. Victim attempting to delete another user's request (BOLA rejection)
 *  13. Unauthorized administrative mutations (BOLA / Admin guard rejection)
 * =============================================================================
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const bcrypt = require('bcrypt');

// In-Memory Database Store for Isolation & Deterministic Execution
const memoryDb = {
    users: [],
    requests: [],
    resources: [
        { id: 1, resource_id: 1, quantity: 100, unit: 'Liters', location: 'Central Warehouse' }
    ],
    nextUserId: 1,
    nextRequestId: 1
};

// Seed an existing Admin and an existing Victim 2 into memoryDb
async function seedInitialData() {
    const adminHash = await bcrypt.hash('AdminSecret123!', 10);
    const victim2Hash = await bcrypt.hash('Victim2Secret123!', 10);

    memoryDb.users.push({
        user_id: 99,
        fname: 'System Administrator',
        email: 'admin@reliefx.org',
        username: 'admin',
        password: adminHash,
        role: 'Admin'
    });

    memoryDb.users.push({
        user_id: 88,
        fname: 'Other Victim',
        email: 'victim2@reliefx.org',
        username: 'victim2',
        password: victim2Hash,
        role: 'Victim'
    });

    // Seed request #2 owned by victim2 (user_id: 88)
    memoryDb.requests.push({
        request_id: 2,
        user_id: 88,
        victim_name: 'Other Victim',
        resource_id: 1,
        quantity: 5,
        priority: 'HIGH',
        location: 'Sector 4',
        additional_notes: 'Urgent water need'
    });
}

// Create Mock DB Pool
const mockDb = {
    query: async (sql, params = []) => {
        const queryStr = sql.trim();

        // 1. SELECT user for login or check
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

        // 5. UPDATE users SET password
        if (queryStr.includes('UPDATE users SET password = ? WHERE user_id = ?')) {
            const [newHash, uid] = params;
            const user = memoryDb.users.find(u => u.user_id === uid);
            if (user) user.password = newHash;
            return [{ affectedRows: 1 }];
        }

        // 6. SELECT request by ID
        if (queryStr.includes('FROM requests WHERE request_id = ?')) {
            const [rid] = params;
            const found = memoryDb.requests.filter(r => r.request_id === parseInt(rid, 10));
            return [found.map(r => ({ ...r }))];
        }

        // 7. INSERT INTO requests
        if (queryStr.includes('INSERT INTO requests')) {
            const [user_id, victim_name, resource_id, quantity, priority, location, additional_notes] = params;
            const newReq = {
                request_id: memoryDb.nextRequestId++,
                user_id,
                victim_name,
                resource_id,
                quantity,
                priority,
                location,
                additional_notes
            };
            memoryDb.requests.push(newReq);
            return [{ insertId: newReq.request_id }];
        }

        // 8. UPDATE requests
        if (queryStr.includes('UPDATE requests')) {
            const [victim_name, resource_id, quantity, priority, location, additional_notes, rid] = params;
            const req = memoryDb.requests.find(r => r.request_id === parseInt(rid, 10));
            if (req) {
                req.victim_name = victim_name;
                req.resource_id = resource_id;
                req.quantity = quantity;
                req.priority = priority;
                req.location = location;
                req.additional_notes = additional_notes;
            }
            return [{ affectedRows: req ? 1 : 0 }];
        }

        // 9. DELETE FROM requests
        if (queryStr.includes('DELETE FROM requests WHERE request_id = ?')) {
            const [rid] = params;
            const idx = memoryDb.requests.findIndex(r => r.request_id === parseInt(rid, 10));
            if (idx !== -1) memoryDb.requests.splice(idx, 1);
            return [{ affectedRows: idx !== -1 ? 1 : 0 }];
        }

        // 10. Dashboard Stats queries
        if (queryStr.includes('COUNT(*) as count FROM users')) {
            return [[{ count: memoryDb.users.length }]];
        }
        if (queryStr.includes('COUNT(*) as count FROM resource_types')) {
            return [[{ count: 6 }]];
        }
        if (queryStr.includes('COUNT(*) as count FROM resources')) {
            return [[{ count: memoryDb.resources.length }]];
        }
        if (queryStr.includes('COUNT(*) as count FROM requests')) {
            return [[{ count: memoryDb.requests.length }]];
        }
        if (queryStr.includes('COUNT(*) as count FROM volunteers')) {
            return [[{ count: 0 }]];
        }
        if (queryStr.includes('SUM(donation_amount) as total FROM donations')) {
            return [[{ total: 5000 }]];
        }
        if (queryStr.includes('COUNT(*) as count FROM vehicles')) {
            return [[{ count: 3 }]];
        }

        // 11. Dashboard Resource mutations
        if (queryStr.includes('UPDATE resources')) {
            return [{ affectedRows: 1 }];
        }
        if (queryStr.includes('DELETE FROM resources')) {
            return [{ affectedRows: 1 }];
        }

        return [[]];
    }
};

// Inject mockDb into require cache before loading index.js
const dbPath = require.resolve('../db.js');
require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: mockDb
};

// Load Express App with Injected Mock Driver
const app = require('../index.js');

let server;
let testBaseUrl;

// Helper: HTTP Request utility for integration testing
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

// Helper to extract session cookie from Set-Cookie header
function extractCookie(headers) {
    const setCookie = headers['set-cookie'];
    if (!setCookie) return null;
    const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    return cookieHeader.split(';')[0];
}

describe('RELIEFX Authentication, Session Security & RBAC Test Suite', () => {
    let victimSessionCookie = null;
    let adminSessionCookie = null;
    let victimRequestId = null;

    before(async () => {
        await seedInitialData();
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

    test('1. Successful registration creates new user with default Victim role', async () => {
        const res = await makeRequest('POST', '/signup', {
            fullName: 'Jane Doe',
            signupEmail: 'jane@reliefx.org',
            signupPassword: 'StrongPassword123!'
        });

        assert.strictEqual(res.status, 201);
        assert.ok(typeof res.body === 'string' && res.body.includes('registered successfully'));

        const storedUser = memoryDb.users.find(u => u.email === 'jane@reliefx.org');
        assert.ok(storedUser, 'User must exist in database');
        assert.strictEqual(storedUser.role, 'Victim', 'Default role must be Victim');
    });

    test('2. Password is stored as a secure bcrypt hash (never plaintext)', async () => {
        const storedUser = memoryDb.users.find(u => u.email === 'jane@reliefx.org');
        assert.ok(storedUser.password, 'Password field must exist');
        assert.notStrictEqual(storedUser.password, 'StrongPassword123!', 'Plaintext password must never be stored');
        assert.match(storedUser.password, /^\$2[aby]\$\d{2}\$/, 'Password must match bcrypt hash pattern');

        const isMatch = await bcrypt.compare('StrongPassword123!', storedUser.password);
        assert.strictEqual(isMatch, true, 'bcrypt.compare must verify the raw password against the stored hash');
    });

    test('3. Successful login authenticates user and issues hardened session cookie', async () => {
        const res = await makeRequest('POST', '/login', {
            usernameOrEmail: 'jane@reliefx.org',
            password: 'StrongPassword123!'
        });

        assert.strictEqual(res.status, 200);
        victimSessionCookie = extractCookie(res.headers);
        assert.ok(victimSessionCookie, 'Session cookie must be returned in Set-Cookie header');
        assert.ok(victimSessionCookie.startsWith('reliefx_session_id='), 'Cookie name must match reliefx_session_id');

        // Verify Set-Cookie hardening flags
        const setCookieHeader = res.headers['set-cookie'][0];
        assert.match(setCookieHeader, /HttpOnly/i, 'Session cookie must have HttpOnly flag');
        assert.match(setCookieHeader, /SameSite=Lax/i, 'Session cookie must have SameSite=Lax');
    });

    test('4. Invalid password rejection returns HTTP 401 without creating session', async () => {
        const res = await makeRequest('POST', '/login', {
            usernameOrEmail: 'jane@reliefx.org',
            password: 'WrongPassword999!'
        });

        assert.strictEqual(res.status, 401);
        assert.ok(typeof res.body === 'string' && res.body.includes('Invalid username/email or password'));
    });

    test('5. Session creation and authentication check via /check-auth', async () => {
        const res = await makeRequest('GET', '/check-auth', null, victimSessionCookie);

        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.loggedIn, true);
        assert.strictEqual(res.body.user.email, 'jane@reliefx.org');
        assert.strictEqual(res.body.user.role, 'Victim');
    });

    test('6. Session invalidation after logout clears cookie and destroys session', async () => {
        // Logout using the victim cookie
        const logoutRes = await makeRequest('POST', '/logout', null, victimSessionCookie);
        assert.strictEqual(logoutRes.status, 200);

        // Verify that subsequent check-auth using that cookie reports loggedIn: false
        const checkRes = await makeRequest('GET', '/check-auth', null, victimSessionCookie);
        assert.strictEqual(checkRes.status, 200);
        assert.strictEqual(checkRes.body.loggedIn, false);
    });

    test('7. Anonymous dashboard access rejection returns HTTP 401 for API', async () => {
        const res = await makeRequest('GET', '/dashboard/stats');
        assert.strictEqual(res.status, 401);
        assert.ok(res.body.error && res.body.error.includes('Unauthorized'));
    });

    test('8. Victim attempting admin dashboard access returns HTTP 403 Forbidden', async () => {
        // Log Jane back in as Victim
        const loginRes = await makeRequest('POST', '/login', {
            usernameOrEmail: 'jane@reliefx.org',
            password: 'StrongPassword123!'
        });
        victimSessionCookie = extractCookie(loginRes.headers);

        // Attempt access to admin endpoint
        const res = await makeRequest('GET', '/dashboard/stats', null, victimSessionCookie);
        assert.strictEqual(res.status, 403);
        assert.ok(res.body.error && res.body.error.includes('Forbidden'));
    });

    test('9. Admin access success allows administrative telemetry access', async () => {
        // Log in as Admin
        const adminLogin = await makeRequest('POST', '/login', {
            usernameOrEmail: 'admin@reliefx.org',
            password: 'AdminSecret123!'
        });
        assert.strictEqual(adminLogin.status, 200);
        adminSessionCookie = extractCookie(adminLogin.headers);

        const res = await makeRequest('GET', '/dashboard/stats', null, adminSessionCookie);
        assert.strictEqual(res.status, 200);
        assert.ok(res.body.totalUsers >= 1);
        assert.ok(res.body.totalRequests >= 0);
    });

    test('10. Victim updating own request succeeds with HTTP 200', async () => {
        const janeUser = memoryDb.users.find(u => u.email === 'jane@reliefx.org');

        // Seed request #1 owned by Jane
        victimRequestId = 1;
        memoryDb.requests.push({
            request_id: 1,
            user_id: janeUser.user_id,
            victim_name: 'Jane Doe',
            resource_id: 1,
            quantity: 10,
            priority: 'MEDIUM',
            location: 'Downtown Shelter',
            additional_notes: 'Initial request'
        });

        const updateRes = await makeRequest('PUT', `/update-request/${victimRequestId}`, {
            victimName: 'Jane Doe',
            resourceId: 1,
            quantity: 20,
            priority: 'HIGH',
            location: 'Downtown Shelter',
            notes: 'Updated quantity'
        }, victimSessionCookie);

        assert.strictEqual(updateRes.status, 200);
        assert.strictEqual(updateRes.body.message, 'Request updated successfully');

        const updatedReq = memoryDb.requests.find(r => r.request_id === 1);
        assert.strictEqual(updatedReq.quantity, 20);
        assert.strictEqual(updatedReq.priority, 'HIGH');
    });

    test('11. BOLA Check: Victim attempting to update another user request is rejected with HTTP 403', async () => {
        // Request #2 is owned by user 88 (victim2@reliefx.org), Jane is user_id of jane@reliefx.org
        const updateRes = await makeRequest('PUT', '/update-request/2', {
            victimName: 'Hacked Victim',
            resourceId: 1,
            quantity: 999,
            priority: 'CRITICAL',
            location: 'Attacker Location',
            notes: 'Tampered request'
        }, victimSessionCookie);

        assert.strictEqual(updateRes.status, 403);
        assert.ok(updateRes.body.error && updateRes.body.error.includes('Forbidden'));

        // Verify request #2 was NOT modified
        const req2 = memoryDb.requests.find(r => r.request_id === 2);
        assert.strictEqual(req2.quantity, 5, 'Target request data must remain untampered');
    });

    test('12. BOLA Check: Victim attempting to delete another user request is rejected with HTTP 403', async () => {
        const deleteRes = await makeRequest('DELETE', '/delete-request/2', null, victimSessionCookie);

        assert.strictEqual(deleteRes.status, 403);
        assert.ok(deleteRes.body.error && deleteRes.body.error.includes('Forbidden'));

        // Verify request #2 was NOT deleted
        const req2 = memoryDb.requests.find(r => r.request_id === 2);
        assert.ok(req2, 'Target request must remain in database');
    });

    test('13. Unauthorized administrative mutations are rejected (HTTP 401 / 403)', async () => {
        // A. Anonymous mutation rejected with 401
        const anonPut = await makeRequest('PUT', '/dashboard/resources/1', {
            quantity: 50,
            unit: 'Liters',
            location: 'Compromised Location'
        });
        assert.strictEqual(anonPut.status, 401);

        // B. Victim mutation rejected with 403
        const victimPut = await makeRequest('PUT', '/dashboard/resources/1', {
            quantity: 50,
            unit: 'Liters',
            location: 'Compromised Location'
        }, victimSessionCookie);
        assert.strictEqual(victimPut.status, 403);

        // C. Admin mutation succeeds with 200
        const adminPut = await makeRequest('PUT', '/dashboard/resources/1', {
            quantity: 150,
            unit: 'Liters',
            location: 'Authorized Warehouse'
        }, adminSessionCookie);
        assert.strictEqual(adminPut.status, 200);
    });

    test('Bonus: Self-assignment of Admin during registration is prohibited with HTTP 403', async () => {
        const res = await makeRequest('POST', '/signup', {
            fullName: 'Rogue User',
            signupEmail: 'rogue@reliefx.org',
            signupPassword: 'HackerPassword123!',
            role: 'Admin'
        });

        assert.strictEqual(res.status, 403);
        assert.ok(typeof res.body === 'string' && res.body.includes('prohibited'));
    });
});
