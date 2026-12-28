'use strict';

const { randomUUID } = require('crypto');
const { audit, clientIp } = require('./audit');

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

function requestIdMiddleware(req, res, next) {
  const incoming = String(req.headers['x-request-id'] || '').trim();
  req.id = incoming && incoming.length <= 64 ? incoming : randomUUID();
  res.setHeader('X-Request-ID', req.id);
  next();
}

function notFound(req, res) {
  res.status(404).json({
    message: 'Not found.',
    requestId: req.id,
  });
}

function sanitizeMessage(err, status, isProd) {
  if (status >= 500 && isProd) return 'Internal server error.';

  const msg = String(err.message || 'Internal server error.');
  // Strip common driver / SQL leakage even in non-500 cases.
  if (/ER_|SQL|ECONNREFUSED|ENOENT|Sequelize|mysql/i.test(msg) && isProd) {
    return status >= 500 ? 'Internal server error.' : 'Request failed.';
  }
  return msg;
}

function errorHandler(err, req, res, _next) {
  if (err && err.message && /cors/i.test(err.message)) {
    return res.status(403).json({
      message: 'Origin not allowed.',
      requestId: req.id,
    });
  }

  const status = err.status || err.statusCode || 500;
  const isProd = process.env.NODE_ENV === 'production';

  const body = {
    message: sanitizeMessage(err, status, isProd),
    requestId: req.id,
  };

  if (status === 503) {
    body.code =
      err.code === 'OVERLOADED'
        ? 'OVERLOADED'
        : err.code === 'DB_POOL_EXHAUSTED'
          ? 'DB_POOL_EXHAUSTED'
          : err.code || 'UNAVAILABLE';
    res.setHeader(
      'Retry-After',
      String(process.env.OVERLOAD_RETRY_AFTER_SEC || 2),
    );
  }

  if (err.extra && status < 500 && !isProd) {
    Object.assign(body, err.extra);
  } else if (err.extra && status < 500 && isProd) {
    if (err.extra.code) body.code = err.extra.code;
    if (err.extra.expired != null) body.expired = err.extra.expired;
    if (err.extra.retryAfterSeconds != null) {
      body.retryAfterSeconds = err.extra.retryAfterSeconds;
    }
    if (err.extra.resetCooldownUntil) {
      body.resetCooldownUntil = err.extra.resetCooldownUntil;
    }
    if (err.extra.resetDisabledReason) {
      body.resetDisabledReason = err.extra.resetDisabledReason;
    }
  }

  if (status === 401 || status === 403) {
    audit('authz_denied', {
      ip: clientIp(req),
      path: req.path,
      method: req.method,
      status,
      requestId: req.id,
      userId: req.user?.sub || null,
    });
  }

  if (status >= 500) {
    console.error('[ERROR]', {
      requestId: req.id,
      message: err.message || err,
    });
  }

  res.status(status).json(body);
}

module.exports = {
  HttpError,
  asyncHandler,
  notFound,
  errorHandler,
  requestIdMiddleware,
};
