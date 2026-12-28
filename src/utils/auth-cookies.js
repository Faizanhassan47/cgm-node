'use strict';

const { jwtOptions } = require('../middlewares/auth');

const REFRESH_COOKIE = 'refreshToken';
const PASSWORD_RESET_COOKIE = 'passwordResetToken';

function isHttpsRequest(req) {
  if (!req) return process.env.NODE_ENV === 'production';
  if (req.secure) return true;
  const proto = String(req.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

function refreshCookieOptions(req) {
  const days = jwtOptions().refreshDays;
  const https = isHttpsRequest(req);
  // Cross-site SPA (circle-dashboard → aima) needs SameSite=None + Secure.
  // Local HTTP (Vite proxy) uses Lax so the cookie still sticks.
  return {
    httpOnly: true,
    secure: https,
    sameSite: https ? 'none' : 'lax',
    maxAge: days * 24 * 60 * 60 * 1000,
    path: '/',
  };
}

/** Set refresh JWT on an HttpOnly cookie (body token still returned for mobile). */
function setRefreshCookie(res, refreshToken, req) {
  if (!refreshToken) return;
  res.cookie(REFRESH_COOKIE, refreshToken, refreshCookieOptions(req));
}

function clearRefreshCookie(res, req) {
  res.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    secure: isHttpsRequest(req),
    sameSite: isHttpsRequest(req) ? 'none' : 'lax',
    path: '/',
  });
}

/** Prefer body.refreshToken; fall back to cookie for browser / cookie-aware clients. */
function readRefreshToken(req) {
  const fromBody = String(req.body?.refreshToken || '').trim();
  if (fromBody) return fromBody;
  const fromCookie = String(req.cookies?.[REFRESH_COOKIE] || '').trim();
  return fromCookie || '';
}

function passwordResetCookieOptions(req, maxAgeMs) {
  const https = isHttpsRequest(req);
  return {
    httpOnly: true,
    secure: https,
    sameSite: https ? 'none' : 'lax',
    maxAge: Math.max(0, Number(maxAgeMs) || 0),
    path: '/',
  };
}

/** Store the emailed reset JWT in an HttpOnly cookie until it expires. */
function setPasswordResetCookie(res, token, req, expiresInSeconds) {
  const value = String(token || '').trim();
  if (!value) return;
  const seconds = Math.max(0, Number(expiresInSeconds) || 0);
  if (!seconds) {
    clearPasswordResetCookie(res, req);
    return;
  }
  res.cookie(
    PASSWORD_RESET_COOKIE,
    value,
    passwordResetCookieOptions(req, seconds * 1000),
  );
}

function clearPasswordResetCookie(res, req) {
  res.clearCookie(PASSWORD_RESET_COOKIE, {
    httpOnly: true,
    secure: isHttpsRequest(req),
    sameSite: isHttpsRequest(req) ? 'none' : 'lax',
    path: '/',
  });
}

/** Prefer body/query token; fall back to the reset cookie set for the web app. */
function readPasswordResetToken(req) {
  const fromBody = String(
    req.body?.token || req.body?.tokenOrCode || req.body?.code || '',
  ).trim();
  if (fromBody) return fromBody;
  const fromQuery = String(req.query?.token || '').trim();
  if (fromQuery) return fromQuery;
  return String(req.cookies?.[PASSWORD_RESET_COOKIE] || '').trim();
}

module.exports = {
  REFRESH_COOKIE,
  PASSWORD_RESET_COOKIE,
  setRefreshCookie,
  clearRefreshCookie,
  readRefreshToken,
  setPasswordResetCookie,
  clearPasswordResetCookie,
  readPasswordResetToken,
};
