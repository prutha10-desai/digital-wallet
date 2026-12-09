'use strict';

const DEFAULT_ADMIN_TOKEN = 'dev-admin-token';

function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

const config = {
  port: intFromEnv('PORT', 3000),
  databaseUrl: process.env.DATABASE_URL || 'postgres://wallet:wallet@localhost:5432/wallet',
  dbPoolMax: intFromEnv('DB_POOL_MAX', 20),
  adminToken: process.env.ADMIN_TOKEN || DEFAULT_ADMIN_TOKEN,
  // Per-transaction ceiling: ₹1,00,000 by default.
  maxTransactionPaise: intFromEnv('MAX_TRANSACTION_PAISE', 10_000_000),
};

if (config.adminToken === DEFAULT_ADMIN_TOKEN && process.env.NODE_ENV === 'production') {
  throw new Error('Set ADMIN_TOKEN in production.');
}

module.exports = config;
