'use strict';

const jwt = require('jsonwebtoken');
const { query } = require('../config/db');
const { HttpError } = require('./errors');
const { audit, clientIp } = require('./audit');

const PASSWORD_RESET_MINUTES = 15;

function jwtOptions() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('Missing JWT_SECRET in .env');
  return {
    secret,
    issuer: process.env.JWT_ISSUER || 'CGM.Api',
    audience: process.env.JWT_AUDIENCE || 'CGM.PatientApp',
    accessMinutes: Number(process.env.JWT_EXPIRY_MINUTES || 60),
    refreshDays: Number(process.env.REFRESH_TOKEN_EXPIRY_DAYS || 30),
    passwordResetMinutes: PASSWORD_RESET_MINUTES,
  };
}

function signAccessToken(user, deviceId) {
  const jwtCfg = jwtOptions();
  return jwt.sign(
    {
      sub: String(user.Id ?? user.id),
      email: user.Email ?? user.email,
      name: user.FullName ?? user.fullName,
      auth_provider: user.AuthProvider ?? user.authProvider,
      email_verified: Boolean(user.EmailVerified ?? user.emailVerified),
      role: String(user.Role ?? user.role ?? 'User'),
      token_version: Number(user.TokenVersion ?? user.tokenVersion ?? 0),
      device_id: deviceId || 'unknown',
    },
    jwtCfg.secret,
    {
      expiresIn: `${jwtCfg.accessMinutes}m`,
      issuer: jwtCfg.issuer,
      audience: jwtCfg.audience,
      algorithm: 'HS256',
    },
  );
}

function signRefreshToken(user, deviceId) {
  const jwtCfg = jwtOptions();
  return jwt.sign(
    {
      sub: String(user.Id ?? user.id),
      token_type: 'refresh',
      token_version: Number(user.TokenVersion ?? user.tokenVersion ?? 0),
      device_id: deviceId || 'unknown',
    },
    jwtCfg.secret,
    {
      expiresIn: `${jwtCfg.refreshDays}d`,
      issuer: jwtCfg.issuer,
      audience: jwtCfg.audience,
      algorithm: 'HS256',
    },
  );
}

function verifyToken(token) {
  const jwtCfg = jwtOptions();
  return jwt.verify(token, jwtCfg.secret, {
    issuer: jwtCfg.issuer,
    audience: jwtCfg.audience,
    algorithms: ['HS256'],
  });
}

function signPasswordResetToken(user, jti) {
  const jwtCfg = jwtOptions();
  return jwt.sign(
    {
      sub: String(user.Id ?? user.id),
      email: user.Email ?? user.email,
      token_type: 'password_reset',
      jti: String(jti),
    },
    jwtCfg.secret,
    {
      expiresIn: `${jwtCfg.passwordResetMinutes}m`,
      issuer: jwtCfg.issuer,
      audience: jwtCfg.audience,
      algorithm: 'HS256',
    },
  );
}

function verifyPasswordResetToken(token) {
  try {
    const payload = verifyToken(token);
    if (payload.token_type !== 'password_reset' || !payload.jti) {
      return { ok: false, expired: false, payload: null };
    }
    return { ok: true, expired: false, payload };
  } catch (err) {
    if (err && err.name === 'TokenExpiredError') {
      return { ok: false, expired: true, payload: null };
    }
    return { ok: false, expired: false, payload: null };
  }
}

function requireAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    audit('auth_missing_token', { ip: clientIp(req), path: req.path });
    return next(new HttpError(401, 'Unauthorized.'));
  }

  const t0 = process.hrtime.bigint();
  try {
    const payload = verifyToken(token);
    if (
      payload.token_type === 'refresh' ||
      payload.token_type === 'password_reset'
    ) {
      audit('auth_refresh_as_access', { ip: clientIp(req), path: req.path });
      return next(new HttpError(401, 'Invalid access token.'));
    }
    req.accessTokenRaw = token;
    req.user = {
      sub: Number(payload.sub),
      email: payload.email,
      role: String(payload.role || 'User'),
      tokenVersion: payload.token_version,
      deviceId: payload.device_id,
    };
    try {
      require('./metrics').recordStage(
        'jwt_verify',
        Number(process.hrtime.bigint() - t0) / 1e6,
      );
    } catch (_) {
      /* ignore */
    }
    return next();
  } catch {
    audit('auth_invalid_token', { ip: clientIp(req), path: req.path });
    return next(new HttpError(401, 'Invalid or expired token.'));
  }
}

/** Resource-level guard: ensure route param resource belongs to the caller. */
function requireSelfParam(paramName = 'userId') {
  return (req, _res, next) => {
    const target = Number(req.params[paramName]);
    if (!Number.isFinite(target) || target !== Number(req.user.sub)) {
      return next(new HttpError(403, 'Forbidden.'));
    }
    return next();
  };
}

/** Short TTL cache — cuts a DB round-trip on hot glucose write paths. */
const ACTIVE_USER_TTL_MS = Math.max(
  0,
  Number(process.env.AUTH_ACTIVE_CACHE_MS || 5_000),
);
const ACTIVE_USER_CACHE_MAX = Math.max(
  100,
  Number(process.env.AUTH_ACTIVE_CACHE_MAX || 10_000),
);
const activeUserCache = new Map();

function cacheActiveUser(userId, value) {
  if (ACTIVE_USER_TTL_MS <= 0) return;
  if (activeUserCache.size >= ACTIVE_USER_CACHE_MAX) {
    const first = activeUserCache.keys().next().value;
    if (first != null) activeUserCache.delete(first);
  }
  activeUserCache.set(userId, value);
}

/** Invalidate cached active-user state (logout / deactivate / token bump). */
function invalidateActiveUserCache(userId) {
  if (userId == null) {
    activeUserCache.clear();
    return;
  }
  activeUserCache.delete(Number(userId));
}

async function requireActiveUser(req, _res, next) {
  const t0 = process.hrtime.bigint();
  try {
    const userId = Number(req.user.sub);
    const now = Date.now();
    const cached = activeUserCache.get(userId);
    if (cached && cached.expiresAt > now) {
      if (!cached.isActive) {
        return next(new HttpError(401, 'Account is inactive.'));
      }
      if (
        req.user.tokenVersion != null &&
        Number(cached.tokenVersion) !== Number(req.user.tokenVersion)
      ) {
        return next(new HttpError(401, 'Session expired. Please sign in again.'));
      }
      try {
        require('./metrics').recordStage(
          'active_user_cache_hit',
          Number(process.hrtime.bigint() - t0) / 1e6,
        );
      } catch (_) {
        /* ignore */
      }
      return next();
    }

    const rows = await query(
      'SELECT Id, IsActive, TokenVersion FROM Users WHERE Id=?',
      [userId],
    );
    try {
      require('./metrics').recordStage(
        'active_user_db',
        Number(process.hrtime.bigint() - t0) / 1e6,
      );
    } catch (_) {
      /* ignore */
    }
    if (!rows.length || !rows[0].IsActive) {
      cacheActiveUser(userId, {
        isActive: false,
        tokenVersion: null,
        expiresAt: now + ACTIVE_USER_TTL_MS,
      });
      return next(new HttpError(401, 'Account is inactive.'));
    }
    if (
      req.user.tokenVersion != null &&
      Number(rows[0].TokenVersion) !== Number(req.user.tokenVersion)
    ) {
      return next(new HttpError(401, 'Session expired. Please sign in again.'));
    }
    cacheActiveUser(userId, {
      isActive: true,
      tokenVersion: Number(rows[0].TokenVersion),
      expiresAt: now + ACTIVE_USER_TTL_MS,
    });
    return next();
  } catch (err) {
    return next(err);
  }
}

/** Admin-only guard — Role is checked from DB so demotions take effect immediately. */
async function requireAdmin(req, _res, next) {
  try {
    const rows = await query('SELECT Role FROM Users WHERE Id=? LIMIT 1', [
      req.user.sub,
    ]);
    const role = String(rows[0]?.Role || '').trim().toLowerCase();
    if (role !== 'admin') {
      return next(new HttpError(403, 'Admin access required.'));
    }
    req.user.role = 'Admin';
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  signAccessToken,
  signRefreshToken,
  signPasswordResetToken,
  verifyToken,
  verifyPasswordResetToken,
  requireAuth,
  requireActiveUser,
  requireAdmin,
  requireSelfParam,
  jwtOptions,
  invalidateActiveUserCache,
  PASSWORD_RESET_MINUTES,
};