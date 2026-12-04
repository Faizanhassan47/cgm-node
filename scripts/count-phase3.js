'use strict';
const { loadEnv } = require('../src/config/env');
loadEnv();
const { query, closePool } = require('../src/config/db');

(async () => {
  const u = await query(
    "SELECT COUNT(*) c FROM Users WHERE Email LIKE 'lt_phase3_%'",
  );
  const s = await query(
    `SELECT COUNT(*) c FROM Sensors s
     JOIN Users u ON u.Id=s.UserId WHERE u.Email LIKE 'lt_phase3_%'`,
  );
  const g = await query(
    `SELECT COUNT(*) c FROM GlucoseMeasurements gm
     JOIN Users u ON u.Id=gm.UserId WHERE u.Email LIKE 'lt_phase3_%'`,
  );
  console.log(
    JSON.stringify({
      users: Number(u[0].c),
      sensors: Number(s[0].c),
      glucose: Number(g[0].c),
    }),
  );
  await closePool();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
