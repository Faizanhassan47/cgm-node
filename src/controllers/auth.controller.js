'use strict';

const authService = require('../services/auth.service');
const {
  setRefreshCookie,
  clearRefreshCookie,
  readRefreshToken,
} = require('../utils/auth-cookies');

function sendAuth(res, payload) {
  if (payload?.refreshToken) {
    setRefreshCookie(res, payload.refreshToken);
  }
  res.json(payload);
}

async function register(req, res) {
  res.json(await authService.register(req.body || {}));
}

async function login(req, res) {
  sendAuth(res, await authService.login(req.body || {}));
}

async function social(req, res) {
  sendAuth(res, await authService.social(req.body || {}));
}

async function refreshToken(req, res) {
  const refreshTokenValue = readRefreshToken(req);
  sendAuth(
    res,
    await authService.refresh({
      ...(req.body || {}),
      refreshToken: refreshTokenValue,
    }),
  );
}

async function resendVerification(req, res) {
  res.json(await authService.resendVerification(req.body || {}));
}

async function verifyEmail(req, res) {
  sendAuth(res, await authService.verifyEmail(req.body || {}));
}

async function forgotPassword(req, res) {
  res.json(await authService.forgot(req.body || {}));
}

async function verifyResetCode(req, res) {
  res.json(await authService.verifyReset(req.body || {}));
}

async function resetPassword(req, res) {
  res.json(await authService.resetPassword(req.body || {}));
}

async function logout(req, res) {
  clearRefreshCookie(res);
  res.json(await authService.logoutAll(req.user.sub));
}

async function changePassword(req, res) {
  sendAuth(res, await authService.changePassword(req.user.sub, req.body || {}));
}

async function deleteAccount(req, res) {
  clearRefreshCookie(res);
  res.json(await authService.deleteAccount(req.user.sub));
}

module.exports = {
  register,
  login,
  social,
  refreshToken,
  resendVerification,
  verifyEmail,
  forgotPassword,
  verifyResetCode,
  resetPassword,
  logout,
  changePassword,
  deleteAccount,
};
