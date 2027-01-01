import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  isMaskedOrEmptyToken,
  maskBrokerTokenForClient,
  stripRawSecretsFromBotConfig,
} from '../src/utils/tokenSecurity';
import {
  MemoryRateLimitStore,
  isSensitiveSourcePath,
  resolveFrameAncestors as resolveCoreFrameAncestors,
  verifyBffSecretHeader,
} from '../src/server/securityMiddleware';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildUpstreamHeaders,
  evaluateApiProxyRoute,
  extractTrustedClientIp,
  filterDownstreamHeaders,
  isBlockedStaticProbe,
  isSseStreamPath,
  isStrictAuthRateLimitPath,
  resolveFrameAncestors,
  resolveMaxRequestBodyBytes,
  resolveUpstreamTimeoutMs,
} from '../bff/bffPolicy';
import { createBffApp } from '../bff/server';
import {
  generateBotConfigJson,
  generateSingleBotPythonScript,
  generateMultiBotRunnerScript,
} from '../src/services/pythonGenerator';

test('tokenSecurity masks raw tokens and strips secrets from bot configs', () => {
  assert.equal(isMaskedOrEmptyToken(''), true);
  assert.equal(isMaskedOrEmptyToken('••••••••1234'), true);
  assert.equal(isMaskedOrEmptyToken('real_broker_secret_token_9876'), false);

  const masked = maskBrokerTokenForClient('eyJhbGciOiJIUzI1NiJ9.secret.9876');
  assert.equal(masked, '••••••••');
  assert.ok(!masked.includes('secret'));
  assert.ok(!masked.includes('9876'));

  const stripped = stripRawSecretsFromBotConfig({
    id: 'bot-1',
    ticker: 'SBER',
    keyId: 'key-bcs-1',
    refreshToken: 'raw_secret_token_abc',
    token: 'raw_secret_token_def',
    brokerToken: 'raw_secret_token_ghi',
  });
  assert.equal(stripped.keyId, 'key-bcs-1');
  assert.equal(stripped.refreshToken, undefined);
  assert.equal(stripped.token, undefined);
  assert.equal(stripped.brokerToken, undefined);
});

test('pythonGenerator never embeds refresh tokens into exported files', () => {
  const secretToken = 'SUPER_SECRET_BROKER_TOKEN_XYZ123';
  const botCfg: any = {
    id: 'bot-1',
    name: 'Test Bot',
    ticker: 'SBER',
    E: 50000,
    C: 0.8,
    P: 1.5,
    Z: 0.8,
    orderType: 'market',
    refreshToken: secretToken,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  assert.ok(!generateBotConfigJson(botCfg).includes(secretToken));
  assert.ok(!generateSingleBotPythonScript(botCfg).includes(secretToken));
  assert.ok(!generateMultiBotRunnerScript([botCfg]).includes(secretToken));
});

test('MemoryRateLimitStore enforces quota and resets after window', () => {
  const store = new MemoryRateLimitStore(1000, 3);
  try {
    const t0 = 10_000;
    assert.equal(store.check('ip1', t0).allowed, true);
    assert.equal(store.check('ip1', t0 + 10).allowed, true);
    assert.equal(store.check('ip1', t0 + 20).allowed, true);
    const blocked = store.check('ip1', t0 + 30);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.remaining, 0);

    // Different key is unaffected
    assert.equal(store.check('ip2', t0 + 30).allowed, true);

    // After window expires, ip1 is allowed again
    const reset = store.check('ip1', t0 + 1001);
    assert.equal(reset.allowed, true);
    assert.equal(reset.remaining, 2);
  } finally {
    store.destroy();
  }
});

test('isSensitiveSourcePath blocks Python bot sources, dotfiles, and traversal', () => {
  const blockedPaths = [
    '/martingale_v3.py',
    '/robot_host.py',
    '/trading_bot/base_bot.py',
    '/trading_bot/strategies.py',
    '/.env',
    '/.env.local',
    '/.git/config',
    '/state/users.json',
    '/state/.master.key',
    '/bot_data/bot-1/config.json',
    '/server.ts',
    '/src/server/apiRouter.ts',
    '/docker-compose.yml',
    '/assets/../../martingale_v3.py',
    '/assets/%2e%2e/server.ts',
  ];
  for (const p of blockedPaths) {
    assert.equal(isSensitiveSourcePath(p), true, `Expected ${p} to be blocked`);
    assert.equal(isBlockedStaticProbe(p), true, `Expected BFF static probe ${p} to be blocked`);
  }

  // Legitimate frontend & API routes remain allowed
  assert.equal(isSensitiveSourcePath('/'), false);
  assert.equal(isSensitiveSourcePath('/assets/index-abc123.js'), false);
  assert.equal(isSensitiveSourcePath('/api/bots'), false);
  assert.equal(isSensitiveSourcePath('/.well-known/acme-challenge/token'), false);

  // Vite dev pre-bundled deps allowed only in dev mode, strictly blocked in production
  assert.equal(isSensitiveSourcePath('/node_modules/.vite/deps/react.js', { allowViteDevDeps: true }), false);
  assert.equal(isSensitiveSourcePath('/node_modules/.vite/deps/react.js', { allowViteDevDeps: false }), true);
});

test('verifyBffSecretHeader validates shared secret in constant time', () => {
  assert.equal(verifyBffSecretHeader(undefined, ''), true);
  assert.equal(verifyBffSecretHeader('wrong', 'my-super-secret-32-chars-minimum-01'), false);
  assert.equal(verifyBffSecretHeader(undefined, 'my-super-secret-32-chars-minimum-01'), false);
  assert.equal(
    verifyBffSecretHeader('my-super-secret-32-chars-minimum-01', 'my-super-secret-32-chars-minimum-01'),
    true
  );
});

test('BFF policy blocks /api/internal/* and unknown routes, allows frontend API & SSE', () => {
  assert.equal(evaluateApiProxyRoute('/api/internal/bot-event').allowed, false);
  assert.equal(evaluateApiProxyRoute('/api/internal/bots/123/state').allowed, false);
  assert.equal(evaluateApiProxyRoute('/api/%2e%2e/internal/bot-event').allowed, false);
  assert.equal(evaluateApiProxyRoute('/api/unknown-debug-route').allowed, false);

  assert.equal(evaluateApiProxyRoute('/api/bots').allowed, true);
  assert.equal(evaluateApiProxyRoute('/api/auth/login').allowed, true);
  assert.equal(evaluateApiProxyRoute('/api/user/broker-keys').allowed, true);
  assert.equal(evaluateApiProxyRoute('/api/moex/quotes?tickers=SBER').allowed, true);

  assert.equal(isSseStreamPath('/api/notifications/stream'), true);
  assert.equal(isSseStreamPath('/api/backtest/jobs/job-123/stream'), true);
  assert.equal(isSseStreamPath('/api/bots'), false);

  const up = buildUpstreamHeaders({
    incomingHeaders: {
      cookie: 'botik_session=abc',
      'x-internal-secret': 'forged-secret',
      'x-bff-secret': 'forged-bff',
      'x-forwarded-for': '1.2.3.4, 5.6.7.8',
      origin: 'https://botik.online',
    },
    clientIp: '203.0.113.10',
    originalHost: 'botik.online',
    originalProto: 'https',
    bffSecret: 'real-bff-secret-12345678901234567890',
  });
  assert.equal(up['x-internal-secret'], undefined);
  assert.equal(up['x-bff-secret'], 'real-bff-secret-12345678901234567890');
  assert.equal(up['cookie'], 'botik_session=abc');
  assert.equal(up['x-forwarded-for'], '203.0.113.10');
  assert.equal(up['x-real-ip'], '203.0.113.10');

  assert.equal(resolveFrameAncestors(undefined), "'self'");
  assert.equal(resolveFrameAncestors('   '), "'self'");
  assert.equal(resolveFrameAncestors("'self' https://partner.example"), "'self' https://partner.example");
  assert.equal(resolveFrameAncestors("'self'; script-src 'unsafe-inline'\r\nX-Injected: 1"), "'self' script-src 'unsafe-inline' X-Injected: 1");
  assert.equal(resolveCoreFrameAncestors(undefined), "'self'");
  assert.equal(resolveCoreFrameAncestors("'self'; evil"), "'self' evil");

  const down = filterDownstreamHeaders({
    'content-type': 'application/json',
    'x-powered-by': 'Express',
    server: 'Node',
    'set-cookie': ['botik_session=xyz; HttpOnly'],
  });
  assert.equal(down['x-powered-by'], undefined);
  assert.equal(down['server'], undefined);
  assert.deepEqual(down['set-cookie'], ['botik_session=xyz; HttpOnly']);
});

test('BFF Gateway live HTTP proxy blocks probes, strips forged secrets, and proxies allowlisted API', async () => {
  const bffSecret = 'test-bff-shared-secret-32-chars-ok';
  let capturedUpstreamHeaders: http.IncomingHttpHeaders | null = null;

  // Mock isolated Core API server
  const coreServer = http.createServer((req, res) => {
    capturedUpstreamHeaders = req.headers;
    if (req.url === '/api/bots' && req.headers['x-bff-secret'] === bffSecret) {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Powered-By': 'ShouldBeStripped',
        'Set-Cookie': 'botik_session=test123; Path=/; HttpOnly',
      });
      res.end(JSON.stringify({ success: true, data: [{ botId: 'bot-1' }] }));
      return;
    }
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'Core rejected' }));
  });

  await new Promise<void>((resolve) => coreServer.listen(0, '127.0.0.1', resolve));
  const corePort = (coreServer.address() as AddressInfo).port;

  const bffApp = createBffApp({
    coreApiUrl: `http://127.0.0.1:${corePort}`,
    bffSharedSecret: bffSecret,
    isProd: true,
    rateLimitPerMin: 50,
  });
  const bffServer = http.createServer(bffApp);
  await new Promise<void>((resolve) => bffServer.listen(0, '127.0.0.1', resolve));
  const bffPort = (bffServer.address() as AddressInfo).port;

  try {
    // 1. Blocked static probe for Python bot code
    const pyRes = await fetch(`http://127.0.0.1:${bffPort}/martingale_v3.py`);
    assert.equal(pyRes.status, 403);

    // 2. Blocked /api/internal/* route at BFF perimeter
    const internalRes = await fetch(`http://127.0.0.1:${bffPort}/api/internal/bot-event`, {
      method: 'POST',
      headers: { 'x-internal-secret': 'forged' },
    });
    assert.equal(internalRes.status, 403);

    // 3. Blocked non-allowlisted API route
    const unknownRes = await fetch(`http://127.0.0.1:${bffPort}/api/debug/dump`);
    assert.equal(unknownRes.status, 403);

    // 4. Valid allowlisted API call gets genuine X-BFF-Secret, strips forged X-Internal-Secret & X-Powered-By
    const botsRes = await fetch(`http://127.0.0.1:${bffPort}/api/bots`, {
      headers: {
        cookie: 'botik_session=client_cookie',
        'x-internal-secret': 'attacker-forged',
        'x-bff-secret': 'attacker-forged-bff',
      },
    });
    assert.equal(botsRes.status, 200);
    assert.equal(botsRes.headers.get('x-powered-by'), null);
    assert.ok(botsRes.headers.get('content-security-policy')?.includes("connect-src 'self' ws: wss:"));
    assert.ok(!botsRes.headers.get('content-security-policy')?.includes('iss.moex.com'));
    assert.ok(botsRes.headers.get('content-security-policy')?.includes("frame-ancestors 'self'"));
    assert.ok(!botsRes.headers.get('content-security-policy')?.includes('*.google.com'));
    assert.ok(!botsRes.headers.get('content-security-policy')?.includes('*.run.app'));
    const body = await botsRes.json();
    assert.equal(body.success, true);
    assert.equal(body.data[0].botId, 'bot-1');
    assert.equal(capturedUpstreamHeaders?.['x-bff-secret'], bffSecret);
    assert.equal(capturedUpstreamHeaders?.['x-internal-secret'], undefined);
    assert.equal(capturedUpstreamHeaders?.['cookie'], 'botik_session=client_cookie');
  } finally {
    bffApp.destroyUpstreamAgent?.();
    await new Promise<void>((resolve) => bffServer.close(() => resolve()));
    await new Promise<void>((resolve) => coreServer.close(() => resolve()));
  }
});

test('BFF policy helpers handle multi-hop proxy IPs, strict auth buckets, route timeouts, and body limits', () => {
  // Multi-hop XFF extraction (e.g. outer TLS Nginx + docker nginx-waf -> BFF)
  assert.equal(
    extractTrustedClientIp({
      socketIp: '172.18.0.2',
      xForwardedFor: '1.1.1.1, 203.0.113.50, 172.18.0.1',
      trustProxyHops: 2,
    }),
    '203.0.113.50'
  );
  // Single-hop XFF extraction
  assert.equal(
    extractTrustedClientIp({
      socketIp: '127.0.0.1',
      xForwardedFor: '1.1.1.1, 203.0.113.50',
      trustProxyHops: 1,
    }),
    '203.0.113.50'
  );
  // Direct untrusted socket ignores spoofed XFF
  assert.equal(
    extractTrustedClientIp({
      socketIp: '198.51.100.77',
      xForwardedFor: '203.0.113.50',
      trustProxyHops: 1,
    }),
    '198.51.100.77'
  );

  // Strict auth rate limiting applies only to credential mutations, not GET /api/auth/me
  assert.equal(isStrictAuthRateLimitPath('POST', '/api/auth/login'), true);
  assert.equal(isStrictAuthRateLimitPath('POST', '/api/auth//login'), true);
  assert.equal(isStrictAuthRateLimitPath('POST', '/api/auth/register-request'), true);
  assert.equal(isStrictAuthRateLimitPath('GET', '/api/auth/me'), false);
  assert.equal(isStrictAuthRateLimitPath('GET', '/api/auth/pin/status'), false);

  // Dot-segment /./ traversal rejected at BFF policy
  assert.equal(evaluateApiProxyRoute('/api/auth/./login').allowed, false);

  // Route-aware timeouts & body caps
  assert.equal(resolveUpstreamTimeoutMs('/api/notifications/stream', 60_000, 330_000), 0);
  assert.equal(resolveUpstreamTimeoutMs('/api/backtest/run', 60_000, 330_000), 330_000);
  assert.equal(resolveUpstreamTimeoutMs('/api/bots', 60_000, 330_000), 60_000);

  assert.equal(resolveMaxRequestBodyBytes('/api/admin/banners'), 16 * 1024 * 1024);
  assert.equal(resolveMaxRequestBodyBytes('/api/user/profile'), 11 * 1024 * 1024);
  assert.equal(resolveMaxRequestBodyBytes('/api/bots'), 1024 * 1024);

  // Upstream CSP stripped so BFF edge CSP remains authoritative
  const filtered = filterDownstreamHeaders({
    'content-type': 'application/json',
    'content-security-policy': "default-src 'none'",
  });
  assert.equal(filtered['content-security-policy'], undefined);
});

test('BFF Gateway enforces 413 body limit, 504 timeout, SSE disconnect cleanup, edge CSP, and 404 for missing assets', async () => {
  const bffSecret = 'test-bff-hardening-stage1-secret-32c';
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-bff-dist-'));
  fs.writeFileSync(path.join(tmpDist, 'index.html'), '<!doctype html><html><body>SPA</body></html>');
  fs.mkdirSync(path.join(tmpDist, 'assets'));
  fs.writeFileSync(path.join(tmpDist, 'assets', 'app-123.js'), 'console.log("ok");');

  let coreHits = 0;
  let coreSseClosed = false;
  let resolveCoreSseClosed!: () => void;
  const coreSseClosedPromise = new Promise<void>((r) => {
    resolveCoreSseClosed = r;
  });

  const coreServer = http.createServer((req, res) => {
    coreHits += 1;
    if (req.url === '/api/bots') {
      // Send a conflicting CSP header from Core to ensure BFF strips it and preserves edge CSP
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Security-Policy': "frame-ancestors 'none'; default-src 'none'",
      });
      res.end(JSON.stringify({ success: true, forwardedFor: req.headers['x-forwarded-for'] }));
      return;
    }
    if (req.url === '/api/auth/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, authenticated: true }));
      return;
    }
    if (req.url === '/api/moex/quotes') {
      // Intentionally hang past BFF test timeout to verify 504
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ late: true }));
        }
      }, 1500).unref();
      return;
    }
    if (req.url === '/api/notifications/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });
      res.write('event: connected\ndata: {"ok":true}\n\n');
      res.on('close', () => {
        coreSseClosed = true;
        resolveCoreSseClosed();
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  });

  await new Promise<void>((resolve) => coreServer.listen(0, '127.0.0.1', resolve));
  const corePort = (coreServer.address() as AddressInfo).port;

  const bffApp = createBffApp({
    coreApiUrl: `http://127.0.0.1:${corePort}`,
    bffSharedSecret: bffSecret,
    distDir: tmpDist,
    isProd: true,
    rateLimitPerMin: 50,
    authRateLimitPerMin: 2,
    upstreamTimeoutMs: 180,
    trustProxyHops: 2,
    maxBodyBytes: 128,
    powEnabled: false,
  });
  const bffServer = http.createServer(bffApp);
  await new Promise<void>((resolve) => bffServer.listen(0, '127.0.0.1', resolve));
  const bffPort = (bffServer.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${bffPort}`;

  try {
    // 1. BFF preserves edge CSP (not overwritten by Core's CSP) and resolves 2-hop client IP
    const botsRes = await fetch(`${base}/api/bots`, {
      headers: { 'X-Forwarded-For': '9.9.9.9, 203.0.113.88, 172.18.0.1' },
    });
    assert.equal(botsRes.status, 200);
    assert.ok(botsRes.headers.get('content-security-policy')?.includes("frame-ancestors 'self'"));
    const botsBody = await botsRes.json();
    assert.equal(botsBody.forwardedFor, '203.0.113.88');

    // 2. GET /api/auth/me does not exhaust strict authRateLimitPerMin (2)
    for (let i = 0; i < 4; i += 1) {
      const meRes = await fetch(`${base}/api/auth/me`);
      assert.equal(meRes.status, 200, `GET /api/auth/me #${i + 1} should not hit strict auth rate limit`);
    }

    // 3. Oversized payload returns 413 at BFF without hitting Core
    const hitsBefore413 = coreHits;
    const tooBigRes = await fetch(`${base}/api/bots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: 'x'.repeat(256) }),
    });
    assert.equal(tooBigRes.status, 413);
    assert.equal(coreHits, hitsBefore413, 'Oversized request with Content-Length must not hit Core');

    // 4. Upstream timeout returns 504 Gateway Timeout (not 502)
    const timeoutRes = await fetch(`${base}/api/moex/quotes`);
    assert.equal(timeoutRes.status, 504);

    // 5. SSE disconnect propagates to Core immediately (prevents SSE socket leaks)
    const sseController = new AbortController();
    const sseRes = await fetch(`${base}/api/notifications/stream`, { signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    assert.ok(new TextDecoder().decode(firstChunk.value).includes('connected'));
    sseController.abort();
    await Promise.race([
      coreSseClosedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Core SSE stream did not close on client abort')), 1500)),
    ]);
    assert.equal(coreSseClosed, true);

    // 6. Missing static asset returns 404 (not index.html), while SPA route returns index.html with no-store
    const missingAsset = await fetch(`${base}/assets/deleted-chunk.js`);
    assert.equal(missingAsset.status, 404);
    const existingAsset = await fetch(`${base}/assets/app-123.js`);
    assert.equal(existingAsset.status, 200);
    assert.ok(existingAsset.headers.get('cache-control')?.includes('immutable'));
    const spaRoute = await fetch(`${base}/profile`);
    assert.equal(spaRoute.status, 200);
    assert.ok(spaRoute.headers.get('cache-control')?.includes('no-store'));
    assert.ok((await spaRoute.text()).includes('SPA'));
  } finally {
    bffApp.destroyUpstreamAgent?.();
    await new Promise<void>((resolve) => bffServer.close(() => resolve()));
    await new Promise<void>((resolve) => coreServer.close(() => resolve()));
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }
});

test('Stage 2: /assets/aistudio allows only official app logos and blocks internal audit/config artifacts', () => {
  assert.equal(isSensitiveSourcePath('/assets/aistudio/botik_white_28c929b8.png'), false);
  assert.equal(isSensitiveSourcePath('/assets/aistudio/ico_botik_6d015371.png'), false);
  assert.equal(isBlockedStaticProbe('/assets/aistudio/botik_white_28c929b8.png'), false);
  assert.equal(isBlockedStaticProbe('/assets/aistudio/ico_botik_6d015371.png'), false);

  const leakedPaths = [
    '/assets/aistudio',
    '/assets/aistudio/_____-____________-2026-12-28_e0b1a85d.md',
    '/assets/aistudio/ecosystem.config_6d44ffb5.js',
    '/assets/aistudio/clients.example_59f0a0d8.json',
    '/assets/aistudio/fix-vs-agent-v6_9058ced4.txt',
  ];
  for (const p of leakedPaths) {
    assert.equal(isSensitiveSourcePath(p), true, `Core should block ${p}`);
    assert.equal(isBlockedStaticProbe(p), true, `BFF should block ${p}`);
  }
});

test('Stage 2: Dockerfiles, docker-compose, Nginx WAF, and PM2 configs follow hardened BFF invariants', () => {
  const root = path.resolve(process.cwd());
  const dockerfileBff = fs.readFileSync(path.join(root, 'Dockerfile.bff'), 'utf8');
  assert.ok(dockerfileBff.includes('express@4.'), 'Dockerfile.bff must pin Express 4.x');
  assert.ok(!dockerfileBff.includes('CMD ["npx"'), 'Dockerfile.bff must not use npx on read_only FS');
  assert.ok(dockerfileBff.includes('./node_modules/.bin/tsx'), 'Dockerfile.bff should invoke local tsx binary');
  assert.ok(dockerfileBff.includes('HEALTHCHECK'), 'Dockerfile.bff must declare HEALTHCHECK');

  const dockerfileCore = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  assert.ok(dockerfileCore.includes('BUILD_FRONTEND'), 'Dockerfile must support BUILD_FRONTEND arg');
  assert.ok(dockerfileCore.includes('if [ -f package-lock.json ]'), 'Dockerfile must handle missing package-lock.json');

  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
  assert.ok(compose.includes('env_file:'), 'trading-core must load .env via env_file');
  assert.ok(compose.includes('BUILD_FRONTEND: "false"'), 'trading-core must skip frontend build');
  assert.ok(compose.includes('./certs:/app/certs:ro'), 'trading-core must mount ./certs');
  assert.ok(compose.includes('condition: service_healthy'), 'compose services must wait for service_healthy');

  const nginxConf = fs.readFileSync(path.join(root, 'deploy/nginx/nginx.conf'), 'utf8');
  assert.ok(nginxConf.includes('real_ip_recursive on;'), 'Nginx must resolve outer proxy real_ip recursively');
  assert.ok(nginxConf.includes('map $http_x_forwarded_proto $forwarded_proto'), 'Nginx must preserve X-Forwarded-Proto');
  assert.ok(nginxConf.includes('keepalive_timeout 55s;'), 'Nginx upstream keepalive must be below BFF 65s');
  assert.ok(nginxConf.includes('proxy_read_timeout 360s;'), 'Nginx must allow 360s for /api/backtest/run');
  assert.ok(!nginxConf.includes('location ^~ /api/auth/'), 'Nginx must not throttle GET /api/auth/me under strict auth limit');
});
