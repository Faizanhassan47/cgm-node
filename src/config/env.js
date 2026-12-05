'use strict';

const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

const ENV_PATH = path.join(__dirname, '..', '..', '.env');
let loaded = false;

function parseBool(value, fallback = false) {
  if (value == null || value === '') return fallback;
  const v = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return fallback;
}

function parseNumber(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Load env once. Prefers an on-disk `.env` when present; otherwise uses the
 * process environment (Hostinger hPanel / CI injected vars). Does not override
 * variables already set in the process environment.
 */
function loadEnv() {
  if (loaded) return getEnv();
  if (fs.existsSync(ENV_PATH)) {
    dotenv.config({ path: ENV_PATH, override: false });
  } else {
    // Deploy platforms rarely ship `.env` in git — secrets live in the panel.
    console.warn(
      `[ENV] No .env file at ${ENV_PATH}; using process environment variables.`,
    );
  }
  loaded = true;
  return getEnv();
}

function getEnv() {
  const isProd = process.env.NODE_ENV === 'production';
  const perfBench = parseBool(process.env.PERF_BENCH, false);

  return {
    isProd,
    perfBench,
    nodeEnv: process.env.NODE_ENV || 'development',
    apiPort: parseNumber(process.env.API_PORT || process.env.PORT, 5000),
    apiHost: process.env.API_HOST || '0.0.0.0',
    trustProxy: (() => {
      const raw = process.env.TRUST_PROXY;
      if (raw == null || raw === '') return 1;
      if (String(raw).toLowerCase() === 'false' || raw === '0') return false;
      if (String(raw).toLowerCase() === 'true') return 1;
      return parseNumber(raw, 1);
    })(),
    forceHttps: parseBool(process.env.FORCE_HTTPS, false),
    allowedHosts: String(process.env.ALLOWED_HOSTS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    corsAllowedOrigins: String(process.env.CORS_ALLOWED_ORIGINS || '*')
      .split(/[,;]/)
      .map((s) => s.trim())
      .filter(Boolean),
    jsonBodyLimit: process.env.JSON_BODY_LIMIT || '1mb',
    urlencodedBodyLimit: process.env.URLENCODED_BODY_LIMIT || '1mb',
    urlencodedParameterLimit: parseNumber(
      process.env.URLENCODED_PARAMETER_LIMIT,
      100,
    ),
    logLevel: process.env.LOG_LEVEL || (isProd ? 'info' : 'debug'),
    disableAccessLog:
      parseBool(process.env.PERF_DISABLE_ACCESS_LOG, false) ||
      parseBool(process.env.DISABLE_ACCESS_LOG, false),
    dbPoolLimit: parseNumber(process.env.DB_POOL_LIMIT, 25),
    dbQueueLimit: parseNumber(process.env.DB_QUEUE_LIMIT, 50),
    dbConnectTimeoutMs: parseNumber(process.env.DB_CONNECT_TIMEOUT_MS, 15_000),
    dbQueryLog: parseBool(process.env.DB_QUERY_LOG, false),
    keepAliveTimeoutMs: parseNumber(process.env.KEEP_ALIVE_TIMEOUT_MS, 5_000),
    headersTimeoutMs: parseNumber(process.env.HEADERS_TIMEOUT_MS, 20_000),
    requestTimeoutMs: parseNumber(process.env.REQUEST_TIMEOUT_MS, 30_000),
    maxHeaderSize: parseNumber(process.env.MAX_HEADER_SIZE, 16 * 1024),
    maxHeadersCount: parseNumber(process.env.MAX_HEADERS_COUNT, 100),
    rateLimitWindowMs: parseNumber(
      process.env.RATE_LIMIT_WINDOW_MS,
      15 * 60 * 1000,
    ),
    // CGM phones sync glucose + Home often; 300/15m locked real users out.
    rateLimitMax: parseNumber(
      process.env.RATE_LIMIT_MAX,
      perfBench ? 100000 : isProd ? 3000 : 5000,
    ),
    // Auth write routes only (login/register/…) — refresh/me are skipped.
    // Shared by Flutter app + web portal; keep room for both on one IP.
    authRateLimitMax: parseNumber(
      process.env.AUTH_RATE_LIMIT_MAX,
      perfBench ? 100000 : isProd ? 60 : 300,
    ),
    loginBurstMax: parseNumber(
      process.env.LOGIN_BURST_MAX,
      perfBench ? 100000 : isProd ? 12 : 40,
    ),
    glucoseRateMax: parseNumber(
      process.env.GLUCOSE_RATE_MAX,
      perfBench ? 100000 : isProd ? 120 : 600,
    ),
    processRole: String(process.env.PROCESS_ROLE || 'all').toLowerCase(),
    maxInFlightRequests: parseNumber(
      process.env.MAX_IN_FLIGHT_REQUESTS,
      perfBench ? 10_000 : 2_000,
    ),
    overloadRetryAfterSec: parseNumber(process.env.OVERLOAD_RETRY_AFTER_SEC, 1),
    listenBacklog: parseNumber(process.env.LISTEN_BACKLOG, 511),
    clusterWorkers: parseNumber(process.env.CLUSTER_WORKERS, 0),
    serverListenHost: process.env.API_HOST || '0.0.0.0',
  };
}

module.exports = { loadEnv, getEnv, parseBool, parseNumber, ENV_PATH };
