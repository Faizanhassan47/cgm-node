'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const sensorSessions = require('./sensor-sessions.service');

function view(s, extra = {}) {
  const now = new Date();
  const session = extra.session || null;
  // Sensors.ActivatedAt historically stores warm-up END while Status=Warmup.
  const warmupEndsAt =
    session?.warmupEndsAt ||
    (s.Status === 'Warmup' || s.Status === 'warming_up' ? s.ActivatedAt : null) ||
    s.ActivatedAt;
  const startedAt = session?.activatedAt || s.StartedAt || null;
  const ends = warmupEndsAt ? new Date(warmupEndsAt) : null;
  const inWarmup = !!(ends && ends.getTime() > now.getTime());
  return {
    id: s.Id,
    deviceId: s.DeviceId,
    sensorIdentifier: s.SensorIdentifier,
    status: inWarmup ? 'Warmup' : s.Status,
    startedAt,
    activatedAt: startedAt || s.ActivatedAt,
    expiresAt: s.ExpiresAt,
    endedAt: s.EndedAt,
    lastReadingAt: s.LastReadingAt,
    inWarmup,
    warmupEndsAt: ends && !Number.isNaN(ends.getTime()) ? ends.toISOString() : null,
    ...extra,
  };
}

async function active(userId) {
  const rows = await query(
    `SELECT * FROM Sensors
     WHERE UserId=? AND IsActive=1 AND Status<>'Expired'
     ORDER BY StartedAt DESC LIMIT 1`,
    [userId],
  );
  if (!rows.length) throw new HttpError(404, 'No active sensor found.');
  const s = rows[0];
  const now = new Date();
  if (s.ExpiresAt && new Date(s.ExpiresAt) <= now) {
    await query(
      `UPDATE Sensors SET Status='Expired', IsActive=0, EndedAt=COALESCE(EndedAt, ExpiresAt) WHERE Id=?`,
      [s.Id],
    );
    throw new HttpError(404, 'No active sensor found.');
  }

  let status = 'Active';
  if (s.ActivatedAt && new Date(s.ActivatedAt) > now) status = 'Warmup';
  else if (s.ExpiresAt && new Date(s.ExpiresAt) <= new Date(now.getTime() + 86_400_000)) {
    status = 'EndingSoon';
  }
  await query('UPDATE Sensors SET Status=? WHERE Id=?', [status, s.Id]);
  s.Status = status;

  let session = null;
  try {
    session = await sensorSessions.currentSession(userId);
  } catch (_) {
    session = null;
  }
  if (session?.status === 'warming_up' && session.warmupEndsAt) {
    const ends = new Date(session.warmupEndsAt);
    // Stale / elapsed warm-up must not flip Sensors back to Warmup for Home.
    if (!Number.isNaN(ends.getTime()) && ends > now) {
      s.Status = 'Warmup';
      s.ActivatedAt = ends;
    }
  }
  return view(s, { session });
}

async function start(userId, body) {
  const deviceId = Number(body.deviceId);
  const serial = String(body.sensorIdentifier || '').trim();
  if (!deviceId || !serial) {
    throw new HttpError(400, 'deviceId and sensorIdentifier are required.');
  }

  const devices = await query(
    'SELECT Id FROM CGMDevices WHERE Id=? AND UserId=? AND IsActive=1 LIMIT 1',
    [deviceId, userId],
  );
  if (!devices.length) {
    throw new HttpError(400, 'The selected device is not registered to this account.');
  }

  await query(
    `UPDATE Sensors SET Status='Expired', IsActive=0, EndedAt=UTC_TIMESTAMP()
     WHERE UserId=? AND IsActive=1`,
    [userId],
  );

  const prior = await query(
    `SELECT Id FROM Sensors WHERE UserId=? AND SensorIdentifier=? ORDER BY StartedAt DESC LIMIT 1`,
    [userId, serial],
  );
  // Known BLE/serial already in CGMDevices (reconnect) → skip Home cooldown.
  let knownBle = false;
  try {
    knownBle = await sensorSessions.shouldSkipWarmupForIdentity(userId, serial);
  } catch (_) {
    knownBle = false;
  }
  const clientSkip =
    body.skipWarmup === true ||
    String(body.skipWarmup || '').toLowerCase() === 'true' ||
    Number(body.warmupMinutes) === 0;
  const isNewHardware = !prior.length && !knownBle && !clientSkip;
  const requestedWarmup = body.warmupMinutes ?? 120;
  const warmupMinutes = isNewHardware ? Math.max(0, Number(requestedWarmup) || 0) : 0;
  const isImmediate = warmupMinutes === 0;

  const result = await query(
    `INSERT INTO Sensors(
      UserId,DeviceId,SensorIdentifier,Status,StartedAt,ActivatedAt,ExpiresAt,IsActive
    ) VALUES(?,?,?,?,UTC_TIMESTAMP(),
      ${isImmediate ? 'UTC_TIMESTAMP()' : 'DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? MINUTE)'},
      DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 DAY),1)`,
    isImmediate
      ? [userId, deviceId, serial, 'Active']
      : [userId, deviceId, serial, 'Warmup', warmupMinutes],
  );

  const rows = await query('SELECT * FROM Sensors WHERE Id=? LIMIT 1', [result.insertId]);
  const sensor = rows[0];

  // Keep sensor_sessions in sync (same serial reuses the warm-up clock).
  let session = null;
  try {
    session = await sensorSessions.activate(userId, {
      sensorId: serial,
      replace: true,
      skipWarmup: !isNewHardware || warmupMinutes === 0,
      warmupMinutes,
    });
    if (session?.status === 'warming_up' && session.warmupEndsAt) {
      const ends = new Date(session.warmupEndsAt);
      await query('UPDATE Sensors SET ActivatedAt=?, Status=? WHERE Id=?', [
        ends,
        'Warmup',
        sensor.Id,
      ]);
      sensor.ActivatedAt = ends;
      sensor.Status = 'Warmup';
    } else if (session?.status === 'active') {
      await query('UPDATE Sensors SET ActivatedAt=UTC_TIMESTAMP(), Status=? WHERE Id=?', [
        'Active',
        sensor.Id,
      ]);
      sensor.ActivatedAt = new Date();
      sensor.Status = 'Active';
    }
  } catch (err) {
    console.error('[Sensors] sensor_sessions sync failed:', err.message || err);
  }

  return view(sensor, { isNewHardware, warmupMinutes, session });
}

async function stop(userId) {
  const rows = await query(
    `SELECT * FROM Sensors WHERE UserId=? AND IsActive=1 ORDER BY StartedAt DESC LIMIT 1`,
    [userId],
  );
  if (!rows.length) throw new HttpError(404, 'No active sensor found.');
  await query(
    `UPDATE Sensors SET Status='Stopped', IsActive=0, EndedAt=UTC_TIMESTAMP() WHERE Id=?`,
    [rows[0].Id],
  );
  try {
    await sensorSessions.endOpenSessions(userId);
  } catch (err) {
    console.error('[Sensors] sensor_sessions end failed:', err.message || err);
  }
  return { message: 'Sensor stopped.' };
}

async function calibrate(_userId, _body) {
  // Flutter compatibility stub - calibration is device-side.
  return { message: 'Calibration acknowledged.' };
}

module.exports = { active, start, stop, calibrate };
