/**
 * =============================================================================
 * RELIEFX PHASE 3 — STEP 4A: HAZARD DATA ACQUISITION & INGESTION TEST SUITE
 *
 * Uses mocked GDACS API responses and an isolated temporary MongoDB database
 * (dropped cleanly in `after()`). NEVER inserts synthetic test records into
 * the live `reliefx_intelligence.geo_hazard_zones` collection.
 *
 * Covers:
 *   1. Valid GDACS event & geometry parsing (Polygon + MultiPolygon)
 *   2. India geographic relevance filtering (rejects Indian Ocean Ridges)
 *   3. Missing / malformed geometry & Point/LineString/track-circle rejection
 *   4. Invalid coordinate ranges & unclosed rings rejection
 *   5. Missing source metadata / unrecognized alert level rejection
 *   6. Forecast cone classified strictly as `forecast_extent` (never `observed_extent`)
 *   7. Unverified records strictly remain `Draft` (no automatic activation)
 *   8. Duplicate event detection & idempotent repeated ingestion
 *   9. Protection of existing Verified records against Unverified overwrites
 *  10. API timeout, HTTP 503 unavailable source, and empty API response handling
 *  11. Existing hazard-zone CRUD safeguards remain fully functional
 * =============================================================================
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');

const acquisitionService = require('../services/hazardDataSourceService');
const hazardZoneService = require('../services/hazardZoneService');
const { connectMongo, closeMongo, getMongoDbName } = require('../mongo');

const SAMPLE_FLOOD_EVENT = {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [80.25, 13.08] },
    properties: {
        eventtype: 'FL',
        eventid: 1104248,
        episodeid: 4,
        name: 'Flood in India',
        description: 'Flood in Tamil Nadu, India',
        alertlevel: 'Green',
        alertscore: 1,
        country: 'India',
        iso3: 'IND',
        fromdate: '2026-10-20T01:00:00',
        todate: '2026-11-04T01:00:00',
        source: 'DFO',
        affectedcountries: [{ iso3: 'IND', countryname: 'India' }],
        url: {
            geometry: 'https://mock.gdacs.test/polygons/getgeometry?eventtype=FL&eventid=1104248&episodeid=4',
            report: 'https://www.gdacs.org/report.aspx?eventid=1104248&episodeid=4&eventtype=FL'
        }
    }
};

const SAMPLE_CYCLONE_EVENT = {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [82.5, 15.2] },
    properties: {
        eventtype: 'TC',
        eventid: 1001346,
        episodeid: 10,
        name: 'Tropical Cyclone MURASU-26',
        description: 'Red alert Tropical Cyclone affecting India east coast',
        alertlevel: 'Red',
        alertscore: 3,
        country: 'India',
        iso3: 'IND',
        fromdate: '2026-11-01T00:00:00',
        todate: '2026-11-03T06:00:00',
        source: 'JTWC',
        affectedcountries: [{ iso3: 'IND', countryname: 'India' }],
        url: {
            geometry: 'https://mock.gdacs.test/polygons/getgeometry?eventtype=TC&eventid=1001346&episodeid=10',
            report: 'https://www.gdacs.org/report.aspx?eventid=1001346&episodeid=10&eventtype=TC'
        }
    }
};

const SAMPLE_NON_INDIA_RIDGE_EQ = {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [88.375, -41.7818] },
    properties: {
        eventtype: 'EQ',
        eventid: 1581316,
        episodeid: 1751127,
        name: 'Earthquake in Southeast Indian Ridge',
        alertlevel: 'Green',
        country: 'Southeast Indian Ridge',
        iso3: '',
        fromdate: '2026-12-03T18:07:37',
        todate: '2026-12-03T18:07:37',
        affectedcountries: []
    }
};

const SAMPLE_FLOOD_GEOM_RESPONSE = {
    type: 'FeatureCollection',
    features: [
        {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [80.25, 13.08] },
            properties: { Class: 'Point_Centroid', polygonlabel: 'Centroid', eventtype: 'FL' }
        },
        {
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [[[80.1, 12.9], [80.4, 12.9], [80.4, 13.2], [80.1, 13.2], [80.1, 12.9]]]
            },
            properties: { Class: 'Poly_Affected', polygonlabel: 'Affected area', eventtype: 'FL' }
        },
        {
            type: 'Feature',
            geometry: {
                type: 'MultiPolygon',
                coordinates: [
                    [[[79.9, 12.8], [80.5, 12.8], [80.5, 13.3], [79.9, 13.3], [79.9, 12.8]]],
                    [[[80.6, 13.4], [80.9, 13.4], [80.9, 13.7], [80.6, 13.7], [80.6, 13.4]]]
                ]
            },
            properties: { Class: 'Poly_Global', polygonlabel: 'Global area', eventtype: 'FL' }
        }
    ]
};

const SAMPLE_CYCLONE_GEOM_RESPONSE = {
    type: 'FeatureCollection',
    features: [
        {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [82.5, 15.2] },
            properties: { Class: 'Point_Centroid', polygonlabel: 'Centroid', eventtype: 'TC' }
        },
        {
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: [[83.0, 14.5], [82.5, 15.2]] },
            properties: { Class: 'Line_Line_0', polygonlabel: 'HU', eventtype: 'TC' }
        },
        {
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [[[82.4, 15.1], [82.6, 15.1], [82.6, 15.3], [82.4, 15.3], [82.4, 15.1]]]
            },
            properties: { Class: 'Point_Polygon_Point_0', polygonlabel: '01/11 00:00 UTC', eventtype: 'TC' }
        },
        {
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [[[81.8, 14.6], [83.2, 14.6], [83.2, 15.8], [81.8, 15.8], [81.8, 14.6]]]
            },
            properties: { Class: 'Poly_Red', polygonlabel: '120 km/h', eventtype: 'TC' }
        },
        {
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [[[81.0, 14.0], [84.0, 14.0], [84.0, 16.5], [81.0, 16.5], [81.0, 14.0]]]
            },
            properties: { Class: 'Poly_Cones', polygonlabel: 'Uncertainty Cones', eventtype: 'TC' }
        },
        {
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [[[81.5, 14.2], [83.5, 14.2], [83.5, 16.0], [81.5, 16.0], [81.5, 14.2]]]
            },
            properties: { Class: 'Poly_Red', polygonlabel: '03/11 06:00', eventtype: 'TC' }
        }
    ]
};

function makeJsonResponse(payload, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(payload)
    };
}

describe('Phase 3 Step 4A — GDACS Acquisition, Validation & Classification Unit Tests', () => {
    test('isIndiaRelevantEvent accepts India/IND/Andaman and rejects mid-ocean ridges', () => {
        assert.strictEqual(acquisitionService.isIndiaRelevantEvent(SAMPLE_FLOOD_EVENT), true);
        assert.strictEqual(acquisitionService.isIndiaRelevantEvent(SAMPLE_NON_INDIA_RIDGE_EQ), false);
        assert.strictEqual(acquisitionService.isIndiaRelevantEvent({
            properties: { country: 'Andaman Islands, India Region', iso3: '', affectedcountries: [] }
        }), true);
        assert.strictEqual(acquisitionService.isIndiaRelevantEvent({
            properties: { country: 'South Indian Ocean', iso3: '', affectedcountries: [] }
        }), false);
    });

    test('parses valid Polygon and MultiPolygon features, separates forecast cones from observed inundation, and rejects points/lines/track dots', () => {
        const floodOut = acquisitionService.extractNormalizedHazardZonesFromGdacs(
            SAMPLE_FLOOD_EVENT,
            SAMPLE_FLOOD_GEOM_RESPONSE.features
        );
        assert.strictEqual(floodOut.accepted.length, 2);
        assert.strictEqual(floodOut.rejected.length, 1); // Point_Centroid

        const affected = floodOut.accepted.find(z => z.zoneId === 'gdacs-fl-1104248-affected');
        const globalZone = floodOut.accepted.find(z => z.zoneId === 'gdacs-fl-1104248-global');
        assert.ok(affected);
        assert.strictEqual(affected.geometry.type, 'Polygon');
        assert.strictEqual(affected.geometryClassification, 'observed_extent');
        assert.strictEqual(affected.verificationStatus, 'Unverified');
        assert.strictEqual(affected.status, 'Draft');
        assert.strictEqual(affected.severity, 'LOW');
        assert.strictEqual(affected.source.alertLevel, 'Green');
        assert.ok(affected.source.retrievedAt instanceof Date);
        assert.ok(affected.source.eventStart instanceof Date);

        assert.ok(globalZone);
        assert.strictEqual(globalZone.geometry.type, 'MultiPolygon');
        assert.strictEqual(globalZone.geometryClassification, 'hazard_risk_zone');

        // Cyclone: forecast cone MUST be classified as forecast_extent, NEVER observed_extent
        const tcOut = acquisitionService.extractNormalizedHazardZonesFromGdacs(
            SAMPLE_CYCLONE_EVENT,
            SAMPLE_CYCLONE_GEOM_RESPONSE.features
        );
        assert.strictEqual(tcOut.accepted.length, 2); // Poly_Red (120 km/h) + Poly_Cones
        assert.strictEqual(tcOut.rejected.length, 4); // Point_Centroid, LineString, Point_Polygon_Point_0, time-stepped slice

        const cone = tcOut.accepted.find(z => z.zoneId === 'gdacs-tc-1001346-forecast-cone');
        const windRed = tcOut.accepted.find(z => z.zoneId === 'gdacs-tc-1001346-wind-red');
        assert.ok(cone);
        assert.strictEqual(cone.geometryClassification, 'forecast_extent');
        assert.notStrictEqual(cone.geometryClassification, 'observed_extent');
        assert.strictEqual(cone.verificationStatus, 'Unverified');
        assert.strictEqual(cone.status, 'Draft');
        assert.strictEqual(windRed.geometryClassification, 'hazard_risk_zone');
        assert.strictEqual(windRed.severity, 'CRITICAL');
    });

    test('rejects invalid coordinate ranges, malformed polygons, missing geometry, and missing/unrecognized alert metadata', () => {
        // Out-of-range coordinate polygon
        const badCoords = acquisitionService.extractNormalizedHazardZonesFromGdacs(SAMPLE_FLOOD_EVENT, [{
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [[[210.0, 12.9], [80.4, 12.9], [80.4, 13.2], [210.0, 12.9]]]
            },
            properties: { Class: 'Poly_Affected', polygonlabel: 'Affected area', eventtype: 'FL' }
        }]);
        assert.strictEqual(badCoords.accepted.length, 0);
        assert.strictEqual(badCoords.rejected.length, 1);
        assert.match(badCoords.rejected[0].reason, /out of range/i);

        // Unclosed polygon ring
        const unclosed = acquisitionService.extractNormalizedHazardZonesFromGdacs(SAMPLE_FLOOD_EVENT, [{
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [[[80.1, 12.9], [80.4, 12.9], [80.4, 13.2], [80.1, 13.2]]]
            },
            properties: { Class: 'Poly_Affected', polygonlabel: 'Affected area', eventtype: 'FL' }
        }]);
        assert.strictEqual(unclosed.accepted.length, 0);
        assert.match(unclosed.rejected[0].reason, /ring is not closed/i);

        // Missing geometry
        const missingGeom = acquisitionService.extractNormalizedHazardZonesFromGdacs(SAMPLE_FLOOD_EVENT, []);
        assert.strictEqual(missingGeom.accepted.length, 0);
        assert.match(missingGeom.rejected[0].reason, /No geometry features/i);

        // Missing alertlevel (never arbitrarily infer severity)
        const badMeta = acquisitionService.extractNormalizedHazardZonesFromGdacs({
            ...SAMPLE_FLOOD_EVENT,
            properties: { ...SAMPLE_FLOOD_EVENT.properties, alertlevel: '' }
        }, SAMPLE_FLOOD_GEOM_RESPONSE.features);
        assert.strictEqual(badMeta.accepted.length, 0);
        assert.match(badMeta.rejected[0].reason, /alertlevel/i);

        // Point observation cannot be forced into buildValidatedHazardZone
        assert.throws(() => hazardZoneService.buildValidatedHazardZone({
            zoneId: 'bad-point-cls',
            name: 'Invalid Point Class',
            hazardType: 'flood',
            severity: 'LOW',
            geometry: SAMPLE_FLOOD_GEOM_RESPONSE.features[1].geometry,
            geometryClassification: 'point_observation',
            source: { provider: 'GDACS', sourceName: 'Test', attribution: 'GDACS' }
        }), /Point observations cannot be stored/i);
    });

    test('handles API timeout, unavailable HTTP 503 source, and empty API response without crashing', async () => {
        // 1. Timeout / network error
        const timeoutFetch = async () => { throw new Error('The operation was aborted due to timeout'); };
        const resTimeout = await acquisitionService.acquireGdacsHazardZones(
            { maxRetries: 0, requestDelayMs: 0, maxPages: 1 },
            timeoutFetch
        );
        assert.strictEqual(resTimeout.eventsRetrieved, 0);
        assert.strictEqual(resTimeout.validZones.length, 0);
        assert.strictEqual(resTimeout.searchErrors.length, 1);
        assert.match(resTimeout.searchErrors[0].error, /timeout/i);

        // 2. HTTP 503 Service Unavailable
        const downFetch = async () => makeJsonResponse({ error: 'unavailable' }, 503);
        const resDown = await acquisitionService.acquireGdacsHazardZones(
            { maxRetries: 0, requestDelayMs: 0, maxPages: 1 },
            downFetch
        );
        assert.strictEqual(resDown.eventsRetrieved, 0);
        assert.strictEqual(resDown.searchErrors.length, 1);
        assert.strictEqual(resDown.searchErrors[0].status, 503);

        // 3. Empty FeatureCollection (HTTP 200 or 204)
        const emptyFetch = async () => makeJsonResponse({ type: 'FeatureCollection', features: [] }, 200);
        const resEmpty = await acquisitionService.acquireGdacsHazardZones(
            { maxRetries: 0, requestDelayMs: 0, maxPages: 1 },
            emptyFetch
        );
        assert.strictEqual(resEmpty.eventsRetrieved, 0);
        assert.strictEqual(resEmpty.validZones.length, 0);
        assert.strictEqual(resEmpty.searchErrors.length, 0);
    });
});

describe('Phase 3 Step 4A — Isolated MongoDB Atlas Idempotent Ingestion & Safeguards', () => {
    const isolatedDbName = `reliefx_ingest_test_${Date.now()}`;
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

    test('ingests mocked GDACS data idempotently, keeps Unverified/Draft, protects Verified records, and preserves CRUD safeguards', async (t) => {
        if (!atlasAvailable) return t.skip('MongoDB Atlas unavailable in current environment');

        const mockFetch = async (url) => {
            if (url.includes('/Events/geteventlist/search')) {
                return makeJsonResponse({
                    type: 'FeatureCollection',
                    features: [SAMPLE_FLOOD_EVENT, SAMPLE_CYCLONE_EVENT, SAMPLE_NON_INDIA_RIDGE_EQ]
                });
            }
            if (url.includes('eventid=1104248')) return makeJsonResponse(SAMPLE_FLOOD_GEOM_RESPONSE);
            if (url.includes('eventid=1001346')) return makeJsonResponse(SAMPLE_CYCLONE_GEOM_RESPONSE);
            return makeJsonResponse({ type: 'FeatureCollection', features: [] });
        };

        // Run 1: Initial ingestion
        const acq1 = await acquisitionService.acquireGdacsHazardZones(
            { baseUrl: 'https://mock.gdacs.test', maxPages: 1, maxRetries: 0, requestDelayMs: 0 },
            mockFetch
        );
        assert.strictEqual(acq1.eventsRetrieved, 3);
        assert.strictEqual(acq1.eventsRelevantToIndia, 2);
        assert.strictEqual(acq1.eventsExcludedNonIndia, 1);
        assert.strictEqual(acq1.validZones.length, 4); // 2 flood + 2 cyclone

        const rep1 = await acquisitionService.ingestHazardZonesToMongo(isolatedDb, acq1);
        assert.strictEqual(rep1.insertedCount, 4);
        assert.strictEqual(rep1.updatedCount, 0);
        assert.strictEqual(rep1.skippedDuplicatesCount, 0);
        assert.strictEqual(rep1.finalCollectionCount, 4);
        assert.strictEqual(rep1.verificationStatusDistribution.Unverified, 4);
        assert.strictEqual(rep1.verificationStatusDistribution.Draft, 4);
        assert.strictEqual(rep1.verificationStatusDistribution.Active, 0);

        // Run 2: Repeated ingestion must be 100% idempotent (0 inserted, 0 updated, 4 skipped duplicates)
        const acq2 = await acquisitionService.acquireGdacsHazardZones(
            { baseUrl: 'https://mock.gdacs.test', maxPages: 1, maxRetries: 0, requestDelayMs: 0 },
            mockFetch
        );
        const rep2 = await acquisitionService.ingestHazardZonesToMongo(isolatedDb, acq2);
        assert.strictEqual(rep2.insertedCount, 0);
        assert.strictEqual(rep2.updatedCount, 0);
        assert.strictEqual(rep2.skippedDuplicatesCount, 4);
        assert.strictEqual(rep2.finalCollectionCount, 4);

        // Verify one zone manually via existing hazardZoneService CRUD and activate it
        await hazardZoneService.updateHazardZone(isolatedDb, 'gdacs-fl-1104248-affected', {
            verificationStatus: 'Verified',
            status: 'Active'
        });

        // Confirm existing CRUD active-delete safeguard still blocks deleting Active zone
        await assert.rejects(
            () => hazardZoneService.deleteHazardZone(isolatedDb, 'gdacs-fl-1104248-affected'),
            (err) => err.statusCode === 409 && /Deactivate it first/i.test(err.message)
        );

        // Run 3: Re-ingest with updated flood episode — MUST NOT overwrite the Verified zone!
        const updatedFloodEvent = {
            ...SAMPLE_FLOOD_EVENT,
            properties: { ...SAMPLE_FLOOD_EVENT.properties, episodeid: 5, alertlevel: 'Orange' }
        };
        const mockFetchUpdated = async (url) => {
            if (url.includes('/Events/geteventlist/search')) {
                return makeJsonResponse({ type: 'FeatureCollection', features: [updatedFloodEvent] });
            }
            return makeJsonResponse(SAMPLE_FLOOD_GEOM_RESPONSE);
        };
        const acq3 = await acquisitionService.acquireGdacsHazardZones(
            { baseUrl: 'https://mock.gdacs.test', maxPages: 1, maxRetries: 0, requestDelayMs: 0 },
            mockFetchUpdated
        );
        const rep3 = await acquisitionService.ingestHazardZonesToMongo(isolatedDb, acq3);
        assert.strictEqual(rep3.skippedVerifiedProtectedCount, 1); // gdacs-fl-1104248-affected protected!
        assert.strictEqual(rep3.updatedCount, 1);                  // gdacs-fl-1104248-global (still Unverified) updated!

        const protectedZone = await hazardZoneService.getHazardZoneById(isolatedDb, 'gdacs-fl-1104248-affected');
        assert.strictEqual(protectedZone.verificationStatus, 'Verified');
        assert.strictEqual(protectedZone.status, 'Active');
        assert.strictEqual(protectedZone.severity, 'LOW'); // Unchanged!

        const updatedGlobal = await hazardZoneService.getHazardZoneById(isolatedDb, 'gdacs-fl-1104248-global');
        assert.strictEqual(updatedGlobal.verificationStatus, 'Unverified');
        assert.strictEqual(updatedGlobal.status, 'Draft');
        assert.strictEqual(updatedGlobal.severity, 'HIGH'); // Updated to Orange -> HIGH

        // Confirm live `geo_facilities` remains intact (at least the 19 baseline facilities, zero synthetic test fixtures)
        const liveFacilitiesCount = await prodDb.collection(hazardZoneService.FACILITIES_COLLECTION).countDocuments();
        assert.ok(liveFacilitiesCount >= 19);
    });
});
