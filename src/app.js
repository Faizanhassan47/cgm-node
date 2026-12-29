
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
const { randomUUID } = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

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
const { activityCapture } = require('./middlewares/activityCapture');
const { globalLimiter, authLimiter } = require('./middlewares/rateLimit');
const { overloadProtection } = require('./middlewares/overload');
const { metricsMiddleware } = require('./middlewares/metrics');
const { pingWithRetry, dbConfig, closePool } = require('./config/db');
const { attachGlucoseHub } = require('./websocket/glucoseHub');
const {
  ensureActivityLogsTable,
} = require('./services/activity.service');

const {
  startNotificationWorkers,
  stopNotificationWorkers,
} = require('./workers/notification.worker');
const {
  syncExpiredSensorsAndDevices,
} = require('./services/sensor-expiry.service');

// ======================================================
// ROUTES
// ======================================================

const healthRoutes = require('./routes/health.routes');
const { liveRouter } = healthRoutes;
const metricsRoutes = require('./routes/metrics.routes');
const internalRoutes = require('./routes/internal.routes');
const authRoutes = require('./routes/auth.routes');
const profileRoutes = require('./routes/profile.routes');
const adminRoutes = require('./routes/admin.routes');
const devicesRoutes = require('./routes/devices.routes');
const deviceHardwareRoutes = require('./routes/device-hardware.routes');
const sensorsRoutes = require('./routes/sensors.routes');
const sensorSessionsRoutes = require('./routes/sensor-sessions.routes');
const glucoseRoutes = require('./routes/glucose.routes');
const familyRoutes = require('./routes/family.routes');
const { alertsRouter, rulesRouter } = require('./routes/alerts.routes');
const wellnessRoutes = require('./routes/wellness.routes');
const homeRoutes = require('./routes/home.routes');
const notificationEndpointsRoutes = require('./routes/notification-endpoints.routes');
const apkDownloadRoutes = require('./routes/apk-download.routes');

// ======================================================
// CENTRALIZED API LOGGING
// ======================================================

const requestContext = new AsyncLocalStorage();

const colors = {
  reset: '\x1b[0m',
  blue: '\x1b[34m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
  gray: '\x1b[90m',
  white: '\x1b[37m',
};

// Prevent control characters from corrupting terminal logs.
function safeLog(value) {
  return String(value ?? '')
    .replace(/[\x00-\x1F\x7F-\x9F]/g, '')
    .slice(0, 500);
}

function printLog(color, type, message) {
  const context = requestContext.getStore();
  const traceId = context?.traceId || 'SYSTEM';
  const timestamp = new Date().toISOString();

  console.log(
    `${colors.gray}${timestamp}${colors.reset} ` +
    `${colors[color]}[${type}]${colors.reset} ` +
    `[${traceId}] ${safeLog(message)}`
  );
}

// Identify the intended HTTP operation.
function getOperation(method) {
  switch (method) {
    case 'GET':
      return 'READ / RETRIEVE DATA';

    case 'POST':
      return 'SUBMIT / PROCESS DATA';

    case 'PUT':
      return 'REPLACE DATA';

    case 'PATCH':
      return 'UPDATE DATA';

    case 'DELETE':
      return 'DELETE DATA';

    case 'OPTIONS':
      return 'CORS PREFLIGHT';

    case 'HEAD':
      return 'CHECK RESOURCE';

    default:
      return 'UNKNOWN OPERATION';
  }
}

// ======================================================
// REQUEST TRACE MIDDLEWARE
// ======================================================

function requestTrace(req, res, next) {
  const traceId = randomUUID();
  const startTime = process.hrtime.bigint();

  const context = {
    traceId,
    method: req.method,
    routeFile: null,
    operation: getOperation(req.method),
  };

  requestContext.run(context, () => {
    req.traceId = traceId;

    // Avoid logging query strings or raw path parameters.
    printLog('blue', 'REQUEST', `${req.method} incoming request`);

    printLog(
      'cyan',
      'OPERATION',
      context.operation
    );

    // Log completed HTTP response.
    res.once('finish', () => {
      requestContext.run(context, () => {
        const duration =
          Number(process.hrtime.bigint() - startTime) / 1e6;

        const statusCode = res.statusCode;

        const matchedPath = req.route?.path
          ? `${context.mountPath || ''}${req.route.path}`
          : context.mountPath || 'Unmatched or early response';

        printLog(
          'magenta',
          'ENDPOINT',
          `${req.method} ${matchedPath}`
        );

        if (context.routeFile) {
          printLog(
            'magenta',
            'HANDLER',
            context.routeFile
          );
        }

        if (statusCode >= 500) {
          printLog(
            'red',
            'FAILED',
            `${statusCode} ${res.statusMessage}`
          );
        } else if (statusCode >= 400) {
          printLog(
            'yellow',
            'REJECTED',
            `${statusCode} ${res.statusMessage}`
          );
        } else if (statusCode >= 300) {
          printLog(
            'cyan',
            'REDIRECT',
            `${statusCode} ${res.statusMessage}`
          );
        } else {
          printLog(
            'green',
            'SUCCESS',
            `${statusCode} ${res.statusMessage}`
          );
        }

        printLog(
          'white',
          'DURATION',
          `${duration.toFixed(2)} ms`
        );

        console.log(
          `${colors.gray}--------------------------------------------------${colors.reset}`
        );
      });
    });

    // Log disconnected or aborted requests.
    res.once('close', () => {
      if (!res.writableFinished) {
        requestContext.run(context, () => {
          printLog(
            'red',
            'ABORTED',
            'Connection closed before response completed'
          );
        });
      }
    });

    next();
  });
}

// ======================================================
// ROUTE TRACE MIDDLEWARE
// ======================================================

function traceRoute(fileName, mountPath) {
  return (req, res, next) => {
    const context = requestContext.getStore();

    if (context) {
      context.routeFile = fileName;
      context.mountPath = mountPath;
    }

    printLog(
      'magenta',
      'ROUTE',
      `${req.method} ${mountPath}`
    );

    printLog(
      'magenta',
      'FILE',
      `src/routes/${fileName}`
    );

    printLog(
      'yellow',
      'PROCESSING',
      `Entering ${fileName}`
    );

    next();
  };
}

// ======================================================
// ERROR TRACE MIDDLEWARE
// ======================================================

function traceError(err, req, res, next) {
  const context = requestContext.getStore();

  printLog(
    'red',
    'ERROR',
    `Error type: ${err.name || 'Error'}`
  );

  printLog(
    'red',
    'ERROR SOURCE',
    context?.routeFile || 'Application middleware'
  );

  printLog(
    'red',
    'ERROR STATUS',
    err.statusCode || err.status || 500
  );

  // Forward error to the existing error handler.
  next(err);
}

// ======================================================
// EXPRESS APPLICATION
// ======================================================

function createApp() {
  const app = express();

  app.set('trust proxy', appTrustProxyValue());
  app.disable('x-powered-by');

  // Trace every incoming Express request.
  app.use(requestTrace);

  const overload = overloadProtection();
  app.set('overload', overload);

  // Fast path: method check + liveness.
  app.use(validateHttpMethod);
  app.use(liveRouter);

  // ====================================================
  // SECURITY AND GLOBAL MIDDLEWARE
  // ====================================================

  app.use(overload);
  app.use(metricsMiddleware);
  app.use(requestIdMiddleware);
  app.use(proxySecurity);
  app.use(enforceHttps);
  app.use(securityHeaders);
  app.use(secureTransportHeaders);
  app.use(preventSensitiveCaching);
  app.use(payloadGuards);

  // Existing access logging.
  app.use(accessLog());

  app.use(corsMiddleware());
  app.use(cookieParser());
  app.use(globalLimiter);

  // ====================================================
  // BODY PARSERS
  // ====================================================

  const jsonParser = express.json({
    limit: env.jsonBodyLimit,
  });

  const urlencodedParser = express.urlencoded({
    extended: true,
    limit: env.urlencodedBodyLimit,
    parameterLimit: env.urlencodedParameterLimit,
  });

  app.use((req, res, next) => {
    const p = (req.path || '').toLowerCase();

    if (
      !p.startsWith('/api') &&
      !p.startsWith('/internal')
    ) {
      return next();
    }

    jsonParser(req, res, (err) => {
      if (err) return next(err);

      urlencodedParser(req, res, next);
    });
  });

  app.use((req, res, next) => {
    const p = (req.path || '').toLowerCase();

    if (
      !p.startsWith('/api') &&
      !p.startsWith('/internal')
    ) {
      return next();
    }

    return parameterProtection(req, res, next);
  });

  // Persist human-readable activity for admin Logs page.
  app.use(activityCapture());

  // ====================================================
  // SYSTEM ROUTES
  // ====================================================

  app.use(metricsRoutes);
  app.use(internalRoutes);
  app.use(healthRoutes);

  // ====================================================
  // AUTHENTICATION APIs
  // ====================================================

  app.use(
    '/api/Auth',
    traceRoute('auth.routes.js', '/api/Auth'),
    authLimiter,
    authRoutes
  );

  // ====================================================
  // PROFILE APIs
  // ====================================================

  app.use(
    '/api/Profile',
    traceRoute('profile.routes.js', '/api/Profile'),
    profileRoutes
  );

  // ====================================================
  // ADMIN APIs (Role = Admin)
  // ====================================================

  app.use(
    '/api/Admin',
    traceRoute('admin.routes.js', '/api/Admin'),
    adminRoutes
  );

  // ====================================================
  // DEVICE APIs
  // ====================================================

  app.use(
    '/api/Devices',
    traceRoute('devices.routes.js', '/api/Devices'),
    devicesRoutes
  );

  app.use(
    '/api/DeviceHardware',
    traceRoute('device-hardware.routes.js', '/api/DeviceHardware'),
    deviceHardwareRoutes
  );

  // ====================================================
  // SENSOR APIs
  // ====================================================

  app.use(
    '/api/Sensors',
    traceRoute('sensors.routes.js', '/api/Sensors'),
    sensorsRoutes
  );

  // ====================================================
  // SENSOR SESSION APIs
  // ====================================================

  app.use(
    '/api/sensor',
    traceRoute('sensor-sessions.routes.js', '/api/sensor'),
    sensorSessionsRoutes
  );

  // ====================================================
  // GLUCOSE APIs
  // ====================================================

  app.use(
    '/api/Glucose',
    traceRoute('glucose.routes.js', '/api/Glucose'),
    glucoseRoutes
  );

  // ====================================================
  // FAMILY APIs
  // ====================================================

  app.use(
    '/api/Family',
    traceRoute('family.routes.js', '/api/Family'),
    familyRoutes
  );

  // ====================================================
  // ALERT APIs
  // ====================================================

  app.use(
    '/api/Alerts',
    traceRoute('alerts.routes.js', '/api/Alerts'),
    alertsRouter
  );

  app.use(
    '/api/alert-rules',
    traceRoute('alerts.routes.js', '/api/alert-rules'),
    rulesRouter
  );

  // ====================================================
  // HOME DASHBOARD (aggregated Home screen payload)
  // ====================================================

  app.use(
    '/api/home',
    traceRoute('home.routes.js', '/api/home'),
    homeRoutes
  );

  // ====================================================
  // WELLNESS APIs
  // ====================================================

  app.use(
    '/api/wellness',
    traceRoute('wellness.routes.js', '/api/wellness'),
    wellnessRoutes
  );

  // ====================================================
  // NOTIFICATION APIs
  // ====================================================

  app.use(
    '/api/notification-endpoints',
    traceRoute(
      'notification-endpoints.routes.js',
      '/api/notification-endpoints'
    ),
    notificationEndpointsRoutes
  );

  // ====================================================
  // APK DOWNLOAD (public — Circle Android install package)
  // ====================================================

  app.use(
    '/api/apk-download',
    traceRoute('apk-download.routes.js', '/api/apk-download'),
    apkDownloadRoutes
  );

  // ====================================================
  // ERROR HANDLING
  // ====================================================

  app.use(notFound);
  app.use(traceError);
  app.use(errorHandler);

  return app;
}

// ======================================================
// PROCESS ROLE CONFIGURATION
// ======================================================

function shouldRunApi(role) {
  return role === 'all' || role === 'api';
}

function shouldRunWorkers(role) {
  return role === 'all' || role === 'worker';
}

// ======================================================
// HTTP SERVER
// ======================================================

async function startApiServer() {
  const app = createApp();

  const server = http.createServer(
    {
      maxHeaderSize: env.maxHeaderSize,
      keepAliveTimeout: env.keepAliveTimeoutMs,
      headersTimeout: env.headersTimeoutMs,
      requestTimeout: env.requestTimeoutMs,
    },
    app
  );

  server.maxHeadersCount = env.maxHeadersCount;

  // Sticky cluster workers listen on port 0.
  const isClusterWorker =
    process.env.CGM_CLUSTER_WORKER === '1';

  attachGlucoseHub(server, corsOrigins());

  const port = isClusterWorker ? 0 : env.apiPort;
  const host = env.apiHost;

  await new Promise((resolve, reject) => {
    server.once('error', reject);

    server.listen(
      port,
      host,
      env.listenBacklog,
      () => {
        server.off('error', reject);
        resolve();
      }
    );
  });

  console.log(
    `[API] listening on ${host}:${
      isClusterWorker
        ? '(cluster-worker)'
        : env.apiPort
    } (pid=${process.pid}, role=${env.processRole})`
  );

  return server;
}

// ======================================================
// APPLICATION STARTUP
// ======================================================

/**
 * Hostinger Node hosting requires server.listen() within ~3 seconds.
 * Do NOT gate startup behind `require.main === module` (unsupported there).
 * Do NOT await slow DB/schema work before listen().
 */
let startPromise = null;
let shutdownRegistered = false;

async function main() {
  if (startPromise) return startPromise;
  startPromise = runMain();
  return startPromise;
}

async function runMain() {
  const t0 = Date.now();
  const ms = () => Date.now() - t0;

  console.log('[boot] starting', {
    pid: process.pid,
    role: env.processRole,
    nodeEnv: env.nodeEnv,
    port: env.apiPort,
    host: env.apiHost,
    requireMain: require.main === module,
    entry: require.main?.filename || null,
  });

  let server = null;
  let sensorExpiryTimer = null;

  try {
    // 1) Bind HTTP immediately so /health answers and Hostinger is happy.
    if (shouldRunApi(env.processRole)) {
      console.log(`[boot +${ms()}ms] calling listen()…`);
      try {
        server = await startApiServer();
        console.log(`[boot +${ms()}ms] listen() OK`);
      } catch (err) {
        console.error(
          `[boot +${ms()}ms] listen() FAILED:`,
          err && (err.code || err.message || err),
        );
        if (err && err.stack) console.error(err.stack);
        throw err;
      }
    } else {
      console.log(
        `[boot +${ms()}ms] skipping HTTP listen (PROCESS_ROLE=${env.processRole})`,
      );
    }

    // 2) Database after listen — Hostinger DB RTT can exceed the 3s listen window.
    console.log(`[boot +${ms()}ms] database ping…`, {
      host: dbConfig.host,
      database: dbConfig.database,
      user: dbConfig.user,
      port: dbConfig.port,
    });
    try {
      await pingWithRetry();
      console.log(
        `[boot +${ms()}ms] DB Connected to ${dbConfig.host}/${dbConfig.database}`,
      );
    } catch (err) {
      // Keep serving /health/live so the process stays up; /health/ready will fail.
      console.error(
        `[boot +${ms()}ms] DB ping FAILED (API still listening):`,
        err && (err.code || err.message || err),
      );
      if (err && err.stack) console.error(err.stack);
      console.error(
        '[boot] Check Hostinger panel env: DB_CONNECTION_STRING / DB_HOST / DB_USER / DB_PASSWORD / DB_NAME',
      );
    }

    // 3) Non-fatal schema ensures
    if (shouldRunApi(env.processRole)) {
      try {
        const { ensureAuthTables } = require('./utils/ensure-auth-tables');
        const {
          ensureSensorSessionColumns,
        } = require('./utils/ensure-sensor-session-columns');

        await ensureAuthTables();
        await ensureSensorSessionColumns();
        await ensureActivityLogsTable();
        console.log(`[boot +${ms()}ms] schema ensures done`);
      } catch (err) {
        console.warn(
          `[boot +${ms()}ms] schema ensure non-fatal:`,
          err && (err.message || err),
        );
      }
    }

    if (shouldRunWorkers(env.processRole)) {
      startNotificationWorkers();
      console.log(`[boot +${ms()}ms] notification workers started`);
    } else {
      console.log(
        `[boot +${ms()}ms] notification workers disabled (PROCESS_ROLE=api)`,
      );
    }

    const runSensorExpirySync = async () => {
      try {
        const result = await syncExpiredSensorsAndDevices();
        if (result.sensors || result.sessions || result.devices) {
          console.log('[sensor-expiry]', result);
        }
      } catch (err) {
        console.warn('[sensor-expiry]', err && (err.message || err));
      }
    };
    await runSensorExpirySync();
    sensorExpiryTimer = setInterval(() => {
      void runSensorExpirySync();
    }, 60_000);
    if (typeof sensorExpiryTimer.unref === 'function') sensorExpiryTimer.unref();

    if (!shutdownRegistered) {
      shutdownRegistered = true;
      const shutdown = async (signal) => {
        console.log(`[proc] ${signal} shutting down…`);
        if (shouldRunWorkers(env.processRole)) {
          stopNotificationWorkers();
        }
        if (sensorExpiryTimer) {
          clearInterval(sensorExpiryTimer);
          sensorExpiryTimer = null;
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
    }

    if (
      !shouldRunApi(env.processRole) &&
      shouldRunWorkers(env.processRole)
    ) {
      console.log(`[worker] running (pid=${process.pid})`);
    }

    console.log(`[boot +${ms()}ms] startup complete`);
    return server;
  } catch (err) {
    console.error(
      `[boot +${ms()}ms] FATAL startup error:`,
      err && (err.stack || err.message || err),
    );
    throw err;
  }
}

// ======================================================
// ENTRY POINT (Hostinger-compatible — no require.main guard)
// ======================================================

main().catch((err) => {
  console.error(
    '[boot] Failed to start:',
    err && (err.stack || err.message || err),
  );
  process.exit(1);
});

// ======================================================
// EXPORTS
// ======================================================

module.exports = {
  createApp,
  main,
  startApiServer,
  shouldRunApi,
  shouldRunWorkers,
  requestContext,
  printLog,
};
