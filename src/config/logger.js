'use strict';

const pino = require('pino');
const { getEnv } = require('./env');

const env = getEnv();

const logger = pino({
  level: env.logLevel,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.body.password',
      'req.body.currentPassword',
      'req.body.newPassword',
      'req.body.refreshToken',
      'req.body.token',
      'req.body.code',
      'req.body.otp',
    ],
    remove: true,
  },
});

module.exports = { logger };
