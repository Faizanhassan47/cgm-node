'use strict';

const { query } = require('../config/db');

let ensured = false;

/**
 * Creates password-reset / email-verification tables if the hosted DB is missing them.
 * Safe to call repeatedly — runs once per process after the first success.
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
  ensured = true;
}

module.exports = { ensureAuthTables };
