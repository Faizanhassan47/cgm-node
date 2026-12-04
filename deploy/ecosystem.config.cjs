/**
 * PM2 process file — API instances + one notification worker.
 * Prefer this OR node cluster.js, not both stacked.
 *
 *   pm2 start deploy/ecosystem.config.cjs --env staging
 */
const path = require('path');
const root = path.join(__dirname, '..');

module.exports = {
  apps: [
    {
      name: 'cgm-api-5001',
      cwd: root,
      script: 'src/api.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        PROCESS_ROLE: 'api',
        PORT: 5001,
        NODE_ENV: 'production',
      },
      max_memory_restart: '1500M',
      kill_timeout: 15000,
      listen_timeout: 10000,
      exp_backoff_restart_delay: 200,
    },
    {
      name: 'cgm-api-5002',
      cwd: root,
      script: 'src/api.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        PROCESS_ROLE: 'api',
        PORT: 5002,
        NODE_ENV: 'production',
      },
      max_memory_restart: '1500M',
      kill_timeout: 15000,
      exp_backoff_restart_delay: 200,
    },
    {
      name: 'cgm-api-5003',
      cwd: root,
      script: 'src/api.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        PROCESS_ROLE: 'api',
        PORT: 5003,
        NODE_ENV: 'production',
      },
      max_memory_restart: '1500M',
      kill_timeout: 15000,
      exp_backoff_restart_delay: 200,
    },
    {
      name: 'cgm-api-5004',
      cwd: root,
      script: 'src/api.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        PROCESS_ROLE: 'api',
        PORT: 5004,
        NODE_ENV: 'production',
      },
      max_memory_restart: '1500M',
      kill_timeout: 15000,
      exp_backoff_restart_delay: 200,
    },
    {
      name: 'cgm-worker',
      cwd: root,
      script: 'src/worker.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        PROCESS_ROLE: 'worker',
        NODE_ENV: 'production',
      },
      max_memory_restart: '1024M',
      kill_timeout: 20000,
      exp_backoff_restart_delay: 500,
    },
  ],
};
