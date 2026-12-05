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
 * Creates password-reset / email-verification tables if the hosted DB is missing them.
 * Also ensures login/device columns on Users. Safe to call repeatedly.
 */
async function ensureAuthTables() {
  if (ensured) return;
  await query(`
    CREATE TABLE IF NOT EXISTS PasswordResetRequests (
      Id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      UserId BIGINT NOT NULL,
      Email VARCHAR(255) NOT NULL,
      Token VARCHAR(128) NOT NULL,
      OtpCode VARCHAR(16) NOT NULL,
      ExpiresAt DATETIME NOT NULL,
      IsUsed TINYINT(1) NOT NULL DEFAULT 0,
      UsedAt DATETIME NULL,
      CreatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX IX_PasswordReset_Email_Used (Email, IsUsed),
      INDEX IX_PasswordReset_User (UserId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS EmailVerificationRequests (
      Id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      UserId BIGINT NOT NULL,
      Email VARCHAR(255) NOT NULL,
      Token VARCHAR(128) NOT NULL,
      OtpCode VARCHAR(16) NOT NULL,
      ExpiresAt DATETIME NOT NULL,
      IsUsed TINYINT(1) NOT NULL DEFAULT 0,
      UsedAt DATETIME NULL,
      CreatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX IX_EmailVerify_Email_Used (Email, IsUsed),
      INDEX IX_EmailVerify_User (UserId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS SensorUnpairRequests (
      Id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      UserId BIGINT NOT NULL,
      Email VARCHAR(255) NOT NULL,
      Token VARCHAR(128) NOT NULL,
      OtpCode VARCHAR(16) NOT NULL,
      ExpiresAt DATETIME NOT NULL,
      IsUsed TINYINT(1) NOT NULL DEFAULT 0,
      UsedAt DATETIME NULL,
      CreatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX IX_SensorUnpair_Email_Used (Email, IsUsed),
      INDEX IX_SensorUnpair_User (UserId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await addColumnIfMissing('Users', 'AccessToken', 'TEXT NULL');
  await addColumnIfMissing('Users', 'LastLoginAt', 'DATETIME NULL');
  await addColumnIfMissing(
    'Users',
    'LastLoginDeviceId',
    'VARCHAR(128) NULL',
  );
  await addColumnIfMissing(
    'Users',
    'LastLoginDeviceInfo',
    'VARCHAR(512) NULL',
  );
  await addColumnIfMissing('Users', 'GoogleSubjectId', 'VARCHAR(128) NULL');
  await addColumnIfMissing(
    'Users',
    'ProfilePictureUrl',
    'VARCHAR(1024) NULL',
  );
  await addColumnIfMissing('Users', 'UpdatedAt', 'DATETIME NULL');
  // Patient / mobile signups default to Role = User (Admin is assigned separately).
  await addColumnIfMissing(
    'Users',
    'Role',
    "VARCHAR(32) NOT NULL DEFAULT 'User'",
  );

  ensured = true;
}

module.exports = { ensureAuthTables };
