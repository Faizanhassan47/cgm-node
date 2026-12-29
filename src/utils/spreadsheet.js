'use strict';

const zlib = require('zlib');
const { HttpError } = require('../middlewares/errors');

function decodeXml(value) {
  return String(value || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function normalizeHeader(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function parseCsv(text) {
  const source = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (quoted) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((item) => item.some((value) => String(value || '').trim()));
}

function findEocd(buffer) {
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) return i;
  }
  throw new HttpError(400, 'The Excel file could not be read.');
}

function unzipEntries(buffer) {
  const eocd = findEocd(buffer);
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const files = new Map();

  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new HttpError(400, 'The Excel file could not be read.');
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.slice(offset + 46, offset + 46 + nameLen).toString('utf8');
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = buffer.slice(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = compressed;
    else if (method === 8) data = zlib.inflateRawSync(compressed);
    else throw new HttpError(400, 'The Excel file uses an unsupported compression.');
    files.set(name.replace(/\\/g, '/'), data.toString('utf8'));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

function sharedStrings(xml) {
  if (!xml) return [];
  const items = [];
  const blocks = xml.match(/<si[\s\S]*?<\/si>/g) || [];
  for (const block of blocks) {
    const texts = [...block.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) =>
      decodeXml(m[1]),
    );
    items.push(texts.join(''));
  }
  return items;
}

function columnIndex(ref) {
  const letters = String(ref || '').replace(/[0-9]/g, '');
  let index = 0;
  for (const ch of letters) {
    index = index * 26 + (ch.charCodeAt(0) - 64);
  }
  return Math.max(0, index - 1);
}

function cellValue(cellXml, strings) {
  const type = (cellXml.match(/\st="([^"]+)"/) || [])[1] || '';
  if (type === 'inlineStr') {
    const text = (cellXml.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1] || '';
    return decodeXml(text);
  }
  const raw = (cellXml.match(/<v[^>]*>([\s\S]*?)<\/v>/) || [])[1];
  if (raw == null) return '';
  if (type === 's') return strings[Number(raw)] || '';
  return decodeXml(raw);
}

function parseSheet(xml, strings) {
  const rows = [];
  const rowBlocks = xml.match(/<row[\s\S]*?<\/row>/g) || [];
  for (const rowXml of rowBlocks) {
    const cells = [];
    const cellBlocks = rowXml.match(/<c[\s\S]*?<\/c>/g) || [];
    for (const cellXml of cellBlocks) {
      const ref = (cellXml.match(/\sr="([^"]+)"/) || [])[1] || '';
      const index = ref ? columnIndex(ref) : cells.length;
      cells[index] = cellValue(cellXml, strings);
    }
    const values = Array.from(cells, (value) => (value == null ? '' : String(value)));
    if (values.some((value) => value.trim())) rows.push(values);
  }
  return rows;
}

function firstSheetXml(files) {
  if (files.has('xl/worksheets/sheet1.xml')) return files.get('xl/worksheets/sheet1.xml');
  const sheet = [...files.keys()].find((name) =>
    /^xl\/worksheets\/sheet\d+\.xml$/i.test(name),
  );
  if (!sheet) throw new HttpError(400, 'The Excel file has no worksheet.');
  return files.get(sheet);
}

function parseXlsx(buffer) {
  const files = unzipEntries(buffer);
  const strings = sharedStrings(files.get('xl/sharedStrings.xml'));
  return parseSheet(firstSheetXml(files), strings);
}

function rowsFromUpload(file) {
  if (!file?.buffer?.length) {
    throw new HttpError(400, 'Choose an Excel or CSV file.');
  }
  const name = String(file.originalname || '').toLowerCase();
  if (name.endsWith('.csv') || file.mimetype === 'text/csv') {
    return parseCsv(file.buffer.toString('utf8'));
  }
  if (name.endsWith('.xlsx')) {
    return parseXlsx(file.buffer);
  }
  throw new HttpError(400, 'Upload an .xlsx or .csv file.');
}

module.exports = {
  normalizeHeader,
  parseCsv,
  parseXlsx,
  rowsFromUpload,
};
