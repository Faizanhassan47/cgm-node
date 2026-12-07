'use strict';

const { loadEnv } = require('./src/config/env');
const { pool } = require('./src/config/db');
const sensors = require('./src/services/sensors.service');

loadEnv();

async function main() {
  const active = await sensors.active(1);
  console.log('active', JSON.stringify(active, null, 2));

  const { query } = require('./src/config/db');
  const rows = await query(
    `SELECT Id, SensorIdentifier, Status, IsActive, DeviceId
     FROM Sensors WHERE UserId=1 AND IsActive=1 ORDER BY Id DESC LIMIT 5`,
  );
  console.log('active_sensors', JSON.stringify(rows, null, 2));
  await pool.end();
}

main().catch(async (e) => {
  console.error(e);
  try {
    await pool.end();
  } catch (_) {}
  process.exit(1);
});
