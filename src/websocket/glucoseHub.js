'use strict';

const { Server } = require('socket.io');
const { verifyToken } = require('../middlewares/auth');
const { query } = require('../config/db');

/** @type {import('socket.io').Namespace | null} */
let ioNamespace = null;

function userRoom(userId) {
  return `user_${userId}`;
}

function familyRoom(familyId) {
  return `family_${familyId}`;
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
function attachGlucoseHub(httpServer, corsOrigins) {
  const io = new Server(httpServer, {
    cors: {
      origin: corsOrigins.includes('*') ? true : corsOrigins,
      credentials: true,
    },
  });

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
      if (!raw) return next(new Error('Unauthorized'));

      const payload = verifyToken(raw);
      if (payload.token_type === 'refresh') return next(new Error('Unauthorized'));

      const userId = Number(payload.sub);
      const rows = await query(
        'SELECT Id, IsActive, TokenVersion FROM Users WHERE Id=?',
        [userId],
      );
      if (!rows.length || !rows[0].IsActive) return next(new Error('Unauthorized'));
      if (
        payload.token_version != null &&
        Number(rows[0].TokenVersion) !== Number(payload.token_version)
      ) {
        return next(new Error('Unauthorized'));
      }

      socket.data.userId = userId;
      return next();
    } catch {
      return next(new Error('Unauthorized'));
    }
  });

  nsp.on('connection', async (socket) => {
    const userId = Number(socket.data.userId);
    await socket.join(userRoom(userId));
    console.log(`[WS] user ${userId} connected (${userRoom(userId)})`);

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
          if (typeof ack === 'function') ack({ error: 'Unauthorized or invalid family ID' });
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
            ack({ error: 'Forbidden: You are not an active member of this family circle.' });
          }
          return;
        }

        await socket.join(familyRoom(id));
        if (typeof ack === 'function') ack({ joined: id });
      } catch (err) {
        if (typeof ack === 'function') ack({ error: err.message || 'Join failed' });
      }
    });

    socket.on('disconnect', () => {
      console.log(`[WS] user ${userId} disconnected`);
    });
  });

  console.log('[WS] /hubs/glucose ready');
  return io;
}

function publishGlucoseUpdate(familyIds, payload) {
  if (!ioNamespace) return;
  for (const id of familyIds || []) {
    if (id == null) continue;
    ioNamespace.to(familyRoom(id)).emit('ReceiveGlucoseUpdate', payload);
  }
}

function publishNotification(userIds, payload) {
  if (!ioNamespace) return;
  const unique = [...new Set((userIds || []).map(Number).filter((id) => id > 0))];
  for (const id of unique) {
    ioNamespace.to(userRoom(id)).emit('ReceiveNotification', payload);
  }
}

module.exports = {
  attachGlucoseHub,
  publishGlucoseUpdate,
  publishNotification,
};
