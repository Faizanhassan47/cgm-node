'use strict';

const path = require('path');
const fs = require('fs');
const mysql = require('mysql2/promise');

// Load New_node/.env once
const ENV_PATH = path.join(__dirname, '..', '..', '.env');
if (!fs.existsSync(ENV_PATH)) {
  throw new Error(`Missing env file: ${ENV_PATH}`);
}
require('dotenv').config({ path: ENV_PATH, override: true });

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

const dbConfig = dbFromEnv();

const pool = mysql.createPool({
  host: dbConfig.host,
  port: dbConfig.port,
  user: dbConfig.user,
  password: dbConfig.password,
  database: dbConfig.database,
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_POOL_LIMIT || 25),
  connectTimeout: Number(process.env.DB_CONNECT_TIMEOUT_MS || 15_000),
  timezone: 'Z',
  ssl: dbConfig.ssl,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10_000,
});

async function query(sql, params = []) {
  const [rows] = await pool.execute(sql, params);
  return rows;
}

/** Run work on a dedicated connection inside BEGIN/COMMIT (ROLLBACK on error). */
async function withTransaction(fn) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await fn(connection);
    await connection.commit();
    return result;
  } catch (err) {
    try {
      await connection.rollback();
    } catch (_) {
      /* ignore rollback errors */
    }
    throw err;
  } finally {
    connection.release();
  }
}

async function ping() {
  await query('SELECT 1 AS ok');
}

/** Retry startup DB ping through brief Hostinger / network blips. */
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

module.exports = { pool, query, withTransaction, ping, pingWithRetry, dbConfig };