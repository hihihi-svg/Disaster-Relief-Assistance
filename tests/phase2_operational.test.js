/**
 * =============================================================================
 * RELIEFX — PHASE 2 OPERATIONAL MODULES TEST SUITE
 * Covers:
 *   1. Organization Management CRUD + filters
 *   2. Vehicle Management CRUD + availability tracking
 *   3. Hospital & Shelter Management CRUD + occupancy <= capacity validation
 *   4. Authenticated Volunteer Portal + strict BOLA task-status enforcement
 *   5. Vehicle Dispatch ACID workflow + relational dispatch history
 *   6. Validated Password Reset token flow (SHA-256, expiry, single-use, bcrypt)
 *   7. Public Navigation links & auth guard on /volunteer-portal
 * =============================================================================
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const bcrypt = require('bcrypt');

function createInitialState() {
    return {
        users: [
            { user_id: 1, fname: 'System Admin', email: 'admin@reliefx.org', username: 'admin', password: '', role: 'Admin' },
            { user_id: 2, fname: 'Alice Victim', email: 'alice@reliefx.org', username: 'alice', password: '', role: 'Victim' },
            { user_id: 3, fname: 'John Responder', email: 'john@reliefx.org', username: 'john', password: '', role: 'Volunteer' },
            { user_id: 4, fname: 'Sara Responder', email: 'sara@reliefx.org', username: 'sara', password: '', role: 'Volunteer' }
        ],
        organizations: [
            { organization_id: 1, organization_name: 'Red Cross Aid', organization_type: 'NGO', contact_person: 'Jane', cp_email: 'jane@rc.org', cp_phone: '555-0100', address: '100 Aid Ave', organization_description: 'Relief NGO', website: 'https://rc.org' }
        ],
        vehicles: [],
        hospitals: [
            { hospital_id: 1, name: 'General Hospital', capacity: 200, current_occupancy: 120, contact_person: 'Dr. Rao', phone: '555-0200', email: 'hosp@reliefx.org', location: 'Central' }
        ],
        shelters: [
            { shelter_id: 1, name: 'North Shelter', capacity: 150, current_occupancy: 50, contact_person: 'Mr. Das', phone: '555-0300', email: 'shel@reliefx.org', address: 'North Road' }
        ],
        resource_types: [
            { resource_id: 1, resource_name: 'WATER' }
        ],
        requests: [
            { request_id: 1, user_id: 2, victim_name: 'Alice Victim', resource_id: 1, quantity: 20, priority: 'HIGH', status: 'Pending', location: 'Hall B', additional_notes: 'Water', requested_date: new Date() },
            { request_id: 2, user_id: 2, victim_name: 'Unassigned Victim', resource_id: 1, quantity: 10, priority: 'MEDIUM', status: 'Pending', location: 'Hall C', additional_notes: 'Water', requested_date: new Date() }
        ],
        volunteers: [
            { volunteer_id: 1, user_id: 3, vol_org: 'Red Cross Aid', organization_id: 1, availability: 'Full-time', vol_area: 'Central', status: 'Active', emg_name: 'Mary', emg_number: '555-0111' },
            { volunteer_id: 2, user_id: 4, vol_org: 'Red Cross Aid', organization_id: 1, availability: 'On-call', vol_area: 'South', status: 'Active', emg_name: 'Tom', emg_number: '555-0112' }
        ],
        volunteer_request_assignment: [
            { volunteer_id: 1, request_id: 1, assigned_by: 1, notes: 'Deliver water', assigned_at: new Date() }
        ],
        vehicle_dispatches: [],
        request_status_history: [],
        password_reset_tokens: [],
        nextIds: { org: 2, veh: 1, hosp: 2, shel: 2, disp: 1, hist: 1, tok: 1 }
    };
}

let state = createInitialState();

function runQuery(target, sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (q.includes('FROM users WHERE email = ? OR username = ?')) {
        const [ident] = params;
        return [target.users.filter(u => u.email === ident || u.username === ident).map(u => ({ ...u }))];
    }
    if (q.startsWith('SELECT user_id, email FROM users WHERE email = ?')) {
        return [target.users.filter(u => u.email === params[0]).map(u => ({ user_id: u.user_id, email: u.email }))];
    }
    if (q.startsWith('UPDATE users SET password = ? WHERE user_id = ?')) {
        const u = target.users.find(x => x.user_id === Number(params[1]));
        if (u) u.password = params[0];
        return [{ affectedRows: u ? 1 : 0 }];
    }
    if (q.startsWith('INSERT INTO password_reset_tokens')) {
        const [user_id, token_hash, expires_at] = params;
        const id = target.nextIds.tok++;
        target.password_reset_tokens.push({ token_id: id, user_id, token_hash, expires_at, used_at: null });
        return [{ insertId: id }];
    }
    if (q.includes('FROM password_reset_tokens WHERE token_hash = ?')) {
        return [target.password_reset_tokens.filter(t => t.token_hash === params[0]).map(t => ({ ...t }))];
    }
    if (q.startsWith('UPDATE password_reset_tokens SET used_at = NOW() WHERE token_id = ?')) {
        const t = target.password_reset_tokens.find(x => x.token_id === Number(params[0]));
        if (t) t.used_at = new Date();
        return [{ affectedRows: t ? 1 : 0 }];
    }

    // Organizations
    if (q.includes('FROM organizations WHERE 1=1')) {
        let rows = target.organizations.map(o => ({ ...o }));
        if (q.includes('AND organization_type = ?')) rows = rows.filter(o => o.organization_type === params[0]);
        return [rows];
    }
    if (q.startsWith('INSERT INTO organizations')) {
        const [organization_name, organization_type, contact_person, cp_email, cp_phone, address, website] = params;
        const id = target.nextIds.org++;
        target.organizations.push({ organization_id: id, organization_name, organization_type, contact_person, cp_email, cp_phone, address, website });
        return [{ insertId: id }];
    }
    if (q.startsWith('UPDATE organizations SET')) {
        const id = Number(params[params.length - 1]);
        const o = target.organizations.find(x => x.organization_id === id);
        if (o) {
            o.organization_name = params[0];
            o.organization_type = params[1];
            o.contact_person = params[2];
        }
        return [{ affectedRows: o ? 1 : 0 }];
    }
    if (q.startsWith('DELETE FROM organizations WHERE organization_id = ?')) {
        const id = Number(params[0]);
        target.organizations = target.organizations.filter(x => x.organization_id !== id);
        return [{ affectedRows: 1 }];
    }

    // Vehicles
    if (q.includes('FROM vehicles v LEFT JOIN organizations o') && q.includes('WHERE 1=1')) {
        let rows = target.vehicles.map(v => {
            const o = target.organizations.find(x => x.organization_id === v.veh_org_id) || {};
            return { ...v, organization_name: o.organization_name || null };
        });
        if (q.includes('AND v.veh_status = ?')) rows = rows.filter(v => v.veh_status === params[0]);
        return [rows];
    }
    if (q.startsWith('INSERT INTO vehicles')) {
        const [user_id, vehicle_type, registration_number, capacity, veh_org_id, current_location, veh_status, vehicle_specifications, driver_name, driver_contact] = params;
        const id = target.nextIds.veh++;
        target.vehicles.push({ vehicle_id: id, user_id, vehicle_type, registration_number, capacity, veh_org_id, current_location, veh_status, vehicle_specifications, driver_name, driver_contact });
        return [{ insertId: id }];
    }
    if (q.includes('FROM vehicles WHERE vehicle_id = ? FOR UPDATE')) {
        const id = Number(params[0]);
        return [target.vehicles.filter(v => v.vehicle_id === id).map(v => ({ ...v }))];
    }
    if (q.startsWith('UPDATE vehicles SET veh_status = ? WHERE vehicle_id = ?')) {
        const v = target.vehicles.find(x => x.vehicle_id === Number(params[1]));
        if (v) v.veh_status = params[0];
        return [{ affectedRows: v ? 1 : 0 }];
    }

    // Hospitals & Shelters
    if (q.includes('FROM hospitals WHERE 1=1')) return [target.hospitals.map(h => ({ ...h }))];
    if (q.startsWith('INSERT INTO hospitals')) {
        const [name, capacity, current_occupancy, contact_person, phone, email, location] = params;
        const id = target.nextIds.hosp++;
        target.hospitals.push({ hospital_id: id, name, capacity, current_occupancy, contact_person, phone, email, location });
        return [{ insertId: id }];
    }
    if (q.includes('FROM shelters WHERE 1=1')) return [target.shelters.map(s => ({ ...s }))];
    if (q.startsWith('INSERT INTO shelters')) {
        const [name, capacity, current_occupancy, contact_person, phone, email, address] = params;
        const id = target.nextIds.shel++;
        target.shelters.push({ shelter_id: id, name, capacity, current_occupancy, contact_person, phone, email, address });
        return [{ insertId: id }];
    }

    // Dispatches
    if (q.includes('FROM requests WHERE request_id = ? FOR UPDATE')) {
        return [target.requests.filter(r => r.request_id === Number(params[0])).map(r => ({ ...r }))];
    }
    if (q.startsWith('INSERT INTO vehicle_dispatches')) {
        const [request_id, vehicle_id, dispatched_by, dispatch_status, notes] = params;
        const id = target.nextIds.disp++;
        target.vehicle_dispatches.push({ dispatch_id: id, request_id, vehicle_id, dispatched_by, dispatch_status, notes, dispatched_at: new Date(), completed_at: null });
        return [{ insertId: id }];
    }
    if (q.includes('FROM vehicle_dispatches WHERE dispatch_id = ? FOR UPDATE')) {
        return [target.vehicle_dispatches.filter(d => d.dispatch_id === Number(params[0])).map(d => ({ ...d }))];
    }
    if (q.startsWith('UPDATE vehicle_dispatches SET dispatch_status = ?')) {
        const [dispatch_status, notes, completed_at, dispatch_id] = params;
        const d = target.vehicle_dispatches.find(x => x.dispatch_id === Number(dispatch_id));
        if (d) {
            d.dispatch_status = dispatch_status;
            if (notes !== null) d.notes = notes;
            d.completed_at = completed_at;
        }
        return [{ affectedRows: d ? 1 : 0 }];
    }
    if (q.startsWith('SELECT COUNT(*) AS cnt FROM vehicle_dispatches WHERE vehicle_id = ?')) {
        const [vid, excludeId] = params.map(Number);
        const cnt = target.vehicle_dispatches.filter(d => d.vehicle_id === vid && d.dispatch_id !== excludeId && ['Dispatched', 'En Route'].includes(d.dispatch_status)).length;
        return [[{ cnt }]];
    }
    if (q.includes('FROM vehicle_dispatches vd JOIN vehicles v')) {
        const rows = target.vehicle_dispatches.map(d => {
            const v = target.vehicles.find(x => x.vehicle_id === d.vehicle_id) || {};
            const r = target.requests.find(x => x.request_id === d.request_id) || {};
            const rt = target.resource_types.find(x => x.resource_id === r.resource_id) || {};
            return { ...d, vehicle_type: v.vehicle_type, registration_number: v.registration_number, victim_name: r.victim_name, resource_name: rt.resource_name };
        });
        return [rows];
    }

    // Volunteer Portal
    if (q.includes('FROM volunteers v LEFT JOIN organizations o') && q.includes('WHERE v.user_id = ?')) {
        const uid = Number(params[0]);
        return [target.volunteers.filter(v => v.user_id === uid).map(v => ({ ...v, organization_name: v.vol_org, skills: 'First Aid & CPR' }))];
    }
    if (q.startsWith('SELECT volunteer_id FROM volunteers WHERE user_id = ?')) {
        return [target.volunteers.filter(v => v.user_id === Number(params[0])).map(v => ({ volunteer_id: v.volunteer_id }))];
    }
    if (q.includes('FROM volunteer_request_assignment vra JOIN requests r') && q.includes('WHERE vra.volunteer_id IN')) {
        const vids = params.map(Number);
        const rows = target.volunteer_request_assignment.filter(a => vids.includes(a.volunteer_id)).map(a => {
            const r = target.requests.find(x => x.request_id === a.request_id) || {};
            const rt = target.resource_types.find(x => x.resource_id === r.resource_id) || {};
            return { ...a, ...r, resource_name: rt.resource_name };
        });
        return [rows];
    }
    if (q.startsWith('SELECT volunteer_id FROM volunteer_request_assignment WHERE request_id = ? AND volunteer_id IN')) {
        const rid = Number(params[0]);
        const vids = params.slice(1).map(Number);
        return [target.volunteer_request_assignment.filter(a => a.request_id === rid && vids.includes(a.volunteer_id))];
    }
    if (q.startsWith('UPDATE volunteers SET availability = ?, status = ? WHERE volunteer_id = ?')) {
        const v = target.volunteers.find(x => x.volunteer_id === Number(params[2]));
        if (v) { v.availability = params[0]; v.status = params[1]; }
        return [{ affectedRows: v ? 1 : 0 }];
    }
    if (q.startsWith('SELECT request_id, status FROM requests WHERE request_id = ?') || q.startsWith('SELECT status FROM requests WHERE request_id = ?')) {
        const r = target.requests.find(x => x.request_id === Number(params[0]));
        return [r ? [{ request_id: r.request_id, status: r.status }] : []];
    }
    if (q.startsWith('UPDATE requests SET status = ? WHERE request_id = ?')) {
        const r = target.requests.find(x => x.request_id === Number(params[1]));
        if (r) r.status = params[0];
        return [{ affectedRows: r ? 1 : 0 }];
    }
    if (q.startsWith('INSERT INTO request_status_history')) {
        const [request_id, old_status, new_status, changed_by, notes] = params;
        const id = target.nextIds.hist++;
        target.request_status_history.push({ history_id: id, request_id, old_status, new_status, changed_by, notes, changed_at: new Date() });
        return [{ insertId: id }];
    }
    return [[]];
}

const mockDb = {
    query: async (sql, params = []) => runQuery(state, sql, params),
    getConnection: async () => {
        let txState = null;
        return {
            beginTransaction: async () => { txState = JSON.parse(JSON.stringify(state)); },
            query: async (sql, params = []) => runQuery(txState || state, sql, params),
            commit: async () => { if (txState) state = txState; txState = null; },
            rollback: async () => { txState = null; },
            release: () => {}
        };
    }
};

function makeRequest(server, options, body = null, cookie = null) {
    return new Promise((resolve, reject) => {
        const addr = server.address();
        const headers = { ...(options.headers || {}) };
        if (cookie) headers['Cookie'] = cookie;
        let payload = null;
        if (body) {
            payload = JSON.stringify(body);
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request({
            hostname: '127.0.0.1',
            port: addr.port,
            path: options.path,
            method: options.method || 'GET',
            headers
        }, (res) => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                let parsed = data;
                try { parsed = JSON.parse(data); } catch {}
                resolve({ status: res.statusCode, headers: res.headers, body: parsed });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

describe('RELIEFX — Phase 2 Operational Modules (Orgs, Vehicles, Dispatch, Hospitals/Shelters, Volunteer Portal, Password Reset, Nav)', () => {
    let server;
    let adminCookie;
    let victimCookie;
    let johnVolCookie;
    let saraVolCookie;

    before(async () => {
        const hash = await bcrypt.hash('TestPass123!', 10);
        state.users.forEach(u => { u.password = hash; });

        const dbPath = require.resolve('../db.js');
        require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
        delete require.cache[require.resolve('../index.js')];
        const app = require('../index.js');

        await new Promise(resolve => { server = app.listen(0, resolve); });

        const loginAs = async (email) => {
            const r = await makeRequest(server, { path: '/login', method: 'POST' }, { usernameOrEmail: email, password: 'TestPass123!' });
            return r.headers['set-cookie'][0].split(';')[0];
        };
        adminCookie = await loginAs('admin@reliefx.org');
        victimCookie = await loginAs('alice@reliefx.org');
        johnVolCookie = await loginAs('john@reliefx.org');
        saraVolCookie = await loginAs('sara@reliefx.org');
    });

    after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
    });

    test('1. Organization Management Admin CRUD works and blocks non-admin', async () => {
        const createRes = await makeRequest(server, { path: '/dashboard/organizations', method: 'POST' }, {
            organization_name: 'Civic Relief Corps',
            organization_type: 'Government',
            contact_person: 'Ravi Kumar',
            cp_email: 'ravi@civic.gov',
            cp_phone: '555-7777',
            address: '10 Civic Plaza'
        }, adminCookie);
        assert.strictEqual(createRes.status, 201);

        const listRes = await makeRequest(server, { path: '/dashboard/organizations?organization_type=Government' }, null, adminCookie);
        assert.strictEqual(listRes.status, 200);
        assert.strictEqual(listRes.body.length, 1);

        const forbidden = await makeRequest(server, { path: '/dashboard/organizations' }, null, victimCookie);
        assert.strictEqual(forbidden.status, 403);
    });

    test('2. Vehicle Management CRUD + ACID Dispatch marks in-use, blocks double-dispatch, and frees on Delivered', async () => {
        const addVeh = await makeRequest(server, { path: '/dashboard/vehicles', method: 'POST' }, {
            vehicle_type: 'ambulance',
            registration_number: 'KA-01-EM-9001',
            capacity: 4,
            veh_org_id: 1,
            current_location: 'Central Depot',
            veh_status: 'available',
            driver_name: 'Kiran',
            driver_contact: '555-8888'
        }, adminCookie);
        assert.strictEqual(addVeh.status, 201);
        const vehId = addVeh.body.id;

        const dispRes = await makeRequest(server, { path: '/dashboard/requests/1/dispatch', method: 'POST' }, {
            vehicle_id: vehId,
            notes: 'Urgent delivery to Hall B'
        }, adminCookie);
        assert.strictEqual(dispRes.status, 201);
        assert.strictEqual(state.vehicles[0].veh_status, 'in-use');
        assert.strictEqual(state.requests[0].status, 'Processing');

        // Second dispatch of same in-use vehicle must rollback with 409
        const doubleDisp = await makeRequest(server, { path: '/dashboard/requests/2/dispatch', method: 'POST' }, {
            vehicle_id: vehId
        }, adminCookie);
        assert.strictEqual(doubleDisp.status, 409);

        // Marking dispatch Delivered frees vehicle back to available
        const deliverRes = await makeRequest(server, { path: `/dashboard/dispatches/${dispRes.body.dispatch_id}`, method: 'PUT' }, {
            dispatch_status: 'Delivered',
            notes: 'Delivered to site'
        }, adminCookie);
        assert.strictEqual(deliverRes.status, 200);
        assert.strictEqual(state.vehicles[0].veh_status, 'available');
    });

    test('3. Hospital & Shelter Management enforces occupancy <= capacity validation', async () => {
        const badHosp = await makeRequest(server, { path: '/dashboard/hospitals', method: 'POST' }, {
            name: 'Overflow Clinic',
            capacity: 50,
            current_occupancy: 60,
            phone: '555-1212',
            location: 'West Zone'
        }, adminCookie);
        assert.strictEqual(badHosp.status, 400);
        assert.ok(badHosp.body.error.includes('cannot exceed'));

        const goodShel = await makeRequest(server, { path: '/dashboard/shelters', method: 'POST' }, {
            name: 'South High School Shelter',
            capacity: 300,
            current_occupancy: 100,
            phone: '555-3434',
            address: '45 South St'
        }, adminCookie);
        assert.strictEqual(goodShel.status, 201);
    });

    test('4. Volunteer Portal shows assigned requests and enforces BOLA on task-status updates', async () => {
        // Victim without volunteer profile gets 403
        const victimAttempt = await makeRequest(server, { path: '/api/volunteer/me' }, null, victimCookie);
        assert.strictEqual(victimAttempt.status, 403);

        // John (assigned to Request #1) sees his assignment
        const johnPortal = await makeRequest(server, { path: '/api/volunteer/me' }, null, johnVolCookie);
        assert.strictEqual(johnPortal.status, 200);
        assert.strictEqual(johnPortal.body.assignments.length, 1);
        assert.strictEqual(johnPortal.body.assignments[0].request_id, 1);

        // Sara (NOT assigned to Request #1) is blocked by BOLA with 403
        const saraBola = await makeRequest(server, { path: '/api/volunteer/assignments/1/status', method: 'PUT' }, {
            status: 'Completed'
        }, saraVolCookie);
        assert.strictEqual(saraBola.status, 403);

        // John updates his assigned Request #1 to Completed
        const johnUpdate = await makeRequest(server, { path: '/api/volunteer/assignments/1/status', method: 'PUT' }, {
            status: 'Completed',
            notes: 'Water delivered by responder team'
        }, johnVolCookie);
        assert.strictEqual(johnUpdate.status, 200);
        assert.strictEqual(state.requests[0].status, 'Completed');
    });

    test('5. Password Reset enforces token validation, bcrypt update, and single-use rejection', async () => {
        const reqReset = await makeRequest(server, { path: '/reset-password', method: 'POST' }, {
            email: 'alice@reliefx.org'
        });
        assert.strictEqual(reqReset.status, 200);
        assert.ok(reqReset.body.resetToken, 'Dev mode returns raw token for verification');

        // Short password rejected
        const shortPwd = await makeRequest(server, { path: '/reset-password/confirm', method: 'POST' }, {
            token: reqReset.body.resetToken,
            newPassword: '123'
        });
        assert.strictEqual(shortPwd.status, 400);

        // Valid reset updates bcrypt password
        const confirm = await makeRequest(server, { path: '/reset-password/confirm', method: 'POST' }, {
            token: reqReset.body.resetToken,
            newPassword: 'NewStrongPassword2026!'
        });
        assert.strictEqual(confirm.status, 200);

        // Login with new password succeeds
        const newLogin = await makeRequest(server, { path: '/login', method: 'POST' }, {
            usernameOrEmail: 'alice@reliefx.org',
            password: 'NewStrongPassword2026!'
        });
        assert.strictEqual(newLogin.status, 200);

        // Reusing same token fails with 400
        const reuse = await makeRequest(server, { path: '/reset-password/confirm', method: 'POST' }, {
            token: reqReset.body.resetToken,
            newPassword: 'AnotherPassword2026!'
        });
        assert.strictEqual(reuse.status, 400);
        assert.ok(reuse.body.error.includes('already been used'));
    });

    test('6. Public Navigation connects volunteer & donation links and /volunteer-portal requires auth', async () => {
        const home = await makeRequest(server, { path: '/' });
        assert.strictEqual(home.status, 200);
        assert.ok(home.body.includes('href="/volunteer"'));
        assert.ok(home.body.includes('/volunteer?section=donationForm'));
        assert.ok(home.body.includes('href="/volunteer-portal"'));

        const anonPortal = await makeRequest(server, { path: '/volunteer-portal' });
        assert.strictEqual(anonPortal.status, 302);
    });
});
