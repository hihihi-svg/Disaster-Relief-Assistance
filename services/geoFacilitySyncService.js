/**
 * =============================================================================
 * RELIEFX PHASE 3 — GEOSPATIAL FACILITY SYNCHRONIZATION SERVICE (CommonJS)
 *
 * Architecture:
 *   - MySQL (`reliefx_db`) remains the relational source of truth.
 *   - MongoDB Atlas (`reliefx_intelligence.geo_facilities`) stores GeoJSON Point
 *     representations with a `2dsphere` index for Phase 3 geospatial queries.
 *   - Never fabricates coordinates. Strictly excludes missing, invalid, or
 *     Null Island (0, 0) coordinates.
 *   - Preserves `verificationStatus` and `isOperational` so unverified OSM
 *     records are NEVER presented as verified or operational facilities.
 *   - Prevents duplicate records via unique compound index `{ sourceTable, sourceId }`
 *     and idempotent upserts.
 *   - Safely removes only stale documents belonging to managed MySQL source tables
 *     (never touches unrelated MongoDB documents or other collections).
 * =============================================================================
 */

const COLLECTION_NAME = 'geo_facilities';
const MANAGED_SOURCE_TABLES = Object.freeze([
    'hospitals',
    'shelters',
    'relief_centers',
    'external_facilities'
]);

/**
 * Strictly validates and parses a latitude/longitude pair.
 * Rejects null, undefined, empty strings, booleans, NaN, Infinity,
 * out-of-range coordinates, and Null Island (0, 0).
 *
 * @returns {{ valid: true, latitude: number, longitude: number } | { valid: false, reason: string }}
 */
function validateCoordinates(rawLat, rawLon) {
    if (
        rawLat === null || rawLat === undefined || rawLat === '' || typeof rawLat === 'boolean' ||
        rawLon === null || rawLon === undefined || rawLon === '' || typeof rawLon === 'boolean'
    ) {
        return { valid: false, reason: 'Missing latitude or longitude' };
    }

    const latitude = Number(rawLat);
    const longitude = Number(rawLon);

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        return { valid: false, reason: 'Non-numeric or non-finite coordinates' };
    }
    if (latitude < -90 || latitude > 90) {
        return { valid: false, reason: `Latitude out of range [-90, 90]: ${latitude}` };
    }
    if (longitude < -180 || longitude > 180) {
        return { valid: false, reason: `Longitude out of range [-180, 180]: ${longitude}` };
    }
    if (latitude === 0 && longitude === 0) {
        return { valid: false, reason: 'Null Island (0, 0) coordinates rejected' };
    }

    return { valid: true, latitude, longitude };
}

/**
 * Builds an RFC 7946 GeoJSON Point object: `[longitude, latitude]`.
 */
function toGeoJsonPoint(latitude, longitude) {
    const check = validateCoordinates(latitude, longitude);
    if (!check.valid) {
        throw new Error(`Invalid coordinates for GeoJSON Point: ${check.reason}`);
    }
    return {
        type: 'Point',
        coordinates: [check.longitude, check.latitude]
    };
}

function buildOsmUrl(osmIdValue) {
    if (!osmIdValue || typeof osmIdValue !== 'string') return null;
    const m = osmIdValue.trim().match(/^(node|way|relation)\/(\d+)$/i);
    if (!m) return null;
    return `https://www.openstreetmap.org/${m[1].toLowerCase()}/${m[2]}`;
}

function normalizeOsmId(osmType, osmId) {
    if (!osmId) return null;
    const trimmed = String(osmId).trim();
    if (!trimmed) return null;
    if (/^(node|way|relation)\/\d+$/i.test(trimmed)) {
        return trimmed.toLowerCase();
    }
    const typeLower = osmType ? String(osmType).trim().toLowerCase() : null;
    if (typeLower && ['node', 'way', 'relation'].includes(typeLower) && /^\d+$/.test(trimmed)) {
        return `${typeLower}/${trimmed}`;
    }
    return trimmed;
}

/**
 * Transforms a single MySQL row from one of the 4 managed tables into either:
 *   - `{ include: true, doc }`
 *   - `{ include: false, excluded }`
 */
function transformFacilityRow(sourceTable, row, syncedAt = new Date()) {
    if (!MANAGED_SOURCE_TABLES.includes(sourceTable)) {
        throw new Error(`Unsupported facility source table: ${sourceTable}`);
    }

    if (sourceTable === 'hospitals') {
        const sourceId = String(row.hospital_id);
        const name = row.name ? String(row.name).trim() : '';
        if (!name) {
            return { include: false, excluded: { sourceTable, sourceId, sourceType: 'hospital', name: null, reason: 'Missing facility name' } };
        }
        const coords = validateCoordinates(row.latitude, row.longitude);
        if (!coords.valid) {
            return { include: false, excluded: { sourceTable, sourceId, sourceType: 'hospital', name, reason: coords.reason } };
        }
        const osmId = normalizeOsmId(null, row.osm_id);
        return {
            include: true,
            doc: {
                sourceId,
                sourceTable,
                sourceType: 'hospital',
                name,
                address: row.location || null,
                isOperational: true,
                verificationStatus: 'Verified',
                geometry: toGeoJsonPoint(coords.latitude, coords.longitude),
                references: {
                    mysqlId: Number(row.hospital_id),
                    hospitalId: Number(row.hospital_id),
                    shelterId: null,
                    reliefCenterId: null,
                    externalFacilityId: null
                },
                source: {
                    provider: 'mysql',
                    sourceName: osmId ? 'ReliefX Operational (OSM-linked)' : 'ReliefX Operational',
                    osmId,
                    osmUrl: buildOsmUrl(osmId),
                    license: osmId ? 'ODbL — © OpenStreetMap contributors' : null
                },
                syncedAt
            }
        };
    }

    if (sourceTable === 'shelters') {
        const sourceId = String(row.shelter_id);
        const name = row.name ? String(row.name).trim() : '';
        if (!name) {
            return { include: false, excluded: { sourceTable, sourceId, sourceType: 'shelter', name: null, reason: 'Missing facility name' } };
        }
        const coords = validateCoordinates(row.latitude, row.longitude);
        if (!coords.valid) {
            return { include: false, excluded: { sourceTable, sourceId, sourceType: 'shelter', name, reason: coords.reason } };
        }
        const osmId = normalizeOsmId(null, row.osm_id);
        return {
            include: true,
            doc: {
                sourceId,
                sourceTable,
                sourceType: 'shelter',
                name,
                address: row.address || null,
                isOperational: true,
                verificationStatus: 'Verified',
                geometry: toGeoJsonPoint(coords.latitude, coords.longitude),
                references: {
                    mysqlId: Number(row.shelter_id),
                    hospitalId: null,
                    shelterId: Number(row.shelter_id),
                    reliefCenterId: null,
                    externalFacilityId: null
                },
                source: {
                    provider: 'mysql',
                    sourceName: osmId ? 'ReliefX Operational (OSM-linked)' : 'ReliefX Operational',
                    osmId,
                    osmUrl: buildOsmUrl(osmId),
                    license: osmId ? 'ODbL — © OpenStreetMap contributors' : null
                },
                syncedAt
            }
        };
    }

    if (sourceTable === 'relief_centers') {
        const sourceId = String(row.id);
        const name = row.center_name ? String(row.center_name).trim() : '';
        if (!name) {
            return { include: false, excluded: { sourceTable, sourceId, sourceType: 'relief_center', name: null, reason: 'Missing facility name' } };
        }
        const coords = validateCoordinates(row.latitude, row.longitude);
        if (!coords.valid) {
            return { include: false, excluded: { sourceTable, sourceId, sourceType: 'relief_center', name, reason: coords.reason } };
        }
        return {
            include: true,
            doc: {
                sourceId,
                sourceTable,
                sourceType: 'relief_center',
                name,
                address: row.location || null,
                isOperational: true,
                verificationStatus: 'Verified',
                geometry: toGeoJsonPoint(coords.latitude, coords.longitude),
                references: {
                    mysqlId: Number(row.id),
                    hospitalId: row.hos_id ? Number(row.hos_id) : null,
                    shelterId: row.shel_id ? Number(row.shel_id) : null,
                    reliefCenterId: Number(row.id),
                    externalFacilityId: null
                },
                source: {
                    provider: 'mysql',
                    sourceName: 'ReliefX Operational',
                    osmId: null,
                    osmUrl: null,
                    license: null
                },
                syncedAt
            }
        };
    }

    // external_facilities (OSM staged/verified records)
    const sourceId = String(row.ext_facility_id);
    const sourceType = row.facility_type ? String(row.facility_type).trim().toLowerCase() : 'emergency_facility';
    const name = row.facility_name ? String(row.facility_name).trim() : '';

    if (row.promoted_hospital_id !== null && row.promoted_hospital_id !== undefined) {
        return {
            include: false,
            excluded: {
                sourceTable,
                sourceId,
                sourceType,
                name,
                reason: `Promoted to hospitals.hospital_id=${row.promoted_hospital_id} (deduplicated against operational hospital)`
            }
        };
    }
    if (row.promoted_shelter_id !== null && row.promoted_shelter_id !== undefined) {
        return {
            include: false,
            excluded: {
                sourceTable,
                sourceId,
                sourceType,
                name,
                reason: `Promoted to shelters.shelter_id=${row.promoted_shelter_id} (deduplicated against operational shelter)`
            }
        };
    }
    if (String(row.verification_status || '').trim() === 'Rejected') {
        return {
            include: false,
            excluded: {
                sourceTable,
                sourceId,
                sourceType,
                name,
                reason: 'Verification status is Rejected'
            }
        };
    }
    if (!name) {
        return {
            include: false,
            excluded: { sourceTable, sourceId, sourceType, name: null, reason: 'Missing facility name' }
        };
    }
    const coords = validateCoordinates(row.latitude, row.longitude);
    if (!coords.valid) {
        return {
            include: false,
            excluded: { sourceTable, sourceId, sourceType, name, reason: coords.reason }
        };
    }

    const verificationStatus = String(row.verification_status || 'Unverified').trim() === 'Verified'
        ? 'Verified'
        : 'Unverified';
    const osmId = normalizeOsmId(row.osm_type, row.osm_id);

    return {
        include: true,
        doc: {
            sourceId,
            sourceTable,
            sourceType,
            name,
            address: row.address || row.locality || null,
            // External OSM records are NEVER marked operational until explicitly promoted into MySQL operational tables
            isOperational: false,
            verificationStatus,
            geometry: toGeoJsonPoint(coords.latitude, coords.longitude),
            references: {
                mysqlId: Number(row.ext_facility_id),
                hospitalId: null,
                shelterId: null,
                reliefCenterId: null,
                externalFacilityId: Number(row.ext_facility_id)
            },
            source: {
                provider: 'osm',
                sourceName: row.source_name || 'OpenStreetMap (Overpass API)',
                osmId,
                osmUrl: row.source_url || buildOsmUrl(osmId),
                license: row.source_license || 'ODbL — © OpenStreetMap contributors'
            },
            syncedAt
        }
    };
}

/**
 * Ensures required indexes exist on `geo_facilities`:
 *   1. `geometry_2dsphere`: 2dsphere geospatial index on `geometry`
 *   2. `uniq_source_table_id`: unique compound index on `{ sourceTable: 1, sourceId: 1 }`
 */
async function ensureGeoFacilityIndexes(mongoDb) {
    const col = mongoDb.collection(COLLECTION_NAME);
    await col.createIndex({ geometry: '2dsphere' }, { name: 'geometry_2dsphere' });
    await col.createIndex(
        { sourceTable: 1, sourceId: 1 },
        { unique: true, name: 'uniq_source_table_id' }
    );
    return col.indexes();
}

/**
 * Reads all facility rows from MySQL (source of truth).
 */
async function fetchSourceFacilitiesFromMySql(mysqlDb) {
    const [hospitals] = await mysqlDb.query(
        'SELECT hospital_id, name, location, latitude, longitude, osm_id FROM hospitals ORDER BY hospital_id ASC'
    );
    const [shelters] = await mysqlDb.query(
        'SELECT shelter_id, name, address, latitude, longitude, osm_id FROM shelters ORDER BY shelter_id ASC'
    );
    const [reliefCenters] = await mysqlDb.query(
        'SELECT id, center_name, location, latitude, longitude, hos_id, shel_id, res_id FROM relief_centers ORDER BY id ASC'
    );
    const [externalFacilities] = await mysqlDb.query(
        `SELECT ext_facility_id, osm_id, osm_type, source_name, source_url, source_license,
                facility_name, facility_type, latitude, longitude, address, locality,
                verification_status, promoted_hospital_id, promoted_shelter_id
         FROM external_facilities
         ORDER BY ext_facility_id ASC`
    );

    return {
        hospitals,
        shelters,
        relief_centers: reliefCenters,
        external_facilities: externalFacilities
    };
}

/**
 * Synchronizes all valid MySQL facilities into MongoDB `geo_facilities`.
 *
 * Guarantees:
 *   - Idempotent upserts keyed by `{ sourceTable, sourceId }` (zero duplicates).
 *   - Updates existing coordinates/metadata when MySQL source data changes.
 *   - Removes ONLY stale managed MySQL records (deleted, promoted, rejected, or
 *     whose coordinates became invalid/missing) — never deletes unrelated MongoDB
 *     documents whose `sourceTable` is not in `MANAGED_SOURCE_TABLES`.
 */
async function syncFacilitiesToMongo(mysqlDb, mongoDb, options = {}) {
    const syncedAt = options.syncedAt instanceof Date ? options.syncedAt : new Date();
    const pruneStale = options.pruneStale !== false;

    const indexes = await ensureGeoFacilityIndexes(mongoDb);
    const col = mongoDb.collection(COLLECTION_NAME);
    const sourceData = await fetchSourceFacilitiesFromMySql(mysqlDb);

    const docsToUpsert = [];
    const excluded = [];
    const validKeySet = new Set();

    for (const tableName of MANAGED_SOURCE_TABLES) {
        const rows = sourceData[tableName] || [];
        for (const row of rows) {
            const result = transformFacilityRow(tableName, row, syncedAt);
            if (result.include) {
                docsToUpsert.push(result.doc);
                validKeySet.add(`${result.doc.sourceTable}:${result.doc.sourceId}`);
            } else {
                excluded.push(result.excluded);
            }
        }
    }

    let upsertedCount = 0;
    let matchedCount = 0;
    let modifiedCount = 0;

    if (docsToUpsert.length > 0) {
        const ops = docsToUpsert.map(doc => ({
            updateOne: {
                filter: { sourceTable: doc.sourceTable, sourceId: doc.sourceId },
                update: { $set: doc },
                upsert: true
            }
        }));
        const bulkRes = await col.bulkWrite(ops, { ordered: false });
        upsertedCount = bulkRes.upsertedCount || 0;
        matchedCount = bulkRes.matchedCount || 0;
        modifiedCount = bulkRes.modifiedCount || 0;
    }

    // Safe stale-record cleanup: inspect ONLY documents with managed MySQL sourceTable
    let staleRemovedCount = 0;
    const staleRemoved = [];
    if (pruneStale) {
        const existingManaged = await col.find(
            { sourceTable: { $in: MANAGED_SOURCE_TABLES } },
            { projection: { _id: 1, sourceTable: 1, sourceId: 1, name: 1 } }
        ).toArray();

        const staleIds = [];
        for (const item of existingManaged) {
            const key = `${item.sourceTable}:${item.sourceId}`;
            if (!validKeySet.has(key)) {
                staleIds.push(item._id);
                staleRemoved.push({
                    sourceTable: item.sourceTable,
                    sourceId: item.sourceId,
                    name: item.name || null
                });
            }
        }

        if (staleIds.length > 0) {
            const delRes = await col.deleteMany({ _id: { $in: staleIds } });
            staleRemovedCount = delRes.deletedCount || 0;
        }
    }

    const totalCollectionCount = await col.countDocuments();
    const managedCollectionCount = await col.countDocuments({
        sourceTable: { $in: MANAGED_SOURCE_TABLES }
    });

    const summaryByTable = {};
    for (const tableName of MANAGED_SOURCE_TABLES) {
        summaryByTable[tableName] = {
            sourceRows: (sourceData[tableName] || []).length,
            synchronized: docsToUpsert.filter(d => d.sourceTable === tableName).length,
            excluded: excluded.filter(e => e.sourceTable === tableName).length
        };
    }

    return {
        collection: COLLECTION_NAME,
        syncedAt: syncedAt.toISOString(),
        sourceTotalRows: Object.values(sourceData).reduce((sum, arr) => sum + arr.length, 0),
        synchronizedCount: docsToUpsert.length,
        excludedCount: excluded.length,
        upsertedCount,
        matchedCount,
        modifiedCount,
        staleRemovedCount,
        staleRemoved,
        totalCollectionCount,
        managedCollectionCount,
        summaryByTable,
        indexes: indexes.map(i => ({ name: i.name, key: i.key, unique: Boolean(i.unique) })),
        synchronized: docsToUpsert.map(d => ({
            sourceTable: d.sourceTable,
            sourceId: d.sourceId,
            sourceType: d.sourceType,
            name: d.name,
            verificationStatus: d.verificationStatus,
            isOperational: d.isOperational,
            coordinates: d.geometry.coordinates,
            osmId: d.source.osmId
        })),
        excluded
    };
}

module.exports = {
    COLLECTION_NAME,
    MANAGED_SOURCE_TABLES,
    validateCoordinates,
    toGeoJsonPoint,
    transformFacilityRow,
    ensureGeoFacilityIndexes,
    fetchSourceFacilitiesFromMySql,
    syncFacilitiesToMongo
};
