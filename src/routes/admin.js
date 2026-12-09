'use strict';

const express = require('express');
const wallet = require('../services/walletService');
const { requireAdmin } = require('../auth');
const { parseDate } = require('../validation');

const router = express.Router();
router.use(requireAdmin);

// End-of-day check that every rupee is accounted for.
// Optional ?date=YYYY-MM-DD adds that day's totals (IST).
router.get('/reconciliation', async (req, res) => {
  const report = await wallet.reconcile({ date: parseDate(req.query.date) });
  res.status(report.ok ? 200 : 500).json(report);
});

module.exports = router;
