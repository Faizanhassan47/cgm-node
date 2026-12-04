'use strict';

/**
 * Phase 7 — child process crash recovery + graceful shutdown (no Nginx/PM2 required).
 */
const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const results = [];
const PORT = Number(process.env.P7_RECOVERY_PORT || 5099);

function record(id, scenario, status, evidence, ms) {
  results.push({ testId: id, scenario, status, evidence, durationMs: ms });
  console.log(`${status} ${id} ${scenario}`);
}

function waitHealth(port, ms = 10000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get(`http://127.0.0.1:${port}/health`, (res) => {
        res.resume();
        if (res.statusCode === 200) return resolve(Date.now() - start);
        if (Date.now() - start > ms) return reject(new Error('health timeout'));
        setTimeout(tick, 150);
      });
      req.on('error', () => {
        if (Date.now() - start > ms) return reject(new Error('health timeout'));
        setTimeout(tick, 150);
      });
    };
    tick();
  });
}

const childScript = `
const http = require('http');
const port = Number(process.env.PORT);
let shutting = false;
const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }
  if (req.url === '/crash') {
    res.writeHead(200); res.end('bye');
    setTimeout(() => process.exit(42), 30);
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(port, '127.0.0.1');
function shutdown() {
  if (shutting) return;
  shutting = true;
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`;

function spawnChild() {
  return spawn(process.execPath, ['-e', childScript], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function main() {
  {
    const t0 = Date.now();
    const child = spawnChild();
    try {
      await waitHealth(PORT);
      const exitPromise = new Promise((resolve) => child.once('exit', (c) => resolve(c)));
      child.kill('SIGTERM');
      const code = await exitPromise;
      record(
        'P7-R-01',
        'graceful SIGTERM exits',
        code === 0 || code === null ? 'Pass' : 'Fail',
        { code },
        Date.now() - t0,
      );
    } catch (err) {
      try {
        child.kill('SIGKILL');
      } catch (_) {}
      record('P7-R-01', 'graceful SIGTERM exits', 'Fail', err.message, Date.now() - t0);
    }
  }

  {
    const t0 = Date.now();
    let current = null;
    let stopSupervising = false;
    let restartCount = 0;

    const supervise = () => {
      current = spawnChild();
      current.on('exit', () => {
        if (stopSupervising) return;
        restartCount += 1;
        setTimeout(supervise, 250);
      });
    };

    supervise();
    try {
      await waitHealth(PORT);
      await new Promise((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${PORT}/crash`, (res) => {
            res.resume();
            resolve();
          })
          .on('error', reject);
      });
      // Wait until old process gone and new process serves health.
      await new Promise((r) => setTimeout(r, 400));
      await waitHealth(PORT, 8000);
      record(
        'P7-R-02',
        'restart after crash',
        restartCount >= 1 ? 'Pass' : 'Fail',
        { restartCount },
        Date.now() - t0,
      );
    } catch (err) {
      record('P7-R-02', 'restart after crash', 'Fail', err.message, Date.now() - t0);
    } finally {
      stopSupervising = true;
      if (current) {
        current.removeAllListeners('exit');
        current.kill('SIGKILL');
      }
    }
  }

  {
    const t0 = Date.now();
    try {
      require('child_process').execFileSync('pm2', ['-v'], { encoding: 'utf8' });
      record('P7-R-03', 'PM2 available', 'Pass', 'found', Date.now() - t0);
    } catch {
      record(
        'P7-R-03',
        'PM2 available',
        'Blocked',
        'pm2 not installed; supervisor recovery covered by P7-R-02; deploy/ecosystem.config.cjs ready',
        Date.now() - t0,
      );
    }
  }

  const out = path.join(__dirname, '../../docs/PHASE7_PROCESS_RECOVERY_RESULTS.json');
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
  if (results.some((r) => r.status === 'Fail')) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
