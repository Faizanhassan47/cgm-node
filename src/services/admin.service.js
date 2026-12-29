'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const { hashPassword, makeReferralCode } = require('../utils/crypto');
const { ensureAuthTables } = require('../utils/ensure-auth-tables');
const activityService = require('./activity.service');
const phoneHardware = require('./phone-hardware.service');
const profileService = require('./profile.service');
const storage = require('./storage.service');
const { syncExpiredSensorsAndDevices } = require('./sensor-expiry.service');

async function syncDeviceExpiry() {
  try {
    await syncExpiredSensorsAndDevices();
  } catch (err) {
    console.warn('[Admin] expiry sync failed:', err.message || err);
  }
}

const RESET_COOLDOWN_MINUTES = 5;
const RESET_COOLDOWN_REASON =
  'Reset password is disabled for this user for 5 minutes after a reset email was sent.';

function cooldownFromSeconds(seconds) {
  const remaining = Math.max(0, Math.ceil(Number(seconds) || 0));
  if (!remaining) {
    return {
      resetCooldownUntil: null,
      resetCooldownSeconds: 0,
      resetDisabledReason: null,
    };
  }
  return {
    resetCooldownUntil: new Date(Date.now() + remaining * 1000).toISOString(),
    resetCooldownSeconds: remaining,
    resetDisabledReason: RESET_COOLDOWN_REASON,
  };
}

async function resetCooldownForUsers(ids) {
  const map = new Map();
  if (!ids.length) return map;
  try {
    const rows = await query(
      `SELECT UserId AS userId,
              MAX(TIMESTAMPDIFF(
                SECOND,
                UTC_TIMESTAMP(),
                DATE_ADD(CreatedAt, INTERVAL ${RESET_COOLDOWN_MINUTES} MINUTE)
              )) AS remainingSeconds
       FROM PasswordResetRequests
       WHERE UserId IN (${ids.map(() => '?').join(',')})
         AND CreatedAt > DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${RESET_COOLDOWN_MINUTES} MINUTE)
       GROUP BY UserId`,
      ids,
    );
    for (const row of rows) {
      map.set(Number(row.userId), cooldownFromSeconds(row.remainingSeconds));
    }
  } catch (err) {
    console.warn(
      '[ADMIN] reset cooldown lookup failed:',
      err?.message || err,
    );
  }
  return map;
}

async function resetCooldownForUser(userId) {
  const map = await resetCooldownForUsers([Number(userId)]);
  return (
    map.get(Number(userId)) || {
      resetCooldownUntil: null,
      resetCooldownSeconds: 0,
      resetDisabledReason: null,
    }
  );
}

function normalizeRole(role) {
  const r = String(role || 'User').trim().toLowerCase();
  if (r === 'admin') return 'Admin';
  if (r === 'user') return 'User';
  throw new HttpError(400, 'Role must be User or Admin.');
}

async function resolveProfilePictureUrl(userPicture, profilePicture) {
  const avatarKey =
    storage.uploadedAvatarKey(profilePicture) ||
    storage.uploadedAvatarKey(userPicture);
  if (avatarKey) return storage.getDisplayUrl(avatarKey);
  for (const candidate of [profilePicture, userPicture]) {
    const url = String(candidate || '').trim();
    if (url.startsWith('https://') || url.startsWith('http://')) return url;
  }
  return null;
}

function placeholders(count) {
  return Array.from({ length: count }, () => '?').join(',');
}

async function sensorCountsForUsers(ids) {
  const map = new Map();
  if (!ids.length) return map;
  try {
    const rows = await query(
      `SELECT UserId AS userId,
              COUNT(*) AS sensorCount,
              SUM(CASE WHEN IsActive=1 THEN 1 ELSE 0 END) AS activeSensorCount
       FROM Sensors
       WHERE UserId IN (${placeholders(ids.length)})
       GROUP BY UserId`,
      ids,
    );
    for (const row of rows) {
      map.set(Number(row.userId), {
        sensorCount: Number(row.sensorCount || 0),
        activeSensorCount: Number(row.activeSensorCount || 0),
      });
    }
  } catch {
    // Sensors table may be missing.
  }
  return map;
}

async function previousGlucoseForUsers(ids) {
  const map = new Map();
  if (!ids.length) return map;
  await Promise.all(
    ids.map(async (id) => {
      try {
        const rows = await query(
          `SELECT GlucoseValue AS glucoseValue
           FROM GlucoseMeasurements
           WHERE UserId=?
           ORDER BY MeasurementTime DESC
           LIMIT 1 OFFSET 1`,
          [id],
        );
        if (rows[0]?.glucoseValue != null) {
          map.set(Number(id), Math.round(Number(rows[0].glucoseValue)));
        }
      } catch {
        // ignore per-user glucose lookup failures
      }
    }),
  );
  return map;
}

async function stats() {
  await ensureAuthTables();
  const [userStats] = await query(
    `SELECT
       COUNT(*) AS totalUsers,
       SUM(CASE WHEN IsActive=1 THEN 1 ELSE 0 END) AS activeUsers,
       SUM(CASE WHEN IsActive=0 THEN 1 ELSE 0 END) AS inactiveUsers,
       SUM(CASE WHEN LOWER(COALESCE(Role,'User'))='admin' THEN 1 ELSE 0 END) AS adminUsers,
       SUM(CASE WHEN LOWER(COALESCE(Role,'User'))<>'admin' THEN 1 ELSE 0 END) AS patientUsers,
       SUM(CASE WHEN AuthProvider='Google' THEN 1 ELSE 0 END) AS googleUsers,
       SUM(CASE WHEN AuthProvider<>'Google' OR AuthProvider IS NULL THEN 1 ELSE 0 END) AS emailUsers
     FROM Users`,
  );
  let sensorStats = {
    totalSensors: 0,
    activeSensors: 0,
    inactiveSensors: 0,
    expiredSensors: 0,
  };
  try {
    const [row] = await query(
      `SELECT
         COUNT(*) AS totalSensors,
         SUM(CASE WHEN IsActive=1 AND Status<>'Expired' THEN 1 ELSE 0 END) AS activeSensors,
         SUM(CASE WHEN IsActive=0 AND (Status IS NULL OR Status<>'Expired') THEN 1 ELSE 0 END) AS inactiveSensors,
         SUM(CASE WHEN Status='Expired' THEN 1 ELSE 0 END) AS expiredSensors
       FROM Sensors`,
    );
    sensorStats = row || sensorStats;
  } catch {
    // Sensors table may be missing in some environments.
  }

  const totalUsers = Number(userStats?.totalUsers || 0);
  const activeUsers = Number(userStats?.activeUsers || 0);
  const totalSensors = Number(sensorStats?.totalSensors || 0);
  const activeSensors = Number(sensorStats?.activeSensors || 0);

  return {
    totalUsers,
    activeUsers,
    inactiveUsers: Number(userStats?.inactiveUsers || Math.max(0, totalUsers - activeUsers)),
    adminUsers: Number(userStats?.adminUsers || 0),
    patientUsers: Number(userStats?.patientUsers || 0),
    googleUsers: Number(userStats?.googleUsers || 0),
    emailUsers: Number(userStats?.emailUsers || 0),
    totalSensors,
    activeSensors,
    inactiveSensors: Number(sensorStats?.inactiveSensors || 0),
    expiredSensors: Number(sensorStats?.expiredSensors || 0),
  };
}

async function listUsers({ q = '', page = 1, pageSize = 20 } = {}) {
  await ensureAuthTables();
  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const offset = (safePage - 1) * safeSize;
  const term = String(q || '').trim();
  const like = `%${term}%`;

  const where = term
    ? 'WHERE u.Email LIKE ? OR u.FullName LIKE ?'
    : '';
  const params = term ? [like, like] : [];

  const countRows = await query(
    `SELECT COUNT(*) AS total FROM Users u ${where}`,
    params,
  );
  const total = Number(countRows[0]?.total || 0);

  let rows;
  try {
    rows = await query(
      `SELECT
         u.Id AS id,
         u.FullName AS fullName,
         u.Email AS email,
         COALESCE(u.Role, 'User') AS role,
         u.IsActive AS isActive,
         u.AuthProvider AS authProvider,
         u.EmailVerified AS emailVerified,
         u.LastLoginAt AS lastLoginAt,
         u.LastLoginDeviceInfo AS lastLoginDeviceInfo,
         u.CreatedAt AS createdAt,
         u.ProfilePictureUrl AS userPictureUrl,
         p.ProfilePictureUrl AS profilePictureUrlRaw,
         COALESCE(p.ProfileCompleted, 0) AS profileCompleted,
         p.PhoneNumber AS phoneNumber,
         g.GlucoseValue AS lastGlucoseValue,
         g.MeasurementTime AS lastReadingAt
       FROM Users u
       LEFT JOIN PatientProfile p ON p.UserId = u.Id
       LEFT JOIN GlucoseMeasurements g
         ON g.UserId = u.Id
        AND g.MeasurementTime = (
          SELECT MAX(g2.MeasurementTime)
          FROM GlucoseMeasurements g2
          WHERE g2.UserId = u.Id
        )
       ${where}
       ORDER BY u.Id DESC
       LIMIT ? OFFSET ?`,
      [...params, safeSize, offset],
    );
  } catch (err) {
    console.warn(
      '[ADMIN] listUsers glucose/picture join failed, falling back:',
      err?.message || err,
    );
    try {
      rows = await query(
        `SELECT
           u.Id AS id,
           u.FullName AS fullName,
           u.Email AS email,
           COALESCE(u.Role, 'User') AS role,
           u.IsActive AS isActive,
           u.AuthProvider AS authProvider,
           u.EmailVerified AS emailVerified,
           u.LastLoginAt AS lastLoginAt,
           u.LastLoginDeviceInfo AS lastLoginDeviceInfo,
           u.CreatedAt AS createdAt,
           u.ProfilePictureUrl AS userPictureUrl,
           p.ProfilePictureUrl AS profilePictureUrlRaw,
           COALESCE(p.ProfileCompleted, 0) AS profileCompleted,
           p.PhoneNumber AS phoneNumber
         FROM Users u
         LEFT JOIN PatientProfile p ON p.UserId = u.Id
         ${where}
         ORDER BY u.Id DESC
         LIMIT ? OFFSET ?`,
        [...params, safeSize, offset],
      );
    } catch (err2) {
      console.warn(
        '[ADMIN] listUsers picture join failed, falling back:',
        err2?.message || err2,
      );
      rows = await query(
        `SELECT
           u.Id AS id,
           u.FullName AS fullName,
           u.Email AS email,
           COALESCE(u.Role, 'User') AS role,
           u.IsActive AS isActive,
           u.AuthProvider AS authProvider,
           u.EmailVerified AS emailVerified,
           u.LastLoginAt AS lastLoginAt,
           u.LastLoginDeviceInfo AS lastLoginDeviceInfo,
           u.CreatedAt AS createdAt,
           COALESCE(p.ProfileCompleted, 0) AS profileCompleted,
           p.PhoneNumber AS phoneNumber
         FROM Users u
         LEFT JOIN PatientProfile p ON p.UserId = u.Id
         ${where}
         ORDER BY u.Id DESC
         LIMIT ? OFFSET ?`,
        [...params, safeSize, offset],
      );
    }
  }

  const ids = rows.map((r) => Number(r.id)).filter((id) => Number.isFinite(id));
  const [sensorCounts, prevGlucose, resetCooldowns] = await Promise.all([
    sensorCountsForUsers(ids),
    previousGlucoseForUsers(ids),
    resetCooldownForUsers(ids),
  ]);

  const items = await Promise.all(
    rows.map(async (r) => {
      const lastGlucoseValue =
        r.lastGlucoseValue == null
          ? null
          : Math.round(Number(r.lastGlucoseValue));
      const counts = sensorCounts.get(Number(r.id)) || {
        sensorCount: 0,
        activeSensorCount: 0,
      };
      return {
        id: r.id,
        fullName: r.fullName,
        email: r.email,
        role: r.role || 'User',
        isActive: Boolean(r.isActive),
        authProvider: r.authProvider || 'Email',
        emailVerified: Boolean(r.emailVerified),
        lastLoginAt: r.lastLoginAt,
        lastLoginDeviceInfo: r.lastLoginDeviceInfo,
        lastReadingAt: r.lastReadingAt || null,
        lastGlucoseValue,
        prevGlucoseValue: prevGlucose.get(Number(r.id)) ?? null,
        sensorCount: counts.sensorCount,
        activeSensorCount: counts.activeSensorCount,
        createdAt: r.createdAt,
        profileCompleted: Boolean(r.profileCompleted),
        phoneNumber: r.phoneNumber || null,
        profilePictureUrl: await resolveProfilePictureUrl(
          r.userPictureUrl,
          r.profilePictureUrlRaw,
        ),
        ...(resetCooldowns.get(Number(r.id)) || {
          resetCooldownUntil: null,
          resetCooldownSeconds: 0,
          resetDisabledReason: null,
        }),
      };
    }),
  );

  return {
    items,
    page: safePage,
    pageSize: safeSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / safeSize)),
  };
}

async function getUser(userId) {
  await syncDeviceExpiry();
  await ensureAuthTables();
  const id = Number(userId);
  if (!Number.isFinite(id)) throw new HttpError(400, 'Invalid user id.');

  const users = await query(
    `SELECT Id, FullName, Email, Role, AuthProvider, EmailVerified, IsActive,
            ReferralCode, LastLoginAt, LastLoginDeviceId, LastLoginDeviceInfo,
            ProfilePictureUrl, CreatedAt, UpdatedAt, GoogleSubjectId
     FROM Users WHERE Id=? LIMIT 1`,
    [id],
  );
  if (!users.length) throw new HttpError(404, 'User not found.');
  const user = users[0];

  const profiles = await query(
    'SELECT * FROM PatientProfile WHERE UserId=? LIMIT 1',
    [id],
  );
  const profile = profiles[0] || {};

  const profilePictureUrl = await resolveProfilePictureUrl(
    user.ProfilePictureUrl,
    profile.ProfilePictureUrl,
  );

  let devices = [];
  try {
    const deviceRows = await query(
      `SELECT Id, DeviceName, DeviceType, DeviceModel, SerialNumber, ConnectionStatus,
              IsActive, LastConnectedAt, CreatedAt
       FROM CGMDevices WHERE UserId=? ORDER BY IsActive DESC, Id DESC LIMIT 10`,
      [id],
    );
    const phoneByDevice = await phoneHardware.phoneModelsByDevice(id);
    devices = deviceRows.map((d) => ({
      id: d.Id,
      name: d.DeviceName || d.DeviceModel || d.SerialNumber || `Device ${d.Id}`,
      deviceType: d.DeviceType || null,
      model: d.DeviceModel || null,
      serialNumber: d.SerialNumber || null,
      connectionStatus: d.ConnectionStatus || null,
      isActive: Boolean(d.IsActive),
      lastSeenAt: d.LastConnectedAt || null,
      createdAt: d.CreatedAt || null,
      phoneModel: phoneByDevice.get(Number(d.Id)) || null,
    }));
  } catch {
    devices = [];
  }

  let sensors = [];
  try {
    // Include sensors owned by userId and any tied to this user's devices.
    let sensorRows;
    try {
      // Sensors has no CreatedAt — selecting it emptied this list previously.
      sensorRows = await query(
        `SELECT
           s.Id, s.DeviceId, s.SensorIdentifier, s.Status, s.IsActive,
           s.StartedAt, s.ExpiresAt, s.ActivatedAt, s.EndedAt, s.LastReadingAt,
           g.GlucoseValue AS LastGlucoseValue,
           g.MeasurementTime AS LastGlucoseAt
         FROM Sensors s
         LEFT JOIN GlucoseMeasurements g
           ON g.SensorId = s.Id
          AND g.MeasurementTime = (
            SELECT MAX(g2.MeasurementTime)
            FROM GlucoseMeasurements g2
            WHERE g2.SensorId = s.Id
          )
         WHERE s.UserId=?
            OR s.DeviceId IN (SELECT Id FROM CGMDevices WHERE UserId=?)
         ORDER BY s.IsActive DESC, s.Id DESC
         LIMIT 50`,
        [id, id],
      );
    } catch (err) {
      console.warn(
        '[ADMIN] getUser sensor glucose join failed, falling back:',
        err?.message || err,
      );
      sensorRows = await query(
        `SELECT Id, DeviceId, SensorIdentifier, Status, IsActive, StartedAt, ExpiresAt,
                ActivatedAt, EndedAt, LastReadingAt
         FROM Sensors
         WHERE UserId=?
            OR DeviceId IN (SELECT Id FROM CGMDevices WHERE UserId=?)
         ORDER BY IsActive DESC, Id DESC
         LIMIT 50`,
        [id, id],
      );
    }

    // Align warm-up fields with sensors.service view() (+ optional session clock).
    let session = null;
    try {
      const sensorSessions = require('./sensor-sessions.service');
      session = await sensorSessions.currentSession(id);
    } catch {
      session = null;
    }

    let readingDayMap = new Map();
    try {
      readingDayMap = await readingDaysBySensorId(sensorRows.map((s) => s.Id));
    } catch (err) {
      console.warn(
        '[ADMIN] getUser reading-day count failed:',
        err?.message || err,
      );
    }

    const now = Date.now();
    sensors = sensorRows.map((s) => {
      const started = s.StartedAt || null;
      const statusRaw = String(s.Status || '');
      // Sensors.ActivatedAt historically stores warm-up END while Status=Warmup.
      const warmupEndsAtRaw =
        (s.IsActive &&
          (session?.warmupEndsAt ||
            (statusRaw === 'Warmup' || statusRaw === 'warming_up'
              ? s.ActivatedAt
              : null))) ||
        (statusRaw === 'Warmup' || statusRaw === 'warming_up'
          ? s.ActivatedAt
          : null);
      const ends = warmupEndsAtRaw ? new Date(warmupEndsAtRaw) : null;
      const endsMs = ends && !Number.isNaN(ends.getTime()) ? ends.getTime() : null;
      const inWarmup = !!(endsMs && endsMs > now && s.IsActive);
      const remainingSeconds = inWarmup
        ? Math.max(0, Math.floor((endsMs - now) / 1000))
        : 0;

      let dayLabel = null;
      const clockStart = started || (inWarmup ? null : s.ActivatedAt);
      if (clockStart && !inWarmup) {
        const startMs = new Date(clockStart).getTime();
        if (!Number.isNaN(startMs)) {
          const day = Math.max(
            1,
            Math.floor((now - startMs) / (24 * 60 * 60 * 1000)) + 1,
          );
          dayLabel = `Day ${Math.min(day, 14)} of 14`;
        }
      } else if (inWarmup) {
        const mins = Math.ceil(remainingSeconds / 60);
        dayLabel =
          mins >= 60
            ? `Warm-up · ${Math.floor(mins / 60)}h ${mins % 60}m left`
            : `Warm-up · ${mins}m left`;
      }

      const lastGlucoseAt = s.LastGlucoseAt || s.LastReadingAt || null;
      const lastGlucoseMs = lastGlucoseAt
        ? new Date(lastGlucoseAt).getTime()
        : NaN;
      const readingFresh =
        Number.isFinite(lastGlucoseMs) && now - lastGlucoseMs < 10 * 60 * 1000;

      return {
        id: s.Id,
        deviceId: s.DeviceId || null,
        sensorIdentifier: s.SensorIdentifier || null,
        status: inWarmup ? 'Warmup' : statusRaw || null,
        isActive: Boolean(s.IsActive),
        startedAt: started || null,
        activatedAt: started || s.ActivatedAt || null,
        expiresAt: s.ExpiresAt || null,
        endedAt: s.EndedAt || null,
        lastReadingAt: lastGlucoseAt,
        lastGlucoseValue:
          s.LastGlucoseValue == null
            ? null
            : Math.round(Number(s.LastGlucoseValue)),
        readingFresh,
        inWarmup,
        warmupEndsAt:
          endsMs != null ? new Date(endsMs).toISOString() : null,
        remainingSeconds,
        sessionLabel: dayLabel,
        readingDays: readingDayMap.get(Number(s.Id)) || 0,
      };
    });
  } catch {
    sensors = [];
  }

  let recentReadings = [];
  try {
    const readingRows = await query(
      `SELECT GlucoseValue AS glucoseValue, MeasurementTime AS measuredAt
       FROM GlucoseMeasurements
       WHERE UserId=?
       ORDER BY MeasurementTime DESC
       LIMIT 16`,
      [id],
    );
    recentReadings = readingRows
      .slice()
      .reverse()
      .map((row) => ({
        value:
          row.glucoseValue == null
            ? null
            : Math.round(Number(row.glucoseValue)),
        measuredAt: row.measuredAt || null,
      }))
      .filter((row) => row.value != null);
  } catch {
    recentReadings = [];
  }

  const lastReading = recentReadings[recentReadings.length - 1] || null;
  const prevReading =
    recentReadings.length > 1
      ? recentReadings[recentReadings.length - 2]
      : null;
  const phone = await phoneHardware.latestPhoneModel(id);
  const fallbackPhone = devices.find((device) => device.phoneModel)?.phoneModel || null;
  const phoneModel = phone.phoneModel || fallbackPhone;

  return {
    id: user.Id,
    fullName: user.FullName,
    email: user.Email,
    role: String(user.Role || 'User'),
    authProvider: user.AuthProvider || 'Email',
    emailVerified: Boolean(user.EmailVerified),
    isActive: Boolean(user.IsActive),
    referralCode: user.ReferralCode || '',
    lastLoginAt: user.LastLoginAt,
    lastLoginDeviceId: user.LastLoginDeviceId,
    lastLoginDeviceInfo: user.LastLoginDeviceInfo,
    phoneModel,
    phoneOsVersion: phone.phoneOsVersion,
    createdAt: user.CreatedAt,
    updatedAt: user.UpdatedAt,
    googleLinked: Boolean(user.GoogleSubjectId),
    profilePictureUrl,
    lastGlucoseValue: lastReading?.value ?? null,
    lastReadingAt: lastReading?.measuredAt ?? null,
    prevGlucoseValue: prevReading?.value ?? null,
    sensorCount: sensors.length,
    activeSensorCount: sensors.filter((s) => s.isActive).length,
    recentReadings,
    devices,
    sensors,
    profile: {
      phoneNumber: profile.PhoneNumber || null,
      dateOfBirth: profile.DateOfBirth || null,
      gender: profile.Gender || null,
      preferredGlucoseUnit: profile.PreferredGlucoseUnit || 'mg/dL',
      language: profile.Language || 'English',
      theme: profile.Theme || 'System',
      profileCompleted: Boolean(profile.ProfileCompleted),
      targetLow: Number(profile.TargetLow ?? 80),
      targetHigh: Number(profile.TargetHigh ?? 130),
      urgentLowThreshold: Number(profile.UrgentLowThreshold ?? 55),
      urgentHighThreshold: Number(profile.UrgentHighThreshold ?? 250),
      bedTime: profile.BedTime || '22:00',
      wakeTime: profile.WakeTime || '07:00',
      nightLowThreshold: Number(profile.NightLowThreshold ?? 70),
      nightHighThreshold: Number(profile.NightHighThreshold ?? 160),
      nightAlertsEnabled: Boolean(profile.NightAlertsEnabled ?? true),
      pushNotificationsEnabled: Boolean(profile.PushNotificationsEnabled ?? true),
      criticalGlucoseAlertsEnabled: Boolean(
        profile.CriticalGlucoseAlertsEnabled ?? true,
      ),
    },
    ...(await resetCooldownForUser(id)),
  };
}

async function createUser(body) {
  await ensureAuthTables();
  const email = String(body.email || '').trim().toLowerCase();
  const fullName = String(body.fullName || '').trim();
  const password = String(body.password || '');
  const role = normalizeRole(body.role);

  if (!email || !fullName || !password) {
    throw new HttpError(400, 'fullName, email, and password are required.');
  }
  if (password.length < 8 || password.length > 128) {
    throw new HttpError(400, 'Password must be 8–128 characters.');
  }

  const passwordHash = await hashPassword(password);

  // Existing email → promote / update instead of creating a duplicate.
  const existing = await query(
    'SELECT Id, Role, Email FROM Users WHERE Email=? LIMIT 1',
    [email],
  );
  if (existing.length) {
    const userId = existing[0].Id;
    const previousRole = normalizeRole(existing[0].Role || 'User');
    await query(
      `UPDATE Users
       SET FullName=?, Email=?, PasswordHash=?, Role=?,
           EmailVerified=1, IsActive=1, AuthProvider='Email',
           AccessToken=NULL, TokenVersion=TokenVersion+1,
           UpdatedAt=UTC_TIMESTAMP()
       WHERE Id=?`,
      [fullName, email, passwordHash, role, userId],
    );
    return {
      success: true,
      updated: true,
      message:
        previousRole === role
          ? `${role} account updated (name, email, password).`
          : `Existing ${previousRole} promoted to ${role}. Name, email, and password updated.`,
      user: await getUser(userId),
    };
  }

  const result = await query(
    `INSERT INTO Users(
       FullName,Email,PasswordHash,AuthProvider,EmailVerified,IsActive,Role,
       ReferralCode,TokenVersion,LastLoginAt,CreatedAt
     ) VALUES(?,?,?,'Email',1,1,?,?,0,NULL,UTC_TIMESTAMP())`,
    [fullName, email, passwordHash, role, makeReferralCode()],
  );
  const userId = result.insertId;

  await query(
    `INSERT INTO PatientProfile(
       UserId,PreferredGlucoseUnit,Language,Theme,ProfileCompleted,CreatedAt
     ) VALUES(?,'mg/dL','English','System',0,UTC_TIMESTAMP())`,
    [userId],
  );

  return {
    success: true,
    created: true,
    message: `${role} account created.`,
    user: await getUser(userId),
  };
}

async function resetPassword(userId) {
  await ensureAuthTables();
  const id = Number(userId);
  if (!Number.isFinite(id)) throw new HttpError(400, 'Invalid user id.');

  const users = await query(
    'SELECT Id, Email, FullName, IsActive FROM Users WHERE Id=? LIMIT 1',
    [id],
  );
  if (!users.length) throw new HttpError(404, 'User not found.');
  if (!users[0].IsActive) {
    throw new HttpError(400, 'Cannot reset password for an inactive account.');
  }
  if (!String(users[0].Email || '').trim()) {
    throw new HttpError(400, 'This user has no registered email.');
  }

  const cooldown = await resetCooldownForUser(id);
  if (cooldown.resetCooldownSeconds > 0) {
    const waitMin = Math.max(1, Math.ceil(cooldown.resetCooldownSeconds / 60));
    throw new HttpError(
      429,
      `${RESET_COOLDOWN_REASON} Try again in ${waitMin} minute${waitMin === 1 ? '' : 's'}.`,
      {
        code: 'RESET_COOLDOWN',
        retryAfterSeconds: cooldown.resetCooldownSeconds,
        resetCooldownUntil: cooldown.resetCooldownUntil,
        resetDisabledReason: RESET_COOLDOWN_REASON,
      },
    );
  }

  const authService = require('./auth.service');
  const result = await authService.issuePasswordResetLink(users[0]);
  if (!result.sent) {
    await query(
      'UPDATE PasswordResetRequests SET IsUsed=1, UsedAt=UTC_TIMESTAMP() WHERE UserId=? AND IsUsed=0',
      [id],
    );
    throw new HttpError(
      502,
      'Reset email could not be sent. Check mail settings and try again.',
    );
  }

  const nextCooldown = cooldownFromSeconds(RESET_COOLDOWN_MINUTES * 60);
  return {
    success: true,
    email: result.email,
    expiresInMinutes: result.expiresInMinutes,
    resetCooldownUntil: nextCooldown.resetCooldownUntil,
    resetCooldownSeconds: nextCooldown.resetCooldownSeconds || RESET_COOLDOWN_MINUTES * 60,
    resetDisabledReason: RESET_COOLDOWN_REASON,
    message: `Password reset link sent to ${result.email}. The link expires in ${result.expiresInMinutes} minutes.`,
  };
}

async function updateUserRole(userId, body, actorUserId) {
  await ensureAuthTables();
  const id = Number(userId);
  if (!Number.isFinite(id)) throw new HttpError(400, 'Invalid user id.');

  const role = normalizeRole(body.role);
  const actorId = Number(actorUserId);

  if (Number.isFinite(actorId) && actorId === id) {
    throw new HttpError(400, 'You cannot change your own role.');
  }

  const users = await query(
    'SELECT Id, FullName, Email, Role, IsActive FROM Users WHERE Id=? LIMIT 1',
    [id],
  );
  if (!users.length) throw new HttpError(404, 'User not found.');

  const current = normalizeRole(users[0].Role || 'User');
  if (current === role) {
    return {
      success: true,
      message: `Role is already ${role}.`,
      user: await getUser(id),
    };
  }

  // Keep at least one admin in the system.
  if (current === 'Admin' && role === 'User') {
    const [adminCount] = await query(
      `SELECT COUNT(*) AS total
       FROM Users
       WHERE LOWER(COALESCE(Role,'User'))='admin' AND IsActive=1`,
    );
    if (Number(adminCount?.total || 0) <= 1) {
      throw new HttpError(400, 'Cannot demote the last active admin.');
    }
  }

  await query(
    `UPDATE Users
     SET Role=?, AccessToken=NULL, TokenVersion=TokenVersion+1,
         UpdatedAt=UTC_TIMESTAMP()
     WHERE Id=?`,
    [role, id],
  );

  return {
    success: true,
    message: `Role changed from ${current} to ${role}. User must sign in again.`,
    user: await getUser(id),
  };
}

const SENSOR_LIFE_DAYS = 14;

/** Distinct local calendar days (UTC+5) that this sensor actually sent readings. */
async function readingDaysBySensorId(sensorIds) {
  const ids = [...new Set(sensorIds.map((id) => Number(id)).filter((id) => id > 0))];
  const days = new Map();
  if (!ids.length) return days;
  const rows = await query(
    `SELECT SensorId AS sensorId,
            COUNT(DISTINCT DATE(DATE_ADD(MeasurementTime, INTERVAL 5 HOUR))) AS readingDays
     FROM GlucoseMeasurements
     WHERE SensorId IN (${ids.map(() => '?').join(',')})
     GROUP BY SensorId`,
    ids,
  );
  for (const row of rows) {
    days.set(Number(row.sensorId), Number(row.readingDays) || 0);
  }
  return days;
}

async function listSensors({ q = '', page = 1, pageSize = 20 } = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = Math.min(300, Math.max(1, Number(pageSize) || 20));
  const offset = (safePage - 1) * safeSize;
  const term = String(q || '').trim();
  const like = `%${term}%`;
  const where = term
    ? 'WHERE s.SensorIdentifier LIKE ? OR u.Email LIKE ? OR u.FullName LIKE ?'
    : '';
  const params = term ? [like, like, like] : [];

  // Sensors has no CreatedAt — do not select it (that was returning empty lists).
  const countRows = await query(
    `SELECT COUNT(*) AS total
     FROM Sensors s
     LEFT JOIN Users u ON u.Id = s.UserId
     ${where}`,
    params,
  );
  const total = Number(countRows[0]?.total || 0);

  let rows;
  try {
    // Prefer latest glucose value per sensor when GlucoseMeasurements exists.
    rows = await query(
      `SELECT
         s.Id AS id,
         s.UserId AS userId,
         u.FullName AS userName,
         u.Email AS userEmail,
         s.SensorIdentifier AS sensorIdentifier,
         s.Status AS status,
         s.IsActive AS isActive,
         s.StartedAt AS startedAt,
         s.ActivatedAt AS activatedAt,
         s.ExpiresAt AS expiresAt,
         s.LastReadingAt AS lastReadingAt,
         s.DeviceId AS deviceId,
         g.GlucoseValue AS lastGlucoseValue,
         g.MeasurementTime AS lastGlucoseAt
       FROM Sensors s
       LEFT JOIN Users u ON u.Id = s.UserId
       LEFT JOIN GlucoseMeasurements g
         ON g.SensorId = s.Id
        AND g.MeasurementTime = (
          SELECT MAX(g2.MeasurementTime)
          FROM GlucoseMeasurements g2
          WHERE g2.SensorId = s.Id
        )
       ${where}
       ORDER BY s.IsActive DESC, s.Id DESC
       LIMIT ? OFFSET ?`,
      [...params, safeSize, offset],
    );
  } catch (err) {
    console.warn(
      '[ADMIN] listSensors glucose join failed, falling back:',
      err?.message || err,
    );
    rows = await query(
      `SELECT
         s.Id AS id,
         s.UserId AS userId,
         u.FullName AS userName,
         u.Email AS userEmail,
         s.SensorIdentifier AS sensorIdentifier,
         s.Status AS status,
         s.IsActive AS isActive,
         s.StartedAt AS startedAt,
         s.ActivatedAt AS activatedAt,
         s.ExpiresAt AS expiresAt,
         s.LastReadingAt AS lastReadingAt,
         s.DeviceId AS deviceId
       FROM Sensors s
       LEFT JOIN Users u ON u.Id = s.UserId
       ${where}
       ORDER BY s.IsActive DESC, s.Id DESC
       LIMIT ? OFFSET ?`,
      [...params, safeSize, offset],
    );
  }

  let readingDays = null;
  try {
    readingDays = await readingDaysBySensorId(rows.map((r) => r.id));
  } catch (err) {
    console.warn(
      '[ADMIN] listSensors reading-day count failed:',
      err?.message || err,
    );
  }

  return {
    items: rows.map((r) => {
      const days = readingDays
        ? readingDays.get(Number(r.id)) || 0
        : null;
      const sessionLabel =
        days == null
          ? null
          : `${Math.min(SENSOR_LIFE_DAYS, Math.max(0, days))}/${SENSOR_LIFE_DAYS}`;
      const lastGlucoseValue =
        r.lastGlucoseValue == null ? null : Math.round(Number(r.lastGlucoseValue));
      return {
        id: r.id,
        userId: r.userId,
        userName: r.userName || null,
        userEmail: r.userEmail || null,
        sensorIdentifier: r.sensorIdentifier || null,
        status: r.status || null,
        isActive: Boolean(r.isActive),
        startedAt: r.startedAt || r.activatedAt || null,
        expiresAt: r.expiresAt || null,
        lastReadingAt: r.lastGlucoseAt || r.lastReadingAt || null,
        lastGlucoseValue,
        deviceId: r.deviceId || null,
        readingDays: days,
        sessionLabel,
      };
    }),
    page: safePage,
    pageSize: safeSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / safeSize) || 1),
  };
}

async function listDevices({ q = '', page = 1, pageSize = 20 } = {}) {
  await syncDeviceExpiry();
  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const offset = (safePage - 1) * safeSize;
  const term = String(q || '').trim();
  const like = `%${term}%`;
  const where = term
    ? `WHERE d.DeviceName LIKE ? OR d.SerialNumber LIKE ? OR d.DeviceModel LIKE ?
         OR u.Email LIKE ? OR u.FullName LIKE ?`
    : '';
  const params = term ? [like, like, like, like, like] : [];

  try {
    const countRows = await query(
      `SELECT COUNT(*) AS total
       FROM CGMDevices d
       LEFT JOIN Users u ON u.Id = d.UserId
       ${where}`,
      params,
    );
    const total = Number(countRows[0]?.total || 0);
    const rows = await query(
      `SELECT
         d.Id AS id,
         d.UserId AS userId,
         u.FullName AS userName,
         u.Email AS userEmail,
         d.DeviceName AS deviceName,
         d.DeviceModel AS deviceModel,
         d.SerialNumber AS serialNumber,
         d.ConnectionStatus AS connectionStatus,
         d.IsActive AS isActive,
         d.LastConnectedAt AS lastConnectedAt,
         d.CreatedAt AS createdAt
       FROM CGMDevices d
       LEFT JOIN Users u ON u.Id = d.UserId
       ${where}
       ORDER BY d.IsActive DESC, d.Id DESC
       LIMIT ? OFFSET ?`,
      [...params, safeSize, offset],
    );
    return {
      items: rows.map((r) => ({
        id: r.id,
        userId: r.userId,
        userName: r.userName || null,
        userEmail: r.userEmail || null,
        deviceName: r.deviceName || null,
        deviceModel: r.deviceModel || null,
        serialNumber: r.serialNumber || null,
        connectionStatus: r.connectionStatus || null,
        isActive: Boolean(r.isActive),
        lastConnectedAt: r.lastConnectedAt,
        createdAt: r.createdAt,
      })),
      page: safePage,
      pageSize: safeSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeSize)),
    };
  } catch {
    return { items: [], page: safePage, pageSize: safeSize, total: 0, totalPages: 1 };
  }
}

async function listRecentGlucose({
  page = 1,
  pageSize = 25,
  userId,
  sensorId,
  q = '',
  date,
  dateFrom,
  dateTo,
} = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = Math.min(300, Math.max(1, Number(pageSize) || 25));
  const offset = (safePage - 1) * safeSize;

  const where = [];
  const params = [];
  let joinSensors = false;

  const sid = Number(sensorId);
  if (Number.isFinite(sid) && sid > 0) {
    joinSensors = true;
    where.push('g.SensorId = ?');
    params.push(sid);
  }

  const term = String(q || '').trim();
  if (term) {
    joinSensors = true;
    const like = `%${term}%`;
    const numeric = Number(term);
    if (Number.isFinite(numeric) && numeric > 0 && String(Math.trunc(numeric)) === term) {
      where.push(
        `(g.UserId = ? OR g.SensorId = ? OR u.FullName LIKE ? OR u.Email LIKE ? OR CAST(g.SensorId AS CHAR) LIKE ? OR s.SensorIdentifier LIKE ?)`,
      );
      params.push(numeric, numeric, like, like, like, like);
    } else {
      where.push(
        `(CAST(g.UserId AS CHAR) LIKE ? OR u.FullName LIKE ? OR u.Email LIKE ? OR CAST(g.SensorId AS CHAR) LIKE ? OR s.SensorIdentifier LIKE ?)`,
      );
      params.push(like, like, like, like, like);
    }
  } else if (!(Number.isFinite(sid) && sid > 0)) {
    const uid = Number(userId);
    if (Number.isFinite(uid) && uid > 0) {
      where.push('g.UserId = ?');
      params.push(uid);
    }
  }

  // Single calendar day filter (YYYY-MM-DD) → [day 00:00, next day 00:00)
  const day = String(date || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    where.push('g.MeasurementTime >= ? AND g.MeasurementTime < DATE_ADD(?, INTERVAL 1 DAY)');
    params.push(`${day} 00:00:00`, `${day} 00:00:00`);
  } else {
    const from = String(dateFrom || '').trim();
    const to = String(dateTo || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(from)) {
      where.push('g.MeasurementTime >= ?');
      params.push(`${from} 00:00:00`);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      where.push('g.MeasurementTime < DATE_ADD(?, INTERVAL 1 DAY)');
      params.push(`${to} 00:00:00`);
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sensorJoin = joinSensors
    ? 'LEFT JOIN Sensors s ON s.Id = g.SensorId'
    : '';

  // GlucoseMeasurements typically keys on (SensorId, MeasurementTime) — no Id column.
  try {
    let total;
    if (where.length) {
      const countFrom = term
        ? `FROM GlucoseMeasurements g
         LEFT JOIN Users u ON u.Id = g.UserId
         ${sensorJoin}`
        : 'FROM GlucoseMeasurements g';
      const countRows = await query(
        `SELECT COUNT(*) AS total
         ${countFrom}
         ${whereSql}`,
        params,
      );
      total = Number(countRows[0]?.total || 0);
    } else {
      // Unfiltered table can be huge — avoid full COUNT; soft-total from page fill.
      total = null;
    }

    const rows = await query(
      `SELECT
         g.UserId AS userId,
         u.FullName AS userName,
         u.Email AS userEmail,
         g.SensorId AS sensorId,
         ${joinSensors ? 's.SensorIdentifier AS sensorIdentifier,' : ''}
         g.GlucoseValue AS glucoseValue,
         g.MeasurementTime AS measurementTime,
         g.ReceivedAt AS receivedAt,
         g.Source AS source
       FROM GlucoseMeasurements g
       LEFT JOIN Users u ON u.Id = g.UserId
       ${sensorJoin}
       ${whereSql}
       ORDER BY g.MeasurementTime DESC
       LIMIT ? OFFSET ?`,
      [...params, safeSize, offset],
    );

    if (total == null) {
      total =
        rows.length < safeSize
          ? offset + rows.length
          : offset + rows.length + safeSize;
    }

    return {
      items: rows.map((r, i) => ({
        id: `${r.sensorId || 's'}-${r.measurementTime || i}-${r.userId || 0}`,
        userId: r.userId,
        userName: r.userName || null,
        userEmail: r.userEmail || null,
        sensorId: r.sensorId,
        sensorIdentifier: r.sensorIdentifier || null,
        glucoseValue:
          r.glucoseValue == null ? null : Math.round(Number(r.glucoseValue)),
        measurementTime: r.measurementTime,
        receivedAt: r.receivedAt || null,
        source: r.source || null,
      })),
      page: safePage,
      pageSize: safeSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeSize) || 1),
      filters: {
        q: term || null,
        date: /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null,
      },
    };
  } catch (err) {
    console.error('[ADMIN] listRecentGlucose failed:', err?.message || err);
    throw err;
  }
}

async function listActivityLogs(opts = {}) {
  return activityService.listActivityLogs(opts);
}

async function listSensorGlucoseSeries({ userId, sensorId } = {}) {
  const uid = Number(userId);
  const sid = Number(sensorId);
  if (!Number.isFinite(uid) || uid <= 0) throw new HttpError(400, 'Invalid user id.');
  if (!Number.isFinite(sid) || sid <= 0) throw new HttpError(400, 'Invalid sensor id.');

  const owned = await query(
    `SELECT Id
     FROM Sensors
     WHERE Id=?
       AND (UserId=? OR DeviceId IN (SELECT Id FROM CGMDevices WHERE UserId=?))
     LIMIT 1`,
    [sid, uid, uid],
  );
  if (!owned.length) throw new HttpError(404, 'Sensor not found for this user.');

  const rows = await query(
    `SELECT GlucoseValue AS glucoseValue, MeasurementTime AS measurementTime
     FROM GlucoseMeasurements
     WHERE SensorId=?
     ORDER BY MeasurementTime ASC`,
    [sid],
  );

  return {
    sensorId: sid,
    userId: uid,
    items: (rows || [])
      .map((row) => ({
        glucoseValue:
          row.glucoseValue == null ? null : Math.round(Number(row.glucoseValue)),
        measurementTime: row.measurementTime || null,
      }))
      .filter((row) => row.glucoseValue != null && row.measurementTime),
  };
}

async function updateUserProfile(userId, body) {
  const id = Number(userId);
  if (!Number.isFinite(id)) throw new HttpError(400, 'Invalid user id.');
  const users = await query('SELECT Id FROM Users WHERE Id=? LIMIT 1', [id]);
  if (!users.length) throw new HttpError(404, 'User not found.');
  await profileService.updateProfile(id, body || {}, { requireActive: false });
  return { user: await getUser(id) };
}

module.exports = {
  stats,
  listUsers,
  getUser,
  createUser,
  resetPassword,
  updateUserRole,
  updateUserProfile,
  listSensors,
  listDevices,
  listRecentGlucose,
  listSensorGlucoseSeries,
  listActivityLogs,
};
