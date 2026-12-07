'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const { publishNotification } = require('../websocket/glucoseHub');
const pushService = require('./push.service');
const { makeReferralCode } = require('../utils/crypto');
const { sendFamilyCodeEmail } = require('../utils/mail');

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

  const users = await query(
    'SELECT Id, FullName, Email, ReferralCode FROM Users WHERE Id=? LIMIT 1',
    [userId],
  );
  const owner = users[0];
  if (!owner) throw new HttpError(404, 'User not found.');

  let referralCode = String(owner.ReferralCode || '').trim();
  if (!referralCode) {
    referralCode = makeReferralCode();
    await query('UPDATE Users SET ReferralCode=? WHERE Id=?', [
      referralCode,
      userId,
    ]);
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

  const email = String(owner.Email || '').trim().toLowerCase();
  if (email) {
    const sent = await sendFamilyCodeEmail(
      owner.FullName,
      email,
      referralCode,
    );
    if (!sent) {
      console.warn(
        `[FAMILY] Invite-code email was not delivered to ${email}. Code=${referralCode}`,
      );
    }
  }

  return { familyId, referralCode };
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

/**
 * Admin: all family circles with member profiles, active sensor, status, live reading.
 */
async function listFamilyData({ q = '', page = 1, pageSize = 20 } = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = Math.min(50, Math.max(1, Number(pageSize) || 20));
  const offset = (safePage - 1) * safeSize;
  const term = String(q || '').trim();
  const like = `%${term}%`;
  const where = term
    ? `WHERE f.IsActive=1 AND (
         u.FullName LIKE ? OR u.Email LIKE ? OR CAST(f.Id AS CHAR) LIKE ?
       )`
    : 'WHERE f.IsActive=1';
  const params = term ? [like, like, like] : [];

  const countRows = await query(
    `SELECT COUNT(*) AS total
     FROM Families f
     LEFT JOIN Users u ON u.Id = f.OwnerUserId
     ${where}`,
    params,
  );
  const total = Number(countRows[0]?.total || 0);

  const families = await query(
    `SELECT
       f.Id AS id,
       f.OwnerUserId AS ownerUserId,
       f.LowGlucoseThreshold AS lowThreshold,
       f.HighGlucoseThreshold AS highThreshold,
       f.CreatedAt AS createdAt,
       u.FullName AS ownerName,
       u.Email AS ownerEmail,
       u.ReferralCode AS referralCode
     FROM Families f
     LEFT JOIN Users u ON u.Id = f.OwnerUserId
     ${where}
     ORDER BY f.Id DESC
     LIMIT ? OFFSET ?`,
    [...params, safeSize, offset],
  );

  if (!families.length) {
    return {
      items: [],
      page: safePage,
      pageSize: safeSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeSize) || 1),
    };
  }

  const familyIds = families.map((f) => f.id);
  const placeholders = familyIds.map(() => '?').join(',');

  const memberRows = await query(
    `SELECT
       m.Id AS membershipId,
       m.FamilyId AS familyId,
       m.UserId AS userId,
       m.Role AS role,
       m.ReceiveAlerts AS receiveAlerts,
       m.Status AS status,
       m.JoinedAt AS joinedAt,
       u.FullName AS fullName,
       u.Email AS email,
       u.IsActive AS userIsActive,
       u.ProfilePictureUrl AS profilePictureUrl,
       p.PreferredGlucoseUnit AS preferredGlucoseUnit,
       p.PhoneNumber AS phoneNumber
     FROM FamilyMembers m
     LEFT JOIN Users u ON u.Id = m.UserId
     LEFT JOIN PatientProfile p ON p.UserId = m.UserId
     WHERE m.FamilyId IN (${placeholders}) AND m.Status='Active'
     ORDER BY m.FamilyId ASC,
              CASE WHEN m.Role='Owner' THEN 0 ELSE 1 END ASC,
              m.Id ASC`,
    familyIds,
  );

  const userIds = [
    ...new Set(memberRows.map((m) => Number(m.userId)).filter(Boolean)),
  ];

  const sensorByUser = new Map();
  const readingByUser = new Map();

  if (userIds.length) {
    const uPlace = userIds.map(() => '?').join(',');
    let sensorRows = [];
    try {
      sensorRows = await query(
        `SELECT s.*
         FROM Sensors s
         INNER JOIN (
           SELECT UserId, MAX(Id) AS maxId
           FROM Sensors
           WHERE UserId IN (${uPlace}) AND IsActive=1
           GROUP BY UserId
         ) latest ON latest.maxId = s.Id`,
        userIds,
      );
    } catch {
      sensorRows = await query(
        `SELECT * FROM Sensors
         WHERE UserId IN (${uPlace}) AND IsActive=1
         ORDER BY Id DESC`,
        userIds,
      );
    }
    for (const s of sensorRows) {
      const uid = Number(s.UserId);
      if (!sensorByUser.has(uid)) sensorByUser.set(uid, s);
    }

    let readingRows = [];
    try {
      readingRows = await query(
        `SELECT g.UserId AS userId, g.GlucoseValue AS glucoseValue,
                g.MeasurementTime AS measurementTime, g.SensorId AS sensorId
         FROM GlucoseMeasurements g
         INNER JOIN (
           SELECT UserId, MAX(MeasurementTime) AS maxTime
           FROM GlucoseMeasurements
           WHERE UserId IN (${uPlace}) AND GlucoseValue IS NOT NULL
           GROUP BY UserId
         ) latest
           ON latest.UserId = g.UserId AND latest.maxTime = g.MeasurementTime
         WHERE g.GlucoseValue IS NOT NULL`,
        userIds,
      );
    } catch {
      readingRows = [];
    }
    for (const r of readingRows) {
      readingByUser.set(Number(r.userId), r);
    }
  }

  const now = Date.now();
  const membersByFamily = new Map();
  for (const m of memberRows) {
    const uid = Number(m.userId);
    const sensor = sensorByUser.get(uid) || null;
    const reading = readingByUser.get(uid) || null;
    const lastAt = reading?.measurementTime || sensor?.LastReadingAt || null;
    const lastMs = lastAt ? new Date(lastAt).getTime() : NaN;
    const readingFresh =
      Number.isFinite(lastMs) && now - lastMs < 10 * 60 * 1000;

    let sessionLabel = null;
    const started = sensor?.StartedAt || sensor?.ActivatedAt || null;
    if (started) {
      const startMs = new Date(started).getTime();
      if (!Number.isNaN(startMs)) {
        const day = Math.max(
          1,
          Math.floor((now - startMs) / (24 * 60 * 60 * 1000)) + 1,
        );
        sessionLabel = `Day ${Math.min(day, 14)} of 14`;
      }
    }

    const statusRaw = String(sensor?.Status || '');
    const row = {
      membershipId: m.membershipId,
      userId: uid,
      fullName: m.fullName || null,
      email: m.email || null,
      role: m.role || 'Member',
      receiveAlerts: Boolean(m.receiveAlerts),
      status: m.status || 'Active',
      joinedAt: m.joinedAt || null,
      userIsActive: Boolean(m.userIsActive),
      profilePictureUrl: m.profilePictureUrl || null,
      phoneNumber: m.phoneNumber || null,
      preferredGlucoseUnit: m.preferredGlucoseUnit || 'mg/dL',
      sensor: sensor
        ? {
            id: sensor.Id,
            sensorIdentifier: sensor.SensorIdentifier || null,
            status: statusRaw || null,
            isActive: Boolean(sensor.IsActive),
            startedAt: sensor.StartedAt || null,
            expiresAt: sensor.ExpiresAt || null,
            sessionLabel,
          }
        : null,
      liveReading: {
        glucoseValue:
          reading?.glucoseValue == null
            ? null
            : Math.round(Number(reading.glucoseValue)),
        measuredAt: lastAt,
        readingFresh,
      },
    };

    const list = membersByFamily.get(Number(m.familyId)) || [];
    list.push(row);
    membersByFamily.set(Number(m.familyId), list);
  }

  const items = families.map((f) => {
    const membersList = membersByFamily.get(Number(f.id)) || [];
    return {
      id: f.id,
      ownerUserId: f.ownerUserId,
      ownerName: f.ownerName || null,
      ownerEmail: f.ownerEmail || null,
      referralCode: f.referralCode || null,
      lowThreshold: f.lowThreshold ?? null,
      highThreshold: f.highThreshold ?? null,
      createdAt: f.createdAt || null,
      memberCount: membersList.length,
      members: membersList,
    };
  });

  return {
    items,
    page: safePage,
    pageSize: safeSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / safeSize) || 1),
  };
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
  listFamilyData,
};
