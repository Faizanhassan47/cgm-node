'use strict';

const express = require('express');
const ctrl = require('../controllers/auth.controller');
const { requireAuth, requireActiveUser } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errors');

const router = express.Router();

router.post('/register', asyncHandler(ctrl.register));
router.post('/login', asyncHandler(ctrl.login));
router.post('/social', asyncHandler(ctrl.social));
router.post('/refresh-token', asyncHandler(ctrl.refreshToken));
router.post('/resend-verification', asyncHandler(ctrl.resendVerification));
router.post('/verify-email', asyncHandler(ctrl.verifyEmail));
router.post('/forgot-password', asyncHandler(ctrl.forgotPassword));
router.post('/verify-reset-code', asyncHandler(ctrl.verifyResetCode));
router.post('/reset-password', asyncHandler(ctrl.resetPassword));

router.post('/logout', requireAuth, requireActiveUser, asyncHandler(ctrl.logout));
router.post('/logout-all', requireAuth, requireActiveUser, asyncHandler(ctrl.logout));
router.post('/change-password', requireAuth, requireActiveUser, asyncHandler(ctrl.changePassword));
router.delete('/account', requireAuth, requireActiveUser, asyncHandler(ctrl.deleteAccount));

module.exports = router;