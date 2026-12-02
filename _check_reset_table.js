'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '.env'), override: true });
const { query, pool } = require('./src/config/db');

(async () => {
  try {
    const tables = await query("SHOW TABLES LIKE 'PasswordResetRequests'");
    console.log('tables:', tables);
    if (tables.length) {
      console.log('describe:', await query('DESCRIBE PasswordResetRequests'));
    } else {
      console.log('PasswordResetRequests table is MISSING');
      const like = await query("SHOW TABLES LIKE '%Reset%'");
      console.log('similar tables:', like);
      const like2 = await query("SHOW TABLES LIKE '%Password%'");
      console.log('password tables:', like2);
    }
  } catch (e) {
    console.error('ERR', e.code, e.sqlMessage || e.message);
  } finally {
    await pool.end();
  }
})();
