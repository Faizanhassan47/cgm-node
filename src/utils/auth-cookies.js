'use strict';

const { jwtOptions } = require('../middlewares/auth');

const REFRESH_COOKIE = 'refreshToken';

function refreshCookieOptions() {
  const days = jwtOptions().refreshDays;
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: days * 24 * 60 * 60 * 1000,
    path: '/',
  };
}

/** Set refresh JWT on an HttpOnly cookie (body token still returned for mobile). */
function setRefreshCookie(res, refreshToken) {
  if (!refreshToken) return;
  res.cookie(REFRESH_COOKIE, refreshToken, refreshCookieOptions());
}

function clearRefreshCookie(res) {
  res.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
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

module.exports = {
  REFRESH_COOKIE,
  setRefreshCookie,
  clearRefreshCookie,
  readRefreshToken,
};
