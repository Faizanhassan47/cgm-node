'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const TARGET_DB = 'u683352784_cgmVisole';
const envPath = path.join(__dirname, '..', '.env');
const env = fs.readFileSync(envPath, 'utf8');
const match = env.match(/^DB_CONNECTION_STRING="([^"]+)"/m);
if (!match) {
  console.error('No DB_CONNECTION_STRING in .env');
  process.exit(1);
}

const parts = Object.fromEntries(
  match[1]
    .split(';')
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim().toLowerCase(), p.slice(i + 1).trim()];
    }),
);

const host = parts.server || parts.host;
const port = Number(parts.port || 3306);
const database = parts.database;
const user = parts.user || parts['user id'];
const password = parts.password;

if (database !== TARGET_DB) {
  console.error(`Refusing: unexpected database "${database}" (want ${TARGET_DB})`);
  process.exit(1);
}

(async () => {
  const conn = await mysql.createConnection({
    host,
    port,
    user,
    password,
    database,
    ssl: false,
    connectTimeout: 30000,
  });

  const [tables] = await conn.query('SHOW TABLES');
  const key = Object.keys(tables[0] || { Tables_in_db: 1 })[0];
  const names = tables.map((r) => r[key]);
  console.log(`DB ${database}: ${names.length} tables — truncating rows only`);

  await conn.query('SET FOREIGN_KEY_CHECKS=0');
  for (const t of names) {
    await conn.query(`TRUNCATE TABLE \`${t.replace(/`/g, '')}\``);
    console.log(`truncated ${t}`);
  }
  await conn.query('SET FOREIGN_KEY_CHECKS=1');

  const leftover = [];
  for (const t of names) {
    const [rows] = await conn.query(
      `SELECT COUNT(*) AS c FROM \`${t.replace(/`/g, '')}\``,
    );
    if (Number(rows[0].c) !== 0) leftover.push(`${t}:${rows[0].c}`);
  }

  console.log(leftover.length ? `NONZERO ${leftover.join(', ')}` : 'ALL_EMPTY ok');
  await conn.end();
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});
