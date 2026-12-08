/**
 * =============================================================================
 * RELIEFX PHASE 3 — STEP 4C: REGIONAL FACILITY ACQUISITION TEST SUITE
 *
 * Uses mocked Overpass API responses and isolated in-memory MySQL + MongoDB
 * doubles. NEVER inserts synthetic test records into live MySQL or Atlas.
 *
 * Covers all 16 Section 8 requirements:
 *   1. Hazard geometry to acquisition-region derivation
 *   2. Polygon and MultiPolygon handling
 *   3. Buffer generation (discovery search buffer, not hazard boundary)
 *   4. Overlapping acquisition region deduplication
 *   5. OSM node processing
 *   6. OSM way and relation processing (Overpass out center)
 *   7. Invalid coordinate rejection (missing, out-of-range, Null Island)
 *   8. Stable OSM identifier handling
 *   9. Duplicate detection (existing MySQL + cross-region)
 *  10. Missing facility name handling
 *  11. Source attribution & ODbL license preservation
 *  12. Unverified status enforcement (verificationStatus=Unverified, isOperational=false)
 *  13. Dry-run mode performs ZERO writes to MySQL or MongoDB
 *  14. Acquisition timeout and API error handling
 *  15. Synchronization does not duplicate existing records on repeat run
 *  16. Existing verified records remain unchanged
 * =============================================================================
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const regionalService = require('../services/regionalFacilityAcquisitionService');
const geoSync = require('../services/geoFacilitySyncService');
const hazardService = require('../services/hazardZoneService');

function createIsolatedMySqlMock() {
    const state = {
        hospitals: [
            {
                hospital_id: 1, name: 'Victoria Hospital', location: 'K.R. Market, Bengaluru',
                latitude: '12.963400', longitude: '77.573800', osm_id: 'way/245849830'
            }
        ],
        shelters: [
            {
                shelter_id: 1, name: 'BBMP Shelter', address: 'Malleswaram, Bengaluru',
                latitude: '12.986237', longitude: '77.570772', osm_id: 'node/663604681'
            }
        ],
        relief_centers: [],
        data_import_runs: [],
        external_facilities: [
            {
                ext_facility_id: 1, import_run_id: 1, osm_id: '245849830', osm_type: 'way',
                source_name: 'OpenStreetMap (Manual Export)', source_url: 'https://www.openstreetmap.org/way/245849830',
                source_license: 'ODbL — © OpenStreetMap contributors',
                facility_name: 'Victoria Hospital', facility_type: 'hospital',
                latitude: '12.963400', longitude: '77.573800', address: 'Bengaluru', locality: 'Bengaluru',
                verification_status: 'Verified', promoted_hospital_id: 1, promoted_shelter_id: null
            },
            {
                ext_facility_id: 2, import_run_id: 2, osm_id: '500001', osm_type: 'node',
                source_name: 'OpenStreetMap (Overpass API)', source_url: 'https://www.openstreetmap.org/node/500001',
                source_license: 'ODbL — © OpenStreetMap contributors',
                facility_name: 'Existing Regional Hospital', facility_type: 'hospital',
                latitude: '15.450000', longitude: '80.160000', address: 'Ongole', locality: 'Ongole',
                verification_status: 'Verified', promoted_hospital_id: null, promoted_shelter_id: null
            }
        ],
        writesCount: 0,
        nextRunId: 10,
        nextExtId: 10
    };

    return {
        _state: state,
        async query(sql, params = []) {
            const q = sql.replace(/\s+/g, ' ').trim();
            if (q.startsWith('SELECT osm_type, osm_id, verification_status FROM external_facilities')) {
                return [state.external_facilities.map(r => ({ osm_type: r.osm_type, osm_id: r.osm_id, verification_status: r.verification_status }))];
            }
            if (q.startsWith('SELECT COUNT(*) AS cnt FROM external_facilities')) {
                return [[{ cnt: state.external_facilities.length }]];
            }
            if (q.startsWith('SELECT ext_facility_id FROM external_facilities WHERE osm_type = ? AND osm_id = ?')) {
                return [state.external_facilities.filter(r => r.osm_type === params[0] && r.osm_id === params[1]).map(r => ({ ext_facility_id: r.ext_facility_id }))];
            }
            if (q.startsWith('INSERT INTO data_import_runs')) {
                state.writesCount++;
                const id = state.nextRunId++;
                state.data_import_runs.push({ run_id: id, source_name: params[0], status: params[2] });
                return [{ insertId: id }];
            }
            if (q.startsWith('UPDATE data_import_runs')) {
                state.writesCount++;
                return [{ affectedRows: 1 }];
            }
            if (q.startsWith('INSERT INTO external_facilities')) {
                state.writesCount++;
                const id = state.nextExtId++;
                state.external_facilities.push({
                    ext_facility_id: id,
                    import_run_id: params[0],
                    osm_id: String(params[1]),
                    osm_type: params[2],
                    source_name: params[3],
                    source_url: params[4],
                    source_license: params[5],
                    facility_name: params[6],
                    facility_type: params[7],
                    latitude: String(params[8]),
                    longitude: String(params[9]),
                    address: params[10],
                    locality: params[11],
                    verification_status: 'Unverified',
                    promoted_hospital_id: null,
                    promoted_shelter_id: null
                });
                return [{ insertId: id }];
            }
            if (q.includes('FROM hospitals')) return [state.hospitals.map(r => ({ ...r }))];
            if (q.includes('FROM shelters')) return [state.shelters.map(r => ({ ...r }))];
            if (q.includes('FROM relief_centers')) return [state.relief_centers.map(r => ({ ...r }))];
            if (q.includes('FROM external_facilities')) return [state.external_facilities.map(r => ({ ...r }))];
            throw new Error(`Unexpected SQL in mock: ${q}`);
        }
    };
}

function createIsolatedMongoMock(hazardDocs = []) {
    const collections = {
        [hazardService.HAZARD_ZONES_COLLECTION]: hazardDocs.map(d => ({ ...d })),
        [geoSync.COLLECTION_NAME]: []
    };
    const indexes = {
        [geoSync.COLLECTION_NAME]: [{ name: '_id_', key: { _id: 1 }, unique: false }]
    };
    let mongoWrites = 0;

    function matchesFilter(doc, filter = {}) {
        return Object.entries(filter).every(([k, v]) => {
            if (v && typeof v === 'object' && Array.isArray(v.$in)) return v.$in.includes(doc[k]);
            if (v && typeof v === 'object' && '$ne' in v) return doc[k] !== v.$ne;
            return doc[k] === v;
        });
    }

    return {
        _collections: collections,
        getWriteCount: () => mongoWrites,
        collection(name) {
            if (!collections[name]) collections[name] = [];
            const arr = collections[name];
            return {
                async createIndex(key, opts = {}) {
                    if (!indexes[name]) indexes[name] = [{ name: '_id_', key: { _id: 1 }, unique: false }];
                    const idxName = opts.name || Object.keys(key).join('_');
                    if (!indexes[name].some(i => i.name === idxName)) {
                        indexes[name].push({ name: idxName, key, unique: Boolean(opts.unique) });
                    }
                    return idxName;
                },
                async indexes() { return (indexes[name] || []).map(i => ({ ...i })); },
                find(filter = {}) {
                    const matched = arr.filter(d => matchesFilter(d, filter)).map(d => ({ ...d }));
                    const cursor = {
                        sort() { return cursor; },
                        limit(n) { matched.splice(n); return cursor; },
                        async toArray() { return matched; }
                    };
                    return cursor;
                },
                async countDocuments(filter = {}) {
                    return arr.filter(d => matchesFilter(d, filter)).length;
                },
                async bulkWrite(ops) {
                    mongoWrites++;
                    let upsertedCount = 0, matchedCount = 0, modifiedCount = 0;
                    for (const op of ops) {
                        const { filter, update, upsert } = op.updateOne;
                        const existing = arr.find(d => matchesFilter(d, filter));
                        if (existing) {
                            matchedCount++;
                            Object.assign(existing, update.$set);
                            modifiedCount++;
                        } else if (upsert) {
                            arr.push({ _id: `m_${arr.length + 1}`, ...update.$set });
                            upsertedCount++;
                        }
                    }
                    return { upsertedCount, matchedCount, modifiedCount };
                },
                async deleteMany(filter) {
                    let deletedCount = 0;
                    for (let i = arr.length - 1; i >= 0; i--) {
                        if (matchesFilter(arr[i], filter)) {
                            arr.splice(i, 1);
                            deletedCount++;
                        }
                    }
                    return { deletedCount };
                }
            };
        }
    };
}

const ONGOLE_FLOOD_POLY = {
    zoneId: 'gdacs-fl-1104248-affected',
    hazardType: 'flood',
    geometryClassification: 'observed_extent',
    status: 'Draft',
    verificationStatus: 'Unverified',
    isTestFixture: false,
    source: { provider: 'GDACS', externalId: 'FL:1104248', country: 'India', retrievedAt: new Date() },
    geometry: {
        type: 'Polygon',
        coordinates: [[[80.1211, 15.4009], [80.2112, 15.4009], [80.2112, 15.4910], [80.1211, 15.4910], [80.1211, 15.4009]]]
    }
};

const ASSAM_EQ_MULTIPOLY_INNER = {
    zoneId: 'gdacs-eq-1569686-poly-smpint-5',
    hazardType: 'earthquake',
    geometryClassification: 'hazard_risk_zone',
    status: 'Draft',
    verificationStatus: 'Unverified',
    isTestFixture: false,
    source: { provider: 'GDACS', externalId: 'EQ:1569686', country: 'India', retrievedAt: new Date() },
    geometry: {
        type: 'MultiPolygon',
        coordinates: [[[[92.7832, 26.3122], [92.8787, 26.3122], [92.8787, 26.4075], [92.7832, 26.4075], [92.7832, 26.3122]]]]
    }
};

// Concentric outer ring around the exact same Assam earthquake (should deduplicate/merge!)
const ASSAM_EQ_CONCENTRIC_OUTER = {
    zoneId: 'gdacs-eq-1569686-poly-smpint-4-5',
    hazardType: 'earthquake',
    geometryClassification: 'hazard_risk_zone',
    status: 'Draft',
    verificationStatus: 'Unverified',
    isTestFixture: false,
    source: { provider: 'GDACS', externalId: 'EQ:1569686', country: 'India', retrievedAt: new Date() },
    geometry: {
        type: 'Polygon',
        coordinates: [[[92.7184, 26.2872], [92.9100, 26.2872], [92.9100, 26.4630], [92.7184, 26.4630], [92.7184, 26.2872]]]
    }
};

describe('Phase 3 Step 4C — Regional Facility Acquisition Tests', () => {
    test('derives buffered bounding boxes from Polygon and MultiPolygon hazards and deduplicates overlapping regions', () => {
        const bbox = regionalService.computeGeometryBbox(ONGOLE_FLOOD_POLY.geometry);
        assert.ok(bbox.widthKm > 9 && bbox.widthKm < 11);
        assert.ok(bbox.heightKm > 9 && bbox.heightKm < 11);

        const buffered = regionalService.expandBboxByKm(bbox, 25);
        assert.strictEqual(buffered.bufferKmApplied, 25);
        assert.ok(buffered.widthKm > 55 && buffered.widthKm < 65);
        assert.ok(buffered.heightKm > 55 && buffered.heightKm < 65);

        const plan = regionalService.deriveAcquisitionRegionsFromHazards(
            [ONGOLE_FLOOD_POLY, ASSAM_EQ_MULTIPOLY_INNER, ASSAM_EQ_CONCENTRIC_OUTER],
            { bufferKm: 25, maxTileSpanKm: 65, maxTotalTiles: 8 }
        );
        assert.strictEqual(plan.eligibleHazardZones, 3);
        // Observed flood prioritized first, concentric Assam polygons merged!
        assert.strictEqual(plan.regions[0].primaryZoneId, 'gdacs-fl-1104248-affected');
        assert.ok(plan.mergedOverlapTiles >= 1);
        const assamRegion = plan.regions.find(r => r.primaryZoneId === 'gdacs-eq-1569686-poly-smpint-5');
        assert.ok(assamRegion.derivedFromZoneIds.includes('gdacs-eq-1569686-poly-smpint-4-5'));
    });

    test('normalizes OSM node, way, and relation elements, rejects unnamed/invalid coordinates, and enforces Unverified status & attribution', () => {
        const nodeRes = regionalService.normalizeOverpassElement({
            type: 'node', id: 700001, lat: 15.445, lon: 80.155,
            tags: { name: 'Ongole Area Hospital', amenity: 'hospital', 'addr:city': 'Ongole' }
        }, { region: { regionId: 'r1', derivedFromZoneIds: ['z1'] } });
        assert.strictEqual(nodeRes.accepted, true);
        assert.strictEqual(nodeRes.record.osm_key, 'node/700001');
        assert.strictEqual(nodeRes.record.facility_type, 'hospital');
        assert.strictEqual(nodeRes.record.original_geometry_type, 'Point');
        assert.strictEqual(nodeRes.record.verification_status, 'Unverified');
        assert.strictEqual(nodeRes.record.is_operational, false);
        assert.strictEqual(nodeRes.record.attribution, '© OpenStreetMap contributors');
        assert.strictEqual(nodeRes.record.source_url, 'https://www.openstreetmap.org/node/700001');

        const wayRes = regionalService.normalizeOverpassElement({
            type: 'way', id: 700002, center: { lat: 26.351, lon: 92.812 },
            tags: { name: 'Nagaon Cyclone Shelter', amenity: 'shelter' }
        });
        assert.strictEqual(wayRes.accepted, true);
        assert.strictEqual(wayRes.record.osm_key, 'way/700002');
        assert.strictEqual(wayRes.record.facility_type, 'shelter');
        assert.match(wayRes.record.original_geometry_type, /WayCentroid/);

        const relRes = regionalService.normalizeOverpassElement({
            type: 'relation', id: 700003, center: { lat: 26.362, lon: 92.825 },
            tags: { name: 'Assam Medical Campus', healthcare: 'centre' }
        });
        assert.strictEqual(relRes.accepted, true);
        assert.strictEqual(relRes.record.osm_key, 'relation/700003');
        assert.strictEqual(relRes.record.facility_type, 'clinic');
        assert.match(relRes.record.original_geometry_type, /RelationCentroid/);

        // Missing name rejected (never fabricated)
        const unnamed = regionalService.normalizeOverpassElement({
            type: 'node', id: 700004, lat: 15.44, lon: 80.15, tags: { amenity: 'hospital' }
        });
        assert.strictEqual(unnamed.accepted, false);
        assert.match(unnamed.reason, /Missing facility name/i);

        // Null Island (0,0) and out-of-range coordinates rejected
        const nullIsland = regionalService.normalizeOverpassElement({
            type: 'node', id: 700005, lat: 0, lon: 0, tags: { name: 'Bad Coords Clinic', amenity: 'clinic' }
        });
        assert.strictEqual(nullIsland.accepted, false);
        assert.match(nullIsland.reason, /Null Island/i);

        const badRange = regionalService.normalizeOverpassElement({
            type: 'way', id: 700006, center: { lat: 120, lon: 80.15 }, tags: { name: 'OOR Hospital', amenity: 'hospital' }
        });
        assert.strictEqual(badRange.accepted, false);
        assert.match(badRange.reason, /out of range/i);
    });

    test('dry-run mode performs ZERO writes to MySQL or MongoDB while accurately reporting candidates, duplicates, and rejections', async () => {
        const mockMySql = createIsolatedMySqlMock();
        const mockMongo = createIsolatedMongoMock([ONGOLE_FLOOD_POLY, ASSAM_EQ_MULTIPOLY_INNER]);

        const mockFetch = async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
                elements: [
                    // Existing MySQL duplicate (osm_id 500001)
                    { type: 'node', id: 500001, lat: 15.45, lon: 80.16, tags: { name: 'Existing Regional Hospital', amenity: 'hospital' } },
                    // Valid new hospital
                    { type: 'node', id: 800001, lat: 15.455, lon: 80.165, tags: { name: 'Prakasam District Hospital', amenity: 'hospital' } },
                    // Duplicate across regions (same OSM id returned on tile 2)
                    { type: 'way', id: 800002, center: { lat: 26.35, lon: 92.81 }, tags: { name: 'Nagaon Civil Hospital', amenity: 'hospital' } },
                    // Unnamed element (rejected)
                    { type: 'node', id: 800003, lat: 15.46, lon: 80.17, tags: { amenity: 'clinic' } }
                ]
            })
        });

        const report = await regionalService.acquireRegionalFacilities({
            mysqlDb: mockMySql,
            mongoDb: mockMongo,
            options: { dryRun: true, requestDelayMs: 0, maxTotalTiles: 2, endpoints: ['https://mock.overpass/api'] },
            fetchImpl: mockFetch
        });

        assert.strictEqual(report.mode, 'dry-run');
        assert.strictEqual(report.counts.newValidCandidates, 2);
        assert.strictEqual(report.counts.skippedExistingDuplicates, 2); // hit on both tiles
        assert.strictEqual(report.counts.skippedCrossRegionDuplicates, 2); // 800001 & 800002 repeated on tile 2
        assert.strictEqual(report.counts.rejectedInvalidOrUnnamed, 2);
        assert.strictEqual(mockMySql._state.writesCount, 0, 'Dry run must perform ZERO MySQL writes');
        assert.strictEqual(mockMongo.getWriteCount(), 0, 'Dry run must perform ZERO MongoDB writes');
    });

    test('live persist writes new Unverified candidates, syncs to MongoDB without duplicates on repeat run, preserves existing Verified records, and handles API timeout', async () => {
        const mockMySql = createIsolatedMySqlMock();
        const mockMongo = createIsolatedMongoMock([ONGOLE_FLOOD_POLY]);

        const mockFetch = async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
                elements: [
                    { type: 'node', id: 500001, lat: 15.45, lon: 80.16, tags: { name: 'Existing Regional Hospital', amenity: 'hospital' } },
                    { type: 'node', id: 900001, lat: 15.442, lon: 80.152, tags: { name: 'Ongole Government Hospital', amenity: 'hospital', 'addr:city': 'Ongole' } },
                    { type: 'way', id: 900002, center: { lat: 15.448, lon: 80.162 }, tags: { name: 'Coastal Relief Shelter', amenity: 'shelter', 'addr:city': 'Ongole' } }
                ]
            })
        });

        // Live Run 1
        const run1 = await regionalService.acquireRegionalFacilities({
            mysqlDb: mockMySql,
            mongoDb: mockMongo,
            options: { dryRun: false, requestDelayMs: 0, maxTotalTiles: 1, endpoints: ['https://mock.overpass/api'] },
            fetchImpl: mockFetch
        });
        assert.strictEqual(run1.mode, 'live-persist');
        assert.strictEqual(run1.counts.insertedIntoMySql, 2);
        assert.strictEqual(run1.counts.skippedExistingDuplicates, 1);
        // MongoDB synced: 1 hospital + 1 shelter + 1 existing verified ext + 2 new unverified ext = 5 (promoted ext#1 excluded)
        assert.strictEqual(run1.mongoSyncSummary.synchronizedCount, 5);

        // Verify existing Verified record (ext_facility_id=2) was NOT overwritten or downgraded
        const existingVerified = mockMySql._state.external_facilities.find(r => r.osm_id === '500001');
        assert.strictEqual(existingVerified.verification_status, 'Verified');

        // Verify newly added facilities are strictly Unverified & isOperational=false in MongoDB
        const syncedNew = mockMongo._collections[geoSync.COLLECTION_NAME].find(d => d.source?.osmId === 'node/900001');
        assert.ok(syncedNew);
        assert.strictEqual(syncedNew.verificationStatus, 'Unverified');
        assert.strictEqual(syncedNew.isOperational, false);

        // Live Run 2 (repeat): ZERO new inserts, ZERO duplicate MongoDB docs
        const run2 = await regionalService.acquireRegionalFacilities({
            mysqlDb: mockMySql,
            mongoDb: mockMongo,
            options: { dryRun: false, requestDelayMs: 0, maxTotalTiles: 1, endpoints: ['https://mock.overpass/api'] },
            fetchImpl: mockFetch
        });
        assert.strictEqual(run2.counts.newValidCandidates, 0);
        assert.strictEqual(run2.counts.insertedIntoMySql, 0);
        assert.strictEqual(run2.counts.skippedExistingDuplicates, 3);
        assert.strictEqual(run2.mongoSyncSummary.totalCollectionCount, 5);

        // API timeout / error handling must not crash
        const timeoutFetch = async () => { throw new Error('The operation was aborted due to timeout'); };
        const runErr = await regionalService.acquireRegionalFacilities({
            mysqlDb: mockMySql,
            mongoDb: mockMongo,
            options: { dryRun: true, requestDelayMs: 0, retryDelayMs: 0, maxTotalTiles: 1, endpoints: ['https://mock.overpass/api'] },
            fetchImpl: timeoutFetch
        });
        assert.strictEqual(runErr.regionReports[0].overpassOk, false);
        assert.match(runErr.regionReports[0].errors[0], /timeout/i);
    });
});
