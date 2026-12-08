/**
 * =============================================================================
 * RELIEFX — EMERGENCY LOCATION & COORDINATE EXTRACTION TEST SUITE
 *
 * Covers:
 *   1. Direct coordinate extraction from emergency descriptions (labeled lat/lon,
 *      reversed lon/lat, compass N/S/E/W, DMS, GPS/parenthesized decimal pairs)
 *      with zero false positives on supply quantities
 *   2. Strict range validation (rejects lat outside [-90,90], lon outside [-180,180],
 *      Null Island (0,0)) & anti-hallucination guard for LLM-proposed coordinates
 *   3. Named location geocoding when coordinates are absent (OSM Nominatim),
 *      ambiguous match rejection, offline/error fallback (NEVER inventing coords)
 *   4. End-to-end agent + MongoDB geospatial pipeline integration preserving
 *      original `emergency_reports` untouched and flagging admin confirmation
 * =============================================================================
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const bcrypt = require('bcrypt');

const app = require('../index');
const db = require('../db');
const { closeMongo } = require('../mongo');
const locSvc = require('../services/agent/locationExtractionService');
const agentEngine = require('../services/agent/emergencyResponseAgent');

function httpRequest(baseUrl, method, path, { body = null, cookie = null } = {}) {
    return new Promise((resolve, reject) => {
        const url = new URL(path, baseUrl);
        const payload = body !== null ? JSON.stringify(body) : null;
        const headers = { Accept: 'application/json' };
        if (payload !== null) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }
        if (cookie) headers.Cookie = cookie;

        const req = http.request(url, { method, headers }, res => {
            let raw = '';
            res.on('data', c => { raw += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(raw); } catch (_) {}
                const setCookie = res.headers['set-cookie']
                    ? res.headers['set-cookie'].map(c => c.split(';')[0]).join('; ')
                    : null;
                resolve({ status: res.statusCode, cookie: setCookie, raw, json });
            });
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
    });
}

describe('ReliefX — Emergency Coordinate Extraction & Geocoding Resolution', () => {
    let server;
    let baseUrl;
    let adminCookie;
    let testAdminUserId;

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const createdReportIds = [];
    const createdPlanIds = [];
    const createdUserIds = [];

    before(async () => {
        locSvc.clearGeocodeCache();
        const pwdHash = await bcrypt.hash('GeoExt@2026!', 10);
        const [uIns] = await db.query(
            "INSERT INTO users (fname, email, username, password, role) VALUES (?, ?, ?, ?, 'Admin')",
            ['Geo Extract Admin', `geo_ext_${suffix}@reliefx.test`, `geo_ext_${suffix}`, pwdHash]
        );
        testAdminUserId = uIns.insertId;
        createdUserIds.push(testAdminUserId);

        await new Promise(resolve => {
            server = app.listen(0, '127.0.0.1', () => {
                baseUrl = `http://127.0.0.1:${server.address().port}`;
                resolve();
            });
        });

        const login = await httpRequest(baseUrl, 'POST', '/login', {
            body: { usernameOrEmail: `geo_ext_${suffix}`, password: 'GeoExt@2026!' }
        });
        assert.equal(login.status, 200);
        adminCookie = login.cookie;
    });

    after(async () => {
        try {
            if (server) await new Promise(resolve => server.close(resolve));
            if (createdReportIds.length > 0) {
                const ph = createdReportIds.map(() => '?').join(',');
                const [plans] = await db.query(`SELECT plan_id FROM response_plans WHERE report_id IN (${ph})`, createdReportIds);
                for (const p of plans) {
                    if (!createdPlanIds.includes(p.plan_id)) createdPlanIds.push(p.plan_id);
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
                await db.query(`DELETE FROM ai_processing_audit_logs WHERE report_id IN (${ph})`, createdReportIds);
                await db.query(`DELETE FROM emergency_reports WHERE report_id IN (${ph})`, createdReportIds);
            }
            if (testAdminUserId) {
                await db.query('DELETE FROM agent_tool_audit_logs WHERE actor_user_id = ?', [testAdminUserId]);
            }
            if (createdUserIds.length > 0) {
                const ph = createdUserIds.map(() => '?').join(',');
                await db.query(`DELETE FROM users WHERE user_id IN (${ph})`, createdUserIds);
            }
        } finally {
            await closeMongo().catch(() => {});
            await db.end().catch(() => {});
        }
    });

    test('1. Extracts explicit coordinates from description text across all supported formats without false positives', () => {
        // Labeled lat/lon
        const r1 = locSvc.extractCoordinatesFromText('Landslide in Madikeri, Kodagu at lat: 12.4244, lon: 75.7382. 30 people trapped.');
        assert.equal(r1.found, true);
        assert.equal(r1.valid, true);
        assert.deepEqual(r1.coordinates, { latitude: 12.4244, longitude: 75.7382 });

        // Reversed labeled lon/lat
        const r2 = locSvc.extractCoordinatesFromText('Rescue boat needed near longitude 92.6870, latitude 26.3548 immediately.');
        assert.equal(r2.valid, true);
        assert.deepEqual(r2.coordinates, { latitude: 26.3548, longitude: 92.687 });

        // Compass N/S/E/W decimal
        const r3 = locSvc.extractCoordinatesFromText('Severe flooding at 12.1955° N, 75.8040° E near Virajpet.');
        assert.equal(r3.valid, true);
        assert.deepEqual(r3.coordinates, { latitude: 12.1955, longitude: 75.804 });

        // Southern/Western hemispheres sign handling
        const r4 = locSvc.extractCoordinatesFromText('Storm alert at 33.8688° S, 151.2093° W.');
        assert.equal(r4.valid, true);
        assert.deepEqual(r4.coordinates, { latitude: -33.8688, longitude: -151.2093 });

        // DMS format
        const r5 = locSvc.extractCoordinatesFromText(`Hill collapse near 12°25'28"N 75°44'18"E in Kodagu.`);
        assert.equal(r5.valid, true);
        assert.ok(Math.abs(r5.coordinates.latitude - 12.424444) < 0.001);
        assert.ok(Math.abs(r5.coordinates.longitude - 75.738333) < 0.001);

        // Contextual GPS & parenthesized pair
        const r6 = locSvc.extractCoordinatesFromText('Flood emergency GPS: 26.3548, 92.6870; need 100 food packets, 200 water bottles.');
        assert.equal(r6.valid, true);
        assert.deepEqual(r6.coordinates, { latitude: 26.3548, longitude: 92.687 });

        // Must NOT trigger false positives on ordinary numbers/quantities
        const r7 = locSvc.extractCoordinatesFromText('Severe flooding in Hojai, Assam. Around 100 people affected. Need 5 medical staff, 20 volunteers, 100 food packets, 200 water bottles.');
        assert.equal(r7.found, false);
        assert.equal(r7.coordinates, null);
    });

    test('2. Rejects out-of-range coordinates, Null Island, and hallucinated LLM coordinates', () => {
        const badLat = locSvc.extractCoordinatesFromText('Emergency at lat: 125.45, lon: 75.7382 in Kodagu');
        assert.equal(badLat.found, true);
        assert.equal(badLat.valid, false);
        assert.equal(badLat.coordinates, null);
        assert.match(badLat.reason, /out of range/i);

        const badLon = locSvc.extractCoordinatesFromText('Emergency at lat=12.4244, lng=210.55');
        assert.equal(badLon.found, true);
        assert.equal(badLon.valid, false);
        assert.equal(badLon.coordinates, null);

        const nullIsland = locSvc.extractCoordinatesFromText('GPS: 0.0000, 0.0000');
        assert.equal(nullIsland.found, true);
        assert.equal(nullIsland.valid, false);
        assert.match(nullIsland.reason, /Null Island/i);

        // Anti-hallucination guard rejects LLM-invented coordinates not appearing in text
        const llmHallucinated = locSvc.verifyLlmProposedCoordinates(12.4244, 75.7382, 'Flood in Madikeri, Kodagu. Need food and water.');
        assert.equal(llmHallucinated.accepted, false);

        const llmGrounded = locSvc.verifyLlmProposedCoordinates(12.4244, 75.7382, 'Flood in Madikeri at 12.4244 and 75.7382.');
        assert.equal(llmGrounded.accepted, true);
        assert.deepEqual(llmGrounded.coordinates, { latitude: 12.4244, longitude: 75.7382 });
    });

    test('3. Geocodes named locations reliably, flags ambiguity, and NEVER invents coords on error/offline', async () => {
        // Mock deterministic Nominatim success
        const okFetch = async () => ({
            ok: true,
            json: async () => ([
                { lat: '12.4244', lon: '75.7382', display_name: 'Madikeri, Kodagu, Karnataka, India', type: 'town', importance: 0.65, osm_type: 'node', osm_id: 12345 }
            ])
        });
        const geoOk = await locSvc.geocodeNamedLocation('Madikeri, Kodagu', { fetchImpl: okFetch, bypassCache: true });
        assert.equal(geoOk.resolved, true);
        assert.deepEqual(geoOk.coordinates, { latitude: 12.4244, longitude: 75.7382 });
        assert.equal(geoOk.requiresAdminConfirmation, true, 'Geocoded named location must still require admin confirmation');

        // Mock ambiguous multi-match (> 60 km apart, equal importance)
        const ambigFetch = async () => ({
            ok: true,
            json: async () => ([
                { lat: '12.9716', lon: '77.5946', display_name: 'Rampur, Karnataka', type: 'village', importance: 0.41 },
                { lat: '28.8030', lon: '79.0250', display_name: 'Rampur, Uttar Pradesh', type: 'city', importance: 0.43 }
            ])
        });
        const geoAmbig = await locSvc.geocodeNamedLocation('Rampur', { fetchImpl: ambigFetch, bypassCache: true });
        assert.equal(geoAmbig.resolved, false);
        assert.equal(geoAmbig.coordinates, null);
        assert.equal(geoAmbig.status, 'ambiguous_geocoding_match');
        assert.equal(geoAmbig.requiresAdminConfirmation, true);

        // Mock HTTP 503 failure -> NEVER invents coordinates
        const errFetch = async () => ({ ok: false, status: 503 });
        const geoErr = await locSvc.geocodeNamedLocation('Somwarpet, Kodagu', { fetchImpl: errFetch, bypassCache: true });
        assert.equal(geoErr.resolved, false);
        assert.equal(geoErr.coordinates, null);
        assert.equal(geoErr.requiresAdminConfirmation, true);

        // Offline mode skips network geocoding cleanly
        const geoOff = await locSvc.geocodeNamedLocation('Virajpet, Kodagu', { forceOffline: true, bypassCache: true });
        assert.equal(geoOff.resolved, false);
        assert.equal(geoOff.status, 'offline_geocoding_skipped');
        assert.equal(geoOff.coordinates, null);

        // Ambiguous free-text phrase ("our street") never geocodes
        const geoVague = await locSvc.geocodeNamedLocation('our street', { fetchImpl: okFetch, bypassCache: true });
        assert.equal(geoVague.resolved, false);
        assert.equal(geoVague.coordinates, null);
    });

    test('4. End-to-end agent passes text-extracted and geocoded coordinates to MongoDB geospatial pipeline while preserving original report', async () => {
        // 4A. Explicit coordinates embedded ONLY inside the text description (NO form latitude/longitude!)
        const rawDesc = 'Flash flood at Nagaon-Hojai bridge GPS: 26.3548, 92.6870. Around 45 residents trapped. Need rescue boats and 100 water bottles.';
        const intakeTextCoords = await httpRequest(baseUrl, 'POST', '/dashboard/agent/reports/intake', {
            cookie: adminCookie,
            body: {
                rawMessage: rawDesc,
                disableOllama: true
            }
        });
        assert.equal(intakeTextCoords.status, 201, `Intake failed: ${intakeTextCoords.raw}`);
        createdReportIds.push(intakeTextCoords.json.reportId);
        createdPlanIds.push(intakeTextCoords.json.planId);

        const loc1 = intakeTextCoords.json.structuredReport.location;
        const geo1 = intakeTextCoords.json.plan.geospatialFindings;
        assert.equal(loc1.coordinateSource, 'extracted_from_text');
        assert.deepEqual(loc1.coordinates, { latitude: 26.3548, longitude: 92.687 });
        assert.equal(loc1.requiresAdminConfirmation, false);
        assert.ok(geo1, 'Geospatial findings must be computed automatically from extracted coordinates');
        assert.equal(geo1.resolvedCoordinates.latitude, 26.3548);
        assert.equal(geo1.resolvedCoordinates.longitude, 92.687);
        assert.deepEqual(geo1.resolvedCoordinates.geojson, [92.687, 26.3548]);
        assert.ok(geo1.intersectingHazardZones.length >= 1, 'Extracted Assam coordinates must intersect real GDACS hazard zones in MongoDB/cache');

        // Verify original emergency_reports record is preserved untouched
        const [origRow1] = await db.query('SELECT raw_message, reported_latitude, reported_longitude FROM emergency_reports WHERE report_id = ?', [intakeTextCoords.json.reportId]);
        assert.equal(origRow1[0].raw_message, rawDesc, 'Original report text must be preserved verbatim');
        assert.equal(origRow1[0].reported_latitude, null, 'Original reported_latitude must not be silently overwritten');

        // 4B. Named location WITHOUT coordinates -> Geocoded via injected Nominatim fetch, passed to MongoDB pipeline, AND flagged for admin confirmation
        const [insRep] = await db.query(
            "INSERT INTO emergency_reports (channel, raw_message, reported_location_text, ai_processing_status) VALUES ('web', ?, 'Madikeri, Kodagu', 'Pending')",
            ['Landslide near Madikeri, Kodagu. 30 people affected. Need rescue volunteers and medical aid.']
        );
        const geoReportId = insRep.insertId;
        createdReportIds.push(geoReportId);

        const mockNominatim = async () => ({
            ok: true,
            json: async () => ([
                { lat: '12.4244', lon: '75.7382', display_name: 'Madikeri, Kodagu, Karnataka, 571201, India', type: 'town', importance: 0.65, osm_type: 'node', osm_id: 999 }
            ])
        });
        const geoAgentRes = await agentEngine.runEmergencyResponseAgent(db, geoReportId, {
            actorUserId: testAdminUserId,
            ollamaOptions: { disableOllama: true },
            geocodeFetchImpl: mockNominatim
        });
        createdPlanIds.push(geoAgentRes.planId);

        assert.equal(geoAgentRes.structuredReport.location.coordinateSource, 'geocoded_named_location');
        assert.deepEqual(geoAgentRes.structuredReport.location.coordinates, { latitude: 12.4244, longitude: 75.7382 });
        assert.equal(geoAgentRes.structuredReport.location.requiresAdminConfirmation, true, 'Geocoded coordinates MUST be flagged for admin confirmation');
        assert.ok(geoAgentRes.plan.geospatialFindings.resolvedCoordinates, 'Geocoded coordinates must flow into MongoDB geospatial pipeline');
        assert.ok(
            geoAgentRes.plan.geospatialFindings.verifiedOperationalNearby.length >= 1,
            'Geocoded Madikeri coordinates should match nearby verified ReliefX hospitals/shelters'
        );

        // 4C. Out-of-range coordinates inside description -> rejected & flagged for admin confirmation
        const invalidRes = await httpRequest(baseUrl, 'POST', '/dashboard/agent/reports/intake', {
            cookie: adminCookie,
            body: {
                rawMessage: 'Flooding in Kodagu at lat: 145.25, lon: 75.7382. Need rescue team.',
                disableOllama: true
            }
        });
        assert.equal(invalidRes.status, 201);
        createdReportIds.push(invalidRes.json.reportId);
        createdPlanIds.push(invalidRes.json.planId);
        assert.equal(invalidRes.json.structuredReport.location.coordinateSource, 'invalid_in_text');
        assert.equal(invalidRes.json.structuredReport.location.coordinates, null);
        assert.equal(invalidRes.json.structuredReport.location.requiresAdminConfirmation, true);
        assert.ok(invalidRes.json.structuredReport.missingInformation.includes('invalid_coordinates_in_report'));
    });
});
