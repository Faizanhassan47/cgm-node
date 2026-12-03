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
    body('refreshToken').isString().notEmpty().withMessage('refreshToken required.'),
    validate,
  ],
  forgotPassword: [
    body('email').isEmail().withMessage('Valid email required.').normalizeEmail(),
    validate,
  ],
  resetPassword: [
    body('email').isEmail().withMessage('Valid email required.').normalizeEmail(),
    body('code').isString().notEmpty().withMessage('Code required.'),
    body('newPassword')
      .isString()
      .isLength({ min: 8, max: 128 })
      .withMessage('Password must be 8–128 characters.'),
    validate,
  ],
  changePassword: [
    body('currentPassword').isString().notEmpty(),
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

module.exports = { validate, authValidators };
