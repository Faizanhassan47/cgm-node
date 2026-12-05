'use strict';

const helmet = require('helmet');
const hpp = require('hpp');
const { loadEnv, getEnv } = require('../config/env');

loadEnv();
const env = getEnv();

const FORCE_HTTPS = env.forceHttps;
const ALLOWED_HOSTS = new Set(env.allowedHosts);
const TRUST_PROXY = env.trustProxy;
const PERMISSIONS_POLICY =
  'camera=(), microphone=(), geolocation=(), payment=()';
const CACHE_CONTROL = 'no-store, no-cache, must-revalidate, private';
const ALLOW_HEADER = 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD';

const securityHeaders = helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  // Admin / patient web portals call this API from other origins.
  // `same-site` makes the browser report a CORS failure on credentialed fetch.
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  crossOriginOpenerPolicy: { policy: 'same-origin' },
  referrerPolicy: { policy: 'no-referrer' },
  frameguard: { action: 'deny' },
  hidePoweredBy: true,
  noSniff: true,
  ieNoOpen: true,
  dnsPrefetchControl: { allow: false },
  permittedCrossDomainPolicies: { permittedPolicies: 'none' },
  hsts: false,
});

const hsts = helmet.hsts({
  maxAge: Number(process.env.HSTS_MAX_AGE || 15552000),
  includeSubDomains: true,
  preload: String(process.env.HSTS_PRELOAD || '').toLowerCase() === 'true',
});

function secureTransportHeaders(req, res, next) {
  res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    return hsts(req, res, next);
  }
  return next();
}

function enforceHttps(req, res, next) {
  if (!FORCE_HTTPS) return next();

  const protoHeader = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const proto = protoHeader || (req.secure ? 'https' : 'http');
  if (proto === 'https') return next();

  const ip = req.ip || '';
  if (
    (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') &&
    req.path.startsWith('/health')
  ) {
    return next();
  }

  const host = req.headers.host;
  if (!host) return res.status(400).json({ message: 'Missing Host header.' });

  if (req.method === 'GET' || req.method === 'HEAD') {
    return res.redirect(301, `https://${host}${req.originalUrl}`);
  }
  return res.status(403).json({ message: 'HTTPS required.' });
}

function proxySecurity(req, res, next) {
  if (!TRUST_PROXY) {
    delete req.headers['x-forwarded-for'];
    delete req.headers['x-forwarded-proto'];
    delete req.headers['x-forwarded-host'];
    return next();
  }

  const proto = String(req.headers['x-forwarded-proto'] || '');
  if (proto && !/^(https|http)(\s*,\s*(https|http))*$/i.test(proto)) {
    return res.status(400).json({ message: 'Invalid X-Forwarded-Proto.' });
  }

  if (ALLOWED_HOSTS.size) {
    const host = String(req.headers.host || '')
      .split(':')[0]
      .toLowerCase();
    const xfHost = String(req.headers['x-forwarded-host'] || '')
      .split(',')[0]
      .trim()
      .split(':')[0]
      .toLowerCase();
    if (host && !ALLOWED_HOSTS.has(host)) {
      return res.status(400).json({ message: 'Invalid Host header.' });
    }
    if (xfHost && !ALLOWED_HOSTS.has(xfHost)) {
      return res.status(400).json({ message: 'Invalid X-Forwarded-Host.' });
    }
  }

  return next();
}

function appTrustProxyValue() {
  return TRUST_PROXY;
}

const HPP_DEFAULT_WHITELIST = ['ids', 'tags', 'fields', 'include', 'sort'];

const parameterProtection = hpp({
  checkQuery: true,
  checkBody: true,
  checkBodyOnlyForContentType: 'urlencoded',
  whitelist: [
    ...HPP_DEFAULT_WHITELIST,
    ...String(process.env.HPP_WHITELIST || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  ],
});

const allowedMethods = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'HEAD',
]);

function validateHttpMethod(req, res, next) {
  if (!allowedMethods.has(req.method)) {
    res.setHeader('Allow', ALLOW_HEADER);
    return res.status(405).json({ message: 'HTTP method not allowed.' });
  }
  return next();
}

function preventSensitiveCaching(_req, res, next) {
  res.setHeader('Cache-Control', CACHE_CONTROL);
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');
  next();
}

function payloadGuards(req, res, next) {
  if (!['POST', 'PUT', 'PATCH'].includes(req.method)) return next();
  if (!req.path.toLowerCase().startsWith('/api')) return next();

  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct) return next();

  const allowed =
    ct.includes('application/json') ||
    ct.includes('application/x-www-form-urlencoded') ||
    ct.includes('multipart/form-data');

  if (!allowed) {
    return res.status(415).json({ message: 'Unsupported Media Type.' });
  }
  return next();
}

module.exports = {
  securityHeaders,
  secureTransportHeaders,
  enforceHttps,
  proxySecurity,
  parameterProtection,
  validateHttpMethod,
  preventSensitiveCaching,
  payloadGuards,
  appTrustProxyValue,
};
