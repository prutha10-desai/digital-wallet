'use strict';

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDatabase, startServer, newKey, db } = require('./helpers');

let api;
let stop;

before(async () => {
  ({ api, stop } = await startServer());
});

beforeEach(resetDatabase);

after(async () => {
  await stop();
  await db.closePool();
});

async function assertReconciled() {
  const res = await api.reconcile();
  assert.equal(res.status, 200, `reconciliation failed: ${JSON.stringify(res.body, null, 2)}`);
  assert.equal(res.body.ok, true);
  return res.body;
}

describe('basic wallet flows', () => {
  it('signs up, adds money and shows balance and history', async () => {
    const asha = await api.createUser('Asha');
    assert.equal(await api.balance(asha), 0);

    const res = await api.topUp(asha, 50_000);
    assert.equal(res.status, 201);
    assert.equal(res.body.balance, 50_000);
    assert.equal(res.body.transaction.kind, 'TOPUP');

    const history = await api.request('GET', '/me/transactions', { token: asha.token });
    assert.equal(history.body.entries.length, 1);
    assert.deepEqual(
      {
        kind: history.body.entries[0].kind,
        direction: history.body.entries[0].direction,
        amount: history.body.entries[0].amount,
        counterparty: history.body.entries[0].counterparty,
      },
      { kind: 'TOPUP', direction: 'CREDIT', amount: 50_000, counterparty: { type: 'BANK' } },
    );
    await assertReconciled();
  });

  it('pays another user and records it on both sides', async () => {
    const asha = await api.createUser('Asha');
    const ravi = await api.createUser('Ravi');
    await api.topUp(asha, 10_000);

    const res = await api.transfer(asha, ravi, 2_550, { note: 'Chai and samosa' });
    assert.equal(res.status, 201);
    assert.equal(res.body.balance, 7_450);
    assert.equal(await api.balance(ravi), 2_550);

    const raviHistory = await api.request('GET', '/me/transactions', { token: ravi.token });
    const entry = raviHistory.body.entries[0];
    assert.equal(entry.direction, 'CREDIT');
    assert.equal(entry.note, 'Chai and samosa');
    assert.deepEqual(entry.counterparty, { type: 'USER', id: asha.id, name: 'Asha' });

    const ashaHistory = await api.request('GET', '/me/transactions', { token: asha.token });
    assert.equal(ashaHistory.body.entries[0].direction, 'DEBIT');
    assert.equal(ashaHistory.body.entries[0].balanceAfter, 7_450);
    await assertReconciled();
  });

  it('paginates history with a cursor', async () => {
    const asha = await api.createUser('Asha');
    for (let i = 1; i <= 5; i++) await api.topUp(asha, i * 100);

    const page1 = await api.request('GET', '/me/transactions?limit=2', { token: asha.token });
    assert.deepEqual(page1.body.entries.map((e) => e.amount), [500, 400]);
    const page2 = await api.request('GET', `/me/transactions?limit=2&cursor=${page1.body.nextCursor}`, { token: asha.token });
    assert.deepEqual(page2.body.entries.map((e) => e.amount), [300, 200]);
    const page3 = await api.request('GET', `/me/transactions?limit=2&cursor=${page2.body.nextCursor}`, { token: asha.token });
    assert.deepEqual(page3.body.entries.map((e) => e.amount), [100]);
    assert.equal(page3.body.nextCursor, null);
  });
});

describe('balance never goes below zero', () => {
  it('rejects a payment larger than the balance and changes nothing', async () => {
    const asha = await api.createUser('Asha');
    const ravi = await api.createUser('Ravi');
    await api.topUp(asha, 1_000);

    const res = await api.transfer(asha, ravi, 1_001);
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'INSUFFICIENT_FUNDS');
    assert.equal(await api.balance(asha), 1_000);
    assert.equal(await api.balance(ravi), 0);
    await assertReconciled();
  });

  it('allows spending the exact balance down to zero', async () => {
    const asha = await api.createUser('Asha');
    const ravi = await api.createUser('Ravi');
    await api.topUp(asha, 1_000);
    assert.equal((await api.transfer(asha, ravi, 1_000)).status, 201);
    assert.equal(await api.balance(asha), 0);
  });

  it('the database itself refuses a negative wallet balance', async () => {
    const asha = await api.createUser('Asha');
    await assert.rejects(
      db.query('UPDATE accounts SET balance = -1 WHERE user_id = $1', [asha.id]),
      /user_wallet_non_negative/,
    );
  });
});

describe('a request sent twice is carried out once', () => {
  it('replays the original response for a retried transfer', async () => {
    const asha = await api.createUser('Asha');
    const ravi = await api.createUser('Ravi');
    await api.topUp(asha, 10_000);
    const key = newKey();

    const first = await api.transfer(asha, ravi, 3_000, { key });
    const retry = await api.transfer(asha, ravi, 3_000, { key });

    assert.equal(first.status, 201);
    assert.equal(first.replayed, 'false');
    assert.equal(retry.status, 201);
    assert.equal(retry.replayed, 'true');
    assert.deepEqual(retry.body, first.body);
    assert.equal(await api.balance(asha), 7_000);
    assert.equal(await api.balance(ravi), 3_000);
  });

  it('carries out exactly one payment when 50 copies arrive at the same moment', async () => {
    const asha = await api.createUser('Asha');
    const ravi = await api.createUser('Ravi');
    await api.topUp(asha, 10_000);
    const key = newKey();

    const results = await Promise.all(
      Array.from({ length: 50 }, () => api.transfer(asha, ravi, 1_000, { key })),
    );

    assert.ok(results.every((r) => r.status === 201));
    assert.equal(results.filter((r) => r.replayed === 'false').length, 1);
    const ids = new Set(results.map((r) => r.body.transaction.id));
    assert.equal(ids.size, 1, 'every copy must point at the same transaction');
    assert.equal(await api.balance(asha), 9_000);
    assert.equal(await api.balance(ravi), 1_000);
    await assertReconciled();
  });

  it('replays a failed attempt too, instead of retrying it later', async () => {
    const asha = await api.createUser('Asha');
    const ravi = await api.createUser('Ravi');
    const key = newKey();

    const first = await api.transfer(asha, ravi, 500, { key });
    assert.equal(first.status, 422);

    await api.topUp(asha, 1_000);
    const retry = await api.transfer(asha, ravi, 500, { key });
    assert.equal(retry.status, 422, 'a retry must return the original outcome');
    assert.equal(retry.replayed, 'true');
    assert.equal(await api.balance(ravi), 0);
  });

  it('refuses to reuse a key for a different payment', async () => {
    const asha = await api.createUser('Asha');
    const ravi = await api.createUser('Ravi');
    await api.topUp(asha, 10_000);
    const key = newKey();

    await api.transfer(asha, ravi, 1_000, { key });
    const reused = await api.transfer(asha, ravi, 2_000, { key });
    assert.equal(reused.status, 422);
    assert.equal(reused.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal(await api.balance(ravi), 1_000);
  });

  it('keys are per user, so two users can pick the same key', async () => {
    const asha = await api.createUser('Asha');
    const ravi = await api.createUser('Ravi');
    const key = newKey();
    assert.equal((await api.topUp(asha, 100, { key })).status, 201);
    assert.equal((await api.topUp(ravi, 100, { key })).status, 201);
  });

  it('never credits the same bank reference twice, even with a new key', async () => {
    const asha = await api.createUser('Asha');
    const first = await api.topUp(asha, 5_000, { bankReference: 'UTR-123' });
    const dup = await api.topUp(asha, 5_000, { bankReference: 'UTR-123' });
    assert.equal(first.status, 201);
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'DUPLICATE_BANK_REFERENCE');
    assert.equal(await api.balance(asha), 5_000);
  });
});

describe('many payments at the same moment leave every balance correct', () => {
  it('exactly as many payments succeed as the balance allows', async () => {
    const asha = await api.createUser('Asha');
    const ravi = await api.createUser('Ravi');
    await api.topUp(asha, 10_000); // enough for exactly 10 payments of 1,000

    const results = await Promise.all(
      Array.from({ length: 50 }, () => api.transfer(asha, ravi, 1_000)),
    );

    assert.equal(results.filter((r) => r.status === 201).length, 10);
    assert.equal(results.filter((r) => r.status === 422).length, 40);
    assert.equal(await api.balance(asha), 0);
    assert.equal(await api.balance(ravi), 10_000);
    await assertReconciled();
  });

  it('random transfers in every direction conserve money and never deadlock', async () => {
    const users = [];
    for (let i = 0; i < 8; i++) users.push(await api.createUser(`User ${i}`));
    await Promise.all(users.map((u) => api.topUp(u, 5_000)));
    const totalBefore = 8 * 5_000;

    // Opposite-direction transfers (A->B while B->A) are exactly what causes
    // deadlocks without a consistent lock order.
    const requests = [];
    for (let i = 0; i < 300; i++) {
      const from = users[i % users.length];
      let to = users[Math.floor(Math.random() * users.length)];
      if (to === from) to = users[(i + 1) % users.length];
      const amount = 1 + Math.floor(Math.random() * 2_000);
      const key = newKey();
      requests.push(api.transfer(from, to, amount, { key }));
      if (i % 5 === 0) requests.push(api.transfer(from, to, amount, { key })); // flaky-network duplicate
    }
    const results = await Promise.all(requests);

    assert.ok(
      results.every((r) => r.status === 201 || r.status === 422),
      `unexpected statuses: ${[...new Set(results.map((r) => r.status))]}`,
    );
    const balances = await Promise.all(users.map((u) => api.balance(u)));
    assert.ok(balances.every((b) => b >= 0));
    assert.equal(balances.reduce((a, b) => a + b, 0), totalBefore);

    const report = await assertReconciled();
    assert.equal(report.checks.moneyConserved.inWallets, totalBefore);
  });
});

describe('every rupee is traceable', () => {
  it('reconciliation reports totals and per-day figures', async () => {
    const asha = await api.createUser('Asha');
    const ravi = await api.createUser('Ravi');
    await api.topUp(asha, 7_000);
    await api.transfer(asha, ravi, 2_000);

    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const report = (await api.reconcile(`?date=${today}`)).body;
    assert.equal(report.ok, true);
    assert.equal(report.checks.moneyConserved.loadedFromBank, 7_000);
    assert.deepEqual(report.day.topups, { count: 1, total: 7_000 });
    assert.deepEqual(report.day.transfers, { count: 1, total: 2_000 });
  });

  it('the ledger is append-only', async () => {
    const asha = await api.createUser('Asha');
    await api.topUp(asha, 1_000);
    await assert.rejects(db.query('UPDATE ledger_entries SET amount = 999999'), /append-only/);
    await assert.rejects(db.query('DELETE FROM ledger_entries'), /append-only/);
  });

  it('the database rejects an unbalanced transaction at commit', async () => {
    const asha = await api.createUser('Asha');
    await assert.rejects(
      db.withTransaction(async (client) => {
        const { rows: [acct] } = await client.query('SELECT id FROM accounts WHERE user_id = $1', [asha.id]);
        const { rows: [txn] } = await client.query(
          "INSERT INTO transactions (kind, amount, initiated_by) VALUES ('TRANSFER', 100, $1) RETURNING id",
          [asha.id],
        );
        await client.query(
          'INSERT INTO ledger_entries (transaction_id, account_id, amount, balance_after) VALUES ($1, $2, 100, 100)',
          [txn.id, acct.id],
        );
      }),
      /unbalanced/,
    );
  });
});

describe('input validation and auth', () => {
  it('requires an API key', async () => {
    const res = await api.request('GET', '/me/balance');
    assert.equal(res.status, 401);
    const bad = await api.request('GET', '/me/balance', { token: 'wk_nope' });
    assert.equal(bad.status, 401);
  });

  it('requires an Idempotency-Key on money-moving requests', async () => {
    const asha = await api.createUser('Asha');
    const res = await api.request('POST', '/topups', { token: asha.token, body: { amount: 100, bankReference: 'X' } });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  });

  it('rejects bad amounts', async () => {
    const asha = await api.createUser('Asha');
    const ravi = await api.createUser('Ravi');
    for (const amount of [0, -100, 10.5, '100', null, 1e20]) {
      const res = await api.request('POST', '/transfers', {
        token: asha.token,
        idempotencyKey: newKey(),
        body: { toUserId: ravi.id, amount },
      });
      assert.equal(res.status, 400, `amount ${amount} should be rejected`);
    }
  });

  it('rejects paying yourself or an unknown user', async () => {
    const asha = await api.createUser('Asha');
    await api.topUp(asha, 1_000);
    const self = await api.transfer(asha, asha, 100);
    assert.equal(self.body.error.code, 'SELF_TRANSFER');
    const ghost = await api.transfer(asha, { id: '00000000-0000-4000-8000-000000000000' }, 100);
    assert.equal(ghost.status, 404);
    assert.equal(await api.balance(asha), 1_000);
  });

  it('protects the reconciliation endpoint', async () => {
    const res = await api.request('GET', '/admin/reconciliation');
    assert.equal(res.status, 401);
  });
});
