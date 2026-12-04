'use strict';

const { query } = require('../config/db');

let ensured = false;

async function ensureActivityLogsTable() {
  if (ensured) return;
  await query(`
    CREATE TABLE IF NOT EXISTS ActivityLogs (
      Id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      UserId BIGINT NULL,
      ActorEmail VARCHAR(255) NULL,
      ActorName VARCHAR(255) NULL,
      Category VARCHAR(64) NOT NULL DEFAULT 'api',
      Action VARCHAR(64) NOT NULL,
      Summary VARCHAR(512) NOT NULL,
      Method VARCHAR(16) NULL,
      Path VARCHAR(512) NULL,
      StatusCode INT NULL,
      IpAddress VARCHAR(64) NULL,
      DetailsJson TEXT NULL,
      CreatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX IX_ActivityLogs_CreatedAt (CreatedAt),
      INDEX IX_ActivityLogs_UserId (UserId),
      INDEX IX_ActivityLogs_Category (Category),
      INDEX IX_ActivityLogs_Action (Action)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  ensured = true;
}

function safeJson(value) {
  if (value == null) return null;
  try {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    if (raw.length > 4000) return `${raw.slice(0, 4000)}…`;
    return raw;
  } catch {
    return null;
  }
}

/**
 * Persist a human-readable activity row. Fire-and-forget safe:
 * callers may invoke without awaiting.
 */
async function recordActivity({
  userId = null,
  actorEmail = null,
  actorName = null,
  category = 'api',
  action = 'request',
  summary = 'API activity',
  method = null,
  path = null,
  statusCode = null,
  ipAddress = null,
  details = null,
} = {}) {
  try {
    await ensureActivityLogsTable();
    await query(
      `INSERT INTO ActivityLogs(
         UserId, ActorEmail, ActorName, Category, Action, Summary,
         Method, Path, StatusCode, IpAddress, DetailsJson, CreatedAt
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP())`,
      [
        userId != null && Number.isFinite(Number(userId)) ? Number(userId) : null,
        actorEmail ? String(actorEmail).slice(0, 255) : null,
        actorName ? String(actorName).slice(0, 255) : null,
        String(category || 'api').slice(0, 64),
        String(action || 'request').slice(0, 64),
        String(summary || 'API activity').slice(0, 512),
        method ? String(method).slice(0, 16) : null,
        path ? String(path).slice(0, 512) : null,
        statusCode != null ? Number(statusCode) : null,
        ipAddress ? String(ipAddress).slice(0, 64) : null,
        safeJson(details),
      ],
    );
  } catch (err) {
    console.error('[ACTIVITY] record failed:', err?.message || err);
  }
}

function recordActivitySafe(entry) {
  setImmediate(() => {
    recordActivity(entry).catch(() => {});
  });
}

async function listActivityLogs({
  page = 1,
  pageSize = 25,
  userId = '',
  date = '',
  category = '',
  q = '',
} = {}) {
  await ensureActivityLogsTable();

  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = Math.min(100, Math.max(1, Number(pageSize) || 25));
  const offset = (safePage - 1) * safeSize;

  const where = [];
  const params = [];

  const uid = Number(userId);
  if (Number.isFinite(uid) && uid > 0) {
    where.push('a.UserId = ?');
    params.push(uid);
  }

  const day = String(date || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    where.push('DATE(a.CreatedAt) = ?');
    params.push(day);
  }

  const cat = String(category || '').trim().toLowerCase();
  if (cat && cat !== 'all') {
    where.push('LOWER(a.Category) = ?');
    params.push(cat);
  }

  const term = String(q || '').trim();
  if (term) {
    const like = `%${term}%`;
    where.push(
      `(a.Summary LIKE ? OR a.Action LIKE ? OR a.ActorEmail LIKE ? OR a.ActorName LIKE ? OR a.Path LIKE ?)`,
    );
    params.push(like, like, like, like, like);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const countRows = await query(
    `SELECT COUNT(*) AS total FROM ActivityLogs a ${whereSql}`,
    params,
  );
  const total = Number(countRows[0]?.total || 0);

  const rows = await query(
    `SELECT
       a.Id AS id,
       a.UserId AS userId,
       a.ActorEmail AS actorEmail,
       a.ActorName AS actorName,
       a.Category AS category,
       a.Action AS action,
       a.Summary AS summary,
       a.Method AS method,
       a.Path AS path,
       a.StatusCode AS statusCode,
       a.IpAddress AS ipAddress,
       a.DetailsJson AS detailsJson,
       a.CreatedAt AS createdAt,
       u.FullName AS userName,
       u.Email AS userEmail
     FROM ActivityLogs a
     LEFT JOIN Users u ON u.Id = a.UserId
     ${whereSql}
     ORDER BY a.CreatedAt DESC, a.Id DESC
     LIMIT ? OFFSET ?`,
    [...params, safeSize, offset],
  );

  return {
    items: (rows || []).map((r) => {
      let details = null;
      if (r.detailsJson) {
        try {
          details = JSON.parse(r.detailsJson);
        } catch {
          details = r.detailsJson;
        }
      }
      return {
        id: r.id,
        userId: r.userId,
        actorEmail: r.actorEmail || r.userEmail || null,
        actorName: r.actorName || r.userName || null,
        userName: r.userName || null,
        userEmail: r.userEmail || null,
        category: r.category,
        action: r.action,
        summary: r.summary,
        method: r.method,
        path: r.path,
        statusCode: r.statusCode,
        ipAddress: r.ipAddress,
        details,
        createdAt: r.createdAt,
      };
    }),
    page: safePage,
    pageSize: safeSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / safeSize) || 1),
    filters: {
      userId: Number.isFinite(uid) && uid > 0 ? uid : null,
      date: /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null,
      category: cat && cat !== 'all' ? cat : null,
      q: term || null,
    },
  };
}

module.exports = {
  ensureActivityLogsTable,
  recordActivity,
  recordActivitySafe,
  listActivityLogs,
};
