'use strict';

const db = require('../db');
const { AppError } = require('../errors');
const { generateApiKey, hashApiKey } = require('../auth');

const BANK_ACCOUNT_CODE = 'BANK_SETTLEMENT';

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

/** Creates a user and their wallet. The API key is returned once and never stored in plain text. */
async function createUser(name) {
  const apiKey = generateApiKey();
  return db.withTransaction(async (client) => {
    const { rows: [user] } = await client.query(
      'INSERT INTO users (name, api_key_hash) VALUES ($1, $2) RETURNING id, name, created_at',
      [name, hashApiKey(apiKey)],
    );
    await client.query("INSERT INTO accounts (user_id, kind) VALUES ($1, 'USER_WALLET')", [user.id]);
    return { user: { id: user.id, name: user.name, createdAt: user.created_at }, apiKey };
  });
}

async function findUser(userId) {
  const { rows } = await db.query('SELECT id, name FROM users WHERE id = $1', [userId]);
  if (rows.length === 0) throw new AppError(404, 'USER_NOT_FOUND', 'No user with that id');
  return rows[0];
}

// ---------------------------------------------------------------------------
// Money movement
// ---------------------------------------------------------------------------

async function walletAccountId(client, userId) {
  const { rows } = await client.query(
    "SELECT id FROM accounts WHERE user_id = $1 AND kind = 'USER_WALLET'",
    [userId],
  );
  return rows.length ? rows[0].id : null;
}

async function bankAccountId(client) {
  const { rows } = await client.query('SELECT id FROM accounts WHERE code = $1', [BANK_ACCOUNT_CODE]);
  if (rows.length === 0) throw new Error('Bank settlement account missing; run migrations');
  return rows[0].id;
}

/**
 * The single place where money moves. Must be called inside a transaction.
 *
 * 1. Lock both accounts with SELECT ... FOR UPDATE, always in ascending id
 *    order. A fixed lock order means two opposite transfers (A->B and B->A)
 *    can't deadlock each other.
 * 2. Check the balance while holding the lock, so no other payment can spend
 *    the same money in between (no double-spend).
 * 3. Write the transaction, update both balances, and write one debit + one
 *    credit ledger entry. The database checks that the entries sum to zero
 *    and that no user balance goes negative.
 */
async function postTransaction(client, { kind, amount, initiatedBy, fromAccountId, toAccountId, note = null, externalRef = null }) {
  const { rows: locked } = await client.query(
    'SELECT id, kind, balance FROM accounts WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE',
    [[fromAccountId, toAccountId]],
  );
  const from = locked.find((a) => a.id === fromAccountId);

  if (from.kind === 'USER_WALLET' && from.balance < amount) {
    throw new AppError(422, 'INSUFFICIENT_FUNDS', 'Your balance is too low for this payment', {
      balance: from.balance,
      requested: amount,
    });
  }

  const { rows: [txn] } = await client.query(
    `INSERT INTO transactions (kind, amount, initiated_by, note, external_ref)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, kind, amount, note, external_ref, created_at`,
    [kind, amount, initiatedBy, note, externalRef],
  );

  const { rows: [debited] } = await client.query(
    'UPDATE accounts SET balance = balance - $2 WHERE id = $1 RETURNING balance',
    [fromAccountId, amount],
  );
  const { rows: [credited] } = await client.query(
    'UPDATE accounts SET balance = balance + $2 WHERE id = $1 RETURNING balance',
    [toAccountId, amount],
  );

  await client.query(
    `INSERT INTO ledger_entries (transaction_id, account_id, amount, balance_after)
     VALUES ($1, $2, $3, $4), ($1, $5, $6, $7)`,
    [txn.id, fromAccountId, -amount, debited.balance, toAccountId, amount, credited.balance],
  );

  return { txn, fromBalance: debited.balance, toBalance: credited.balance };
}

function formatTransaction(txn) {
  return {
    id: txn.id,
    kind: txn.kind,
    amount: txn.amount,
    note: txn.note,
    bankReference: txn.external_ref,
    createdAt: txn.created_at,
  };
}

/** Money arrives from the bank into the user's wallet. Runs inside runIdempotent. */
async function topUp(client, { userId, amount, bankReference }) {
  const [bankId, walletId] = await Promise.all([bankAccountId(client), walletAccountId(client, userId)]);
  try {
    const { txn, toBalance } = await postTransaction(client, {
      kind: 'TOPUP',
      amount,
      initiatedBy: userId,
      fromAccountId: bankId,
      toAccountId: walletId,
      externalRef: bankReference,
    });
    return { status: 201, body: { transaction: formatTransaction(txn), balance: toBalance } };
  } catch (err) {
    if (err.code === '23505' && err.constraint === 'transactions_topup_external_ref_key') {
      throw new AppError(409, 'DUPLICATE_BANK_REFERENCE', 'This bank reference has already been credited');
    }
    throw err;
  }
}

/** One user pays another. Runs inside runIdempotent. */
async function transfer(client, { fromUserId, toUserId, amount, note }) {
  const [fromId, toId] = await Promise.all([
    walletAccountId(client, fromUserId),
    walletAccountId(client, toUserId),
  ]);
  if (!toId) throw new AppError(404, 'RECIPIENT_NOT_FOUND', 'No user with that id');

  const { txn, fromBalance } = await postTransaction(client, {
    kind: 'TRANSFER',
    amount,
    initiatedBy: fromUserId,
    fromAccountId: fromId,
    toAccountId: toId,
    note,
  });
  return {
    status: 201,
    body: { transaction: { ...formatTransaction(txn), toUserId }, balance: fromBalance },
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

async function getBalance(userId) {
  const { rows } = await db.query(
    "SELECT balance, currency FROM accounts WHERE user_id = $1 AND kind = 'USER_WALLET'",
    [userId],
  );
  return { balance: rows[0].balance, currency: rows[0].currency };
}

/**
 * Wallet history, newest first, from the ledger. Uses keyset pagination
 * (cursor = last entry id) so it stays fast for users with long histories.
 */
async function getHistory(userId, { limit, cursor }) {
  const { rows } = await db.query(
    `SELECT le.id AS entry_id, le.amount, le.balance_after, le.created_at,
            t.id AS transaction_id, t.kind, t.note, t.external_ref,
            cu.id AS counterparty_id, cu.name AS counterparty_name, ca.kind AS counterparty_kind
       FROM accounts a
       JOIN ledger_entries le ON le.account_id = a.id
       JOIN transactions t    ON t.id = le.transaction_id
       JOIN ledger_entries o  ON o.transaction_id = le.transaction_id AND o.account_id <> le.account_id
       JOIN accounts ca       ON ca.id = o.account_id
  LEFT JOIN users cu          ON cu.id = ca.user_id
      WHERE a.user_id = $1 AND a.kind = 'USER_WALLET'
        AND ($2::bigint IS NULL OR le.id < $2)
   ORDER BY le.id DESC
      LIMIT $3`,
    [userId, cursor, limit + 1],
  );

  const page = rows.slice(0, limit);
  return {
    entries: page.map((r) => ({
      transactionId: r.transaction_id,
      kind: r.kind,
      direction: r.amount > 0 ? 'CREDIT' : 'DEBIT',
      amount: Math.abs(r.amount),
      balanceAfter: r.balance_after,
      note: r.note,
      bankReference: r.external_ref,
      counterparty:
        r.counterparty_kind === 'USER_WALLET'
          ? { type: 'USER', id: r.counterparty_id, name: r.counterparty_name }
          : { type: 'BANK' },
      createdAt: r.created_at,
    })),
    nextCursor: rows.length > limit ? String(page[page.length - 1].entry_id) : null,
  };
}

// ---------------------------------------------------------------------------
// End-of-day reconciliation
// ---------------------------------------------------------------------------

/**
 * Proves every rupee is accounted for. Each check returns the rows that break
 * it, so an empty list means the check passed.
 */
async function reconcile({ date } = {}) {
  const [ledgerTotal, balanceMismatches, unbalancedTxns, negativeWallets, totals] = await Promise.all([
    db.query('SELECT COALESCE(SUM(amount), 0)::bigint AS total FROM ledger_entries'),
    db.query(
      `SELECT a.id AS account_id, a.kind, a.balance, COALESCE(SUM(le.amount), 0)::bigint AS ledger_balance
         FROM accounts a LEFT JOIN ledger_entries le ON le.account_id = a.id
        GROUP BY a.id
       HAVING a.balance <> COALESCE(SUM(le.amount), 0)`,
    ),
    db.query(
      `SELECT t.id, t.amount, COUNT(le.id)::int AS entries, COALESCE(SUM(le.amount), 0)::bigint AS sum,
              COALESCE(SUM(le.amount) FILTER (WHERE le.amount > 0), 0)::bigint AS credited
         FROM transactions t LEFT JOIN ledger_entries le ON le.transaction_id = t.id
        GROUP BY t.id
       HAVING COUNT(le.id) <> 2
           OR COALESCE(SUM(le.amount), 0) <> 0
           OR COALESCE(SUM(le.amount) FILTER (WHERE le.amount > 0), 0) <> t.amount`,
    ),
    db.query("SELECT id AS account_id, balance FROM accounts WHERE kind = 'USER_WALLET' AND balance < 0"),
    db.query(
      `SELECT
         COALESCE(SUM(balance) FILTER (WHERE kind = 'USER_WALLET'), 0)::bigint AS in_wallets,
         COALESCE(-SUM(balance) FILTER (WHERE kind = 'BANK_SETTLEMENT'), 0)::bigint AS loaded_from_bank
       FROM accounts`,
    ),
  ]);

  const checks = {
    ledgerSumsToZero: { ok: ledgerTotal.rows[0].total === 0, ledgerTotal: ledgerTotal.rows[0].total },
    balancesMatchLedger: { ok: balanceMismatches.rowCount === 0, mismatches: balanceMismatches.rows },
    transactionsBalanced: { ok: unbalancedTxns.rowCount === 0, unbalanced: unbalancedTxns.rows },
    noNegativeWallets: { ok: negativeWallets.rowCount === 0, negative: negativeWallets.rows },
    moneyConserved: {
      ok: totals.rows[0].in_wallets === totals.rows[0].loaded_from_bank,
      inWallets: totals.rows[0].in_wallets,
      loadedFromBank: totals.rows[0].loaded_from_bank,
    },
  };

  const report = {
    ok: Object.values(checks).every((c) => c.ok),
    generatedAt: new Date().toISOString(),
    checks,
  };

  if (date) {
    // Day boundaries in IST, since that is when "end of day" happens for an Indian wallet.
    const { rows } = await db.query(
      `SELECT kind, COUNT(*)::int AS count, COALESCE(SUM(amount), 0)::bigint AS total
         FROM transactions
        WHERE created_at >= ($1::date)::timestamp AT TIME ZONE 'Asia/Kolkata'
          AND created_at <  ($1::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'
        GROUP BY kind`,
      [date],
    );
    const byKind = Object.fromEntries(rows.map((r) => [r.kind, { count: r.count, total: r.total }]));
    report.day = {
      date,
      timezone: 'Asia/Kolkata',
      topups: byKind.TOPUP || { count: 0, total: 0 },
      transfers: byKind.TRANSFER || { count: 0, total: 0 },
    };
  }

  return report;
}

module.exports = {
  createUser,
  findUser,
  topUp,
  transfer,
  getBalance,
  getHistory,
  reconcile,
};
