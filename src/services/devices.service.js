'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');

function view(d) {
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
  };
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
  return rows.map(view);
}

async function one(userId, id) {
  return view(await owned(id, userId));
}

async function register(userId, body) {
  const serial = body.serialNumber || null;
  let device = null;
  if (serial) {
    const rows = await query(
      'SELECT * FROM CGMDevices WHERE SerialNumber=? AND UserId=? LIMIT 1',
      [serial, userId],
    );
    device = rows[0] || null;
  }

  if (device) {
    await query(
      `UPDATE CGMDevices SET
        DeviceName=COALESCE(?, DeviceName),
        DeviceType=COALESCE(?, DeviceType),
        DeviceModel=COALESCE(?, DeviceModel),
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
        body.bleDeviceName || null,
        body.firmwareVersion || null,
        body.batteryVoltageMv ?? null,
        body.batteryPercentage ?? null,
        device.Id,
      ],
    );
    return view(await owned(device.Id, userId));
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
      body.bleDeviceName || null,
      body.firmwareVersion || null,
      body.batteryVoltageMv ?? null,
      body.batteryPercentage ?? null,
    ],
  );
  return view(await owned(result.insertId, userId));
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

module.exports = { list, one, register, updateStatus, remove };
