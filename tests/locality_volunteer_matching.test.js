/**
 * =============================================================================
 * RELIEFX — LOCALITY-AWARE VOLUNTEER MANAGEMENT & MATCHING TEST SUITE
 *
 * Covers ALL Section 8 verification requirements:
 *   1. Individual volunteer creation through website API + associated relational
 *      records (users, volunteers, skills, volunteer_skills, operation_audit_logs)
 *   2. Bulk demo creation through website API + duplicate prevention
 *   3. Locality & district filtering, profile detail & edit/verify/deactivate
 *   4. Geographic Haversine distance calculations & 5-tier locality ranking
 *   5. Skill-based matching & strict availability/inactive/workload exclusion
 *   6. Kodagu emergency matching (Madikeri -> Kodagu -> Nearby Districts -> Wider)
 *      + AI Response Plan prioritization + human-approval volunteer selection
 *   7. Nearby-district fallback when affected locality has no eligible volunteers
 *   8. RBAC protection & immutable audit logging
 *
 * Cleans up all synthetic test records in `after()` while leaving the 100
 * website-populated Karnataka DEMO volunteers intact.
 * =============================================================================
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const bcrypt = require('bcrypt');

const app = require('../index');
const db = require('../db');
const { closeMongo } = require('../mongo');
const localityVolunteerService = require('../services/localityVolunteerService');

function httpRequest(baseUrl, method, path, { body = null, cookie = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(path, baseUrl);
        const payload = body !== null ? JSON.stringify(body) : null;
        const reqHeaders = { Accept: 'application/json', ...headers };
        if (payload !== null) {
            reqHeaders['Content-Type'] = 'application/json';
            reqHeaders['Content-Length'] = Buffer.byteLength(payload);
        }
        if (cookie) reqHeaders.Cookie = cookie;

        const req = http.request(url, { method, headers: reqHeaders }, res => {
            let raw = '';
            res.on('data', chunk => { raw += chunk; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(raw); } catch (_) {}
                const setCookie = res.headers['set-cookie']
                    ? res.headers['set-cookie'].map(c => c.split(';')[0]).join('; ')
                    : null;
                resolve({ status: res.statusCode, headers: res.headers, cookie: setCookie, raw, json });
            });
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
    });
}

describe('ReliefX — Locality-Aware Volunteer Management & Matching', () => {
    let server;
    let baseUrl;
    let adminCookie;
    let victimCookie;
    let testAdminUserId;
    let testVictimUserId;

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const createdUserIds = [];
    const createdVolunteerIds = [];
    const createdReportIds = [];
    const createdPlanIds = [];
    const createdRequestIds = [];

    before(async () => {
        const pwdHash = await bcrypt.hash('LocTest@2026!', 10);
        const [aIns] = await db.query(
            "INSERT INTO users (fname, email, username, password, role) VALUES (?, ?, ?, ?, 'Admin')",
            ['Loc Test Admin', `loc_admin_${suffix}@reliefx.test`, `loc_admin_${suffix}`, pwdHash]
        );
        testAdminUserId = aIns.insertId;
        createdUserIds.push(testAdminUserId);

        const [vIns] = await db.query(
            "INSERT INTO users (fname, email, username, password, role) VALUES (?, ?, ?, ?, 'Victim')",
            ['Loc Test Victim', `loc_victim_${suffix}@reliefx.test`, `loc_victim_${suffix}`, pwdHash]
        );
        testVictimUserId = vIns.insertId;
        createdUserIds.push(testVictimUserId);

        await new Promise(resolve => {
            server = app.listen(0, '127.0.0.1', () => {
                baseUrl = `http://127.0.0.1:${server.address().port}`;
                resolve();
            });
        });

        const aLogin = await httpRequest(baseUrl, 'POST', '/login', {
            body: { usernameOrEmail: `loc_admin_${suffix}`, password: 'LocTest@2026!' }
        });
        assert.equal(aLogin.status, 200);
        adminCookie = aLogin.cookie;

        const vLogin = await httpRequest(baseUrl, 'POST', '/login', {
            body: { usernameOrEmail: `loc_victim_${suffix}`, password: 'LocTest@2026!' }
        });
        assert.equal(vLogin.status, 200);
        victimCookie = vLogin.cookie;
    });

    after(async () => {
        try {
            if (server) await new Promise(resolve => server.close(resolve));

            if (createdPlanIds.length > 0) {
                const ph = createdPlanIds.map(() => '?').join(',');
                await db.query(`DELETE FROM dispatch_notifications WHERE plan_id IN (${ph})`, createdPlanIds);
                await db.query(`DELETE FROM response_plan_actions WHERE plan_id IN (${ph})`, createdPlanIds);
                await db.query(`DELETE FROM response_plans WHERE plan_id IN (${ph})`, createdPlanIds);
            }
            if (createdReportIds.length > 0) {
                const ph = createdReportIds.map(() => '?').join(',');
                await db.query(`DELETE FROM agent_tool_audit_logs WHERE report_id IN (${ph})`, createdReportIds);
                await db.query(`DELETE FROM agent_sessions WHERE report_id IN (${ph})`, createdReportIds);
                await db.query(`DELETE FROM ai_processing_audit_logs WHERE report_id IN (${ph})`, createdReportIds);
                await db.query(`DELETE FROM emergency_reports WHERE report_id IN (${ph})`, createdReportIds);
            }
            if (createdRequestIds.length > 0) {
                const ph = createdRequestIds.map(() => '?').join(',');
                await db.query(`DELETE FROM volunteer_request_assignment WHERE request_id IN (${ph})`, createdRequestIds);
                await db.query(`DELETE FROM requests WHERE request_id IN (${ph})`, createdRequestIds);
            }
            if (createdVolunteerIds.length > 0) {
                const ph = createdVolunteerIds.map(() => '?').join(',');
                await db.query(`DELETE FROM volunteer_request_assignment WHERE volunteer_id IN (${ph})`, createdVolunteerIds);
                await db.query(`DELETE FROM volunteer_skills WHERE volunteer_id IN (${ph})`, createdVolunteerIds);
                await db.query(`DELETE FROM volunteers WHERE volunteer_id IN (${ph})`, createdVolunteerIds);
            }
            if (testAdminUserId) {
                await db.query('DELETE FROM operation_audit_logs WHERE actor_user_id = ?', [testAdminUserId]);
                await db.query('DELETE FROM agent_tool_audit_logs WHERE actor_user_id = ?', [testAdminUserId]);
            }
            if (createdUserIds.length > 0) {
                const ph = createdUserIds.map(() => '?').join(',');
                await db.query(`DELETE FROM volunteers WHERE user_id IN (${ph})`, createdUserIds);
                await db.query(`DELETE FROM users WHERE user_id IN (${ph})`, createdUserIds);
            }
        } finally {
            await closeMongo().catch(() => {});
            await db.end().catch(() => {});
        }
    });

    test('1. Individual volunteer creation, associated relational tables, edit, verify, availability & duplicate prevention', async () => {
        const email = `madikeri_ind_${suffix}@reliefx.test`;
        const createRes = await httpRequest(baseUrl, 'POST', '/dashboard/agent/volunteers', {
            cookie: adminCookie,
            body: {
                full_name: 'Kaveri Ponnappa',
                email,
                phone: '+91-90001-11111',
                organization: 'Kodagu Field Responders',
                locality: 'Madikeri',
                taluk: 'Madikeri',
                district: 'Kodagu',
                state: 'Karnataka',
                country: 'India',
                pin_code: '571201',
                latitude: 12.4244,
                longitude: 75.7382,
                location_accuracy: 'approximate_locality',
                location_source: 'admin_entry',
                availability: 'Full-time',
                is_available: true,
                specialization: 'Landslide & Flood Rescue',
                certifications: 'SDRF Rescue Certified',
                certification_status: 'Verified',
                verification_status: 'Verified',
                skills: ['Landslide Rescue', 'Water Rescue', 'First Aid & CPR'],
                emg_name: 'M. Ponnappa',
                emg_number: '+91-90001-22222'
            }
        });
        assert.equal(createRes.status, 201, `Create failed: ${createRes.raw}`);
        const volId = createRes.json.volunteerId;
        createdVolunteerIds.push(volId);
        createdUserIds.push(createRes.json.userId);

        // Verify associated records in users, volunteers, volunteer_skills, operation_audit_logs
        const detailRes = await httpRequest(baseUrl, 'GET', `/dashboard/agent/volunteers/${volId}`, { cookie: adminCookie });
        assert.equal(detailRes.status, 200);
        assert.equal(detailRes.json.locality, 'Madikeri');
        assert.equal(detailRes.json.taluk, 'Madikeri');
        assert.equal(detailRes.json.district, 'Kodagu');
        assert.equal(detailRes.json.pinCode, '571201');
        assert.equal(detailRes.json.geoJsonLocation.type, 'Point');
        assert.deepEqual(detailRes.json.geoJsonLocation.coordinates, [75.7382, 12.4244]);
        assert.ok(detailRes.json.skills.includes('Landslide Rescue'));
        assert.equal(detailRes.json.isDemo, false);
        assert.equal(detailRes.json.verificationStatus, 'Verified');

        const [auditRows] = await db.query(
            "SELECT * FROM operation_audit_logs WHERE entity_type = 'volunteer' AND entity_id = ? AND action = 'volunteer_created'",
            [volId]
        );
        assert.equal(auditRows.length, 1, 'Individual volunteer creation must be audit logged');

        // Duplicate email rejected with 409
        const dupRes = await httpRequest(baseUrl, 'POST', '/dashboard/agent/volunteers', {
            cookie: adminCookie,
            body: {
                full_name: 'Kaveri Ponnappa Duplicate',
                email,
                locality: 'Madikeri',
                district: 'Kodagu',
                emg_name: 'M. Ponnappa',
                emg_number: '+91-90001-22222'
            }
        });
        assert.equal(dupRes.status, 409, 'Duplicate volunteer email must be rejected with HTTP 409');

        // Bulk import batch + duplicate prevention
        const bulkBatch = [
            {
                full_name: 'Demo Batch One',
                email: `bulk_demo_1_${suffix}@demo.reliefx.invalid`,
                locality: 'Virajpet',
                taluk: 'Virajpet',
                district: 'Kodagu',
                pin_code: '571218',
                latitude: 12.1955,
                longitude: 75.8040,
                is_demo: true,
                demo_label: 'DEMO / SIMULATED',
                skills: ['Flood Relief', 'Boat Operation'],
                emg_name: 'Demo Contact 1',
                emg_number: '+91-90000-01001'
            },
            {
                full_name: 'Demo Batch Two (Unavailable)',
                email: `bulk_demo_2_${suffix}@demo.reliefx.invalid`,
                locality: 'Madikeri',
                taluk: 'Madikeri',
                district: 'Kodagu',
                pin_code: '571201',
                latitude: 12.4260,
                longitude: 75.7400,
                is_available: false,
                is_demo: true,
                demo_label: 'DEMO / SIMULATED',
                skills: ['Water Rescue'],
                emg_name: 'Demo Contact 2',
                emg_number: '+91-90000-01002'
            }
        ];
        const b1 = await httpRequest(baseUrl, 'POST', '/dashboard/agent/volunteers-registry/bulk-import', {
            cookie: adminCookie,
            body: { volunteers: bulkBatch }
        });
        assert.equal(b1.status, 201, `Bulk import failed: ${b1.raw}`);
        assert.equal(b1.json.imported, 2);
        assert.equal(b1.json.duplicatesSkipped, 0);
        for (const vid of b1.json.createdIds) createdVolunteerIds.push(vid);
        const [uRows] = await db.query('SELECT user_id FROM users WHERE email IN (?, ?)', [bulkBatch[0].email, bulkBatch[1].email]);
        for (const r of uRows) createdUserIds.push(r.user_id);

        // Repeat bulk import must skip both as duplicates
        const b2 = await httpRequest(baseUrl, 'POST', '/dashboard/agent/volunteers-registry/bulk-import', {
            cookie: adminCookie,
            body: { volunteers: bulkBatch }
        });
        assert.equal(b2.status, 201);
        assert.equal(b2.json.imported, 0);
        assert.equal(b2.json.duplicatesSkipped, 2);

        // Verify edit / availability toggle / deactivate updates profile cleanly
        const editRes = await httpRequest(baseUrl, 'PUT', `/dashboard/agent/volunteers/${b1.json.createdIds[1]}`, {
            cookie: adminCookie,
            body: { status: 'Inactive', is_available: false }
        });
        assert.equal(editRes.status, 200);
        assert.equal(editRes.json.status, 'Inactive');
        assert.equal(editRes.json.isAvailable, false);
    });

    test('2. Website-populated 100 DEMO profiles, district/locality filtering, Haversine distance & eligibility filtering', async () => {
        const mgmtRes = await httpRequest(baseUrl, 'GET', '/dashboard/agent/volunteers-management', { cookie: adminCookie });
        assert.equal(mgmtRes.status, 200);
        assert.ok(mgmtRes.json.summary.demoCount >= 100, `Expected >= 100 demo profiles populated via website, got ${mgmtRes.json.summary.demoCount}`);
        assert.ok(mgmtRes.json.summary.unavailableCount >= 10, 'Must include realistic unavailable/inactive volunteers');

        // District & locality filtering
        const kodaguRes = await httpRequest(baseUrl, 'GET', '/dashboard/agent/volunteers-management?district=Kodagu&locality=Madikeri', { cookie: adminCookie });
        assert.equal(kodaguRes.status, 200);
        assert.ok(kodaguRes.json.volunteers.length >= 6, 'Madikeri locality filter should return Madikeri volunteers');
        assert.ok(kodaguRes.json.volunteers.every(v => v.district === 'Kodagu' && /madikeri/i.test(v.locality || '')), 'All filtered results must belong to Madikeri, Kodagu');

        // Over-assigned volunteer exclusion test
        const overAssignedEmail = `over_assigned_${suffix}@reliefx.test`;
        const oaRes = await httpRequest(baseUrl, 'POST', '/dashboard/agent/volunteers', {
            cookie: adminCookie,
            body: {
                full_name: 'Overassigned Responder',
                email: overAssignedEmail,
                locality: 'Madikeri',
                taluk: 'Madikeri',
                district: 'Kodagu',
                latitude: 12.4244,
                longitude: 75.7382,
                max_concurrent_assignments: 1,
                is_available: true,
                skills: ['Water Rescue'],
                emg_name: 'Contact',
                emg_number: '+91-90001-33333'
            }
        });
        assert.equal(oaRes.status, 201);
        const oaVolId = oaRes.json.volunteerId;
        createdVolunteerIds.push(oaVolId);
        createdUserIds.push(oaRes.json.userId);

        // Assign 1 active operational request so activeAssignments (1) >= max_concurrent_assignments (1)
        const [rt] = await db.query('SELECT resource_id FROM resource_types LIMIT 1');
        const [reqIns] = await db.query(
            "INSERT INTO requests (user_id, victim_name, resource_id, quantity, priority, location, status) VALUES (?, 'Workload Test', ?, 1, 'HIGH', 'Madikeri', 'Processing')",
            [testVictimUserId, rt[0].resource_id]
        );
        createdRequestIds.push(reqIns.insertId);
        await db.query(
            'INSERT INTO volunteer_request_assignment (volunteer_id, request_id, assigned_by, notes) VALUES (?, ?, ?, ?)',
            [oaVolId, reqIns.insertId, testAdminUserId, 'Workload test']
        );

        const matchAfterWorkload = await localityVolunteerService.matchVolunteersForEmergency(db, {
            locality: 'Madikeri',
            taluk: 'Madikeri',
            district: 'Kodagu',
            latitude: 12.4244,
            longitude: 75.7382,
            requiredSkills: ['Water Rescue']
        });
        assert.equal(
            matchAfterWorkload.rankedEligible.some(v => v.volunteerId === oaVolId),
            false,
            'Over-assigned volunteer (1/1) must be excluded from eligible matches'
        );
        assert.ok(matchAfterWorkload.ineligibleSummary.overAssigned >= 1, 'ineligibleSummary must count over-assigned exclusions');
        assert.ok(matchAfterWorkload.ineligibleSummary.unavailable >= 1, 'ineligibleSummary must count unavailable exclusions');
        assert.ok(matchAfterWorkload.ineligibleSummary.inactive >= 1, 'ineligibleSummary must count inactive exclusions');
    });

    test('3. Kodagu emergency matching prioritizes Madikeri -> Kodagu -> Nearby Districts -> Wider Region, plus nearby fallback & plan approval', async () => {
        // 3A. Match for Madikeri, Kodagu landslide & flood emergency (12.4244, 75.7382)
        const matchRes = await httpRequest(baseUrl, 'POST', '/dashboard/agent/volunteers/match', {
            cookie: adminCookie,
            body: {
                locationText: 'Madikeri, Kodagu',
                latitude: 12.4244,
                longitude: 75.7382,
                requiredSkills: ['Landslide Rescue', 'Water Rescue', 'First Aid'],
                nearbyRadiusKm: 120
            }
        });
        assert.equal(matchRes.status, 200, `Match failed: ${matchRes.raw}`);
        const m = matchRes.json;

        assert.equal(m.matchingCriteria.resolvedLocality, 'Madikeri');
        assert.equal(m.matchingCriteria.resolvedDistrict, 'Kodagu');
        assert.ok(m.buckets.affectedLocality.length >= 4, 'Madikeri affected locality must have multiple eligible volunteers');
        assert.ok(m.buckets.sameDistrict.length >= 15, 'Same district (Virajpet/Somwarpet/etc.) must have Kodagu volunteers');
        assert.ok(m.buckets.nearbyDistricts.length >= 20, 'Nearby districts (Mysuru/Hassan/Dakshina Kannada <= 120 km) must match');
        assert.ok(m.buckets.widerRegion.length >= 8, 'Wider region (Bengaluru Urban/Shivamogga/Tumakuru) must appear in Tier 5');

        // Verify strict ordering: Tier 1 (Madikeri) precedes Tier 2/3 (Kodagu) precedes Tier 4 (Nearby) precedes Tier 5 (Bengaluru)
        const topVol = m.rankedEligible[0];
        assert.equal(topVol.district, 'Kodagu', 'Top ranked volunteer for a Kodagu emergency MUST be in Kodagu');
        assert.equal(topVol.matchTier, 1, 'Top ranked volunteer must be Tier 1 (Affected Locality)');
        assert.ok(topVol.distanceKm !== null && topVol.distanceKm < 15, `Expected Madikeri distance < 15 km, got ${topVol.distanceKm}`);

        // Verify geographic Haversine distance sanity: Madikeri < Mysuru/Hassan < Bengaluru Urban
        const avgDist = (list) => list.reduce((acc, x) => acc + (x.distanceKm || 0), 0) / Math.max(1, list.length);
        const dLocal = avgDist(m.buckets.affectedLocality);
        const dSameDist = avgDist(m.buckets.sameDistrict);
        const dNearby = avgDist(m.buckets.nearbyDistricts);
        const dWider = avgDist(m.buckets.widerRegion);
        assert.ok(dLocal < dSameDist, `Affected locality avg (${dLocal} km) must be closer than rest of district (${dSameDist} km)`);
        assert.ok(dSameDist < dNearby, `Same district avg (${dSameDist} km) must be closer than nearby districts (${dNearby} km)`);
        assert.ok(dNearby < dWider, `Nearby districts avg (${dNearby} km) must be closer than wider region (${dWider} km)`);

        // 3B. Nearby-district fallback when affected locality has 0 eligible volunteers (Chamarajanagar Town has 1 demo volunteer who is inactive/unavailable!)
        const fallbackRes = await httpRequest(baseUrl, 'POST', '/dashboard/agent/volunteers/match', {
            cookie: adminCookie,
            body: {
                locality: 'Chamarajanagar Town',
                taluk: 'Chamarajanagar',
                district: 'Chamarajanagar',
                latitude: 11.9261,
                longitude: 76.9437,
                nearbyRadiusKm: 120
            }
        });
        assert.equal(fallbackRes.status, 200);
        assert.equal(fallbackRes.json.buckets.affectedLocality.length, 0, 'Chamarajanagar Town has 0 eligible local volunteers');
        assert.ok(fallbackRes.json.buckets.nearbyDistricts.length >= 10, 'Must fall back cleanly to nearby Mysuru/Mandya volunteers within 120 km');
        assert.equal(fallbackRes.json.rankedEligible[0].matchTier, 4, 'First eligible fallback must come from Tier 4 nearby districts');

        // 3C. Kodagu Emergency Intake -> Agent prioritizes Kodagu volunteers + Admin selects volunteer into plan (Awaiting Approval, NEVER auto-dispatched)
        const intakeRes = await httpRequest(baseUrl, 'POST', '/dashboard/agent/reports/intake', {
            cookie: adminCookie,
            body: {
                rawMessage: 'Heavy landslide and flash flooding in Madikeri, Kodagu. 45 residents trapped near hill slope. Need 10 rescue volunteers, 3 medical personnel, 50 food packets and 100 water bottles.',
                location: 'Madikeri, Kodagu',
                latitude: 12.4244,
                longitude: 75.7382,
                disableOllama: true,
                forceOffline: true
            }
        });
        assert.equal(intakeRes.status, 201, `Kodagu intake failed: ${intakeRes.raw}`);
        createdReportIds.push(intakeRes.json.reportId);
        createdPlanIds.push(intakeRes.json.planId);

        const volActions = intakeRes.json.plan.actions.filter(a => a.actionType === 'volunteer_assignment' || a.action_type === 'volunteer_assignment');
        assert.ok(volActions.length >= 1, 'Kodagu response plan must propose eligible volunteers');
        assert.equal(volActions[0].details.district, 'Kodagu', 'First proposed volunteer in Kodagu Response Plan MUST be from Kodagu');
        assert.equal(intakeRes.json.plan.planStatus, 'Awaiting_Approval', 'AI must NEVER auto-dispatch volunteers');

        // Pick another eligible Virajpet/Kodagu volunteer not yet in plan and add via admin endpoint
        const alreadyInPlan = new Set(volActions.map(a => a.targetEntityId || a.target_entity_id));
        const extraKodagu = m.buckets.sameDistrict.find(v => !alreadyInPlan.has(v.volunteerId));
        assert.ok(extraKodagu, 'Should find additional eligible Kodagu volunteer to add');

        const addRes = await httpRequest(baseUrl, 'POST', `/dashboard/agent/plans/${intakeRes.json.planId}/actions/volunteers`, {
            cookie: adminCookie,
            body: { volunteerIds: [extraKodagu.volunteerId], roleLabel: 'Kodagu Rapid Support' }
        });
        assert.equal(addRes.status, 201, `Add volunteer to plan failed: ${addRes.raw}`);
        assert.equal(addRes.json.added.length, 1);
        assert.equal(addRes.json.added[0].status, 'Awaiting_Approval');
        assert.equal(addRes.json.executedAutomatically, false, 'Adding volunteer to plan must NEVER auto-dispatch');
    });

    test('4. RBAC protection on all new locality volunteer management & matching APIs', async () => {
        const protectedCalls = [
            ['GET', '/dashboard/agent/volunteers-management'],
            ['POST', '/dashboard/agent/volunteers'],
            ['POST', '/dashboard/agent/volunteers/match'],
            ['POST', '/dashboard/agent/volunteers-registry/bulk-import'],
            ['POST', '/dashboard/agent/volunteers/sync-mongo']
        ];
        for (const [method, path] of protectedCalls) {
            const anon = await httpRequest(baseUrl, method, path, { body: method === 'POST' ? {} : null });
            assert.equal(anon.status, 401, `Anonymous ${method} ${path} must return 401`);
            const vic = await httpRequest(baseUrl, method, path, { cookie: victimCookie, body: method === 'POST' ? {} : null });
            assert.equal(vic.status, 403, `Victim ${method} ${path} must return 403`);
        }
    });
});
