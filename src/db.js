'use strict';

const { Pool, types } = require('pg');
const config = require('./config');

// Postgres BIGINT (OID 20) arrives as a string. Money in paise fits safely in a
// JS number up to ~9 * 10^15 paise, so parse it and fail loudly if it ever doesn't.
types.setTypeParser(20, (value) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`BIGINT ${value} exceeds safe integer range`);
  return n;
});

// Deadlock and serialization failures are safe to retry: the whole transaction
// was rolled back, so nothing happened.
const RETRYABLE_CODES = new Set(['40P01', '40001']);
const MAX_RETRIES = 5;

let pool;

function getPool() {
  if (!pool) {
    pool = new Pool({ connectionString: config.databaseUrl, max: config.dbPoolMax });
    pool.on('error', (err) => console.error('Idle database client error', err));
  }
  return pool;
}

function query(text, params) {
  return getPool().query(text, params);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs fn(client) inside BEGIN/COMMIT. Rolls back on any error and retries
 * automatically on deadlock / serialization failure.
 */
async function withTransaction(fn) {
  for (let attempt = 0; ; attempt++) {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (RETRYABLE_CODES.has(err.code) && attempt < MAX_RETRIES) {
        await sleep(5 * 2 ** attempt + Math.random() * 10);
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

async function closePool() {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}

module.exports = { query, withTransaction, getPool, closePool };
