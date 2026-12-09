'use strict';

const express = require('express');
const wallet = require('../services/walletService');
const { requireUser } = require('../auth');
const { parseString, parseUuid } = require('../validation');

const router = express.Router();

// Sign up: creates a user + wallet and returns an API key (shown only once).
router.post('/', async (req, res) => {
  const name = parseString(req.body?.name, 'name', { required: true, max: 100 });
  const result = await wallet.createUser(name);
  res.status(201).json(result);
});

// Look up a user's public name, e.g. to confirm a recipient before paying.
router.get('/:id', requireUser, async (req, res) => {
  const user = await wallet.findUser(parseUuid(req.params.id, 'id'));
  res.json({ user: { id: user.id, name: user.name } });
});

module.exports = router;
