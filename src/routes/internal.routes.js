'use strict';

const express = require('express');
const { applyBridgedPublish } = require('../websocket/glucoseHub');

const router = express.Router();

function authorizeInternal(req, res, next) {
  const expected = String(process.env.INTERNAL_API_TOKEN || '').trim();
  if (!expected) {
    return res.status(404).json({ message: 'Not found.' });
  }
  const header = String(req.headers.authorization || '');
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!bearer || bearer !== expected) {
    return res.status(401).json({ message: 'Unauthorized.' });
  }
  return next();
}

router.post('/internal/ws/publish', authorizeInternal, (req, res) => {
  const ok = applyBridgedPublish(req.body || {});
  if (!ok) {
    return res.status(400).json({ message: 'Invalid publish payload.' });
  }
  return res.status(204).end();
});

module.exports = router;
