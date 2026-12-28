'use strict';

const express = require('express');
const ctrl = require('../controllers/auth.controller');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');
const { authValidators } = require('../middlewares/validate');
const { loginBurstLimiter } = require('../middlewares/rateLimit');

const router = express.Router();

router.post('/register', ...authValidators.register, asyncHandler(ctrl.register));
router.post(
  '/login',
  loginBurstLimiter,
  ...authValidators.login,
  asyncHandler(ctrl.login),
);
router.post('/social', loginBurstLimiter, asyncHandler(ctrl.social));
router.post(
  '/refresh-token',
  ...authValidators.refreshToken,
  asyncHandler(ctrl.refreshToken),
);
router.get('/me', requireAuth, requireActiveUser, asyncHandler(ctrl.me));
router.post('/resend-verification', asyncHandler(ctrl.resendVerification));
router.post(
  '/verify-email',
  ...authValidators.verifyEmail,
  asyncHandler(ctrl.verifyEmail),
);
router.post(
  '/forgot-password',
  ...authValidators.forgotPassword,
  asyncHandler(ctrl.forgotPassword),
);
router.post('/verify-reset-code', asyncHandler(ctrl.verifyResetCode));
router.get(
  '/reset-password/validate',
  asyncHandler(ctrl.validateResetLink),
);
router.post(
  '/reset-link',
  ...authValidators.resetLink,
  asyncHandler(ctrl.requestResetLink),
);
router.post(
  '/reset-password',
  ...authValidators.resetPassword,
  asyncHandler(ctrl.resetPassword),
);

router.post('/logout', requireAuth, requireActiveUser, asyncHandler(ctrl.logout));
router.post(
  '/logout-all',
  requireAuth,
  requireActiveUser,
  asyncHandler(ctrl.logout),
);
router.post(
  '/change-password',
  requireAuth,
  requireActiveUser,
  ...authValidators.changePassword,
  asyncHandler(ctrl.changePassword),
);
router.delete(
  '/account',
  requireAuth,
  requireActiveUser,
  asyncHandler(ctrl.deleteAccount),
);

module.exports = router;
