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

/**
 * App-wide budget. Auth routes use [authLimiter] / [loginBurstLimiter]
 * instead — do not block Google/login when Home traffic exhausted this IP.
 */
const globalLimiter = rateLimit({
  windowMs: env.rateLimitWindowMs,
  limit: env.rateLimitMax,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: (req) => {
    if (req.method === 'OPTIONS') return true;
    const p = String(req.path || '').toLowerCase();
    const url = String(req.originalUrl || '').toLowerCase();
    if (p.startsWith('/health') || url.startsWith('/health')) return true;
    if (p.startsWith('/api/auth') || url.startsWith('/api/auth')) return true;
    return false;
  },
  handler(req, res) {
    audit('rate_limit_global', {
      ip: clientIp(req),
      path: req.path,
      method: req.method,
    });
    res.status(429).json({
      message: 'Too many API requests. Please try again later.',
    });
  },
});

/**
 * Shared by Flutter + web portal on the same /api/Auth mount.
 * Do NOT count token refresh / session check — those fire often on app
 * reopen and would lock out login. Brute-force protection stays on login
 * via [loginBurstLimiter] + this limiter for password/auth write routes.
 */
const authLimiter = rateLimit({
  windowMs: env.rateLimitWindowMs,
  limit: env.authRateLimitMax,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: (req) => {
    if (req.method === 'OPTIONS') return true;
    const p = String(req.path || '').toLowerCase();
    // Mounted at /api/Auth so path is often /login, /refresh-token, /me…
    if (
      p === '/refresh-token' ||
      p.endsWith('/refresh-token') ||
      p === '/me' ||
      p.endsWith('/me')
    ) {
      return true;
    }
    return false;
  },
  handler(req, res) {
    audit('rate_limit_auth', {
      ip: clientIp(req),
      path: req.path,
      method: req.method,
    });
    res.status(429).json({
      message: 'Too many authentication attempts. Please try again later.',
    });
  },
});

const loginBurstLimiter = createLimiter({
  windowMs: Number(process.env.LOGIN_BURST_WINDOW_MS || 60 * 1000),
  max: env.loginBurstMax,
  message: 'Too many login attempts. Slow down and try again.',
  event: 'rate_limit_login_burst',
});

/**
 * Prefer authenticated user id (set by requireAuth on glucose routes).
 * Fall back to IP for unauthenticated abuse. Process-local without Redis.
 */
const glucoseWriteLimiter = rateLimit({
  windowMs: Number(process.env.GLUCOSE_RATE_WINDOW_MS || 60 * 1000),
  limit: env.glucoseRateMax,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  // User-scoped when authenticated (glucose routes mount auth first).
  // Process-local without Redis — each cluster worker has its own counters.
  keyGenerator: (req) => {
    const uid = req.user?.sub;
    if (uid != null && Number.isFinite(Number(uid))) return `u:${uid}`;
    return `ip:${clientIp(req) || req.ip || 'unknown'}`;
  },
  validate: { keyGeneratorIpFallback: false },
  skip: (req) => req.method === 'OPTIONS',
  handler(req, res) {
    audit('rate_limit_glucose', {
      ip: clientIp(req),
      path: req.path,
      method: req.method,
      userId: req.user?.sub || null,
    });
    res.status(429).json({
      message: 'Too many glucose requests. Please try again later.',
    });
  },
});

module.exports = {
  globalLimiter,
  authLimiter,
  loginBurstLimiter,
  glucoseWriteLimiter,
};
