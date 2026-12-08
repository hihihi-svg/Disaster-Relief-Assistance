/**
 * =============================================================================
 * RELIEFX — MONGODB ATLAS CONNECTION MODULE (CommonJS)
 * Official MongoDB Node.js Driver | Target Database: reliefx_intelligence
 * Keeps MySQL (db.js) completely untouched as the relational ACID store.
 * =============================================================================
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { MongoClient, ServerApiVersion } = require('mongodb');

const DEFAULT_DB_NAME = 'reliefx_intelligence';

let client = null;
let dbInstance = null;

function getMongoDbName() {
    return (process.env.MONGODB_DB_NAME || DEFAULT_DB_NAME).trim();
}

/**
 * Connects (or reuses an active connection) to the MongoDB Atlas cluster
 * and returns the `reliefx_intelligence` Db handle.
 */
async function connectMongo(dbName = getMongoDbName()) {
    const uri = (process.env.MONGODB_URI || '').trim();
    if (!uri) {
        throw new Error('MONGODB_URI environment variable is not configured in .env');
    }

    if (!client) {
        client = new MongoClient(uri, {
            serverApi: {
                version: ServerApiVersion.v1,
                strict: true,
                deprecationErrors: true
            },
            serverSelectionTimeoutMS: 10000
        });
        await client.connect();
    }

    dbInstance = client.db(dbName);
    return dbInstance;
}

/**
 * Returns the active Db handle, connecting lazily if needed.
 */
async function getMongoDb(dbName = getMongoDbName()) {
    if (dbInstance && dbInstance.databaseName === dbName) {
        return dbInstance;
    }
    return connectMongo(dbName);
}

/**
 * Verifies MongoDB Atlas connectivity using the official `{ ping: 1 }` command.
 */
async function pingMongo(dbName = getMongoDbName()) {
    const db = await connectMongo(dbName);
    return db.command({ ping: 1 });
}

/**
 * Cleanly closes the MongoDB client connection and resets cached handles.
 */
async function closeMongo() {
    if (client) {
        try {
            await client.close();
        } finally {
            client = null;
            dbInstance = null;
        }
    }
}

module.exports = {
    DEFAULT_DB_NAME,
    getMongoDbName,
    connectMongo,
    getMongoDb,
    pingMongo,
    closeMongo
};
