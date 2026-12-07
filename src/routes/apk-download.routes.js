'use strict';

const path = require('path');
const fs = require('fs');
const express = require('express');

const router = express.Router();

const APK_FILE_NAME = 'app-release.apk';
const APK_PATH = path.resolve(__dirname, '..', '..', 'Apk', APK_FILE_NAME);
const APK_MIME = 'application/vnd.android.package-archive';

function sendApk(req, res) {
  if (!fs.existsSync(APK_PATH)) {
    return res.status(404).json({
      success: false,
      message: 'APK file not found on server',
    });
  }

  const stat = fs.statSync(APK_PATH);

  res.setHeader('Content-Type', APK_MIME);
  res.setHeader('Content-Length', stat.size);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${APK_FILE_NAME}"`,
  );
  // Allow browsers / download managers to cache the binary briefly.
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method === 'HEAD') {
    return res.status(200).end();
  }

  return res.download(APK_PATH, APK_FILE_NAME, (err) => {
    if (err && !res.headersSent) {
      res.status(500).json({
        success: false,
        message: 'Failed to download APK',
      });
    }
  });
}

// GET /api/apk-download  → starts APK download in the browser / client
router.get('/', sendApk);
router.head('/', sendApk);

module.exports = router;
