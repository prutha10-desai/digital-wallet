'use strict';

const config = require('./config');
const { AppError } = require('./errors');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_\-:.]{8,100}$/;

function invalid(code, message) {
  return new AppError(400, code, message);
}

/** Amounts are integers in paise. 12.50 rupees = 1250. */
function parseAmount(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalid('INVALID_AMOUNT', 'amount must be a positive whole number of paise (e.g. 1250 for ₹12.50)');
  }
  if (value > config.maxTransactionPaise) {
    throw invalid('AMOUNT_TOO_LARGE', `amount must not exceed ${config.maxTransactionPaise} paise per transaction`);
  }
  return value;
}

function parseUuid(value, field) {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw invalid('INVALID_FIELD', `${field} must be a valid UUID`);
  }
  return value.toLowerCase();
}

function parseString(value, field, { required = false, max = 200 } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw invalid('INVALID_FIELD', `${field} is required`);
    return null;
  }
  if (typeof value !== 'string') throw invalid('INVALID_FIELD', `${field} must be a string`);
  const trimmed = value.trim();
  if (required && trimmed.length === 0) throw invalid('INVALID_FIELD', `${field} is required`);
  if (trimmed.length > max) throw invalid('INVALID_FIELD', `${field} must be at most ${max} characters`);
  return trimmed || null;
}

function parseIdempotencyKey(req) {
  const key = req.get('Idempotency-Key');
  if (!key) {
    throw invalid('IDEMPOTENCY_KEY_REQUIRED', 'The Idempotency-Key header is required for this request');
  }
  if (!IDEMPOTENCY_KEY_RE.test(key)) {
    throw invalid('INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 8-100 characters of letters, digits, - _ : .');
  }
  return key;
}

function parseLimit(value, { fallback = 20, max = 100 } = {}) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    throw invalid('INVALID_FIELD', `limit must be between 1 and ${max}`);
  }
  return n;
}

function parseCursor(value) {
  if (value === undefined) return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw invalid('INVALID_FIELD', 'cursor is invalid');
  return n;
}

function parseDate(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw invalid('INVALID_FIELD', 'date must be in YYYY-MM-DD format');
  }
  return value;
}

module.exports = {
  parseAmount,
  parseUuid,
  parseString,
  parseIdempotencyKey,
  parseLimit,
  parseCursor,
  parseDate,
};
