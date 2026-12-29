'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const sensorSessions = require('./sensor-sessions.service');
const devices = require('./devices.service');
const {
  syncExpiredSensorsAndDevices,
  deactivateDeviceIfNoLiveSensor,
} = require('./sensor-expiry.service');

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

/**
 * Live sensor_sessions can exist without a matching IsActive Sensors row
 * (session activate without startSensor, or Sensors expired while session stayed
 * active). Glucose uploads need Sensors.Id — recreate/reactivate from the
 * current session + CGMDevices without touching sensor_sessions.
 */
async function ensureFromSession(userId) {
  let session = null;
  try {
    session = await sensorSessions.currentSession(userId);
  } catch (_) {
    return null;
  }
  const serial = String(session?.sensorId || '').trim();
  if (!serial) return null;

  if (session.lifeExpired) return null;

  const device = await devices.findByBleOrSerial(userId, serial);
  if (!device || !Number(device.IsActive)) {
    console.warn(
      `[Sensors] ensureFromSession: no active CGMDevices for user=${userId} serial=${serial}`,
    );
    return null;
  }

  const sessionWarm =
    String(session.status || '').toLowerCase() === 'warming_up';
  const sensorStatus = sessionWarm ? 'Warmup' : 'Active';
  const warmupEnds = session.warmupEndsAt
    ? new Date(session.warmupEndsAt)
    : null;

  const key = devices.normalizeBleKey(serial);
  const candidates = await query(
    `SELECT * FROM Sensors WHERE UserId=? ORDER BY Id DESC LIMIT 40`,
    [userId],
  );
  const existing =
    candidates.find(
      (row) =>
        String(row.SensorIdentifier || '').trim() === serial ||
        devices.normalizeBleKey(row.SensorIdentifier) === key,
    ) || null;

  if (existing) {
    await query(
      `UPDATE Sensors SET IsActive=0, Status='Expired',
       EndedAt=COALESCE(EndedAt, UTC_TIMESTAMP())
       WHERE UserId=? AND IsActive=1 AND Id<>?`,
      [userId, existing.Id],
    );
    await query(
      `UPDATE Sensors SET
         DeviceId=?,
         SensorIdentifier=?,
         Status=?,
         IsActive=1,
         EndedAt=NULL,
         ActivatedAt=?,
         ExpiresAt=COALESCE(ExpiresAt, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 DAY))
       WHERE Id=?`,
      [
        device.Id,
        serial,
        sensorStatus,
        sessionWarm && warmupEnds && !Number.isNaN(warmupEnds.getTime())
          ? warmupEnds
          : new Date(),
        existing.Id,
      ],
    );
    const rows = await query('SELECT * FROM Sensors WHERE Id=? LIMIT 1', [
      existing.Id,
    ]);
    console.log(
      `[Sensors] reactivated Id=${existing.Id} from session serial=${serial}`,
    );
    return rows[0] || null;
  }

  await query(
    `UPDATE Sensors SET IsActive=0, Status='Expired',
     EndedAt=COALESCE(EndedAt, UTC_TIMESTAMP())
     WHERE UserId=? AND IsActive=1`,
    [userId],
  );

  const activatedAt =
    sessionWarm && warmupEnds && !Number.isNaN(warmupEnds.getTime())
      ? warmupEnds
      : new Date();
  const result = await query(
    `INSERT INTO Sensors(
      UserId,DeviceId,SensorIdentifier,Status,StartedAt,ActivatedAt,ExpiresAt,IsActive
    ) VALUES(?,?,?,?,UTC_TIMESTAMP(),?,DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 DAY),1)`,
    [userId, device.Id, serial, sensorStatus, activatedAt],
  );
  const rows = await query('SELECT * FROM Sensors WHERE Id=? LIMIT 1', [
    result.insertId,
  ]);
  console.log(
    `[Sensors] created Id=${result.insertId} from session serial=${serial}`,
  );
  return rows[0] || null;
}

async function active(userId) {
  try {
    await syncExpiredSensorsAndDevices();
  } catch (err) {
    console.warn('[Sensors] expiry sync failed:', err.message || err);
  }
  let rows = await query(
    `SELECT * FROM Sensors
     WHERE UserId=? AND IsActive=1 AND Status<>'Expired'
     ORDER BY StartedAt DESC LIMIT 1`,
    [userId],
  );
  if (!rows.length) {
    const recovered = await ensureFromSession(userId);
    if (!recovered) throw new HttpError(404, 'No active sensor found.');
    rows = [recovered];
  }
  let s = rows[0];
  const now = new Date();
  if (s.ExpiresAt && new Date(s.ExpiresAt) <= now) {
    await query(
      `UPDATE Sensors SET Status='Expired', IsActive=0, EndedAt=COALESCE(EndedAt, ExpiresAt) WHERE Id=?`,
      [s.Id],
    );
    await deactivateDeviceIfNoLiveSensor(s.DeviceId);
    const recovered = await ensureFromSession(userId);
    if (!recovered) throw new HttpError(404, 'No active sensor found.');
    s = recovered;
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

  // One serial → one live user. Drop other accounts' active Sensors rows.
  try {
    await sensorSessions.claimSensorAcrossUsers(userId, serial);
  } catch (err) {
    console.warn('[Sensors] claimSensorAcrossUsers:', err.message || err);
  }

  await query(
    `UPDATE Sensors SET Status='Expired', IsActive=0, EndedAt=UTC_TIMESTAMP()
     WHERE UserId=? AND IsActive=1`,
    [userId],
  );

  // New start always runs warm-up unless the client explicitly skips
  // (reconnect-after-ready). Prior Sensors rows / known BLE alone must not
  // force status=active while Home still shows the countdown.
  const clientSkip =
    body.skipWarmup === true ||
    String(body.skipWarmup || '').toLowerCase() === 'true' ||
    Number(body.warmupMinutes) === 0;
  const requestedWarmup = body.warmupMinutes ?? 120;
  const warmupMinutes = clientSkip
    ? 0
    : Math.max(0, Number(requestedWarmup) || 0);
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

  // Keep sensor_sessions in sync with the same warm-up clock.
  let session = null;
  try {
    session = await sensorSessions.activate(userId, {
      sensorId: serial,
      replace: true,
      skipWarmup: clientSkip || warmupMinutes === 0,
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

  // New Sensors row is always inserted above — treat as new wear for clients.
  return view(sensor, { isNewHardware: true, warmupMinutes, session });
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
  await deactivateDeviceIfNoLiveSensor(rows[0].DeviceId);
  return { message: 'Sensor stopped.' };
}

async function calibrate(_userId, _body) {
  // Flutter compatibility stub - calibration is device-side.
  return { message: 'Calibration acknowledged.' };
}

module.exports = { active, start, stop, calibrate };
