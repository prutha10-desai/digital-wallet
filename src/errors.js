'use strict';

/**
 * An expected, client-facing error (bad input, insufficient funds, ...).
 * Anything that is NOT an AppError is treated as an unexpected 500.
 */
class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

module.exports = { AppError };
