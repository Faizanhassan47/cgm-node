'use strict';

/**
 * READ-ONLY inventory of lt_phase3_* synthetic cohort on whatever DB .env points to.
 * Does not delete anything.
 *
 *   node scripts/inventory-lt-phase3.js
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(__dirname, '..', '.env'), override: true });
// Inventory always uses project DSN (Hostinger) — never force local overlay wipe of DSN.
delete process.env.CGM_FORCE_LOCAL_DB;

const { loadEnv } = require('../src/config/env');
loadEnv();
const { query, closePool, dbConfig } = require('../src/config/db');

const EMAIL_LIKE = 'lt_phase3_%@loadtest.local';

async function count(sql, params = []) {
  const rows = await query(sql, params);
  return Number(rows[0]?.c || 0);
}

async function main() {
  const users = await query(
    `SELECT Id, Email, IsActive, TokenVersion, CreatedAt
     FROM Users WHERE Email LIKE ?
     ORDER BY Id ASC`,
    [EMAIL_LIKE],
  );
  const userIds = users.map((u) => Number(u.Id));

  const inventory = {
    at: new Date().toISOString(),
    readOnly: true,
    database: {
      host: dbConfig.host,
      database: dbConfig.database,
      port: dbConfig.port,
    },
    emailPattern: EMAIL_LIKE,
    userCount: users.length,
    userIdMin: userIds.length ? Math.min(...userIds) : null,
    userIdMax: userIds.length ? Math.max(...userIds) : null,
    counts: {},
    sampleUserIds: userIds.slice(0, 20),
  };

  if (!userIds.length) {
    inventory.note = 'No lt_phase3 users found.';
  } else {
    const placeholders = userIds.map(() => '?').join(',');
    inventory.counts.users = users.length;
    inventory.counts.patientProfiles = await count(
      `SELECT COUNT(*) c FROM PatientProfile WHERE UserId IN (${placeholders})`,
      userIds,
    );
    inventory.counts.devices = await count(
      `SELECT COUNT(*) c FROM CGMDevices WHERE UserId IN (${placeholders})`,
      userIds,
    );
    inventory.counts.sensors = await count(
      `SELECT COUNT(*) c FROM Sensors WHERE UserId IN (${placeholders})`,
      userIds,
    );
    inventory.counts.glucoseMeasurements = await count(
      `SELECT COUNT(*) c FROM GlucoseMeasurements WHERE UserId IN (${placeholders})`,
      userIds,
    );
    inventory.counts.alerts = await count(
      `SELECT COUNT(*) c FROM Alerts WHERE UserId IN (${placeholders})`,
      userIds,
    );
    try {
      inventory.counts.alertRecipients = await count(
        `SELECT COUNT(*) c FROM AlertRecipients WHERE UserId IN (${placeholders})`,
        userIds,
      );
    } catch (e) {
      inventory.counts.alertRecipients = `ERR: ${e.message}`;
    }
    try {
      inventory.counts.familiesOwned = await count(
        `SELECT COUNT(*) c FROM Families WHERE OwnerUserId IN (${placeholders})`,
        userIds,
      );
    } catch (e) {
      inventory.counts.familiesOwned = `ERR: ${e.message}`;
    }
    try {
      inventory.counts.familyMembers = await count(
        `SELECT COUNT(*) c FROM FamilyMembers WHERE UserId IN (${placeholders})`,
        userIds,
      );
    } catch (e) {
      inventory.counts.familyMembers = `ERR: ${e.message}`;
    }
    try {
      inventory.counts.notificationEndpoints = await count(
        `SELECT COUNT(*) c FROM NotificationEndpoints WHERE UserId IN (${placeholders})`,
        userIds,
      );
    } catch (e) {
      inventory.counts.notificationEndpoints = `ERR: ${e.message}`;
    }
  }

  const outDir = path.join(__dirname, '..', 'docs');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'LT_PHASE3_INVENTORY.json');
  // Do not write emails/tokens — only ids + counts.
  const safeUsers = users.map((u) => ({
    id: Number(u.Id),
    emailPrefix: String(u.Email || '').split('@')[0],
    isActive: u.IsActive,
    tokenVersion: u.TokenVersion,
    createdAt: u.CreatedAt,
  }));
  const payload = { ...inventory, users: safeUsers };
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));
  console.log(JSON.stringify(inventory, null, 2));
  console.log(`[inventory] wrote ${outPath}`);
  await closePool();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
