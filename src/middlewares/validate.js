'use strict';

const { validationResult, body } = require('express-validator');

function validate(req, res, next) {
  const errors = validationResult(req);
  if (errors.isEmpty()) return next();

  return res.status(400).json({
    message: 'Validation failed.',
    errors: errors.array().map((e) => ({
      field: e.path,
      message: e.msg,
    })),
  });
}

const authValidators = {
  register: [
    body('email').isEmail().withMessage('Valid email required.').normalizeEmail(),
    body('password')
      .isString()
      .isLength({ min: 8, max: 128 })
      .withMessage('Password must be 8–128 characters.'),
    body('fullName')
      .isString()
      .trim()
      .notEmpty()
      .withMessage('fullName is required.')
      .isLength({ max: 200 }),
    validate,
  ],
  login: [
    body('email').isEmail().withMessage('Valid email required.').normalizeEmail(),
    body('password').isString().notEmpty().withMessage('Password required.'),
    validate,
  ],
  refreshToken: [
    // Body token (mobile) or HttpOnly cookie (web) — either is enough.
    body().custom((_, { req }) => {
      const fromBody = String(req.body?.refreshToken || '').trim();
      const fromCookie = String(req.cookies?.refreshToken || '').trim();
      if (!fromBody && !fromCookie) {
        throw new Error('refreshToken required (body or cookie).');
      }
      return true;
    }),
    validate,
  ],
  forgotPassword: [
    body('email').isEmail().withMessage('Valid email required.').normalizeEmail(),
    validate,
  ],
  resetPassword: [
    body('email')
      .optional({ values: 'falsy' })
      .isEmail()
      .withMessage('Valid email required.')
      .normalizeEmail(),
    body('newPassword')
      .isString()
      .isLength({ min: 8, max: 128 })
      .withMessage('Password must be 8–128 characters.'),
    // App may send OTP as `code`, or the verified reset token as `token` / `tokenOrCode`.
    body().custom((_, { req }) => {
      const value =
        req.body?.code ??
        req.body?.token ??
        req.body?.tokenOrCode ??
        req.cookies?.passwordResetToken;
      if (value == null || String(value).trim() === '') {
        throw new Error('Code or reset token required.');
      }
      const token = String(value).trim();
      const isJwt = token.split('.').length === 3;
      if (!isJwt && !req.body?.email) {
        throw new Error('Valid email required.');
      }
      return true;
    }),
    validate,
  ],
  resetLink: [
    body('email').isEmail().withMessage('Valid email required.').normalizeEmail(),
    validate,
  ],
  changePassword: [
    // Optional: Google / first-time password set omits currentPassword.
    // auth.service still requires it when Users.PasswordHash is already set.
    body('currentPassword')
      .optional({ values: 'falsy' })
      .isString()
      .withMessage('Current password must be a string.'),
    body('newPassword')
      .isString()
      .isLength({ min: 8, max: 128 })
      .withMessage('Password must be 8–128 characters.'),
    validate,
  ],
  verifyEmail: [
    body('email').isEmail().normalizeEmail(),
    body('code').isString().notEmpty(),
    validate,
  ],
};

const adminValidators = {
  createUser: [
    body('email').isEmail().withMessage('Valid email required.').normalizeEmail(),
    body('fullName')
      .isString()
      .trim()
      .notEmpty()
      .withMessage('fullName is required.')
      .isLength({ max: 200 }),
    body('password')
      .isString()
      .isLength({ min: 8, max: 128 })
      .withMessage('Password must be 8–128 characters.'),
    body('role')
      .optional()
      .isString()
      .custom((value) => {
        const r = String(value || '').trim().toLowerCase();
        if (r && r !== 'user' && r !== 'admin') {
          throw new Error('Role must be User or Admin.');
        }
        return true;
      }),
    validate,
  ],
  resetPassword: [validate],
  createInventory: [
    body('serialNumber')
      .isString()
      .trim()
      .notEmpty()
      .withMessage('Serial number is required.')
      .isLength({ max: 100 }),
    body('deviceType').optional({ values: 'falsy' }).isString().isLength({ max: 50 }),
    body('deviceModel').optional({ values: 'falsy' }).isString().isLength({ max: 50 }),
    body('bleDeviceName').optional({ values: 'falsy' }).isString().isLength({ max: 100 }),
    body('batchNumber').optional({ values: 'falsy' }).isString().isLength({ max: 100 }),
    body('manufacturingDate').optional({ values: 'falsy' }).isString().isLength({ max: 32 }),
    validate,
  ],
  updateRole: [
    body('role')
      .isString()
      .trim()
      .notEmpty()
      .withMessage('role is required.')
      .custom((value) => {
        const r = String(value || '').trim().toLowerCase();
        if (r !== 'user' && r !== 'admin') {
          throw new Error('Role must be User or Admin.');
        }
        return true;
      }),
    validate,
  ],
};

module.exports = { validate, authValidators, adminValidators };
