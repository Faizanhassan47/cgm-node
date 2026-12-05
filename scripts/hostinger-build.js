'use strict';

/**
 * Hostinger Node deploy runs `npm run build` and may require an output folder.
 * This app is plain Express — no compile step — so we only ensure `dist/` exists
 * and create a stub `.env` if missing (panel Environment Variables still win at
 * runtime because dotenv loads with override:false).
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');
const envPath = path.join(root, '.env');

fs.mkdirSync(dist, { recursive: true });
fs.writeFileSync(
  path.join(dist, 'README.txt'),
  'No compile step. Runtime entry: src/app.js\n',
  'utf8',
);

if (!fs.existsSync(envPath)) {
  fs.writeFileSync(
    envPath,
    [
      '# Stub created at build time for Hostinger.',
      '# Real secrets come from hPanel Environment Variables (not this file).',
      'NODE_ENV=production',
      '',
    ].join('\n'),
    'utf8',
  );
  console.log('Hostinger build: wrote stub .env (panel env vars still apply)');
}

console.log('Hostinger build ok — dist/ ready (entry remains src/app.js)');
