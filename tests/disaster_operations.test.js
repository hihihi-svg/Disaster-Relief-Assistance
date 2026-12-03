/**
 * =============================================================================
 * RELIEFX — REAL-WORLD DATA INTEGRATION & DISASTER OPERATIONS TEST SUITE
 * Covers all 14 required verification areas:
 *   1. External dataset import (HDX CKAN & Manual CSV/JSON)
 *   2. Duplicate event handling & non-overwriting sync
 *   3. Historical vs. active event classification
 *   4. Admin verification & audit logging
 *   5. Creating a relief operation (verified-only guard)
 *   6. Linking emergency requests to an operation
 *   7. Facility import, deduplication & admin verification/promotion
 *   8. Nearby facility discovery (Haversine straight-line distance)
 *   9. ACID inventory allocation (COMMIT, ROLLBACK, cancel restore)
 *  10. Volunteer assignment authorization
 *  11. Vehicle dispatch linked to operation & release
 *  12. Delivery confirmation & operation closure
 *  13. Failed external API handling & NDEM/ReliefWeb compliance
 *  14. Unauthorized access & RBAC/BOLA protection
 * =============================================================================
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const bcrypt = require('bcrypt');

const disasterService = require('../services/disasterIngestionService');
const facilityService = require('../services/facilityDiscoveryService');

function makeInitialState() {
    return {
        users: [
            { user_id: 1, fname: 'System Admin', email: 'admin@reliefx.org', username: 'admin', password: '', role: 'Admin' },
            { user_id: 2, fname: 'Alice Victim', email: 'alice@reliefx.org', username: 'alice', password: '', role: 'Victim' },
            { user_id: 3, fname: 'John Responder', email: 'john@reliefx.org', username: 'john', password: '', role: 'Volunteer' }
        ],
        resource_types: [{ resource_id: 1, resource_name: 'WATER' }],
        resources: [
            { id: 1, resource_id: 1, quantity: 100, unit: 'Bottles', location: 'Warehouse Alpha', expiry_date: '2029-12-31' }
        ],
        requests: [
            { request_id: 1, user_id: 2, operation_id: null, victim_name: 'Alice Victim', resource_id: 1, quantity: 20, priority: 'HIGH', status: 'Pending', location: 'Bengaluru East', requested_date: new Date() }
        ],
        volunteers: [
            { volunteer_id: 1, user_id: 3, vol_org: 'Red Cross', availability: 'Full-time', vol_area: 'Bengaluru', status: 'Active', emg_name: 'Mary', emg_number: '555-0101' }
        ],
        vehicles: [
            { vehicle_id: 1, user_id: 1, vehicle_type: 'truck', registration_number: 'KA-01-RL-100', capacity: 500, current_location: 'Depot', veh_status: 'available', driver_name: 'Raju', driver_contact: '555-0909' }
        ],
        hospitals: [],
        shelters: [],
        relief_centers: [],
        data_import_runs: [],
        disaster_events: [],
        relief_operations: [],
        operation_volunteers: [],
        operation_resource_allocations: [],
        operation_audit_logs: [],
        external_facilities: [],
        vehicle_dispatches: [],
        request_status_history: [],
        nextIds: { run: 1, ev: 1, op: 1, alloc: 1, audit: 1, extf: 1, hosp: 1, shel: 1, disp: 1, hist: 1 }
    };
}

let state = makeInitialState();

function execSql(target, sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (q.includes('FROM users WHERE email = ? OR username = ?')) {
        return [target.users.filter(u => u.email === params[0] || u.username === params[1]).map(u => ({ ...u }))];
    }
    if (q.startsWith('INSERT INTO data_import_runs')) {
        const id = target.nextIds.run++;
        target.data_import_runs.push({
            run_id: id, source_name: params[0], import_mode: params[1], status: params[2],
            records_fetched: params[3], records_inserted: 0, records_duplicate: 0, records_failed: 0,
            error_message: null, triggered_by: params[4], started_at: new Date(), completed_at: null
        });
        return [{ insertId: id }];
    }
    if (q.startsWith('UPDATE data_import_runs SET status = ?, error_message = ?')) {
        const r = target.data_import_runs.find(x => x.run_id === Number(params[2]));
        if (r) { r.status = params[0]; r.error_message = params[1]; r.completed_at = new Date(); }
        return [{ affectedRows: r ? 1 : 0 }];
    }
    if (q.startsWith('UPDATE data_import_runs SET status = ?, records_fetched = ?')) {
        const r = target.data_import_runs.find(x => x.run_id === Number(params[6]));
        if (r) {
            r.status = params[0]; r.records_fetched = params[1]; r.records_inserted = params[2];
            r.records_duplicate = params[3]; r.records_failed = params[4]; r.error_message = params[5];
            r.completed_at = new Date();
        }
        return [{ affectedRows: r ? 1 : 0 }];
    }
    if (q.startsWith('SELECT event_id FROM disaster_events WHERE dedup_key = ?')) {
        return [target.disaster_events.filter(e => e.dedup_key === params[0]).map(e => ({ event_id: e.event_id }))];
    }
    if (q.startsWith('INSERT INTO disaster_events')) {
        const id = target.nextIds.ev++;
        target.disaster_events.push({
            event_id: id, import_run_id: params[0], source_name: params[1], source_url: params[2],
            source_license: params[3], external_id: params[4], dedup_key: params[5], title: params[6],
            disaster_type: params[7], country: params[8], state_region: params[9], district: params[10],
            location_text: params[11], latitude: params[12], longitude: params[13], event_date: params[14],
            event_classification: params[15], verification_status: params[16], summary: params[17],
            retrieved_at: new Date(), verified_by: null, verified_at: null, verification_notes: null
        });
        return [{ insertId: id }];
    }
    if (q.startsWith('SELECT * FROM disaster_events WHERE event_id = ?')) {
        return [target.disaster_events.filter(e => e.event_id === Number(params[0])).map(e => ({ ...e }))];
    }
    if (q.startsWith('UPDATE disaster_events SET verification_status = ?')) {
        const e = target.disaster_events.find(x => x.event_id === Number(params[8]));
        if (e) {
            e.verification_status = params[0]; e.event_classification = params[1];
            e.latitude = params[2]; e.longitude = params[3];
            e.state_region = params[4]; e.district = params[5];
            e.verified_by = params[6]; e.verification_notes = params[7]; e.verified_at = new Date();
        }
        return [{ affectedRows: e ? 1 : 0 }];
    }
    if (q.includes('FROM disaster_events de')) {
        return [target.disaster_events.map(e => ({ ...e, verified_by_name: '', operation_count: 0 }))];
    }
    if (q.startsWith('INSERT INTO relief_operations')) {
        const id = target.nextIds.op++;
        target.relief_operations.push({
            operation_id: id, event_id: params[0], operation_name: params[1], affected_districts: params[2],
            affected_locations: params[3], severity: params[4], estimated_affected_population: params[5],
            population_source_note: params[6], latitude: params[7], longitude: params[8],
            status: 'Active', created_by: params[9], created_at: new Date(), closed_by: null, closed_at: null, closure_notes: null
        });
        return [{ insertId: id }];
    }
    if (q.includes('FROM relief_operations WHERE operation_id = ?')) {
        return [target.relief_operations.filter(o => o.operation_id === Number(params[0])).map(o => ({ ...o }))];
    }
    if (q.startsWith('UPDATE relief_operations SET status = ?, closed_by = ?')) {
        const o = target.relief_operations.find(x => x.operation_id === Number(params[3]));
        if (o) { o.status = params[0]; o.closed_by = params[1]; o.closure_notes = params[2]; o.closed_at = new Date(); }
        return [{ affectedRows: o ? 1 : 0 }];
    }
    if (q.startsWith('SELECT request_id, status FROM requests WHERE request_id = ?') || q.includes('FROM requests WHERE request_id = ? FOR UPDATE')) {
        return [target.requests.filter(r => r.request_id === Number(params[0])).map(r => ({ ...r }))];
    }
    if (q.startsWith('SELECT status FROM requests WHERE request_id = ?')) {
        const r = target.requests.find(x => x.request_id === Number(params[0]));
        return [r ? [{ status: r.status }] : []];
    }
    if (q.startsWith('UPDATE requests SET operation_id = ? WHERE request_id = ?')) {
        const r = target.requests.find(x => x.request_id === Number(params[1]));
        if (r) r.operation_id = Number(params[0]);
        return [{ affectedRows: r ? 1 : 0 }];
    }
    if (q.startsWith('UPDATE requests SET status = ? WHERE request_id = ?')) {
        const r = target.requests.find(x => x.request_id === Number(params[1]));
        if (r) r.status = params[0];
        return [{ affectedRows: r ? 1 : 0 }];
    }
    if (q.includes('FROM resources r JOIN resource_types rt ON r.resource_id = rt.resource_id WHERE r.id = ? FOR UPDATE')) {
        const r = target.resources.find(x => x.id === Number(params[0]));
        if (!r) return [[]];
        const rt = target.resource_types.find(x => x.resource_id === r.resource_id) || {};
        return [[{ ...r, resource_name: rt.resource_name }]];
    }
    if (q.startsWith('UPDATE resources SET quantity = quantity - ? WHERE id = ? AND quantity >= ?')) {
        const [qty, id, minQ] = params.map(Number);
        const r = target.resources.find(x => x.id === id);
        if (!r || r.quantity < minQ) return [{ affectedRows: 0 }];
        r.quantity -= qty;
        return [{ affectedRows: 1 }];
    }
    if (q.startsWith('UPDATE resources SET quantity = quantity + ? WHERE id = ?')) {
        const r = target.resources.find(x => x.id === Number(params[1]));
        if (r) r.quantity += Number(params[0]);
        return [{ affectedRows: r ? 1 : 0 }];
    }
    if (q.startsWith('INSERT INTO operation_resource_allocations')) {
        const id = target.nextIds.alloc++;
        target.operation_resource_allocations.push({
            allocation_id: id, operation_id: Number(params[0]), request_id: params[1], resource_item_id: Number(params[2]),
            quantity_allocated: Number(params[3]), destination_type: params[4], destination_hospital_id: params[5],
            destination_shelter_id: params[6], destination_center_id: params[7], destination_label: params[8],
            delivery_status: 'Allocated', allocated_by: params[9], notes: params[10], allocated_at: new Date(), delivered_at: null
        });
        return [{ insertId: id }];
    }
    if (q.startsWith('SELECT * FROM operation_resource_allocations WHERE allocation_id = ? FOR UPDATE')) {
        return [target.operation_resource_allocations.filter(a => a.allocation_id === Number(params[0])).map(a => ({ ...a }))];
    }
    if (q.startsWith('UPDATE operation_resource_allocations SET delivery_status = ?')) {
        const a = target.operation_resource_allocations.find(x => x.allocation_id === Number(params[3]));
        if (a) { a.delivery_status = params[0]; a.delivered_at = params[1]; if (params[2]) a.notes = params[2]; }
        return [{ affectedRows: a ? 1 : 0 }];
    }
    if (q.startsWith('SELECT volunteer_id FROM volunteers WHERE volunteer_id = ?')) {
        return [target.volunteers.filter(v => v.volunteer_id === Number(params[0]))];
    }
    if (q.startsWith('SELECT volunteer_id FROM operation_volunteers WHERE operation_id = ? AND volunteer_id = ?')) {
        return [target.operation_volunteers.filter(x => x.operation_id === Number(params[0]) && x.volunteer_id === Number(params[1]))];
    }
    if (q.startsWith('INSERT INTO operation_volunteers')) {
        target.operation_volunteers.push({ operation_id: Number(params[0]), volunteer_id: Number(params[1]), assigned_by: params[2], role_note: params[3] });
        return [{ affectedRows: 1 }];
    }
    if (q.startsWith('UPDATE volunteers SET status = ? WHERE volunteer_id = ?')) {
        const v = target.volunteers.find(x => x.volunteer_id === Number(params[1]));
        if (v) v.status = params[0];
        return [{ affectedRows: v ? 1 : 0 }];
    }
    if (q.startsWith('SELECT ext_facility_id FROM external_facilities WHERE osm_type = ? AND osm_id = ?')) {
        return [target.external_facilities.filter(f => f.osm_type === params[0] && f.osm_id === params[1])];
    }
    if (q.startsWith('INSERT INTO external_facilities')) {
        const id = target.nextIds.extf++;
        target.external_facilities.push({
            ext_facility_id: id, import_run_id: params[0], osm_id: params[1], osm_type: params[2],
            source_name: params[3], source_url: params[4], source_license: params[5],
            facility_name: params[6], facility_type: params[7], latitude: params[8], longitude: params[9],
            address: params[10], locality: params[11], verification_status: 'Unverified',
            promoted_hospital_id: null, promoted_shelter_id: null, imported_at: new Date(), notes: null
        });
        return [{ insertId: id }];
    }
    if (q.startsWith('SELECT * FROM external_facilities WHERE ext_facility_id = ?')) {
        return [target.external_facilities.filter(f => f.ext_facility_id === Number(params[0])).map(f => ({ ...f }))];
    }
    if (q.startsWith('INSERT INTO hospitals')) {
        const id = target.nextIds.hosp++;
        target.hospitals.push({
            hospital_id: id, name: params[0], capacity: params[1], current_occupancy: params[2],
            contact_person: params[3], phone: params[4], email: params[5], location: params[6],
            latitude: params[7], longitude: params[8], osm_id: params[9]
        });
        return [{ insertId: id }];
    }
    if (q.startsWith('UPDATE external_facilities SET verification_status = ?')) {
        const f = target.external_facilities.find(x => x.ext_facility_id === Number(params[5]));
        if (f) {
            f.verification_status = params[0]; f.promoted_hospital_id = params[1];
            f.promoted_shelter_id = params[2]; f.verified_by = params[3]; if (params[4]) f.notes = params[4];
        }
        return [{ affectedRows: f ? 1 : 0 }];
    }
    if (q.includes('FROM hospitals WHERE latitude IS NOT NULL')) {
        return [target.hospitals.filter(h => h.latitude !== null).map(h => ({ id: h.hospital_id, ...h, address: h.location }))];
    }
    if (q.includes('FROM shelters WHERE latitude IS NOT NULL')) {
        return [target.shelters.filter(s => s.latitude !== null).map(s => ({ id: s.shelter_id, ...s }))];
    }
    if (q.includes('FROM relief_centers WHERE latitude IS NOT NULL')) {
        return [target.relief_centers.filter(c => c.latitude !== null)];
    }
    if (q.includes('FROM external_facilities WHERE verification_status = \'Verified\'')) {
        return [target.external_facilities.filter(f => f.verification_status === 'Verified' && !f.promoted_hospital_id && !f.promoted_shelter_id)
            .map(f => ({ id: f.ext_facility_id, name: f.facility_name, ...f }))];
    }
    if (q.includes('FROM vehicles WHERE vehicle_id = ? FOR UPDATE')) {
        return [target.vehicles.filter(v => v.vehicle_id === Number(params[0])).map(v => ({ ...v }))];
    }
    if (q.startsWith('INSERT INTO vehicle_dispatches')) {
        const id = target.nextIds.disp++;
        target.vehicle_dispatches.push({
            dispatch_id: id, request_id: params[0], vehicle_id: params[1], dispatched_by: params[2],
            dispatch_status: params[3], notes: params[4], operation_id: null, dispatched_at: new Date(), completed_at: null
        });
        return [{ insertId: id }];
    }
    if (q.startsWith('UPDATE vehicle_dispatches SET operation_id = ? WHERE dispatch_id = ?')) {
        const d = target.vehicle_dispatches.find(x => x.dispatch_id === Number(params[1]));
        if (d) d.operation_id = Number(params[0]);
        return [{ affectedRows: d ? 1 : 0 }];
    }
    if (q.startsWith('UPDATE vehicles SET veh_status = ? WHERE vehicle_id = ?')) {
        const v = target.vehicles.find(x => x.vehicle_id === Number(params[1]));
        if (v) v.veh_status = params[0];
        return [{ affectedRows: v ? 1 : 0 }];
    }
    if (q.includes('FROM vehicle_dispatches WHERE dispatch_id = ? FOR UPDATE')) {
        return [target.vehicle_dispatches.filter(d => d.dispatch_id === Number(params[0])).map(d => ({ ...d }))];
    }
    if (q.startsWith('UPDATE vehicle_dispatches SET dispatch_status = ?')) {
        const d = target.vehicle_dispatches.find(x => x.dispatch_id === Number(params[3]));
        if (d) { d.dispatch_status = params[0]; d.completed_at = params[2]; }
        return [{ affectedRows: d ? 1 : 0 }];
    }
    if (q.startsWith('SELECT COUNT(*) AS cnt FROM vehicle_dispatches WHERE vehicle_id = ?')) {
        const cnt = target.vehicle_dispatches.filter(d => d.vehicle_id === Number(params[0]) && d.dispatch_id !== Number(params[1]) && ['Dispatched', 'En Route'].includes(d.dispatch_status)).length;
        return [[{ cnt }]];
    }
    if (q.startsWith('INSERT INTO operation_audit_logs')) {
        const id = target.nextIds.audit++;
        target.operation_audit_logs.push({ audit_id: id, entity_type: params[0], entity_id: params[1], action: params[2], actor_user_id: params[3], details: params[4] });
        return [{ insertId: id }];
    }
    if (q.startsWith('INSERT INTO request_status_history')) {
        const id = target.nextIds.hist++;
        target.request_status_history.push({ history_id: id, request_id: params[0], old_status: params[1], new_status: params[2], changed_by: params[3], notes: params[4] });
        return [{ insertId: id }];
    }
    return [[]];
}

const mockDb = {
    query: async (sql, params = []) => execSql(state, sql, params),
    getConnection: async () => {
        let tx = null;
        return {
            beginTransaction: async () => { tx = JSON.parse(JSON.stringify(state)); },
            query: async (sql, params = []) => execSql(tx || state, sql, params),
            commit: async () => { if (tx) state = tx; tx = null; },
            rollback: async () => { tx = null; },
            release: () => {}
        };
    }
};

function makeReq(server, options, body = null, cookie = null) {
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
            hostname: '127.0.0.1', port: addr.port, path: options.path, method: options.method || 'GET', headers
        }, res => {
            let d = '';
            res.on('data', c => d += c);
            res.on('end', () => {
                let parsed = d;
                try { parsed = JSON.parse(d); } catch {}
                resolve({ status: res.statusCode, headers: res.headers, body: parsed });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

describe('RELIEFX — Real-World Data Integration & Disaster Operations (14 Verification Scenarios)', () => {
    let server;
    let adminCookie;
    let victimCookie;

    before(async () => {
        disasterService.clearIngestionCaches();
        facilityService.clearFacilityCache();
        const hash = await bcrypt.hash('TestPass123!', 10);
        state.users.forEach(u => { u.password = hash; });

        const dbPath = require.resolve('../db.js');
        require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
        delete require.cache[require.resolve('../index.js')];
        const app = require('../index.js');

        await new Promise(resolve => { server = app.listen(0, resolve); });

        const login = async (email) => {
            const r = await makeReq(server, { path: '/login', method: 'POST' }, { usernameOrEmail: email, password: 'TestPass123!' });
            return r.headers['set-cookie'][0].split(';')[0];
        };
        adminCookie = await login('admin@reliefx.org');
        victimCookie = await login('alice@reliefx.org');
    });

    after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
    });

    test('1 & 2 & 3. Manual CSV/JSON import classifies Historical vs Current Reported and skips duplicates without overwriting', async () => {
        const recentDate = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
        const csv = [
            'external_id,title,disaster_type,state_region,district,event_date,latitude,longitude',
            `HDX-CURR-1,"Karnataka Heavy Rainfall Alert",Flood,Karnataka,Bengaluru Urban,${recentDate},12.9716,77.5946`,
            'NRSC-HIST-1,"2018 Kerala Flood Archive",Flood,Kerala,Wayanad,2018-08-15,11.6854,76.1320'
        ].join('\n');

        const imp1 = await makeReq(server, { path: '/dashboard/disasters/import', method: 'POST' }, {
            format: 'csv',
            source_name: 'HDX / NRSC Manual Export',
            source_license: 'CC-BY',
            content: csv
        }, adminCookie);
        assert.strictEqual(imp1.status, 201);
        assert.strictEqual(imp1.body.records_inserted, 2);
        assert.strictEqual(state.disaster_events[0].event_classification, 'Current Reported');
        assert.strictEqual(state.disaster_events[1].event_classification, 'Historical');
        assert.strictEqual(state.disaster_events[1].verification_status, 'Marked Historical');

        // Re-importing same records skips both as duplicates
        const imp2 = await makeReq(server, { path: '/dashboard/disasters/import', method: 'POST' }, {
            format: 'csv',
            source_name: 'HDX / NRSC Manual Export',
            content: csv
        }, adminCookie);
        assert.strictEqual(imp2.status, 201);
        assert.strictEqual(imp2.body.records_inserted, 0);
        assert.strictEqual(imp2.body.records_duplicate, 2);
    });

    test('4 & 5. Admin verification guards historical events, enforces verified-only operation creation, and audits actions', async () => {
        // Creating operation from unverified Event #1 must be rejected (409)
        const unverifiedOp = await makeReq(server, { path: '/dashboard/operations', method: 'POST' }, {
            event_id: 1, operation_name: 'Premature Op', affected_districts: 'Bengaluru Urban'
        }, adminCookie);
        assert.strictEqual(unverifiedOp.status, 409);

        // Verifying Historical Event #2 without explicit override is blocked (409)
        const histBlock = await makeReq(server, { path: '/dashboard/disasters/2/verify', method: 'PUT' }, {
            verification_status: 'Verified'
        }, adminCookie);
        assert.strictEqual(histBlock.status, 409);

        // Verify current Event #1
        const verRes = await makeReq(server, { path: '/dashboard/disasters/1/verify', method: 'PUT' }, {
            verification_status: 'Verified',
            verification_notes: 'Confirmed by district sitrep'
        }, adminCookie);
        assert.strictEqual(verRes.status, 200);
        assert.strictEqual(verRes.body.event_classification, 'Verified Operational');

        // Population without source note rejected (400)
        const badPopOp = await makeReq(server, { path: '/dashboard/operations', method: 'POST' }, {
            event_id: 1, operation_name: 'Bengaluru Flood Response', affected_districts: 'Bengaluru Urban',
            estimated_affected_population: 500
        }, adminCookie);
        assert.strictEqual(badPopOp.status, 400);

        // Create valid Relief Operation #1
        const opRes = await makeReq(server, { path: '/dashboard/operations', method: 'POST' }, {
            event_id: 1,
            operation_name: 'Bengaluru Flood Response',
            affected_districts: 'Bengaluru Urban',
            affected_locations: 'Whitefield, Bellandur',
            severity: 'HIGH',
            estimated_affected_population: 250,
            population_source_note: 'Admin assessment sitrep #1'
        }, adminCookie);
        assert.strictEqual(opRes.status, 201);
        assert.strictEqual(opRes.body.operation_id, 1);
        assert.ok(state.operation_audit_logs.length >= 2);
    });

    test('6, 7 & 8. Link request, import & promote OSM facility without invented capacity, and run Haversine nearby discovery', async () => {
        const linkRes = await makeReq(server, { path: '/dashboard/operations/1/requests/1', method: 'PUT' }, null, adminCookie);
        assert.strictEqual(linkRes.status, 200);
        assert.strictEqual(state.requests[0].operation_id, 1);

        // Manual OSM facility import (GeoJSON) + duplicate check
        const geojson = {
            type: 'FeatureCollection',
            features: [{
                id: 'node/555100',
                properties: { osm_id: '555100', osm_type: 'node', name: 'Victoria Hospital', amenity: 'hospital', 'addr:city': 'Bengaluru' },
                geometry: { type: 'Point', coordinates: [77.5738, 12.9634] }
            }]
        };
        const facImp = await makeReq(server, { path: '/dashboard/facilities/import', method: 'POST' }, {
            format: 'json', content: geojson
        }, adminCookie);
        assert.strictEqual(facImp.status, 201);
        assert.strictEqual(facImp.body.records_inserted, 1);

        // Verify & promote to ReliefX Hospitals with explicit admin-entered capacity (0 if unverified)
        const promote = await makeReq(server, { path: '/dashboard/facilities/external/1/verify', method: 'PUT' }, {
            verification_status: 'Verified',
            promote_to: 'hospital',
            capacity: 0,
            current_occupancy: 0,
            phone: '080-26701150',
            notes: 'OSM verified; bed count awaiting hospital confirmation'
        }, adminCookie);
        assert.strictEqual(promote.status, 200);
        assert.strictEqual(promote.body.promoted_hospital_id, 1);
        assert.strictEqual(state.hospitals[0].capacity, 0);

        // Nearby discovery using Haversine straight-line calculation
        const nearby = await makeReq(server, { path: '/dashboard/facilities/nearby?latitude=12.9716&longitude=77.5946&radius_km=25' }, null, adminCookie);
        assert.strictEqual(nearby.status, 200);
        assert.strictEqual(nearby.body.facilities.length, 1);
        assert.ok(nearby.body.facilities[0].distance_km > 0 && nearby.body.facilities[0].distance_km < 5);
        assert.ok(nearby.body.distance_note.includes('NOT represent actual road travel distance'));
    });

    test('9, 10, 11 & 12. ACID stock allocation (COMMIT/ROLLBACK), volunteer assignment, vehicle dispatch & release, delivery confirmation & operation closure', async () => {
        // ACID ROLLBACK on insufficient stock
        const badAlloc = await makeReq(server, { path: '/dashboard/operations/1/allocations', method: 'POST' }, {
            resource_item_id: 1, quantity: 999, destination_type: 'Hospital', destination_label: 'Victoria Hospital'
        }, adminCookie);
        assert.strictEqual(badAlloc.status, 409);
        assert.strictEqual(state.resources[0].quantity, 100);

        // ACID COMMIT deducts 20 bottles
        const goodAlloc = await makeReq(server, { path: '/dashboard/operations/1/allocations', method: 'POST' }, {
            resource_item_id: 1, quantity: 20, request_id: 1,
            destination_type: 'Hospital', destination_hospital_id: 1, destination_label: 'Victoria Hospital'
        }, adminCookie);
        assert.strictEqual(goodAlloc.status, 201);
        assert.strictEqual(goodAlloc.body.remaining_stock, 80);
        assert.strictEqual(state.resources[0].quantity, 80);

        // Assign Volunteer #1 to Operation #1
        const volRes = await makeReq(server, { path: '/dashboard/operations/1/volunteers', method: 'POST' }, {
            volunteer_id: 1, role_note: 'Field supply verification'
        }, adminCookie);
        assert.strictEqual(volRes.status, 201);

        // Dispatch Vehicle #1 linked to Request #1 (auto-links operation_id=1)
        const dispRes = await makeReq(server, { path: '/dashboard/requests/1/dispatch', method: 'POST' }, {
            vehicle_id: 1, notes: 'Delivering 20 water bottles to Victoria Hospital'
        }, adminCookie);
        assert.strictEqual(dispRes.status, 201);
        assert.strictEqual(state.vehicle_dispatches[0].operation_id, 1);
        assert.strictEqual(state.vehicles[0].veh_status, 'in-use');

        // Confirm dispatch Delivered -> frees vehicle
        const dispDone = await makeReq(server, { path: '/dashboard/dispatches/1', method: 'PUT' }, {
            dispatch_status: 'Delivered'
        }, adminCookie);
        assert.strictEqual(dispDone.status, 200);
        assert.strictEqual(state.vehicles[0].veh_status, 'available');

        // Confirm allocation Delivered -> completes linked Request #1
        const allocDone = await makeReq(server, { path: '/dashboard/operations/allocations/1/status', method: 'PUT' }, {
            delivery_status: 'Delivered'
        }, adminCookie);
        assert.strictEqual(allocDone.status, 200);
        assert.strictEqual(state.requests[0].status, 'Completed');

        // Close Operation #1
        const closeRes = await makeReq(server, { path: '/dashboard/operations/1/close', method: 'PUT' }, {
            closure_notes: 'All linked requests fulfilled and verified'
        }, adminCookie);
        assert.strictEqual(closeRes.status, 200);
        assert.strictEqual(state.relief_operations[0].status, 'Closed');
    });

    test('13. Failed external APIs, missing ReliefWeb appname, and NDEM access restriction are safely logged without crash', async () => {
        const failFetch = async () => { throw new Error('Simulated upstream timeout'); };
        const hdxFail = await disasterService.runApiIngestion(mockDb, { source: 'hdx', bypassCache: true, triggeredBy: 1 }, failFetch);
        assert.strictEqual(hdxFail.status, 'Failed');
        assert.ok(hdxFail.error.includes('Simulated upstream timeout'));

        const ndemRefusal = await disasterService.runApiIngestion(mockDb, { source: 'ndem', triggeredBy: 1 }, failFetch);
        assert.strictEqual(ndemRefusal.status, 'Failed');
        assert.ok(ndemRefusal.error.includes('not scraped'));

        const rwNoKey = await disasterService.runApiIngestion(mockDb, { source: 'reliefweb', triggeredBy: 1 }, failFetch);
        assert.strictEqual(rwNoKey.status, 'Failed');
        assert.ok(rwNoKey.error.includes('RELIEFWEB_APPNAME'));

        const osmFail = await facilityService.discoverOsmFacilities(mockDb, { latitude: 12.97, longitude: 77.59, bypassCache: true, triggeredBy: 1 }, failFetch);
        assert.strictEqual(osmFail.status, 'Failed');
        assert.ok(osmFail.error.includes('unavailable'));
    });

    test('14. RBAC & Unauthorized access protection blocks Victim and anonymous users on all Disaster Operations & Map routes', async () => {
        for (const path of ['/dashboard/disasters', '/dashboard/operations', '/dashboard/facilities/external', '/dashboard/geo/map-data']) {
            const victimRes = await makeReq(server, { path, headers: { 'Content-Type': 'application/json' } }, null, victimCookie);
            assert.strictEqual(victimRes.status, 403, `Victim must get 403 on ${path}`);

            const anonApiRes = await makeReq(server, { path, headers: { 'Content-Type': 'application/json' } });
            assert.strictEqual(anonApiRes.status, 401, `Anonymous API call must get 401 on ${path}`);

            const anonNavRes = await makeReq(server, { path });
            assert.strictEqual(anonNavRes.status, 302, `Anonymous browser nav must redirect 302 on ${path}`);
        }
    });
});
