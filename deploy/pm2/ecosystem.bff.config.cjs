// ==============================================================================
// PM2 configuration for separated BFF Gateway + Core API on a Linux VPS (no Docker)
// Usage:
//   1. Ensure .env has APP_SECRET_KEY (>= 32 chars) and BFF_SHARED_SECRET (>= 32 chars)
//   2. npm run build
//   3. pm2 start deploy/pm2/ecosystem.bff.config.cjs
//
// Point host Nginx (deploy/nginx/vps-site.conf.example) to 127.0.0.1:3000 (botik-bff).
// Core API (botik-core) binds strictly to 127.0.0.1:4000 and rejects calls without X-BFF-Secret.
// ==============================================================================

const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');

module.exports = {
  apps: [
    {
      name: 'botik-core',
      cwd: ROOT,
      script: './node_modules/.bin/tsx',
      args: 'server.ts',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 20,
      restart_delay: 3000,
      kill_timeout: 6000,
      env: {
        NODE_ENV: 'production',
        BIND_HOST: '127.0.0.1',
        PORT: '4000',
        CORE_ONLY_MODE: 'true',
        TRUST_PROXY_HOPS: '1',
      },
    },
    {
      name: 'botik-bff',
      cwd: ROOT,
      script: './node_modules/.bin/tsx',
      args: 'bff/server.ts',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 20,
      restart_delay: 2000,
      kill_timeout: 6000,
      env: {
        NODE_ENV: 'production',
        BFF_HOST: '127.0.0.1',
        BFF_PORT: '3000',
        CORE_API_URL: 'http://127.0.0.1:4000',
        BFF_TRUST_PROXY_HOPS: '1',
        BFF_UPSTREAM_TIMEOUT_MS: '60000',
        BFF_BACKTEST_TIMEOUT_MS: '330000',
      },
    },
  ],
};
