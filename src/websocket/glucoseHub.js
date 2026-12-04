'use strict';

const http = require('http');
const { Server } = require('socket.io');
const { verifyToken } = require('../middlewares/auth');
const { corsOriginChecker } = require('../middlewares/cors');
const { audit } = require('../middlewares/audit');
const { query } = require('../config/db');

/** @type {import('socket.io').Namespace | null} */
let ioNamespace = null;
/** @type {import('socket.io').Server | null} */
let ioServer = null;
let activeConnections = 0;
let clusterAdapterEnabled = false;

function userRoom(userId) {
  return `user_${userId}`;
}

function familyRoom(familyId) {
  return `family_${familyId}`;
}

function getActiveConnectionCount() {
  return activeConnections;
}

/**
 * Socket.IO hub for realtime glucose + alert notifications.
 *
 * Server -> client:
 *   ReceiveGlucoseUpdate  - live reading for a family circle
 *   ReceiveNotification   - alert for a specific user
 *
 * Client -> server:
 *   JoinFamily            - join family_{id} room
 */
function attachGlucoseHub(httpServer, _corsOrigins) {
  const io = new Server(httpServer, {
    cors: {
      origin: corsOriginChecker(),
      credentials: true,
    },
    // Bound per-message buffer to reduce slow-client memory pressure.
    maxHttpBufferSize: Number(process.env.WS_MAX_HTTP_BUFFER || 1e5),
    pingInterval: Number(process.env.WS_PING_INTERVAL_MS || 25_000),
    pingTimeout: Number(process.env.WS_PING_TIMEOUT_MS || 20_000),
    perMessageDeflate: false,
  });

  // Cluster workers: share Socket.IO rooms/events without Redis.
  // setupPrimary() runs in cluster.js primary; workers only attach createAdapter().
  if (
    process.env.CGM_CLUSTER_WORKER === '1' &&
    String(process.env.WS_CLUSTER_ADAPTER || '1') !== '0'
  ) {
    try {
      const { createAdapter } = require('@socket.io/cluster-adapter');
      io.adapter(createAdapter());
      clusterAdapterEnabled = true;
      console.log('[WS] @socket.io/cluster-adapter enabled');
    } catch (err) {
      console.warn(
        '[WS] cluster-adapter unavailable; WS events stay process-local:',
        err.message || err,
      );
    }
  }

  ioServer = io;
  const nsp = io.of('/hubs/glucose');
  ioNamespace = nsp;

  nsp.use(async (socket, next) => {
    try {
      const raw = String(
        socket.handshake.auth?.token ||
          socket.handshake.headers?.authorization ||
          socket.handshake.query?.token ||
          '',
      )
        .replace(/^Bearer\s+/i, '')
        .trim();
      if (!raw) {
        audit('ws_auth_missing_token', { id: socket.id });
        return next(new Error('Unauthorized'));
      }

      const payload = verifyToken(raw);
      if (payload.token_type === 'refresh') {
        audit('ws_auth_refresh_as_access', { id: socket.id });
        return next(new Error('Unauthorized'));
      }

      const userId = Number(payload.sub);
      const rows = await query(
        'SELECT Id, IsActive, TokenVersion FROM Users WHERE Id=?',
        [userId],
      );
      if (!rows.length || !rows[0].IsActive) {
        audit('ws_auth_inactive', { userId });
        return next(new Error('Unauthorized'));
      }
      if (
        payload.token_version != null &&
        Number(rows[0].TokenVersion) !== Number(payload.token_version)
      ) {
        audit('ws_auth_token_version', { userId });
        return next(new Error('Unauthorized'));
      }

      socket.data.userId = userId;
      return next();
    } catch {
      audit('ws_auth_invalid_token', { id: socket.id });
      return next(new Error('Unauthorized'));
    }
  });

  nsp.on('connection', async (socket) => {
    const userId = Number(socket.data.userId);
    activeConnections += 1;
    socket.on('disconnect', () => {
      activeConnections = Math.max(0, activeConnections - 1);
    });

    await socket.join(userRoom(userId));

    try {
      const families = await query(
        `SELECT f.Id AS Id FROM Families f
         LEFT JOIN FamilyMembers m ON m.FamilyId=f.Id AND m.UserId=? AND m.Status='Active'
         WHERE f.IsActive=1 AND (f.OwnerUserId=? OR m.Id IS NOT NULL)`,
        [userId, userId],
      );
      for (const row of families) {
        const id = Number(row.Id);
        if (id > 0) await socket.join(familyRoom(id));
      }
    } catch (err) {
      console.warn('[WS] auto JoinFamily failed:', err.message);
    }

    socket.on('JoinFamily', async (familyId, ack) => {
      try {
        const id = Number(familyId);
        if (!userId || !id) {
          if (typeof ack === 'function') {
            ack({ error: 'Unauthorized or invalid family ID' });
          }
          return;
        }

        const allowed = await query(
          `SELECT f.Id FROM Families f
           LEFT JOIN FamilyMembers m ON m.FamilyId=f.Id AND m.UserId=? AND m.Status='Active'
           WHERE f.Id=? AND f.IsActive=1 AND (f.OwnerUserId=? OR m.Id IS NOT NULL)
           LIMIT 1`,
          [userId, id, userId],
        );
        if (!allowed.length) {
          if (typeof ack === 'function') {
            ack({
              error:
                'Forbidden: You are not an active member of this family circle.',
            });
          }
          return;
        }

        await socket.join(familyRoom(id));
        if (typeof ack === 'function') ack({ joined: id });
      } catch (err) {
        if (typeof ack === 'function') {
          ack({ error: err.message || 'Join failed' });
        }
      }
    });
  });

  return io;
}

function bridgeUrl() {
  return String(process.env.WS_BRIDGE_URL || '').trim().replace(/\/$/, '');
}

function bridgeToken() {
  return String(process.env.INTERNAL_API_TOKEN || '').trim();
}

/**
 * When this process has no Socket.IO namespace (worker-only), forward to the API
 * via an authenticated internal HTTP bridge. No Redis required.
 */
function bridgePublish(event, body) {
  const base = bridgeUrl();
  const token = bridgeToken();
  if (!base || !token) return;

  const payload = Buffer.from(JSON.stringify({ event, ...body }));
  const url = new URL(`${base}/internal/ws/publish`);
  const req = http.request(
    {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        Authorization: `Bearer ${token}`,
      },
      timeout: 2_000,
    },
    (res) => {
      res.resume();
    },
  );
  req.on('error', (err) => {
    console.warn('[WS] bridge publish failed:', err.message || err);
  });
  req.write(payload);
  req.end();
}

function publishGlucoseUpdate(familyIds, payload) {
  if (ioNamespace) {
    for (const id of familyIds || []) {
      if (id == null) continue;
      ioNamespace.to(familyRoom(id)).emit('ReceiveGlucoseUpdate', payload);
    }
    return;
  }
  bridgePublish('ReceiveGlucoseUpdate', { familyIds, payload });
}

function publishNotification(userIds, payload) {
  const unique = [
    ...new Set((userIds || []).map(Number).filter((id) => id > 0)),
  ];
  if (ioNamespace) {
    for (const id of unique) {
      ioNamespace.to(userRoom(id)).emit('ReceiveNotification', payload);
    }
    return;
  }
  bridgePublish('ReceiveNotification', { userIds: unique, payload });
}

/** Apply a bridged publish on the API process that owns Socket.IO. */
function applyBridgedPublish({ event, familyIds, userIds, payload }) {
  if (!ioNamespace || !payload) return false;
  if (event === 'ReceiveGlucoseUpdate') {
    publishGlucoseUpdate(familyIds, payload);
    return true;
  }
  if (event === 'ReceiveNotification') {
    publishNotification(userIds, payload);
    return true;
  }
  return false;
}

function getClusterAdapterEnabled() {
  return clusterAdapterEnabled;
}

function getIoServer() {
  return ioServer;
}

module.exports = {
  attachGlucoseHub,
  publishGlucoseUpdate,
  publishNotification,
  applyBridgedPublish,
  getActiveConnectionCount,
  getClusterAdapterEnabled,
  getIoServer,
};
