const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const mysql = require('mysql2');

const dbHost = process.env.DB_HOST || 'localhost';
const dbUser = process.env.DB_USER || 'root';
const dbPassword = process.env.DB_PASSWORD !== undefined ? process.env.DB_PASSWORD : '';
const dbName = process.env.DB_NAME || 'reliefx_db';
const dbPort = parseInt(process.env.DB_PORT, 10) || 3306;

// Validate essential configuration
if (!process.env.DB_NAME && process.env.NODE_ENV === 'production') {
    console.error('FATAL: DB_NAME environment variable is required in production.');
    process.exit(1);
}

// Create a single canonical promise-based connection pool
const pool = mysql.createPool({
    host: dbHost,
    user: dbUser,
    password: dbPassword,
    database: dbName,
    port: dbPort,
    waitForConnections: true,
    connectionLimit: parseInt(process.env.DB_CONNECTION_LIMIT, 10) || 10,
    queueLimit: 0
});

// Export the single promise-based pool
module.exports = pool.promise();
