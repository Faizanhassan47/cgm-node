
'use strict';

const express = require('express');
const cookieParser = require('cookie-parser');
const { corsMiddleware } = require('./middlewares/cors');
const { notFound, errorHandler } = require('./middlewares/errors');

const healthRoutes = require('./routes/health.routes');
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

  app.set('trust proxy', 1);

  // Global API Request and Response Logger
  app.use((req, res, next) => {
    const startTime = Date.now();
    const endpoint = req.path;
    const method = req.method;

    const logBodies =
      process.env.NODE_ENV !== 'production' &&
      process.env.API_LOG_BODY === 'true';

    let responseBody;

    const originalJson = res.json;

    res.json = function (body) {
      if (logBodies) {
        responseBody = body;
      }

      return originalJson.call(this, body);
    };

    console.log('\n========== API REQUEST ==========');
    console.log('Timestamp:', new Date().toISOString());
    console.log('Method:', method);
    console.log('Endpoint:', endpoint);

    res.on('finish', () => {
      const duration = Date.now() - startTime;

      console.log('\n========== API RESPONSE =========');
      console.log('Timestamp:', new Date().toISOString());
      console.log('Method:', method);
      console.log('Endpoint:', endpoint);
      console.log('Status Code:', res.statusCode);
      console.log('Execution Time:', `${duration}ms`);

      if (logBodies) {
        console.log('Query Parameters:', req.query);
        console.log('Request Body:', req.body);
        console.log(
          'Response Body:',
          JSON.stringify(responseBody, null, 2)
        );
      }

      console.log('=================================\n');
    });

    res.on('close', () => {
      if (!res.writableFinished) {
        console.warn(
          `[API ABORTED] ${method} ${endpoint}`
        );
      }
    });

    next();
  });

  app.use(corsMiddleware());
  app.use(cookieParser());
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Health
  app.use(healthRoutes);

  // API routes
  app.use('/api/Auth', authRoutes);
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

module.exports = { createApp };
