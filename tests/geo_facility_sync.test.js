/**
 * =============================================================================
 * RELIEFX PHASE 3 — GEOSPATIAL FACILITY SYNCHRONIZATION TEST SUITE
 * Verifies:
 *   1. Strict coordinate validation (missing, non-numeric, out-of-range, Null Island)
 *   2. GeoJSON Point [longitude, latitude] structure & metadata preservation
 *   3. Unverified OSM records stay `Unverified` and `isOperational: false`
 *   4. Promoted & Rejected external facilities are excluded cleanly
 *   5. `2dsphere` index and unique `{ sourceTable, sourceId }` index creation
 *   6. Repeated synchronization prevents duplicates (idempotent upsert)
 *   7. Coordinate updates propagate cleanly to existing MongoDB documents
 *   8. Safe stale-record cleanup NEVER deletes unrelated MongoDB documents
 * =============================================================================
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const geoSync = require('../services/geoFacilitySyncService');

/**
 * Lightweight in-memory MongoDB collection double supporting createIndex,
 * indexes, bulkWrite (updateOne upsert), find, deleteMany, and countDocuments.
 */
function createMockMongoDb(initialDocs = []) {
    const docs = initialDocs.map((d, idx) => ({ _id: d._id || `seed_${idx + 1}`, ...d }));
    const indexes = [{ name: '_id_', key: { _id: 1 }, unique: false }];
    let nextId = 1;

    function matchesFilter(doc, filter) {
        if (!filter || Object.keys(filter).length === 0) return true;
        return Object.entries(filter).every(([k, v]) => {
            if (v && typeof v === 'object' && Array.isArray(v.$in)) {
                return v.$in.includes(doc[k]);
            }
            return doc[k] === v;
        });
    }

    const collectionObj = {
        _docs: docs,
        async createIndex(key, opts = {}) {
            const name = opts.name || Object.keys(key).join('_');
            if (!indexes.some(i => i.name === name)) {
                indexes.push({ name, key, unique: Boolean(opts.unique) });
            }
            return name;
        },
        async indexes() {
            return indexes.map(i => ({ ...i }));
        },
        async bulkWrite(ops) {
            let upsertedCount = 0;
            let matchedCount = 0;
            let modifiedCount = 0;

            for (const op of ops) {
                const { filter, update, upsert } = op.updateOne;
                const existing = docs.find(d => matchesFilter(d, filter));
                if (existing) {
                    matchedCount++;
                    const prev = JSON.stringify(existing);
                    Object.assign(existing, update.$set);
                    if (JSON.stringify(existing) !== prev) modifiedCount++;
                } else if (upsert) {
                    docs.push({ _id: `gen_${nextId++}`, ...update.$set });
                    upsertedCount++;
                }
            }
            return { upsertedCount, matchedCount, modifiedCount };
        },
        find(filter = {}) {
            const matched = docs.filter(d => matchesFilter(d, filter)).map(d => ({ ...d }));
            return {
                async toArray() {
                    return matched;
                }
            };
        },
        async deleteMany(filter) {
            let deletedCount = 0;
            for (let i = docs.length - 1; i >= 0; i--) {
                if (matchesFilter(docs[i], filter)) {
                    docs.splice(i, 1);
                    deletedCount++;
                }
            }
            return { deletedCount };
        },
        async countDocuments(filter = {}) {
            return docs.filter(d => matchesFilter(d, filter)).length;
        }
    };

    return {
        collection(name) {
            assert.strictEqual(name, geoSync.COLLECTION_NAME);
            return collectionObj;
        },
        _col: collectionObj
    };
}

function createMockMySqlDb(dataset) {
    return {
        async query(sql) {
            const q = sql.replace(/\s+/g, ' ').trim();
            if (q.includes('FROM hospitals')) return [dataset.hospitals.map(r => ({ ...r }))];
            if (q.includes('FROM shelters')) return [dataset.shelters.map(r => ({ ...r }))];
            if (q.includes('FROM relief_centers')) return [dataset.relief_centers.map(r => ({ ...r }))];
            if (q.includes('FROM external_facilities')) return [dataset.external_facilities.map(r => ({ ...r }))];
            throw new Error(`Unexpected SQL in mock: ${q}`);
        }
    };
}

describe('Phase 3 — Geospatial Facility Synchronization Service', () => {
    test('validateCoordinates accepts valid decimal strings/numbers and rejects missing, out-of-range, or Null Island (0,0)', () => {
        const ok = geoSync.validateCoordinates('12.963400', '77.573800');
        assert.strictEqual(ok.valid, true);
        assert.strictEqual(ok.latitude, 12.9634);
        assert.strictEqual(ok.longitude, 77.5738);

        assert.strictEqual(geoSync.validateCoordinates(null, 77.57).valid, false);
        assert.strictEqual(geoSync.validateCoordinates('', '77.57').valid, false);
        assert.strictEqual(geoSync.validateCoordinates(undefined, undefined).valid, false);
        assert.strictEqual(geoSync.validateCoordinates('abc', '77.57').valid, false);
        assert.strictEqual(geoSync.validateCoordinates(95, 77.57).valid, false);
        assert.strictEqual(geoSync.validateCoordinates(12.9, 181).valid, false);
        assert.strictEqual(geoSync.validateCoordinates(0, 0).valid, false);
        assert.strictEqual(geoSync.validateCoordinates('0', '0').valid, false);
    });

    test('toGeoJsonPoint enforces RFC 7946 [longitude, latitude] ordering', () => {
        const pt = geoSync.toGeoJsonPoint('12.986237', '77.570772');
        assert.deepStrictEqual(pt, {
            type: 'Point',
            coordinates: [77.570772, 12.986237]
        });
    });

    test('transformFacilityRow preserves operational vs unverified OSM distinction and excludes promoted/rejected/invalid rows', () => {
        const syncedAt = new Date('2026-12-08T00:00:00.000Z');

        const hospRes = geoSync.transformFacilityRow('hospitals', {
            hospital_id: 1,
            name: 'Victoria Hospital',
            location: 'Fort Road, K.R. Market, Bengaluru',
            latitude: '12.963400',
            longitude: '77.573800',
            osm_id: 'way/245849830'
        }, syncedAt);
        assert.strictEqual(hospRes.include, true);
        assert.strictEqual(hospRes.doc.isOperational, true);
        assert.strictEqual(hospRes.doc.verificationStatus, 'Verified');
        assert.deepStrictEqual(hospRes.doc.geometry, { type: 'Point', coordinates: [77.5738, 12.9634] });
        assert.strictEqual(hospRes.doc.source.osmId, 'way/245849830');

        const unverifiedOsm = geoSync.transformFacilityRow('external_facilities', {
            ext_facility_id: 16,
            osm_id: '4446346449',
            osm_type: 'node',
            source_name: 'OpenStreetMap (Overpass API)',
            source_url: 'https://www.openstreetmap.org/node/4446346449',
            source_license: 'ODbL — © OpenStreetMap contributors',
            facility_name: "St. Martha's Heart Centre",
            facility_type: 'hospital',
            latitude: '12.970544',
            longitude: '77.583477',
            address: '5, Nrupathunga Rd, Bangalore',
            locality: 'Bangalore',
            verification_status: 'Unverified',
            promoted_hospital_id: null,
            promoted_shelter_id: null
        }, syncedAt);
        assert.strictEqual(unverifiedOsm.include, true);
        assert.strictEqual(unverifiedOsm.doc.isOperational, false);
        assert.strictEqual(unverifiedOsm.doc.verificationStatus, 'Unverified');
        assert.strictEqual(unverifiedOsm.doc.source.provider, 'osm');
        assert.strictEqual(unverifiedOsm.doc.source.osmId, 'node/4446346449');

        // Promoted external facility must be excluded to prevent duplicates
        const promoted = geoSync.transformFacilityRow('external_facilities', {
            ext_facility_id: 1,
            osm_id: '245849830',
            osm_type: 'way',
            facility_name: 'Victoria Hospital (OSM Way 245849830)',
            facility_type: 'hospital',
            latitude: '12.963400',
            longitude: '77.573800',
            verification_status: 'Verified',
            promoted_hospital_id: 1,
            promoted_shelter_id: null
        }, syncedAt);
        assert.strictEqual(promoted.include, false);
        assert.match(promoted.excluded.reason, /Promoted to hospitals\.hospital_id=1/);

        // Rejected external facility must be excluded
        const rejected = geoSync.transformFacilityRow('external_facilities', {
            ext_facility_id: 99,
            osm_id: '99999',
            osm_type: 'node',
            facility_name: 'Closed Clinic',
            facility_type: 'clinic',
            latitude: '12.97',
            longitude: '77.59',
            verification_status: 'Rejected',
            promoted_hospital_id: null,
            promoted_shelter_id: null
        }, syncedAt);
        assert.strictEqual(rejected.include, false);
        assert.match(rejected.excluded.reason, /Rejected/);

        // Missing coordinate shelter must be excluded
        const noCoords = geoSync.transformFacilityRow('shelters', {
            shelter_id: 5,
            name: 'Ungeocoded Shelter',
            address: 'Pending',
            latitude: null,
            longitude: null
        }, syncedAt);
        assert.strictEqual(noCoords.include, false);
        assert.match(noCoords.excluded.reason, /Missing latitude or longitude/);
    });

    test('syncFacilitiesToMongo creates 2dsphere + unique indexes, prevents duplicates on repeat sync, propagates coordinate updates, and preserves unrelated MongoDB documents', async () => {
        const dataset = {
            hospitals: [
                { hospital_id: 1, name: 'Victoria Hospital', location: 'K.R. Market, Bengaluru', latitude: '12.963400', longitude: '77.573800', osm_id: 'way/245849830' }
            ],
            shelters: [
                { shelter_id: 1, name: 'Dr. B. R. Ambedkar Samudaya Bhavan (BBMP)', address: 'Malleswaram, Bengaluru', latitude: '12.986237', longitude: '77.570772', osm_id: 'node/663604681' },
                { shelter_id: 2, name: 'Ungeocoded Shelter', address: 'Unknown', latitude: null, longitude: null, osm_id: null }
            ],
            relief_centers: [
                { id: 1, center_name: 'Bengaluru Central Relief Hub', location: 'Central Bengaluru', latitude: '12.971939', longitude: '77.600441', hos_id: 1, shel_id: 1, res_id: 1 }
            ],
            external_facilities: [
                {
                    ext_facility_id: 1, osm_id: '245849830', osm_type: 'way', facility_name: 'Victoria Hospital',
                    facility_type: 'hospital', latitude: '12.963400', longitude: '77.573800',
                    verification_status: 'Verified', promoted_hospital_id: 1, promoted_shelter_id: null
                },
                {
                    ext_facility_id: 2, osm_id: '1005544881', osm_type: 'node', facility_name: 'Mallya Audikesh Diagnostics Center',
                    facility_type: 'hospital', latitude: '12.981505', longitude: '77.601194',
                    address: '55 Infantry Rd, Bengaluru', locality: 'Bengaluru',
                    verification_status: 'Unverified', promoted_hospital_id: null, promoted_shelter_id: null
                }
            ]
        };

        // Pre-seed one unrelated document (not from a managed MySQL sourceTable)
        const mockMongo = createMockMongoDb([
            { _id: 'custom_unrelated_1', customTag: 'external_partner_feed', name: 'Unrelated Custom Doc' }
        ]);
        const mockMySql = createMockMySqlDb(dataset);

        // Run 1: Initial synchronization
        const run1 = await geoSync.syncFacilitiesToMongo(mockMySql, mockMongo);
        assert.strictEqual(run1.synchronizedCount, 4); // 1 hospital + 1 valid shelter + 1 hub + 1 unpromoted OSM
        assert.strictEqual(run1.excludedCount, 2);     // 1 ungeocoded shelter + 1 promoted external_facility
        assert.strictEqual(run1.upsertedCount, 4);
        assert.strictEqual(run1.managedCollectionCount, 4);
        assert.strictEqual(run1.totalCollectionCount, 5); // 4 synced + 1 untouched unrelated doc

        // Verify required indexes were created
        const indexNames = run1.indexes.map(i => i.name);
        assert.ok(indexNames.includes('geometry_2dsphere'));
        assert.ok(indexNames.includes('uniq_source_table_id'));
        const uniqIdx = run1.indexes.find(i => i.name === 'uniq_source_table_id');
        assert.strictEqual(uniqIdx.unique, true);

        // Run 2: Repeated synchronization must NOT create duplicates
        const run2 = await geoSync.syncFacilitiesToMongo(mockMySql, mockMongo);
        assert.strictEqual(run2.upsertedCount, 0);
        assert.strictEqual(run2.matchedCount, 4);
        assert.strictEqual(run2.managedCollectionCount, 4);
        assert.strictEqual(run2.totalCollectionCount, 5);

        // Run 3: Update coordinate in MySQL + remove relief center from MySQL
        dataset.hospitals[0].latitude = '12.964000';
        dataset.hospitals[0].longitude = '77.574500';
        dataset.relief_centers = [];

        const run3 = await geoSync.syncFacilitiesToMongo(mockMySql, mockMongo);
        assert.strictEqual(run3.synchronizedCount, 3);
        assert.strictEqual(run3.staleRemovedCount, 1);
        assert.strictEqual(run3.staleRemoved[0].sourceTable, 'relief_centers');
        assert.strictEqual(run3.managedCollectionCount, 3);
        assert.strictEqual(run3.totalCollectionCount, 4); // Unrelated document MUST still exist!

        const updatedHosp = mockMongo._col._docs.find(d => d.sourceTable === 'hospitals' && d.sourceId === '1');
        assert.deepStrictEqual(updatedHosp.geometry.coordinates, [77.5745, 12.964]);

        const unrelatedStillThere = mockMongo._col._docs.find(d => d._id === 'custom_unrelated_1');
        assert.ok(unrelatedStillThere, 'Unrelated MongoDB document must never be deleted by sync');
    });
});
