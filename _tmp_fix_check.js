'use strict';

const { loadEnv } = require('./src/config/env');
const { query, pool } = require('./src/config/db');
const sensors = require('./src/services/sensors.service');

loadEnv();

async function main() {
  console.log('db', process.env.DB_HOST, process.env.DB_NAME);
  const s = await query(
    `SELECT Id, SensorIdentifier, IsActive, Status, DeviceId
     FROM Sensors WHERE UserId=1 ORDER BY Id DESC LIMIT 10`,
  );
  console.log('sensors', JSON.stringify(s, null, 2));
  const sess = await query(
    `SELECT id, sensor_id, status FROM sensor_sessions
     WHERE user_id=1 ORDER BY id DESC LIMIT 5`,
  );
  console.log('sessions', JSON.stringify(sess, null, 2));
  const d = await query(
    `SELECT Id, SerialNumber, BleDeviceName, IsActive
     FROM CGMDevices WHERE UserId=1 ORDER BY Id DESC LIMIT 5`,
  );
  console.log('devices', JSON.stringify(d, null, 2));

  try {
    const active = await sensors.active(1);
    console.log('active()', JSON.stringify(active, null, 2));
  } catch (e) {
    console.log('active() failed', e.message || e);
  }

  await pool.end();
}

main().catch(async (e) => {
  console.error(e);
  try {
    await pool.end();
  } catch (_) {}
  process.exit(1);
});
