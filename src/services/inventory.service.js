'use strict';

const { query } = require('../config/db');
const { HttpError } = require('../middlewares/errors');
const { normalizeHeader, rowsFromUpload } = require('../utils/spreadsheet');
const { syncExpiredSensorsAndDevices } = require('./sensor-expiry.service');

const HEADER_MAP = {
  devicetype: 'deviceType',
  devicemodel: 'deviceModel',
  serialnumber: 'serialNumber',
  serial: 'serialNumber',
  bledevicename: 'bleDeviceName',
  blename: 'bleDeviceName',
  batchnumber: 'batchNumber',
  batch: 'batchNumber',
  manufacturingdate: 'manufacturingDate',
  manufacturedate: 'manufacturingDate',
};

function text(value, max) {
  const next = String(value ?? '').trim();
  if (!next) return '';
  return next.slice(0, max);
}

function excelDate(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) {
    const serial = Number(raw);
    if (serial > 20000 && serial < 80000) {
      const utc = Date.UTC(1899, 11, 30) + Math.round(serial) * 86400000;
      return new Date(utc).toISOString().slice(0, 10);
    }
  }
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = raw.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/);
  if (dmy) {
    const day = dmy[1].padStart(2, '0');
    const month = dmy[2].padStart(2, '0');
    return `${dmy[3]}-${month}-${day}`;
  }
  throw new HttpError(400, `Invalid manufacturing date: ${raw}`);
}

function normalizeItem(input = {}) {
  const serialNumber = text(input.serialNumber, 100);
  if (!serialNumber) {
    throw new HttpError(400, 'Serial number is required.');
  }
  return {
    deviceType: text(input.deviceType, 50) || 'Disposable',
    deviceModel: text(input.deviceModel, 50) || 'G-AA',
    serialNumber,
    bleDeviceName: text(input.bleDeviceName, 100) || null,
    batchNumber: text(input.batchNumber, 100) || null,
    manufacturingDate: excelDate(input.manufacturingDate),
  };
}

function view(row) {
  const created =
    row.CreatedAt instanceof Date
      ? row.CreatedAt.toISOString()
      : row.CreatedAt
        ? new Date(row.CreatedAt).toISOString()
        : null;
  return {
    deviceId: row.DeviceId,
    deviceType: row.DeviceType || 'Disposable',
    deviceModel: row.DeviceModel || 'G-AA',
    serialNumber: row.SerialNumber || '',
    bleDeviceName: row.BleDeviceName || null,
    batchNumber: row.BatchNumber || null,
    manufacturingDate: row.ManufacturingDate || null,
    createdAt: created,
  };
}

const NORM = (column) =>
  `REPLACE(REPLACE(REPLACE(UPPER(IFNULL(${column}, '')), ':', ''), ' ', ''), '-', '')`;

const DEVICE_MATCH = `(
  ${NORM('d.SerialNumber')} = ${NORM('i.SerialNumber')}
  OR (
    i.BleDeviceName IS NOT NULL
    AND i.BleDeviceName <> ''
    AND ${NORM('d.BleDeviceName')} = ${NORM('i.BleDeviceName')}
    AND NOT EXISTS (
      SELECT 1 FROM CGMDevices d2
      WHERE ${NORM('d2.SerialNumber')} = ${NORM('i.SerialNumber')}
    )
  )
)`;

function normalizeFilter(value) {
  const filter = String(value || 'all').trim().toLowerCase();
  if (filter === 'sold' || filter === 'active' || filter === 'unsold') return filter;
  return 'all';
}

function filterSql(filter) {
  if (filter === 'sold') {
    return `EXISTS (SELECT 1 FROM CGMDevices d WHERE ${DEVICE_MATCH})`;
  }
  if (filter === 'active') {
    return `EXISTS (
      SELECT 1 FROM CGMDevices d
      WHERE d.IsActive = 1 AND ${DEVICE_MATCH}
    )`;
  }
  if (filter === 'unsold') {
    return `NOT EXISTS (SELECT 1 FROM CGMDevices d WHERE ${DEVICE_MATCH})`;
  }
  return '';
}

async function inventorySummary() {
  try {
    await syncExpiredSensorsAndDevices();
  } catch (err) {
    console.warn('[inventory] expiry sync failed:', err.message || err);
  }

  const rows = await query(
    `SELECT
       (SELECT COUNT(*) FROM CGMInventory) AS total,
       (SELECT COUNT(*)
        FROM CGMInventory i
        WHERE EXISTS (
          SELECT 1
          FROM CGMDevices d
          WHERE ${DEVICE_MATCH}
        )) AS sold,
       (SELECT COUNT(*) FROM CGMDevices WHERE IsActive = 1) AS active`,
  );

  return {
    total: Number(rows[0]?.total || 0),
    sold: Number(rows[0]?.sold || 0),
    active: Number(rows[0]?.active || 0),
  };
}

async function listInventory({ q = '', page = 1, pageSize = 25, filter = 'all' } = {}) {
  const summary = await inventorySummary();
  const safePage = Math.max(1, Number(page) || 1);
  const safeSize = Math.min(300, Math.max(1, Number(pageSize) || 25));
  const offset = (safePage - 1) * safeSize;
  const term = String(q || '').trim();
  const safeFilter = normalizeFilter(filter);
  const like = `%${term}%`;
  const clauses = [];
  const params = [];

  if (term) {
    clauses.push(`(
      CAST(i.DeviceId AS CHAR) LIKE ?
      OR i.DeviceType LIKE ?
      OR i.DeviceModel LIKE ?
      OR i.SerialNumber LIKE ?
      OR i.BleDeviceName LIKE ?
      OR i.BatchNumber LIKE ?
    )`);
    params.push(like, like, like, like, like, like);
  }

  const statusSql = filterSql(safeFilter);
  if (statusSql) clauses.push(statusSql);

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const countRows = await query(
    `SELECT COUNT(*) AS total FROM CGMInventory i ${where}`,
    params,
  );
  const total = Number(countRows[0]?.total || 0);
  const rows = await query(
    `SELECT i.DeviceId, i.DeviceType, i.DeviceModel, i.SerialNumber, i.BleDeviceName,
            i.BatchNumber, DATE_FORMAT(i.ManufacturingDate, '%Y-%m-%d') AS ManufacturingDate,
            i.CreatedAt
     FROM CGMInventory i
     ${where}
     ORDER BY i.DeviceId DESC
     LIMIT ? OFFSET ?`,
    [...params, safeSize, offset],
  );

  return {
    items: rows.map(view),
    page: safePage,
    pageSize: safeSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / safeSize) || 1),
    filter: safeFilter,
    summary,
  };
}

async function insertItem(item) {
  try {
    const result = await query(
      `INSERT INTO CGMInventory
        (DeviceType, DeviceModel, SerialNumber, BleDeviceName, BatchNumber, ManufacturingDate)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        item.deviceType,
        item.deviceModel,
        item.serialNumber,
        item.bleDeviceName,
        item.batchNumber,
        item.manufacturingDate,
      ],
    );
    const rows = await query(
      `SELECT DeviceId, DeviceType, DeviceModel, SerialNumber, BleDeviceName,
              BatchNumber, DATE_FORMAT(ManufacturingDate, '%Y-%m-%d') AS ManufacturingDate,
              CreatedAt
       FROM CGMInventory WHERE DeviceId=? LIMIT 1`,
      [result.insertId],
    );
    return view(rows[0]);
  } catch (err) {
    if (err && (err.code === 'ER_DUP_ENTRY' || /Duplicate/i.test(err.message || ''))) {
      throw new HttpError(409, `Serial number ${item.serialNumber} is already in inventory.`);
    }
    throw err;
  }
}

async function createInventory(body = {}) {
  const item = normalizeItem(body);
  const created = await insertItem(item);
  return { item: created, message: 'Inventory item created.' };
}

function mapSheetRows(rows) {
  if (!rows.length) throw new HttpError(400, 'The file has no rows.');
  const headers = rows[0].map(normalizeHeader);
  const mapped = headers.map((header) => HEADER_MAP[header] || '');
  if (!mapped.includes('serialNumber')) {
    throw new HttpError(
      400,
      'The first row must include a SerialNumber column.',
    );
  }

  return rows.slice(1).map((cells, index) => {
    const item = {};
    mapped.forEach((key, col) => {
      if (!key) return;
      item[key] = cells[col] ?? '';
    });
    return { row: index + 2, item };
  });
}

async function bulkCreateInventory(file) {
  const sheetRows = mapSheetRows(rowsFromUpload(file));
  if (!sheetRows.length) {
    throw new HttpError(400, 'The file has no inventory rows.');
  }
  if (sheetRows.length > 2000) {
    throw new HttpError(400, 'Import up to 2000 rows at a time.');
  }

  const created = [];
  const skipped = [];
  const errors = [];

  for (const entry of sheetRows) {
    try {
      const item = normalizeItem(entry.item);
      const saved = await insertItem(item);
      created.push(saved);
    } catch (err) {
      const message = err.message || 'Could not import row.';
      if (err.status === 409) {
        skipped.push({ row: entry.row, message });
      } else {
        errors.push({ row: entry.row, message });
      }
    }
  }

  return {
    created: created.length,
    skipped: skipped.length,
    failed: errors.length,
    items: created,
    skippedRows: skipped,
    errors,
    message: `Imported ${created.length} inventory record${created.length === 1 ? '' : 's'}.`,
  };
}

module.exports = {
  listInventory,
  createInventory,
  bulkCreateInventory,
};
