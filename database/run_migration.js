const fs = require('fs');
const path = require('path');
const db = require('../db');

async function runMigration(filePath) {
    const absPath = path.resolve(filePath);
    const sql = fs.readFileSync(absPath, 'utf8');
    // Strip single-line SQL comments and split statements safely
    const cleaned = sql.replace(/--[^\r\n]*/g, '');
    const statements = [];
    let current = '';
    let inSingleQuote = false;
    for (let i = 0; i < cleaned.length; i++) {
        const ch = cleaned[i];
        if (ch === "'" && cleaned[i - 1] !== '\\') {
            inSingleQuote = !inSingleQuote;
            current += ch;
        } else if (ch === ';' && !inSingleQuote) {
            const stmt = current.trim();
            if (stmt) statements.push(stmt);
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) statements.push(current.trim());

    for (const stmt of statements) {
        await db.query(stmt);
    }
    console.log(`Applied ${statements.length} SQL statements from ${path.basename(absPath)}`);
}

if (require.main === module) {
    const target = process.argv[2];
    if (!target) {
        console.error('Usage: node database/run_migration.js <migration.sql>');
        process.exit(1);
    }
    runMigration(target)
        .then(() => process.exit(0))
        .catch(err => {
            console.error('Migration failed:', err);
            process.exit(1);
        });
}

module.exports = { runMigration };
