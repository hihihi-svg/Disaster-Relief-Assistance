/**
 * =============================================================================
 * RELIEFX PHASE 3 — STANDALONE GEOSPATIAL FACILITY SYNC & VERIFICATION SCRIPT
 *
 * Usage:
 *   node scripts/sync_geo_facilities.js
 *
 * Synchronizes valid MySQL facility records (`hospitals`, `shelters`,
 * `relief_centers`, `external_facilities`) into MongoDB Atlas
 * `reliefx_intelligence.geo_facilities` with `2dsphere` + unique compound
 * indexes, verifies stored GeoJSON documents against MySQL source data,
 * and closes both database connections cleanly.
 * =============================================================================
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mysql = require('mysql2/promise');
const { connectMongo, closeMongo, getMongoDbName } = require('../mongo');
const {
    COLLECTION_NAME,
    MANAGED_SOURCE_TABLES,
    syncFacilitiesToMongo
} = require('../services/geoFacilitySyncService');

async function verifyAgainstSource(mysqlDb, mongoDb) {
    const col = mongoDb.collection(COLLECTION_NAME);
    const docs = await col.find({ sourceTable: { $in: MANAGED_SOURCE_TABLES } })
        .sort({ sourceTable: 1, 'references.mysqlId': 1 })
        .toArray();

    const mismatches = [];
    for (const doc of docs) {
        if (!doc.geometry || doc.geometry.type !== 'Point' || !Array.isArray(doc.geometry.coordinates) || doc.geometry.coordinates.length !== 2) {
            mismatches.push(`${doc.sourceTable}#${doc.sourceId}: invalid GeoJSON geometry`);
            continue;
        }
        const [lon, lat] = doc.geometry.coordinates;
        let query = '';
        if (doc.sourceTable === 'hospitals') {
            query = 'SELECT name, latitude, longitude, osm_id FROM hospitals WHERE hospital_id = ?';
        } else if (doc.sourceTable === 'shelters') {
            query = 'SELECT name, latitude, longitude, osm_id FROM shelters WHERE shelter_id = ?';
        } else if (doc.sourceTable === 'relief_centers') {
            query = 'SELECT center_name AS name, latitude, longitude, NULL AS osm_id FROM relief_centers WHERE id = ?';
        } else if (doc.sourceTable === 'external_facilities') {
            query = 'SELECT facility_name AS name, latitude, longitude, osm_type, osm_id, verification_status FROM external_facilities WHERE ext_facility_id = ?';
        }
        const [rows] = await mysqlDb.query(query, [doc.references.mysqlId]);
        if (rows.length !== 1) {
            mismatches.push(`${doc.sourceTable}#${doc.sourceId}: MySQL source row missing`);
            continue;
        }
        const src = rows[0];
        if (Number(src.latitude) !== lat || Number(src.longitude) !== lon) {
            mismatches.push(`${doc.sourceTable}#${doc.sourceId}: coord mismatch Mongo=[${lon},${lat}] MySQL=[${src.longitude},${src.latitude}]`);
        }
        if (String(src.name).trim() !== doc.name) {
            mismatches.push(`${doc.sourceTable}#${doc.sourceId}: name mismatch Mongo='${doc.name}' MySQL='${src.name}'`);
        }
        if (doc.sourceTable === 'external_facilities') {
            if (doc.isOperational !== false) {
                mismatches.push(`${doc.sourceTable}#${doc.sourceId}: external facility must have isOperational=false`);
            }
            if (doc.verificationStatus !== src.verification_status) {
                mismatches.push(`${doc.sourceTable}#${doc.sourceId}: verificationStatus mismatch`);
            }
        }
    }

    return {
        checkedDocuments: docs.length,
        mismatches
    };
}

async function main() {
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

        const report = await syncFacilitiesToMongo(mysqlDb, mongoDb);
        const verification = await verifyAgainstSource(mysqlDb, mongoDb);

        console.log('=== RELIEFX GEOSPATIAL FACILITY SYNC REPORT ===');
        console.log(JSON.stringify({
            database: dbName,
            collection: report.collection,
            syncedAt: report.syncedAt,
            sourceTotalRows: report.sourceTotalRows,
            synchronizedCount: report.synchronizedCount,
            excludedCount: report.excludedCount,
            upsertedCount: report.upsertedCount,
            matchedCount: report.matchedCount,
            modifiedCount: report.modifiedCount,
            staleRemovedCount: report.staleRemovedCount,
            totalCollectionCount: report.totalCollectionCount,
            managedCollectionCount: report.managedCollectionCount,
            summaryByTable: report.summaryByTable,
            indexes: report.indexes,
            sourceVerification: verification,
            synchronized: report.synchronized,
            excluded: report.excluded
        }, null, 2));

        if (verification.mismatches.length > 0) {
            process.exitCode = 1;
        }
    } catch (err) {
        const safeMsg = String(err.message || 'Unknown error').replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, '[REDACTED_URI]');
        console.error(`GEO_SYNC_ERROR: ${safeMsg}`);
        process.exitCode = 1;
    } finally {
        if (mysqlDb) {
            try { await mysqlDb.end(); } catch (_) {}
        }
        await closeMongo();
    }
}

main();
