/**
 * =============================================================================
 * RELIEFX — PHASE 2 ENHANCEMENT WORKFLOW TESTS
 * Tests:
 *   1. Volunteer-Request Assignment (M:N bridge table) + duplicate/RBAC checks
 *   2. ACID Transactional Resource Allocation (COMMIT on valid, ROLLBACK on insufficient/mismatch/expired/completed)
 *   3. Request Status History (Admin + Owner BOLA check)
 *   4. Single Relief Centre Lookup + DB-Driven Search & Filtering
 * =============================================================================
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const bcrypt = require('bcrypt');

function createState() {
    return {
        users: [
            { user_id: 1, fname: 'System Admin', email: 'admin@reliefx.org', username: 'admin', password: '', role: 'Admin' },
            { user_id: 2, fname: 'Alice Victim', email: 'alice@reliefx.org', username: 'alice', password: '', role: 'Victim' },
            { user_id: 3, fname: 'John Responder', email: 'john@reliefx.org', username: 'john', password: '', role: 'Volunteer' }
        ],
        resource_types: [
            { resource_id: 1, resource_name: 'WATER' },
            { resource_id: 2, resource_name: 'FOOD' },
            { resource_id: 3, resource_name: 'MEDICINE' }
        ],
        resources: [
            { id: 1, resource_id: 1, quantity: 100, unit: 'Bottles', location: 'Warehouse Alpha', expiry_date: '2028-12-31' },
            { id: 2, resource_id: 2, quantity: 5, unit: 'Boxes', location: 'Depot B', expiry_date: '2028-06-30' },
            { id: 3, resource_id: 3, quantity: 40, unit: 'Kits', location: 'Clinic Old', expiry_date: '2020-01-01' }
        ],
        requests: [
            { request_id: 1, user_id: 2, victim_name: 'Alice Victim', resource_id: 1, quantity: 30, priority: 'HIGH', status: 'Pending', location: 'Hall B', additional_notes: 'Clean water', requested_date: new Date() },
            { request_id: 2, user_id: 2, victim_name: 'Bob Case', resource_id: 2, quantity: 20, priority: 'CRITICAL', status: 'Pending', location: 'North Zone', additional_notes: 'Meal kits', requested_date: new Date() },
            { request_id: 3, user_id: 2, victim_name: 'Carol Case', resource_id: 3, quantity: 10, priority: 'HIGH', status: 'Pending', location: 'East Clinic', additional_notes: 'Medicine', requested_date: new Date() }
        ],
        volunteers: [
            { volunteer_id: 1, user_id: 3, vol_org: 'Red Cross', organization_id: 1, availability: 'Full-time', vol_area: 'Downtown', status: 'Active', emg_name: 'Mary', emg_number: '555-0101' }
        ],
        volunteer_request_assignment: [],
        request_status_history: [],
        relief_centers: [
            { id: 1, center_name: 'Central Relief Hub', location: 'Downtown', shel_id: 1, hos_id: 1, res_id: 1 }
        ],
        shelters: [{ shelter_id: 1, name: 'North Hall', capacity: 200, current_occupancy: 80 }],
        hospitals: [{ hospital_id: 1, name: 'City Hospital', capacity: 300, current_occupancy: 140 }],
        nextHistoryId: 1
    };
}

let state = createState();
let txLog = { begins: 0, commits: 0, rollbacks: 0, releases: 0 };

function executeQueryOnState(targetState, sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (q.includes('FROM users WHERE email = ? OR username = ?')) {
        const [ident] = params;
        return [targetState.users.filter(u => u.email === ident || u.username === ident).map(u => ({ ...u }))];
    }
    if (q.includes('FROM requests WHERE request_id = ? FOR UPDATE') || q.startsWith('SELECT request_id, status FROM requests WHERE request_id = ?')) {
        const id = parseInt(params[0], 10);
        return [targetState.requests.filter(r => r.request_id === id).map(r => ({ ...r }))];
    }
    if (q.includes('FROM requests r JOIN users u ON r.user_id = u.user_id WHERE r.request_id = ?')) {
        const id = parseInt(params[0], 10);
        const rows = targetState.requests.filter(r => r.request_id === id).map(r => {
            const u = targetState.users.find(x => x.user_id === r.user_id) || {};
            return { request_id: r.request_id, user_id: r.user_id, email: u.email };
        });
        return [rows];
    }
    if (q.includes('FROM volunteers WHERE volunteer_id = ?')) {
        const id = parseInt(params[0], 10);
        return [targetState.volunteers.filter(v => v.volunteer_id === id).map(v => ({ ...v }))];
    }
    if (q.startsWith('SELECT volunteer_id FROM volunteer_request_assignment WHERE volunteer_id = ? AND request_id = ?')) {
        const [vid, rid] = params.map(Number);
        return [targetState.volunteer_request_assignment.filter(a => a.volunteer_id === vid && a.request_id === rid)];
    }
    if (q.startsWith('INSERT INTO volunteer_request_assignment')) {
        const [volunteer_id, request_id, assigned_by, notes] = params;
        targetState.volunteer_request_assignment.push({
            volunteer_id: Number(volunteer_id),
            request_id: Number(request_id),
            assigned_by,
            notes,
            assigned_at: new Date()
        });
        return [{ affectedRows: 1 }];
    }
    if (q.includes('FROM volunteer_request_assignment vra') && q.includes('WHERE vra.request_id = ?')) {
        const rid = Number(params[0]);
        const rows = targetState.volunteer_request_assignment
            .filter(a => a.request_id === rid)
            .map(a => {
                const v = targetState.volunteers.find(x => x.volunteer_id === a.volunteer_id) || {};
                const u = targetState.users.find(x => x.user_id === v.user_id) || {};
                return {
                    volunteer_id: a.volunteer_id,
                    request_id: a.request_id,
                    assigned_at: a.assigned_at,
                    notes: a.notes,
                    volunteer_name: u.fname || 'Unknown',
                    volunteer_email: u.email || '',
                    availability: v.availability,
                    vol_area: v.vol_area,
                    volunteer_status: v.status,
                    skills: 'First Aid & CPR'
                };
            });
        return [rows];
    }
    if (q.startsWith('DELETE FROM volunteer_request_assignment WHERE volunteer_id = ? AND request_id = ?')) {
        const [vid, rid] = params.map(Number);
        const beforeLen = targetState.volunteer_request_assignment.length;
        targetState.volunteer_request_assignment = targetState.volunteer_request_assignment.filter(
            a => !(a.volunteer_id === vid && a.request_id === rid)
        );
        return [{ affectedRows: beforeLen - targetState.volunteer_request_assignment.length }];
    }
    if (q.startsWith('SELECT COUNT(*) AS cnt FROM volunteer_request_assignment WHERE volunteer_id = ?')) {
        const vid = Number(params[0]);
        const cnt = targetState.volunteer_request_assignment.filter(a => a.volunteer_id === vid).length;
        return [[{ cnt }]];
    }
    if (q.startsWith('UPDATE volunteers SET status = ? WHERE volunteer_id = ?')) {
        const [status, vid] = params;
        const v = targetState.volunteers.find(x => x.volunteer_id === Number(vid));
        if (v) v.status = status;
        return [{ affectedRows: v ? 1 : 0 }];
    }
    if (q.includes('FROM resources r JOIN resource_types rt ON r.resource_id = rt.resource_id WHERE r.id = ? FOR UPDATE')) {
        const id = Number(params[0]);
        const r = targetState.resources.find(x => x.id === id);
        if (!r) return [[]];
        const rt = targetState.resource_types.find(x => x.resource_id === r.resource_id) || {};
        return [[{ ...r, resource_name: rt.resource_name }]];
    }
    if (q.startsWith('UPDATE resources SET quantity = quantity - ? WHERE id = ? AND quantity >= ?')) {
        const [qty, id, minQty] = params.map(Number);
        const r = targetState.resources.find(x => x.id === id);
        if (!r || r.quantity < minQty) return [{ affectedRows: 0 }];
        r.quantity -= qty;
        return [{ affectedRows: 1 }];
    }
    if (q.startsWith('UPDATE requests SET status = ? WHERE request_id = ?')) {
        const [status, rid] = params;
        const r = targetState.requests.find(x => x.request_id === Number(rid));
        if (r) r.status = status;
        return [{ affectedRows: r ? 1 : 0 }];
    }
    if (q.startsWith('SELECT status FROM requests WHERE request_id = ?')) {
        const rid = Number(params[0]);
        const r = targetState.requests.find(x => x.request_id === rid);
        return [r ? [{ status: r.status }] : []];
    }
    if (q.startsWith('INSERT INTO request_status_history')) {
        const [request_id, old_status, new_status, changed_by, notes] = params;
        targetState.request_status_history.push({
            history_id: targetState.nextHistoryId++,
            request_id: Number(request_id),
            old_status,
            new_status,
            changed_by,
            notes,
            changed_at: new Date()
        });
        return [{ insertId: targetState.nextHistoryId - 1 }];
    }
    if (q.includes('FROM request_status_history h') && q.includes('WHERE h.request_id = ?')) {
        const rid = Number(params[0]);
        const rows = targetState.request_status_history
            .filter(h => h.request_id === rid)
            .slice()
            .reverse()
            .map(h => {
                const u = targetState.users.find(x => x.user_id === h.changed_by);
                return { ...h, changed_by_name: u ? u.fname : 'System' };
            });
        return [rows];
    }
    if (q.includes('FROM relief_centers rc') && q.includes('WHERE rc.id = ?')) {
        const id = Number(params[0]);
        const rc = targetState.relief_centers.find(x => x.id === id);
        if (!rc) return [[]];
        const s = targetState.shelters.find(x => x.shelter_id === rc.shel_id) || {};
        const h = targetState.hospitals.find(x => x.hospital_id === rc.hos_id) || {};
        return [[{
            center_id: rc.id,
            center_name: rc.center_name,
            location: rc.location,
            center_location: rc.location,
            shelter_id: rc.shel_id,
            hospital_id: rc.hos_id,
            resource_id: rc.res_id,
            shelter_name: s.name || null,
            hospital_name: h.name || null
        }]];
    }
    if (q.includes('FROM requests r JOIN users u ON r.user_id = u.user_id JOIN resource_types rt')) {
        let rows = targetState.requests.map(r => {
            const u = targetState.users.find(x => x.user_id === r.user_id) || {};
            const rt = targetState.resource_types.find(x => x.resource_id === r.resource_id) || {};
            return {
                ...r,
                user_name: u.fname,
                user_email: u.email,
                resource_name: rt.resource_name
            };
        });
        if (q.includes('AND r.status = ?')) {
            rows = rows.filter(r => r.status === params[0]);
        }
        if (q.includes('AND r.priority = ?')) {
            const pIdx = q.includes('AND r.status = ?') ? 1 : 0;
            rows = rows.filter(r => r.priority === params[pIdx]);
        }
        return [rows];
    }
    return [[]];
}

const mockDb = {
    query: async (sql, params = []) => executeQueryOnState(state, sql, params),
    getConnection: async () => {
        let workingState = null;
        return {
            beginTransaction: async () => {
                txLog.begins++;
                workingState = JSON.parse(JSON.stringify(state));
            },
            query: async (sql, params = []) => executeQueryOnState(workingState || state, sql, params),
            commit: async () => {
                txLog.commits++;
                if (workingState) state = workingState;
                workingState = null;
            },
            rollback: async () => {
                txLog.rollbacks++;
                workingState = null;
            },
            release: () => {
                txLog.releases++;
            }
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

describe('RELIEFX — Phase 2 Workflows (Volunteer Assignment, ACID Allocation, History, Filtering)', () => {
    let server;
    let adminCookie;
    let victimCookie;

    before(async () => {
        const hash = await bcrypt.hash('TestPass123!', 10);
        state.users.forEach(u => { u.password = hash; });

        const dbPath = require.resolve('../db.js');
        require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
        delete require.cache[require.resolve('../index.js')];
        const app = require('../index.js');

        await new Promise(resolve => { server = app.listen(0, resolve); });

        const adminLogin = await makeRequest(server, { path: '/login', method: 'POST' }, {
            usernameOrEmail: 'admin@reliefx.org',
            password: 'TestPass123!'
        });
        adminCookie = adminLogin.headers['set-cookie'][0].split(';')[0];

        const victimLogin = await makeRequest(server, { path: '/login', method: 'POST' }, {
            usernameOrEmail: 'alice@reliefx.org',
            password: 'TestPass123!'
        });
        victimCookie = victimLogin.headers['set-cookie'][0].split(';')[0];
    });

    after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
    });

    test('1. Assign volunteer to emergency request (M:N bridge) updates status and logs history', async () => {
        const res = await makeRequest(server, { path: '/dashboard/requests/1/volunteers', method: 'POST' }, {
            volunteer_id: 1,
            notes: 'First responder dispatched'
        }, adminCookie);

        assert.strictEqual(res.status, 201);
        assert.strictEqual(state.volunteer_request_assignment.length, 1);
        assert.strictEqual(state.volunteers[0].status, 'Currently on mission');
        assert.strictEqual(state.requests[0].status, 'Processing');

        const list = await makeRequest(server, { path: '/dashboard/requests/1/volunteers' }, null, adminCookie);
        assert.strictEqual(list.status, 200);
        assert.strictEqual(list.body.length, 1);
        assert.strictEqual(list.body[0].volunteer_name, 'John Responder');
    });

    test('2. Duplicate volunteer assignment is rejected with HTTP 409', async () => {
        const res = await makeRequest(server, { path: '/dashboard/requests/1/volunteers', method: 'POST' }, {
            volunteer_id: 1
        }, adminCookie);
        assert.strictEqual(res.status, 409);
    });

    test('3. Unassigning volunteer resets volunteer status to Active when no missions remain', async () => {
        const res = await makeRequest(server, { path: '/dashboard/requests/1/volunteers/1', method: 'DELETE' }, null, adminCookie);
        assert.strictEqual(res.status, 200);
        assert.strictEqual(state.volunteer_request_assignment.length, 0);
        assert.strictEqual(state.volunteers[0].status, 'Active');
    });

    test('4. ACID Allocation COMMIT: deducts stock, completes request, and logs status history', async () => {
        const commitsBefore = txLog.commits;
        const res = await makeRequest(server, { path: '/dashboard/requests/1/allocate', method: 'POST' }, {
            resource_item_id: 1,
            quantity: 30,
            mark_completed: true
        }, adminCookie);

        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.remaining_stock, 70);
        assert.strictEqual(res.body.new_status, 'Completed');
        assert.strictEqual(state.resources[0].quantity, 70);
        assert.strictEqual(state.requests[0].status, 'Completed');
        assert.strictEqual(txLog.commits, commitsBefore + 1);
    });

    test('5. ACID Allocation ROLLBACK: insufficient stock leaves inventory and request untouched', async () => {
        const rollbacksBefore = txLog.rollbacks;
        const res = await makeRequest(server, { path: '/dashboard/requests/2/allocate', method: 'POST' }, {
            resource_item_id: 2,
            quantity: 20
        }, adminCookie);

        assert.strictEqual(res.status, 409);
        assert.ok(res.body.error.includes('Insufficient stock'));
        assert.strictEqual(state.resources[1].quantity, 5);
        assert.strictEqual(state.requests[1].status, 'Pending');
        assert.strictEqual(txLog.rollbacks, rollbacksBefore + 1);
    });

    test('6. ACID Allocation ROLLBACK: mismatched resource type rejected with HTTP 400', async () => {
        const rollbacksBefore = txLog.rollbacks;
        const res = await makeRequest(server, { path: '/dashboard/requests/2/allocate', method: 'POST' }, {
            resource_item_id: 1,
            quantity: 10
        }, adminCookie);

        assert.strictEqual(res.status, 400);
        assert.ok(res.body.error.includes('does not match'));
        assert.strictEqual(state.resources[0].quantity, 70);
        assert.strictEqual(txLog.rollbacks, rollbacksBefore + 1);
    });

    test('7. ACID Allocation ROLLBACK: expired resource batch rejected with HTTP 400', async () => {
        const rollbacksBefore = txLog.rollbacks;
        const res = await makeRequest(server, { path: '/dashboard/requests/3/allocate', method: 'POST' }, {
            resource_item_id: 3,
            quantity: 10
        }, adminCookie);

        assert.strictEqual(res.status, 400);
        assert.ok(res.body.error.includes('expired'));
        assert.strictEqual(state.resources[2].quantity, 40);
        assert.strictEqual(txLog.rollbacks, rollbacksBefore + 1);
    });

    test('8. ACID Allocation ROLLBACK: already completed request rejected with HTTP 409', async () => {
        const res = await makeRequest(server, { path: '/dashboard/requests/1/allocate', method: 'POST' }, {
            resource_item_id: 1,
            quantity: 10
        }, adminCookie);
        assert.strictEqual(res.status, 409);
        assert.ok(res.body.error.includes('already completed'));
    });

    test('9. Request Status History returned to Admin and authorized Victim (BOLA protected)', async () => {
        const adminHist = await makeRequest(server, { path: '/dashboard/requests/1/history' }, null, adminCookie);
        assert.strictEqual(adminHist.status, 200);
        assert.ok(adminHist.body.length >= 2);
        assert.strictEqual(adminHist.body[0].new_status, 'Completed');

        const ownerHist = await makeRequest(server, { path: '/request-history/1' }, null, victimCookie);
        assert.strictEqual(ownerHist.status, 200);
        assert.strictEqual(ownerHist.body.length, adminHist.body.length);

        const anonHist = await makeRequest(server, { path: '/request-history/1' });
        assert.strictEqual(anonHist.status, 403);
    });

    test('10. Single Relief Centre GET and filtered requests query succeed; non-admin blocked', async () => {
        const centerRes = await makeRequest(server, { path: '/dashboard/reliefcenters/1' }, null, adminCookie);
        assert.strictEqual(centerRes.status, 200);
        assert.strictEqual(centerRes.body.center_name, 'Central Relief Hub');

        const filteredReqs = await makeRequest(server, { path: '/dashboard/requests?status=Completed' }, null, adminCookie);
        assert.strictEqual(filteredReqs.status, 200);
        assert.strictEqual(filteredReqs.body.length, 1);

        const forbidden = await makeRequest(server, { path: '/dashboard/requests/1/allocate', method: 'POST' }, {
            resource_item_id: 1,
            quantity: 5
        }, victimCookie);
        assert.strictEqual(forbidden.status, 403);
    });
});
