/**
 * =============================================================================
 * RELIEFX PHASE 3 — STEP 4A: REAL-WORLD HAZARD DATA INGESTION PIPELINE
 *
 * Usage:
 *   node scripts/ingest_hazard_data.js
 *
 * Pipeline Steps:
 *   1. Connects to MongoDB Atlas (`reliefx_intelligence`).
 *   2. Retrieves real-world India-relevant hazard events from GDACS REST API.
 *   3. Fetches GeoJSON geometries, classifies observed/forecast/risk/point types,
 *      and validates Polygon/MultiPolygon geometries via `hazardZoneService.js`.
 *   4. Performs idempotent upserts into `geo_hazard_zones` (all imported zones
 *      strictly remain `verificationStatus: "Unverified"` and `status: "Draft"`).
 *   5. Prints a complete structured ingestion report.
 *   6. Closes the MongoDB connection cleanly.
 * =============================================================================
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { connectMongo, closeMongo, getMongoDbName } = require('../mongo');
const {
    acquireGdacsHazardZones,
    ingestHazardZonesToMongo
} = require('../services/hazardDataSourceService');
const {
    FACILITIES_COLLECTION,
    HAZARD_ZONES_COLLECTION
} = require('../services/hazardZoneService');

async function runIngestion(options = {}) {
    const dbName = getMongoDbName();
    let mongoDb = null;

    try {
        mongoDb = await connectMongo(dbName);

        const acquisition = await acquireGdacsHazardZones(options);
        const report = await ingestHazardZonesToMongo(mongoDb, acquisition);

        const facilitiesCount = await mongoDb.collection(FACILITIES_COLLECTION).countDocuments();
        const hazardIndexes = (await mongoDb.collection(HAZARD_ZONES_COLLECTION).indexes()).map(i => i.name);

        const output = {
            database: dbName,
            collection: HAZARD_ZONES_COLLECTION,
            geoFacilitiesCountUnchanged: facilitiesCount,
            geoHazardZonesIndexes: hazardIndexes,
            ...report
        };

        console.log('=== RELIEFX REAL-WORLD HAZARD INGESTION REPORT ===');
        console.log(JSON.stringify(output, null, 2));

        return output;
    } catch (err) {
        const safeMsg = String(err.message || 'Unknown error').replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, '[REDACTED_URI]');
        console.error(`HAZARD_INGESTION_ERROR: ${safeMsg}`);
        process.exitCode = 1;
        return null;
    } finally {
        await closeMongo();
    }
}

if (require.main === module) {
    runIngestion();
}

module.exports = { runIngestion };
