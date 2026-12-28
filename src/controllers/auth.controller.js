'use strict';

const authService = require('../services/auth.service');
const {
  setRefreshCookie,
  clearRefreshCookie,
  readRefreshToken,
  setPasswordResetCookie,
  clearPasswordResetCookie,
  readPasswordResetToken,
} = require('../utils/auth-cookies');

function sendAuth(req, res, payload) {
  if (payload?.refreshToken) {
    setRefreshCookie(res, payload.refreshToken, req);
  }
  res.json(payload);
}

async function register(req, res) {
  res.json(await authService.register(req.body || {}));
}

async function login(req, res) {
  sendAuth(req, res, await authService.login(req.body || {}));
}

async function social(req, res) {
  sendAuth(req, res, await authService.social(req.body || {}));
}

async function refreshToken(req, res) {
  const refreshTokenValue = readRefreshToken(req);
  sendAuth(
    req,
    res,
    await authService.refresh({
      ...(req.body || {}),
      refreshToken: refreshTokenValue,
    }),
  );
}

/** Current user — requires Bearer access token to match Users.AccessToken. */
async function me(req, res) {
  res.json(await authService.me(req.user.sub, req.accessTokenRaw));
}

async function resendVerification(req, res) {
  res.json(await authService.resendVerification(req.body || {}));
}

async function verifyEmail(req, res) {
  sendAuth(req, res, await authService.verifyEmail(req.body || {}));
}

async function forgotPassword(req, res) {
  res.json(await authService.forgot(req.body || {}));
}

async function verifyResetCode(req, res) {
  res.json(await authService.verifyReset(req.body || {}));
}

async function resetPassword(req, res) {
  const token = readPasswordResetToken(req);
  try {
    const result = await authService.resetPassword({
      ...(req.body || {}),
      token,
      tokenOrCode: token,
    });
    clearPasswordResetCookie(res, req);
    res.json(result);
  } catch (err) {
    if (err?.extra?.expired || err?.extra?.code === 'LINK_EXPIRED') {
      clearPasswordResetCookie(res, req);
    }
    throw err;
  }
}

async function validateResetLink(req, res) {
  const token = readPasswordResetToken(req);
  const result = await authService.validateResetLink(token);
  if (result?.valid) {
    setPasswordResetCookie(res, token, req, result.expiresInSeconds);
  } else {
    clearPasswordResetCookie(res, req);
  }
  res.json(result);
}

async function requestResetLink(req, res) {
  res.json(await authService.requestResetLink(req.body || {}));
}

async function logout(req, res) {
  clearRefreshCookie(res, req);
  res.json(await authService.logoutAll(req.user.sub));
}

async function changePassword(req, res) {
  sendAuth(
    req,
    res,
    await authService.changePassword(req.user.sub, req.body || {}),
  );
}

async function deleteAccount(req, res) {
  clearRefreshCookie(res, req);
  res.json(await authService.deleteAccount(req.user.sub));
}

module.exports = {
  register,
  login,
  social,
  refreshToken,
  me,
  resendVerification,
  verifyEmail,
  forgotPassword,
  verifyResetCode,
  resetPassword,
  validateResetLink,
  requestResetLink,
  logout,
  changePassword,
  deleteAccount,
};
