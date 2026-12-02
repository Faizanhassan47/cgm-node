'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const { publishNotification } = require('../websocket/glucoseHub');
const pushService = require('./push.service');

async function familyFor(userId) {
  const rows = await query(
    `SELECT f.*, u.ReferralCode AS referralCode, u.FullName AS ownerName
     FROM Families f
     LEFT JOIN Users u ON u.Id=f.OwnerUserId
     LEFT JOIN FamilyMembers m ON m.FamilyId=f.Id AND m.UserId=? AND m.Status='Active'
     WHERE f.IsActive=1 AND (f.OwnerUserId=? OR m.Id IS NOT NULL)
     LIMIT 1`,
    [userId, userId],
  );
  return rows[0] || null;
}

async function requireOwner(familyId, userId) {
  const rows = await query('SELECT OwnerUserId, Id FROM Families WHERE Id=?', [familyId]);
  if (!rows.length) throw new HttpError(404, 'Family circle does not exist.');
  if (Number(rows[0].OwnerUserId) !== Number(userId)) {
    throw new HttpError(403, 'Only the circle owner can perform this action.');
  }
}

async function getFamily(userId) {
  const family = await familyFor(userId);
  if (!family) throw new HttpError(404, 'Family not found.');
  return family;
}

async function members(userId) {
  const f = await familyFor(userId);
  if (!f) return [];

  const rawMembers = await query(
    `SELECT m.Id AS id, m.UserId AS userId, u.FullName AS fullName, u.Email AS email,
            m.Role AS role, m.ReceiveAlerts AS receiveAlerts, m.Status AS status, m.JoinedAt AS joinedAt
     FROM FamilyMembers m
     LEFT JOIN Users u ON u.Id=m.UserId
     WHERE m.FamilyId=? AND m.Status='Active'`,
    [f.Id],
  );

  const enriched = [];
  for (const m of rawMembers) {
    const memberUserId = m.userId;
    const latest = await query(
      `SELECT GlucoseValue AS glucoseValue, MeasurementTime AS measurementTime, BatteryVoltageMv AS batteryVoltageMv
       FROM GlucoseMeasurements
       WHERE UserId=? AND GlucoseValue IS NOT NULL
       ORDER BY MeasurementTime DESC LIMIT 1`,
      [memberUserId],
    );
    const sensor = await query(
      `SELECT Id AS id, SensorIdentifier AS sensorIdentifier, Status AS status,
              ExpiresAt AS expiresAt, StartedAt AS startedAt
       FROM Sensors WHERE UserId=? AND IsActive=1 ORDER BY Id DESC LIMIT 1`,
      [memberUserId],
    );
    const device = await query(
      `SELECT BatteryPercentage AS batteryPercentage, BatteryVoltageMv AS batteryVoltageMv,
              DeviceModel AS deviceModel, BleDeviceName AS bleDeviceName
       FROM CGMDevices WHERE UserId=? AND IsActive=1 ORDER BY Id DESC LIMIT 1`,
      [memberUserId],
    );

    let batteryPct = device[0]?.batteryPercentage;
    const batteryMv =
      device[0]?.batteryVoltageMv ?? latest[0]?.batteryVoltageMv ?? null;
    if (batteryPct == null && batteryMv != null) {
      const mv = Number(batteryMv);
      if (mv >= 3000) batteryPct = 100;
      else if (mv <= 2400) batteryPct = 5;
      else batteryPct = Math.round(((mv - 2400) / 600) * 100);
    }

    enriched.push({
      ...m,
      receiveAlerts: Boolean(m.receiveAlerts),
      currentGlucose: latest[0]?.glucoseValue != null ? Number(latest[0].glucoseValue) : null,
      lastReadingTime: latest[0]?.measurementTime ?? null,
      sensorStartedAt: sensor[0]?.startedAt ?? null,
      sensorExpiresAt: sensor[0]?.expiresAt ?? null,
      sensorStatus: sensor[0]?.status ?? null,
      sensorIdentifier: sensor[0]?.sensorIdentifier ?? null,
      batteryPercentage: batteryPct != null ? Number(batteryPct) : null,
      batteryVoltageMv: batteryMv != null ? Number(batteryMv) : null,
    });
  }

  return enriched;
}

async function create(userId) {
  if (await familyFor(userId)) {
    throw new HttpError(400, 'User already belongs to a family.');
  }
  const result = await query(
    'INSERT INTO Families(OwnerUserId,CreatedAt,IsActive) VALUES(?,UTC_TIMESTAMP(),1)',
    [userId],
  );
  const familyId = result.insertId;
  await query(
    `INSERT INTO FamilyMembers(FamilyId,UserId,Role,ReceiveAlerts,Status,JoinedAt)
     VALUES(?,?,'Owner',1,'Active',UTC_TIMESTAMP())`,
    [familyId, userId],
  );
  return { familyId };
}

async function join(userId, body) {
  if (await familyFor(userId)) {
    throw new HttpError(400, 'User already belongs to a family.');
  }
  const code = String(body.referralCode || '').trim();
  const owners = await query(
    `SELECT f.Id FROM Families f
     JOIN Users u ON u.Id=f.OwnerUserId
     WHERE u.ReferralCode=? AND f.IsActive=1 LIMIT 1`,
    [code],
  );
  if (!owners.length) throw new HttpError(404, 'Invalid referral code.');
  await query(
    `INSERT INTO FamilyMembers(FamilyId,UserId,Role,ReceiveAlerts,Status,JoinedByReferralCode,JoinedAt)
     VALUES(?,?,'Member',1,'Active',?,UTC_TIMESTAMP())`,
    [owners[0].Id, userId, code],
  );
  return { message: 'Joined family successfully.' };
}

async function leave(userId) {
  const f = await familyFor(userId);
  if (!f) throw new HttpError(404, 'Family not found.');
  if (Number(f.OwnerUserId) === Number(userId)) {
    throw new HttpError(
      400,
      'The owner cannot leave the family. You can delete the family instead.',
    );
  }
  await query(
    `UPDATE FamilyMembers SET Status='Left' WHERE FamilyId=? AND UserId=?`,
    [f.Id, userId],
  );
  return { message: 'Left family successfully.' };
}

async function deleteFamily(userId) {
  const f = await familyFor(userId);
  if (!f) throw new HttpError(404, 'Family not found.');
  await requireOwner(f.Id, userId);
  await query('UPDATE Families SET IsActive=0 WHERE Id=?', [f.Id]);
  await query(`UPDATE FamilyMembers SET Status='Removed' WHERE FamilyId=?`, [f.Id]);
  return { success: true, message: 'Family circle successfully deleted.' };
}

async function removeMember(userId, targetUserId) {
  const f = await familyFor(userId);
  if (!f) throw new HttpError(404, 'Family not found.');
  await requireOwner(f.Id, userId);
  await query(
    `UPDATE FamilyMembers SET Status='Removed' WHERE FamilyId=? AND UserId=?`,
    [f.Id, targetUserId],
  );
}

async function setAlerts(userId, targetUserId, body) {
  const f = await familyFor(userId);
  if (!f) throw new HttpError(404, 'Family not found.');
  await requireOwner(f.Id, userId);
  const enabled = body.receiveAlerts ? 1 : 0;
  await query(
    `UPDATE FamilyMembers SET ReceiveAlerts=? WHERE FamilyId=? AND UserId=? AND Status='Active'`,
    [enabled, f.Id, targetUserId],
  );
  return { message: 'Alert preference updated.', receiveAlerts: enabled === 1 };
}

async function setRole(userId, targetUserId, body) {
  const f = await familyFor(userId);
  if (!f) throw new HttpError(404, 'Family not found.');
  await requireOwner(f.Id, userId);
  await query(`UPDATE FamilyMembers SET Role=? WHERE FamilyId=? AND UserId=?`, [
    body.role,
    f.Id,
    targetUserId,
  ]);
  return { message: 'Role updated.' };
}

async function setThresholds(userId, body) {
  const f = await familyFor(userId);
  if (!f) throw new HttpError(404, 'Family not found.');
  await requireOwner(f.Id, userId);
  await query(
    'UPDATE Families SET LowGlucoseThreshold=?, HighGlucoseThreshold=? WHERE Id=?',
    [body.lowThreshold ?? null, body.highThreshold ?? null, f.Id],
  );
  return { message: 'Thresholds updated.' };
}

async function notify(userId) {
  const f = await familyFor(userId);
  if (!f) throw new HttpError(404, 'Family not found.');

  const title = 'Family notification';
  const message = 'A family member requested your attention.';
  const result = await query(
    `INSERT INTO Alerts(UserId,AlertType,Title,Message,Severity,IsRead,AlertTime,CreatedAt)
     VALUES(?,'FamilyNotification',?,?,'Warning',0,UTC_TIMESTAMP(),UTC_TIMESTAMP())`,
    [userId, title, message],
  );
  const alertId = result.insertId;

  const memberRows = await query(
    `SELECT UserId FROM FamilyMembers WHERE FamilyId=? AND Status='Active' AND COALESCE(ReceiveAlerts,1)=1`,
    [f.Id],
  );
  const recipientIds = new Set([Number(f.OwnerUserId), userId]);
  for (const row of memberRows) recipientIds.add(Number(row.UserId));

  for (const uid of recipientIds) {
    if (!uid) continue;
    await query(
      'INSERT INTO AlertRecipients(AlertId,UserId,IsRead,CreatedAt) VALUES(?,?,0,UTC_TIMESTAMP())',
      [alertId, uid],
    );
  }

  const recipients = [...recipientIds].filter(Boolean);

  // Live in-app (WebSocket) for users currently connected.
  publishNotification(recipients, {
    id: `alert:${alertId}`,
    alertId,
    alertType: 'FamilyNotification',
    title,
    message,
    severity: 'Warning',
    patientUserId: userId,
    familyId: f.Id,
    timestamp: new Date().toISOString(),
    isRead: false,
  });

  // Firebase push so family members get it even if the app is backgrounded.
  void pushService
    .enqueueAlert(alertId)
    .then(async () => {
      for (const uid of recipients) {
        await pushService.sendToUser(uid, {
          title,
          body: message,
          data: {
            type: 'family_notification',
            alertId: String(alertId),
            alertType: 'FamilyNotification',
            familyId: String(f.Id),
            patientUserId: String(userId),
          },
          channelId: 'cgm_urgent_channel',
          alertId,
        });
      }
    })
    .catch((err) => {
      console.warn('[family] FCM notify failed:', err.message || err);
    });

  return { message: 'Notification created.' };
}

async function report(userId) {
  const rows = await query(
    `SELECT GlucoseValue, MeasurementTime FROM GlucoseMeasurements
     WHERE UserId=? AND MeasurementTime>=DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY)
       AND GlucoseValue IS NOT NULL
     ORDER BY MeasurementTime`,
    [userId],
  );
  const values = rows.map((x) => Number(x.GlucoseValue));
  return {
    userId,
    readingCount: values.length,
    averageGlucose: values.length
      ? Math.round(values.reduce((a, b) => a + b, 0) / values.length)
      : null,
    timeInRangePercentage: values.length
      ? Math.round((values.filter((v) => v >= 70 && v <= 180).length / values.length) * 1000) / 10
      : 0,
    readings: rows,
  };
}

async function memberReport(userId, targetUserId) {
  const f = await familyFor(userId);
  if (!f) throw new HttpError(403, 'Forbidden.');
  const allowed = await query(
    `SELECT 1 FROM FamilyMembers WHERE FamilyId=? AND UserId=? AND Status='Active' LIMIT 1`,
    [f.Id, targetUserId],
  );
  if (!allowed.length) throw new HttpError(403, 'Forbidden.');
  return report(Number(targetUserId));
}

module.exports = {
  getFamily,
  members,
  create,
  join,
  leave,
  deleteFamily,
  removeMember,
  setAlerts,
  setRole,
  setThresholds,
  notify,
  report,
  memberReport,
};
