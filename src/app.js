'use strict';

const path = require('node:path');
const express = require('express');
const db = require('./db');
const { AppError } = require('./errors');

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10kb' }));

  app.get('/health', async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ status: 'ok' });
  });

  app.use('/users', require('./routes/users'));
  app.use('/', require('./routes/wallet'));
  app.use('/admin', require('./routes/admin'));

  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.use((_req, _res, next) => next(new AppError(404, 'NOT_FOUND', 'Route not found')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof AppError) return res.status(err.status).json(err.toJSON());
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON').toJSON());
    }
    if (err.type === 'entity.too.large') {
      return res.status(413).json(new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large').toJSON());
    }
    console.error('Unhandled error:', err);
    res.status(500).json(new AppError(500, 'INTERNAL_ERROR', 'Something went wrong').toJSON());
  });

  return app;
}

module.exports = { createApp };
