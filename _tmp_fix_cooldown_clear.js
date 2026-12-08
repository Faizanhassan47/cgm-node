'use strict';

require('./src/config/env').loadEnv();
const db = require('./src/config/db');

const USER = 1;
const TARGET = 'E278E7BD0693';

(async () => {
  // Only the latest session for this serial should stay active.
  // Older ones were 'ended' before the clear — put them back.
  const [resEnded] = await db.pool.execute(
    `UPDATE sensor_sessions
     SET status = 'ended'
     WHERE user_id = ?
       AND sensor_id = ?
       AND id < (
         SELECT m FROM (
           SELECT MAX(id) AS m FROM sensor_sessions
           WHERE user_id = ? AND sensor_id = ?
         ) t
       )`,
    [USER, TARGET, USER, TARGET],
  );
  console.log('Restored older sessions to ended, affected=', resEnded.affectedRows);

  // Keep latest session active with warmup ended now.
  const [resActive] = await db.pool.execute(
    `UPDATE sensor_sessions
     SET status = 'active', warmup_ends_at = UTC_TIMESTAMP()
     WHERE user_id = ?
       AND sensor_id = ?
       AND id = (
         SELECT m FROM (
           SELECT MAX(id) AS m FROM sensor_sessions
           WHERE user_id = ? AND sensor_id = ?
         ) t
       )`,
    [USER, TARGET, USER, TARGET],
  );
  console.log('Ensured latest session active, affected=', resActive.affectedRows);

  // Sensors: only the currently active Warmup/Active row should be Active.
  // Put non-active historical rows back to Stopped (were Expired/Stopped).
  const [resHist] = await db.pool.execute(
    `UPDATE Sensors
     SET Status = 'Stopped', IsActive = 0
     WHERE UserId = ?
       AND SensorIdentifier = ?
       AND Id < (
         SELECT m FROM (
           SELECT MAX(Id) AS m FROM Sensors
           WHERE UserId = ? AND SensorIdentifier = ?
         ) t
       )`,
    [USER, TARGET, USER, TARGET],
  );
  console.log('Restored older Sensors to Stopped, affected=', resHist.affectedRows);

  const [resLatest] = await db.pool.execute(
    `UPDATE Sensors
     SET Status = 'Active', IsActive = 1
     WHERE UserId = ?
       AND SensorIdentifier = ?
       AND Id = (
         SELECT m FROM (
           SELECT MAX(Id) AS m FROM Sensors
           WHERE UserId = ? AND SensorIdentifier = ?
         ) t
       )`,
    [USER, TARGET, USER, TARGET],
  );
  console.log('Ensured latest Sensors Active, affected=', resLatest.affectedRows);

  const [sessions] = await db.pool.execute(
    `SELECT id, status, warmup_ends_at FROM sensor_sessions
     WHERE user_id=? AND sensor_id=? ORDER BY id DESC`,
    [USER, TARGET],
  );
  const [sensors] = await db.pool.execute(
    `SELECT Id, Status, IsActive FROM Sensors
     WHERE UserId=? AND SensorIdentifier=? ORDER BY Id DESC LIMIT 5`,
    [USER, TARGET],
  );
  console.log('FINAL sessions:', JSON.stringify(sessions, null, 2));
  console.log('FINAL sensors (top5):', JSON.stringify(sensors, null, 2));
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
