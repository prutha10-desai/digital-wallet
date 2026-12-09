'use strict';

const crypto = require('node:crypto');
const config = require('./config');
const db = require('./db');
const { AppError } = require('./errors');

function generateApiKey() {
  return `wk_${crypto.randomBytes(24).toString('base64url')}`;
}

/** Only a hash of the API key is stored, so a database leak does not leak keys. */
function hashApiKey(apiKey) {
  return crypto.createHash('sha256').update(apiKey).digest('hex');
}

function bearerToken(req) {
  const header = req.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function safeEqual(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

async function requireUser(req, _res, next) {
  const token = bearerToken(req);
  if (!token) throw new AppError(401, 'UNAUTHENTICATED', 'Send your API key as "Authorization: Bearer <key>"');

  const { rows } = await db.query('SELECT id, name FROM users WHERE api_key_hash = $1', [hashApiKey(token)]);
  if (rows.length === 0) throw new AppError(401, 'UNAUTHENTICATED', 'Invalid API key');

  req.user = rows[0];
  next();
}

function requireAdmin(req, _res, next) {
  const token = bearerToken(req);
  if (!token || !safeEqual(token, config.adminToken)) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Admin token required');
  }
  next();
}

module.exports = { generateApiKey, hashApiKey, requireUser, requireAdmin };
