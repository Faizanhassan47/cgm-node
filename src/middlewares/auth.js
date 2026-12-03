'use strict';

const jwt = require('jsonwebtoken');
const { query } = require('../config/db');
const { HttpError } = require('./errors');
const { audit, clientIp } = require('./audit');

function jwtOptions() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('Missing JWT_SECRET in .env');
  return {
    secret,
    issuer: process.env.JWT_ISSUER || 'CGM.Api',
    audience: process.env.JWT_AUDIENCE || 'CGM.PatientApp',
    accessMinutes: Number(process.env.JWT_EXPIRY_MINUTES || 60),
    refreshDays: Number(process.env.REFRESH_TOKEN_EXPIRY_DAYS || 30),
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
      role: 'Patient',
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

function requireAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    audit('auth_missing_token', { ip: clientIp(req), path: req.path });
    return next(new HttpError(401, 'Unauthorized.'));
  }

  try {
    const payload = verifyToken(token);
    if (payload.token_type === 'refresh') {
      audit('auth_refresh_as_access', { ip: clientIp(req), path: req.path });
      return next(new HttpError(401, 'Invalid access token.'));
    }
    req.user = {
      sub: Number(payload.sub),
      email: payload.email,
      tokenVersion: payload.token_version,
      deviceId: payload.device_id,
    };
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

async function requireActiveUser(req, _res, next) {
  try {
    const rows = await query(
      'SELECT Id, IsActive, TokenVersion FROM Users WHERE Id=?',
      [req.user.sub],
    );
    if (!rows.length || !rows[0].IsActive) {
      return next(new HttpError(401, 'Account is inactive.'));
    }
    if (
      req.user.tokenVersion != null &&
      Number(rows[0].TokenVersion) !== Number(req.user.tokenVersion)
    ) {
      return next(new HttpError(401, 'Session expired. Please sign in again.'));
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  signAccessToken,
  signRefreshToken,
  verifyToken,
  requireAuth,
  requireActiveUser,
  requireSelfParam,
  jwtOptions,
};