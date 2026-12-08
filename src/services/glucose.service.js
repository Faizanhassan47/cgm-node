'use strict';

const {
  pool,
  query,
  withTransaction,
  withConnection,
} = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const {
  publishGlucoseUpdate,
  publishNotification,
} = require('../websocket/glucoseHub');
const pushService = require('./push.service');

function positiveInteger(value, fallback) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/**
 * GLUCOSE_SKIP_NOTIFY=1 → skip ALL post-commit notify (alerts + WS + FCM). Staging only.
 * DISABLE_EXTERNAL_NOTIFY=1 → keep internal alerts + WS; skip FCM only.
 */
const NOTIFY_CONCURRENCY = positiveInteger(
  process.env.GLUCOSE_NOTIFY_CONCURRENCY,
  4,
);
const MAX_NOTIFY_PENDING = positiveInteger(
  process.env.GLUCOSE_MAX_NOTIFY_PENDING,
  500,
);
let activeNotifies = 0;
let pendingNotifies = 0;
const notifyWaiters = [];

function acquireNotifySlot() {
  if (activeNotifies < NOTIFY_CONCURRENCY) {
    activeNotifies += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => notifyWaiters.push(resolve));
}

function releaseNotifySlot() {
  const next = notifyWaiters.shift();
  if (next) {
    next();
    return;
  }
  activeNotifies -= 1;
}

function skipAllNotify() {
  return String(process.env.GLUCOSE_SKIP_NOTIFY || '').toLowerCase() === '1';
}

function skipExternalNotify() {
  return (
    String(process.env.DISABLE_EXTERNAL_NOTIFY || '').toLowerCase() === '1'
  );
}

/** Live emergency window: readings newer than this are treated as live. */
const LIVE_READING_MAX_AGE_MS = positiveInteger(
  process.env.GLUCOSE_LIVE_READING_MAX_AGE_MS,
  15 * 60_000,
);

function isLiveReading(measurementTime) {
  const t = measurementTime instanceof Date ? measurementTime : new Date(measurementTime);
  if (Number.isNaN(t.getTime())) return false;
  return Date.now() - t.getTime() <= LIVE_READING_MAX_AGE_MS;
}

function recordStage(name, ms) {
  try {
    require('../middlewares/metrics').recordStage(name, ms);
  } catch (_) {
    /* ignore */
  }
}

let notifyDroppedFull = 0;

function notifySafely(userId, sensorId, value, measurementTime, options = {}) {
  if (skipAllNotify()) return;
  if (pendingNotifies >= MAX_NOTIFY_PENDING) {
    notifyDroppedFull += 1;
    recordStage('notify_dropped_queue_full', 0);
    // Critical clinical values must still persist alerts (no silent discard).
    const v = Number(value);
    const likelyCritical =
      Number.isFinite(v) && v > 0 && (v <= 55 || v >= 250);
    if (likelyCritical) {
      // Durable path: persist Alert + AlertQueue row (worker recovers delivery).
      // Do not expand in-memory notify concurrency unboundedly.
      void (async () => {
        try {
          const alert = await maybeCreateAlert(
            userId,
            sensorId,
            value,
            measurementTime,
            { historical: options.historical === true },
          );
          if (alert?.alertId) {
            await pushService.enqueueAlert(alert.alertId);
            recordStage('critical_alert_durable_enqueue', 0);
          }
        } catch (err) {
          console.warn(
            '[glucose] critical durable enqueue after queue-full failed:',
            err.message || err,
          );
        }
      })();
    } else if (notifyDroppedFull % 50 === 1) {
      console.warn(
        '[glucose] notify queue full; non-critical background notify dropped',
        { dropped: notifyDroppedFull },
      );
    }
    return;
  }
  pendingNotifies += 1;
  void (async () => {
    const t0 = process.hrtime.bigint();
    await acquireNotifySlot();
    try {
      await notify(userId, sensorId, value, measurementTime, options);
    } catch (err) {
      console.error('[glucose] notification failed:', err.message || err);
    } finally {
      recordStage('notify_total', Number(process.hrtime.bigint() - t0) / 1e6);
      releaseNotifySlot();
      pendingNotifies = Math.max(0, pendingNotifies - 1);
    }
  })();
}

/** Cap parallel DB writers so 1000 concurrent posts don't exhaust the pool. */
const WRITE_CONCURRENCY = positiveInteger(
  process.env.GLUCOSE_WRITE_CONCURRENCY,
  16,
);

const MAX_PENDING_WRITES = positiveInteger(
  process.env.GLUCOSE_MAX_PENDING_WRITES,
  2000,
);

const sensorQueues = new Map();

let activeWriters = 0;
let pendingWrites = 0;

const writerWaiters = [];
function acquireWriteSlot() {
  if (activeWriters < WRITE_CONCURRENCY) {
    activeWriters += 1;
    return Promise.resolve();
  }
  // Waiter inherits the released slot (no extra increment).
  return new Promise((resolve) => {
    writerWaiters.push(resolve);
  });
}

function releaseWriteSlot() {
  const next = writerWaiters.shift();
  if (next) {
    next();
    return;
  }
  activeWriters -= 1;
}

/**
 * Serialize writes per sensor and limit global concurrency.
 * Same-sensor posts run one-at-a-time; different sensors share a pool of slots.
 */
function enqueueSensorWrite(sensorId, work) {
  if (pendingWrites >= MAX_PENDING_WRITES) {
    const err = new HttpError(503, 'Glucose service is busy. Please retry.');
    err.code = 'OVERLOADED';
    throw err;
  }

  pendingWrites += 1;

  const key = String(sensorId);

  const previous = sensorQueues.get(key) || Promise.resolve();

  const run = previous
    .catch(() => {})
    .then(async () => {
      await acquireWriteSlot();

      try {
        return await work();
      } finally {
        releaseWriteSlot();
      }
    })
    .finally(() => {
      pendingWrites -= 1;
    });

  const tail = run.catch(() => {});

  sensorQueues.set(key, tail);

  tail.finally(() => {
    if (sensorQueues.get(key) === tail) {
      sensorQueues.delete(key);
    }
  });

  return run;
}

function exactSecond(value) {
  const d = new Date(value);
  d.setMilliseconds(0);
  return d;
}

function toMysqlDatetime(d) {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

async function resolveSensor(sensorId, userId, { requireExplicit = false } = {}) {
  const columns = `
    Id,
    UserId,
    DeviceId,
    SensorIdentifier,
    Status,
    StartedAt,
    ActivatedAt,
    ExpiresAt,
    LastReadingAt
  `;

  if (sensorId != null) {
    const owned = await query(
      `SELECT ${columns}
       FROM Sensors
       WHERE Id = ? AND UserId = ?
       LIMIT 1`,
      [Number(sensorId), userId],
    );

    if (owned.length) {
      return owned[0];
    }

    // Explicit sensorId must not silently fall back to another sensor.
    if (requireExplicit || sensorId !== undefined) {
      throw new HttpError(404, 'Sensor not found.');
    }
  }

  const active = await query(
    `SELECT ${columns}
     FROM Sensors
     WHERE UserId = ?
       AND IsActive = 1
       AND Status <> 'Expired'
     ORDER BY StartedAt DESC
     LIMIT 1`,
    [userId],
  );

  if (!active.length) {
    throw new HttpError(404, 'Sensor not found.');
  }

  return active[0];
}

/**
 * Warm-up clock lookup. Used to reject MySQL inserts until calibration ends.
 */
async function resolveWarmupEndsAt(userId, sensor) {
  const status = String(sensor.Status || '').toLowerCase();
  if (status === 'warmup' && sensor.ActivatedAt) {
    const ends = new Date(sensor.ActivatedAt);
    if (!Number.isNaN(ends.getTime())) return ends;
  }

  const serial = String(sensor.SensorIdentifier || '').trim();
  if (!serial) return null;
  const key = serial.replace(/[^a-fA-F0-9]/g, '').toUpperCase();
  if (!key) return null;

  try {
    const rows = await query(
      `SELECT sensor_id, warmup_ends_at, status
       FROM sensor_sessions
       WHERE user_id = ?
       ORDER BY id DESC
       LIMIT 40`,
      [userId],
    );
    const match = rows.find(
      (row) =>
        String(row.sensor_id || '')
          .replace(/[^a-fA-F0-9]/g, '')
          .toUpperCase() === key,
    );
    if (!match?.warmup_ends_at) return null;
    // Live warming_up session always defines the clock.
    if (String(match.status || '').toLowerCase() === 'warming_up') {
      const ends = new Date(match.warmup_ends_at);
      return Number.isNaN(ends.getTime()) ? null : ends;
    }
    const ends = new Date(match.warmup_ends_at);
    return Number.isNaN(ends.getTime()) ? null : ends;
  } catch (_) {
    return null;
  }
}

/** Reject inserts while sensor_sessions / Sensors are still in warm-up. */
function warmupRejectReason(sensor, warmupEndsAt) {
  const status = String(sensor?.Status || '').toLowerCase();
  const ends =
    warmupEndsAt instanceof Date
      ? warmupEndsAt
      : warmupEndsAt
        ? new Date(warmupEndsAt)
        : sensor?.ActivatedAt && status === 'warmup'
          ? new Date(sensor.ActivatedAt)
          : null;
  if (ends && !Number.isNaN(ends.getTime()) && ends.getTime() > Date.now()) {
    return 'Sensor is still warming up. Readings are ignored until calibration completes.';
  }
  if (status === 'warmup') {
    return 'Sensor is still warming up. Readings are ignored until calibration completes.';
  }
  return null;
}

function getWriteStats() {
  return {
    writeConcurrency: WRITE_CONCURRENCY,
    maxPendingWrites: MAX_PENDING_WRITES,
    activeWriters,
    pendingWrites,
    waitingSlots: writerWaiters.length,
    sensorQueues: sensorQueues.size,
    notifyConcurrency: NOTIFY_CONCURRENCY,
    maxNotifyPending: MAX_NOTIFY_PENDING,
    activeNotifies,
    pendingNotifies,
    notifyDroppedQueueFull: notifyDroppedFull,
  };
}

function optionalFiniteNumber(raw, fieldLabel) {
  if (raw == null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) {
    return `${fieldLabel} must be a finite number.`;
  }
  return null;
}

function optionalValidTimestamp(raw, fieldLabel) {
  if (raw == null || raw === '') return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    return `${fieldLabel} is invalid.`;
  }
  return null;
}

/**
 * Shared validation for measurement + sync-bulk.
 *
 * Sensor protocol (Flutter cgm_sdk / firmware):
 * - Abnormal / warmup / gap readings store glucose as null (not arbitrary negatives).
 * - SequenceNumber 65535 is a firmware sentinel and must be rejected.
 * - Physiologic glucose is mg/dL in 20–600 when present.
 */
const FIRMWARE_SEQ_SENTINEL = 65535;

function validateReading(sensor, dto) {
  if (dto.measurementTime == null || dto.measurementTime === '') {
    return 'measurementTime is required.';
  }
  const t = new Date(dto.measurementTime);
  if (Number.isNaN(t.getTime())) return 'Invalid measurementTime.';
  const futureSkew = Date.now() + 5 * 60_000;
  if (t.getTime() > futureSkew) {
    return 'measurementTime is too far in the future.';
  }
  if (sensor.StartedAt && t < new Date(sensor.StartedAt)) {
    return 'measurementTime is before sensor start.';
  }
  if (sensor.ExpiresAt && t > new Date(sensor.ExpiresAt)) {
    return 'measurementTime is after sensor expiry.';
  }

  if (dto.glucoseValue != null && dto.glucoseValue !== '') {
    const v =
      typeof dto.glucoseValue === 'number'
        ? dto.glucoseValue
        : Number(dto.glucoseValue);
    if (!Number.isFinite(v)) {
      return 'glucoseValue must be a finite number.';
    }
    // Protocol: gaps/abnormal = null. Do not accept arbitrary negative codes.
    if (v < 20 || v > 600) {
      return 'glucoseValue out of range (expected mg/dL 20-600, or null for sensor gap/abnormal).';
    }
  }

  if (dto.sequenceNumber != null && dto.sequenceNumber !== '') {
    const seq =
      typeof dto.sequenceNumber === 'number'
        ? dto.sequenceNumber
        : Number(dto.sequenceNumber);
    if (!Number.isFinite(seq)) {
      return 'sequenceNumber must be a finite number.';
    }
    if (seq === FIRMWARE_SEQ_SENTINEL || seq < 0) {
      return 'sequenceNumber is a firmware sentinel / invalid.';
    }
  }

  const numericOptionals = [
    ['batteryVoltageMv', dto.batteryVoltageMv],
    ['deviceTemperatureC', dto.deviceTemperatureC],
    ['we1CurrentNa', dto.we1CurrentNa],
    ['trend', dto.trend],
    ['quality', dto.quality],
    ['temperature', dto.temperature],
    ['batteryLevel', dto.batteryLevel],
    ['signalStrength', dto.signalStrength],
  ];
  for (const [name, raw] of numericOptionals) {
    const err = optionalFiniteNumber(raw, name);
    if (err) return err;
  }

  for (const [name, raw] of [
    ['receivedAt', dto.receivedAt],
    ['createdAt', dto.createdAt],
  ]) {
    const err = optionalValidTimestamp(raw, name);
    if (err) return err;
  }

  return null;
}

function coerceOptionalNumber(raw) {
  if (raw == null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

async function upsertReadingOnConnection(connection, userId, sensor, dto) {
  const measurementTime = exactSecond(dto.measurementTime);
  const mt = toMysqlDatetime(measurementTime);
  const receivedAt = dto.receivedAt
    ? toMysqlDatetime(exactSecond(dto.receivedAt))
    : null;

  // Lock owned sensor row so concurrent LastReadingAt updates stay correct.
  let t = process.hrtime.bigint();
  const [locked] = await connection.execute(
    `SELECT Id FROM Sensors WHERE Id=? AND UserId=? FOR UPDATE`,
    [sensor.Id, userId],
  );
  recordStage('sql_select_for_update', Number(process.hrtime.bigint() - t) / 1e6);
  if (!locked.length) {
    throw new HttpError(404, 'Sensor not found.');
  }

  t = process.hrtime.bigint();
  await connection.execute(
    `UPDATE Sensors
     SET LastReadingAt = ?
     WHERE Id = ?
       AND UserId = ?
       AND (
         LastReadingAt IS NULL
         OR LastReadingAt < ?
       )`,
    [mt, sensor.Id, userId, mt],
  );
  recordStage('sql_last_reading_update', Number(process.hrtime.bigint() - t) / 1e6);

  t = process.hrtime.bigint();
  await connection.execute(
    `INSERT INTO GlucoseMeasurements (
      SensorId,
      MeasurementTime,
      UserId,
      DeviceId,
      SequenceNumber,
      GlucoseValue,
      BatteryVoltageMv,
      DeviceTemperatureC,
      WE1CurrentNa,
      IsSynced,
      CreatedAt,
      ReceivedAt,
      Source
    )
    VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?,
      1, UTC_TIMESTAMP(), ?, ?
    )
    ON DUPLICATE KEY UPDATE
      GlucoseValue = VALUES(GlucoseValue),
      BatteryVoltageMv = VALUES(BatteryVoltageMv),
      DeviceTemperatureC = VALUES(DeviceTemperatureC),
      WE1CurrentNa = VALUES(WE1CurrentNa),
      SequenceNumber = COALESCE(
        VALUES(SequenceNumber),
        SequenceNumber
      ),
      IsSynced = 1,
      ReceivedAt = COALESCE(
        VALUES(ReceivedAt),
        ReceivedAt
      ),
      Source = COALESCE(
        VALUES(Source),
        Source
      )`,
    [
      sensor.Id,
      mt,
      userId,
      sensor.DeviceId || null,
      coerceOptionalNumber(dto.sequenceNumber),
      coerceOptionalNumber(dto.glucoseValue),
      coerceOptionalNumber(dto.batteryVoltageMv),
      coerceOptionalNumber(dto.deviceTemperatureC),
      coerceOptionalNumber(dto.we1CurrentNa),
      receivedAt,
      dto.source || null,
    ],
  );
  recordStage('sql_glucose_upsert', Number(process.hrtime.bigint() - t) / 1e6);

  return measurementTime;
}

function useStoredProcedureWrite() {
  return String(process.env.GLUCOSE_USE_SP || '1').toLowerCase() !== '0';
}

/**
 * One client↔MySQL round trip: ownership + lifecycle + upsert + LastReadingAt.
 * Requires sp_upsert_glucose_measurement (see sql/review/).
 */
async function upsertReadingViaSp(userId, sensorId, dto) {
  const measurementTime = exactSecond(dto.measurementTime);
  const mt = toMysqlDatetime(measurementTime);
  const receivedAt = dto.receivedAt
    ? toMysqlDatetime(exactSecond(dto.receivedAt))
    : null;

  const t0 = process.hrtime.bigint();
  const statusRow = await withConnection(async (connection) => {
    const tCall = process.hrtime.bigint();
    const [raw] = await connection.query(
      'CALL sp_upsert_glucose_measurement(?,?,?,?,?,?,?,?,?,?)',
      [
        userId,
        Number(sensorId),
        mt,
        coerceOptionalNumber(dto.sequenceNumber),
        coerceOptionalNumber(dto.glucoseValue),
        coerceOptionalNumber(dto.batteryVoltageMv),
        coerceOptionalNumber(dto.deviceTemperatureC),
        coerceOptionalNumber(dto.we1CurrentNa),
        receivedAt,
        dto.source || null,
      ],
    );
    recordStage('sql_sp_call', Number(process.hrtime.bigint() - tCall) / 1e6);
    // mysql2: CALL returns [resultSetRows, ...] or nested arrays.
    const rows = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw;
    return rows && rows[0] ? rows[0] : { status: 'SQL_ERROR' };
  });
  recordStage('txn_total', Number(process.hrtime.bigint() - t0) / 1e6);

  const status = String(statusRow.status || '');
  if (status === 'SENSOR_NOT_FOUND') {
    throw new HttpError(404, 'Sensor not found.');
  }
  if (status === 'BEFORE_START') {
    throw new HttpError(400, 'measurementTime is before sensor start.');
  }
  if (status === 'AFTER_EXPIRY') {
    throw new HttpError(400, 'measurementTime is after sensor expiry.');
  }
  if (status !== 'OK') {
    throw new HttpError(500, 'Measurement write failed.');
  }
  return measurementTime;
}

async function upsertReading(userId, sensor, dto) {
  if (useStoredProcedureWrite()) {
    try {
      return await upsertReadingViaSp(userId, sensor.Id, dto);
    } catch (err) {
      // Fall back if procedure missing on this environment.
      if (
        err &&
        (err.code === 'ER_SP_DOES_NOT_EXIST' ||
          /sp_upsert_glucose_measurement/i.test(String(err.message || '')))
      ) {
        console.warn(
          '[glucose] SP missing — falling back to multi-statement transaction',
        );
      } else {
        throw err;
      }
    }
  }
  const t0 = process.hrtime.bigint();
  const result = await withTransaction((connection) =>
    upsertReadingOnConnection(connection, userId, sensor, dto),
  );
  recordStage('txn_total', Number(process.hrtime.bigint() - t0) / 1e6);
  return result;
}

async function familyIdsForUser(userId) {
  const rows = await query(
    `SELECT Id FROM Families WHERE OwnerUserId=? AND IsActive=1
     UNION
     SELECT FamilyId AS Id FROM FamilyMembers WHERE UserId=? AND Status='Active'`,
    [userId, userId],
  );
  return rows.map((r) => Number(r.Id)).filter((id) => id > 0);
}

async function maybeCreateAlert(userId, sensorId, value, time, options = {}) {
  if (value == null || Number.isNaN(Number(value))) return null;
  const v = Number(value);
  // Sensor error / non-physiologic values do not create clinical alerts.
  if (!(v > 0)) return null;

  const profiles = await query(
    'SELECT TargetLow, TargetHigh, UrgentLowThreshold, UrgentHighThreshold FROM PatientProfile WHERE UserId=? LIMIT 1',
    [userId],
  );
  const p = profiles[0] || {};
  const urgentLow = Number(p.UrgentLowThreshold ?? 55);
  const urgentHigh = Number(p.UrgentHighThreshold ?? 250);
  const low = Number(p.TargetLow ?? 80);
  const high = Number(p.TargetHigh ?? 130);

  let hit = null;
  if (v <= urgentLow) {
    hit = { type: 'UrgentLow', title: 'Urgent low glucose', severity: 'Critical' };
  } else if (v >= urgentHigh) {
    hit = { type: 'UrgentHigh', title: 'Urgent high glucose', severity: 'Critical' };
  } else if (v < low) {
    hit = { type: 'LowGlucose', title: 'Low glucose', severity: 'Warning' };
  } else if (v > high) {
    hit = { type: 'HighGlucose', title: 'High glucose', severity: 'Warning' };
  }
  if (!hit) return null;

  // Historical sync: only persist clinically important (Critical) alerts.
  if (options.historical && hit.severity !== 'Critical') {
    return null;
  }

  // Dedup + insert under a user-scoped lock (held until after COMMIT).
  const lockName = `cgm:alert:${userId}`;
  const connection = await pool.getConnection();
  try {
    const [lockRows] = await connection.execute(
      'SELECT GET_LOCK(?, 5) AS got',
      [lockName],
    );
    if (!lockRows.length || Number(lockRows[0].got) !== 1) {
      console.warn('[glucose] alert lock not acquired; skipping alert create');
      return null;
    }
    await connection.beginTransaction();
    try {
      const [recent] = await connection.execute(
        `SELECT Id FROM Alerts
         WHERE UserId=? AND AlertType=? AND AlertTime>=? AND AlertTime<=?
         ORDER BY AlertTime DESC LIMIT 1`,
        [
          userId,
          hit.type,
          toMysqlDatetime(new Date(time.getTime() - 15 * 60_000)),
          toMysqlDatetime(time),
        ],
      );
      if (recent.length) {
        await connection.commit();
        // Preserve alertId so Critical durable AlertQueue enqueue still runs.
        return {
          ...hit,
          alertId: Number(recent[0].Id),
          value: v,
          recipientIds: [userId],
          deduped: true,
        };
      }

      const message = `${hit.title}: ${v} mg/dL`;
      const [result] = await connection.execute(
        `INSERT INTO Alerts(UserId,SensorId,AlertType,Title,Message,GlucoseValue,GlucoseUnit,Severity,IsRead,AlertTime,CreatedAt)
         VALUES(?,?,?,?,?,?, 'mg/dL',?,0,?,UTC_TIMESTAMP())`,
        [
          userId,
          sensorId,
          hit.type,
          hit.title,
          message,
          v,
          hit.severity,
          toMysqlDatetime(time),
        ],
      );
      const alertId = result.insertId;
      const recipientIds = new Set([userId]);

      await connection.execute(
        'INSERT INTO AlertRecipients(AlertId,UserId,IsRead,CreatedAt) VALUES(?,?,0,UTC_TIMESTAMP())',
        [alertId, userId],
      );

      const [recipients] = await connection.execute(
        `SELECT DISTINCT m.UserId AS UserId FROM FamilyMembers m
         WHERE m.FamilyId IN (
           SELECT Id FROM Families WHERE OwnerUserId=? AND IsActive=1
           UNION SELECT FamilyId FROM FamilyMembers WHERE UserId=? AND Status='Active'
         ) AND m.Status='Active' AND COALESCE(m.ReceiveAlerts,1)=1`,
        [userId, userId],
      );
      for (const r of recipients) {
        const uid = Number(r.UserId);
        if (uid && uid !== userId) {
          recipientIds.add(uid);
          await connection.execute(
            'INSERT INTO AlertRecipients(AlertId,UserId,IsRead,CreatedAt) VALUES(?,?,0,UTC_TIMESTAMP())',
            [alertId, uid],
          );
        }
      }

      await connection.commit();
      return { ...hit, alertId, value: v, recipientIds: [...recipientIds] };
    } catch (err) {
      try {
        await connection.rollback();
      } catch (_) {
        /* ignore */
      }
      throw err;
    }
  } finally {
    await connection.execute('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
    connection.release();
  }
}

/**
 * @param {object} [options]
 * @param {boolean} [options.historical] — backfill: critical alerts + no live WS fan-out urgency
 * @param {boolean} [options.emitLiveReading=true] — publish ReceiveGlucoseUpdate
 * @param {boolean} [options.emergencyPush] — force FCM even for historical critical
 */
async function notify(userId, sensorId, value, time, options = {}) {
  const historical =
    options.historical === true ||
    (options.historical !== false && !isLiveReading(time));
  const emitLiveReading = options.emitLiveReading !== false && !historical;
  const allowEmergencyPush =
    options.emergencyPush === true || (!historical && !skipExternalNotify());

  const families = await familyIdsForUser(userId);
  const alert = await maybeCreateAlert(userId, sensorId, value, time, {
    historical,
  }).catch((err) => {
    console.warn('[glucose] alert failed:', err.message);
    return null;
  });

  if (emitLiveReading) {
    publishGlucoseUpdate(families, {
      userId,
      sensorId,
      glucoseValue: value == null ? null : Number(value),
      measurementTime: time.toISOString(),
      alert: alert
        ? {
            type: alert.type,
            title: alert.title,
            severity: alert.severity,
            alertId: alert.alertId,
          }
        : null,
    });
  }

  if (alert?.alertId) {
    const message = `${alert.title}: ${alert.value} mg/dL`;
    // Historical critical events still notify via user room (not silent).
    publishNotification(alert.recipientIds || [userId], {
      id: `alert:${alert.alertId}`,
      alertId: alert.alertId,
      alertType: alert.type,
      title: alert.title,
      message,
      severity: alert.severity,
      glucoseValue: alert.value,
      patientUserId: userId,
      sensorId,
      timestamp: time.toISOString(),
      isRead: false,
      historical: Boolean(historical),
    });

    // FCM is external — DISABLE_EXTERNAL_NOTIFY skips FCM only (alerts + WS still run).
    const shouldPushExternal =
      !skipExternalNotify() &&
      (allowEmergencyPush || (historical && alert.severity === 'Critical'));
    // Critical always gets a durable AlertQueue row (worker recovers delivery).
    const shouldDurableEnqueue =
      alert.severity === 'Critical' || shouldPushExternal;
    if (shouldDurableEnqueue) {
      void pushService
        .enqueueAlert(alert.alertId)
        .then(async () => {
          if (!shouldPushExternal || skipExternalNotify()) return;
          for (const uid of alert.recipientIds || [userId]) {
            await pushService.sendToUser(uid, {
              title: alert.title,
              body: message,
              data: {
                type: 'glucose_alert',
                alertId: String(alert.alertId),
                alertType: String(alert.type || ''),
                severity: String(alert.severity || ''),
                historical: historical ? '1' : '0',
              },
              channelId: 'cgm_urgent_channel',
              alertId: alert.alertId,
            });
          }
        })
        .catch((err) => {
          console.warn(
            '[glucose] AlertQueue/FCM enqueue failed:',
            err.message || err,
          );
        });
    }
  }
}

async function saveMeasurement(userId, body) {
  const httpStart = process.hrtime.bigint();
  if (body.sensorId == null) {
    throw new HttpError(400, 'sensorId is required.');
  }

  const spPath = useStoredProcedureWrite();
  let t = process.hrtime.bigint();

  const sensor = await resolveSensor(body.sensorId, userId, {
    requireExplicit: true,
  });
  recordStage('sensor_resolve', Number(process.hrtime.bigint() - t) / 1e6);

  const warmupEnds = await resolveWarmupEndsAt(userId, sensor);
  const warmupBlock = warmupRejectReason(sensor, warmupEnds);
  if (warmupBlock) throw new HttpError(409, warmupBlock);

  const error = validateReading(sensor, body);
  if (error) throw new HttpError(400, error);

  body.measurementTime = exactSecond(body.measurementTime).toISOString();

  t = process.hrtime.bigint();
  const measurementTime = await enqueueSensorWrite(sensor.Id, () =>
    upsertReading(userId, sensor, body),
  );
  recordStage('write_slot_occupancy', Number(process.hrtime.bigint() - t) / 1e6);

  notifySafely(userId, sensor.Id, body.glucoseValue, measurementTime, {
    historical: !isLiveReading(measurementTime),
  });

  recordStage(
    'measurement_handler_total',
    Number(process.hrtime.bigint() - httpStart) / 1e6,
  );

  return {
    message: 'Measurement saved successfully.',
    measurementTime: body.measurementTime,
  };
}

/**
 * Upsert batch and return counts verified against pre/post row existence.
 */
async function bulkUpsertReadings(connection, userId, sensor, batch) {
  if (!batch.length) {
    return { inserted: 0, duplicates: 0, acknowledged: [] };
  }

  const keys = batch.map((dto) => ({
    mt: toMysqlDatetime(exactSecond(dto.measurementTime)),
    seq: coerceOptionalNumber(dto.sequenceNumber),
    dto,
  }));

  // One pre-read for accurate duplicate accounting (PK time OR unique seq).
  const existingByTime = new Set();
  const existingBySeq = new Set();
  const timeList = keys.map((k) => k.mt);
  const seqs = keys.map((k) => k.seq).filter((s) => s != null);
  if (timeList.length || seqs.length) {
    const clauses = [];
    const paramsPre = [sensor.Id];
    if (timeList.length) {
      clauses.push(
        `MeasurementTime IN (${timeList.map(() => '?').join(',')})`,
      );
      paramsPre.push(...timeList);
    }
    if (seqs.length) {
      clauses.push(`SequenceNumber IN (${seqs.map(() => '?').join(',')})`);
      paramsPre.push(...seqs);
    }
    const [rows] = await connection.execute(
      `SELECT MeasurementTime, SequenceNumber FROM GlucoseMeasurements
       WHERE SensorId=? AND (${clauses.join(' OR ')})`,
      paramsPre,
    );
    for (const row of rows) {
      const mt =
        row.MeasurementTime instanceof Date
          ? toMysqlDatetime(exactSecond(row.MeasurementTime))
          : String(row.MeasurementTime).replace('T', ' ').slice(0, 19);
      existingByTime.add(mt);
      if (row.SequenceNumber != null) {
        existingBySeq.add(Number(row.SequenceNumber));
      }
    }
  }

  const placeholders = [];
  const params = [];
  for (const { mt, seq, dto } of keys) {
    const receivedAt = dto.receivedAt
      ? toMysqlDatetime(exactSecond(dto.receivedAt))
      : null;
    placeholders.push('(?,?,?,?,?,?,?,?,?,1,UTC_TIMESTAMP(),?,?)');
    params.push(
      sensor.Id,
      mt,
      userId,
      sensor.DeviceId || null,
      seq,
      coerceOptionalNumber(dto.glucoseValue),
      coerceOptionalNumber(dto.batteryVoltageMv),
      coerceOptionalNumber(dto.deviceTemperatureC),
      coerceOptionalNumber(dto.we1CurrentNa),
      receivedAt,
      dto.source || null,
    );
  }

  await connection.execute(
    `INSERT INTO GlucoseMeasurements(
      SensorId,MeasurementTime,UserId,DeviceId,SequenceNumber,GlucoseValue,
      BatteryVoltageMv,DeviceTemperatureC,WE1CurrentNa,IsSynced,CreatedAt,ReceivedAt,Source
    ) VALUES ${placeholders.join(',')}
    ON DUPLICATE KEY UPDATE
      GlucoseValue=VALUES(GlucoseValue),
      BatteryVoltageMv=VALUES(BatteryVoltageMv),
      DeviceTemperatureC=VALUES(DeviceTemperatureC),
      WE1CurrentNa=VALUES(WE1CurrentNa),
      SequenceNumber=COALESCE(VALUES(SequenceNumber), SequenceNumber),
      IsSynced=1,
      ReceivedAt=COALESCE(VALUES(ReceivedAt), ReceivedAt),
      Source=COALESCE(VALUES(Source), Source)`,
    params,
  );

  let inserted = 0;
  let duplicates = 0;
  const acknowledged = [];
  for (const { mt, seq, dto } of keys) {
    const wasDup =
      existingByTime.has(mt) || (seq != null && existingBySeq.has(seq));
    if (wasDup) duplicates += 1;
    else inserted += 1;
    if (seq != null) acknowledged.push(seq);
    else if (dto.sequenceNumber != null) {
      const n = coerceOptionalNumber(dto.sequenceNumber);
      if (n != null) acknowledged.push(n);
    }
  }

  return { inserted, duplicates, acknowledged };
}

async function syncBulk(userId, body) {
  if (body.sensorId == null) {
    throw new HttpError(400, 'sensorId is required.');
  }
  if (!Array.isArray(body.measurements)) {
    throw new HttpError(400, 'measurements array is required.');
  }
  if (body.measurements.length === 0) {
    throw new HttpError(400, 'measurements array must not be empty.');
  }

  const maxBulk = positiveInteger(process.env.GLUCOSE_BULK_MAX, 1000);
  if (body.measurements.length > maxBulk) {
    throw new HttpError(
      400,
      `Too many measurements in one request (max ${maxBulk}).`,
    );
  }

  const sensor = await resolveSensor(body.sensorId, userId, {
    requireExplicit: true,
  });
  const warmupEnds = await resolveWarmupEndsAt(userId, sensor);
  const warmupBlock = warmupRejectReason(sensor, warmupEnds);
  if (warmupBlock) {
    return {
      inserted: 0,
      duplicates: 0,
      acknowledged: [],
      skipped: body.measurements.map((d) => ({
        measurementTime: d.measurementTime,
        reason: warmupBlock,
      })),
      warmupBlocked: true,
    };
  }
  const accepted = [];
  const skipped = [];

  for (const d of body.measurements) {
    d.sensorId = body.sensorId;
    const error = validateReading(sensor, d);
    if (error) {
      skipped.push({ measurementTime: d.measurementTime, reason: error });
      continue;
    }
    // Consistent with single measurement: glucoseValue may be omitted/null
    // (sensor gap) or a finite error code; only invalid shapes are skipped.
    accepted.push(d);
  }

  const unique = [
    ...new Map(
      accepted.map((m) => [
        m.sequenceNumber ?? exactSecond(m.measurementTime).getTime(),
        m,
      ]),
    ).values(),
  ];

  const batchSize = positiveInteger(process.env.GLUCOSE_BULK_BATCH_SIZE, 250);

  const result = await enqueueSensorWrite(sensor.Id, () =>
    withTransaction(async (connection) => {
      const acknowledged = [];
      const insertedRows = [];
      let inserted = 0;
      let duplicates = 0;

      if (!unique.length) {
        return { inserted, duplicates, acknowledged, insertedRows };
      }

      const [locked] = await connection.execute(
        `SELECT Id FROM Sensors WHERE Id=? AND UserId=? FOR UPDATE`,
        [sensor.Id, userId],
      );
      if (!locked.length) {
        throw new HttpError(404, 'Sensor not found.');
      }

      let latestTime = null;

      for (let i = 0; i < unique.length; i += batchSize) {
        const batch = unique.slice(i, i + batchSize);
        const counts = await bulkUpsertReadings(
          connection,
          userId,
          sensor,
          batch,
        );
        inserted += counts.inserted;
        duplicates += counts.duplicates;
        acknowledged.push(...counts.acknowledged);

        for (const dto of batch) {
          const time = exactSecond(dto.measurementTime);
          if (!latestTime || time > latestTime) latestTime = time;
          insertedRows.push({ value: dto.glucoseValue, time });
        }
      }

      if (latestTime) {
        const mt = toMysqlDatetime(latestTime);
        await connection.execute(
          `UPDATE Sensors
           SET LastReadingAt=?
           WHERE Id=? AND UserId=?
             AND (LastReadingAt IS NULL OR LastReadingAt < ?)`,
          [mt, sensor.Id, userId, mt],
        );
      }

      return { inserted, duplicates, acknowledged, insertedRows };
    }),
  );

  if (result.insertedRows.length) {
    // Live: notify the latest reading with full emergency path.
    // Historical: also notify clinically important (critical) points so they
    // are not silently dropped when only the latest point is in-range.
    const sorted = [...result.insertedRows].sort((a, b) => a.time - b.time);
    const latest = sorted[sorted.length - 1];
    const latestLive = isLiveReading(latest.time);

    if (latestLive) {
      notifySafely(userId, sensor.Id, latest.value, latest.time, {
        historical: false,
      });
    }

    const criticalCandidates = sorted.filter((row) => {
      const v = Number(row.value);
      if (!Number.isFinite(v) || !(v > 0)) return false;
      // Approximate urgent thresholds without an extra profile round-trip:
      // maybeCreateAlert still applies exact profile + dedup.
      return v <= 55 || v >= 250;
    });

    // Cap historical critical notify fan-out per bulk request.
    const maxHistorical = positiveInteger(
      process.env.GLUCOSE_BULK_HISTORICAL_NOTIFY_MAX,
      5,
    );
    let historicalNotified = 0;
    for (let i = criticalCandidates.length - 1; i >= 0; i -= 1) {
      const row = criticalCandidates[i];
      if (latestLive && row.time.getTime() === latest.time.getTime()) continue;
      if (historicalNotified >= maxHistorical) break;
      notifySafely(userId, sensor.Id, row.value, row.time, {
        historical: true,
        emitLiveReading: false,
      });
      historicalNotified += 1;
    }

    if (!latestLive && historicalNotified === 0) {
      // Entire bulk is historical with no urgent candidates — still emit
      // latest as historical so WS clients get a backfill signal without FCM spam.
      notifySafely(userId, sensor.Id, latest.value, latest.time, {
        historical: true,
        emitLiveReading: false,
      });
    }
  }

  return {
    insertedCount: result.inserted,
    duplicateCount: result.duplicates,
    skippedCount: skipped.length,
    skipped: skipped.slice(0, 20),
    acknowledgedSequenceNumbers: [...new Set(result.acknowledged)],
  };
}

function resolveRange(queryParams) {
  const endRaw = queryParams.endUtc || queryParams.endDate;
  const startRaw = queryParams.startUtc || queryParams.startDate;
  const end = endRaw ? new Date(endRaw) : new Date();
  if (startRaw) return { start: new Date(startRaw), end };
  if (queryParams.hours != null && queryParams.hours !== '') {
    const hours = Math.max(1, Number(queryParams.hours) || 24);
    return { start: new Date(end.getTime() - hours * 3_600_000), end };
  }
  const days = Math.max(1, Number(queryParams.days ?? '1') || 1);
  return { start: new Date(end.getTime() - days * 86_400_000), end };
}

async function history(userId, queryParams) {
  // Flutter History loads 50 per page, then "Load more" for the next page.
  const page = Math.max(1, Number(queryParams.page) || 1);
  const requested =
    Number(queryParams.pageSize || queryParams.limit || 50) || 50;
  const pageSize = Math.min(50, Math.max(1, requested));
  const { start, end } = resolveRange(queryParams);
  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime()) ||
    start > end
  ) {
    throw new HttpError(400, 'Invalid history time range.');
  }

  const params = [userId, toMysqlDatetime(start), toMysqlDatetime(end)];
  let sql =
    'FROM GlucoseMeasurements WHERE UserId=? AND MeasurementTime BETWEEN ? AND ?';
  if (queryParams.sensorId) {
    sql += ' AND SensorId=?';
    params.push(Number(queryParams.sensorId));
  }
  if (queryParams.minMg != null && queryParams.minMg !== '') {
    sql += ' AND CAST(GlucoseValue AS DECIMAL(10,2)) >= ?';
    params.push(Number(queryParams.minMg));
  }
  if (queryParams.maxMg != null && queryParams.maxMg !== '') {
    sql += ' AND CAST(GlucoseValue AS DECIMAL(10,2)) <= ?';
    params.push(Number(queryParams.maxMg));
  }

  const countRows = await query(`SELECT COUNT(*) AS totalCount ${sql}`, params);
  const totalCount = Number(countRows[0]?.totalCount || 0);
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize) || 1);
  const hasMore = page * pageSize < totalCount;
  const rows = await query(
    `SELECT SensorId,MeasurementTime,GlucoseValue,SequenceNumber,BatteryVoltageMv,DeviceTemperatureC,WE1CurrentNa,ReceivedAt,Source
     ${sql} ORDER BY MeasurementTime DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );

  return {
    items: rows.map((r) => ({
      sensorId: r.SensorId,
      measurementTime: r.MeasurementTime,
      glucoseValue: r.GlucoseValue == null ? null : Number(r.GlucoseValue),
      sequenceNumber: r.SequenceNumber,
      batteryVoltageMv: r.BatteryVoltageMv,
      deviceTemperatureC:
        r.DeviceTemperatureC == null ? null : Number(r.DeviceTemperatureC),
      we1CurrentNa: r.WE1CurrentNa == null ? null : Number(r.WE1CurrentNa),
      receivedAt: r.ReceivedAt,
      source: r.Source,
    })),
    page,
    pageSize,
    totalCount,
    totalPages,
    nextPage: hasMore ? page + 1 : null,
    startUtc: start.toISOString(),
    endUtc: end.toISOString(),
    hasMore,
    filters: {
      sensorId: queryParams.sensorId ? Number(queryParams.sensorId) : null,
      minMg:
        queryParams.minMg != null && queryParams.minMg !== ''
          ? Number(queryParams.minMg)
          : null,
      maxMg:
        queryParams.maxMg != null && queryParams.maxMg !== ''
          ? Number(queryParams.maxMg)
          : null,
    },
  };
}

async function summary(userId, queryParams) {
  const { start, end } = resolveRange(queryParams);
  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime()) ||
    start > end
  ) {
    throw new HttpError(400, 'Invalid summary time range.');
  }

  const params = [userId, toMysqlDatetime(start), toMysqlDatetime(end)];
  let sensorClause = '';
  if (queryParams.sensorId) {
    sensorClause = ' AND SensorId=?';
    params.push(Number(queryParams.sensorId));
  }

  const [agg] = await query(
    `SELECT COUNT(*) readingCount,
            AVG(GlucoseValue) averageGlucose,
            MIN(GlucoseValue) lowestGlucose,
            MAX(GlucoseValue) highestGlucose,
            MAX(MeasurementTime) lastUpdated
     FROM GlucoseMeasurements
     WHERE UserId=? AND MeasurementTime>=? AND MeasurementTime<=? AND GlucoseValue IS NOT NULL${sensorClause}`,
    params,
  );

  const readingCount = Number(agg?.readingCount || 0);
  if (!readingCount) {
    return {
      currentGlucose: null,
      averageGlucose: null,
      lowestGlucose: null,
      highestGlucose: null,
      timeInRangePercentage: null,
      readingCount: 0,
      lastUpdated: null,
      hasData: false,
      startUtc: start.toISOString(),
      endUtc: end.toISOString(),
    };
  }

  const profile = await query(
    'SELECT TargetLow, TargetHigh FROM PatientProfile WHERE UserId=? LIMIT 1',
    [userId],
  );
  const low = Number(profile[0]?.TargetLow ?? 70);
  const high = Number(profile[0]?.TargetHigh ?? 180);
  const [tir] = await query(
    `SELECT COUNT(*) inRange FROM GlucoseMeasurements
     WHERE UserId=? AND MeasurementTime>=? AND MeasurementTime<=? AND GlucoseValue IS NOT NULL${sensorClause}
       AND GlucoseValue>=? AND GlucoseValue<=?`,
    [...params, low, high],
  );

  const latestParams = [userId, toMysqlDatetime(start), toMysqlDatetime(end)];
  let latestSql =
    'SELECT GlucoseValue FROM GlucoseMeasurements WHERE UserId=? AND MeasurementTime BETWEEN ? AND ?';
  if (queryParams.sensorId) {
    latestSql += ' AND SensorId=?';
    latestParams.push(Number(queryParams.sensorId));
  }
  latestSql += ' ORDER BY MeasurementTime DESC LIMIT 1';
  const latestRows = await query(latestSql, latestParams);

  return {
    currentGlucose:
      latestRows[0]?.GlucoseValue == null
        ? null
        : Number(latestRows[0].GlucoseValue),
    averageGlucose: Math.round(Number(agg.averageGlucose)),
    lowestGlucose: Math.round(Number(agg.lowestGlucose)),
    highestGlucose: Math.round(Number(agg.highestGlucose)),
    timeInRangePercentage:
      Math.round((Number(tir.inRange) / readingCount) * 1000) / 10,
    readingCount,
    targetLow: low,
    targetHigh: high,
    lastUpdated: agg.lastUpdated,
    hasData: true,
    startUtc: start.toISOString(),
    endUtc: end.toISOString(),
  };
}

async function latest(userId, queryParams) {
  const params = [userId];
  let sql =
    'SELECT SensorId,MeasurementTime,GlucoseValue,SequenceNumber,BatteryVoltageMv,ReceivedAt,Source FROM GlucoseMeasurements WHERE UserId=?';
  if (queryParams.sensorId) {
    sql += ' AND SensorId=?';
    params.push(Number(queryParams.sensorId));
  }
  sql += ' ORDER BY MeasurementTime DESC LIMIT 1';
  const rows = await query(sql, params);
  if (!rows.length) return null;
  const r = rows[0];
  return {
    sensorId: r.SensorId,
    measurementTime: r.MeasurementTime,
    glucoseValue: r.GlucoseValue == null ? null : Number(r.GlucoseValue),
    sequenceNumber: r.SequenceNumber,
    batteryVoltageMv: r.BatteryVoltageMv,
    receivedAt: r.ReceivedAt,
    source: r.Source,
  };
}

module.exports = {
  saveMeasurement,
  syncBulk,
  history,
  summary,
  latest,
  getWriteStats,
  validateReading,
  notifySafely,
  skipAllNotify,
  skipExternalNotify,
  isLiveReading,
  enqueueSensorWrite,
};
