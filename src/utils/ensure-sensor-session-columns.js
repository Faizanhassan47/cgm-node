'use strict';

const { query } = require('../config/db');

let ensured = false;

async function addColumnIfMissing(table, column, definition) {
  try {
    await query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (err) {
    const msg = String(err?.message || err);
    if (!/Duplicate column name/i.test(msg) && !/ER_DUP_FIELDNAME/i.test(msg)) {
      throw err;
    }
  }
}

/**
 * Extends sensor_sessions for lifespan + permanent unpair audit fields.
 * Safe to call repeatedly.
 */
async function ensureSensorSessionColumns() {
  if (ensured) return;
  await addColumnIfMissing(
    'sensor_sessions',
    'expires_at',
    'DATETIME NULL',
  );
  await addColumnIfMissing(
    'sensor_sessions',
    'unpaired_at',
    'DATETIME NULL',
  );
  await addColumnIfMissing(
    'sensor_sessions',
    'unpair_reason',
    'VARCHAR(255) NULL',
  );
  // Backfill 14-day expiry from activation for rows that never had it.
  try {
    await query(
      `UPDATE sensor_sessions
       SET expires_at = DATE_ADD(activated_at, INTERVAL 14 DAY)
       WHERE expires_at IS NULL
         AND activated_at IS NOT NULL`,
    );
  } catch (_) {
    /* column race on first boot */
  }
  ensured = true;
}

module.exports = { ensureSensorSessionColumns };
