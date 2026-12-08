'use strict';

require('./src/config/env').loadEnv();
const db = require('./src/config/db');

function norm(v) {
  return String(v || '')
    .replace(/[^a-fA-F0-9]/g, '')
    .toUpperCase();
}

const TARGET = 'E278E7BD0693';
const USER = 1;

(async () => {
  const [sessions] = await db.pool.execute(
    `SELECT id, user_id, sensor_id, status, activated_at, warmup_ends_at, expires_at
     FROM sensor_sessions
     WHERE user_id = ?
     ORDER BY id DESC
     LIMIT 50`,
    [USER],
  );
  const hit = sessions.filter((r) => {
    const id = norm(r.sensor_id);
    return id === TARGET || id.includes(TARGET);
  });
  console.log('MATCHING SESSIONS BEFORE:', JSON.stringify(hit, null, 2));

  if (!hit.length) {
    console.log('No matching sensor_sessions for user', USER, TARGET);
    console.log(
      'Recent user sessions:',
      JSON.stringify(sessions.slice(0, 10), null, 2),
    );
  } else {
    for (const row of hit) {
      const [res] = await db.pool.execute(
        `UPDATE sensor_sessions
         SET status = 'active',
             warmup_ends_at = UTC_TIMESTAMP()
         WHERE id = ?
           AND user_id = ?`,
        [row.id, USER],
      );
      console.log('Updated session id=', row.id, 'affected=', res.affectedRows);
    }
  }

  const [sensors] = await db.pool.execute(
    `SELECT Id, UserId, SensorIdentifier, Status, IsActive, StartedAt, ActivatedAt
     FROM Sensors
     WHERE UserId = ?
     ORDER BY Id DESC
     LIMIT 50`,
    [USER],
  );
  const hitS = sensors.filter((r) => {
    const id = norm(r.SensorIdentifier);
    return id === TARGET || id.includes(TARGET);
  });
  console.log('MATCHING SENSORS:', JSON.stringify(hitS, null, 2));
  for (const s of hitS) {
    const [res] = await db.pool.execute(
      `UPDATE Sensors
       SET Status = 'Active', IsActive = 1
       WHERE Id = ?
         AND UserId = ?`,
      [s.Id, USER],
    );
    console.log('Updated Sensors Id=', s.Id, 'affected=', res.affectedRows);
  }

  const [after] = await db.pool.execute(
    `SELECT id, user_id, sensor_id, status, warmup_ends_at
     FROM sensor_sessions
     WHERE user_id = ?
     ORDER BY id DESC
     LIMIT 20`,
    [USER],
  );
  console.log(
    'SESSIONS AFTER (target only):',
    JSON.stringify(
      after.filter((r) => norm(r.sensor_id).includes(TARGET)),
      null,
      2,
    ),
  );

  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
