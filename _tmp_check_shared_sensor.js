'use strict';

require('./src/config/env').loadEnv();
const db = require('./src/config/db');

(async () => {
  const sensor = 'E278E7BD0693';

  const [sensors] = await db.pool.execute(
    `SELECT Id, UserId, SensorIdentifier, Status, IsActive, StartedAt, ActivatedAt,
            LastReadingAt, DeviceId
     FROM Sensors
     WHERE UPPER(REPLACE(REPLACE(SensorIdentifier,':',''),'-','')) LIKE ?
     ORDER BY Id DESC
     LIMIT 50`,
    [`%${sensor}%`],
  );
  console.log('=== Sensors matching E278E7BD0693 ===');
  console.log(JSON.stringify(sensors, null, 2));

  const [active] = await db.pool.execute(
    `SELECT Id, UserId, SensorIdentifier, Status, IsActive
     FROM Sensors WHERE IsActive=1 ORDER BY Id DESC LIMIT 80`,
  );
  console.log('=== All active Sensors ===');
  console.log(JSON.stringify(active, null, 2));

  const [sessions] = await db.pool.execute(
    `SELECT id, user_id, sensor_id, status, activated_at, warmup_ends_at, expires_at
     FROM sensor_sessions
     WHERE UPPER(REPLACE(REPLACE(sensor_id,':',''),'-','')) LIKE ?
     ORDER BY id DESC LIMIT 40`,
    [`%${sensor}%`],
  );
  console.log('=== sensor_sessions matching ===');
  console.log(JSON.stringify(sessions, null, 2));

  const [dupes] = await db.pool.execute(
    `SELECT SensorIdentifier, COUNT(*) AS cnt, GROUP_CONCAT(UserId) AS users,
            GROUP_CONCAT(Id) AS sensor_row_ids, SUM(IsActive) AS active_cnt
     FROM Sensors
     GROUP BY SensorIdentifier
     HAVING COUNT(DISTINCT UserId) > 1 OR SUM(IsActive) > 1
     ORDER BY cnt DESC
     LIMIT 30`,
  );
  console.log('=== Shared / multi-active SensorIdentifier ===');
  console.log(JSON.stringify(dupes, null, 2));

  const [liveSessions] = await db.pool.execute(
    `SELECT id, user_id, sensor_id, status, activated_at, warmup_ends_at
     FROM sensor_sessions
     WHERE status IN ('warming_up','active')
     ORDER BY id DESC LIMIT 40`,
  );
  console.log('=== Live sensor_sessions ===');
  console.log(JSON.stringify(liveSessions, null, 2));

  await db.pool.end();
})().catch(async (e) => {
  console.error(e);
  try {
    await db.pool.end();
  } catch (_) {}
  process.exit(1);
});
