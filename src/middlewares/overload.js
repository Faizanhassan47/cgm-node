'use strict';

const { getEnv, parseNumber } = require('../config/env');
const { recordRejected } = require('./metrics');

/**
 * Bound concurrent in-flight HTTP work. Excess requests get 503 + Retry-After
 * so clients can retry safely (glucose upserts are idempotent on sensor+time).
 */
function overloadProtection() {
  const env = getEnv();
  const maxInFlight = parseNumber(
    process.env.MAX_IN_FLIGHT_REQUESTS,
    env.perfBench ? 10_000 : 2_000,
  );
  const retryAfterSec = parseNumber(process.env.OVERLOAD_RETRY_AFTER_SEC, 1);

  let inFlight = 0;

  function middleware(req, res, next) {
    const p = req.path || '';
    if (p.startsWith('/health') || p.startsWith('/metrics')) {
      return next();
    }

    if (inFlight >= maxInFlight) {
      recordRejected('overload');
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('Connection', 'close');
      return res.status(503).json({
        message: 'Server is busy. Please retry shortly.',
        code: 'OVERLOADED',
      });
    }

    inFlight += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inFlight -= 1;
    };

    res.on('finish', release);
    res.on('close', release);
    next();
  }

  middleware.getInFlight = () => inFlight;
  middleware.getMaxInFlight = () => maxInFlight;
  return middleware;
}

module.exports = { overloadProtection };
