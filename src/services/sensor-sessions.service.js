'use strict';

const { pool, query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const devices = require('./devices.service');
const {
  ensureSensorSessionColumns,
} = require('../utils/ensure-sensor-session-columns');
const { ensureAuthTables } = require('../utils/ensure-auth-tables');
const { makeOtp, makeToken } = require('../utils/crypto');
const { sendSensorUnpairOtp } = require('../utils/mail');

/** Production default = 120. Set SENSOR_WARMUP_MINUTES=2 for local timing tests. */
function warmupMinutes() {
  const n = Number(process.env.SENSOR_WARMUP_MINUTES ?? 120);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 120;
}

const SENSOR_LIFE_DAYS = 14;
const ACTIVE_STATUSES = ['warming_up', 'active'];

function toIso(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function lifeRemainingSeconds(row) {
  const expires = row.expires_at
    ? new Date(row.expires_at)
    : row.activated_at
      ? new Date(new Date(row.activated_at).getTime() + SENSOR_LIFE_DAYS * 86_400_000)
      : null;
  if (!expires || Number.isNaN(expires.getTime())) return 0;
  return Math.max(0, Math.floor((expires.getTime() - Date.now()) / 1000));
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

  const lifeLeft = lifeRemainingSeconds(row);
  return {
    id: row.id,
    sensorId: row.sensor_id,
    status: row.status,
    activatedAt: toIso(row.activated_at),
    startedAt: toIso(row.activated_at),
    warmupEndsAt: toIso(row.warmup_ends_at),
    expiresAt: toIso(row.expires_at),
    unpairedAt: toIso(row.unpaired_at),
    unpairReason: row.unpair_reason || null,
    remainingSeconds: remaining,
    lifeRemainingSeconds: lifeLeft,
    lifeExpired: lifeLeft <= 0 && !!row.activated_at,
  };
}

/**
 * True when this BLE/serial was already stored for the user (CGMDevices)
 * longer than a warm-up window, or they already finished a session for it.
 * Used so reconnect / login never restarts the Home cooldown.
 */
async function shouldSkipWarmupForIdentity(userId, sensorId) {
  const key = devices.normalizeBleKey(sensorId);
  if (!key) return false;

  // Finished or already-active session for this hardware ⇒ reconnect.
  // Filter in JS — SQL REPLACE + bound params mixes Hostinger collations.
  const prior = await query(
    `SELECT id, sensor_id FROM sensor_sessions
     WHERE user_id = ?
       AND status IN ('active', 'ended')`,
    [userId],
  );
  if (
    prior.some((row) => devices.normalizeBleKey(row.sensor_id) === key)
  ) {
    return true;
  }

  const knownDevice = await devices.findByBleOrSerial(userId, sensorId);
  if (!knownDevice?.CreatedAt) return false;
  const created = new Date(knownDevice.CreatedAt);
  if (Number.isNaN(created.getTime())) return false;
  // Device already in CGMDevices longer than a warm-up window ⇒ not first wear.
  return Date.now() - created.getTime() > warmupMinutes() * 60_000;
}

/** Promote warming_up → active when the clock has elapsed (or known BLE reuse). */
async function promoteIfDue(row, userId) {
  if (!row || row.status !== 'warming_up') return row;

  const ends = row.warmup_ends_at ? new Date(row.warmup_ends_at) : null;
  const pastClock =
    ends && !Number.isNaN(ends.getTime()) && ends.getTime() <= Date.now();

  let knownReuse = false;
  if (!pastClock) {
    try {
      const key = devices.normalizeBleKey(row.sensor_id);
      const olderDone = await query(
        `SELECT id, sensor_id FROM sensor_sessions
         WHERE user_id = ?
           AND status IN ('active', 'ended')
           AND id < ?`,
        [userId, row.id],
      ).then((rows) =>
        rows.filter((r) => devices.normalizeBleKey(r.sensor_id) === key),
      );
      const device = await devices.findByBleOrSerial(userId, row.sensor_id);
      const created = device?.CreatedAt ? new Date(device.CreatedAt) : null;
      const devicePastWarmup =
        created &&
        !Number.isNaN(created.getTime()) &&
        Date.now() - created.getTime() > warmupMinutes() * 60_000;
      // Promote stuck warm-ups for hardware that was already in CGMDevices.
      knownReuse = olderDone.length > 0 || !!devicePastWarmup;
    } catch (_) {
      knownReuse = false;
    }
  }

  if (!pastClock && !knownReuse) return row;

  await query(
    `UPDATE sensor_sessions
     SET status = 'active',
         warmup_ends_at = LEAST(warmup_ends_at, UTC_TIMESTAMP())
     WHERE id = ? AND user_id = ? AND status = 'warming_up'`,
    [row.id, userId],
  );
  return {
    ...row,
    status: 'active',
    remaining_seconds: 0,
    warmup_ends_at: pastClock ? row.warmup_ends_at : new Date(),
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
  if (!rows[0]) return null;
  // Auto-fix stale warming_up so Home never shows a dead countdown.
  if (!connection) {
    return promoteIfDue(rows[0], userId);
  }
  return rows[0];
}

async function activate(userId, body) {
  await ensureSensorSessionColumns();
  const sensorId = String(body.sensorId || body.sensor_id || '').trim();
  if (!sensorId) throw new HttpError(400, 'sensorId is required.');

  const replace =
    body.replace === true ||
    String(body.replace || '').toLowerCase() === 'true';

  let skipWarmup =
    body.skipWarmup === true ||
    String(body.skipWarmup || '').toLowerCase() === 'true' ||
    Number(body.warmupMinutes) === 0 ||
    Number(body.warmupHours) === 0;

  // Known BLE in CGMDevices / prior sensor_sessions → never re-run 2h clock.
  if (!skipWarmup) {
    try {
      skipWarmup = await shouldSkipWarmupForIdentity(userId, sensorId);
    } catch (_) {
      /* keep client flag */
    }
  }

  const existing = await fetchCurrent(userId);
  if (existing) {
    const same =
      devices.normalizeBleKey(existing.sensor_id) ===
      devices.normalizeBleKey(sensorId);
    if (same) {
      // Same sensor reconnect — keep clock, but promote if due / skip requested.
      if (skipWarmup && existing.status === 'warming_up') {
        await query(
          `UPDATE sensor_sessions
           SET status = 'active', warmup_ends_at = UTC_TIMESTAMP()
           WHERE id = ? AND user_id = ?`,
          [existing.id, userId],
        );
        return view({
          ...existing,
          status: 'active',
          remaining_seconds: 0,
          warmup_ends_at: new Date(),
        });
      }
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
             user_id, sensor_id, activated_at, warmup_ends_at, expires_at, status
           ) VALUES (
             ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP(),
             DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${SENSOR_LIFE_DAYS} DAY), 'active'
           )`
        : `INSERT INTO sensor_sessions (
             user_id, sensor_id, activated_at, warmup_ends_at, expires_at, status
           ) VALUES (
             ?, ?, UTC_TIMESTAMP(), DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? MINUTE),
             DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${SENSOR_LIFE_DAYS} DAY), 'warming_up'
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
  await ensureSensorSessionColumns();
  const row = await fetchCurrent(userId);
  if (!row) throw new HttpError(404, 'No active sensor session found.');
  return view(row);
}

/**
 * Email a 6-digit OTP (same style as password reset) before permanent unpair.
 */
async function requestUnpairOtp(userId) {
  await ensureAuthTables();
  await ensureSensorSessionColumns();

  const row = await fetchCurrent(userId);
  if (!row) throw new HttpError(404, 'No active sensor session found.');

  const users = await query(
    'SELECT Id, Email, FullName FROM Users WHERE Id=? LIMIT 1',
    [userId],
  );
  const user = users[0];
  const email = String(user?.Email || '')
    .trim()
    .toLowerCase();
  if (!email) {
    throw new HttpError(400, 'No email on this account to send a verification code.');
  }

  const otp = makeOtp();
  const token = makeToken();
  await query(
    'UPDATE SensorUnpairRequests SET IsUsed=1, UsedAt=UTC_TIMESTAMP() WHERE UserId=? AND IsUsed=0',
    [userId],
  );
  await query(
    `INSERT INTO SensorUnpairRequests(UserId,Email,Token,OtpCode,ExpiresAt,IsUsed,CreatedAt)
     VALUES(?,?,?,?,DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 MINUTE),0,UTC_TIMESTAMP())`,
    [userId, email, token, otp],
  );
  console.log(`[SENSOR] unpair OTP for ${email}: ${otp}`);
  const sent = await sendSensorUnpairOtp(email, otp);
  if (!sent) {
    console.warn(
      `[SENSOR] Unpair OTP email was not delivered to ${email}. OTP is still valid (see log above).`,
    );
  }
  return {
    success: true,
    message: 'If the account exists, a verification code was sent to your email.',
    emailHint: email.replace(/(.{2}).+(@.+)/, '$1***$2'),
  };
}

/**
 * Permanent early removal after client multi-step confirmation + email OTP.
 * Does NOT run for Bluetooth OFF, logout, or temporary disconnect.
 */
async function permanentlyUnpair(userId, body = {}) {
  await ensureSensorSessionColumns();
  await ensureAuthTables();

  const phrase = String(body.confirmPhrase || body.confirmation || '')
    .trim()
    .toUpperCase();
  if (phrase !== 'UNPAIR') {
    throw new HttpError(
      400,
      'Type UNPAIR to confirm permanent sensor removal.',
    );
  }

  const ack =
    body.acknowledgeCannotRepair === true &&
    body.acknowledgeLifeLost === true &&
    body.acknowledgeMonitoringStops === true &&
    body.acknowledgeReplacementRequired === true;
  if (!ack) {
    throw new HttpError(
      400,
      'All permanent-removal acknowledgements are required.',
    );
  }

  const otp = String(body.code || body.otp || body.otpCode || '').trim();
  if (!/^\d{6}$/.test(otp)) {
    throw new HttpError(
      400,
      'Enter the 6-digit verification code sent to your email.',
    );
  }
  const otpRows = await query(
    `SELECT Id FROM SensorUnpairRequests
     WHERE UserId=? AND OtpCode=? AND IsUsed=0 AND ExpiresAt>UTC_TIMESTAMP()
     ORDER BY CreatedAt DESC LIMIT 1`,
    [userId, otp],
  );
  if (!otpRows.length) {
    throw new HttpError(400, 'Invalid or expired verification code.');
  }
  await query(
    'UPDATE SensorUnpairRequests SET IsUsed=1, UsedAt=UTC_TIMESTAMP() WHERE Id=?',
    [otpRows[0].Id],
  );

  const row = await fetchCurrent(userId);
  if (!row) throw new HttpError(404, 'No active sensor session found.');

  const reason = String(body.reason || body.unpairReason || 'user_confirmed')
    .trim()
    .slice(0, 255);

  await query(
    `UPDATE sensor_sessions
     SET status = 'ended',
         unpaired_at = UTC_TIMESTAMP(),
         unpair_reason = ?
     WHERE id = ?
       AND user_id = ?
       AND status IN ('warming_up', 'active')`,
    [reason || 'user_confirmed', row.id, userId],
  );

  // Stop legacy Sensors row — expiry processing stays separate from unpair.
  try {
    await query(
      `UPDATE Sensors
       SET Status='Stopped', IsActive=0, EndedAt=UTC_TIMESTAMP()
       WHERE UserId=? AND IsActive=1`,
      [userId],
    );
  } catch (_) {
    /* Sensors table optional in some envs */
  }

  const updatedRows = await query(
    `SELECT *, 0 AS remaining_seconds
     FROM sensor_sessions
     WHERE id = ? AND user_id = ?
     LIMIT 1`,
    [row.id, userId],
  );
  return view(
    updatedRows[0] || {
      ...row,
      status: 'ended',
      unpaired_at: new Date(),
      unpair_reason: reason,
    },
  );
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
  requestUnpairOtp,
  permanentlyUnpair,
  endOpenSessions,
  ACTIVE_STATUSES,
  shouldSkipWarmupForIdentity,
  SENSOR_LIFE_DAYS,
};
