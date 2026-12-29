'use strict';

const { query } = require('../config/db');

const LIVE_SENSOR = `
  s.IsActive = 1
  AND COALESCE(s.Status, '') NOT IN ('Expired', 'Stopped')
  AND (s.ExpiresAt IS NULL OR s.ExpiresAt > UTC_TIMESTAMP())
`;

/**
 * Expire sensors whose life has ended, close those sessions, and mark the
 * linked CGMDevices row inactive. Safe to call repeatedly.
 */
async function syncExpiredSensorsAndDevices() {
  const sensors = await query(
    `UPDATE Sensors
     SET Status = 'Expired',
         IsActive = 0,
         EndedAt = COALESCE(EndedAt, ExpiresAt)
     WHERE ExpiresAt IS NOT NULL
       AND ExpiresAt <= UTC_TIMESTAMP()
       AND (IsActive = 1 OR COALESCE(Status, '') <> 'Expired')`,
  );

  let sessionsAffected = 0;
  try {
    const sessions = await query(
      `UPDATE sensor_sessions ss
       SET ss.status = 'ended'
       WHERE ss.status IN ('warming_up', 'active')
         AND (
           (ss.expires_at IS NOT NULL AND ss.expires_at <= UTC_TIMESTAMP())
           OR NOT EXISTS (
             SELECT 1 FROM Sensors s
             WHERE s.UserId = ss.user_id
               AND ${LIVE_SENSOR}
           )
         )`,
    );
    sessionsAffected = Number(sessions.affectedRows || 0);
  } catch (err) {
    console.warn('[sensor-expiry] session sync skipped:', err.message || err);
  }

  const devices = await query(
    `UPDATE CGMDevices d
     SET d.IsActive = 0,
         d.ConnectionStatus = 'Disconnected',
         d.UpdatedAt = UTC_TIMESTAMP()
     WHERE d.IsActive = 1
       AND EXISTS (SELECT 1 FROM Sensors s WHERE s.DeviceId = d.Id)
       AND NOT EXISTS (
         SELECT 1 FROM Sensors s
         WHERE s.DeviceId = d.Id
           AND ${LIVE_SENSOR}
       )`,
  );

  return {
    sensors: Number(sensors.affectedRows || 0),
    sessions: sessionsAffected,
    devices: Number(devices.affectedRows || 0),
  };
}

/** Mark a device inactive when it has no live sensor left. */
async function deactivateDeviceIfNoLiveSensor(deviceId) {
  const id = Number(deviceId);
  if (!id) return;
  await query(
    `UPDATE CGMDevices d
     SET d.IsActive = 0,
         d.ConnectionStatus = 'Disconnected',
         d.UpdatedAt = UTC_TIMESTAMP()
     WHERE d.Id = ?
       AND d.IsActive = 1
       AND NOT EXISTS (
         SELECT 1 FROM Sensors s
         WHERE s.DeviceId = d.Id
           AND ${LIVE_SENSOR}
       )`,
    [id],
  );
}

async function deactivateUserDevicesWithoutLiveSensor(userId) {
  const id = Number(userId);
  if (!id) return;
  await query(
    `UPDATE CGMDevices d
     SET d.IsActive = 0,
         d.ConnectionStatus = 'Disconnected',
         d.UpdatedAt = UTC_TIMESTAMP()
     WHERE d.UserId = ?
       AND d.IsActive = 1
       AND NOT EXISTS (
         SELECT 1 FROM Sensors s
         WHERE s.DeviceId = d.Id
           AND ${LIVE_SENSOR}
       )`,
    [id],
  );
}

module.exports = {
  syncExpiredSensorsAndDevices,
  deactivateDeviceIfNoLiveSensor,
  deactivateUserDevicesWithoutLiveSensor,
};
