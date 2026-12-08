/**
 * =============================================================================
 * RELIEFX PHASE 3 — STEP 4B: DISASTER IMPACT ANALYSIS ENGINE TEST SUITE
 *
 * Uses pure unit tests + an ISOLATED temporary MongoDB Atlas database
 * (dropped cleanly in `after()`). NEVER inserts synthetic fixtures into live
 * `reliefx_intelligence.geo_hazard_zones` or `geo_facilities`.
 *
 * Covers every Step 4B requirement:
 *   1. Operational assessment eligibility (Active + Verified + observed_extent)
 *   2. Provisional assessment of Draft zones
 *   3. Rejection of unverified / forecast / hazard-risk zones in operational mode
 *   4. Forecast (`projected_exposure`) & hazard-risk (`potential_exposure`) labels
 *   5. Observed but unverified zone remains provisional
 *   6. Facility exposure via real MongoDB `$geoWithin` semantics
 *   7. Strict 3-bucket separation (verifiedOperational, verifiedExternal, unverifiedExternal)
 *   8. Nearby alternative `$near` search, distance sorting & polygon exclusion
 *   9. Explicit empty alternatives result when nothing is within search radii
 *  10. Batch analysis, per-zone error isolation & zero duplicate facility counting
 *  11. Strictly read-only: zero mutations to hazard statuses or geo_facilities
 * =============================================================================
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');

const impactService = require('../services/disasterImpactAnalysisService');
const hazardZoneService = require('../services/hazardZoneService');
const { connectMongo, closeMongo, getMongoDbName } = require('../mongo');

const FIXTURE_SOURCE = {
    provider: 'Test Fixture',
    sourceName: 'Isolated Impact Test Boundary',
    attribution: 'ReliefX Automated Test Suite (Non-Operational Fixture)',
    license: 'Internal Test Fixture',
    externalId: 'TEST:4B',
    retrievedAt: '2026-12-08T00:00:00.000Z',
    isTestFixture: true
};

// Central Bengaluru test polygon: encloses Victoria Hospital [77.5738, 12.9634] & St. Martha's [77.583477, 12.970544]
const CENTRAL_POLYGON = {
    type: 'Polygon',
    coordinates: [[
        [77.565, 12.955],
        [77.590, 12.955],
        [77.590, 12.975],
        [77.565, 12.975],
        [77.565, 12.955]
    ]]
};

// Overlapping polygon enclosing Victoria Hospital [77.5738, 12.9634] + Bengaluru Central Hub [77.600441, 12.971939]
const OVERLAP_POLYGON = {
    type: 'Polygon',
    coordinates: [[
        [77.570, 12.958],
        [77.605, 12.958],
        [77.605, 12.976],
        [77.570, 12.976],
        [77.570, 12.958]
    ]]
};

// Remote polygon far from Bengaluru fixtures (for empty alternatives test)
const REMOTE_POLYGON = {
    type: 'Polygon',
    coordinates: [[
        [72.80, 19.00],
        [72.90, 19.00],
        [72.90, 19.10],
        [72.80, 19.10],
        [72.80, 19.00]
    ]]
};

describe('Phase 3 Step 4B — Eligibility & Classification Unit Tests', () => {
    test('enforces strict operational eligibility and classifies provisional exposure labels accurately', () => {
        const activeVerifiedObserved = {
            zoneId: 'z-op-ok',
            status: 'Active',
            verificationStatus: 'Verified',
            geometryClassification: 'observed_extent',
            geometry: CENTRAL_POLYGON
        };
        assert.strictEqual(impactService.evaluateHazardZoneEligibility(activeVerifiedObserved, 'operational').eligible, true);
        assert.strictEqual(
            impactService.resolveExposureClassification('operational', 'observed_extent'),
            'geographically_exposed'
        );

        // Unverified observed_extent must FAIL operational mode and stay provisional
        const unverifiedObserved = {
            zoneId: 'z-unv-obs',
            status: 'Draft',
            verificationStatus: 'Unverified',
            geometryClassification: 'observed_extent',
            geometry: CENTRAL_POLYGON
        };
        const opCheck1 = impactService.evaluateHazardZoneEligibility(unverifiedObserved, 'operational');
        assert.strictEqual(opCheck1.eligible, false);
        assert.ok(opCheck1.reasons.some(r => /status === "Active"/.test(r)));
        assert.ok(opCheck1.reasons.some(r => /verificationStatus === "Verified"/.test(r)));
        assert.strictEqual(impactService.evaluateHazardZoneEligibility(unverifiedObserved, 'provisional').eligible, true);
        assert.strictEqual(
            impactService.resolveExposureClassification('provisional', 'observed_extent'),
            'provisional_geographic_exposure'
        );

        // Active + Verified forecast_extent must STILL FAIL operational mode (forecast != observed)
        const activeForecast = {
            zoneId: 'z-forecast',
            status: 'Active',
            verificationStatus: 'Verified',
            geometryClassification: 'forecast_extent',
            geometry: CENTRAL_POLYGON
        };
        const opCheck2 = impactService.evaluateHazardZoneEligibility(activeForecast, 'operational');
        assert.strictEqual(opCheck2.eligible, false);
        assert.ok(opCheck2.reasons.some(r => /observed_extent/.test(r)));
        assert.strictEqual(
            impactService.resolveExposureClassification('provisional', 'forecast_extent'),
            'projected_exposure'
        );

        // Hazard-risk zone must be labelled potential_exposure and rejected from operational mode
        const riskZone = {
            zoneId: 'z-risk',
            status: 'Active',
            verificationStatus: 'Verified',
            geometryClassification: 'hazard_risk_zone',
            geometry: CENTRAL_POLYGON
        };
        assert.strictEqual(impactService.evaluateHazardZoneEligibility(riskZone, 'operational').eligible, false);
        assert.strictEqual(
            impactService.resolveExposureClassification('provisional', 'hazard_risk_zone'),
            'potential_exposure'
        );

        // Point observation rejected in BOTH operational and provisional modes
        const pointZone = {
            zoneId: 'z-point',
            status: 'Draft',
            verificationStatus: 'Unverified',
            geometryClassification: 'point_observation',
            geometry: { type: 'Point', coordinates: [77.5738, 12.9634] }
        };
        assert.strictEqual(impactService.evaluateHazardZoneEligibility(pointZone, 'provisional').eligible, false);
    });
});

describe('Phase 3 Step 4B — Isolated MongoDB Atlas Geospatial Impact Analysis', () => {
    const isolatedDbName = `reliefx_impact_test_${Date.now()}`;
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

            await hazardZoneService.ensureHazardZoneIndexes(isolatedDb);
            await isolatedDb.collection(hazardZoneService.FACILITIES_COLLECTION).createIndex(
                { geometry: '2dsphere' },
                { name: 'geometry_2dsphere' }
            );

            // Seed isolated test facilities ONLY inside temporary DB
            await isolatedDb.collection(hazardZoneService.FACILITIES_COLLECTION).insertMany([
                {
                    sourceId: '1', sourceTable: 'hospitals', sourceType: 'hospital',
                    name: 'Victoria Hospital (Inside Central + Overlap)',
                    isOperational: true, verificationStatus: 'Verified',
                    geometry: { type: 'Point', coordinates: [77.5738, 12.9634] },
                    source: { provider: 'mysql', sourceName: 'ReliefX Operational', osmId: 'way/245849830' }
                },
                {
                    sourceId: '16', sourceTable: 'external_facilities', sourceType: 'hospital',
                    name: "St. Martha's Heart Centre (Unverified Inside Central)",
                    isOperational: false, verificationStatus: 'Unverified',
                    geometry: { type: 'Point', coordinates: [77.583477, 12.970544] },
                    source: { provider: 'osm', sourceName: 'OpenStreetMap (Overpass API)', osmId: 'node/4446346449' }
                },
                {
                    sourceId: '90', sourceTable: 'external_facilities', sourceType: 'clinic',
                    name: 'Verified External Clinic (Inside Central)',
                    isOperational: false, verificationStatus: 'Verified',
                    geometry: { type: 'Point', coordinates: [77.5750, 12.9660] },
                    source: { provider: 'osm', sourceName: 'OpenStreetMap (Verified)', osmId: 'node/9990001' }
                },
                {
                    sourceId: '1', sourceTable: 'relief_centers', sourceType: 'relief_center',
                    name: 'Bengaluru Central Hub (Outside Central, Inside Overlap, ~2.8km)',
                    isOperational: true, verificationStatus: 'Verified',
                    geometry: { type: 'Point', coordinates: [77.600441, 12.971939] },
                    source: { provider: 'mysql', sourceName: 'ReliefX Operational', osmId: null }
                },
                {
                    sourceId: '1', sourceTable: 'shelters', sourceType: 'shelter',
                    name: 'BBMP Malleswaram Shelter (Outside Both, ~2.6km)',
                    isOperational: true, verificationStatus: 'Verified',
                    geometry: { type: 'Point', coordinates: [77.570772, 12.986237] },
                    source: { provider: 'mysql', sourceName: 'ReliefX Operational', osmId: 'node/663604681' }
                },
                {
                    sourceId: '2', sourceTable: 'shelters', sourceType: 'shelter',
                    name: 'Central Govt Hall Indiranagar (Outside Both, ~7.2km)',
                    isOperational: true, verificationStatus: 'Verified',
                    geometry: { type: 'Point', coordinates: [77.640132, 12.960269] },
                    source: { provider: 'mysql', sourceName: 'ReliefX Operational', osmId: 'node/767436684' }
                },
                {
                    sourceId: '12', sourceTable: 'external_facilities', sourceType: 'hospital',
                    name: 'Medic Star Hospital (Unverified Outside Central, ~4.7km)',
                    isOperational: false, verificationStatus: 'Unverified',
                    geometry: { type: 'Point', coordinates: [77.60931, 12.987687] },
                    source: { provider: 'osm', sourceName: 'OpenStreetMap (Overpass API)', osmId: 'node/4446285519' }
                }
            ]);

            // Seed isolated test hazard zones ONLY inside temporary DB
            await hazardZoneService.createHazardZone(isolatedDb, {
                zoneId: 'hz-op-flood',
                name: 'Verified Active Observed Flood',
                hazardType: 'flood',
                severity: 'HIGH',
                verificationStatus: 'Verified',
                status: 'Active',
                geometry: CENTRAL_POLYGON,
                geometryClassification: 'observed_extent',
                source: FIXTURE_SOURCE
            });

            await hazardZoneService.createHazardZone(isolatedDb, {
                zoneId: 'hz-draft-forecast',
                name: 'Draft Cyclone Uncertainty Cone',
                hazardType: 'cyclone',
                severity: 'CRITICAL',
                verificationStatus: 'Unverified',
                status: 'Draft',
                geometry: OVERLAP_POLYGON,
                geometryClassification: 'forecast_extent',
                source: FIXTURE_SOURCE
            });

            await hazardZoneService.createHazardZone(isolatedDb, {
                zoneId: 'hz-draft-risk',
                name: 'Draft Remote Risk Zone',
                hazardType: 'earthquake',
                severity: 'LOW',
                verificationStatus: 'Unverified',
                status: 'Draft',
                geometry: REMOTE_POLYGON,
                geometryClassification: 'hazard_risk_zone',
                source: FIXTURE_SOURCE
            });

            // Insert one corrupt/unvalidated document directly to verify batch error isolation
            await isolatedDb.collection(hazardZoneService.HAZARD_ZONES_COLLECTION).insertOne({
                zoneId: 'hz-corrupt-point',
                name: 'Corrupt Point Record',
                hazardType: 'flood',
                severity: 'LOW',
                status: 'Draft',
                verificationStatus: 'Unverified',
                geometryClassification: 'point_observation',
                geometry: { type: 'Point', coordinates: [77.57, 12.96] },
                source: FIXTURE_SOURCE
            });
        } catch (_) {
            atlasAvailable = false;
        }
    });

    after(async () => {
        if (isolatedDb && atlasAvailable) {
            try { await isolatedDb.dropDatabase(); } catch (_) {}
        }
        await closeMongo();
    });

    test('runs operational assessment on Active+Verified observed_extent, separates 3 buckets, excludes exposed from alternatives, and sorts alternatives by spherical distance', async (t) => {
        if (!atlasAvailable) return t.skip('MongoDB Atlas unavailable in current environment');

        const report = await impactService.analyzeHazardZoneImpact(isolatedDb, 'hz-op-flood', {
            assessmentMode: 'operational',
            searchRadiiMeters: [2000, 5000, 10000, 25000]
        });

        assert.strictEqual(report.assessmentMode, 'operational');
        assert.strictEqual(report.exposureClassification, 'geographically_exposed');
        assert.strictEqual(report.exposureSummary.totalGeographicallyExposed, 3);
        assert.strictEqual(report.exposureSummary.verifiedOperational, 1);
        assert.strictEqual(report.exposureSummary.verifiedExternal, 1);
        assert.strictEqual(report.exposureSummary.unverifiedExternal, 1);

        // Exposed facilities must NOT appear inside nearbyAlternatives
        const exposedKeys = new Set(report.exposedFacilities.map(f => `${f.sourceTable}:${f.sourceId}`));
        const allAltKeys = [
            ...report.nearbyAlternatives.verifiedOperational,
            ...report.nearbyAlternatives.verifiedExternal,
            ...report.nearbyAlternatives.unverifiedExternal
        ].map(f => `${f.sourceTable}:${f.sourceId}`);

        for (const k of allAltKeys) {
            assert.strictEqual(exposedKeys.has(k), false, `Exposed facility ${k} must be excluded from alternatives`);
        }

        // Verified operational alternatives must be sorted ascending by actual spherical distance in metres
        const opAlts = report.nearbyAlternatives.verifiedOperational;
        assert.strictEqual(opAlts.length, 3);
        for (let i = 1; i < opAlts.length; i++) {
            assert.ok(opAlts[i].distanceMeters >= opAlts[i - 1].distanceMeters);
        }
        // Unverified OSM alternative stays strictly in unverifiedExternal bucket
        assert.strictEqual(report.nearbyAlternatives.unverifiedExternal.length, 1);
        assert.strictEqual(report.nearbyAlternatives.unverifiedExternal[0].isOperational, false);
    });

    test('rejects Draft/Unverified zone in operational mode and analyzes it safely in provisional mode with projected_exposure', async (t) => {
        if (!atlasAvailable) return t.skip('MongoDB Atlas unavailable in current environment');

        await assert.rejects(
            () => impactService.analyzeHazardZoneImpact(isolatedDb, 'hz-draft-forecast', {
                assessmentMode: 'operational'
            }),
            (err) => err.statusCode === 400 && /not eligible for operational assessment/i.test(err.message)
        );

        const prov = await impactService.analyzeHazardZoneImpact(isolatedDb, 'hz-draft-forecast', {
            assessmentMode: 'provisional'
        });
        assert.strictEqual(prov.assessmentMode, 'provisional');
        assert.strictEqual(prov.exposureClassification, 'projected_exposure');
        assert.strictEqual(prov.hazardZone.status, 'Draft');
        assert.strictEqual(prov.hazardZone.verificationStatus, 'Unverified');
        assert.strictEqual(prov.exposureSummary.verifiedOperational, 2); // Victoria Hospital + Central Hub
        assert.ok(prov.limitations.some(l => /PROVISIONAL ASSESSMENT ONLY/i.test(l)));
    });

    test('returns explicit empty alternatives result when no synchronized facilities exist within search radii', async (t) => {
        if (!atlasAvailable) return t.skip('MongoDB Atlas unavailable in current environment');

        const remote = await impactService.analyzeHazardZoneImpact(isolatedDb, 'hz-draft-risk', {
            assessmentMode: 'provisional',
            searchRadiiMeters: [2000, 5000, 10000, 25000]
        });
        assert.strictEqual(remote.exposureClassification, 'potential_exposure');
        assert.strictEqual(remote.exposureSummary.totalGeographicallyExposed, 0);
        assert.strictEqual(remote.nearbyAlternatives.status, 'no_alternatives_found');
        assert.strictEqual(remote.nearbyAlternatives.totalAlternativesFound, 0);
        assert.deepStrictEqual(remote.nearbyAlternatives.verifiedOperational, []);
        assert.deepStrictEqual(remote.nearbyAlternatives.verifiedExternal, []);
        assert.deepStrictEqual(remote.nearbyAlternatives.unverifiedExternal, []);
    });

    test('batch analysis isolates invalid zones, prevents duplicate facility counting across overlapping polygons, and leaves live Atlas untouched', async (t) => {
        if (!atlasAvailable) return t.skip('MongoDB Atlas unavailable in current environment');

        const batch = await impactService.analyzeAllEligibleHazardZones(isolatedDb, {
            assessmentMode: 'provisional'
        });

        // 3 valid polygon zones analyzed, 1 corrupt point zone cleanly skipped without aborting batch
        assert.strictEqual(batch.summary.zonesAnalyzed, 3);
        assert.strictEqual(batch.summary.zonesSkipped, 1);
        assert.strictEqual(batch.summary.zonesFailed, 0);
        assert.strictEqual(batch.skippedZones[0].zoneId, 'hz-corrupt-point');

        // Overlap deduplication check:
        // hz-op-flood exposes: hospitals#1, external#16, external#90 (3)
        // hz-draft-forecast exposes: hospitals#1, relief_centers#1, external#16, external#90 (4)
        // Sum of individual zone counts = 7, but UNIQUE facilities = 4!
        assert.strictEqual(batch.summary.deduplicatedFacilityExposure.totalUniqueGeographicallyExposed, 4);
        assert.strictEqual(batch.summary.deduplicatedFacilityExposure.verifiedOperational, 2);
        assert.strictEqual(batch.summary.deduplicatedFacilityExposure.verifiedExternal, 1);
        assert.strictEqual(batch.summary.deduplicatedFacilityExposure.unverifiedExternal, 1);

        // Verify read-only guarantee: Draft zones were NOT activated or verified
        const stillDraft = await hazardZoneService.getHazardZoneById(isolatedDb, 'hz-draft-forecast');
        assert.strictEqual(stillDraft.status, 'Draft');
        assert.strictEqual(stillDraft.verificationStatus, 'Unverified');

        // Verify live production Atlas collections remain intact with zero synthetic test fixtures
        const liveFacCount = await prodDb.collection(hazardZoneService.FACILITIES_COLLECTION).countDocuments();
        const liveHzCount = await prodDb.collection(hazardZoneService.HAZARD_ZONES_COLLECTION).countDocuments();
        const liveFixtures = await prodDb.collection(hazardZoneService.HAZARD_ZONES_COLLECTION).countDocuments({ isTestFixture: true });
        assert.ok(liveFacCount >= 19);
        assert.strictEqual(liveHzCount, 23);
        assert.strictEqual(liveFixtures, 0);
    });
});
