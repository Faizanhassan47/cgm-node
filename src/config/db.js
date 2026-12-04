'use strict';

const mysql = require('mysql2/promise');
const { loadEnv, getEnv } = require('./env');

loadEnv();

function parseConnectionString(value) {
  const normalized = String(value || '').trim().replace(/^['"]|['"]$/g, '');
  return Object.fromEntries(
    normalized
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
}

function dbFromEnv() {
  const forceDiscrete =
    String(process.env.CGM_FORCE_LOCAL_DB || '').toLowerCase() === '1';
  const raw = forceDiscrete ? '' : process.env.DB_CONNECTION_STRING;
  if (raw) {
    const c = parseConnectionString(raw);
    const sslMode = (c.sslmode || '').toLowerCase();
    return {
      host: c.server || c.host || '127.0.0.1',
      port: c.port ? Number(c.port) : 3306,
      user: c.user || c['user id'] || c.uid,
      password: c.password || c.pwd || '',
      database: c.database || c['initial catalog'],
      ssl:
        sslMode && sslMode !== 'none' && sslMode !== 'disabled'
          ? { rejectUnauthorized: false }
          : undefined,
    };
  }

  return {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME,
    ssl:
      String(process.env.DB_SSL || '').toLowerCase() === 'true'
        ? { rejectUnauthorized: false }
        : undefined,
  };
}

const env = getEnv();
const dbConfig = dbFromEnv();

/** Hostinger wait_timeout defaults to 20s — raise per-session to avoid churn. */
const SESSION_WAIT_TIMEOUT = Math.max(
  60,
  Number(process.env.DB_SESSION_WAIT_TIMEOUT || 600) || 600,
);

/**
 * mysql2 default idleTimeout=60s closes pooled conns → new TCP connects
 * burn MAX_CONNECTIONS_PER_HOUR. Keep idle connections longer than session wait.
 */
const POOL_IDLE_TIMEOUT_MS = Math.max(
  0,
  Number(process.env.DB_POOL_IDLE_TIMEOUT_MS || SESSION_WAIT_TIMEOUT * 1000 - 30_000) ||
    570_000,
);

let connectionsCreated = 0;
let connectionErrors = 0;
let quotaCircuitOpenUntil = 0;
let lastCreateAt = 0;
const createTimestamps = [];

function noteConnectionCreated() {
  connectionsCreated += 1;
  lastCreateAt = Date.now();
  createTimestamps.push(lastCreateAt);
  while (
    createTimestamps.length &&
    createTimestamps[0] < lastCreateAt - 60_000
  ) {
    createTimestamps.shift();
  }
}

function isQuotaError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  return (
    /max_connections_per_hour/i.test(msg) ||
    /max_user_connections/i.test(msg) ||
    err.errno === 1226
  );
}

function assertQuotaCircuit() {
  if (Date.now() < quotaCircuitOpenUntil) {
    const e = new Error(
      'Database connection quota circuit open. Backing off to protect Hostinger limits.',
    );
    e.status = 503;
    e.code = 'DB_QUOTA_CIRCUIT';
    throw e;
  }
}

function tripQuotaCircuit(err) {
  connectionErrors += 1;
  // Back off 5 minutes after hourly quota exhaustion.
  quotaCircuitOpenUntil = Date.now() + 5 * 60_000;
  console.error(
    '[DB] connection quota/limit hit — circuit open 5m:',
    err.message || err,
  );
}

const pool = mysql.createPool({
  host: dbConfig.host,
  port: dbConfig.port,
  user: dbConfig.user,
  password: dbConfig.password,
  database: dbConfig.database,
  waitForConnections: true,
  connectionLimit: env.dbPoolLimit,
  maxIdle: env.dbPoolLimit,
  idleTimeout: POOL_IDLE_TIMEOUT_MS,
  queueLimit: env.dbQueueLimit,
  connectTimeout: env.dbConnectTimeoutMs,
  timezone: 'Z',
  ssl: dbConfig.ssl,
  allowPublicKeyRetrieval:
    !dbConfig.ssl &&
    (dbConfig.host === '127.0.0.1' || dbConfig.host === 'localhost'),
  enableKeepAlive: true,
  keepAliveInitialDelay: 5_000,
  dateStrings: false,
});

pool.on('connection', (connection) => {
  noteConnectionCreated();
  connection.query(
    `SET time_zone = '+00:00', SESSION wait_timeout = ${SESSION_WAIT_TIMEOUT}, SESSION interactive_timeout = ${SESSION_WAIT_TIMEOUT}`,
  );
});

function isPoolExhaustedError(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  return (
    err.code === 'ER_CON_COUNT_ERROR' ||
    /queue limit|no connections available|Pool is closed/i.test(msg)
  );
}

function poolStats() {
  const p = pool.pool;
  return {
    connectionLimit: env.dbPoolLimit,
    queueLimit: env.dbQueueLimit,
    idleTimeoutMs: POOL_IDLE_TIMEOUT_MS,
    sessionWaitTimeout: SESSION_WAIT_TIMEOUT,
    all: p?._allConnections?.length ?? null,
    free: p?._freeConnections?.length ?? null,
    queue: p?._connectionQueue?.length ?? null,
    connectionsCreated,
    connectionErrors,
    createsPerMinute: createTimestamps.length,
    quotaCircuitOpen: Date.now() < quotaCircuitOpenUntil,
    quotaCircuitOpenUntil: quotaCircuitOpenUntil || null,
  };
}

async function query(sql, params = []) {
  assertQuotaCircuit();
  const started = process.hrtime.bigint();
  try {
    const [rows] = await pool.execute(sql, params);
    return rows;
  } catch (err) {
    if (isQuotaError(err)) {
      tripQuotaCircuit(err);
      const e = new Error('Database connection quota exceeded. Retry later.');
      e.status = 503;
      e.code = 'DB_QUOTA';
      throw e;
    }
    if (isPoolExhaustedError(err)) {
      const e = new Error('Database temporarily unavailable.');
      e.status = 503;
      e.code = 'DB_POOL_EXHAUSTED';
      throw e;
    }
    throw err;
  } finally {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    try {
      const { recordDbQuery } = require('../middlewares/metrics');
      recordDbQuery(ms);
    } catch (_) {
      /* ignore */
    }
    if (env.dbQueryLog) {
      console.log(
        JSON.stringify({
          msg: 'db_query',
          durationMs: Number(ms.toFixed(2)),
          pool: poolStats(),
        }),
      );
    }
  }
}

async function withTransaction(fn) {
  assertQuotaCircuit();
  let connection;
  const acquireStart = process.hrtime.bigint();
  try {
    connection = await pool.getConnection();
  } catch (err) {
    if (isQuotaError(err)) {
      tripQuotaCircuit(err);
      const e = new Error('Database connection quota exceeded. Retry later.');
      e.status = 503;
      e.code = 'DB_QUOTA';
      throw e;
    }
    if (isPoolExhaustedError(err)) {
      const e = new Error('Database temporarily unavailable.');
      e.status = 503;
      e.code = 'DB_POOL_EXHAUSTED';
      throw e;
    }
    throw err;
  }
  const acquireMs = Number(process.hrtime.bigint() - acquireStart) / 1e6;
  try {
    require('../middlewares/metrics').recordStage('db_conn_acquire', acquireMs);
    require('../middlewares/metrics').recordDbQuery(0, acquireMs);
  } catch (_) {
    /* ignore */
  }

  try {
    const beginStart = process.hrtime.bigint();
    await connection.beginTransaction();
    try {
      require('../middlewares/metrics').recordStage(
        'db_begin',
        Number(process.hrtime.bigint() - beginStart) / 1e6,
      );
    } catch (_) {
      /* ignore */
    }

    const result = await fn(connection);

    const commitStart = process.hrtime.bigint();
    await connection.commit();
    try {
      require('../middlewares/metrics').recordStage(
        'db_commit',
        Number(process.hrtime.bigint() - commitStart) / 1e6,
      );
    } catch (_) {
      /* ignore */
    }
    return result;
  } catch (err) {
    try {
      await connection.rollback();
    } catch (_) {
      /* ignore */
    }
    if (isQuotaError(err)) tripQuotaCircuit(err);
    throw err;
  } finally {
    connection.release();
  }
}

/**
 * Borrow one pooled connection for a single callback (released always).
 */
async function withConnection(fn) {
  assertQuotaCircuit();
  let connection;
  try {
    connection = await pool.getConnection();
  } catch (err) {
    if (isQuotaError(err)) {
      tripQuotaCircuit(err);
      const e = new Error('Database connection quota exceeded. Retry later.');
      e.status = 503;
      e.code = 'DB_QUOTA';
      throw e;
    }
    throw err;
  }
  try {
    return await fn(connection);
  } finally {
    connection.release();
  }
}

async function ping() {
  await query('SELECT 1 AS ok');
}

async function pingWithRetry(attempts = 5, delayMs = 2000) {
  let lastErr;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      await ping();
      return;
    } catch (err) {
      lastErr = err;
      if (isQuotaError(err)) throw err;
      console.warn(
        `[DB] ping attempt ${i}/${attempts} failed: ${err.code || err.message}`,
      );
      if (i < attempts) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastErr;
}

async function closePool() {
  await pool.end();
}

module.exports = {
  pool,
  query,
  withTransaction,
  withConnection,
  ping,
  pingWithRetry,
  dbConfig,
  poolStats,
  closePool,
  isPoolExhaustedError,
  isQuotaError,
};
