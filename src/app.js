'use strict';

// Central env load must be first.
const { loadEnv, getEnv, parseBool } = require('./config/env');
loadEnv();
const env = getEnv();

// Prevent accidental test-only / suppression flags in production.
if (env.isProd) {
  const banned = [
    'GLUCOSE_DRY_RUN',
    'PERF_BENCH',
    'GLUCOSE_SKIP_NOTIFY',
    'DISABLE_EXTERNAL_NOTIFY',
  ];
  for (const key of banned) {
    if (parseBool(process.env[key], false)) {
      console.error(
        `[security] Refusing to start: ${key}=1 is not allowed in production.`,
      );
      process.exit(1);
    }
  }
}

const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const { corsMiddleware, corsOrigins } = require('./middlewares/cors');
const {
  notFound,
  errorHandler,
  requestIdMiddleware,
} = require('./middlewares/errors');
const {
  securityHeaders,
  secureTransportHeaders,
  enforceHttps,
  proxySecurity,
  parameterProtection,
  validateHttpMethod,
  preventSensitiveCaching,
  payloadGuards,
  appTrustProxyValue,
} = require('./middlewares/security');
const { accessLog } = require('./middlewares/accessLog');
const { globalLimiter, authLimiter } = require('./middlewares/rateLimit');
const { overloadProtection } = require('./middlewares/overload');
const { metricsMiddleware } = require('./middlewares/metrics');
const { pingWithRetry, dbConfig, closePool } = require('./config/db');
const { attachGlucoseHub } = require('./websocket/glucoseHub');
const {
  startNotificationWorkers,
  stopNotificationWorkers,
} = require('./workers/notification.worker');

const healthRoutes = require('./routes/health.routes');
const { liveRouter } = healthRoutes;
const metricsRoutes = require('./routes/metrics.routes');
const internalRoutes = require('./routes/internal.routes');
const authRoutes = require('./routes/auth.routes');
const profileRoutes = require('./routes/profile.routes');
const devicesRoutes = require('./routes/devices.routes');
const sensorsRoutes = require('./routes/sensors.routes');
const sensorSessionsRoutes = require('./routes/sensor-sessions.routes');
const glucoseRoutes = require('./routes/glucose.routes');
const familyRoutes = require('./routes/family.routes');
const { alertsRouter, rulesRouter } = require('./routes/alerts.routes');
const wellnessRoutes = require('./routes/wellness.routes');
const notificationEndpointsRoutes = require('./routes/notification-endpoints.routes');

function createApp() {
  const app = express();

  app.set('trust proxy', appTrustProxyValue());
  app.disable('x-powered-by');

  const overload = overloadProtection();
  app.set('overload', overload);

  // Fast path: method check + liveness before heavy middleware / parsers.
  // Liveness responses set nosniff + no-store themselves.
  app.use(validateHttpMethod);
  app.use(liveRouter);

  app.use(overload);
  app.use(metricsMiddleware);
  app.use(requestIdMiddleware);
  app.use(proxySecurity);
  app.use(enforceHttps);
  app.use(securityHeaders);
  app.use(secureTransportHeaders);
  app.use(preventSensitiveCaching);
  app.use(payloadGuards);

  app.use(accessLog());
  app.use(corsMiddleware());
  app.use(cookieParser());
  app.use(globalLimiter);

  // Body parsers only for API + internal bridge — skip static/health paths.
  const jsonParser = express.json({ limit: env.jsonBodyLimit });
  const urlencodedParser = express.urlencoded({
    extended: true,
    limit: env.urlencodedBodyLimit,
    parameterLimit: env.urlencodedParameterLimit,
  });
  app.use((req, res, next) => {
    const p = (req.path || '').toLowerCase();
    if (!p.startsWith('/api') && !p.startsWith('/internal')) return next();
    jsonParser(req, res, (err) => {
      if (err) return next(err);
      urlencodedParser(req, res, next);
    });
  });
  app.use((req, res, next) => {
    const p = (req.path || '').toLowerCase();
    if (!p.startsWith('/api') && !p.startsWith('/internal')) return next();
    return parameterProtection(req, res, next);
  });

  app.use(metricsRoutes);
  app.use(internalRoutes);
  app.use(healthRoutes);
  app.use('/api/Auth', authLimiter, authRoutes);
  app.use('/api/Profile', profileRoutes);
  app.use('/api/Devices', devicesRoutes);
  app.use('/api/Sensors', sensorsRoutes);
  app.use('/api/sensor', sensorSessionsRoutes);
  app.use('/api/Glucose', glucoseRoutes);
  app.use('/api/Family', familyRoutes);
  app.use('/api/Alerts', alertsRouter);
  app.use('/api/alert-rules', rulesRouter);
  app.use('/api/wellness', wellnessRoutes);
  app.use('/api/notification-endpoints', notificationEndpointsRoutes);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

function shouldRunApi(role) {
  return role === 'all' || role === 'api';
}

function shouldRunWorkers(role) {
  return role === 'all' || role === 'worker';
}

async function startApiServer() {
  const app = createApp();

  const server = http.createServer(
    {
      maxHeaderSize: env.maxHeaderSize,
      keepAliveTimeout: env.keepAliveTimeoutMs,
      headersTimeout: env.headersTimeoutMs,
      requestTimeout: env.requestTimeoutMs,
    },
    app,
  );
  server.maxHeadersCount = env.maxHeadersCount;

  // Sticky cluster workers listen on port 0; primary owns the public port.
  const isClusterWorker = process.env.CGM_CLUSTER_WORKER === '1';
  attachGlucoseHub(server, corsOrigins());

  const port = isClusterWorker ? 0 : env.apiPort;
  const host = env.apiHost;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, env.listenBacklog, () => {
      server.off('error', reject);
      resolve();
    });
  });

  console.log(
    `[API] listening on ${host}:${isClusterWorker ? '(cluster-worker)' : env.apiPort} (pid=${process.pid}, role=${env.processRole})`,
  );

  return server;
}

async function main() {
  await pingWithRetry();
  console.log(`[DB] Connected to ${dbConfig.host}/${dbConfig.database}`);

  if (shouldRunApi(env.processRole)) {
    try {
      const { ensureAuthTables } = require('./utils/ensure-auth-tables');
      await ensureAuthTables();
    } catch (_) {
      // non-fatal
    }
  }

  let server = null;
  if (shouldRunApi(env.processRole)) {
    server = await startApiServer();
  }

  if (shouldRunWorkers(env.processRole)) {
    startNotificationWorkers();
  } else {
    console.log('[API] notification workers disabled (PROCESS_ROLE=api)');
  }

  const shutdown = async (signal) => {
    console.log(`[proc] ${signal} shutting down…`);
    if (shouldRunWorkers(env.processRole)) {
      stopNotificationWorkers();
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    try {
      await closePool();
    } catch (_) {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  if (!shouldRunApi(env.processRole) && shouldRunWorkers(env.processRole)) {
    console.log(`[worker] running (pid=${process.pid})`);
  }

  return server;
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Failed to start:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  createApp,
  main,
  startApiServer,
  shouldRunApi,
  shouldRunWorkers,
};
