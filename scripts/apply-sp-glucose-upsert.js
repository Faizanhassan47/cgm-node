'use strict';

/**
 * Apply sp_upsert_glucose_measurement to the configured DB (staging DSN).
 *   node scripts/apply-sp-glucose-upsert.js
 */
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '..', '.env'), override: true });

function parseDsn(raw) {
  const c = Object.fromEntries(
    String(raw || '')
      .split(';')
      .filter(Boolean)
      .map((item) => {
        const i = item.indexOf('=');
        return [
          item.slice(0, i).trim().toLowerCase(),
          item.slice(i + 1).trim(),
        ];
      }),
  );
  return {
    host: c.server || c.host,
    port: Number(c.port || 3306),
    user: c.user || c['user id'],
    password: c.password || '',
    database: c.database || c['initial catalog'],
    ssl: { rejectUnauthorized: false },
    multipleStatements: true,
  };
}

async function main() {
  const sqlPath = path.join(
    __dirname,
    '..',
    'sql',
    'review',
    'sp_upsert_glucose_measurement.sql',
  );
  let sql = fs.readFileSync(sqlPath, 'utf8');
  // Strip DELIMITER directives (mysql CLI only); keep $$ → ;
  sql = sql
    .replace(/DELIMITER\s+\$\$/gi, '')
    .replace(/DELIMITER\s+;/gi, '')
    .replace(/\$\$/g, ';');

  const conn = await mysql.createConnection(parseDsn(process.env.DB_CONNECTION_STRING));
  console.log('[sp] applying to', conn.config.host, conn.config.database);
  await conn.query(sql);
  const [rows] = await conn.query(
    "SHOW PROCEDURE STATUS WHERE Db = DATABASE() AND Name = 'sp_upsert_glucose_measurement'",
  );
  console.log('[sp] status', rows);
  await conn.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
