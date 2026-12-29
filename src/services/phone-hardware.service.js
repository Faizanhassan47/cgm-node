'use strict';

const { query } = require('../config/db');

function clip(value, max) {
  const text = String(value || '').trim();
  if (!text) return null;
  return text.slice(0, max);
}

async function latestPhoneModel(userId) {
  const id = Number(userId);
  if (!Number.isFinite(id)) return { phoneModel: null, phoneOsVersion: null };

  try {
    const rows = await query(
      `SELECT DeviceModel, OsVersion
       FROM PhoneHardwareLogs
       WHERE UserId=? AND DeviceModel IS NOT NULL AND DeviceModel <> ''
       ORDER BY LoggedAt DESC, Id DESC
       LIMIT 1`,
      [id],
    );
    if (rows[0]?.DeviceModel) {
      return {
        phoneModel: rows[0].DeviceModel,
        phoneOsVersion: rows[0].OsVersion || null,
      };
    }
  } catch {
    // Table may be unavailable on older databases.
  }

  try {
    const rows = await query(
      `SELECT MobileDeviceInfo
       FROM DeviceConnectedPhones
       WHERE UserId=? AND MobileDeviceInfo IS NOT NULL AND MobileDeviceInfo <> ''
       ORDER BY UpdatedAt DESC, ConnectedAt DESC, Id DESC
       LIMIT 1`,
      [id],
    );
    if (rows[0]?.MobileDeviceInfo) {
      return { phoneModel: rows[0].MobileDeviceInfo, phoneOsVersion: null };
    }
  } catch {
    // Table may be unavailable on older databases.
  }

  return { phoneModel: null, phoneOsVersion: null };
}

async function phoneModelsByDevice(userId) {
  const map = new Map();
  try {
    const rows = await query(
      `SELECT DeviceId, MobileDeviceInfo
       FROM DeviceConnectedPhones
       WHERE UserId=? AND MobileDeviceInfo IS NOT NULL AND MobileDeviceInfo <> ''
       ORDER BY UpdatedAt DESC, ConnectedAt DESC, Id DESC`,
      [userId],
    );
    for (const row of rows) {
      const deviceId = Number(row.DeviceId);
      if (!Number.isFinite(deviceId) || map.has(deviceId)) continue;
      map.set(deviceId, row.MobileDeviceInfo);
    }
  } catch {
    // Ignore missing table.
  }
  return map;
}

async function logPhoneHardware(userId, body = {}) {
  const id = Number(userId);
  const deviceModel = clip(body.deviceModel, 255);
  const osVersion = clip(body.osVersion, 100);
  const bluetoothMacAddress = clip(body.bluetoothMacAddress, 100);
  const platform = clip(body.platform, 40);
  const mobileDeviceId = clip(body.mobileDeviceId || body.deviceId, 128);

  await query(
    `INSERT INTO PhoneHardwareLogs
      (UserId, DeviceModel, OsVersion, BluetoothMacAddress, LoggedAt)
     VALUES (?, ?, ?, ?, UTC_TIMESTAMP())`,
    [id, deviceModel, osVersion, bluetoothMacAddress],
  );

  const info = deviceModel || [platform, osVersion].filter(Boolean).join(' · ').slice(0, 512);
  if (!info) return { ok: true, phoneModel: deviceModel };

  const devices = await query(
    `SELECT Id
     FROM CGMDevices
     WHERE UserId=?
     ORDER BY IsActive DESC, LastConnectedAt DESC, Id DESC
     LIMIT 1`,
    [id],
  );
  const deviceId = devices[0]?.Id;
  if (!deviceId) return { ok: true, phoneModel: deviceModel };

  const existing = await query(
    `SELECT Id
     FROM DeviceConnectedPhones
     WHERE UserId=? AND DeviceId=?
     ORDER BY Id DESC
     LIMIT 1`,
    [id, deviceId],
  );

  if (existing[0]) {
    await query(
      `UPDATE DeviceConnectedPhones
       SET MobileDeviceId=COALESCE(?, MobileDeviceId),
           MobileDeviceInfo=?,
           UpdatedAt=UTC_TIMESTAMP()
       WHERE Id=?`,
      [mobileDeviceId, info, existing[0].Id],
    );
  } else {
    await query(
      `INSERT INTO DeviceConnectedPhones
        (UserId, DeviceId, MobileDeviceId, MobileDeviceInfo, ConnectedAt, UpdatedAt)
       VALUES (?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
      [id, deviceId, mobileDeviceId, info],
    );
  }

  return { ok: true, phoneModel: deviceModel };
}

module.exports = {
  latestPhoneModel,
  phoneModelsByDevice,
  logPhoneHardware,
};
