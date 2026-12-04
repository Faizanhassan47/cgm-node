'use strict';

/**
 * Start loadtest API.
 *
 * Staging Hostinger (explicit opt-in):
 *   CGM_ALLOW_STAGING_DB=1 node scripts/start-loadtest-api.js
 *
 * Isolated local MySQL (default when staging flag absent):
 *   uses .env.loadtest DB_* on 127.0.0.1:3307 / cgm_local_loadtest
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

const root = path.join(__dirname, '..');
const mainEnv = path.join(root, '.env');
const loadtestEnv = path.join(root, '.env.loadtest');

if (!fs.existsSync(mainEnv)) {
  console.error('Missing .env');
  process.exit(1);
}

// Capture BEFORE dotenv — caller (multi-instance) sets API_PORT/PORT.
const presetApiPort = process.env.API_PORT || process.env.PORT || '';

dotenv.config({ path: mainEnv, override: true });

const allowStaging =
  String(process.env.CGM_ALLOW_STAGING_DB || '').toLowerCase() === '1' ||
  (fs.existsSync(loadtestEnv) &&
    String(
      dotenv.parse(fs.readFileSync(loadtestEnv)).CGM_ALLOW_STAGING_DB || '',
    ).toLowerCase() === '1');

if (fs.existsSync(loadtestEnv)) {
  const parsed = dotenv.parse(fs.readFileSync(loadtestEnv));
  for (const [k, v] of Object.entries(parsed)) {
    if (allowStaging) {
      // Keep DSN from .env; apply pool/concurrency/notify overrides only.
      if (
        [
          'DB_HOST',
          'DB_PORT',
          'DB_USER',
          'DB_PASSWORD',
          'DB_NAME',
          'DB_CONNECTION_STRING',
          'CGM_FORCE_LOCAL_DB',
          'JWT_SECRET',
          'JWT_REFRESH_SECRET',
          'JWT_ISSUER',
          'API_PORT',
          'PORT',
        ].includes(k)
      ) {
        continue;
      }
    }
    process.env[k] = v;
  }
}

process.env.PROCESS_ROLE = 'api';
process.env.CGM_LOADTEST = '1';
if (presetApiPort) process.env.API_PORT = String(presetApiPort);
process.env.API_PORT = process.env.API_PORT || '5002';
process.env.DISABLE_EXTERNAL_NOTIFY =
  process.env.DISABLE_EXTERNAL_NOTIFY || '1';
process.env.JWT_EXPIRY_MINUTES = process.env.JWT_EXPIRY_MINUTES || '10080';

function summarizeDb() {
  const raw = process.env.DB_CONNECTION_STRING;
  if (!raw || process.env.CGM_FORCE_LOCAL_DB === '1') {
    return `${process.env.DB_USER}@${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME}`;
  }
  const parts = Object.fromEntries(
    String(raw)
      .split(';')
      .filter(Boolean)
      .map((item) => {
        const i = item.indexOf('=');
        return [
          item.slice(0, i).trim().toLowerCase(),
          item.slice(i + 1).trim(),
        ];
      }),
  );
  return `${parts.user || parts['user id']}@${parts.server || parts.host}:${parts.port || 3306}/${parts.database || parts['initial catalog']}`;
}

if (allowStaging) {
  process.env.CGM_FORCE_LOCAL_DB = '0';
  if (!process.env.DB_CONNECTION_STRING) {
    console.error(
      'CGM_ALLOW_STAGING_DB=1 requires DB_CONNECTION_STRING in .env',
    );
    process.exit(1);
  }
  const host = summarizeDb().toLowerCase();
  if (!host.includes('hstgr') && !host.includes('hostinger')) {
    console.warn(
      '[loadtest-api] staging flag set but host does not look like Hostinger — continuing with configured DSN',
    );
  }
  console.log(
    `[loadtest-api] STAGING DB ${summarizeDb()} apiPort=${process.env.API_PORT} FCM=off writeConcurrency=${process.env.GLUCOSE_WRITE_CONCURRENCY || 'default'} pool=${process.env.DB_POOL_LIMIT || 'default'}`,
  );
} else {
  process.env.CGM_FORCE_LOCAL_DB = '1';
  delete process.env.DB_CONNECTION_STRING;
  const host = String(process.env.DB_HOST || '').toLowerCase();
  const db = String(process.env.DB_NAME || '').toLowerCase();
  if (host.includes('hstgr') || host.includes('hostinger')) {
    console.error('Refusing: Hostinger host without CGM_ALLOW_STAGING_DB=1');
    process.exit(1);
  }
  if (host !== '127.0.0.1' && host !== 'localhost') {
    console.error('Refusing: local loadtest requires 127.0.0.1');
    process.exit(1);
  }
  if (db !== 'cgm_local_loadtest' || String(process.env.DB_PORT) !== '3307') {
    console.error(
      'Refusing: local loadtest requires cgm_local_loadtest on port 3307',
    );
    process.exit(1);
  }
  console.log(
    `[loadtest-api] LOCAL ONLY ${summarizeDb()} apiPort=${process.env.API_PORT}`,
  );
}

require('../src/app')
  .main()
  .catch((err) => {
    console.error('[loadtest-api] failed:', err.message || err);
    process.exit(1);
  });
