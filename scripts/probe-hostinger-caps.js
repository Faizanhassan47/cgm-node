'use strict';

const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: path.join(__dirname, '..', '.env'), override: true });
delete process.env.CGM_FORCE_LOCAL_DB;

const { loadEnv } = require('../src/config/env');
loadEnv();
const { query, closePool, dbConfig } = require('../src/config/db');

(async () => {
  console.log({ host: dbConfig.host, database: dbConfig.database });
  const vars = await query(
    `SHOW VARIABLES WHERE Variable_name IN (
      'max_connections','max_user_connections','wait_timeout',
      'interactive_timeout','max_prepared_stmt_count','version'
    )`,
  );
  console.log('vars', vars);
  try {
    console.log('grants', await query('SHOW GRANTS'));
  } catch (e) {
    console.log('grants_err', e.message);
  }
  try {
    await query(
      'CREATE PROCEDURE cgm_probe_sp() BEGIN SELECT 1 AS ok; END',
    );
    await query('DROP PROCEDURE IF EXISTS cgm_probe_sp');
    console.log('CREATE PROCEDURE: OK');
  } catch (e) {
    console.log('CREATE PROCEDURE:', e.code, e.message);
  }
  await closePool();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
