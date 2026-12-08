/**
 * =============================================================================
 * RELIEFX PHASE 3 — STEP 4C: REGIONAL FACILITY ACQUISITION & SYNC CLI
 *
 * Usage:
 *   node scripts/acquire_regional_facilities.js --dry-run
 *   node scripts/acquire_regional_facilities.js --live --max-records=50
 *
 * Flags:
 *   --dry-run            Default safe mode: zero writes to MySQL or MongoDB.
 *   --live               Persist new unverified OSM candidates to MySQL
 *                        `external_facilities` and sync to MongoDB `geo_facilities`.
 *   --max-records=N      Maximum new candidate facilities per run (default: 60).
 *   --buffer-km=N        Discovery search buffer around hazard bboxes (default: 25).
 *   --max-tiles=N        Maximum Overpass query tiles per run (default: 8).
 * =============================================================================
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mysql = require('mysql2/promise');

const { connectMongo, closeMongo, getMongoDbName } = require('../mongo');
const { acquireRegionalFacilities } = require('../services/regionalFacilityAcquisitionService');

function parseCliArgs(argv) {
    const args = {
        dryRun: true,
        maxRecords: 60,
        bufferKm: 25,
        maxTotalTiles: 8,
        maxElementsPerTile: 20
    };

    for (const token of argv.slice(2)) {
        if (token === '--live' || token === '--persist') {
            args.dryRun = false;
        } else if (token === '--dry-run') {
            args.dryRun = true;
        } else if (token.startsWith('--max-records=')) {
            args.maxRecords = parseInt(token.split('=')[1], 10) || 60;
        } else if (token.startsWith('--buffer-km=')) {
            args.bufferKm = parseFloat(token.split('=')[1]);
        } else if (token.startsWith('--max-tiles=')) {
            args.maxTotalTiles = parseInt(token.split('=')[1], 10) || 8;
        } else if (token.startsWith('--max-per-tile=')) {
            args.maxElementsPerTile = parseInt(token.split('=')[1], 10) || 20;
        }
    }
    return args;
}

async function main() {
    const cliOptions = parseCliArgs(process.argv);
    let mysqlDb = null;

    try {
        mysqlDb = await mysql.createConnection({
            host: process.env.DB_HOST || 'localhost',
            user: process.env.DB_USER,
            password: process.env.DB_PASSWORD,
            database: process.env.DB_NAME
        });

        const dbName = getMongoDbName();
        const mongoDb = await connectMongo(dbName);

        const report = await acquireRegionalFacilities({
            mysqlDb,
            mongoDb,
            options: cliOptions
        });

        console.log('=== RELIEFX REGIONAL FACILITY ACQUISITION REPORT ===');
        console.log(JSON.stringify({ database: dbName, ...report }, null, 2));
    } catch (err) {
        const safeMsg = String(err.message || 'Unknown error').replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, '[REDACTED_URI]');
        console.error(`REGIONAL_ACQUISITION_ERROR: ${safeMsg}`);
        process.exitCode = 1;
    } finally {
        if (mysqlDb) {
            try { await mysqlDb.end(); } catch (_) {}
        }
        await closeMongo();
    }
}

main();
