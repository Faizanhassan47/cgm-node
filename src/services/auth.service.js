'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const {
  signAccessToken,
  signRefreshToken,
  signPasswordResetToken,
  verifyToken,
  verifyPasswordResetToken,
  jwtOptions,
  PASSWORD_RESET_MINUTES,
} = require('../middlewares/auth');
const {
  hashPassword,
  verifyPassword,
  makeOtp,
  makeReferralCode,
  makeToken,
} = require('../utils/crypto');
const {
  sendVerificationOtp,
  sendPasswordResetOtp,
  sendPasswordResetLink,
  buildPasswordResetUrl,
  sendWelcomeEmail,
} = require('../utils/mail');
const storage = require('./storage.service');
const { ensureAuthTables } = require('../utils/ensure-auth-tables');
const { recordActivitySafe } = require('./activity.service');

function logAuthActivity(user, action, summary, extra = {}) {
  if (!user?.Id) return;
  recordActivitySafe({
    userId: user.Id,
    actorEmail: user.Email || null,
    actorName: user.FullName || null,
    category: 'auth',
    action,
    summary,
    method: 'POST',
    path: extra.path || null,
    statusCode: 200,
    details: extra.details || null,
  });
}

/**
 * Active / warming sensor session for login payload so the app can route to
 * the 2h cooldown screen (or Home) without a second Sensors API call.
 * Failures are non-fatal — auth still succeeds.
 */
async function loadSensorCooldownForUser(userId) {
  try {
    const sensorSessions = require('./sensor-sessions.service');
    const session = await sensorSessions.currentSession(userId);
    if (!session) {
      return {
        sensorSession: null,
        sensorCooldown: {
          inCooldown: false,
          status: null,
          activatedAt: null,
          warmupEndsAt: null,
          remainingSeconds: 0,
        },
      };
    }
    const status = String(session.status || '').toLowerCase();
    const remaining = Math.max(0, Number(session.remainingSeconds) || 0);
    const inCooldown = status === 'warming_up' && remaining > 0;
    return {
      sensorSession: session,
      sensorCooldown: {
        inCooldown,
        status: session.status || null,
        sensorId: session.sensorId || null,
        activatedAt: session.activatedAt || session.startedAt || null,
        warmupEndsAt: session.warmupEndsAt || null,
        remainingSeconds: remaining,
      },
    };
  } catch (_) {
    return {
      sensorSession: null,
      sensorCooldown: {
        inCooldown: false,
        status: null,
        activatedAt: null,
        warmupEndsAt: null,
        remainingSeconds: 0,
      },
    };
  }
}

async function authResponse(user, deviceId) {
  const profiles = await query(
    `SELECT ProfileCompleted, PreferredGlucoseUnit, ProfilePictureUrl,
            TargetLow, TargetHigh, UrgentLowThreshold, UrgentHighThreshold,
            CriticalGlucoseAlertsEnabled, PushNotificationsEnabled
     FROM PatientProfile WHERE UserId=? LIMIT 1`,
    [user.Id],
  );
  const profile = profiles[0] || {};
  const customKey =
    storage.uploadedAvatarKey(profile.ProfilePictureUrl) ||
    storage.uploadedAvatarKey(user.ProfilePictureUrl);
  let profilePictureUrl = null;
  if (!customKey) {
    for (const candidate of [profile.ProfilePictureUrl, user.ProfilePictureUrl]) {
      const url = String(candidate || '').trim();
      if (url.startsWith('https://') || url.startsWith('http://')) {
        profilePictureUrl = url;
        break;
      }
    }
  }
  const accessToken = signAccessToken(user, deviceId);
  const refreshToken = signRefreshToken(user, deviceId);
  await ensureAuthTables();
  await query('UPDATE Users SET AccessToken=? WHERE Id=?', [accessToken, user.Id]);
  const { sensorSession, sensorCooldown } = await loadSensorCooldownForUser(user.Id);
  const glucoseThresholds = {
    targetLow: Number(profile.TargetLow ?? 80),
    targetHigh: Number(profile.TargetHigh ?? 130),
    urgentLowThreshold: Number(profile.UrgentLowThreshold ?? 55),
    urgentHighThreshold: Number(profile.UrgentHighThreshold ?? 250),
    criticalGlucoseAlertsEnabled: Boolean(
      profile.CriticalGlucoseAlertsEnabled ?? true,
    ),
    pushNotificationsEnabled: Boolean(
      profile.PushNotificationsEnabled ?? true,
    ),
  };
  return {
    success: true,
    message: 'Authentication successful.',
    accessToken,
    refreshToken,
    expiresAt: new Date(Date.now() + jwtOptions().accessMinutes * 60_000),
    user: {
      id: user.Id,
      fullName: user.FullName,
      email: user.Email,
      role: String(user.Role || 'User'),
      authProvider: user.AuthProvider,
      hasPassword: Boolean(user.PasswordHash),
      emailVerified: Boolean(user.EmailVerified),
      isActive: Boolean(user.IsActive),
      profileCompleted: Boolean(profile.ProfileCompleted),
      preferredGlucoseUnit: profile.PreferredGlucoseUnit || 'mg/dL',
      referralCode: user.ReferralCode,
      profilePictureUrl,
      hasProfilePicture: Boolean(customKey || profilePictureUrl),
      hasCustomProfilePicture: Boolean(customKey),
      // Also nested on user for MeStore parity.
      ...glucoseThresholds,
    },
    // Flutter: route to cooldown vs Home; also persist for offline reopen.
    sensorSession,
    sensorCooldown,
    // Flutter: offline local glucose alerts without waiting for Profile API.
    glucoseThresholds,
  };
}

async function findUserByEmail(email) {
  const rows = await query('SELECT * FROM Users WHERE Email=? LIMIT 1', [email]);
  return rows[0] || null;
}

async function findUserById(id) {
  const rows = await query('SELECT * FROM Users WHERE Id=? LIMIT 1', [id]);
  return rows[0] || null;
}

/**
 * Soft-deleted accounts keep the same email row (IsActive=0).
 * Reactivate in place so re-register / Google sign-in never hits duplicate email.
 */
async function reactivateUser(
  userId,
  {
    fullName,
    passwordHash,
    authProvider,
    googleSubjectId,
    deviceId,
    deviceInfo,
    profilePictureUrl,
    phoneNumber,
    dateOfBirth,
    gender,
    preferredGlucoseUnit,
  } = {},
) {
  await ensureAuthTables();
  const sets = [
    'IsActive=1',
    'EmailVerified=1',
    'AccessToken=NULL',
    'TokenVersion=TokenVersion+1',
    'LastLoginAt=UTC_TIMESTAMP()',
    'UpdatedAt=UTC_TIMESTAMP()',
  ];
  const params = [];
  if (fullName != null && String(fullName).trim()) {
    sets.push('FullName=?');
    params.push(String(fullName).trim());
  }
  if (passwordHash != null) {
    sets.push('PasswordHash=?');
    params.push(passwordHash);
  }
  if (authProvider) {
    sets.push('AuthProvider=?');
    params.push(authProvider);
  }
  if (googleSubjectId != null) {
    sets.push('GoogleSubjectId=?');
    params.push(googleSubjectId);
  }
  if (deviceId !== undefined) {
    sets.push('LastLoginDeviceId=?');
    params.push(deviceId || null);
  }
  if (deviceInfo !== undefined) {
    sets.push('LastLoginDeviceInfo=?');
    params.push(deviceInfo || null);
  }
  if (profilePictureUrl) {
    sets.push('ProfilePictureUrl=COALESCE(ProfilePictureUrl, ?)');
    params.push(profilePictureUrl);
  }
  params.push(userId);
  await query(`UPDATE Users SET ${sets.join(', ')} WHERE Id=?`, params);

  const profiles = await query(
    'SELECT UserId FROM PatientProfile WHERE UserId=? LIMIT 1',
    [userId],
  );
  if (!profiles.length) {
    await query(
      `INSERT INTO PatientProfile(
        UserId,PhoneNumber,DateOfBirth,Gender,PreferredGlucoseUnit,Language,Theme,ProfileCompleted,CreatedAt
      ) VALUES(?,?,?,?,?, 'English','System',0,UTC_TIMESTAMP())`,
      [
        userId,
        phoneNumber || null,
        dateOfBirth || null,
        gender || null,
        preferredGlucoseUnit || 'mg/dL',
      ],
    );
  } else if (
    phoneNumber != null ||
    dateOfBirth != null ||
    gender != null ||
    preferredGlucoseUnit != null
  ) {
    await query(
      `UPDATE PatientProfile SET
         PhoneNumber=COALESCE(?, PhoneNumber),
         DateOfBirth=COALESCE(?, DateOfBirth),
         Gender=COALESCE(?, Gender),
         PreferredGlucoseUnit=COALESCE(?, PreferredGlucoseUnit)
       WHERE UserId=?`,
      [
        phoneNumber || null,
        dateOfBirth || null,
        gender || null,
        preferredGlucoseUnit || null,
        userId,
      ],
    );
  }

  try {
    require('../middlewares/auth').invalidateActiveUserCache(userId);
  } catch (_) {
    /* ignore */
  }
  return findUserById(userId);
}

/** True when the request comes from the Flutter mobile app. */
function isMobileAppClient(body) {
  const info = String(body?.deviceInfo || '').toLowerCase();
  return (
    info.includes('flutter') ||
    info.includes('circle flutter') ||
    info.includes('mobile')
  );
}

/**
 * Users.Role for new accounts. Mobile app signups always get "User".
 * Clients cannot self-assign Admin.
 */
function resolveSignupRole(body) {
  if (isMobileAppClient(body)) return 'User';
  // Patient auth signup path also defaults to User (Admin is set manually).
  return 'User';
}

function logOtp(kind, email, otp) {
  // Always log locally so OTP still works if SMTP is down.
  console.log(`[AUTH] ${kind} OTP for ${email}: ${otp}`);
}

/** Welcome after account is actually created (verify-email / Google signup). */
async function deliverWelcomeEmail(fullName, email) {
  const to = String(email || '').trim().toLowerCase();
  if (!to) return false;
  try {
    // Await SMTP like verification OTP — fire-and-forget was dropped on Hostinger.
    const sent = await sendWelcomeEmail(fullName, to);
    if (!sent) {
      console.warn(
        `[AUTH] Welcome email was not delivered to ${to} (check SMTP_* env).`,
      );
    }
    return sent;
  } catch (err) {
    console.error(
      `[AUTH] Welcome email error for ${to}:`,
      err && err.message ? err.message : err,
    );
    return false;
  }
}

async function upsertPendingSignup(params) {
  const email = params.email;
  const otp = makeOtp();
  const token = makeToken();
  await query(
    'UPDATE PendingEmailSignups SET IsUsed=1, UsedAt=UTC_TIMESTAMP() WHERE Email=? AND IsUsed=0',
    [email],
  );
  await query(
    `INSERT INTO PendingEmailSignups(
      Email,FullName,PasswordHash,PhoneNumber,DateOfBirth,Gender,PreferredGlucoseUnit,
      Token,OtpCode,ExpiresAt,IsUsed,CreatedAt
    ) VALUES(?,?,?,?,?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 MINUTE),0,UTC_TIMESTAMP())`,
    [
      email,
      params.fullName.trim(),
      params.passwordHash,
      params.phoneNumber || null,
      params.dateOfBirth || null,
      params.gender || null,
      params.preferredGlucoseUnit || 'mg/dL',
      token,
      otp,
    ],
  );
  logOtp('email-verify', email, otp);
  // Await so node --watch / process exit cannot kill the SMTP send mid-flight.
  const sent = await sendVerificationOtp(params.fullName.trim(), email, otp);
  if (!sent) {
    console.warn(
      `[AUTH] Verification email was not delivered to ${email}. OTP is still valid (see log above).`,
    );
  }
  return otp;
}

async function register(body) {
  const email = String(body.email || '').trim().toLowerCase();
  const fullName = String(body.fullName || '').trim();
  const password = String(body.password || '');
  if (!email || !fullName || !password) {
    throw new HttpError(400, 'fullName, email, and password are required.');
  }

  const existing = await findUserByEmail(email);
  if (existing) {
    if (existing.IsActive) {
      if (existing.EmailVerified || existing.AuthProvider !== 'Email') {
        throw new HttpError(
          400,
          'An account with this email already exists. Please log in instead.',
        );
      }
      // Unverified incomplete signup — replace and start over.
      await query('DELETE FROM PatientProfile WHERE UserId=?', [existing.Id]);
      await query('DELETE FROM Users WHERE Id=?', [existing.Id]);
    }
    // Inactive (soft-deleted): keep the row; OTP verify will reactivate it.
  }

  await upsertPendingSignup({
    email,
    fullName,
    passwordHash: await hashPassword(password),
    phoneNumber: body.phoneNumber,
    dateOfBirth: body.dateOfBirth,
    gender: body.gender,
    preferredGlucoseUnit: body.preferredGlucoseUnit || 'mg/dL',
  });

  return {
    success: true,
    requiresEmailVerification: true,
    email,
    reactivating: Boolean(existing && !existing.IsActive),
    message: existing && !existing.IsActive
      ? 'Enter the 6-digit code we sent to your email to reactivate your account.'
      : 'Enter the 6-digit code we sent to your email to finish creating your account.',
  };
}

async function verifyEmail(body) {
  const email = String(body.email || '').trim().toLowerCase();
  const code = String(body.code || '').trim();
  if (!email || !code) throw new HttpError(400, 'email and code are required.');

  const pendingRows = await query(
    `SELECT Id,FullName,PasswordHash,PhoneNumber,DateOfBirth,Gender,PreferredGlucoseUnit
     FROM PendingEmailSignups
     WHERE Email=? AND OtpCode=? AND IsUsed=0 AND ExpiresAt>UTC_TIMESTAMP()
     ORDER BY CreatedAt DESC LIMIT 1`,
    [email, code],
  );

  if (pendingRows.length) {
    const pending = pendingRows[0];
    const clash = await findUserByEmail(email);
    let user;

    if (clash && !clash.IsActive) {
      // Soft-deleted account → reactivate same row (no duplicate email insert).
      user = await reactivateUser(clash.Id, {
        fullName: String(pending.FullName || '').trim(),
        passwordHash: pending.PasswordHash,
        authProvider: 'Email',
        deviceInfo: body.deviceInfo || null,
        phoneNumber: pending.PhoneNumber || null,
        dateOfBirth: pending.DateOfBirth || null,
        gender: pending.Gender || null,
        preferredGlucoseUnit: pending.PreferredGlucoseUnit || 'mg/dL',
      });
      await query(
        'UPDATE PendingEmailSignups SET IsUsed=1, UsedAt=UTC_TIMESTAMP() WHERE Id=?',
        [pending.Id],
      );
      logAuthActivity(user, 'register', 'Reactivated account', {
        path: '/api/Auth/verify-email',
      });
      await deliverWelcomeEmail(user.FullName || pending.FullName, email);
      return authResponse(user);
    }

    if (clash) {
      if (clash.EmailVerified || clash.AuthProvider !== 'Email') {
        throw new HttpError(
          400,
          'An account with this email already exists. Please log in instead.',
        );
      }
      await query('DELETE FROM PatientProfile WHERE UserId=?', [clash.Id]);
      await query('DELETE FROM Users WHERE Id=?', [clash.Id]);
    }

    await ensureAuthTables();
    const role = resolveSignupRole(body);
    const deviceInfo = body.deviceInfo || null;
    const result = await query(
      `INSERT INTO Users(FullName,Email,PasswordHash,AuthProvider,EmailVerified,IsActive,Role,ReferralCode,TokenVersion,LastLoginAt,LastLoginDeviceInfo,CreatedAt)
       VALUES(?,?,?,'Email',1,1,?,?,0,UTC_TIMESTAMP(),?,UTC_TIMESTAMP())`,
      [
        String(pending.FullName || '').trim(),
        email,
        pending.PasswordHash,
        role,
        makeReferralCode(),
        deviceInfo,
      ],
    );
    const userId = result.insertId;
    await query(
      `INSERT INTO PatientProfile(
        UserId,PhoneNumber,DateOfBirth,Gender,PreferredGlucoseUnit,Language,Theme,ProfileCompleted,CreatedAt
      ) VALUES(?,?,?,?,?, 'English','System',0,UTC_TIMESTAMP())`,
      [
        userId,
        pending.PhoneNumber || null,
        pending.DateOfBirth || null,
        pending.Gender || null,
        pending.PreferredGlucoseUnit || 'mg/dL',
      ],
    );
    await query(
      'UPDATE PendingEmailSignups SET IsUsed=1, UsedAt=UTC_TIMESTAMP() WHERE Id=?',
      [pending.Id],
    );
    user = await findUserById(userId);
    logAuthActivity(user, 'register', 'Registered a new account', {
      path: '/api/Auth/verify-email',
    });
    await deliverWelcomeEmail(user.FullName || pending.FullName, email);
    return authResponse(user);
  }

  const rows = await query(
    `SELECT Id,UserId FROM EmailVerificationRequests
     WHERE Email=? AND OtpCode=? AND IsUsed=0 AND ExpiresAt>UTC_TIMESTAMP()
     ORDER BY CreatedAt DESC LIMIT 1`,
    [email, code],
  );
  if (!rows.length) throw new HttpError(400, 'Invalid or expired verification code.');

  const user = await findUserById(rows[0].UserId);
  if (!user || !user.IsActive) throw new HttpError(400, 'User not found.');
  await query(
    'UPDATE Users SET EmailVerified=1, LastLoginAt=UTC_TIMESTAMP() WHERE Id=?',
    [user.Id],
  );
  await query(
    'UPDATE EmailVerificationRequests SET IsUsed=1, UsedAt=UTC_TIMESTAMP() WHERE Id=?',
    [rows[0].Id],
  );
  user.EmailVerified = 1;
  logAuthActivity(user, 'verify_email', 'Verified email', {
    path: '/api/Auth/verify-email',
  });
  await deliverWelcomeEmail(user.FullName, email);
  return authResponse(user);
}

async function resendVerification(body) {
  const email = String(body.email || '').trim().toLowerCase();
  const pending = await query(
    `SELECT FullName,PasswordHash,PhoneNumber,DateOfBirth,Gender,PreferredGlucoseUnit
     FROM PendingEmailSignups
     WHERE Email=? AND IsUsed=0 AND ExpiresAt>UTC_TIMESTAMP()
     ORDER BY CreatedAt DESC LIMIT 1`,
    [email],
  );
  if (pending.length) {
    const row = pending[0];
    await upsertPendingSignup({
      email,
      fullName: row.FullName,
      passwordHash: row.PasswordHash,
      phoneNumber: row.PhoneNumber,
      dateOfBirth: row.DateOfBirth,
      gender: row.Gender,
      preferredGlucoseUnit: row.PreferredGlucoseUnit,
    });
  } else {
    const user = await findUserByEmail(email);
    if (user && user.IsActive && !user.EmailVerified) {
      const otp = makeOtp();
      const token = makeToken();
      await query(
        'UPDATE EmailVerificationRequests SET IsUsed=1, UsedAt=UTC_TIMESTAMP() WHERE Email=? AND IsUsed=0',
        [email],
      );
      await query(
        `INSERT INTO EmailVerificationRequests(UserId,Email,Token,OtpCode,ExpiresAt,IsUsed,CreatedAt)
         VALUES(?,?,?,?,DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 MINUTE),0,UTC_TIMESTAMP())`,
        [user.Id, email, token, otp],
      );
      logOtp('email-verify', email, otp);
      const sent = await sendVerificationOtp(user.FullName, email, otp);
      if (!sent) {
        console.warn(
          `[AUTH] Verification email was not delivered to ${email}. OTP is still valid (see log above).`,
        );
      }
    }
  }
  return {
    success: true,
    requiresEmailVerification: true,
    email,
    message: 'If the account exists, a verification code was sent to your email.',
  };
}

async function login(body) {
  await ensureAuthTables();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  let user = await findUserByEmail(email);
  const ok = user && (await verifyPassword(password, user.PasswordHash));
  if (!user || !ok) throw new HttpError(401, 'Invalid email or password.');
  if (!user.IsActive) {
    // Soft-deleted account with correct password → reactivate on login.
    user = await reactivateUser(user.Id, {
      deviceId: body.deviceId || null,
      deviceInfo: body.deviceInfo || null,
    });
    logAuthActivity(user, 'login', 'Reactivated and signed in', {
      path: '/api/Auth/login',
      details: { deviceInfo: body.deviceInfo || null },
    });
    return authResponse(user, body.deviceId);
  }
  if (!user.EmailVerified && user.AuthProvider === 'Email') {
    throw new HttpError(401, 'Please verify your email before signing in.', {
      requiresEmailVerification: true,
      email: user.Email,
    });
  }
  void query(
    'UPDATE Users SET LastLoginAt=UTC_TIMESTAMP(), LastLoginDeviceId=?, LastLoginDeviceInfo=? WHERE Id=?',
    [body.deviceId || null, body.deviceInfo || null, user.Id],
  ).catch(() => undefined);
  logAuthActivity(user, 'login', 'Signed in', {
    path: '/api/Auth/login',
    details: { deviceInfo: body.deviceInfo || null },
  });
  return authResponse(user, body.deviceId);
}

async function refresh(body) {
  try {
    const raw = String(body?.refreshToken || '').trim();
    if (!raw) throw new Error('missing');
    const payload = verifyToken(raw);
    if (payload.token_type !== 'refresh') throw new Error('bad type');
    const user = await findUserById(Number(payload.sub));
    if (!user || !user.IsActive) throw new Error('inactive');
    if (Number(user.TokenVersion) !== Number(payload.token_version)) throw new Error('version');
    // Issues new access JWT, writes Users.AccessToken, returns new refresh JWT.
    return authResponse(user, payload.device_id);
  } catch {
    throw new HttpError(401, 'Invalid or expired refresh token.');
  }
}

/**
 * Current user ("me"). Bearer token must match Users.AccessToken in DB
 * (same contract the Flutter client expects after login / refresh).
 */
async function me(userId, accessTokenRaw) {
  await ensureAuthTables();
  const token = String(accessTokenRaw || '').trim();
  if (!token) {
    throw new HttpError(401, 'Access token missing.');
  }
  const rows = await query(
    'SELECT Id, AccessToken, IsActive FROM Users WHERE Id=? LIMIT 1',
    [userId],
  );
  const row = rows[0];
  if (!row || !row.IsActive) {
    throw new HttpError(401, 'Account is inactive.');
  }
  if (!row.AccessToken || String(row.AccessToken) !== token) {
    throw new HttpError(
      401,
      'Access token is not registered. Please refresh.',
    );
  }
  const profileService = require('./profile.service');
  return profileService.getProfile(userId);
}

async function logoutAll(userId) {
  await ensureAuthTables();
  await query(
    'UPDATE Users SET AccessToken=NULL, TokenVersion=TokenVersion+1 WHERE Id=?',
    [userId],
  );
  try {
    require('../middlewares/auth').invalidateActiveUserCache(userId);
  } catch (_) {
    /* ignore */
  }
  return { message: 'Logged out from all devices.' };
}

async function changePassword(userId, body) {
  const user = await findUserById(userId);
  if (!user) throw new HttpError(404, 'User not found.');

  const newPassword = String(
    body.newPassword || body.password || body.new_password || '',
  );
  if (newPassword.length < 8) {
    throw new HttpError(400, 'Password must contain at least 8 characters.');
  }

  const settingFirst = !user.PasswordHash;
  if (!settingFirst) {
    const current = String(
      body.currentPassword ||
        body.oldPassword ||
        body.current_password ||
        body.old_password ||
        '',
    );
    if (!current) {
      throw new HttpError(400, 'Current password is required.');
    }
    const ok = await verifyPassword(current, user.PasswordHash);
    if (!ok) throw new HttpError(400, 'Current password is incorrect.');
  }

  const hash = await hashPassword(newPassword);
  await query(
    'UPDATE Users SET PasswordHash=?, TokenVersion=TokenVersion+1, UpdatedAt=UTC_TIMESTAMP() WHERE Id=?',
    [hash, userId],
  );
  try {
    require('../middlewares/auth').invalidateActiveUserCache(userId);
  } catch (_) {
    /* ignore */
  }

  // TokenVersion bumped — issue fresh JWTs so the open session stays valid.
  const refreshed = await findUserById(userId);
  return authResponse(refreshed, 'password-change').then((payload) => ({
    ...payload,
    message: settingFirst
      ? 'Password set successfully.'
      : 'Password changed successfully.',
    hasPassword: true,
  }));
}

function looksLikeJwt(value) {
  return String(value || '').split('.').length === 3;
}

async function findValidResetRequest(payload) {
  const rows = await query(
    `SELECT Id, UserId, Email FROM PasswordResetRequests
     WHERE Token=? AND UserId=? AND IsUsed=0 AND ExpiresAt>UTC_TIMESTAMP()
     ORDER BY CreatedAt DESC LIMIT 1`,
    [String(payload.jti), Number(payload.sub)],
  );
  return rows[0] || null;
}

async function issuePasswordResetLink(user) {
  await ensureAuthTables();
  const email = String(user.Email || user.email || '')
    .trim()
    .toLowerCase();
  if (!email) throw new HttpError(400, 'This user has no registered email.');

  const jti = makeToken();
  await query(
    'UPDATE PasswordResetRequests SET IsUsed=1, UsedAt=UTC_TIMESTAMP() WHERE UserId=? AND IsUsed=0',
    [user.Id ?? user.id],
  );
  await query(
    `INSERT INTO PasswordResetRequests(UserId,Email,Token,OtpCode,ExpiresAt,IsUsed,CreatedAt)
     VALUES(?,?,?,?,DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 MINUTE),0,UTC_TIMESTAMP())`,
    [user.Id ?? user.id, email, jti, ''],
  );

  const token = signPasswordResetToken(
    { Id: user.Id ?? user.id, Email: email },
    jti,
  );
  const resetUrl = buildPasswordResetUrl(token);
  const sent = await sendPasswordResetLink(email, resetUrl);
  return {
    sent,
    email,
    expiresInMinutes: PASSWORD_RESET_MINUTES,
  };
}

function resetExpiresInSeconds(expUnix) {
  const exp = Number(expUnix);
  if (!Number.isFinite(exp) || exp <= 0) return 0;
  return Math.max(0, exp - Math.floor(Date.now() / 1000));
}

async function validateResetLink(token) {
  const raw = String(token || '').trim();
  if (!raw) return { valid: false, expired: true, expiresInSeconds: 0 };
  const checked = verifyPasswordResetToken(raw);
  if (checked.expired) return { valid: false, expired: true, expiresInSeconds: 0 };
  if (!checked.ok) return { valid: false, expired: false, expiresInSeconds: 0 };
  await ensureAuthTables();
  const row = await findValidResetRequest(checked.payload);
  if (!row) return { valid: false, expired: true, expiresInSeconds: 0 };
  const expiresInSeconds = resetExpiresInSeconds(checked.payload.exp);
  if (!expiresInSeconds) return { valid: false, expired: true, expiresInSeconds: 0 };
  return {
    valid: true,
    expired: false,
    email: row.Email,
    expiresInSeconds,
    expiresInMinutes: PASSWORD_RESET_MINUTES,
  };
}

async function requestResetLink(body) {
  const email = String(body.email || '').trim().toLowerCase();
  if (!email) throw new HttpError(400, 'Email is required.');
  await ensureAuthTables();
  const user = await findUserByEmail(email);
  if (user && user.IsActive) {
    const result = await issuePasswordResetLink(user);
    if (!result.sent) {
      console.warn(
        `[AUTH] Password-reset link was not delivered to ${email}.`,
      );
    }
  }
  return {
    success: true,
    message: 'If the account exists, a reset link was sent to your email.',
  };
}

async function forgot(body) {
  const email = String(body.email || '').trim().toLowerCase();
  if (!email) {
    throw new HttpError(400, 'Email is required.');
  }

  await ensureAuthTables();

  const user = await findUserByEmail(email);
  if (user && user.IsActive) {
    // Google-only accounts have no password to reset via email OTP.
    if (!user.PasswordHash && String(user.AuthProvider || '').toLowerCase() === 'google') {
      return {
        success: true,
        message:
          'This account uses Google Sign-In. Sign in with Google, or set a password from Privacy & Security after signing in.',
        authProvider: 'Google',
        requiresGoogleSignIn: true,
      };
    }

    const otp = makeOtp();
    const token = makeToken();
    await query(
      'UPDATE PasswordResetRequests SET IsUsed=1, UsedAt=UTC_TIMESTAMP() WHERE Email=? AND IsUsed=0',
      [email],
    );
    await query(
      `INSERT INTO PasswordResetRequests(UserId,Email,Token,OtpCode,ExpiresAt,IsUsed,CreatedAt)
       VALUES(?,?,?,?,DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 MINUTE),0,UTC_TIMESTAMP())`,
      [user.Id, email, token, otp],
    );
    logOtp('password-reset', email, otp);
    const sent = await sendPasswordResetOtp(email, otp);
    if (!sent) {
      console.warn(
        `[AUTH] Password-reset email was not delivered to ${email}. OTP is still valid (see log above).`,
      );
    }
  }
  return {
    success: true,
    message: 'If the account exists, reset instructions were sent to your email.',
  };
}

async function verifyReset(body) {
  await ensureAuthTables();
  const email = String(body.email || '').trim().toLowerCase();
  const code = String(body.code || '').trim();
  const rows = await query(
    `SELECT Token,
            TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), ExpiresAt) AS expiresInSeconds
     FROM PasswordResetRequests
     WHERE Email=? AND OtpCode=? AND IsUsed=0 AND ExpiresAt>UTC_TIMESTAMP()
     ORDER BY CreatedAt DESC LIMIT 1`,
    [email, code],
  );
  if (!rows.length) throw new HttpError(400, 'Invalid or expired reset code.');
  const expiresInSeconds = Math.max(0, Number(rows[0].expiresInSeconds) || 0);
  if (!expiresInSeconds) {
    throw new HttpError(400, 'Invalid or expired reset code.');
  }
  return {
    success: true,
    message: 'Code verified successfully.',
    resetToken: rows[0].Token,
    expiresInSeconds,
    expiresInMinutes: PASSWORD_RESET_MINUTES,
  };
}

async function resetPassword(body) {
  await ensureAuthTables();
  const email = String(body.email || '').trim().toLowerCase();
  const tokenOrCode = String(
    body.tokenOrCode || body.token || body.code || '',
  ).trim();
  const newPassword = String(body.newPassword || '');
  if (!tokenOrCode || !newPassword) {
    throw new HttpError(400, 'Reset token or code is required.');
  }
  if (newPassword.length < 8 || newPassword.length > 128) {
    throw new HttpError(400, 'Password must be 8–128 characters.');
  }

  let resetRow = null;
  if (looksLikeJwt(tokenOrCode)) {
    const checked = verifyPasswordResetToken(tokenOrCode);
    if (checked.expired) {
      throw new HttpError(400, 'This reset link has expired.', {
        code: 'LINK_EXPIRED',
        expired: true,
      });
    }
    if (!checked.ok) {
      throw new HttpError(400, 'Invalid reset link.', { code: 'LINK_INVALID' });
    }
    resetRow = await findValidResetRequest(checked.payload);
    if (!resetRow) {
      throw new HttpError(400, 'This reset link has expired.', {
        code: 'LINK_EXPIRED',
        expired: true,
      });
    }
  } else {
    const rows = await query(
      `SELECT Id,UserId FROM PasswordResetRequests
       WHERE Email=? AND (Token=? OR OtpCode=?) AND IsUsed=0 AND ExpiresAt>UTC_TIMESTAMP()
       ORDER BY CreatedAt DESC LIMIT 1`,
      [email, tokenOrCode, tokenOrCode],
    );
    if (!rows.length) {
      throw new HttpError(400, 'Invalid or expired reset token/code.');
    }
    resetRow = rows[0];
  }

  const hash = await hashPassword(newPassword);
  await query(
    'UPDATE Users SET PasswordHash=?, TokenVersion=TokenVersion+1, UpdatedAt=UTC_TIMESTAMP() WHERE Id=?',
    [hash, resetRow.UserId],
  );
  try {
    require('../middlewares/auth').invalidateActiveUserCache(resetRow.UserId);
  } catch (_) {
    /* ignore */
  }
  await query(
    'UPDATE PasswordResetRequests SET IsUsed=1, UsedAt=UTC_TIMESTAMP() WHERE Id=?',
    [resetRow.Id],
  );
  return { success: true, message: 'Password reset successfully.' };
}

async function deleteAccount(userId) {
  await query(
    'UPDATE CGMDevices SET IsActive=0, ConnectionStatus="Disconnected", UpdatedAt=UTC_TIMESTAMP() WHERE UserId=?',
    [userId],
  );
  await query(
    'UPDATE Sensors SET IsActive=0, Status="Stopped" WHERE UserId=? AND IsActive=1',
    [userId],
  );
  await ensureAuthTables();
  await query(
    'UPDATE Users SET IsActive=0, AccessToken=NULL, TokenVersion=TokenVersion+1, UpdatedAt=UTC_TIMESTAMP() WHERE Id=?',
    [userId],
  );
  try {
    require('../middlewares/auth').invalidateActiveUserCache(userId);
  } catch (_) {
    /* ignore */
  }
  return {
    success: true,
    message:
      'Your account has been deleted. You can register again with this email if needed.',
  };
}

async function social(body) {
  if (String(body.provider || '').toLowerCase() !== 'google') {
    throw new HttpError(400, 'This social provider is not supported.');
  }
  await ensureAuthTables();
  const clientId = process.env.GOOGLE_CLIENT_ID || '';
  if (!clientId) throw new HttpError(400, 'Google authentication is not configured.');

  const idToken = String(body.idToken || '');
  const response = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
  );
  const google = await response.json();
  if (!response.ok) {
    throw new HttpError(401, 'The Google sign-in token is invalid or expired.');
  }

  const extraIds = String(process.env.GOOGLE_CLIENT_IDS || '')
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const allowed = new Set([clientId, ...extraIds]);
  if (!allowed.has(google.aud)) {
    throw new HttpError(401, 'The Google sign-in token is invalid or expired.');
  }
  if (String(google.email_verified).toLowerCase() !== 'true') {
    throw new HttpError(401, 'Google email is not verified');
  }

  const email = String(google.email).toLowerCase();
  let rows = await query('SELECT * FROM Users WHERE GoogleSubjectId=? LIMIT 1', [google.sub]);
  let user = rows[0] || null;

  if (!user) {
    const byEmail = await findUserByEmail(email);
    if (byEmail) {
      if (byEmail.GoogleSubjectId && byEmail.GoogleSubjectId !== google.sub) {
        throw new HttpError(409, 'This email is linked to a different Google account.');
      }
      const existingProvider = String(byEmail.AuthProvider || '').toLowerCase();
      // Active email/password account without Google link — do not steal it.
      // Exception: AuthProvider already Google but GoogleSubjectId missing
      // (broken/legacy row) — allow sign-in to repair the link.
      if (
        byEmail.IsActive &&
        !byEmail.GoogleSubjectId &&
        byEmail.PasswordHash &&
        existingProvider !== 'google'
      ) {
        throw new HttpError(
          409,
          'An email/password account already exists for this address. Sign in with email, then link Google from profile.',
        );
      }
      user = byEmail;
    }
  }

  const picture = String(body.photoUrl || body.picture || google.picture || '').trim();
  const pictureUrl =
    picture.startsWith('https://') || picture.startsWith('http://') ? picture : '';

  if (user && !user.IsActive) {
    // Soft-deleted → reactivate same email row (fixes Duplicate entry on INSERT).
    const fullName = String(
      body.fullName || google.name || user.FullName || email.split('@')[0],
    ).trim();
    user = await reactivateUser(user.Id, {
      fullName,
      authProvider: 'Google',
      googleSubjectId: google.sub,
      deviceId: body.deviceId || null,
      deviceInfo: body.deviceInfo || null,
      profilePictureUrl: pictureUrl || null,
      phoneNumber: body.phoneNumber || null,
      dateOfBirth: body.dateOfBirth || null,
      gender: body.gender || null,
      preferredGlucoseUnit: body.preferredGlucoseUnit || 'mg/dL',
    });
    logAuthActivity(user, 'social_login', 'Reactivated with Google', {
      path: '/api/Auth/social',
    });
    return authResponse(user, body.deviceId);
  }

  if (!user) {
    await ensureAuthTables();
    const fullName = String(body.fullName || google.name || email.split('@')[0]).trim();
    const role = resolveSignupRole(body);
    const result = await query(
      `INSERT INTO Users(FullName,Email,PasswordHash,AuthProvider,GoogleSubjectId,EmailVerified,IsActive,Role,ReferralCode,TokenVersion,CreatedAt,LastLoginAt,LastLoginDeviceId,LastLoginDeviceInfo,ProfilePictureUrl)
       VALUES(?,?,NULL,'Google',?,1,1,?,?,0,UTC_TIMESTAMP(),UTC_TIMESTAMP(),?,?,?)`,
      [
        fullName,
        email,
        google.sub,
        role,
        makeReferralCode(),
        body.deviceId || null,
        body.deviceInfo || null,
        pictureUrl || null,
      ],
    );
    const userId = result.insertId;
    const hasPatientInfo = Boolean(String(body.phoneNumber || '').trim() || body.dateOfBirth);
    await query(
      `INSERT INTO PatientProfile(
        UserId,PhoneNumber,DateOfBirth,Gender,PreferredGlucoseUnit,Language,Theme,ProfileCompleted,ProfilePictureUrl,CreatedAt
      ) VALUES(?,?,?,?,?, 'English','System',?,?,UTC_TIMESTAMP())`,
      [
        userId,
        body.phoneNumber || null,
        body.dateOfBirth || null,
        body.gender || null,
        body.preferredGlucoseUnit || 'mg/dL',
        hasPatientInfo ? 1 : 0,
        pictureUrl || null,
      ],
    );
    user = await findUserById(userId);
    logAuthActivity(user, 'social_login', 'Signed up with Google', {
      path: '/api/Auth/social',
    });
    await deliverWelcomeEmail(user.FullName || fullName, email);
  } else {
    await query(
      `UPDATE Users SET GoogleSubjectId=?, AuthProvider='Google', EmailVerified=1,
       LastLoginAt=UTC_TIMESTAMP(),
       LastLoginDeviceId=COALESCE(?, LastLoginDeviceId), LastLoginDeviceInfo=COALESCE(?, LastLoginDeviceInfo),
       UpdatedAt=UTC_TIMESTAMP() WHERE Id=?`,
      [google.sub, body.deviceId || null, body.deviceInfo || null, user.Id],
    );
    // Keep Google photo as default until the user uploads a custom avatar.
    if (pictureUrl) {
      const currentUserPic = String(user.ProfilePictureUrl || '');
      if (!storage.uploadedAvatarKey(currentUserPic)) {
        await query('UPDATE Users SET ProfilePictureUrl=? WHERE Id=?', [
          pictureUrl,
          user.Id,
        ]);
        await query(
          `UPDATE PatientProfile
           SET ProfilePictureUrl=?
           WHERE UserId=?
             AND (ProfilePictureUrl IS NULL OR ProfilePictureUrl = '' OR ProfilePictureUrl NOT LIKE 'avatars/%')`,
          [pictureUrl, user.Id],
        );
      }
    }
    user = await findUserById(user.Id);
    logAuthActivity(user, 'social_login', 'Signed in with Google', {
      path: '/api/Auth/social',
    });
  }

  return authResponse(user, body.deviceId);
}

module.exports = {
  register,
  verifyEmail,
  resendVerification,
  login,
  refresh,
  me,
  logoutAll,
  changePassword,
  forgot,
  verifyReset,
  resetPassword,
  issuePasswordResetLink,
  validateResetLink,
  requestResetLink,
  deleteAccount,
  social,
};
