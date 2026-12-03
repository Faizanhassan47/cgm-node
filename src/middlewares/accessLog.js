'use strict';

const pinoHttp = require('pino-http');
const { logger } = require('../config/logger');
const { getEnv } = require('../config/env');

function accessLog() {
  const env = getEnv();
  if (env.disableAccessLog) {
    return (_req, _res, next) => next();
  }

  return pinoHttp({
    logger,
    autoLogging: {
      ignore: (req) => {
        const p = req.url || req.path || '';
        return p.startsWith('/health');
      },
    },
    customLogLevel(_req, res, err) {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url,
        };
      },
      res(res) {
        return { statusCode: res.statusCode };
      },
    },
  });
}

module.exports = { accessLog };
