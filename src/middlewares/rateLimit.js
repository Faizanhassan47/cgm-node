'use strict';

const rateLimit = require('express-rate-limit');
const { loadEnv, getEnv } = require('../config/env');
const { audit, clientIp } = require('./audit');

loadEnv();
const env = getEnv();

function createLimiter({ max, windowMs: customWindow, message, event }) {
  return rateLimit({
    windowMs: customWindow || env.rateLimitWindowMs,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) => {
      const p = req.path || '';
      return req.method === 'OPTIONS' || p.startsWith('/health');
    },
    handler(req, res) {
      audit(event || 'rate_limit_exceeded', {
        ip: clientIp(req),
        path: req.path,
        method: req.method,
      });
      res.status(429).json({
        message: message || 'Too many requests. Please try again later.',
      });
    },
  });
}

const globalLimiter = createLimiter({
  max: env.rateLimitMax,
  message: 'Too many API requests. Please try again later.',
  event: 'rate_limit_global',
});

const authLimiter = createLimiter({
  max: env.authRateLimitMax,
  message: 'Too many authentication attempts. Please try again later.',
  event: 'rate_limit_auth',
});

const loginBurstLimiter = createLimiter({
  windowMs: Number(process.env.LOGIN_BURST_WINDOW_MS || 60 * 1000),
  max: env.loginBurstMax,
  message: 'Too many login attempts. Slow down and try again.',
  event: 'rate_limit_login_burst',
});

const glucoseWriteLimiter = createLimiter({
  windowMs: Number(process.env.GLUCOSE_RATE_WINDOW_MS || 60 * 1000),
  max: env.glucoseRateMax,
  message: 'Too many glucose requests. Please try again later.',
  event: 'rate_limit_glucose',
});

module.exports = {
  globalLimiter,
  authLimiter,
  loginBurstLimiter,
  glucoseWriteLimiter,
};
