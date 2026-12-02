'use strict';

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function notFound(_req, res) {
  res.status(404).json({ message: 'Not found.' });
}

function errorHandler(err, _req, res, _next) {
  const status = err.status || err.statusCode || 500;
  const body = {
    message: err.message || 'Internal server error.',
    ...(err.extra || {}),
  };
  if (status >= 500) {
    console.error('[ERROR]', err);
    if (process.env.NODE_ENV === 'production') {
      body.message = 'Internal server error.';
    }
  }
  res.status(status).json(body);
}

module.exports = { HttpError, asyncHandler, notFound, errorHandler };