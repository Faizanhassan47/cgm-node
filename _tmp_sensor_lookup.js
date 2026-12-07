'use strict';

require('./src/config/env').loadEnv();
const db = require('./src/config/db');

function norm(v) {
  return String(v || '')
    .replace(/[^a-fA-F0-9]/g, '')
    .toUpperCase();
}

(async () => {
  const want = ['E278E7BD0693', 'E278E4BD0693'];
  const [sensors] = await db.pool.execute(
    `SELECT Id, UserId, SensorIdentifier, Status, StartedAt, ActivatedAt,
            IsActive, DeviceId, LastReadingAt
     FROM Sensors
     ORDER BY Id DESC
     LIMIT 200`,
  );
  const hitSensors = sensors.filter((r) => {
    const id = norm(r.SensorIdentifier);
    return want.some((w) => id.includes(w) || w.includes(id));
  });
  console.log('=== Sensors (match E7 / E4) ===');
  console.log(JSON.stringify(hitSensors, null, 2));

  const [sessions] = await db.pool.execute(
    `SELECT id, user_id, sensor_id, status, activated_at, warmup_ends_at, expires_at
     FROM sensor_sessions
     ORDER BY id DESC
     LIMIT 200`,
  );
  const hitSessions = sessions.filter((r) => {
    const id = norm(r.sensor_id);
    return want.some((w) => id.includes(w) || w.includes(id));
  });
  console.log('=== sensor_sessions (match E7 / E4) ===');
  console.log(JSON.stringify(hitSessions, null, 2));

  let devices = [];
  try {
    const [rows] = await db.pool.execute(
      `SELECT Id, UserId, BleDeviceName, SerialNumber, CreatedAt
       FROM CGMDevices
       ORDER BY Id DESC
       LIMIT 200`,
    );
    devices = rows.filter((r) => {
      const a = norm(r.BleDeviceName);
      const b = norm(r.SerialNumber);
      return want.some(
        (w) => a.includes(w) || b.includes(w) || w.includes(a) || w.includes(b),
      );
    });
  } catch (e) {
    console.log('CGMDevices error:', e.message);
  }
  console.log('=== CGMDevices (match E7 / E4) ===');
  console.log(JSON.stringify(devices, null, 2));

  console.log('\n=== Verdict ===');
  const e7 = hitSensors.filter((r) => norm(r.SensorIdentifier).includes('E278E7BD0693'));
  const e4 = hitSensors.filter((r) => norm(r.SensorIdentifier).includes('E278E4BD0693'));
  console.log('DB rows for E278E7BD0693:', e7.length);
  console.log('DB rows for E278E4BD0693:', e4.length);
  if (e7.length && e4.length) {
    console.log('CAUSE: DB has BOTH ids as separate sensor identities — not the same device.');
  } else if (e7.length && !e4.length) {
    console.log('CAUSE: DB only knows E7; BLE nearby E4 is a different advertiser not in these rows.');
  } else if (!e7.length && e4.length) {
    console.log('CAUSE: DB only knows E4; QR scanned E7 — QR/DB mismatch.');
  } else {
    console.log('CAUSE: Neither id found in recent Sensors rows (or different formatting).');
  }

  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
