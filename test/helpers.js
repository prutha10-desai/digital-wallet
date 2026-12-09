'use strict';

// Tests run against a real PostgreSQL database, because the guarantees we care
// about (locking, constraints, transactions) live in the database.
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgres://wallet:wallet@localhost:5432/wallet_test';
process.env.ADMIN_TOKEN = 'test-admin-token';
process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || '30';

const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { migrate } = require('../src/migrate');
const db = require('../src/db');

const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

async function resetDatabase() {
  await migrate({ log: () => {} });
  await db.query('TRUNCATE idempotency_keys, ledger_entries, transactions RESTART IDENTITY CASCADE');
  await db.query("DELETE FROM accounts WHERE kind = 'USER_WALLET'");
  await db.query('DELETE FROM users');
  await db.query("UPDATE accounts SET balance = 0 WHERE kind = 'BANK_SETTLEMENT'");
}

async function startServer() {
  const server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function request(method, path, { body, token, idempotencyKey } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const res = await fetch(baseUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text ? JSON.parse(text) : null,
      replayed: res.headers.get('Idempotent-Replayed'),
    };
  }

  const api = {
    request,
    async createUser(name) {
      const res = await request('POST', '/users', { body: { name } });
      if (res.status !== 201) throw new Error(`createUser failed: ${JSON.stringify(res.body)}`);
      return { id: res.body.user.id, name, token: res.body.apiKey };
    },
    topUp(user, amount, { key = newKey(), bankReference = `BANK-${crypto.randomUUID()}` } = {}) {
      return request('POST', '/topups', { token: user.token, idempotencyKey: key, body: { amount, bankReference } });
    },
    transfer(from, to, amount, { key = newKey(), note } = {}) {
      return request('POST', '/transfers', {
        token: from.token,
        idempotencyKey: key,
        body: { toUserId: to.id, amount, ...(note ? { note } : {}) },
      });
    },
    async balance(user) {
      const res = await request('GET', '/me/balance', { token: user.token });
      return res.body.balance;
    },
    reconcile(query = '') {
      return request('GET', `/admin/reconciliation${query}`, { token: ADMIN_TOKEN });
    },
  };

  return {
    api,
    async stop() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function newKey() {
  return `test-${crypto.randomUUID()}`;
}

module.exports = { resetDatabase, startServer, newKey, db };
