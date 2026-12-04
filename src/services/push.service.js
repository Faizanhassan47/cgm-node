'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const firebase = require('./firebase.service');
const { publishNotification } = require('../websocket/glucoseHub');

/** In-process dedupe for wellness notification slots. */
const wellnessSent = new Map(); // key -> expiry ms

function presentEndpoint(row) {
  if (!row) return null;
  return {
    id: row.Id,
    userId: row.UserId,
    channel: row.Channel,
    address: row.Address,
    enabled: Boolean(row.Enabled),
    createdAt: row.CreatedAt,
    updatedAt: row.UpdatedAt,
  };
}

async function listEndpoints(userId) {
  const rows = await query(
    'SELECT * FROM NotificationEndpoints WHERE UserId=? ORDER BY Id DESC',
    [userId],
  );
  return rows.map(presentEndpoint);
}

async function upsertEndpoint(userId, body) {
  const channel = String(body.channel || 'Push').trim();
  const address = String(body.address || '').trim();
  const enabled = body.enabled === false || body.enabled === 0 ? 0 : 1;
  if (!['Push', 'SMS'].includes(channel)) {
    throw new HttpError(400, 'channel must be Push or SMS.');
  }
  if (!address) throw new HttpError(400, 'address is required.');

  // Keep a single active Push token per user; leave the incoming address alone.
  if (channel === 'Push') {
    await query(
      `UPDATE NotificationEndpoints
       SET Enabled=0, UpdatedAt=UTC_TIMESTAMP()
       WHERE UserId=? AND Channel=? AND Address<>?`,
      [userId, channel, address],
    );
  }

  // Atomic upsert — avoids ER_DUP_ENTRY when the app registers the same token twice.
  await query(
    `INSERT INTO NotificationEndpoints(UserId, Channel, Address, Enabled, CreatedAt, UpdatedAt)
     VALUES(?,?,?,?,UTC_TIMESTAMP(),UTC_TIMESTAMP())
     ON DUPLICATE KEY UPDATE
       Enabled=VALUES(Enabled),
       UpdatedAt=UTC_TIMESTAMP()`,
    [userId, channel, address, enabled],
  );

  const rows = await query(
    'SELECT * FROM NotificationEndpoints WHERE UserId=? AND Channel=? AND Address=? LIMIT 1',
    [userId, channel, address],
  );
  return presentEndpoint(rows[0]);
}

async function deleteEndpoint(userId, id) {
  const result = await query(
    'DELETE FROM NotificationEndpoints WHERE Id=? AND UserId=?',
    [id, userId],
  );
  if (!result.affectedRows) throw new HttpError(404, 'Endpoint not found.');
  return { message: 'Endpoint deleted.' };
}

async function pushTokensForUser(userId) {
  const rows = await query(
    `SELECT Id, Address FROM NotificationEndpoints
     WHERE UserId=? AND Channel='Push' AND Enabled=1`,
    [userId],
  );
  return rows.map((r) => ({ id: r.Id, token: r.Address }));
}

async function disableToken(token) {
  if (!token) return;
  await query(
    `UPDATE NotificationEndpoints SET Enabled=0, UpdatedAt=UTC_TIMESTAMP()
     WHERE Channel='Push' AND Address=?`,
    [token],
  );
}

/**
 * Primary delivery is WebSocket (works without Firebase credentials).
 * FCM remains best-effort when Admin credentials are configured.
 */
async function sendToUser(
  userId,
  { title, body, data = {}, channelId, alertId = null } = {},
) {
  const uid = Number(userId);
  const payload = {
    id: alertId != null ? `alert:${alertId}` : `push:${uid}:${Date.now()}`,
    alertId: alertId ?? null,
    title: title || 'Circle',
    message: body || '',
    severity: data.severity || (String(data.type || '').includes('wellness') ? 'Warning' : 'Critical'),
    alertType: data.alertType || data.type || 'Push',
    timestamp: new Date().toISOString(),
    isRead: false,
    ...data,
  };

  // 1) Realtime WebSocket — always attempt (app must be connected).
  try {
    publishNotification([uid], payload);
  } catch (err) {
    console.warn('[WS] publish failed:', err.message || err);
  }

  // 2) Optional FCM (background) — skip noise when credentials missing.
  if (!firebase.isReady()) {
    return { sent: 1, failed: 0, channel: 'websocket' };
  }

  const endpoints = await pushTokensForUser(uid);
  let sent = 0;
  let failed = 0;
  for (const ep of endpoints) {
    const result = await firebase.sendToToken(ep.token, {
      title,
      body,
      data,
      channelId,
    });
    const ok = result?.ok === true;
    const dead = result?.deadToken === true;
    if (ok) {
      sent += 1;
      if (alertId != null) {
        await query(
          `INSERT INTO AlertDeliveryHistory
            (AlertId, Channel, Destination, SentAt, DeliveredAt, Status, FailureReason)
           VALUES(?,?,?,UTC_TIMESTAMP(),UTC_TIMESTAMP(),'Delivered',NULL)`,
          [alertId, 'Push', ep.token],
        ).catch(() => {});
      }
    } else {
      failed += 1;
      if (dead) await disableToken(ep.token);
      if (alertId != null) {
        await query(
          `INSERT INTO AlertDeliveryHistory
            (AlertId, Channel, Destination, SentAt, DeliveredAt, Status, FailureReason)
           VALUES(?,?,?,UTC_TIMESTAMP(),NULL,'Failed',?)`,
          [alertId, 'Push', ep.token, dead ? 'Invalid token' : 'FCM send failed'],
        ).catch(() => {});
      }
    }
  }
  return { sent: sent + 1, failed, channel: sent ? 'websocket+fcm' : 'websocket' };
}

async function enqueueAlert(alertId) {
  // Idempotent when a Pending/Processing row already exists for this alert.
  await query(
    `INSERT INTO AlertQueue(AlertId, Status, RetryCount, CreatedAt)
     SELECT ?, 'Pending', 0, UTC_TIMESTAMP()
     FROM DUAL
     WHERE NOT EXISTS (
       SELECT 1 FROM AlertQueue
       WHERE AlertId = ? AND Status IN ('Pending', 'Processing')
     )`,
    [alertId, alertId],
  );
}

/** Returns true once per user/kind/slot (deduped in memory for this process). */
async function claimMarkWellnessSlot(userId, kind, slotKey) {
  const key = `${userId}|${kind}|${slotKey}`;
  const now = Date.now();
  // Drop expired entries occasionally.
  if (wellnessSent.size > 5000) {
    for (const [k, exp] of wellnessSent) {
      if (exp <= now) wellnessSent.delete(k);
    }
  }
  if (wellnessSent.has(key)) return false;
  wellnessSent.set(key, now + 2 * 60 * 60 * 1000);
  return true;
}

module.exports = {
  listEndpoints,
  upsertEndpoint,
  deleteEndpoint,
  sendToUser,
  enqueueAlert,
  claimMarkWellnessSlot,
  pushTokensForUser,
};
