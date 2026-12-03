'use strict';

/**
 * Security audit logger — auth/access events only (no PHI bodies).
 */
function audit(event, details = {}) {
  const entry = {
    ts: new Date().toISOString(),
    event,
    ...details,
  };
  console.log(`[AUDIT] ${JSON.stringify(entry)}`);
}

function clientIp(req) {
  return (
    req.ip ||
    req.headers['x-forwarded-for']?.toString().split(',')[0]?.trim() ||
    req.socket?.remoteAddress ||
    'unknown'
  );
}

module.exports = { audit, clientIp };
