/**
 * =============================================================================
 * RELIEFX PHASE 3 — STEP 3: HAZARD ZONE INDEX INITIALIZATION & VERIFICATION
 *
 * Usage:
 *   node scripts/init_hazard_zone_indexes.js
 *
 * Ensures all geospatial and query indexes exist on MongoDB Atlas
 * `reliefx_intelligence.geo_hazard_zones` WITHOUT inserting any fake disaster
 * records. Verifies `geo_hazard_zones` (0 docs) and `geo_facilities` (untouched).
 * =============================================================================
 */

const { connectMongo, closeMongo, getMongoDbName } = require('../mongo');
const {
    HAZARD_ZONES_COLLECTION,
    FACILITIES_COLLECTION,
    ensureHazardZoneIndexes
} = require('../services/hazardZoneService');

async function main() {
    const dbName = getMongoDbName();
    try {
        const db = await connectMongo(dbName);
        const indexes = await ensureHazardZoneIndexes(db);

        const hazardCount = await db.collection(HAZARD_ZONES_COLLECTION).countDocuments();
        const facilityCount = await db.collection(FACILITIES_COLLECTION).countDocuments();
        const collections = (await db.listCollections().toArray()).map(c => c.name);

        console.log('=== RELIEFX HAZARD ZONE INDEX VERIFICATION ===');
        console.log(JSON.stringify({
            database: dbName,
            collections,
            geo_hazard_zones_count: hazardCount,
            geo_facilities_count: facilityCount,
            geo_hazard_zones_indexes: indexes.map(i => ({
                name: i.name,
                key: i.key,
                unique: Boolean(i.unique),
                ...(i['2dsphereIndexVersion'] ? { '2dsphereIndexVersion': i['2dsphereIndexVersion'] } : {})
            }))
        }, null, 2));
    } catch (err) {
        const safeMsg = String(err.message || 'Unknown error').replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, '[REDACTED_URI]');
        console.error(`HAZARD_INDEX_INIT_ERROR: ${safeMsg}`);
        process.exitCode = 1;
    } finally {
        await closeMongo();
    }
}

main();
