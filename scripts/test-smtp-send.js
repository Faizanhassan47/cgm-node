'use strict';

/**
 * Quick SMTP smoke test:
 *   node scripts/test-smtp-send.js you@example.com
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { sendVerificationOtp, isConfigured } = require('../src/utils/mail');

const to = process.argv[2];
if (!to) {
  console.error('Usage: node scripts/test-smtp-send.js email@example.com');
  process.exit(1);
}

(async () => {
  console.log('SMTP configured:', isConfigured());
  const ok = await sendVerificationOtp('Circle Tester', to, '842619');
  console.log(ok ? 'SENT ok' : 'SEND failed / skipped');
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error('FAIL', e.message || e);
  process.exit(1);
});
