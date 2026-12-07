'use strict';

const cors = require('cors');

/** Always allow local Vite + known Circle portal hosts (merged with env). */
const DEFAULT_PORTAL_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'https://circle-dashboard.gms-world.com',
  'https://www.circle-dashboard.gms-world.com',
  'https://cgm.gms-world.co',
  'https://www.cgm.gms-world.co',
  'https://aima.gms-world.com',
  'https://www.aima.gms-world.com',
];

function corsOrigins() {
  const fromEnv = String(process.env.CORS_ALLOWED_ORIGINS || '*')
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (fromEnv.includes('*')) return ['*'];
  return [...new Set([...DEFAULT_PORTAL_ORIGINS, ...fromEnv])];
}

function corsOriginChecker() {
  const origins = corsOrigins();
  const allowAll = origins.includes('*');
  const isProd = process.env.NODE_ENV === 'production';

  return (origin, callback) => {
    // Native mobile / server-to-server often send no Origin.
    if (!origin) return callback(null, true);

    // "null" origin (sandboxed iframes / file://) is never allowed.
    if (origin === 'null') {
      return callback(new Error('CORS blocked: null origin'));
    }

    if (allowAll) {
      if (isProd) {
        return callback(
          new Error('CORS blocked: set CORS_ALLOWED_ORIGINS in production.'),
        );
      }
      return callback(null, true);
    }

    if (origins.includes(origin)) return callback(null, true);
    return callback(new Error(`Not allowed by CORS: ${origin}`));
  };
}

function corsMiddleware() {
  return cors({
    origin: corsOriginChecker(),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Request-ID',
      'Cookie',
    ],
    exposedHeaders: [
      'X-Request-ID',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'Set-Cookie',
    ],
    maxAge: 600,
    optionsSuccessStatus: 204,
  });
}

module.exports = { corsMiddleware, corsOrigins, corsOriginChecker };
