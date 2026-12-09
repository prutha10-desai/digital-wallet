'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { withTransaction, closePool } = require('./db');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'db', 'migrations');

/** Applies every .sql file in db/migrations that has not been applied yet, in order. */
async function migrate({ log = console.log } = {}) {
  await withTransaction(async (client) => {
    // Only one process migrates at a time.
    await client.query('SELECT pg_advisory_xact_lock(4242)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const { rows } = await client.query('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.name));
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();

    for (const file of files) {
      if (applied.has(file)) continue;
      log(`Applying migration ${file}`);
      await client.query(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    }
  });
}

if (require.main === module) {
  migrate()
    .then(() => console.log('Migrations up to date'))
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exitCode = 1;
    })
    .finally(closePool);
}

module.exports = { migrate };
