'use strict';

const { query } = require('./src/config/db');
const admin = require('./src/services/admin.service');

async function timed(label, fn) {
  const start = Date.now();
  const result = await fn();
  console.log(label, `${Date.now() - start}ms`, result);
}

(async () => {
  await timed('count-all', async () => {
    const rows = await query('SELECT COUNT(*) AS n FROM GlucoseMeasurements');
    return rows[0].n;
  });
  await timed('count-sensor-25', async () => {
    const rows = await query(
      'SELECT COUNT(*) AS n FROM GlucoseMeasurements WHERE SensorId=25',
    );
    return rows[0].n;
  });
  await timed('list-sensor-25', async () => {
    const res = await admin.listRecentGlucose({ sensorId: 25, page: 1, pageSize: 25 });
    return { total: res.total, items: res.items.length };
  });
  await timed('list-sensor-25-300', async () => {
    const res = await admin.listRecentGlucose({ sensorId: 25, page: 1, pageSize: 300 });
    return { total: res.total, items: res.items.length };
  });
  const indexes = await query(
    `SELECT INDEX_NAME AS name, COLUMN_NAME AS col, SEQ_IN_INDEX AS seq
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'GlucoseMeasurements'
     ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
  );
  console.log('indexes', indexes);
  process.exit(0);
})().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
