'use strict';

const path = require('path');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

require('dotenv').config({
  path: path.join(__dirname, '..', '..', '.env'),
  override: false,
});

let client = null;
let configured = null;

function config() {
  if (configured) return configured;
  const endpoint = String(process.env.IDRIVE_ENDPOINT || '').trim();
  const region = String(process.env.IDRIVE_REGION || 'ap-southeast-1').trim();
  const accessKeyId = String(process.env.IDRIVE_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(
    process.env.IDRIVE_SECRET_ACCESS_KEY || '',
  ).trim();
  const bucket = String(process.env.IDRIVE_BUCKET || '').trim();
  configured = {
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
    bucket,
    ready: Boolean(endpoint && accessKeyId && secretAccessKey && bucket),
  };
  return configured;
}

function getClient() {
  const cfg = config();
  if (!cfg.ready) return null;
  if (!client) {
    client = new S3Client({
      region: cfg.region,
      endpoint: cfg.endpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
    });
  }
  return client;
}

function isReady() {
  return config().ready && Boolean(getClient());
}

/** Keep only in-app uploaded avatar object keys (ignore Google photos). */
function uploadedAvatarKey(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('avatars/')) return trimmed.split('?')[0];
  const marker = '/avatars/';
  const idx = trimmed.indexOf(marker);
  if (idx >= 0) {
    return trimmed.slice(idx + 1).split('?')[0];
  }
  return null;
}

function extFromMime(mime, fallbackName = '') {
  const lower = String(mime || '').toLowerCase();
  if (lower.includes('png')) return 'png';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  const fromName = String(fallbackName || '').toLowerCase();
  if (fromName.endsWith('.png')) return 'png';
  if (fromName.endsWith('.webp')) return 'webp';
  if (fromName.endsWith('.gif')) return 'gif';
  return 'jpg';
}

/**
 * Upload avatar bytes to iDrive e2. Returns object key like avatars/user_12_….jpg
 */
async function uploadAvatar(userId, buffer, { contentType, filename } = {}) {
  const s3 = getClient();
  const cfg = config();
  if (!s3 || !cfg.ready) {
    const err = new Error('Image storage is not configured.');
    err.status = 501;
    throw err;
  }
  const ext = extFromMime(contentType, filename);
  const key = `avatars/user_${userId}_${Date.now()}.${ext}`;
  await s3.send(
    new PutObjectCommand({
      Bucket: cfg.bucket,
      Key: key,
      Body: buffer,
      ContentType: contentType || `image/${ext === 'jpg' ? 'jpeg' : ext}`,
    }),
  );
  return key;
}

/**
 * Turn stored key / URL into a browser-loadable https URL (signed GET).
 */
async function getDisplayUrl(value) {
  const key = uploadedAvatarKey(value);
  if (!key) {
    // Absolute non-avatar URLs (legacy) — only allow https http
    const raw = String(value || '').trim();
    if (raw.startsWith('https://') || raw.startsWith('http://')) return raw;
    return null;
  }

  const s3 = getClient();
  const cfg = config();
  if (!s3 || !cfg.ready) {
    // Fallback path-style public URL — works if bucket/object is public.
    const base = cfg.endpoint.replace(/\/$/, '');
    return cfg.bucket ? `${base}/${cfg.bucket}/${key}` : null;
  }

  try {
    return await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: cfg.bucket, Key: key }),
      { expiresIn: 60 * 60 * 6 }, // 6 hours
    );
  } catch (err) {
    console.warn('[Storage] sign URL failed:', err.message || err);
    const base = cfg.endpoint.replace(/\/$/, '');
    return `${base}/${cfg.bucket}/${key}`;
  }
}

async function ping() {
  const s3 = getClient();
  const cfg = config();
  if (!s3 || !cfg.ready) return { ready: false };
  try {
    await s3.send(new HeadBucketCommand({ Bucket: cfg.bucket }));
    return { ready: true, bucket: cfg.bucket };
  } catch (err) {
    return { ready: false, error: err.message || String(err) };
  }
}

/** Download object bytes for authenticated proxying to the app. */
async function getObjectBuffer(key) {
  const s3 = getClient();
  const cfg = config();
  if (!s3 || !cfg.ready) {
    const err = new Error('Image storage is not configured.');
    err.status = 501;
    throw err;
  }
  const objectKey = uploadedAvatarKey(key) || key;
  const result = await s3.send(
    new GetObjectCommand({ Bucket: cfg.bucket, Key: objectKey }),
  );
  const chunks = [];
  for await (const chunk of result.Body) {
    chunks.push(chunk);
  }
  return {
    buffer: Buffer.concat(chunks),
    contentType: result.ContentType || 'image/jpeg',
  };
}

async function objectExists(key) {
  const s3 = getClient();
  const cfg = config();
  if (!s3 || !cfg.ready) return false;
  try {
    await s3.send(
      new HeadObjectCommand({
        Bucket: cfg.bucket,
        Key: uploadedAvatarKey(key) || key,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  isReady,
  uploadAvatar,
  getDisplayUrl,
  getObjectBuffer,
  objectExists,
  uploadedAvatarKey,
  ping,
};
