'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const { publishNotification } = require('../websocket/glucoseHub');

async function ensureClearTable() {
  // Table is expected to already exist in the shared DB.
}

function parseAlertId(raw) {
  const text = String(raw || '');
  const stripped = text.replace(/^alert:/i, '');
  const id = Number(stripped);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new HttpError(400, 'Invalid alert id.');
  }
  return id;
}

async function listAlerts(userId, queryParams) {
  await ensureClearTable();
  const page = Math.max(1, Number(queryParams.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(queryParams.pageSize) || 25));
  const offset = (page - 1) * pageSize;

  let sql = `SELECT * FROM (
      SELECT CONCAT('alert:', a.Id) AS id,
        IF(a.AlertType='HighGlucose',1,0) AS category,
        a.Title AS title,
        a.Message AS message,
        a.AlertTime AS timestamp,
        a.GlucoseValue AS glucoseValue,
        IF(a.GlucoseUnit='mmol/L',1,0) AS unit,
        COALESCE(r.IsRead,a.IsRead,0) AS isRead,
        IF(a.Severity='Critical',1,0) AS isCritical,
        a.UserId AS patientUserId,
        a.Severity AS severity
      FROM Alerts a
      LEFT JOIN AlertRecipients r ON a.Id=r.AlertId AND r.UserId=?
      WHERE (a.UserId=? OR r.UserId IS NOT NULL)
      ${queryParams.severity ? 'AND a.Severity=?' : ''}
      ${queryParams.alertType ? 'AND a.AlertType=?' : ''}
    ) activity`;

  const args = [userId, userId];
  if (queryParams.severity) args.push(queryParams.severity);
  if (queryParams.alertType) args.push(queryParams.alertType);

  if (queryParams.unreadOnly === 'true') {
    sql +=
      " WHERE isRead=0 AND timestamp > COALESCE((SELECT ClearedAt FROM UserAlertClears WHERE UserId=?), '1970-01-01')";
  } else {
    sql +=
      " WHERE timestamp > COALESCE((SELECT ClearedAt FROM UserAlertClears WHERE UserId=?), '1970-01-01')";
  }
  args.push(userId);

  const countRows = await query(`SELECT COUNT(*) AS totalCount FROM (${sql}) counted`, args);
  const totalCount = Number(countRows[0]?.totalCount || 0);
  const items = await query(
    `${sql} ORDER BY timestamp DESC LIMIT ? OFFSET ?`,
    [...args, pageSize, offset],
  );

  return {
    items,
    page,
    pageSize,
    totalCount,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
    hasMore: page * pageSize < totalCount,
  };
}

async function markRead(userId, rawId) {
  const alertId = parseAlertId(rawId);
  const result = await query(
    'UPDATE AlertRecipients SET IsRead=1, ReadAt=UTC_TIMESTAMP() WHERE AlertId=? AND UserId=?',
    [alertId, userId],
  );
  if (!result.affectedRows) {
    // Fallback: mark patient-owned alert
    const own = await query(
      'UPDATE Alerts SET IsRead=1 WHERE Id=? AND UserId=?',
      [alertId, userId],
    );
    if (!own.affectedRows) throw new HttpError(404, 'Alert not found.');
  }
  publishNotification([userId], {
    id: `alert:${alertId}`,
    alertId,
    type: 'alert_read',
    alertType: 'AlertRead',
    title: 'Alert updated',
    message: 'Alert marked as read.',
    isRead: true,
    timestamp: new Date().toISOString(),
  });
  return { message: 'Alert marked as read.' };
}

async function clearHistory(userId) {
  await ensureClearTable();
  await query(
    `INSERT INTO UserAlertClears (UserId, ClearedAt) VALUES (?, UTC_TIMESTAMP())
     ON DUPLICATE KEY UPDATE ClearedAt=UTC_TIMESTAMP()`,
    [userId],
  );
  publishNotification([userId], {
    id: `alerts:cleared:${userId}:${Date.now()}`,
    type: 'alerts_cleared',
    alertType: 'AlertsCleared',
    title: 'Alerts cleared',
    message: 'Alert history cleared.',
    timestamp: new Date().toISOString(),
  });
  return { message: 'Alert history cleared.' };
}

async function listRules(userId) {
  return query('SELECT * FROM AlertRules WHERE UserId=? ORDER BY AlertType', [userId]);
}

async function createRule(userId, body) {
  if (
    body.minimumValue != null &&
    body.maximumValue != null &&
    Number(body.minimumValue) > Number(body.maximumValue)
  ) {
    throw new HttpError(400, 'Minimum value cannot exceed maximum value.');
  }
  const result = await query(
    `INSERT INTO AlertRules(UserId,AlertType,MinimumValue,MaximumValue,DurationMinutes,Enabled,CreatedAt)
     VALUES(?,?,?,?,?,?,UTC_TIMESTAMP())`,
    [
      userId,
      String(body.alertType || '').trim(),
      body.minimumValue ?? null,
      body.maximumValue ?? null,
      body.durationMinutes ?? 15,
      body.enabled === false ? 0 : 1,
    ],
  );
  const rows = await query('SELECT * FROM AlertRules WHERE Id=? LIMIT 1', [result.insertId]);
  return rows[0];
}

async function updateRule(userId, id, body) {
  const rows = await query('SELECT UserId FROM AlertRules WHERE Id=? LIMIT 1', [id]);
  if (!rows.length) throw new HttpError(404, 'Rule not found.');
  if (Number(rows[0].UserId) !== Number(userId)) throw new HttpError(403, 'Forbidden.');
  if (
    body.minimumValue != null &&
    body.maximumValue != null &&
    Number(body.minimumValue) > Number(body.maximumValue)
  ) {
    throw new HttpError(400, 'Minimum value cannot exceed maximum value.');
  }
  await query(
    `UPDATE AlertRules SET AlertType=?, MinimumValue=?, MaximumValue=?, DurationMinutes=?, Enabled=?
     WHERE Id=?`,
    [
      String(body.alertType || '').trim(),
      body.minimumValue ?? null,
      body.maximumValue ?? null,
      body.durationMinutes ?? 15,
      body.enabled === false ? 0 : 1,
      id,
    ],
  );
  const updated = await query('SELECT * FROM AlertRules WHERE Id=? LIMIT 1', [id]);
  return updated[0];
}

async function deleteRule(userId, id) {
  const result = await query('DELETE FROM AlertRules WHERE Id=? AND UserId=?', [id, userId]);
  if (!result.affectedRows) throw new HttpError(404, 'Rule not found.');
}

module.exports = {
  listAlerts,
  markRead,
  clearHistory,
  listRules,
  createRule,
  updateRule,
  deleteRule,
};
