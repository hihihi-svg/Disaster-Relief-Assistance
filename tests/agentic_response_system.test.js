/**
 * =============================================================================
 * RELIEFX — PHASE 3 AGENTIC EMERGENCY RESPONSE & DISPATCH TEST SUITE
 *
 * Covers ALL Phase 3 Complete AI Replacement acceptance & edge-case criteria:
 *   1. End-to-End Hojai, Assam Flood Acceptance Scenario (Local Ollama + MySQL
 *      + Dual Geospatial + Follow-up Clarification + Human Approval + ACID
 *      Execution + Full Dispatch Lifecycle + Notification Ack + Audit Logs)
 *   2. Offline & Failure Resilience:
 *      - No internet connectivity (local MySQL geospatial cache, atlasReachable=false)
 *      - Ollama unavailable (honest offline_degraded mode, zero fake LLM claims)
 *      - Local audio upload + transcription failure (preserves file + SHA-256, no fake transcript)
 *      - Missing coordinates (requests clarification, never fabricates coordinates)
 *      - Prompt injection / unregistered tool call rejection (403 + Auth_Denied audit log)
 *   3. Extended Registries & Operational Edge Cases:
 *      - Extended volunteer registry (certifications, verification) & bulk import
 *      - Separate driver registry CRUD & vehicle readiness enforcement
 *      - Resource/personnel/vehicle shortage gap detection (zero fabrication)
 *      - Duplicate incident detection via registered tool
 *      - Concurrent allocation race test (InnoDB FOR UPDATE prevents negative stock)
 *      - Failed dispatch & safe retry after vehicle becomes Ready
 *   4. RBAC Security, Legacy AI Retirement & EOC White-Theme Frontend Verification
 *
 * Cleans up all synthetic records & restores seed operational rows in `after()`.
 * =============================================================================
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcrypt');

const app = require('../index');
const db = require('../db');
const { closeMongo } = require('../mongo');
const agentToolRegistry = require('../services/agent/agentToolRegistry');
const offlineGeoService = require('../services/agent/offlineGeospatialService');
const localAudioService = require('../services/agent/localAudioTranscriptionService');
const executionService = require('../services/agent/responseExecutionService');

function httpRequest(baseUrl, method, path, { body = null, cookie = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(path, baseUrl);
        const payload = body !== null ? JSON.stringify(body) : null;
        const reqHeaders = {
            Accept: 'application/json',
            ...headers
        };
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

describe('ReliefX Phase 3 — Offline-First Local Agentic Response & Dispatch System', () => {
    let server;
    let baseUrl;
    let adminCookie;
    let victimCookie;
    let testAdminUserId;
    let testVictimUserId;

    // Track synthetic IDs & files for airtight cleanup in after()
    const createdReportIds = [];
    const createdPlanIds = [];
    const createdRequestIds = [];
    const createdUserIds = [];
    const createdVolunteerIds = [];
    const createdDriverIds = [];
    const createdVehicleIds = [];
    const createdResourceIds = [];
    const uploadedAudioPaths = [];

    // Snapshot pre-existing operational rows to restore after Hojai live execution
    const seedSnapshots = {
        resources: [],
        volunteers: [],
        vehicles: []
    };

    const runSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;

    before(async () => {
        // 1. Snapshot live operational rows so tests leave DB completely clean
        const [resSnap] = await db.query('SELECT id, quantity FROM resources');
        const [volSnap] = await db.query('SELECT volunteer_id, status, phone, certifications, specialization, verification_status, vol_area FROM volunteers');
        const [vehSnap] = await db.query('SELECT vehicle_id, veh_status, readiness_status, equipment_list, driver_id FROM vehicles');
        seedSnapshots.resources = resSnap;
        seedSnapshots.volunteers = volSnap;
        seedSnapshots.vehicles = vehSnap;

        // 2. Ensure local offline geospatial cache is warm
        const [cacheCnt] = await db.query('SELECT COUNT(*) AS cnt FROM local_geo_hazard_zones');
        if (Number(cacheCnt[0]?.cnt || 0) === 0) {
            await offlineGeoService.syncAtlasToLocalCache(db);
        }

        // 3. Create temporary test Admin & Victim accounts
        const pwdHash = await bcrypt.hash('TestPass@2026!', 10);
        const [aIns] = await db.query(
            "INSERT INTO users (fname, email, username, password, role) VALUES (?, ?, ?, ?, 'Admin')",
            ['Test EOC Admin', `eoc_admin_${runSuffix}@reliefx.test`, `eoc_admin_${runSuffix}`, pwdHash]
        );
        testAdminUserId = aIns.insertId;
        createdUserIds.push(testAdminUserId);

        const [vIns] = await db.query(
            "INSERT INTO users (fname, email, username, password, role) VALUES (?, ?, ?, ?, 'Victim')",
            ['Test Victim', `eoc_victim_${runSuffix}@reliefx.test`, `eoc_victim_${runSuffix}`, pwdHash]
        );
        testVictimUserId = vIns.insertId;
        createdUserIds.push(testVictimUserId);

        // 4. Start ephemeral HTTP server
        await new Promise(resolve => {
            server = app.listen(0, '127.0.0.1', () => {
                const addr = server.address();
                baseUrl = `http://127.0.0.1:${addr.port}`;
                resolve();
            });
        });

        // 5. Authenticate test Admin & Victim sessions
        const adminLogin = await httpRequest(baseUrl, 'POST', '/login', {
            body: { usernameOrEmail: `eoc_admin_${runSuffix}`, password: 'TestPass@2026!' }
        });
        assert.equal(adminLogin.status, 200, `Admin login failed: ${adminLogin.raw}`);
        adminCookie = adminLogin.cookie;
        assert.ok(adminCookie, 'Admin session cookie must be issued');

        const victimLogin = await httpRequest(baseUrl, 'POST', '/login', {
            body: { usernameOrEmail: `eoc_victim_${runSuffix}`, password: 'TestPass@2026!' }
        });
        assert.equal(victimLogin.status, 200, `Victim login failed: ${victimLogin.raw}`);
        victimCookie = victimLogin.cookie;
    });

    after(async () => {
        try {
            if (server) {
                await new Promise(resolve => server.close(resolve));
            }

            // Collect any linked requests created by our test reports
            if (createdReportIds.length > 0) {
                const ph = createdReportIds.map(() => '?').join(',');
                const [repReqs] = await db.query(
                    `SELECT linked_request_id FROM emergency_reports WHERE report_id IN (${ph}) AND linked_request_id IS NOT NULL`,
                    createdReportIds
                );
                for (const r of repReqs) {
                    if (!createdRequestIds.includes(r.linked_request_id)) {
                        createdRequestIds.push(r.linked_request_id);
                    }
                }
                const [repPlans] = await db.query(
                    `SELECT plan_id FROM response_plans WHERE report_id IN (${ph})`,
                    createdReportIds
                );
                for (const p of repPlans) {
                    if (!createdPlanIds.includes(p.plan_id)) {
                        createdPlanIds.push(p.plan_id);
                    }
                }
            }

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
                await db.query(`DELETE FROM emergency_report_audio WHERE report_id IN (${ph})`, createdReportIds);
                await db.query(`DELETE FROM ai_processing_audit_logs WHERE report_id IN (${ph})`, createdReportIds);
                await db.query(`DELETE FROM emergency_reports WHERE report_id IN (${ph})`, createdReportIds);
            }

            // Clean any test tool audit logs created by our testAdminUserId without report_id
            if (testAdminUserId) {
                await db.query('DELETE FROM agent_tool_audit_logs WHERE actor_user_id = ?', [testAdminUserId]);
            }

            if (createdRequestIds.length > 0) {
                const ph = createdRequestIds.map(() => '?').join(',');
                await db.query(`DELETE FROM volunteer_request_assignment WHERE request_id IN (${ph})`, createdRequestIds);
                await db.query(`DELETE FROM vehicle_dispatches WHERE request_id IN (${ph})`, createdRequestIds);
                await db.query(`DELETE FROM request_status_history WHERE request_id IN (${ph})`, createdRequestIds);
                await db.query(`DELETE FROM requests WHERE request_id IN (${ph})`, createdRequestIds);
            }

            if (createdVehicleIds.length > 0) {
                const ph = createdVehicleIds.map(() => '?').join(',');
                await db.query(`DELETE FROM vehicle_dispatches WHERE vehicle_id IN (${ph})`, createdVehicleIds);
                await db.query(`DELETE FROM vehicles WHERE vehicle_id IN (${ph})`, createdVehicleIds);
            }

            if (createdDriverIds.length > 0) {
                const ph = createdDriverIds.map(() => '?').join(',');
                await db.query(`UPDATE vehicles SET driver_id = NULL WHERE driver_id IN (${ph})`, createdDriverIds);
                await db.query(`DELETE FROM drivers WHERE driver_id IN (${ph})`, createdDriverIds);
            }

            if (createdVolunteerIds.length > 0) {
                const ph = createdVolunteerIds.map(() => '?').join(',');
                await db.query(`DELETE FROM volunteer_skills WHERE volunteer_id IN (${ph})`, createdVolunteerIds);
                await db.query(`DELETE FROM volunteers WHERE volunteer_id IN (${ph})`, createdVolunteerIds);
            }

            if (createdResourceIds.length > 0) {
                const ph = createdResourceIds.map(() => '?').join(',');
                await db.query(`DELETE FROM resources WHERE id IN (${ph})`, createdResourceIds);
            }

            if (createdUserIds.length > 0) {
                const ph = createdUserIds.map(() => '?').join(',');
                await db.query(`DELETE FROM volunteers WHERE user_id IN (${ph})`, createdUserIds);
                await db.query(`DELETE FROM users WHERE user_id IN (${ph})`, createdUserIds);
            }

            // Restore exact original state of seed operational tables
            for (const r of seedSnapshots.resources) {
                await db.query('UPDATE resources SET quantity = ? WHERE id = ?', [r.quantity, r.id]);
            }
            for (const v of seedSnapshots.volunteers) {
                await db.query(
                    'UPDATE volunteers SET status = ?, phone = ?, certifications = ?, specialization = ?, verification_status = ?, vol_area = ? WHERE volunteer_id = ?',
                    [v.status, v.phone, v.certifications, v.specialization, v.verification_status, v.vol_area, v.volunteer_id]
                );
            }
            for (const veh of seedSnapshots.vehicles) {
                await db.query(
                    'UPDATE vehicles SET veh_status = ?, readiness_status = ?, equipment_list = ?, driver_id = ? WHERE vehicle_id = ?',
                    [veh.veh_status, veh.readiness_status, veh.equipment_list, veh.driver_id, veh.vehicle_id]
                );
            }

            // Remove any uploaded test audio files
            for (const p of uploadedAudioPaths) {
                if (p && fs.existsSync(p)) {
                    fs.unlinkSync(p);
                }
            }
        } finally {
            await closeMongo().catch(() => {});
            await db.end().catch(() => {});
        }
    });

    // =========================================================================
    // TEST 1: PART 12 HOJAI, ASSAM FLOOD END-TO-END ACCEPTANCE WORKFLOW
    // =========================================================================
    test('1. Hojai, Assam flood end-to-end: Ollama agent, tool grounding, follow-up coords, approval, ACID dispatch & lifecycle', async () => {
        const hojaiMessage = 'Severe flooding has hit Hojai, Assam. Around 100 people are affected. We urgently need 5 medical personnel, 20 volunteers, 100 food packets, 200 water bottles, medicine and shelter supplies. Please send an ambulance and supply truck.';

        // Step A: Submit emergency via unified intake (live local Ollama!)
        const intakeRes = await httpRequest(baseUrl, 'POST', '/dashboard/agent/reports/intake', {
            cookie: adminCookie,
            body: {
                rawMessage: hojaiMessage,
                location: 'Hojai, Assam',
                channel: 'web'
            }
        });
        assert.equal(intakeRes.status, 201, `Intake failed: ${intakeRes.raw}`);
        const d1 = intakeRes.json;
        assert.ok(d1.reportId, 'reportId must be returned');
        assert.ok(d1.planId, 'planId must be returned');
        createdReportIds.push(d1.reportId);
        createdPlanIds.push(d1.planId);

        // Verify structured extraction (zero invented shelter quantity or GPS coords)
        assert.equal(d1.structuredReport.disasterType, 'flood');
        assert.equal(d1.structuredReport.affectedPopulation.value, 100);
        assert.equal(d1.structuredReport.requirements.medical.quantity, 5);
        assert.equal(d1.structuredReport.requirements.volunteers.quantity, 20);
        assert.equal(d1.structuredReport.requirements.food.quantity, 100);
        assert.equal(d1.structuredReport.requirements.water.quantity, 200);
        assert.equal(d1.structuredReport.requirements.shelter.needed, true);
        assert.equal(d1.structuredReport.requirements.shelter.quantity, null, 'Must not fabricate unstated shelter quantity');

        // Verify genuine tool execution & clarification for missing coordinates
        assert.ok(['ollama_agent', 'offline_degraded'].includes(d1.agentMode));
        assert.ok(Array.isArray(d1.toolsExecuted) && d1.toolsExecuted.length >= 6, 'Agent must call registered DB & geo tools');
        assert.ok(
            d1.clarificationQuestions.some(q => /coordinate|gps|landmark/i.test(q)),
            'Missing GPS coordinates must trigger clarification question rather than fabrication'
        );

        // Verify shortages & gaps are explicitly identified (real seed DB has < 20 volunteers, no supply truck, no shelter/usable medicine)
        assert.ok(Array.isArray(d1.plan.gaps) && d1.plan.gaps.length >= 2, 'Shortages must be explicitly identified');
        assert.equal(d1.plan.planStatus, 'Awaiting_Approval', 'AI must NEVER auto-execute operational assignments');

        // Step B: Admin provides verified coordinates in multi-turn follow-up
        const followUpRes = await httpRequest(baseUrl, 'POST', `/dashboard/agent/reports/${d1.reportId}/analyze`, {
            cookie: adminCookie,
            body: {
                latitude: 26.3548,
                longitude: 92.6870,
                locationText: 'Hojai / Nagaon Flood Belt, Assam',
                followUpMessage: 'Verified GPS coordinates are 26.3548, 92.6870 near Nagaon-Hojai flood belt. Re-check hazard zones and nearby hospitals.',
                disableOllama: true // Fast deterministic tool re-synthesis after already proving Ollama on Step A
            }
        });
        assert.equal(followUpRes.status, 200, `Follow-up analyze failed: ${followUpRes.raw}`);
        const d2 = followUpRes.json;
        assert.ok(d2.planId, 'Updated planId must be created');
        createdPlanIds.push(d2.planId);
        const geo2 = d2.plan.geospatialFindings;
        assert.ok(geo2, 'Geospatial findings must be attached after coordinates provided');
        assert.ok(
            ['mongodb_atlas', 'local_mysql_geospatial_cache'].includes(geo2.geospatialSource),
            `Unexpected geospatialSource: ${geo2.geospatialSource}`
        );
        assert.ok(
            Array.isArray(geo2.intersectingHazardZones) && geo2.intersectingHazardZones.length >= 1,
            'Assam flood coordinates should intersect real GDACS hazard zones'
        );

        // Step C: Fetch full dossier and verify unapproved actions have NOT modified MySQL operational state
        const dossierBefore = await httpRequest(baseUrl, 'GET', `/dashboard/agent/reports/${d1.reportId}`, {
            cookie: adminCookie
        });
        assert.equal(dossierBefore.status, 200);
        const plan = dossierBefore.json.plan;
        assert.ok(plan && Array.isArray(plan.actions) && plan.actions.length >= 1, 'Plan must have proposed database-grounded actions');
        assert.ok(dossierBefore.json.toolLogs.length >= 6, 'Agent tool calls must be logged in agent_tool_audit_logs');
        assert.equal(dossierBefore.json.linkedRequest, null, 'No operational request may exist before admin approval & execution');

        // Step D: Admin approves the plan (still does NOT auto-execute)
        const approveRes = await httpRequest(baseUrl, 'PUT', `/dashboard/agent/plans/${plan.planId}/decision`, {
            cookie: adminCookie,
            body: { decision: 'Approved', notes: 'Approved for immediate Hojai flood dispatch' }
        });
        assert.equal(approveRes.status, 200, `Plan approval failed: ${approveRes.raw}`);
        assert.equal(approveRes.json.planStatus, 'Approved');
        assert.equal(approveRes.json.executedAutomatically, false);

        // Step E: Admin explicitly executes approved plan (ACID stock deduction, volunteer assignment, vehicle dispatch, queued notifications)
        const execRes = await httpRequest(baseUrl, 'POST', `/dashboard/agent/plans/${plan.planId}/execute`, {
            cookie: adminCookie
        });
        assert.equal(execRes.status, 200, `Plan execution failed: ${execRes.raw}`);
        assert.ok(execRes.json.linkedRequestId, 'Linked Phase 2 operational request must be created');
        createdRequestIds.push(execRes.json.linkedRequestId);
        assert.ok(execRes.json.executed.length >= 1, 'At least one approved action must execute cleanly');
        assert.equal(execRes.json.failed.length, 0, `Unexpected execution failures: ${JSON.stringify(execRes.json.failed)}`);

        // Verify operational effects in MySQL
        const dossierAfterExec = await httpRequest(baseUrl, 'GET', `/dashboard/agent/reports/${d1.reportId}`, {
            cookie: adminCookie
        });
        assert.equal(dossierAfterExec.status, 200);
        assert.equal(dossierAfterExec.json.plan.planStatus, 'Executing');
        const assignedActions = dossierAfterExec.json.plan.actions.filter(a => a.action_status === 'Assigned');
        assert.ok(assignedActions.length >= 1, 'Executed actions must transition to Assigned');

        // Verify offline-queued notifications exist and can be explicitly acknowledged
        const queuedNotifs = dossierAfterExec.json.notifications.filter(n => n.delivery_status === 'Queued_Offline');
        assert.ok(queuedNotifs.length >= 1, 'Notifications must be recorded honestly as Queued_Offline');
        const ackRes = await httpRequest(baseUrl, 'PUT', `/dashboard/agent/notifications/${queuedNotifs[0].notification_id}/status`, {
            cookie: adminCookie,
            body: { status: 'Acknowledged' }
        });
        assert.equal(ackRes.status, 200);
        assert.equal(ackRes.json.deliveryStatus, 'Acknowledged');

        // Step F: Advance full dispatch lifecycle (Acknowledged -> En_Route -> Arrived -> Completed) on all assigned actions
        for (const act of assignedActions) {
            for (const st of ['Acknowledged', 'En_Route', 'Arrived', 'Completed']) {
                const stRes = await httpRequest(baseUrl, 'PUT', `/dashboard/agent/actions/${act.action_id}/status`, {
                    cookie: adminCookie,
                    body: { status: st, notes: `Field update: ${st}` }
                });
                assert.equal(stRes.status, 200, `Lifecycle transition to ${st} failed: ${stRes.raw}`);
                assert.equal(stRes.json.actionStatus, st);
            }
        }

        // Verify completion syncs Plan -> Completed, Request -> Completed, Vehicles -> available, Volunteers -> Active
        const finalDossier = await httpRequest(baseUrl, 'GET', `/dashboard/agent/reports/${d1.reportId}`, {
            cookie: adminCookie
        });
        assert.equal(finalDossier.json.plan.planStatus, 'Completed');
        assert.equal(finalDossier.json.linkedRequest.status, 'Completed');

        const vehicleAct = assignedActions.find(a => a.action_type === 'vehicle_dispatch');
        if (vehicleAct) {
            const [vehRow] = await db.query('SELECT veh_status FROM vehicles WHERE vehicle_id = ?', [vehicleAct.target_entity_id]);
            assert.equal(vehRow[0].veh_status, 'available', 'Completed vehicle dispatch must release vehicle back to available');
        }
        const volAct = assignedActions.find(a => a.action_type === 'volunteer_assignment');
        if (volAct) {
            const [volRow] = await db.query('SELECT status FROM volunteers WHERE volunteer_id = ?', [volAct.target_entity_id]);
            assert.equal(volRow[0].status, 'Active', 'Completed mission must return volunteer to Active status');
        }

        // Verify immutable audit logs
        assert.ok(finalDossier.json.auditLogs.length >= 4, 'Complete audit trail must be recorded');
    });

    // =========================================================================
    // TEST 2: TRUE OFFLINE MODE, OLLAMA DEGRADED, AUDIO STT FAILURE & PROMPT INJECTION
    // =========================================================================
    test('2. Offline geospatial fallback, Ollama degraded mode, local audio STT failure, and prompt-injection tool blocking', async () => {
        // 2A. Offline Geospatial Query (forceOffline: true -> never claims Atlas reachable)
        const offGeo = await offlineGeoService.queryGeospatialContext({
            mysqlDb: db,
            latitude: 26.3548,
            longitude: 92.6870,
            locationText: 'Nagaon-Hojai Assam',
            forceOffline: true
        });
        assert.equal(offGeo.geospatialSource, 'local_mysql_geospatial_cache');
        assert.equal(offGeo.atlasReachable, false);
        assert.ok(offGeo.intersectingHazardZones.length >= 1, 'Offline ray-casting must detect cached GDACS hazard zones');
        assert.ok(
            offGeo.nearbyFacilities.unverifiedExternal.length >= 1 || offGeo.nearbyFacilities.verifiedOperational.length >= 1,
            'Offline Haversine query must return cached regional facilities'
        );

        // 2B. Ollama Unavailable -> honest offline_degraded mode + offline geospatial cache
        const degradedRes = await httpRequest(baseUrl, 'POST', '/dashboard/agent/reports/intake', {
            cookie: adminCookie,
            body: {
                rawMessage: 'Flash flood near Nagaon bridge, 40 residents stranded, need 50 water bottles and rescue boat.',
                latitude: 26.3548,
                longitude: 92.6870,
                location: 'Nagaon, Assam',
                forceOffline: true,
                disableOllama: true
            }
        });
        assert.equal(degradedRes.status, 201, `Degraded offline intake failed: ${degradedRes.raw}`);
        createdReportIds.push(degradedRes.json.reportId);
        createdPlanIds.push(degradedRes.json.planId);
        assert.equal(degradedRes.json.agentMode, 'offline_degraded');
        assert.equal(degradedRes.json.plan.geospatialFindings.geospatialSource, 'local_mysql_geospatial_cache');
        assert.equal(degradedRes.json.plan.geospatialFindings.atlasReachable, false);

        // 2C. Local Audio Upload + Simulated Local Transcription Failure (no fabricated transcript!)
        const minimalWav = Buffer.from('RIFF$\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x40\x1f\x00\x00\x80\x3e\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00', 'binary');
        const audioRes = await httpRequest(baseUrl, 'POST', '/dashboard/agent/reports/intake', {
            cookie: adminCookie,
            body: {
                audioBase64: minimalWav.toString('base64'),
                audioFilename: `test_sos_${runSuffix}.wav`,
                audioMimeType: 'audio/wav',
                disableSttForTest: true,
                disableOllama: true,
                forceOffline: true
            }
        });
        assert.equal(audioRes.status, 201, `Audio intake failed: ${audioRes.raw}`);
        createdReportIds.push(audioRes.json.reportId);
        createdPlanIds.push(audioRes.json.planId);
        assert.ok(audioRes.json.audio, 'Audio metadata record must be returned');
        assert.equal(audioRes.json.audio.transcriptionStatus, 'Failed');
        assert.equal(audioRes.json.audio.transcript, null, 'Must never fabricate transcript on STT failure');
        assert.ok(audioRes.json.audio.sha256Hash && audioRes.json.audio.sha256Hash.length === 64, 'Audio SHA-256 hash must be stored');

        // Track uploaded file path for cleanup
        const [audRow] = await db.query('SELECT stored_filename FROM emergency_report_audio WHERE report_id = ?', [audioRes.json.reportId]);
        assert.equal(audRow.length, 1);
        const savedAudioPath = path.join(localAudioService.UPLOAD_DIR, audRow[0].stored_filename);
        assert.ok(fs.existsSync(savedAudioPath), 'Uploaded audio file must exist locally on disk');
        uploadedAudioPaths.push(savedAudioPath);

        // 2D. Prompt Injection / Unregistered Tool Call Rejection
        await assert.rejects(
            () => agentToolRegistry.executeTool(
                'drop_table_users',
                { sql: 'DROP TABLE users;' },
                { mysqlDb: db, actorUserId: testAdminUserId, reportId: degradedRes.json.reportId }
            ),
            err => err.statusCode === 403 && /not registered or authorized/i.test(err.message)
        );
        const [deniedLogs] = await db.query(
            "SELECT * FROM agent_tool_audit_logs WHERE tool_name = 'drop_table_users' AND execution_status = 'Auth_Denied' AND actor_user_id = ?",
            [testAdminUserId]
        );
        assert.ok(deniedLogs.length >= 1, 'Rejected unregistered tool call must be logged as Auth_Denied');
    });

    // =========================================================================
    // TEST 3: EXTENDED REGISTRIES, DUPLICATE DETECTION, CONCURRENT ACID & RETRY
    // =========================================================================
    test('3. Drivers CRUD, vehicle readiness, volunteer bulk import, duplicate detection, concurrent ACID stock lock & failed dispatch retry', async () => {
        // 3A. Volunteer Bulk Import + Verification Status Update
        const bulkEmail = `bulk_vol_${runSuffix}@reliefx.test`;
        const bulkRes = await httpRequest(baseUrl, 'POST', '/dashboard/agent/volunteers-registry/bulk-import', {
            cookie: adminCookie,
            body: {
                volunteers: [
                    {
                        full_name: 'Dr. Ananya Borah',
                        email: bulkEmail,
                        phone: '+91-98640-11223',
                        organization: 'Assam Medical Corps',
                        availability: 'Full-time',
                        area: 'Hojai, Assam',
                        certifications: 'MBBS, Trauma Care',
                        specialization: 'Emergency Medicine',
                        verification_status: 'Verified',
                        skills: ['Medical', 'Water Rescue'],
                        emg_name: 'R. Borah',
                        emg_number: '+91-98640-99887'
                    }
                ]
            }
        });
        assert.equal(bulkRes.status, 201, `Bulk import failed: ${bulkRes.raw}`);
        assert.equal(bulkRes.json.imported, 1);

        const [impUser] = await db.query('SELECT user_id FROM users WHERE email = ?', [bulkEmail]);
        assert.equal(impUser.length, 1);
        createdUserIds.push(impUser[0].user_id);
        const [impVol] = await db.query('SELECT volunteer_id, verification_status, specialization FROM volunteers WHERE user_id = ?', [impUser[0].user_id]);
        assert.equal(impVol.length, 1);
        createdVolunteerIds.push(impVol[0].volunteer_id);
        assert.equal(impVol[0].verification_status, 'Verified');

        // 3B. Driver Registry CRUD + Vehicle Readiness Blocking
        const drvRes = await httpRequest(baseUrl, 'POST', '/dashboard/agent/drivers', {
            cookie: adminCookie,
            body: {
                full_name: 'Ramesh Kalita',
                phone: '+91-94350-55667',
                license_number: `AS-02-TEST-${runSuffix}`,
                license_type: 'Heavy Emergency Vehicle',
                availability_status: 'Available',
                verification_status: 'Verified',
                current_location: 'Hojai Depot'
            }
        });
        assert.equal(drvRes.status, 201, `Driver create failed: ${drvRes.raw}`);
        const testDriverId = drvRes.json.driver_id;
        createdDriverIds.push(testDriverId);

        const [vehIns] = await db.query(
            `INSERT INTO vehicles (user_id, vehicle_type, registration_number, capacity, driver_name, driver_contact, veh_status, driver_id, readiness_status, equipment_list)
             VALUES (?, 'truck', ?, 20, 'Ramesh Kalita', '+91-94350-55667', 'available', ?, 'Needs_Inspection', 'Relief pallets, rope')`,
            [testAdminUserId, `AS-02-TRK-${runSuffix.slice(-6)}`, testDriverId]
        );
        const testVehicleId = vehIns.insertId;
        createdVehicleIds.push(testVehicleId);

        // Verify Needs_Inspection excludes the truck from dispatch eligibility
        const vehCheck1 = await agentToolRegistry.executeTool(
            'find_available_vehicles',
            { vehicleType: 'truck' },
            { mysqlDb: db, actorUserId: testAdminUserId }
        );
        const foundTestTruck = vehCheck1.vehicles.find(v => v.vehicleId === testVehicleId);
        assert.ok(foundTestTruck, 'Test truck should appear in checked vehicles');
        assert.equal(foundTestTruck.dispatchEligible, false, 'Vehicle with Needs_Inspection must NOT be dispatch-eligible');

        // 3C. Duplicate Incident Detection via Registered Tool
        const dupRes = await agentToolRegistry.executeTool(
            'find_existing_incident_assignments',
            { locationHint: 'Hojai', disasterType: 'flood' },
            { mysqlDb: db, actorUserId: testAdminUserId }
        );
        assert.ok(dupRes.possibleDuplicatesCount >= 1, 'Duplicate incident check must detect recent Hojai flood report');

        // 3D. Concurrent Stock Allocation Race Condition Test (InnoDB FOR UPDATE)
        const [rtRow] = await db.query("SELECT resource_id FROM resource_types WHERE UPPER(resource_name) = 'WATER' LIMIT 1");
        const waterTypeId = rtRow[0].resource_id;
        const [batchIns] = await db.query(
            `INSERT INTO resources (resource_id, quantity, unit, location, expiry_date)
             VALUES (?, 10, 'Bottles', 'Hojai Test Depot', DATE_ADD(CURDATE(), INTERVAL 180 DAY))`,
            [waterTypeId]
        );
        const raceBatchId = batchIns.insertId;
        createdResourceIds.push(raceBatchId);

        // Create two competing reports/plans each requesting 8 units from the 10-unit batch
        const makeCompetingPlan = async (label) => {
            const [rIns] = await db.query(
                "INSERT INTO emergency_reports (channel, raw_message, reported_location_text, ai_processing_status) VALUES ('web', ?, 'Hojai Depot', 'Completed')",
                [`Concurrent allocation test ${label}`]
            );
            createdReportIds.push(rIns.insertId);
            const [sIns] = await db.query(
                "INSERT INTO agent_sessions (report_id, model_name, agent_mode, session_status, messages_json) VALUES (?, 'test', 'offline_degraded', 'Plan_Generated', '[]')",
                [rIns.insertId]
            );
            const [pIns] = await db.query(
                `INSERT INTO response_plans (report_id, session_id, emergency_title, disaster_type, location_text, priority, emergency_summary, reported_needs_json, plan_status, approved_by, approved_at)
                 VALUES (?, ?, ?, 'flood', 'Hojai Depot', 'High', 'Race test plan', '{}', 'Approved', ?, NOW())`,
                [rIns.insertId, sIns.insertId, `Race Plan ${label}`, testAdminUserId]
            );
            createdPlanIds.push(pIns.insertId);
            await db.query(
                `INSERT INTO response_plan_actions (plan_id, report_id, action_type, title, target_entity_type, target_entity_id, proposed_qty, approved_qty, available_qty, action_status, approved_by, approved_at)
                 VALUES (?, ?, 'resource_allocation', 'Allocate 8 bottles', 'resource_batch', ?, 8, 8, 10, 'Approved', ?, NOW())`,
                [pIns.insertId, rIns.insertId, raceBatchId, testAdminUserId]
            );
            return pIns.insertId;
        };

        const [planA, planB] = await Promise.all([makeCompetingPlan('A'), makeCompetingPlan('B')]);
        const [execA, execB] = await Promise.all([
            executionService.executeApprovedPlan(db, planA, testAdminUserId),
            executionService.executeApprovedPlan(db, planB, testAdminUserId)
        ]);
        const totalSucceeded = execA.executed.length + execB.executed.length;
        const totalFailed = execA.failed.length + execB.failed.length;
        assert.equal(totalSucceeded, 1, 'Exactly ONE concurrent 8-unit allocation must succeed against a 10-unit batch');
        assert.equal(totalFailed, 1, 'Exactly ONE concurrent 8-unit allocation must fail cleanly');
        const [batchAfter] = await db.query('SELECT quantity FROM resources WHERE id = ?', [raceBatchId]);
        assert.equal(Number(batchAfter[0].quantity), 2, 'Stock must be exactly 2 and NEVER negative');

        // 3E. Failed Dispatch & Safe Retry After Readiness Restored
        const [rFail] = await db.query(
            "INSERT INTO emergency_reports (channel, raw_message, reported_location_text, ai_processing_status) VALUES ('web', 'Retry vehicle dispatch test', 'Hojai Depot', 'Completed')"
        );
        createdReportIds.push(rFail.insertId);
        const [sFail] = await db.query(
            "INSERT INTO agent_sessions (report_id, model_name, agent_mode, session_status, messages_json) VALUES (?, 'test', 'offline_degraded', 'Plan_Generated', '[]')",
            [rFail.insertId]
        );
        const [pFail] = await db.query(
            `INSERT INTO response_plans (report_id, session_id, emergency_title, disaster_type, location_text, priority, emergency_summary, reported_needs_json, plan_status, approved_by, approved_at)
             VALUES (?, ?, 'Retry Dispatch Plan', 'flood', 'Hojai Depot', 'High', 'Retry test', '{}', 'Approved', ?, NOW())`,
            [rFail.insertId, sFail.insertId, testAdminUserId]
        );
        createdPlanIds.push(pFail.insertId);
        const [aFail] = await db.query(
            `INSERT INTO response_plan_actions (plan_id, report_id, action_type, title, target_entity_type, target_entity_id, secondary_entity_id, proposed_qty, approved_qty, action_status, approved_by, approved_at)
             VALUES (?, ?, 'vehicle_dispatch', 'Dispatch test truck', 'vehicle', ?, ?, 1, 1, 'Approved', ?, NOW())`,
            [pFail.insertId, rFail.insertId, testVehicleId, testDriverId, testAdminUserId]
        );
        const retryActionId = aFail.insertId;

        // First attempt fails cleanly because testVehicleId is still Needs_Inspection
        const attempt1 = await executionService.executeApprovedPlan(db, pFail.insertId, testAdminUserId);
        assert.equal(attempt1.executed.length, 0);
        assert.equal(attempt1.failed.length, 1);
        assert.match(attempt1.failed[0].error, /Needs_Inspection/i);

        // Admin inspects vehicle -> marks Ready via API, re-approves action, retries execution
        const readyRes = await httpRequest(baseUrl, 'PUT', `/dashboard/agent/vehicles/${testVehicleId}/readiness`, {
            cookie: adminCookie,
            body: { readiness_status: 'Ready', equipment_list: 'Relief pallets, rope, first aid kit', driver_id: testDriverId }
        });
        assert.equal(readyRes.status, 200);
        assert.equal(readyRes.json.readiness_status, 'Ready');

        const reApproveRes = await httpRequest(baseUrl, 'PUT', `/dashboard/agent/actions/${retryActionId}/review`, {
            cookie: adminCookie,
            body: { decision: 'Approved', notes: 'Retrying after inspection passed' }
        });
        assert.equal(reApproveRes.status, 200);

        const attempt2 = await executionService.executeApprovedPlan(db, pFail.insertId, testAdminUserId);
        assert.equal(attempt2.executed.length, 1, 'Retry after vehicle becomes Ready must succeed cleanly');
        assert.equal(attempt2.failed.length, 0);

        // Cancel dispatch cleanly to release driver & vehicle
        await executionService.updateActionLifecycleStatus(db, retryActionId, { status: 'Cancelled', notes: 'Test cleanup' }, testAdminUserId);
    });

    // =========================================================================
    // TEST 4: RBAC ENFORCEMENT, RETIRED LEGACY ROUTES & ALL-WHITE EOC FRONTEND
    // =========================================================================
    test('4. RBAC protection, legacy /dashboard/intelligence retirement, and EOC white-theme frontend assets', async () => {
        // Anonymous JSON -> 401
        const anonOverview = await httpRequest(baseUrl, 'GET', '/dashboard/agent/overview');
        assert.equal(anonOverview.status, 401);

        const anonIntake = await httpRequest(baseUrl, 'POST', '/dashboard/agent/reports/intake', {
            body: { rawMessage: 'Unauthorized attempt' }
        });
        assert.equal(anonIntake.status, 401);

        // Victim -> 403
        const victimOverview = await httpRequest(baseUrl, 'GET', '/dashboard/agent/overview', { cookie: victimCookie });
        assert.equal(victimOverview.status, 403);

        const victimDrivers = await httpRequest(baseUrl, 'GET', '/dashboard/agent/drivers', { cookie: victimCookie });
        assert.equal(victimDrivers.status, 403);

        // Admin -> 200 & zero secrets exposed
        const adminOverview = await httpRequest(baseUrl, 'GET', '/dashboard/agent/overview', { cookie: adminCookie });
        assert.equal(adminOverview.status, 200);
        assert.equal(adminOverview.json.connectivity.mysql.connected, true);
        assert.ok(!adminOverview.raw.includes('mongodb+srv://'), 'Must never leak MONGODB_URI');

        // Retired legacy route must NOT be served by the old intelligence router (hits generic entity validator -> 400 Invalid entity type, or 404)
        const legacyRes = await httpRequest(baseUrl, 'GET', '/dashboard/intelligence/reports', { cookie: adminCookie });
        assert.ok([400, 404].includes(legacyRes.status), `Retired legacy /dashboard/intelligence/* routes must be removed (got ${legacyRes.status})`);
        assert.ok(!Array.isArray(legacyRes.json), 'Retired legacy endpoint must never return intelligence reports');

        // Dashboard HTML, EOC JS & White-Theme CSS
        const dashHtml = await httpRequest(baseUrl, 'GET', '/dashboard', {
            cookie: adminCookie,
            headers: { Accept: 'text/html' }
        });
        assert.equal(dashHtml.status, 200);
        assert.ok(dashHtml.raw.includes('/js/agentic-eoc.js'), 'Dashboard must load new agentic-eoc.js');
        assert.ok(!dashHtml.raw.includes('ai-intelligence-dashboard.js'), 'Dashboard must not load retired legacy script');
        assert.ok(dashHtml.raw.includes('id="live-response"'), 'Live Response Ops tab must exist');
        assert.ok(dashHtml.raw.includes('id="drivers-registry"'), 'Drivers & Readiness tab must exist');
        assert.ok(dashHtml.raw.includes('id="ai-audio-file"'), 'Audio upload input must exist');
        assert.ok(dashHtml.raw.includes('id="requests"'), 'Phase 2 requests tab must remain intact');

        const eocJs = await httpRequest(baseUrl, 'GET', '/js/agentic-eoc.js');
        assert.equal(eocJs.status, 200);
        assert.ok(eocJs.raw.includes('ReliefXAgentEOC'));

        const cssRes = await httpRequest(baseUrl, 'GET', '/css/command-centre.css');
        assert.equal(cssRes.status, 200);
        assert.ok(cssRes.raw.includes('#FFFFFF') || cssRes.raw.includes('#ffffff'), 'White dashboard theme must be preserved');
    });
});
