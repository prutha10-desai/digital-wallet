'use strict';

const config = require('./config');
const { createApp } = require('./app');
const { closePool } = require('./db');

const server = createApp().listen(config.port, () => {
  console.log(`Digital Wallet listening on http://localhost:${config.port}`);
});

// Finish in-flight requests before exiting, so no payment is cut off midway.
function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(async () => {
    await closePool();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
