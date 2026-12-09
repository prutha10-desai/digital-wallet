'use strict';

const express = require('express');
const wallet = require('../services/walletService');
const { requireUser } = require('../auth');
const { runIdempotent, hashRequest } = require('../idempotency');
const { AppError } = require('../errors');
const {
  parseAmount,
  parseUuid,
  parseString,
  parseIdempotencyKey,
  parseLimit,
  parseCursor,
} = require('../validation');

// requireUser is attached per route (not router.use) because this router is
// mounted at '/', and a router-wide guard would also catch /admin and static files.
const router = express.Router();

function sendIdempotent(res, { status, body, replayed }) {
  res.set('Idempotent-Replayed', String(replayed)).status(status).json(body);
}

router.get('/me', requireUser, async (req, res) => {
  const balance = await wallet.getBalance(req.user.id);
  res.json({ user: req.user, ...balance });
});

router.get('/me/balance', requireUser, async (req, res) => {
  res.json(await wallet.getBalance(req.user.id));
});

router.get('/me/transactions', requireUser, async (req, res) => {
  const limit = parseLimit(req.query.limit);
  const cursor = parseCursor(req.query.cursor);
  res.json(await wallet.getHistory(req.user.id, { limit, cursor }));
});

// Add money from the bank. In production this would be driven by a verified
// bank/payment-gateway webhook; here it is simulated with a bank reference.
router.post('/topups', requireUser, async (req, res) => {
  const key = parseIdempotencyKey(req);
  const amount = parseAmount(req.body?.amount);
  const bankReference = parseString(req.body?.bankReference, 'bankReference', { required: true, max: 100 });

  const result = await runIdempotent(
    { userId: req.user.id, key, requestHash: hashRequest(['topup', amount, bankReference]) },
    (client) => wallet.topUp(client, { userId: req.user.id, amount, bankReference }),
  );
  sendIdempotent(res, result);
});

// Pay another user.
router.post('/transfers', requireUser, async (req, res) => {
  const key = parseIdempotencyKey(req);
  const toUserId = parseUuid(req.body?.toUserId, 'toUserId');
  const amount = parseAmount(req.body?.amount);
  const note = parseString(req.body?.note, 'note', { max: 140 });

  if (toUserId === req.user.id) {
    throw new AppError(400, 'SELF_TRANSFER', 'You cannot pay yourself');
  }

  const result = await runIdempotent(
    { userId: req.user.id, key, requestHash: hashRequest(['transfer', toUserId, amount, note]) },
    (client) => wallet.transfer(client, { fromUserId: req.user.id, toUserId, amount, note }),
  );
  sendIdempotent(res, result);
});

module.exports = router;
