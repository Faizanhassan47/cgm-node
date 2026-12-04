'use strict';

/**
 * Print / apply env vars from deploy/scaling-profiles.json
 *
 *   node scripts/apply-scaling-profile.js staging-4c-8g
 *   node scripts/apply-scaling-profile.js staging-4c-8g --write .env.scaling
 */
const fs = require('fs');
const path = require('path');

const profileName = process.argv[2];
const writeIdx = process.argv.indexOf('--write');
const writePath = writeIdx >= 0 ? process.argv[writeIdx + 1] : null;

const profilesPath = path.join(__dirname, '..', 'deploy', 'scaling-profiles.json');
const data = JSON.parse(fs.readFileSync(profilesPath, 'utf8'));

if (!profileName || !data.profiles[profileName]) {
  console.error(
    'Usage: node scripts/apply-scaling-profile.js <profile> [--write file]',
  );
  console.error('Profiles:', Object.keys(data.profiles).join(', '));
  process.exit(1);
}

const p = data.profiles[profileName];
const lines = [`# Scaling profile: ${profileName}`, `# ${p.description || ''}`];
for (const [k, v] of Object.entries(p)) {
  if (['description', 'notes', 'reservedDbConnections', 'API_PORTS'].includes(k)) {
    continue;
  }
  if (Array.isArray(v)) continue;
  lines.push(`${k}=${v}`);
}
if (Array.isArray(p.API_PORTS)) {
  lines.push(`API_PORTS=${p.API_PORTS.join(',')}`);
}
lines.push(`# notes: ${p.notes || ''}`);
lines.push(
  `# hostinger: max_user_connections=${data.hostinger_constraints.max_user_connections}`,
);

const text = `${lines.join('\n')}\n`;
if (writePath) {
  fs.writeFileSync(path.resolve(writePath), text, 'utf8');
  console.log(`Wrote ${writePath}`);
} else {
  process.stdout.write(text);
}
