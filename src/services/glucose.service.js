'use strict';

const { pool, query, withTransaction } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const {
  publishGlucoseUpdate,
  publishNotification,
} = require('../websocket/glucoseHub');
const pushService = require('./push.service');

/** Cap parallel DB writers so 1000 concurrent posts don't exhaust the pool. */
const WRITE_CONCURRENCY = Math.max(
  1,
  Number(process.env.GLUCOSE_WRITE_CONCURRENCY || 8),
);
const sensorQueues = new Map(); // sensorId -> Promise chain
let activeWriters = 0;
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
  const key = String(sensorId);
  const prev = sensorQueues.get(key) || Promise.resolve();
  const run = prev
    .catch(() => {})
    .then(async () => {
      await acquireWriteSlot();
      try {
        return await work();
      } finally {
        releaseWriteSlot();
      }
    });
  // Keep the chain alive without swallowing the caller's rejection.
  const tail = run.catch(() => {});
  sensorQueues.set(key, tail);
  tail.finally(() => {
    if (sensorQueues.get(key) === tail) sensorQueues.delete(key);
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

async function resolveSensor(sensorId, userId) {
  if (sensorId != null) {
    const owned = await query(
      'SELECT * FROM Sensors WHERE Id=? AND UserId=? LIMIT 1',
      [Number(sensorId), userId],
    );
    if (owned.length) return owned[0];
  }
  const active = await query(
    `SELECT * FROM Sensors
     WHERE UserId=? AND IsActive=1 AND Status<>'Expired'
     ORDER BY StartedAt DESC LIMIT 1`,
    [userId],
  );
  if (!active.length) throw new HttpError(404, 'Sensor not found.');
  return active[0];
}

function validateReading(sensor, dto) {
  if (dto.measurementTime == null) return 'measurementTime is required.';
  const t = new Date(dto.measurementTime);
  if (Number.isNaN(t.getTime())) return 'Invalid measurementTime.';
  const futureSkew = Date.now() + 5 * 60_000;
  if (t.getTime() > futureSkew) return 'measurementTime is too far in the future.';
  if (sensor.StartedAt && t < new Date(sensor.StartedAt)) {
    return 'measurementTime is before sensor start.';
  }
  if (sensor.ExpiresAt && t > new Date(sensor.ExpiresAt)) {
    return 'measurementTime is after sensor expiry.';
  }
  if (typeof dto.glucoseValue === 'number') {
    if (Number.isNaN(dto.glucoseValue) || dto.glucoseValue < 20 || dto.glucoseValue > 600) {
      return 'glucoseValue out of range (expected mg/dL 20-600).';
    }
  }
  return null;
}

async function upsertReadingOnConnection(connection, userId, sensor, dto) {
  const measurementTime = exactSecond(dto.measurementTime);
  const mt = toMysqlDatetime(measurementTime);
  const receivedAt = dto.receivedAt
    ? toMysqlDatetime(exactSecond(dto.receivedAt))
    : null;

  // Row lock — serialize LastReadingAt / sensor state for this sensor.
  const [locked] = await connection.execute(
    'SELECT Id, LastReadingAt FROM Sensors WHERE Id=? FOR UPDATE',
    [sensor.Id],
  );
  if (!locked.length) {
    throw new HttpError(404, 'Sensor not found.');
  }

  // Atomic upsert — handles retries / concurrent posts for the same (SensorId, MeasurementTime).
  await connection.execute(
    `INSERT INTO GlucoseMeasurements(
      SensorId,MeasurementTime,UserId,DeviceId,SequenceNumber,GlucoseValue,
      BatteryVoltageMv,DeviceTemperatureC,WE1CurrentNa,IsSynced,CreatedAt,ReceivedAt,Source
    ) VALUES(?,?,?,?,?,?,?,?,?,1,UTC_TIMESTAMP(),?,?)
    ON DUPLICATE KEY UPDATE
      GlucoseValue=VALUES(GlucoseValue),
      BatteryVoltageMv=VALUES(BatteryVoltageMv),
      DeviceTemperatureC=VALUES(DeviceTemperatureC),
      WE1CurrentNa=VALUES(WE1CurrentNa),
      SequenceNumber=COALESCE(VALUES(SequenceNumber), SequenceNumber),
      IsSynced=1,
      ReceivedAt=COALESCE(VALUES(ReceivedAt), ReceivedAt),
      Source=COALESCE(VALUES(Source), Source)`,
    [
      sensor.Id,
      mt,
      userId,
      sensor.DeviceId || null,
      dto.sequenceNumber ?? null,
      dto.glucoseValue ?? null,
      dto.batteryVoltageMv ?? null,
      dto.deviceTemperatureC ?? null,
      dto.we1CurrentNa ?? null,
      receivedAt,
      dto.source || null,
    ],
  );

  const last = locked[0].LastReadingAt ? new Date(locked[0].LastReadingAt) : null;
  if (!last || measurementTime > last) {
    await connection.execute('UPDATE Sensors SET LastReadingAt=? WHERE Id=?', [
      mt,
      sensor.Id,
    ]);
  }

  return measurementTime;
}

async function upsertReading(userId, sensor, dto) {
  return withTransaction((connection) =>
    upsertReadingOnConnection(connection, userId, sensor, dto),
  );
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

async function maybeCreateAlert(userId, sensorId, value, time) {
  if (value == null || Number.isNaN(Number(value))) return null;

  const profiles = await query(
    'SELECT TargetLow, TargetHigh, UrgentLowThreshold, UrgentHighThreshold FROM PatientProfile WHERE UserId=? LIMIT 1',
    [userId],
  );
  const p = profiles[0] || {};
  const urgentLow = Number(p.UrgentLowThreshold ?? 55);
  const urgentHigh = Number(p.UrgentHighThreshold ?? 250);
  const low = Number(p.TargetLow ?? 80);
  const high = Number(p.TargetHigh ?? 130);
  const v = Number(value);

  let hit = null;
  if (v <= urgentLow) hit = { type: 'UrgentLow', title: 'Urgent low glucose', severity: 'Critical' };
  else if (v >= urgentHigh) hit = { type: 'UrgentHigh', title: 'Urgent high glucose', severity: 'Critical' };
  else if (v < low) hit = { type: 'LowGlucose', title: 'Low glucose', severity: 'Warning' };
  else if (v > high) hit = { type: 'HighGlucose', title: 'High glucose', severity: 'Warning' };
  if (!hit) return null;

  // Dedup + insert under a user-scoped lock (held until after COMMIT).
  const lockName = `cgm:alert:${userId}`;
  const connection = await pool.getConnection();
  try {
    await connection.execute('SELECT GET_LOCK(?, 5) AS got', [lockName]);
    await connection.beginTransaction();
    try {
      const [recent] = await connection.execute(
        `SELECT Id FROM Alerts
         WHERE UserId=? AND AlertType=? AND AlertTime>=? AND AlertTime<=?
         ORDER BY AlertTime DESC LIMIT 1`,
        [userId, hit.type, toMysqlDatetime(new Date(time.getTime() - 15 * 60_000)), toMysqlDatetime(time)],
      );
      if (recent.length) {
        await connection.commit();
        return hit;
      }

      const message = `${hit.title}: ${v} mg/dL`;
      const [result] = await connection.execute(
        `INSERT INTO Alerts(UserId,SensorId,AlertType,Title,Message,GlucoseValue,GlucoseUnit,Severity,IsRead,AlertTime,CreatedAt)
         VALUES(?,?,?,?,?,?, 'mg/dL',?,0,?,UTC_TIMESTAMP())`,
        [userId, sensorId, hit.type, hit.title, message, v, hit.severity, toMysqlDatetime(time)],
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

async function notify(userId, sensorId, value, time) {
  const families = await familyIdsForUser(userId);
  const alert = await maybeCreateAlert(userId, sensorId, value, time).catch((err) => {
    console.warn('[glucose] alert failed:', err.message);
    return null;
  });

  // Always push live reading to family circle over WebSocket
  publishGlucoseUpdate(families, {
    userId,
    sensorId,
    glucoseValue: value == null ? null : Number(value),
    measurementTime: time.toISOString(),
    alert: alert
      ? { type: alert.type, title: alert.title, severity: alert.severity, alertId: alert.alertId }
      : null,
  });

  // Push alert over WebSocket to each recipient
  if (alert?.alertId) {
    const message = `${alert.title}: ${alert.value} mg/dL`;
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
    });

    // Firebase Cloud Messaging to every recipient (patient + family).
    void pushService
      .enqueueAlert(alert.alertId)
      .then(async () => {
        for (const uid of alert.recipientIds || [userId]) {
          await pushService.sendToUser(uid, {
            title: alert.title,
            body: message,
            data: {
              type: 'glucose_alert',
              alertId: String(alert.alertId),
              alertType: String(alert.type || ''),
              severity: String(alert.severity || ''),
            },
            channelId: 'cgm_urgent_channel',
            alertId: alert.alertId,
          });
        }
      })
      .catch((err) => {
        console.warn('[glucose] FCM enqueue/send failed:', err.message || err);
      });
  }
}

async function saveMeasurement(userId, body) {
  if (body.sensorId == null) throw new HttpError(400, 'sensorId is required.');
  const sensor = await resolveSensor(body.sensorId, userId);
  const error = validateReading(sensor, body);
  if (error) throw new HttpError(400, error);

  body.measurementTime = exactSecond(body.measurementTime).toISOString();

  // Per-sensor queue + transaction/row-lock inside upsertReading.
  const measurementTime = await enqueueSensorWrite(sensor.Id, () =>
    upsertReading(userId, sensor, body),
  );
  void notify(userId, sensor.Id, body.glucoseValue, measurementTime);
  return {
    message: 'Measurement saved successfully.',
    measurementTime: body.measurementTime,
  };
}

async function syncBulk(userId, body) {
  const sensor = await resolveSensor(body.sensorId, userId);
  const accepted = [];
  const skipped = [];

  for (const d of body.measurements || []) {
    d.sensorId = body.sensorId;
    const error = validateReading(sensor, d);
    if (error) {
      skipped.push({ measurementTime: d.measurementTime, reason: error });
      continue;
    }
    if (
      typeof d.glucoseValue !== 'number' ||
      Number.isNaN(d.glucoseValue) ||
      d.glucoseValue < 20 ||
      d.glucoseValue > 600
    ) {
      skipped.push({
        measurementTime: d.measurementTime,
        reason: 'glucoseValue out of range (expected mg/dL 20-600).',
      });
      continue;
    }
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

  const result = await enqueueSensorWrite(sensor.Id, () =>
    withTransaction(async (connection) => {
      let inserted = 0;
      let duplicates = 0;
      const acknowledged = [];
      const insertedRows = [];

      for (const d of unique) {
        d.measurementTime = exactSecond(d.measurementTime).toISOString();
        try {
          const mt = await upsertReadingOnConnection(connection, userId, sensor, d);
          inserted += 1;
          insertedRows.push({ value: d.glucoseValue, time: mt });
          if (d.sequenceNumber != null) acknowledged.push(d.sequenceNumber);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/duplicate|primary|unique/i.test(message)) {
            duplicates += 1;
            if (d.sequenceNumber != null) acknowledged.push(d.sequenceNumber);
            continue;
          }
          throw err;
        }
      }

      return {
        inserted,
        duplicates,
        acknowledged,
        insertedRows,
      };
    }),
  );

  if (result.insertedRows.length) {
    const latest = result.insertedRows.reduce((a, b) => (a.time > b.time ? a : b));
    void notify(userId, sensor.Id, latest.value, latest.time);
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
  // Default page size 100 — Flutter History "Load more" uses the same size.
  const page = Math.max(1, Number(queryParams.page) || 1);
  const requested = Number(queryParams.pageSize || queryParams.limit || 100) || 100;
  const pageSize = Math.min(50, Math.max(1, requested));
  const { start, end } = resolveRange(queryParams);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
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
      deviceTemperatureC: r.DeviceTemperatureC == null ? null : Number(r.DeviceTemperatureC),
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
      minMg: queryParams.minMg != null && queryParams.minMg !== '' ? Number(queryParams.minMg) : null,
      maxMg: queryParams.maxMg != null && queryParams.maxMg !== '' ? Number(queryParams.maxMg) : null,
    },
  };
}

async function summary(userId, queryParams) {
  const { start, end } = resolveRange(queryParams);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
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
  const latest = await query(latestSql, latestParams);

  return {
    currentGlucose: latest[0]?.GlucoseValue == null ? null : Number(latest[0].GlucoseValue),
    averageGlucose: Math.round(Number(agg.averageGlucose)),
    lowestGlucose: Math.round(Number(agg.lowestGlucose)),
    highestGlucose: Math.round(Number(agg.highestGlucose)),
    timeInRangePercentage: Math.round((Number(tir.inRange) / readingCount) * 1000) / 10,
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
};
