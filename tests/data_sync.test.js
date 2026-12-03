/**
 * =============================================================================
 * RELIEFX — COMPLETE DATA SYNCHRONIZATION & LIVE PROPAGATION TEST SUITE
 * Executes against the actual live MySQL database (`reliefx_db`) and verifies:
 *   1. No-store cache headers on dynamic APIs
 *   2. Full CRUD persistence + immediate retrieval + 404 on missing IDs
 *   3. Related-value propagation across all modules (Inventory, Dispatches,
 *      Request History, Donations, Hospitals/Shelters/Relief Centres,
 *      Volunteers/Volunteer Portal, Disaster Events/Operations)
 *   4. Public vs. Admin visibility, historical exclusion, and zero victim PII
 * All temporary test records are cleaned up in after().
 * =============================================================================
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const bcrypt = require('bcrypt');
const db = require('../db');
const app = require('../index');

function req(server, { path, method = 'GET', headers = {} }, body = null, cookie = null) {
    return new Promise((resolve, reject) => {
        const addr = server.address();
        const opts = {
            hostname: '127.0.0.1',
            port: addr.port,
            path,
            method,
            headers: { 'Accept': 'application/json', ...headers }
        };
        if (cookie) opts.headers['Cookie'] = cookie;
        let payload = null;
        if (body !== null) {
            payload = typeof body === 'string' ? body : JSON.stringify(body);
            opts.headers['Content-Type'] = 'application/json';
            opts.headers['Content-Length'] = Buffer.byteLength(payload);
        }
        const r = http.request(opts, (res) => {
            let raw = '';
            res.on('data', (c) => { raw += c; });
            res.on('end', () => {
                let parsed = raw;
                try { parsed = JSON.parse(raw); } catch (e) {}
                resolve({ status: res.statusCode, headers: res.headers, body: parsed });
            });
        });
        r.on('error', reject);
        if (payload) r.write(payload);
        r.end();
    });
}

describe('RELIEFX — Complete Data Synchronization & Live Propagation (Live MySQL)', () => {
    let server;
    let adminCookie;
    let volCookie;
    const tag = `SYNC_${Date.now()}`;
    const cleanup = {
        adminUserId: null,
        volUserId: null,
        victimUserId: null,
        volunteerId: null,
        orgId: null,
        hospitalId: null,
        shelterId: null,
        centerId: null,
        resourceId: null,
        donationIds: [],
        vehicleId: null,
        dispatchId: null,
        requestId: null,
        histEventId: null,
        currEventId: null,
        operationId: null,
        allocId: null,
        extFacilityId: null
    };

    before(async () => {
        server = await new Promise((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });

        const hash = await bcrypt.hash('SyncPass@2026', 10);
        const [aRes] = await db.query(
            'INSERT INTO users (fname, email, username, password, role) VALUES (?, ?, ?, ?, ?)',
            ['Sync Admin', `${tag}_admin@reliefx.test`, `${tag}_admin`, hash, 'Admin']
        );
        cleanup.adminUserId = aRes.insertId;

        const [vRes] = await db.query(
            'INSERT INTO users (fname, email, username, password, role) VALUES (?, ?, ?, ?, ?)',
            ['Sync Volunteer', `${tag}_vol@reliefx.test`, `${tag}_vol`, hash, 'Volunteer']
        );
        cleanup.volUserId = vRes.insertId;

        const [volIns] = await db.query(
            'INSERT INTO volunteers (user_id, availability, vol_area, status, emg_name, emg_number) VALUES (?, ?, ?, ?, ?, ?)',
            [cleanup.volUserId, 'Full-time', 'Bengaluru', 'Active', 'ICE Sync', '9990001111']
        );
        cleanup.volunteerId = volIns.insertId;

        const aLogin = await req(server, { path: '/login', method: 'POST' }, {
            usernameOrEmail: `${tag}_admin@reliefx.test`,
            password: 'SyncPass@2026'
        });
        assert.strictEqual(aLogin.status, 200);
        adminCookie = aLogin.headers['set-cookie'][0].split(';')[0];

        const vLogin = await req(server, { path: '/login', method: 'POST' }, {
            usernameOrEmail: `${tag}_vol@reliefx.test`,
            password: 'SyncPass@2026'
        });
        assert.strictEqual(vLogin.status, 200);
        volCookie = vLogin.headers['set-cookie'][0].split(';')[0];
    });

    after(async () => {
        try {
            if (cleanup.allocId) await db.query('DELETE FROM operation_resource_allocations WHERE allocation_id = ?', [cleanup.allocId]);
            if (cleanup.operationId) {
                await db.query('DELETE FROM operation_volunteers WHERE operation_id = ?', [cleanup.operationId]);
                await db.query('UPDATE requests SET operation_id = NULL WHERE operation_id = ?', [cleanup.operationId]);
                await db.query('UPDATE vehicle_dispatches SET operation_id = NULL WHERE operation_id = ?', [cleanup.operationId]);
                await db.query('DELETE FROM relief_operations WHERE operation_id = ?', [cleanup.operationId]);
            }
            if (cleanup.dispatchId) await db.query('DELETE FROM vehicle_dispatches WHERE dispatch_id = ?', [cleanup.dispatchId]);
            if (cleanup.requestId) await db.query('DELETE FROM requests WHERE request_id = ?', [cleanup.requestId]);
            if (cleanup.centerId) await db.query('DELETE FROM relief_centers WHERE id = ?', [cleanup.centerId]);
            if (cleanup.extFacilityId) await db.query('DELETE FROM external_facilities WHERE ext_facility_id = ?', [cleanup.extFacilityId]);
            if (cleanup.hospitalId) await db.query('DELETE FROM hospitals WHERE hospital_id = ?', [cleanup.hospitalId]);
            if (cleanup.shelterId) await db.query('DELETE FROM shelters WHERE shelter_id = ?', [cleanup.shelterId]);
            if (cleanup.resourceId) await db.query('DELETE FROM resources WHERE id = ?', [cleanup.resourceId]);
            for (const did of cleanup.donationIds) {
                await db.query('DELETE FROM donations WHERE donation_id = ?', [did]);
            }
            if (cleanup.vehicleId) await db.query('DELETE FROM vehicles WHERE vehicle_id = ?', [cleanup.vehicleId]);
            if (cleanup.orgId) await db.query('DELETE FROM organizations WHERE organization_id = ?', [cleanup.orgId]);
            if (cleanup.histEventId) await db.query('DELETE FROM disaster_events WHERE event_id = ?', [cleanup.histEventId]);
            if (cleanup.currEventId) await db.query('DELETE FROM disaster_events WHERE event_id = ?', [cleanup.currEventId]);
            if (cleanup.volunteerId) await db.query('DELETE FROM volunteers WHERE volunteer_id = ?', [cleanup.volunteerId]);
            if (cleanup.victimUserId) await db.query('DELETE FROM users WHERE user_id = ?', [cleanup.victimUserId]);
            if (cleanup.volUserId) await db.query('DELETE FROM users WHERE user_id = ?', [cleanup.volUserId]);
            if (cleanup.adminUserId) await db.query('DELETE FROM users WHERE user_id = ?', [cleanup.adminUserId]);
        } catch (e) {
            console.error('Cleanup warning:', e.message);
        }
        if (server) await new Promise((resolve) => server.close(resolve));
        try { await db.end(); } catch (e) {}
    });

    test('1. Dynamic APIs return Cache-Control: no-store to prevent stale client data', async () => {
        const statsRes = await req(server, { path: '/dashboard/stats' }, null, adminCookie);
        assert.strictEqual(statsRes.status, 200);
        assert.ok(String(statsRes.headers['cache-control'] || '').includes('no-store'));

        const pubRes = await req(server, { path: '/api/public/overview' });
        assert.strictEqual(pubRes.status, 200);
        assert.ok(String(pubRes.headers['cache-control'] || '').includes('no-store'));
    });

    test('2. Users CRUD persists, updates role, hides password hash, and returns 404 on missing ID', async () => {
        const createRes = await req(server, { path: '/dashboard/users', method: 'POST' }, {
            fname: 'Sync Citizen',
            email: `${tag}_citizen@reliefx.test`,
            username: `${tag}_citizen`,
            password: 'CitizenPassword123',
            role: 'Victim'
        }, adminCookie);
        assert.strictEqual(createRes.status, 201);
        cleanup.victimUserId = createRes.body.id;
        assert.strictEqual(createRes.body.record.fname, 'Sync Citizen');
        assert.strictEqual(createRes.body.record.password, undefined);

        const updRes = await req(server, { path: `/dashboard/users/${cleanup.victimUserId}`, method: 'PUT' }, {
            fname: 'Sync Citizen Updated',
            email: `${tag}_citizen@reliefx.test`,
            username: `${tag}_citizen`,
            role: 'Organization'
        }, adminCookie);
        assert.strictEqual(updRes.status, 200);
        assert.strictEqual(updRes.body.record.fname, 'Sync Citizen Updated');
        assert.strictEqual(updRes.body.record.role, 'Organization');

        const getRes = await req(server, { path: `/dashboard/users/${cleanup.victimUserId}` }, null, adminCookie);
        assert.strictEqual(getRes.status, 200);
        assert.strictEqual(getRes.body.role, 'Organization');
        assert.strictEqual(getRes.body.password, undefined);

        const missingRes = await req(server, { path: '/dashboard/users/99999999', method: 'DELETE' }, null, adminCookie);
        assert.strictEqual(missingRes.status, 404);
    });

    test('3. Organizations, Hospitals, Shelters & Relief Centres propagate occupancy ratios and coordinates to public APIs', async () => {
        const orgRes = await req(server, { path: '/dashboard/organizations', method: 'POST' }, {
            organization_name: `${tag} Relief Org`,
            organization_type: 'NGO',
            contact_person: 'Asha Rao',
            cp_email: `${tag}_org@reliefx.test`,
            cp_phone: '9880011223',
            address: 'Bengaluru',
            organization_description: 'Synchronized test NGO'
        }, adminCookie);
        assert.strictEqual(orgRes.status, 201);
        cleanup.orgId = orgRes.body.id;
        assert.strictEqual(orgRes.body.record.organization_description, 'Synchronized test NGO');

        const pubOrgs = await req(server, { path: '/api/public/organizations' });
        assert.strictEqual(pubOrgs.status, 200);
        assert.ok(pubOrgs.body.some(o => o.organization_id === cleanup.orgId));

        const hospRes = await req(server, { path: '/dashboard/hospitals', method: 'POST' }, {
            name: `${tag} Hospital`,
            capacity: 100,
            current_occupancy: 25,
            contact_person: 'Dr. Kiran',
            phone: '080-22223333',
            location: 'Jayanagar, Bengaluru',
            latitude: 12.9308,
            longitude: 77.5838
        }, adminCookie);
        assert.strictEqual(hospRes.status, 201);
        cleanup.hospitalId = hospRes.body.id;

        const shelRes = await req(server, { path: '/dashboard/shelters', method: 'POST' }, {
            name: `${tag} Shelter`,
            capacity: 200,
            current_occupancy: 50,
            contact_person: 'Meera',
            phone: '080-33334444',
            address: 'Indiranagar, Bengaluru',
            latitude: 12.9784,
            longitude: 77.6408
        }, adminCookie);
        assert.strictEqual(shelRes.status, 201);
        cleanup.shelterId = shelRes.body.id;

        const rcRes = await req(server, { path: '/dashboard/reliefcenters', method: 'POST' }, {
            center_name: `${tag} Hub`,
            location: 'Central Bengaluru',
            hos_id: cleanup.hospitalId,
            shel_id: cleanup.shelterId,
            latitude: 12.9716,
            longitude: 77.5946
        }, adminCookie);
        assert.strictEqual(rcRes.status, 201);
        cleanup.centerId = rcRes.body.id;

        // Update hospital occupancy: 25 -> 80 (80% full) and verify propagation across admin, relief centres, and public overview
        const hospUpd = await req(server, { path: `/dashboard/hospitals/${cleanup.hospitalId}`, method: 'PUT' }, {
            name: `${tag} Hospital`,
            capacity: 100,
            current_occupancy: 80,
            contact_person: 'Dr. Kiran',
            phone: '080-22223333',
            location: 'Jayanagar, Bengaluru'
        }, adminCookie);
        assert.strictEqual(hospUpd.status, 200);
        // Existing coordinates must be preserved when omitted from PUT
        assert.strictEqual(Number(hospUpd.body.record.latitude), 12.9308);

        const centersList = await req(server, { path: `/dashboard/reliefcenters?search=${encodeURIComponent(tag)}` }, null, adminCookie);
        assert.strictEqual(centersList.status, 200);
        const linkedCenter = centersList.body.find(c => c.center_id === cleanup.centerId);
        assert.ok(linkedCenter);
        assert.strictEqual(linkedCenter.hospital_occupancy, 80);

        const pubOverview = await req(server, { path: '/api/public/overview' });
        assert.strictEqual(pubOverview.status, 200);
        const pubHosp = pubOverview.body.map_data.hospitals.find(h => h.hospital_id === cleanup.hospitalId);
        assert.ok(pubHosp);
        assert.strictEqual(pubHosp.current_occupancy, 80);
        assert.strictEqual(pubHosp.occupancy_ratio, 80);
    });

    test('4. Donations (public & admin) normalize ENUM/status and immediately update dashboard monetary totals', async () => {
        const beforeStats = await req(server, { path: '/dashboard/stats' }, null, adminCookie);
        const beforeTotal = Number(beforeStats.body.totalDonations || 0);

        // Public donation submission (tests normalization of status='received' -> 'Sent')
        const pubDon = await req(server, { path: '/donations', method: 'POST' }, {
            donar_name: `${tag} Donor`,
            donation_type: 'MONEY',
            donation_amount: 5000,
            donation_type_qty: 0,
            status: 'received'
        });
        assert.strictEqual(pubDon.status, 201);
        cleanup.donationIds.push(pubDon.body.donation_id);
        assert.strictEqual(pubDon.body.record.status, 'Sent');

        const afterStats = await req(server, { path: '/dashboard/stats' }, null, adminCookie);
        assert.strictEqual(Number(afterStats.body.totalDonations), beforeTotal + 5000);

        // Update donation amount via Admin PUT and confirm totalDonations updates immediately
        const updDon = await req(server, { path: `/dashboard/donations/${pubDon.body.donation_id}`, method: 'PUT' }, {
            donar_name: `${tag} Donor`,
            donation_type: 'MONEY',
            donation_amount: 7500,
            donation_type_qty: 0,
            status: 'Processed',
            description: 'Verified bank transfer'
        }, adminCookie);
        assert.strictEqual(updDon.status, 200);

        const afterUpdStats = await req(server, { path: '/dashboard/stats' }, null, adminCookie);
        assert.strictEqual(Number(afterUpdStats.body.totalDonations), beforeTotal + 7500);
    });

    test('5. Vehicle edit preserves organization & specs; Dispatch & Release synchronize vehicle availability & dashboard stats', async () => {
        const vehRes = await req(server, { path: '/dashboard/vehicles', method: 'POST' }, {
            vehicle_type: 'ambulance',
            registration_number: `KA-SYNC-${Date.now().toString().slice(-5)}`,
            capacity: 6,
            veh_org_id: cleanup.orgId,
            current_location: 'Central Depot',
            veh_status: 'available',
            vehicle_specifications: 'ICU Oxygen Equipped',
            driver_name: 'Ravi',
            driver_contact: '9000112233'
        }, adminCookie);
        assert.strictEqual(vehRes.status, 201);
        cleanup.vehicleId = vehRes.body.id;

        // Edit vehicle without re-sending veh_org_id or vehicle_specifications -> must NOT wipe them
        const vehEdit = await req(server, { path: `/dashboard/vehicles/${cleanup.vehicleId}`, method: 'PUT' }, {
            vehicle_type: 'ambulance',
            registration_number: vehRes.body.record.registration_number,
            capacity: 8,
            current_location: 'South Depot',
            veh_status: 'available',
            driver_name: 'Ravi Kumar',
            driver_contact: '9000112233'
        }, adminCookie);
        assert.strictEqual(vehEdit.status, 200);
        assert.strictEqual(vehEdit.body.record.veh_org_id, cleanup.orgId);
        assert.strictEqual(vehEdit.body.record.vehicle_specifications, 'ICU Oxygen Equipped');
        assert.strictEqual(vehEdit.body.record.capacity, 8);

        // Create emergency request & inventory batch for dispatch + ACID stock testing
        const reqRes = await req(server, { path: '/dashboard/requests', method: 'POST' }, {
            victim_name: `${tag} Secret Victim Name`,
            user_id: cleanup.victimUserId,
            resource_id: 1,
            quantity: 5,
            priority: 'HIGH',
            location: 'South Zone'
        }, adminCookie);
        assert.strictEqual(reqRes.status, 201);
        cleanup.requestId = reqRes.body.id;

        const statsBeforeDisp = await req(server, { path: '/dashboard/stats' }, null, adminCookie);
        const dispRes = await req(server, { path: `/dashboard/requests/${cleanup.requestId}/dispatch`, method: 'POST' }, {
            vehicle_id: cleanup.vehicleId,
            notes: 'Urgent water delivery'
        }, adminCookie);
        assert.strictEqual(dispRes.status, 201);
        cleanup.dispatchId = dispRes.body.dispatch_id;

        const vehInUse = await req(server, { path: `/dashboard/vehicles/${cleanup.vehicleId}` }, null, adminCookie);
        assert.strictEqual(vehInUse.body.veh_status, 'in-use');
        const statsDuringDisp = await req(server, { path: '/dashboard/stats' }, null, adminCookie);
        assert.strictEqual(statsDuringDisp.body.activeDispatches, statsBeforeDisp.body.activeDispatches + 1);
        assert.strictEqual(statsDuringDisp.body.totalVehicles, statsBeforeDisp.body.totalVehicles - 1);

        // Complete dispatch -> vehicle must become available again immediately
        const delivRes = await req(server, { path: `/dashboard/dispatches/${cleanup.dispatchId}`, method: 'PUT' }, {
            dispatch_status: 'Delivered'
        }, adminCookie);
        assert.strictEqual(delivRes.status, 200);

        const vehFreed = await req(server, { path: `/dashboard/vehicles/${cleanup.vehicleId}` }, null, adminCookie);
        assert.strictEqual(vehFreed.body.veh_status, 'available');
        const statsAfterDisp = await req(server, { path: '/dashboard/stats' }, null, adminCookie);
        assert.strictEqual(statsAfterDisp.body.activeDispatches, statsBeforeDisp.body.activeDispatches);
        assert.strictEqual(statsAfterDisp.body.totalVehicles, statsBeforeDisp.body.totalVehicles);
    });

    test('6. Disaster verification, Operations, ACID allocation/cancel, Volunteer Portal sync, and Public non-PII visibility', async () => {
        // Import 1 historical event (2018) and 1 current event (today)
        const todayIso = new Date().toISOString().slice(0, 10);
        const impRes = await req(server, { path: '/dashboard/disasters/import', method: 'POST' }, {
            format: 'json',
            source_name: `${tag} Source`,
            source_license: 'CC BY',
            content: [
                { external_id: `${tag}_HIST`, title: `${tag} Historical 2018 Flood`, disaster_type: 'Flood', event_date: '2018-08-15', latitude: 10.85, longitude: 76.27 },
                { external_id: `${tag}_CURR`, title: `${tag} Active Coastal Cyclone`, disaster_type: 'Cyclone', event_date: todayIso, latitude: 13.08, longitude: 80.27 }
            ]
        }, adminCookie);
        assert.strictEqual(impRes.status, 201);
        assert.strictEqual(impRes.body.records_inserted, 2);
        cleanup.histEventId = impRes.body.inserted_ids[0];
        cleanup.currEventId = impRes.body.inserted_ids[1];

        // Neither historical nor unverified current event should appear in public active_alerts
        const pubBefore = await req(server, { path: '/api/public/overview' });
        assert.ok(!pubBefore.body.active_alerts.some(a => a.event_id === cleanup.histEventId || a.event_id === cleanup.currEventId));

        // Admin verifies current disaster -> must appear in public active_alerts, while historical stays excluded
        const verRes = await req(server, { path: `/dashboard/disasters/${cleanup.currEventId}/verify`, method: 'PUT' }, {
            verification_status: 'Verified',
            state_region: 'Tamil Nadu',
            district: 'Chennai',
            verification_notes: 'Verified active operational event'
        }, adminCookie);
        assert.strictEqual(verRes.status, 200);

        const pubAfterVer = await req(server, { path: '/api/public/overview' });
        assert.ok(pubAfterVer.body.active_alerts.some(a => a.event_id === cleanup.currEventId));
        assert.ok(!pubAfterVer.body.active_alerts.some(a => a.event_id === cleanup.histEventId));

        // Create relief operation & update it
        const opRes = await req(server, { path: '/dashboard/operations', method: 'POST' }, {
            event_id: cleanup.currEventId,
            operation_name: `${tag} Cyclone Response`,
            affected_districts: 'Chennai',
            severity: 'CRITICAL',
            latitude: 13.0827,
            longitude: 80.2707
        }, adminCookie);
        assert.strictEqual(opRes.status, 201);
        cleanup.operationId = opRes.body.operation_id;

        const opEdit = await req(server, { path: `/dashboard/operations/${cleanup.operationId}`, method: 'PUT' }, {
            operation_name: `${tag} Cyclone Response Updated`,
            affected_districts: 'Chennai, Chengalpattu',
            severity: 'CRITICAL',
            status: 'Active'
        }, adminCookie);
        assert.strictEqual(opEdit.status, 200);
        assert.strictEqual(opEdit.body.record.operation_name, `${tag} Cyclone Response Updated`);

        // Confirm public overview shows updated operation and ZERO victim PII
        const pubWithOp = await req(server, { path: '/api/public/overview' });
        assert.ok(pubWithOp.body.active_alerts.some(a => a.operation_id === cleanup.operationId && a.title === `${tag} Cyclone Response Updated`));
        assert.ok(!JSON.stringify(pubWithOp.body).includes(`${tag} Secret Victim Name`), 'Victim PII must never appear in public overview');

        // ACID Inventory allocation to operation & cancellation restores stock
        const invRes = await req(server, { path: '/dashboard/resources', method: 'POST' }, {
            resource_id: 1,
            quantity: 20,
            unit: 'Litres',
            location: `${tag} Warehouse`
        }, adminCookie);
        assert.strictEqual(invRes.status, 201);
        cleanup.resourceId = invRes.body.id;

        const allocRes = await req(server, { path: `/dashboard/operations/${cleanup.operationId}/allocations`, method: 'POST' }, {
            resource_item_id: cleanup.resourceId,
            quantity: 12,
            destination_type: 'Affected Area',
            destination_label: 'Chennai North'
        }, adminCookie);
        assert.strictEqual(allocRes.status, 201);
        cleanup.allocId = allocRes.body.allocation_id;
        assert.strictEqual(allocRes.body.remaining_stock, 8);

        // Cancel allocation -> stock must restore 8 -> 20 atomically
        const cancelAlloc = await req(server, { path: `/dashboard/operations/allocations/${cleanup.allocId}/status`, method: 'PUT' }, {
            delivery_status: 'Cancelled'
        }, adminCookie);
        assert.strictEqual(cancelAlloc.status, 200);
        const invAfterCancel = await req(server, { path: `/dashboard/resources/${cleanup.resourceId}` }, null, adminCookie);
        assert.strictEqual(invAfterCancel.body.quantity, 20);

        // Assign volunteer to BOTH request and operation -> Volunteer Portal must see both!
        const assignReq = await req(server, { path: `/dashboard/requests/${cleanup.requestId}/volunteers`, method: 'POST' }, {
            volunteer_id: cleanup.volunteerId,
            notes: 'Deliver supplies'
        }, adminCookie);
        assert.strictEqual(assignReq.status, 201);

        const assignOp = await req(server, { path: `/dashboard/operations/${cleanup.operationId}/volunteers`, method: 'POST' }, {
            volunteer_id: cleanup.volunteerId,
            role_note: 'Field Coordinator'
        }, adminCookie);
        assert.strictEqual(assignOp.status, 201);

        const portalData = await req(server, { path: '/api/volunteer/me' }, null, volCookie);
        assert.strictEqual(portalData.status, 200);
        assert.strictEqual(portalData.body.volunteer.status, 'Currently on mission');
        assert.ok(portalData.body.assignments.some(a => a.request_id === cleanup.requestId));
        assert.ok(portalData.body.operation_assignments.some(o => o.operation_id === cleanup.operationId));

        // Volunteer completes request -> still on mission because operation is Active
        const completeTask = await req(server, { path: `/api/volunteer/assignments/${cleanup.requestId}/status`, method: 'PUT' }, {
            status: 'Completed',
            notes: 'Delivered in field'
        }, volCookie);
        assert.strictEqual(completeTask.status, 200);

        const volStillBusy = await req(server, { path: `/dashboard/volunteers/${cleanup.volunteerId}` }, null, adminCookie);
        assert.strictEqual(volStillBusy.body.status, 'Currently on mission');

        // Admin closes operation -> volunteer automatically returns to Active & operation leaves public active alerts!
        const closeOp = await req(server, { path: `/dashboard/operations/${cleanup.operationId}/close`, method: 'PUT' }, {
            closure_notes: 'All deliveries completed'
        }, adminCookie);
        assert.strictEqual(closeOp.status, 200);

        const volReleased = await req(server, { path: `/dashboard/volunteers/${cleanup.volunteerId}` }, null, adminCookie);
        assert.strictEqual(volReleased.body.status, 'Active');

        const pubAfterClose = await req(server, { path: '/api/public/overview' });
        assert.ok(!pubAfterClose.body.active_alerts.some(a => a.operation_id === cleanup.operationId));

        // Check request status history captured creation + dispatch + volunteer assign + completion
        const histRes = await req(server, { path: `/dashboard/requests/${cleanup.requestId}/history` }, null, adminCookie);
        assert.strictEqual(histRes.status, 200);
        assert.ok(histRes.body.length >= 3);
        assert.strictEqual(histRes.body[0].new_status, 'Completed');
    });
});
