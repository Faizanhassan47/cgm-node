'use strict';

const fs = require('fs');
const path = require('path');

let messaging = null;
let initTried = false;
let initError = null;

/** Same pattern as Firebase Console snippet: require("./serviceAccountKey.json") */
function loadServiceAccount() {
  const jsonInline = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (jsonInline && jsonInline.trim()) {
    return JSON.parse(jsonInline);
  }

  const envPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const candidates = [
    envPath,
    path.join(__dirname, '..', '..', 'serviceAccountKey.json'),
    path.join(__dirname, '..', '..', 'firebase-service-account.json'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (fs.existsSync(resolved)) {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      return require(resolved);
    }
  }
  return null;
}

function initFirebase() {
  if (initTried) return messaging;
  initTried = true;

  try {
    // eslint-disable-next-line global-require
    const admin = require('firebase-admin');
    if (admin.apps.length) {
      messaging = admin.messaging();
      return messaging;
    }

    const serviceAccount = loadServiceAccount();
    const projectId =
      process.env.FIREBASE_PROJECT_ID ||
      process.env.GCLOUD_PROJECT ||
      serviceAccount?.project_id ||
      'cgm-app-e9a6c';

    if (serviceAccount) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        projectId,
      });
      messaging = admin.messaging();
      console.log(`[FCM] Firebase Admin ready (project=${projectId}, key file)`);
      return messaging;
    }

    // ADC only if the user already ran: gcloud auth application-default login
    const adcPath = path.join(
      process.env.APPDATA || '',
      'gcloud',
      'application_default_credentials.json',
    );
    const adcExists = Boolean(process.env.APPDATA) && fs.existsSync(adcPath);
    if (!adcExists) {
      initError =
        'No Firebase credentials. Put serviceAccountKey.json in New_node/ OR run: gcloud auth application-default login';
      console.warn(`[FCM] ${initError}`);
      return null;
    }

    admin.initializeApp({
      credential: admin.credential.applicationDefault(),
      projectId,
    });
    messaging = admin.messaging();
    console.log(`[FCM] Firebase Admin ready (project=${projectId}, ADC)`);
    return messaging;
  } catch (err) {
    initError = err.message || String(err);
    console.warn(`[FCM] Init failed: ${initError}`);
    messaging = null;
    return null;
  }
}

function isReady() {
  return Boolean(initFirebase());
}

function status() {
  initFirebase();
  return {
    ready: Boolean(messaging),
    error: messaging ? null : initError,
  };
}

/**
 * Send an FCM push to one device token.
 * @returns {Promise<{ok:boolean, deadToken?:boolean}>}
 */
async function sendToToken(token, { title, body, data = {}, channelId } = {}) {
  const msg = initFirebase();
  if (!msg || !token) return { ok: false };

  const stringData = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v == null) continue;
    stringData[String(k)] = String(v);
  }

  const androidChannel = channelId || 'cgm_urgent_channel';
  try {
    const messageId = await msg.send({
      token,
      notification: {
        title: title || 'Circle',
        body: body || '',
      },
      data: stringData,
      android: {
        priority: 'high',
        notification: {
          channelId: androidChannel,
          sound: 'default',
        },
      },
      apns: {
        payload: {
          aps: {
            sound: 'default',
            'content-available': 1,
          },
        },
      },
    });
    console.log(`[FCM] sent ${messageId}`);
    return { ok: true };
  } catch (err) {
    const code = err?.code || '';
    console.warn(`[FCM] send failed: ${err.message || err}`);
    if (
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token'
    ) {
      return { ok: false, deadToken: true };
    }
    return { ok: false };
  }
}

module.exports = {
  initFirebase,
  isReady,
  status,
  sendToToken,
};
