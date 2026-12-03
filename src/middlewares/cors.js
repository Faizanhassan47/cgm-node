'use strict';

const cors = require('cors');

function corsOrigins() {
  return String(process.env.CORS_ALLOWED_ORIGINS || '*')
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function corsMiddleware() {
  const origins = corsOrigins();
  const allowAll = origins.includes('*');
  return cors({
    origin: allowAll ? true : origins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Cookie'],
    exposedHeaders: ['Set-Cookie'],
  });
}

module.exports = { corsMiddleware, corsOrigins };