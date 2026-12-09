'use strict';

/**
 * Hammers a running server to show the guarantees hold under load.
 *
 *   npm run demo:concurrency
 *   BASE_URL=http://localhost:3000 ADMIN_TOKEN=dev-admin-token npm run demo:concurrency
 *
 * Scenario: Asha has ₹1,000. We fire 200 payments of ₹10 to Ravi at the same
 * moment, and send every payment TWICE (same Idempotency-Key), like a phone
 * on a bad network. Exactly 100 should go through, Asha ends at ₹0, and
 * reconciliation should pass.
 */

const crypto = require('node:crypto');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'dev-admin-token';

async function call(method, path, { token, key, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(BASE_URL + path, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json(), replayed: res.headers.get('Idempotent-Replayed') === 'true' };
}

async function createUser(name) {
  const res = await call('POST', '/users', { body: { name } });
  return { id: res.body.user.id, token: res.body.apiKey };
}

const rupees = (p) => `₹${(p / 100).toFixed(2)}`;

async function main() {
  const asha = await createUser('Asha (demo)');
  const ravi = await createUser('Ravi (demo)');
  await call('POST', '/topups', {
    token: asha.token,
    key: crypto.randomUUID(),
    body: { amount: 100_000, bankReference: `DEMO-${crypto.randomUUID()}` },
  });

  const payments = 200;
  const amount = 1_000; // ₹10
  console.log(`Asha has ₹1,000. Firing ${payments} payments of ${rupees(amount)}, each sent twice (${payments * 2} requests)...`);

  const started = Date.now();
  const requests = [];
  for (let i = 0; i < payments; i++) {
    const key = crypto.randomUUID();
    const body = { toUserId: ravi.id, amount };
    requests.push(call('POST', '/transfers', { token: asha.token, key, body }));
    requests.push(call('POST', '/transfers', { token: asha.token, key, body }));
  }
  const results = await Promise.all(requests);
  const elapsed = Date.now() - started;

  const executed = results.filter((r) => r.status === 201 && !r.replayed).length;
  const replays = results.filter((r) => r.replayed).length;
  const declined = new Set(results.filter((r) => r.status === 422).map((r) => r.body.error?.code));
  const balA = (await call('GET', '/me/balance', { token: asha.token })).body.balance;
  const balR = (await call('GET', '/me/balance', { token: ravi.token })).body.balance;
  const recon = await call('GET', '/admin/reconciliation', { token: ADMIN_TOKEN });

  console.log(`\nDone in ${elapsed} ms`);
  console.log(`  payments executed:      ${executed} (expected 100)`);
  console.log(`  duplicate replays:      ${replays}`);
  console.log(`  declined reasons:       ${[...declined].join(', ') || 'none'}`);
  console.log(`  Asha's balance:         ${rupees(balA)} (expected ₹0.00)`);
  console.log(`  Ravi's balance:         ${rupees(balR)} (expected ₹1000.00)`);
  console.log(`  reconciliation:         ${recon.body.ok ? 'PASSED' : 'FAILED'}`);

  const pass = executed === 100 && balA === 0 && balR === 100_000 && recon.body.ok;
  console.log(pass ? '\n✅ All guarantees held.' : '\n❌ Something is wrong.');
  process.exitCode = pass ? 0 : 1;
}

main().catch((err) => {
  console.error(`Demo failed: ${err.message}. Is the server running at ${BASE_URL}?`);
  process.exitCode = 1;
});
