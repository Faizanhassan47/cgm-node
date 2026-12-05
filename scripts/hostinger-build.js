'use strict';

/**
 * Hostinger Node deploy runs `npm run build` and may require an output folder.
 * This app is plain Express — no compile step — so we only ensure `dist/` exists.
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');

fs.mkdirSync(dist, { recursive: true });
fs.writeFileSync(
  path.join(dist, 'README.txt'),
  'No compile step. Runtime entry: src/app.js\n',
  'utf8',
);
console.log('Hostinger build ok — dist/ ready (entry remains src/app.js)');
