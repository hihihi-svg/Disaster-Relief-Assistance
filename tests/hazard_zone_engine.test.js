/**
 * =============================================================================
 * RELIEFX PHASE 3 — STEP 3: GEOSPATIAL HAZARD ZONE ENGINE TEST SUITE
 *
 * Covers:
 *   1. Valid Polygon & MultiPolygon validation and normalization
 *   2. Invalid coordinates (out-of-range, non-numeric, Null Island [0,0])
 *   3. Invalid polygon rings (unclosed, <4 positions, <3 distinct vertices, zero-area)
 *   4. Metadata, date window (validFrom < validUntil), and unverified-activation guards
 *   5. CRUD lifecycle + safeguards (update, deactivate, active-delete guard)
 *   6. Index creation (2dsphere, unique zoneId, hazardType+status, status)
 *   7. Duplicate zoneId rejection
 *   8. Live MongoDB geospatial queries ($geoWithin, $geoIntersects, $near)
 *      and strict facility verification-status separation in an ISOLATED
 *      temporary test database (dropped in `after()` — zero test fixtures
 *      ever written to live `reliefx_intelligence.geo_hazard_zones`).
 * =============================================================================
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');

const hazardService = require('../services/hazardZoneService');
const { connectMongo, closeMongo, getMongoDbName } = require('../mongo');

// Isolated geometric test fixtures (clearly flagged `isTestFixture: true`)
const FIXTURE_SOURCE = {
    provider: 'Test Fixture',
    sourceName: 'Isolated Unit Test Boundary',
    attribution: 'ReliefX Automated Test Suite (Non-Operational Fixture)',
    license: 'Internal Test Fixture',
    retrievedAt: '2026-12-08T00:00:00.000Z',
    isTestFixture: true
};

// Box around Central/South-West Bengaluru (encloses [77.5738, 12.9634] & [77.583477, 12.970544])
const TEST_POLYGON_CENTRAL = {
    type: 'Polygon',
    coordinates: [[
        [77.565, 12.955],
        [77.590, 12.955],
        [77.590, 12.975],
        [77.565, 12.975],
        [77.565, 12.955]
    ]]
};

// Two-part MultiPolygon (East pocket + North pocket)
const TEST_MULTIPOLYGON_SPLIT = {
    type: 'MultiPolygon',
    coordinates: [
        [[
            [77.630, 12.950],
            [77.650, 12.950],
            [77.650, 12.970],
            [77.630, 12.970],
            [77.630, 12.950]
        ]],
        [[
            [77.560, 12.980],
            [77.585, 12.980],
            [77.585, 12.995],
            [77.560, 12.995],
            [77.560, 12.980]
        ]]
    ]
};

describe('Phase 3 Step 3 — Hazard Zone Validation & Schema Unit Tests', () => {
    test('accepts valid Polygon and MultiPolygon documents including extensible hazard types', () => {
        const polyDoc = hazardService.buildValidatedHazardZone({
            zoneId: 'test-flood-01',
            name: 'Isolated Flood Test Polygon',
            hazardType: 'flood',
            severity: 'HIGH',
            verificationStatus: 'Verified',
            status: 'Active',
            geometry: TEST_POLYGON_CENTRAL,
            source: FIXTURE_SOURCE,
            description: 'Isolated polygon fixture',
            validFrom: '2026-12-08T00:00:00.000Z',
            validUntil: '2026-12-09T00:00:00.000Z'
        });

        assert.strictEqual(polyDoc.zoneId, 'test-flood-01');
        assert.strictEqual(polyDoc.hazardType, 'flood');
        assert.strictEqual(polyDoc.severity, 'HIGH');
        assert.strictEqual(polyDoc.status, 'Active');
        assert.strictEqual(polyDoc.verificationStatus, 'Verified');
        assert.strictEqual(polyDoc.isTestFixture, true);
        assert.strictEqual(polyDoc.geometry.type, 'Polygon');
        assert.ok(polyDoc.validFrom instanceof Date);
        assert.ok(polyDoc.validUntil instanceof Date);
        assert.ok(polyDoc.createdAt instanceof Date);
        assert.ok(polyDoc.updatedAt instanceof Date);

        const multiDoc = hazardService.buildValidatedHazardZone({
            zoneId: 'test-urban-waterlog-02',
            name: 'Isolated MultiPolygon Fixture',
            hazardType: 'urban_waterlogging', // extensible custom hazard type
            severity: 'medium',
            geometry: TEST_MULTIPOLYGON_SPLIT,
            source: FIXTURE_SOURCE
        });

        assert.strictEqual(multiDoc.hazardType, 'urban_waterlogging');
        assert.strictEqual(multiDoc.severity, 'MEDIUM');
        // Unverified zone must default to Draft, NEVER Active
        assert.strictEqual(multiDoc.verificationStatus, 'Unverified');
        assert.strictEqual(multiDoc.status, 'Draft');
        assert.strictEqual(multiDoc.geometry.type, 'MultiPolygon');
    });

    test('rejects invalid coordinates (out-of-range, non-numeric, Null Island [0, 0])', () => {
        // Out-of-range latitude (> 90)
        assert.throws(() => hazardService.validateHazardGeometry({
            type: 'Polygon',
            coordinates: [[
                [77.5, 95.0],
                [77.6, 12.9],
                [77.6, 13.0],
                [77.5, 95.0]
            ]]
        }), /latitude .* out of range/i);

        // Out-of-range longitude (< -180)
        assert.throws(() => hazardService.validateHazardGeometry({
            type: 'Polygon',
            coordinates: [[
                [-181.0, 12.9],
                [77.6, 12.9],
                [77.6, 13.0],
                [-181.0, 12.9]
            ]]
        }), /longitude .* out of range/i);

        // Non-numeric coordinate string
        assert.throws(() => hazardService.validateHazardGeometry({
            type: 'Polygon',
            coordinates: [[
                ['77.5', 12.9],
                [77.6, 12.9],
                [77.6, 13.0],
                ['77.5', 12.9]
            ]]
        }), /must be finite numbers/i);

        // Null Island [0, 0]
        assert.throws(() => hazardService.validateHazardGeometry({
            type: 'Polygon',
            coordinates: [[
                [0, 0],
                [0.1, 0],
                [0.1, 0.1],
                [0, 0]
            ]]
        }), /Null Island/i);
    });

    test('rejects invalid polygon rings (unclosed, <4 positions, <3 distinct vertices, zero-area collinear, non-polygon type)', () => {
        // Unclosed ring
        assert.throws(() => hazardService.validateHazardGeometry({
            type: 'Polygon',
            coordinates: [[
                [77.56, 12.95],
                [77.59, 12.95],
                [77.59, 12.97],
                [77.56, 12.97]
            ]]
        }), /ring is not closed/i);

        // Fewer than 4 positions
        assert.throws(() => hazardService.validateHazardGeometry({
            type: 'Polygon',
            coordinates: [[
                [77.56, 12.95],
                [77.59, 12.95],
                [77.56, 12.95]
            ]]
        }), /at least 4 positions/i);

        // Fewer than 3 distinct vertices
        assert.throws(() => hazardService.validateHazardGeometry({
            type: 'Polygon',
            coordinates: [[
                [77.56, 12.95],
                [77.59, 12.95],
                [77.56, 12.95],
                [77.56, 12.95]
            ]]
        }), /at least 3 distinct vertices/i);

        // Zero-area collinear ring
        assert.throws(() => hazardService.validateHazardGeometry({
            type: 'Polygon',
            coordinates: [[
                [77.50, 12.90],
                [77.55, 12.90],
                [77.60, 12.90],
                [77.50, 12.90]
            ]]
        }), /zero area/i);

        // Unsupported Point type for hazard boundary
        assert.throws(() => hazardService.validateHazardGeometry({
            type: 'Point',
            coordinates: [77.59, 12.97]
        }), /Polygon.*MultiPolygon/i);
    });

    test('enforces required metadata, valid date ordering, and prevents activating unverified hazard zones', () => {
        // Cannot activate unverified hazard zone
        assert.throws(() => hazardService.buildValidatedHazardZone({
            zoneId: 'test-unverified-active',
            name: 'Unverified Cyclone Zone',
            hazardType: 'cyclone',
            severity: 'CRITICAL',
            verificationStatus: 'Unverified',
            status: 'Active',
            geometry: TEST_POLYGON_CENTRAL,
            source: FIXTURE_SOURCE
        }), /Cannot activate an unverified hazard zone/i);

        // validUntil <= validFrom rejected
        assert.throws(() => hazardService.buildValidatedHazardZone({
            zoneId: 'test-bad-dates',
            name: 'Bad Dates Zone',
            hazardType: 'landslide',
            severity: 'MEDIUM',
            geometry: TEST_POLYGON_CENTRAL,
            source: FIXTURE_SOURCE,
            validFrom: '2026-12-10T00:00:00.000Z',
            validUntil: '2026-12-09T00:00:00.000Z'
        }), /validUntil must be strictly later than validFrom/i);

        // Missing source attribution rejected
        assert.throws(() => hazardService.buildValidatedHazardZone({
            zoneId: 'test-no-attr',
            name: 'No Attribution Zone',
            hazardType: 'flood',
            severity: 'LOW',
            geometry: TEST_POLYGON_CENTRAL,
            source: { provider: 'Test', sourceName: 'Test' }
        }), /source\.attribution is required/i);
    });
});

describe('Phase 3 Step 3 — Isolated MongoDB Atlas Geospatial Engine Verification', () => {
    const isolatedDbName = `reliefx_hz_test_${Date.now()}`;
    let isolatedDb = null;
    let prodDb = null;
    let atlasAvailable = false;

    before(async () => {
        if (!process.env.MONGODB_URI) return;
        try {
            isolatedDb = await connectMongo(isolatedDbName);
            await isolatedDb.command({ ping: 1 });
            prodDb = await connectMongo(getMongoDbName());
            atlasAvailable = true;

            // Create indexes on isolated test DB collections
            await hazardService.ensureHazardZoneIndexes(isolatedDb);
            await isolatedDb.collection(hazardService.FACILITIES_COLLECTION).createIndex(
                { geometry: '2dsphere' },
                { name: 'geometry_2dsphere' }
            );

            // Seed isolated facility fixtures ONLY inside temporary test DB
            await isolatedDb.collection(hazardService.FACILITIES_COLLECTION).insertMany([
                {
                    sourceId: '1', sourceTable: 'hospitals', sourceType: 'hospital',
                    name: 'Test Operational Hospital (Inside Central)',
                    isOperational: true, verificationStatus: 'Verified',
                    geometry: { type: 'Point', coordinates: [77.5738, 12.9634] }
                },
                {
                    sourceId: '16', sourceTable: 'external_facilities', sourceType: 'hospital',
                    name: 'Test Unverified OSM Hospital (Inside Central)',
                    isOperational: false, verificationStatus: 'Unverified',
                    geometry: { type: 'Point', coordinates: [77.583477, 12.970544] }
                },
                {
                    sourceId: '2', sourceTable: 'shelters', sourceType: 'shelter',
                    name: 'Test Operational Shelter (Inside East MultiPolygon)',
                    isOperational: true, verificationStatus: 'Verified',
                    geometry: { type: 'Point', coordinates: [77.640132, 12.960269] }
                },
                {
                    sourceId: '1', sourceTable: 'shelters', sourceType: 'shelter',
                    name: 'Test Operational Shelter (Inside North MultiPolygon)',
                    isOperational: true, verificationStatus: 'Verified',
                    geometry: { type: 'Point', coordinates: [77.570772, 12.986237] }
                },
                {
                    sourceId: '99', sourceTable: 'external_facilities', sourceType: 'clinic',
                    name: 'Test Verified Non-Operational OSM Clinic (Outside)',
                    isOperational: false, verificationStatus: 'Verified',
                    geometry: { type: 'Point', coordinates: [77.7000, 12.9000] }
                }
            ]);
        } catch (err) {
            atlasAvailable = false;
        }
    });

    after(async () => {
        if (isolatedDb && atlasAvailable) {
            try {
                await isolatedDb.dropDatabase();
            } catch (_) {}
        }
        await closeMongo();
    });

    test('creates 2dsphere, unique zoneId, and hazardType/status indexes and rejects duplicate zoneIds', async (t) => {
        if (!atlasAvailable) return t.skip('MongoDB Atlas unavailable in current environment');

        const indexes = await hazardService.ensureHazardZoneIndexes(isolatedDb);
        const names = indexes.map(i => i.name);
        assert.ok(names.includes('geometry_2dsphere'));
        assert.ok(names.includes('uniq_zone_id'));
        assert.ok(names.includes('idx_hazard_type_status'));
        assert.ok(names.includes('idx_status'));
        assert.strictEqual(indexes.find(i => i.name === 'uniq_zone_id').unique, true);

        const created = await hazardService.createHazardZone(isolatedDb, {
            zoneId: 'hz-test-central-flood',
            name: 'Central Flood Fixture',
            hazardType: 'flood',
            severity: 'HIGH',
            verificationStatus: 'Verified',
            status: 'Active',
            geometry: TEST_POLYGON_CENTRAL,
            source: FIXTURE_SOURCE
        });
        assert.strictEqual(created.zoneId, 'hz-test-central-flood');

        // Duplicate zoneId must be rejected with HTTP 409
        await assert.rejects(
            () => hazardService.createHazardZone(isolatedDb, {
                zoneId: 'hz-test-central-flood',
                name: 'Duplicate Flood Fixture',
                hazardType: 'flood',
                severity: 'LOW',
                geometry: TEST_POLYGON_CENTRAL,
                source: FIXTURE_SOURCE
            }),
            (err) => err.statusCode === 409 && /already exists/i.test(err.message)
        );
    });

    test('executes $geoWithin on Polygon and MultiPolygon while separating verified operational from unverified OSM facilities', async (t) => {
        if (!atlasAvailable) return t.skip('MongoDB Atlas unavailable in current environment');

        await hazardService.createHazardZone(isolatedDb, {
            zoneId: 'hz-test-split-cyclone',
            name: 'Split MultiPolygon Cyclone Fixture',
            hazardType: 'cyclone',
            severity: 'CRITICAL',
            verificationStatus: 'Verified',
            status: 'Active',
            geometry: TEST_MULTIPOLYGON_SPLIT,
            source: FIXTURE_SOURCE
        });

        // 1. $geoWithin on Central Polygon: contains 1 operational hospital + 1 unverified OSM hospital
        const centralExposure = await hazardService.findFacilitiesInHazardZone(isolatedDb, 'hz-test-central-flood');
        assert.strictEqual(centralExposure.queryOperator, '$geoWithin');
        assert.strictEqual(centralExposure.summary.totalMatched, 2);
        assert.strictEqual(centralExposure.summary.verifiedOperationalCount, 1);
        assert.strictEqual(centralExposure.summary.unverifiedExternalCount, 1);
        assert.strictEqual(centralExposure.verifiedOperational[0].sourceId, '1');
        assert.strictEqual(centralExposure.unverifiedExternal[0].sourceId, '16');
        assert.strictEqual(centralExposure.unverifiedExternal[0].isOperational, false);

        // 2. Filter strictly to operational_only
        const opOnly = await hazardService.findFacilitiesInHazardZone(isolatedDb, 'hz-test-central-flood', {
            verificationFilter: 'operational_only'
        });
        assert.strictEqual(opOnly.summary.totalMatched, 1);
        assert.strictEqual(opOnly.summary.verifiedOperationalCount, 1);
        assert.strictEqual(opOnly.summary.unverifiedExternalCount, 0);

        // 3. $geoWithin on MultiPolygon: encloses BOTH East and North shelters
        const multiExposure = await hazardService.findFacilitiesInHazardZone(isolatedDb, 'hz-test-split-cyclone');
        assert.strictEqual(multiExposure.summary.totalMatched, 2);
        assert.strictEqual(multiExposure.summary.verifiedOperationalCount, 2);
        assert.deepStrictEqual(
            multiExposure.verifiedOperational.map(f => f.sourceId).sort(),
            ['1', '2']
        );
    });

    test('executes $geoIntersects for Point and overlapping Polygon queries', async (t) => {
        if (!atlasAvailable) return t.skip('MongoDB Atlas unavailable in current environment');

        // Point inside Central Flood Polygon
        const ptHit = await hazardService.findIntersectingHazardZones(isolatedDb, {
            type: 'Point',
            coordinates: [77.5738, 12.9634]
        });
        assert.strictEqual(ptHit.queryOperator, '$geoIntersects');
        assert.strictEqual(ptHit.count, 1);
        assert.strictEqual(ptHit.zones[0].zoneId, 'hz-test-central-flood');

        // Polygon overlapping both Central and North MultiPolygon pocket
        const overlapHit = await hazardService.findIntersectingHazardZones(isolatedDb, {
            type: 'Polygon',
            coordinates: [[
                [77.570, 12.970],
                [77.580, 12.970],
                [77.580, 12.985],
                [77.570, 12.985],
                [77.570, 12.970]
            ]]
        });
        assert.strictEqual(overlapHit.count, 2);
        assert.deepStrictEqual(
            overlapHit.zones.map(z => z.zoneId).sort(),
            ['hz-test-central-flood', 'hz-test-split-cyclone']
        );
    });

    test('executes $near proximity queries with strict verification-status filtering', async (t) => {
        if (!atlasAvailable) return t.skip('MongoDB Atlas unavailable in current environment');

        // Within 3.5 km of [77.575, 12.965]: matches Central operational hospital, unverified OSM hospital, and North shelter
        const nearbyAll = await hazardService.findNearbyFacilities(isolatedDb, {
            longitude: 77.575,
            latitude: 12.965,
            maxDistanceMeters: 3500
        });
        assert.strictEqual(nearbyAll.queryOperator, '$near');
        assert.strictEqual(nearbyAll.summary.verifiedOperationalCount, 2);
        assert.strictEqual(nearbyAll.summary.unverifiedExternalCount, 1);

        // Strictly unverified_only filter
        const nearbyUnverified = await hazardService.findNearbyFacilities(isolatedDb, {
            longitude: 77.575,
            latitude: 12.965,
            maxDistanceMeters: 3500,
            verificationFilter: 'unverified_only'
        });
        assert.strictEqual(nearbyUnverified.summary.totalMatched, 1);
        assert.strictEqual(nearbyUnverified.summary.verifiedOperationalCount, 0);
        assert.strictEqual(nearbyUnverified.unverifiedExternal[0].sourceId, '16');
    });

    test('supports CRUD update, deactivate, delete safeguards, and leaves live production collection untouched', async (t) => {
        if (!atlasAvailable) return t.skip('MongoDB Atlas unavailable in current environment');

        // Update description & severity
        const updated = await hazardService.updateHazardZone(isolatedDb, 'hz-test-central-flood', {
            severity: 'CRITICAL',
            description: 'Updated boundary description'
        });
        assert.strictEqual(updated.severity, 'CRITICAL');
        assert.strictEqual(updated.description, 'Updated boundary description');

        // Guard: cannot delete Active zone without force=true
        await assert.rejects(
            () => hazardService.deleteHazardZone(isolatedDb, 'hz-test-central-flood'),
            (err) => err.statusCode === 409 && /Deactivate it first/i.test(err.message)
        );

        // Deactivate first, then delete succeeds cleanly
        const deactivated = await hazardService.deactivateHazardZone(isolatedDb, 'hz-test-central-flood', {
            reason: 'Floodwaters receded (test fixture)'
        });
        assert.strictEqual(deactivated.status, 'Inactive');
        assert.strictEqual(deactivated.deactivationReason, 'Floodwaters receded (test fixture)');

        const delRes = await hazardService.deleteHazardZone(isolatedDb, 'hz-test-central-flood');
        assert.strictEqual(delRes.deleted, true);
        assert.strictEqual(await hazardService.getHazardZoneById(isolatedDb, 'hz-test-central-flood'), null);

        // Confirm live production `reliefx_intelligence.geo_hazard_zones` has ZERO fabricated test fixtures
        const liveFixtureCount = await prodDb.collection(hazardService.HAZARD_ZONES_COLLECTION).countDocuments({ isTestFixture: true });
        const liveFacilityCount = await prodDb.collection(hazardService.FACILITIES_COLLECTION).countDocuments();
        assert.strictEqual(liveFixtureCount, 0);
        assert.ok(liveFacilityCount >= 19);
    });
});
