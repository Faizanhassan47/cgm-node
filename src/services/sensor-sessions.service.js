'use strict';

const { pool, query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');

/** Production default = 120. Set SENSOR_WARMUP_MINUTES=2 for local timing tests. */
function warmupMinutes() {
  const n = Number(process.env.SENSOR_WARMUP_MINUTES ?? 120);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 120;
}

const ACTIVE_STATUSES = ['warming_up', 'active'];

function toIso(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function view(row) {
  const remaining =
    row.remaining_seconds != null
      ? Math.max(0, Number(row.remaining_seconds))
      : (() => {
          const ends = row.warmup_ends_at ? new Date(row.warmup_ends_at) : null;
          if (!ends) return 0;
          return Math.max(0, Math.floor((ends.getTime() - Date.now()) / 1000));
        })();

  return {
    id: row.id,
    sensorId: row.sensor_id,
    status: row.status,
    activatedAt: toIso(row.activated_at),
    warmupEndsAt: toIso(row.warmup_ends_at),
    remainingSeconds: remaining,
  };
}

async function fetchCurrent(userId, connection) {
  const exec = connection
    ? (sql, params) => connection.execute(sql, params).then(([rows]) => rows)
    : query;
  const rows = await exec(
    `SELECT *,
      GREATEST(
        0,
        TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), warmup_ends_at)
      ) AS remaining_seconds
     FROM sensor_sessions
     WHERE user_id = ?
       AND status IN ('warming_up', 'active')
     ORDER BY id DESC
     LIMIT 1`,
    [userId],
  );
  return rows[0] || null;
}

async function activate(userId, body) {
  const sensorId = String(body.sensorId || body.sensor_id || '').trim();
  if (!sensorId) throw new HttpError(400, 'sensorId is required.');

  const replace =
    body.replace === true ||
    String(body.replace || '').toLowerCase() === 'true';
  const skipWarmup =
    body.skipWarmup === true ||
    String(body.skipWarmup || '').toLowerCase() === 'true' ||
    Number(body.warmupMinutes) === 0 ||
    Number(body.warmupHours) === 0;

  const existing = await fetchCurrent(userId);
  if (existing) {
    if (String(existing.sensor_id) === sensorId) {
      // Same sensor reconnect — keep the original warm-up clock.
      return view(existing);
    }
    if (!replace) {
      throw new HttpError(
        409,
        'An active sensor session already exists. Pass replace=true to start a new one.',
        { session: view(existing) },
      );
    }
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    await connection.execute(
      `UPDATE sensor_sessions
       SET status = 'ended'
       WHERE user_id = ?
         AND status IN ('warming_up', 'active')`,
      [userId],
    );

    const fromBody = Number(body.warmupMinutes);
    const minutes =
      Number.isFinite(fromBody) && fromBody >= 0
        ? Math.floor(fromBody)
        : warmupMinutes();
    const [result] = await connection.execute(
      skipWarmup || minutes === 0
        ? `INSERT INTO sensor_sessions (
             user_id, sensor_id, activated_at, warmup_ends_at, status
           ) VALUES (?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), 'active')`
        : `INSERT INTO sensor_sessions (
             user_id, sensor_id, activated_at, warmup_ends_at, status
           ) VALUES (
             ?, ?, UTC_TIMESTAMP(), DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? MINUTE), 'warming_up'
           )`,
      skipWarmup || minutes === 0
        ? [userId, sensorId]
        : [userId, sensorId, minutes],
    );

    const [rows] = await connection.execute(
      `SELECT *,
        GREATEST(
          0,
          TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), warmup_ends_at)
        ) AS remaining_seconds
       FROM sensor_sessions
       WHERE id = ?
       LIMIT 1`,
      [result.insertId],
    );

    await connection.commit();
    return view(rows[0]);
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

async function currentSession(userId) {
  const row = await fetchCurrent(userId);
  if (!row) throw new HttpError(404, 'No active sensor session found.');
  return view(row);
}

async function markReady(userId, body) {
  const sessionId = Number(body.id || body.sessionId || body.session_id);
  if (!sessionId) throw new HttpError(400, 'id is required.');

  // Client must confirm BLE readiness — countdown alone is not enough.
  const bleReady =
    body.bleReady === true ||
    String(body.bleReady || '').toLowerCase() === 'true' ||
    body.sensorReady === true ||
    String(body.sensorReady || '').toLowerCase() === 'true';
  if (!bleReady) {
    throw new HttpError(
      400,
      'Sensor readiness was not confirmed. Wait for BLE to report ready after warm-up.',
    );
  }

  const result = await query(
    `UPDATE sensor_sessions
     SET status = 'active'
     WHERE id = ?
       AND user_id = ?
       AND status = 'warming_up'
       AND warmup_ends_at <= UTC_TIMESTAMP()`,
    [sessionId, userId],
  );

  if (!result.affectedRows) {
    const rows = await query(
      `SELECT *,
        GREATEST(
          0,
          TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), warmup_ends_at)
        ) AS remaining_seconds
       FROM sensor_sessions
       WHERE id = ? AND user_id = ?
       LIMIT 1`,
      [sessionId, userId],
    );
    if (!rows.length) throw new HttpError(404, 'Sensor session not found.');
    const row = rows[0];
    if (row.status === 'active') return view(row);
    if (row.status !== 'warming_up') {
      throw new HttpError(400, `Session cannot be marked ready (status=${row.status}).`);
    }
    throw new HttpError(400, 'Warm-up has not finished yet.', {
      remainingSeconds: Number(row.remaining_seconds) || 0,
      warmupEndsAt: toIso(row.warmup_ends_at),
    });
  }

  const rows = await query(
    `SELECT *, 0 AS remaining_seconds
     FROM sensor_sessions
     WHERE id = ? AND user_id = ?
     LIMIT 1`,
    [sessionId, userId],
  );
  return view(rows[0]);
}

/** Ends any open session for this user (used when Sensors/stop runs). */
async function endOpenSessions(userId) {
  await query(
    `UPDATE sensor_sessions
     SET status = 'ended'
     WHERE user_id = ?
       AND status IN ('warming_up', 'active')`,
    [userId],
  );
}

module.exports = {
  activate,
  currentSession,
  markReady,
  endOpenSessions,
  ACTIVE_STATUSES,
};
