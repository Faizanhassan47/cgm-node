'use strict';

const mysql = require('mysql2/promise');
const { loadEnv, getEnv } = require('./env');

// Ensure env is loaded before pool creation (safe if already loaded).
loadEnv();

function parseConnectionString(value) {
  const normalized = String(value || '').trim().replace(/^['"]|['"]$/g, '');
  return Object.fromEntries(
    normalized
      .split(';')
      .filter(Boolean)
      .map((item) => {
        const i = item.indexOf('=');
        return [item.slice(0, i).trim().toLowerCase(), item.slice(i + 1).trim()];
      }),
  );
}

function dbFromEnv() {
  const raw = process.env.DB_CONNECTION_STRING;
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

const pool = mysql.createPool({
  host: dbConfig.host,
  port: dbConfig.port,
  user: dbConfig.user,
  password: dbConfig.password,
  database: dbConfig.database,
  waitForConnections: true,
  connectionLimit: env.dbPoolLimit,
  queueLimit: env.dbQueueLimit,
  connectTimeout: env.dbConnectTimeoutMs,
  timezone: 'Z',
  ssl: dbConfig.ssl,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10_000,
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
  // mysql2 pool internals (stable enough for ops metrics)
  const p = pool.pool;
  return {
    connectionLimit: env.dbPoolLimit,
    queueLimit: env.dbQueueLimit,
    all: p?._allConnections?.length ?? null,
    free: p?._freeConnections?.length ?? null,
    queue: p?._connectionQueue?.length ?? null,
  };
}

async function query(sql, params = []) {
  const started = process.hrtime.bigint();
  try {
    const [rows] = await pool.execute(sql, params);
    return rows;
  } catch (err) {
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
      /* metrics optional during early boot */
    }
    if (env.dbQueryLog) {
      // No SQL text / params logged (may contain PHI).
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
  let connection;
  try {
    connection = await pool.getConnection();
  } catch (err) {
    if (isPoolExhaustedError(err)) {
      const e = new Error('Database temporarily unavailable.');
      e.status = 503;
      e.code = 'DB_POOL_EXHAUSTED';
      throw e;
    }
    throw err;
  }

  try {
    await connection.beginTransaction();
    const result = await fn(connection);
    await connection.commit();
    return result;
  } catch (err) {
    try {
      await connection.rollback();
    } catch (_) {
      /* ignore */
    }
    throw err;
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
  ping,
  pingWithRetry,
  dbConfig,
  poolStats,
  closePool,
  isPoolExhaustedError,
};
