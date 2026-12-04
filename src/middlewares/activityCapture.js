'use strict';

const { recordActivitySafe } = require('../services/activity.service');
const { clientIp } = require('./audit');

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Paths we never persist (noise / sensitive / logged in services). */
const SKIP_PATH =
  /^\/api\/(Admin\/logs|health|metrics|internal)/i;

/** Auth successes are recorded in auth.service with a real userId. */
const SKIP_AUTH_SERVICE_LOGGED =
  /^\/api\/Auth\/(login|register|social|verify-email)$/i;

/**
 * Map method+path → friendly category / action / summary.
 * Keep summaries plain-English for the admin Logs page.
 */
function describe(req) {
  const method = String(req.method || '').toUpperCase();
  const path = String(req.originalUrl || req.url || req.path || '')
    .split('?')[0]
    .replace(/\/+$/, '') || '/';
  const key = `${method} ${path}`;

  const rules = [
    {
      re: /^POST \/api\/Auth\/login$/i,
      category: 'auth',
      action: 'login',
      summary: 'Signed in',
    },
    {
      re: /^POST \/api\/Auth\/register$/i,
      category: 'auth',
      action: 'register',
      summary: 'Registered a new account',
    },
    {
      re: /^POST \/api\/Auth\/social$/i,
      category: 'auth',
      action: 'social_login',
      summary: 'Signed in with Google',
    },
    {
      re: /^POST \/api\/Auth\/logout(-all)?$/i,
      category: 'auth',
      action: 'logout',
      summary: 'Signed out',
    },
    {
      re: /^POST \/api\/Auth\/forgot-password$/i,
      category: 'auth',
      action: 'forgot_password',
      summary: 'Requested password reset',
    },
    {
      re: /^POST \/api\/Auth\/reset-password$/i,
      category: 'auth',
      action: 'reset_password',
      summary: 'Reset password',
    },
    {
      re: /^POST \/api\/Auth\/change-password$/i,
      category: 'auth',
      action: 'change_password',
      summary: 'Changed password',
    },
    {
      re: /^POST \/api\/Auth\/verify-email$/i,
      category: 'auth',
      action: 'verify_email',
      summary: 'Verified email',
    },
    {
      re: /^DELETE \/api\/Auth\/account$/i,
      category: 'auth',
      action: 'delete_account',
      summary: 'Deleted account',
    },
    {
      re: /^POST \/api\/Glucose\/measurement$/i,
      category: 'glucose',
      action: 'glucose_add',
      summary: 'Added a glucose reading',
    },
    {
      re: /^POST \/api\/Glucose\/sync-bulk$/i,
      category: 'glucose',
      action: 'glucose_sync',
      summary: (r) => {
        const list =
          r.body?.measurements ||
          r.body?.items ||
          r.body?.readings ||
          (Array.isArray(r.body) ? r.body : null);
        const n = Array.isArray(list) ? list.length : null;
        return n != null
          ? `Synced ${n} glucose reading${n === 1 ? '' : 's'}`
          : 'Synced glucose readings';
      },
    },
    {
      re: /^POST \/api\/Sensors\/start$/i,
      category: 'sensor',
      action: 'sensor_start',
      summary: 'Started a sensor',
    },
    {
      re: /^POST \/api\/Sensors\/stop$/i,
      category: 'sensor',
      action: 'sensor_stop',
      summary: 'Stopped a sensor',
    },
    {
      re: /^POST \/api\/Sensors\/calibrate$/i,
      category: 'sensor',
      action: 'sensor_calibrate',
      summary: 'Calibrated a sensor',
    },
    {
      re: /^POST \/api\/Devices\/register$/i,
      category: 'device',
      action: 'device_register',
      summary: 'Registered a device',
    },
    {
      re: /^PUT \/api\/Devices\/\d+/i,
      category: 'device',
      action: 'device_update',
      summary: 'Updated a device',
    },
    {
      re: /^DELETE \/api\/Devices\/\d+/i,
      category: 'device',
      action: 'device_remove',
      summary: 'Removed a device',
    },
    {
      re: /^POST \/api\/Family/i,
      category: 'family',
      action: 'family_update',
      summary: 'Updated family / sharing',
    },
    {
      re: /^POST \/api\/Alerts/i,
      category: 'alert',
      action: 'alert_action',
      summary: 'Alert action',
    },
    {
      re: /^POST \/api\/wellness/i,
      category: 'wellness',
      action: 'wellness_update',
      summary: 'Updated wellness data',
    },
    {
      re: /^PUT \/api\/Profile/i,
      category: 'profile',
      action: 'profile_update',
      summary: 'Updated profile',
    },
    {
      re: /^POST \/api\/Profile/i,
      category: 'profile',
      action: 'profile_update',
      summary: 'Updated profile',
    },
    {
      re: /^POST \/api\/Admin\/users$/i,
      category: 'admin',
      action: 'admin_create_user',
      summary: 'Admin created an account',
    },
    {
      re: /^POST \/api\/Admin\/users\/\d+\/reset-password$/i,
      category: 'admin',
      action: 'admin_reset_password',
      summary: 'Admin reset a user password',
    },
  ];

  for (const rule of rules) {
    if (rule.re.test(key)) {
      return {
        category: rule.category,
        action: rule.action,
        summary:
          typeof rule.summary === 'function' ? rule.summary(req) : rule.summary,
      };
    }
  }

  // Generic fallback for other mutating API calls.
  const segment = path.replace(/^\/api\//i, '').split('/')[0] || 'api';
  return {
    category: String(segment).toLowerCase().slice(0, 32) || 'api',
    action: `${method.toLowerCase()}_${segment}`.slice(0, 64),
    summary: `${method} ${path}`.slice(0, 512),
  };
}

function scrubDetails(req) {
  const body = req.body && typeof req.body === 'object' ? { ...req.body } : null;
  if (!body) return null;
  const blocked = [
    'password',
    'newPassword',
    'oldPassword',
    'currentPassword',
    'confirmPassword',
    'token',
    'refreshToken',
    'accessToken',
    'otp',
    'otpCode',
    'code',
    'idToken',
  ];
  for (const key of Object.keys(body)) {
    if (blocked.some((b) => b.toLowerCase() === key.toLowerCase())) {
      body[key] = '[redacted]';
    }
  }
  // Keep details small — drop huge measurement arrays.
  if (Array.isArray(body.measurements) && body.measurements.length > 3) {
    body.measurements = `[${body.measurements.length} items]`;
  }
  if (Array.isArray(body.items) && body.items.length > 3) {
    body.items = `[${body.items.length} items]`;
  }
  if (Array.isArray(body.readings) && body.readings.length > 3) {
    body.readings = `[${body.readings.length} items]`;
  }
  return body;
}

/**
 * Capture successful write/auth API activity into ActivityLogs.
 */
function activityCapture() {
  return (req, res, next) => {
    const pathOnly = String(req.originalUrl || req.url || req.path || '').split(
      '?',
    )[0];
    if (!pathOnly.toLowerCase().startsWith('/api')) return next();
    if (SKIP_PATH.test(pathOnly)) return next();
    if (SKIP_AUTH_SERVICE_LOGGED.test(pathOnly)) return next();

    const method = String(req.method || '').toUpperCase();
    const isAuthWrite =
      /^\/api\/Auth\//i.test(pathOnly) && WRITE_METHODS.has(method);
    if (!WRITE_METHODS.has(method) && !isAuthWrite) return next();
    // Skip token refresh noise.
    if (/^\/api\/Auth\/refresh-token$/i.test(pathOnly)) return next();

    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      const meta = describe(req);
      const userId = req.user?.sub ?? null;
      const actorEmail =
        req.user?.email ||
        (typeof req.body?.email === 'string' ? req.body.email : null);
      const actorName =
        typeof req.body?.fullName === 'string' ? req.body.fullName : null;

      recordActivitySafe({
        userId,
        actorEmail,
        actorName,
        category: meta.category,
        action: meta.action,
        summary: meta.summary,
        method,
        path: pathOnly,
        statusCode: res.statusCode,
        ipAddress: clientIp(req),
        details: scrubDetails(req),
      });
    });

    next();
  };
}

module.exports = { activityCapture, describe };
