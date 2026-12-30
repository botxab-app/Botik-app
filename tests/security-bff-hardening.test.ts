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
import {
  buildUpstreamHeaders,
  evaluateApiProxyRoute,
  filterDownstreamHeaders,
  isBlockedStaticProbe,
  isSseStreamPath,
  resolveFrameAncestors,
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
  assert.equal(masked, '••••••••9876');
  assert.ok(!masked.includes('secret'));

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
    await new Promise<void>((resolve) => bffServer.close(() => resolve()));
    await new Promise<void>((resolve) => coreServer.close(() => resolve()));
  }
});
