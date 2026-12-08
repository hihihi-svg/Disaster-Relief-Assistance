/**
 * =============================================================================
 * RELIEFX — MONGODB ATLAS INITIAL SETUP & VERIFICATION SCRIPT
 * Connects to MongoDB Atlas, runs { ping: 1 }, creates the `reliefx_intelligence`
 * database with initial empty collection `geo_hazard_zones` (no fake records),
 * verifies creation, and closes the connection cleanly.
 * =============================================================================
 */

const { connectMongo, pingMongo, closeMongo, getMongoDbName } = require('../mongo');

const INITIAL_COLLECTION = 'geo_hazard_zones';

async function main() {
    const dbName = getMongoDbName();
    try {
        const db = await connectMongo(dbName);

        // 1. Verify connectivity with { ping: 1 }
        const pingResult = await pingMongo(dbName);
        console.log(`PING_RESULT: ok=${pingResult.ok}`);

        // 2. Check existing collections & create `geo_hazard_zones` if missing (zero fake documents)
        const existingBefore = await db.listCollections({ name: INITIAL_COLLECTION }).toArray();
        let createdNow = false;
        if (existingBefore.length === 0) {
            await db.createCollection(INITIAL_COLLECTION);
            createdNow = true;
        }

        // 3. Verify collection exists in `reliefx_intelligence`
        const existingAfter = await db.listCollections().toArray();
        const collectionNames = existingAfter.map(c => c.name);
        const hasCollection = collectionNames.includes(INITIAL_COLLECTION);
        const docCount = await db.collection(INITIAL_COLLECTION).countDocuments();

        // 4. Verify database appears in cluster listDatabases (if user has listDatabases privilege)
        let dbListed = null;
        try {
            const adminRes = await db.admin().listDatabases({ nameOnly: true });
            dbListed = adminRes.databases.some(d => d.name === dbName);
        } catch (privErr) {
            dbListed = 'skipped_privilege';
        }

        console.log(`DATABASE: ${db.databaseName} (listed_in_cluster=${dbListed})`);
        console.log(`COLLECTION: ${INITIAL_COLLECTION} (exists=${hasCollection}, created_now=${createdNow}, document_count=${docCount})`);
        console.log(`ALL_COLLECTIONS: ${JSON.stringify(collectionNames)}`);

        if (!hasCollection || pingResult.ok !== 1) {
            process.exitCode = 1;
        }
    } catch (err) {
        // Never print connection string or credentials in logs
        const safeMsg = String(err.message || 'Unknown error').replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, '[REDACTED_URI]');
        console.error(`MONGO_INIT_ERROR (${err.codeName || err.code || err.name}): ${safeMsg}`);
        process.exitCode = 1;
    } finally {
        await closeMongo();
        console.log('CONNECTION_CLOSED: true');
    }
}

main();
