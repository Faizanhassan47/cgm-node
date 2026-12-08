'use strict';

require('./src/config/env').loadEnv();
const db = require('./src/config/db');

(async () => {
  const conn = await db.pool.getConnection();
  try {
    const [beforeSensors] = await conn.execute(
      'SELECT COUNT(*) AS n FROM Sensors',
    );
    const [beforeSessions] = await conn.execute(
      'SELECT COUNT(*) AS n FROM sensor_sessions',
    );
    console.log('Before Sensors:', beforeSensors[0].n);
    console.log('Before sensor_sessions:', beforeSessions[0].n);

    await conn.beginTransaction();

    // Break FKs that point at Sensors / sessions where present.
    for (const sql of [
      'UPDATE GlucoseMeasurements SET SensorId=NULL WHERE SensorId IS NOT NULL',
      'DELETE FROM sensor_sessions',
      'DELETE FROM Sensors',
    ]) {
      try {
        const [r] = await conn.execute(sql);
        console.log(sql.split(' ').slice(0, 3).join(' '), '→', r.affectedRows);
      } catch (e) {
        console.log('skip:', sql, '—', e.code || e.message);
      }
    }

    await conn.commit();

    const [afterSensors] = await conn.execute(
      'SELECT COUNT(*) AS n FROM Sensors',
    );
    const [afterSessions] = await conn.execute(
      'SELECT COUNT(*) AS n FROM sensor_sessions',
    );
    console.log('After Sensors:', afterSensors[0].n);
    console.log('After sensor_sessions:', afterSessions[0].n);
  } catch (e) {
    try {
      await conn.rollback();
    } catch (_) {}
    throw e;
  } finally {
    conn.release();
    await db.pool.end();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
