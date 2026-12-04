'use strict';

/**
 * Seed multi-user loadtest data on the configured DB (live Hostinger test DB
 * via .env DB_CONNECTION_STRING by default).
 *
 * Does NOT wipe existing non-loadtest rows.
 * Creates USERS_COUNT synthetic users (default 10000) with device, sensor,
 * profile, and pre-signed JWTs (no login storm).
 *
 *   node scripts/seed-local-loadtest.js
 *   USERS_COUNT=1000 node scripts/seed-local-loadtest.js
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const mysql = require('mysql2/promise');

const root = path.join(__dirname, '..');
dotenv.config({ path: path.join(root, '.env'), override: true });
const loadtestPath = path.join(root, '.env.loadtest');
if (fs.existsSync(loadtestPath)) {
  const parsed = dotenv.parse(fs.readFileSync(loadtestPath));
  const forceLocal =
    String(parsed.CGM_FORCE_LOCAL_DB || '').toLowerCase() === '1';
  for (const [k, v] of Object.entries(parsed)) {
    if (
      !forceLocal &&
      ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'].includes(k)
    ) {
      continue;
    }
    process.env[k] = v;
  }
  if (forceLocal) delete process.env.DB_CONNECTION_STRING;
}

process.env.JWT_EXPIRY_MINUTES = process.env.JWT_EXPIRY_MINUTES || '10080';

const { hashPassword } = require('../src/utils/crypto');
const { signAccessToken } = require('../src/middlewares/auth');

const USERS_COUNT = Math.max(
  1,
  Number(process.env.USERS_COUNT || 10_000) || 10_000,
);
const BATCH = Math.max(50, Number(process.env.SEED_BATCH || 200) || 200);
const EMAIL_PREFIX = 'lt_phase3_';
const EMAIL_DOMAIN = 'loadtest.local';
const PASSWORD = 'LoadTest!234';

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
    host: c.server || c.host || process.env.DB_HOST || '127.0.0.1',
    port: Number(c.port || process.env.DB_PORT || 3306),
    user: c.user || c['user id'] || process.env.DB_USER,
    password: c.password || c.pwd || process.env.DB_PASSWORD || '',
    database: c.database || c['initial catalog'] || process.env.DB_NAME,
    ssl:
      String(c.sslmode || '').toLowerCase() !== 'none' &&
      String(c.sslmode || '') !== ''
        ? { rejectUnauthorized: false }
        : String(process.env.DB_SSL || '').toLowerCase() === 'true'
          ? { rejectUnauthorized: false }
          : undefined,
  };
}

async function main() {
  const cfg = parseDsn(process.env.DB_CONNECTION_STRING);
  console.log(
    `[seed] target ${cfg.user}@${cfg.host}:${cfg.port}/${cfg.database} users=${USERS_COUNT}`,
  );

  const conn = await mysql.createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    ssl: cfg.ssl,
    multipleStatements: true,
    allowPublicKeyRetrieval: true,
    timezone: 'Z',
  });
  await conn.query("SET time_zone = '+00:00'");

  // Remove prior phase3 synthetic cohort only.
  console.log('[seed] cleaning prior lt_phase3_* cohort…');
  await conn.execute(
    `DELETE gm FROM GlucoseMeasurements gm
     INNER JOIN Users u ON u.Id=gm.UserId
     WHERE u.Email LIKE ?`,
    [`${EMAIL_PREFIX}%@${EMAIL_DOMAIN}`],
  );
  await conn.execute(
    `DELETE a FROM Alerts a
     INNER JOIN Users u ON u.Id=a.UserId
     WHERE u.Email LIKE ?`,
    [`${EMAIL_PREFIX}%@${EMAIL_DOMAIN}`],
  );
  await conn.execute(
    `DELETE s FROM Sensors s
     INNER JOIN Users u ON u.Id=s.UserId
     WHERE u.Email LIKE ?`,
    [`${EMAIL_PREFIX}%@${EMAIL_DOMAIN}`],
  );
  await conn.execute(
    `DELETE d FROM CGMDevices d
     INNER JOIN Users u ON u.Id=d.UserId
     WHERE u.Email LIKE ?`,
    [`${EMAIL_PREFIX}%@${EMAIL_DOMAIN}`],
  );
  await conn.execute(
    `DELETE p FROM PatientProfile p
     INNER JOIN Users u ON u.Id=p.UserId
     WHERE u.Email LIKE ?`,
    [`${EMAIL_PREFIX}%@${EMAIL_DOMAIN}`],
  );
  await conn.execute(`DELETE FROM Users WHERE Email LIKE ?`, [
    `${EMAIL_PREFIX}%@${EMAIL_DOMAIN}`,
  ]);

  const passwordHash = await hashPassword(PASSWORD);
  const started = new Date(Date.now() - 7 * 86400_000);
  const expires = new Date(Date.now() + 21 * 86400_000);
  const startedSql = started.toISOString().slice(0, 19).replace('T', ' ');
  const expiresSql = expires.toISOString().slice(0, 19).replace('T', ' ');

  const outDir = path.join(root, 'tests', 'loadtest-data');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'phase3-users.jsonl');
  const metaPath = path.join(outDir, 'phase3-meta.json');
  if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
  const outFd = fs.openSync(outPath, 'a');

  const t0 = Date.now();
  let created = 0;

  for (let offset = 0; offset < USERS_COUNT; offset += BATCH) {
    const n = Math.min(BATCH, USERS_COUNT - offset);
    const userPlaceholders = [];
    const userParams = [];
    for (let i = 0; i < n; i += 1) {
      const idx = offset + i + 1;
      const email = `${EMAIL_PREFIX}${String(idx).padStart(5, '0')}@${EMAIL_DOMAIN}`;
      userPlaceholders.push('(?,?,?,?,1,1,0,UTC_TIMESTAMP())');
      userParams.push(`LT User ${idx}`, email, passwordHash, 'Email');
    }

    const [userResult] = await conn.execute(
      `INSERT INTO Users(FullName,Email,PasswordHash,AuthProvider,EmailVerified,IsActive,TokenVersion,CreatedAt)
       VALUES ${userPlaceholders.join(',')}`,
      userParams,
    );
    const firstUserId = Number(userResult.insertId);

    const devicePlaceholders = [];
    const deviceParams = [];
    for (let i = 0; i < n; i += 1) {
      const userId = firstUserId + i;
      devicePlaceholders.push('(?,?,?,1,\'Connected\',UTC_TIMESTAMP())');
      deviceParams.push(
        userId,
        `LT Device ${offset + i + 1}`,
        `LT-SN-${userId}`,
      );
    }
    const [devResult] = await conn.execute(
      `INSERT INTO CGMDevices(UserId,DeviceName,SerialNumber,IsActive,ConnectionStatus,CreatedAt)
       VALUES ${devicePlaceholders.join(',')}`,
      deviceParams,
    );
    const firstDeviceId = Number(devResult.insertId);

    const sensorPlaceholders = [];
    const sensorParams = [];
    for (let i = 0; i < n; i += 1) {
      const userId = firstUserId + i;
      const deviceId = firstDeviceId + i;
      sensorPlaceholders.push(
        '(?,?,?,\'Active\',?,?,?,1)',
      );
      sensorParams.push(
        userId,
        deviceId,
        `LT-SENSOR-${userId}`,
        startedSql,
        startedSql,
        expiresSql,
      );
    }
    const [sensorResult] = await conn.execute(
      `INSERT INTO Sensors(UserId,DeviceId,SensorIdentifier,Status,StartedAt,ActivatedAt,ExpiresAt,IsActive)
       VALUES ${sensorPlaceholders.join(',')}`,
      sensorParams,
    );
    const firstSensorId = Number(sensorResult.insertId);

    const profilePlaceholders = [];
    const profileParams = [];
    for (let i = 0; i < n; i += 1) {
      const userId = firstUserId + i;
      profilePlaceholders.push('(?,?,?,?,?,1)');
      profileParams.push(userId, 80, 130, 55, 250);
    }
    // PatientProfile columns vary; try full then minimal.
    try {
      await conn.execute(
        `INSERT INTO PatientProfile(UserId,TargetLow,TargetHigh,UrgentLowThreshold,UrgentHighThreshold,ProfileCompleted)
         VALUES ${profilePlaceholders.join(',')}`,
        profileParams,
      );
    } catch (err) {
      if (/Unknown column/i.test(String(err.message))) {
        await conn.execute(
          `INSERT INTO PatientProfile(UserId,TargetLow,TargetHigh,UrgentLowThreshold,UrgentHighThreshold)
           VALUES ${Array.from({ length: n }, () => '(?,?,?,?,?)').join(',')}`,
          profileParams.filter((_, idx) => (idx + 1) % 6 !== 0),
        );
      } else {
        throw err;
      }
    }

    // Pre-sign JWTs into the credential file (no per-request login).
    // AccessToken column is not required for requireAuth JWT verification.
    for (let i = 0; i < n; i += 1) {
      const userId = firstUserId + i;
      const deviceId = firstDeviceId + i;
      const sensorId = firstSensorId + i;
      const email = `${EMAIL_PREFIX}${String(offset + i + 1).padStart(5, '0')}@${EMAIL_DOMAIN}`;
      const token = signAccessToken(
        {
          Id: userId,
          Email: email,
          FullName: `LT User ${offset + i + 1}`,
          AuthProvider: 'Email',
          EmailVerified: true,
          TokenVersion: 0,
        },
        `lt-device-${deviceId}`,
      );
      fs.writeSync(
        outFd,
        `${JSON.stringify({
          userId,
          email,
          deviceId,
          sensorId,
          accessToken: token,
        })}\n`,
      );
    }

    created += n;
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[seed] ${created}/${USERS_COUNT} (${elapsed}s)`);
  }

  fs.closeSync(outFd);
  const meta = {
    at: new Date().toISOString(),
    host: cfg.host,
    database: cfg.database,
    users: created,
    emailPattern: `${EMAIL_PREFIX}*@${EMAIL_DOMAIN}`,
    password: PASSWORD,
    usersFile: outPath,
    sensorStartedAt: started.toISOString(),
    sensorExpiresAt: expires.toISOString(),
    note: 'Existing non-lt_phase3 rows were preserved.',
  };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  // Compact NDJSON index for k6 SharedArray (id list only + path)
  fs.writeFileSync(
    path.join(outDir, 'phase3-index.json'),
    JSON.stringify({
      count: created,
      file: 'phase3-users.jsonl',
      password: PASSWORD,
    }),
  );

  console.log(`[seed] done → ${outPath}`);
  console.log(JSON.stringify(meta, null, 2));
  await conn.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
