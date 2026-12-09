'use strict';

const crypto = require('node:crypto');
const { withTransaction } = require('./db');
const { AppError } = require('./errors');

function hashRequest(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/**
 * Executes `work` at most once per (userId, key).
 *
 * How it works, all inside ONE database transaction:
 *  1. INSERT the key. The primary key makes this atomic: if two identical
 *     requests race, the second INSERT waits for the first transaction to
 *     finish and then sees the conflict.
 *  2. If the key already existed, return the stored response (a replay). If it
 *     was used for a *different* request body, refuse.
 *  3. Otherwise run the work. Business errors (e.g. insufficient funds) are
 *     stored as the response too, so a retry gets the same answer.
 *  4. Save the response and COMMIT. The money movement and the idempotency
 *     record commit together, or not at all.
 *
 * @returns {Promise<{status: number, body: object, replayed: boolean}>}
 */
async function runIdempotent({ userId, key, requestHash }, work) {
  return withTransaction(async (client) => {
    const inserted = await client.query(
      `INSERT INTO idempotency_keys (user_id, key, request_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, key) DO NOTHING
       RETURNING key`,
      [userId, key, requestHash],
    );

    if (inserted.rowCount === 0) {
      const { rows } = await client.query(
        `SELECT request_hash, response_status, response_body
           FROM idempotency_keys WHERE user_id = $1 AND key = $2`,
        [userId, key],
      );
      const existing = rows[0];
      if (existing.request_hash !== requestHash) {
        throw new AppError(
          422,
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used for a different request. Use a new key for a new payment.',
        );
      }
      return { status: existing.response_status, body: existing.response_body, replayed: true };
    }

    await client.query('SAVEPOINT idempotent_work');
    let result;
    try {
      result = await work(client);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      await client.query('ROLLBACK TO SAVEPOINT idempotent_work');
      result = { status: err.status, body: err.toJSON() };
    }

    await client.query(
      `UPDATE idempotency_keys SET response_status = $3, response_body = $4
        WHERE user_id = $1 AND key = $2`,
      [userId, key, result.status, result.body],
    );

    return { ...result, replayed: false };
  });
}

module.exports = { runIdempotent, hashRequest };
