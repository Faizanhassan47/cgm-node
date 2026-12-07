'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');

function view(d, phone = null) {
  const created =
    d.CreatedAt instanceof Date
      ? d.CreatedAt.toISOString()
      : d.CreatedAt
        ? new Date(d.CreatedAt).toISOString()
        : null;
  return {
    id: d.Id,
    deviceName: d.DeviceName || 'CGM Device',
    deviceType: d.DeviceType || 'Disposable',
    deviceModel: d.DeviceModel || 'G-AA',
    serialNumber: d.SerialNumber,
    bleDeviceName: d.BleDeviceName,
    firmwareVersion: d.FirmwareVersion,
    batteryVoltageMv: d.BatteryVoltageMv,
    batteryPercentage: d.BatteryPercentage == null ? null : Number(d.BatteryPercentage),
    connectionStatus: d.ConnectionStatus,
    lastConnectedAt: d.LastConnectedAt,
    // Sensor life start — first row insert time (not LastConnectedAt).
    createdAt: created && !Number.isNaN(Date.parse(created)) ? created : null,
    connectedPhoneId: phone?.MobileDeviceId || null,
    connectedPhoneInfo: phone?.MobileDeviceInfo || null,
    connectedPhoneAt: phone?.UpdatedAt || phone?.ConnectedAt || null,
  };
}

async function saveConnectedPhone(userId, deviceId, body) {
  const info = String(
    body?.mobileDeviceInfo || body?.deviceInfo || '',
  ).trim();
  const mobileId = String(
    body?.mobileDeviceId || body?.clientDeviceId || '',
  ).trim();
  if (!info && !mobileId) return null;

  await query(
    `INSERT INTO DeviceConnectedPhones
      (UserId, DeviceId, MobileDeviceId, MobileDeviceInfo, ConnectedAt, UpdatedAt)
     VALUES (?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())
     ON DUPLICATE KEY UPDATE
      UserId = VALUES(UserId),
      MobileDeviceId = COALESCE(VALUES(MobileDeviceId), MobileDeviceId),
      MobileDeviceInfo = COALESCE(VALUES(MobileDeviceInfo), MobileDeviceInfo),
      UpdatedAt = UTC_TIMESTAMP()`,
    [userId, deviceId, mobileId || null, info || null],
  );

  const rows = await query(
    `SELECT MobileDeviceId, MobileDeviceInfo, ConnectedAt, UpdatedAt
     FROM DeviceConnectedPhones WHERE DeviceId=? LIMIT 1`,
    [deviceId],
  );
  return rows[0] || null;
}

async function phoneForDevice(deviceId) {
  try {
    const rows = await query(
      `SELECT MobileDeviceId, MobileDeviceInfo, ConnectedAt, UpdatedAt
       FROM DeviceConnectedPhones WHERE DeviceId=? LIMIT 1`,
      [deviceId],
    );
    return rows[0] || null;
  } catch {
    return null;
  }
}

async function owned(id, userId) {
  const rows = await query('SELECT * FROM CGMDevices WHERE Id=? LIMIT 1', [id]);
  if (!rows.length) throw new HttpError(404, 'Device not found.');
  if (Number(rows[0].UserId) !== Number(userId)) throw new HttpError(403, 'Forbidden.');
  return rows[0];
}

async function list(userId) {
  const rows = await query(
    'SELECT * FROM CGMDevices WHERE UserId=? AND IsActive=1 ORDER BY Id DESC',
    [userId],
  );
  const out = [];
  for (const row of rows) {
    out.push(view(row, await phoneForDevice(row.Id)));
  }
  return out;
}

async function one(userId, id) {
  const row = await owned(id, userId);
  return view(row, await phoneForDevice(row.Id));
}

/** Strip separators so `E2:78:E7:BD:06:93` matches `E278E7BD0693`. */
function normalizeBleKey(value) {
  return String(value || '')
    .replace(/[^a-fA-F0-9]/g, '')
    .toUpperCase();
}

/**
 * Find an active CGMDevices row for this user by SerialNumber or BleDeviceName.
 * Used to decide warm-up: known BLE → skip countdown; new BLE → show it.
 */
async function findByBleOrSerial(userId, identity) {
  const key = normalizeBleKey(identity);
  if (!key) return null;
  // Match in JS after normalizeBleKey — Hostinger columns are often
  // utf8mb4_unicode_ci while the connection/literals are general_ci, and
  // SQL REPLACE(...) = ? then throws "Illegal mix of collations".
  const rows = await query(
    `SELECT * FROM CGMDevices
     WHERE UserId=? AND IsActive=1
     ORDER BY Id DESC`,
    [userId],
  );
  return (
    rows.find((d) => {
      const serial = normalizeBleKey(d.SerialNumber);
      const ble = normalizeBleKey(d.BleDeviceName);
      return serial === key || ble === key;
    }) || null
  );
}

async function register(userId, body) {
  const serial = body.serialNumber || null;
  const ble = body.bleDeviceName || null;
  let device = null;

  if (serial) {
    const rows = await query(
      'SELECT * FROM CGMDevices WHERE SerialNumber=? AND UserId=? LIMIT 1',
      [serial, userId],
    );
    device = rows[0] || null;
  }
  // Also match by BLE MAC when serial differs or was empty.
  if (!device && (ble || serial)) {
    device = await findByBleOrSerial(userId, ble || serial);
  }

  if (device) {
    await query(
      `UPDATE CGMDevices SET
        DeviceName=COALESCE(?, DeviceName),
        DeviceType=COALESCE(?, DeviceType),
        DeviceModel=COALESCE(?, DeviceModel),
        SerialNumber=COALESCE(?, SerialNumber),
        BleDeviceName=COALESCE(?, BleDeviceName),
        FirmwareVersion=COALESCE(?, FirmwareVersion),
        BatteryVoltageMv=COALESCE(?, BatteryVoltageMv),
        BatteryPercentage=COALESCE(?, BatteryPercentage),
        ConnectionStatus='Connected',
        LastConnectedAt=UTC_TIMESTAMP(),
        LastCommunicationAt=UTC_TIMESTAMP(),
        IsActive=1,
        UpdatedAt=UTC_TIMESTAMP()
       WHERE Id=?`,
      [
        body.deviceName || null,
        body.deviceType || null,
        body.deviceModel || null,
        serial,
        ble,
        body.firmwareVersion || null,
        body.batteryVoltageMv ?? null,
        body.batteryPercentage ?? null,
        device.Id,
      ],
    );
    const phone = await saveConnectedPhone(userId, device.Id, body);
    // Existing BLE/serial for this account → client must skip Home warm-up timer.
    return {
      ...view(await owned(device.Id, userId), phone),
      isKnownDevice: true,
    };
  }

  const result = await query(
    `INSERT INTO CGMDevices(
      UserId,DeviceName,DeviceType,DeviceModel,SerialNumber,BleDeviceName,FirmwareVersion,
      BatteryVoltageMv,BatteryPercentage,ConnectionStatus,LastConnectedAt,LastCommunicationAt,IsActive,CreatedAt
    ) VALUES(?,?,?,?,?,?,?,?,?,'Connected',UTC_TIMESTAMP(),UTC_TIMESTAMP(),1,UTC_TIMESTAMP())`,
    [
      userId,
      body.deviceName || 'CGM Device',
      body.deviceType || 'Disposable',
      body.deviceModel || 'G-AA',
      serial,
      ble,
      body.firmwareVersion || null,
      body.batteryVoltageMv ?? null,
      body.batteryPercentage ?? null,
    ],
  );
  const phone = await saveConnectedPhone(userId, result.insertId, body);
  // Brand-new BLE id → show cooldown and create sensor_sessions warm-up.
  return {
    ...view(await owned(result.insertId, userId), phone),
    isKnownDevice: false,
  };
}

async function updateStatus(userId, id, body) {
  await owned(id, userId);
  await query(
    `UPDATE CGMDevices SET
      ConnectionStatus=COALESCE(?, ConnectionStatus),
      BatteryVoltageMv=COALESCE(?, BatteryVoltageMv),
      BatteryPercentage=COALESCE(?, BatteryPercentage),
      FirmwareVersion=COALESCE(?, FirmwareVersion),
      LastCommunicationAt=UTC_TIMESTAMP(),
      UpdatedAt=UTC_TIMESTAMP()
     WHERE Id=? AND UserId=?`,
    [
      body.status || body.connectionStatus || null,
      body.batteryVoltageMv ?? null,
      body.batteryPercentage ?? null,
      body.firmwareVersion || null,
      id,
      userId,
    ],
  );
  return { message: 'Status updated.' };
}

async function remove(userId, id) {
  await owned(id, userId);
  await query(
    `UPDATE CGMDevices SET IsActive=0, ConnectionStatus='Disconnected', UpdatedAt=UTC_TIMESTAMP()
     WHERE Id=? AND UserId=?`,
    [id, userId],
  );
}

module.exports = {
  list,
  one,
  register,
  updateStatus,
  remove,
  normalizeBleKey,
  findByBleOrSerial,
};
