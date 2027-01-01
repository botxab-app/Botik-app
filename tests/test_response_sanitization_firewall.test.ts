/**
 * Defense-in-depth tests for Core API DTO allowlist sanitization,
 * BFF Gateway Outbound JSON Response Firewall, anti-cache headers,
 * and client browser storage minimization.
 *
 * Run: npx --yes tsx --test tests/test_response_sanitization_firewall.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  sanitizeBotActionResponseForClient,
  sanitizeBotConfigForClient,
  sanitizeBotProcessStatusForClient,
  sanitizeBotStateForClient,
  sanitizeBrokerKeyForClient,
  sanitizePublicBannersConfig,
  sanitizePublicLogBlock,
  sanitizePublicLogLine,
  sanitizePublicUser,
} from '../src/server/responseSanitizer';
import {
  applyPrivateApiCacheHeaders,
  scrubBffJsonPayload,
} from '../bff/responseFirewall';
import { createBffApp } from '../bff/server';
import { stripRawSecretsFromBotConfig } from '../src/utils/tokenSecurity';

test('Core responseSanitizer: sanitizePublicUser uses strict allowlist and strips ciphertexts, bots, brokerKeys, brokerTokens, tokenVersion, telegramChatId', () => {
  const rawStoredUser = {
    id: 'user-1774615871130',
    email: 'trader@example.com',
    name: 'Trader',
    passwordHash: '$2a$10$abcdefghijklmnopqrstuvwxyz123456789012345678901234567',
    createdAt: '2026-03-27T12:51:11.130Z',
    role: 'pro',
    demoBalance: 100000,
    bonusBalance: 500,
    bcsConnected: true,
    emailVerified: true,
    tokenVersion: 7,
    telegramChatId: '642228209',
    telegramUsername: 'trader_tg',
    globalRefreshToken: 'enc:v2:aabbccdd:eeff0011:deadbeef1234567890',
    brokerTokens: {
      bcs: 'enc:v2:11223344:55667788:cafebabe99887766',
      finam: 'enc:v2:22334455:66778899:feedface11223344',
    },
    brokerKeys: [
      {
        id: 'key-bcs-1',
        broker: 'bcs',
        name: 'Main BCS',
        token: 'enc:v2:99887766:55443322:1100aabbccddeeff',
      },
    ],
    bots: [
      {
        id: 'bot-1',
        ticker: 'SBER',
        token: 'enc:v2:00112233:44556677:8899aabbccddeeff',
        state: { workdir: '/home/user1/botik/bot_data/bot-1', pid: 968785 },
      },
    ],
    internalFlag: 'should-not-leak',
  };

  const safe = sanitizePublicUser(rawStoredUser, {
    hasToken: true,
    maskedToken: '••••••••9876',
    defaultNotificationPreferences: { inApp: { enabled: true } },
  })!;

  assert.equal(safe.id, 'user-1774615871130');
  assert.equal(safe.email, 'trader@example.com');
  assert.equal(safe.role, 'pro');
  assert.equal(safe.hasToken, true);
  assert.equal(safe.maskedToken, '••••••••');
  assert.ok(!safe.maskedToken.includes('9876'));
  assert.equal(safe.hasTelegram, true);
  assert.equal(safe.telegramUsername, 'trader_tg');

  // Strict omissions
  assert.equal('passwordHash' in safe, false);
  assert.equal('globalRefreshToken' in safe, false);
  assert.equal('brokerTokens' in safe, false);
  assert.equal('brokerKeys' in safe, false);
  assert.equal('bots' in safe, false);
  assert.equal('tokenVersion' in safe, false);
  assert.equal('telegramChatId' in safe, false);
  assert.equal('internalFlag' in safe, false);
  assert.ok(!JSON.stringify(safe).includes('enc:v2:'));
});

test('Core responseSanitizer: bot status, bot config, state, logs, and banners strip infra/secrets while keeping visible UI fields', () => {
  const rawProc = {
    botId: 'bot-1797352649039',
    ticker: 'SBER',
    name: 'TEMA SBER',
    pid: 968785,
    status: 'running',
    startedAt: '2026-12-29T10:00:00.000Z',
    uptimeSeconds: 1200,
    lastLog: 'ServerSupervisor | Ошибка чтения /home/user1/botik-test/bot_data/bot-1/state.json (PID: 968785) enc:v2:aaaa:bbbb:cccc',
    logsCount: 15,
    shardIndex: 0,
    executionMode: 'shard',
    state: {
      position_open: true,
      current_quantity: 10,
      average_price: 270.5,
      last_price: 272.1,
      total_realized_profit: 150.25,
      workdir: '/home/user1/botik-test/bot_data/bot-1797352649039',
      pid: 968785,
      multik_state: {
        position_side: 'long',
        timeframe: 'M15',
        trades_count: 4,
        tema_value: 271.4,
        tema_direction: 'up',
        tema_confirmed_trend: 'BUY',
        config_signature: 'deadbeef123456',
        tema_startup_bar_key: '2026-12-29T09:45:00',
        adverse_exit_bar_key: '2026-12-29T09:30:00',
        post_adverse_bias_pending: true,
        own_position_confirmed: true,
      },
      futures_state: {
        class_code: 'SPBFUT',
        step_price: 10.5,
        max_contracts: 5,
        internal_margin_debug: 'hidden',
      },
    },
  };

  const userStatus = sanitizeBotProcessStatusForClient(rawProc, { isAdmin: false })!;
  assert.equal(userStatus.botId, 'bot-1797352649039');
  assert.equal(userStatus.status, 'running');
  assert.equal('pid' in userStatus, false);
  assert.equal('shardIndex' in userStatus, false);
  assert.equal('executionMode' in userStatus, false);
  assert.ok(!userStatus.lastLog.includes('ServerSupervisor'));
  assert.ok(!userStatus.lastLog.includes('/home/user1'));
  assert.ok(!userStatus.lastLog.includes('968785'));
  assert.ok(!userStatus.lastLog.includes('enc:v2:'));

  // Visible state preserved, internal state stripped
  assert.equal(userStatus.state.last_price, 272.1);
  assert.equal(userStatus.state.workdir, undefined);
  assert.equal(userStatus.state.pid, undefined);
  assert.equal(userStatus.state.multik_state.tema_value, 271.4);
  assert.equal(userStatus.state.multik_state.position_side, 'long');
  assert.equal(userStatus.state.multik_state.config_signature, undefined);
  assert.equal(userStatus.state.multik_state.tema_startup_bar_key, undefined);
  assert.equal(userStatus.state.multik_state.post_adverse_bias_pending, undefined);
  assert.equal(userStatus.state.futures_state.step_price, 10.5);
  assert.equal(userStatus.state.futures_state.internal_margin_debug, undefined);

  // Bot config strips token, userEmail, workdir, pid
  const cleanCfg = sanitizeBotConfigForClient({
    id: 'bot-1',
    name: 'Test',
    ticker: 'SBER',
    keyId: 'key-bcs-1',
    token: 'enc:v2:1234:5678:90ab',
    refreshToken: 'raw_secret_token',
    userEmail: 'owner@example.com',
    userId: 'user-1',
    workdir: '/home/user1/bot_data/bot-1',
    pid: 12345,
    E: 50000,
    C: 0.5,
    P: 1.5,
    Z: 0.8,
    orderType: 'market',
    state: { workdir: '/home/user1/bot_data/bot-1', pid: 12345, last_price: 270 },
  })!;
  assert.equal(cleanCfg.keyId, 'key-bcs-1');
  assert.equal(cleanCfg.token, undefined);
  assert.equal(cleanCfg.refreshToken, undefined);
  assert.equal(cleanCfg.userEmail, undefined);
  assert.equal(cleanCfg.userId, undefined);
  assert.equal(cleanCfg.workdir, undefined);
  assert.equal(cleanCfg.pid, undefined);
  assert.equal(cleanCfg.state.workdir, undefined);
  assert.equal(cleanCfg.state.pid, undefined);
  assert.equal(cleanCfg.state.last_price, 270);

  // Broker key never returns enc:v2
  const cleanKey = sanitizeBrokerKeyForClient(
    { id: 'k1', broker: 'bcs', name: 'Main', createdAt: '2026-01-01', secretNote: 'nope' },
    'enc:v2:1111:2222:3333'
  )!;
  assert.equal(cleanKey.token, '••••••••');
  assert.equal('secretNote' in cleanKey, false);

  // Action response omits pid for regular user
  const actionRes = sanitizeBotActionResponseForClient(
    { success: true, pid: 77777, message: 'Started /home/user1/bot_data/b1 PID: 77777' },
    { isAdmin: false }
  );
  assert.equal('pid' in actionRes, false);
  assert.ok(!actionRes.message.includes('/home/user1'));
  assert.ok(!actionRes.message.includes('77777'));

  // Public banners preserve PromoBannersConfig UI schema and strip disabled items, clicksCount, timestamps, and unused action targets
  const publicBanners = sanitizePublicBannersConfig({
    carouselEnabled: true,
    autoplaySeconds: 6,
    updatedAt: '2026-11-04T00:00:00.000Z',
    banners: [
      {
        id: 'b-active',
        titleLine1: 'Promo Line 1',
        titleLine2: 'Promo Line 2',
        badgeText: 'NEW',
        buttonText: 'Open',
        showButton: true,
        actionType: 'url',
        actionUrl: 'https://t.me/botik_online',
        internalTarget: 'bonuses',
        colorTheme: 'purple',
        illustration: 'trophy',
        enabled: true,
        showOnDashboard: true,
        showOnPresets: false,
        allowDismiss: false,
        clicksCount: 421,
        createdAt: '2026-01-01',
        updatedAt: '2026-02-01',
        order: 0,
      },
      {
        id: 'b-internal',
        titleLine1: 'Internal Banner',
        titleLine2: 'Subtitle',
        badgeText: 'PRO',
        buttonText: 'Go',
        showButton: true,
        actionType: 'internal',
        actionUrl: 'https://t.me/unused_secret_url',
        internalTarget: 'presets',
        colorTheme: 'emerald',
        illustration: 'rocket',
        enabled: true,
        showOnDashboard: true,
        showOnPresets: true,
        allowDismiss: true,
        clicksCount: 18,
        createdAt: '2026-01-02',
        updatedAt: '2026-02-02',
        order: 1,
      },
      {
        id: 'b-hidden',
        titleLine1: 'Draft',
        enabled: false,
        clicksCount: 99,
      },
    ],
  });
  assert.equal(publicBanners.carouselEnabled, true);
  assert.equal(publicBanners.autoplaySeconds, 6);
  assert.equal('updatedAt' in publicBanners, false);
  assert.equal(publicBanners.banners.length, 2);
  assert.equal(publicBanners.banners[0].id, 'b-active');
  assert.equal(publicBanners.banners[0].titleLine1, 'Promo Line 1');
  assert.equal(publicBanners.banners[0].titleLine2, 'Promo Line 2');
  assert.equal('clicksCount' in publicBanners.banners[0], false);
  assert.equal('createdAt' in publicBanners.banners[0], false);
  assert.equal('updatedAt' in publicBanners.banners[0], false);
  assert.equal(publicBanners.banners[0].actionUrl, 'https://t.me/botik_online');
  assert.equal(publicBanners.banners[1].id, 'b-internal');
  assert.equal(publicBanners.banners[1].actionUrl, '');
  assert.equal(publicBanners.banners[1].internalTarget, 'presets');

  // Multi-line log download sanitizer scrubs server paths, PIDs, encrypted blobs, JWTs, and supervisor prefix
  const scrubbedLogBlock = sanitizePublicLogBlock([
    'ServerSupervisor | Starting process at /home/user1/botik/bot_data/bot-1/state.json (PID: 968785)',
    'Token enc:v2:aaaa1111:bbbb2222:cccc33334444 and Bearer eyJhbGciOiJIUzI1NiJ9.payloadpayload.signaturesig',
    'Normal trading log: SBER price 271.50',
  ].join('\n'));
  assert.ok(!scrubbedLogBlock.includes('ServerSupervisor'));
  assert.ok(!scrubbedLogBlock.includes('/home/user1'));
  assert.ok(!scrubbedLogBlock.includes('968785'));
  assert.ok(!scrubbedLogBlock.includes('enc:v2:'));
  assert.ok(!scrubbedLogBlock.includes('signaturesig'));
  assert.ok(scrubbedLogBlock.includes('Normal trading log: SBER price 271.50'));
  assert.equal(scrubbedLogBlock.split('\n').length, 3);
});

test('BFF Response Firewall unit test: scrubs forbidden keys, ciphertexts, salts, paths, and respects exceptions', () => {
  const leaky = {
    success: true,
    salt: 'secret-server-salt-should-strip',
    tokenVersion: 9,
    user: {
      id: 'u-1',
      email: 'u@example.com',
      passwordHash: '$2a$10$abcdefghijklmnopqrstuvwxyz123456789012345678901234567',
      telegramChatId: '123456789',
      brokerTokens: { bcs: 'enc:v2:aaaa:bbbb:cccc' },
      globalRefreshToken: 'enc:v2:1111:2222:3333',
      maskedToken: '••••••••9876',
    },
    brokerKeys: [
      { id: 'k1', name: 'BCS', token: '••••••••4321' },
      { id: 'k2', name: 'Leaked', token: 'enc:v2:dead:beef:cafe012345' },
    ],
    bots: [
      {
        botId: 'bot-1',
        pid: 968785,
        shardIndex: 0,
        executionMode: 'shard',
        lastLog: 'Error at /home/user1/botik/bot_data/bot-1/state.json with enc:v2:aaaa:bbbb:cccc1234',
        state: {
          last_price: 270,
          workdir: '/home/user1/botik/bot_data/bot-1',
          multik_state: {
            tema_value: 269.5,
            config_signature: 'abcdef',
          },
        },
      },
    ],
    banners: [{ id: 'b1', title: 'Hi', clicksCount: 55 }],
  };

  const { data: cleaned } = scrubBffJsonPayload<any>(leaky, { requestPath: '/api/auth/login' });
  const serialized = JSON.stringify(cleaned);

  assert.equal(cleaned.salt, undefined);
  assert.equal(cleaned.tokenVersion, undefined);
  assert.equal(cleaned.user.passwordHash, undefined);
  assert.equal(cleaned.user.telegramChatId, undefined);
  assert.equal(cleaned.user.brokerTokens, undefined);
  assert.equal(cleaned.user.globalRefreshToken, undefined);
  assert.equal(cleaned.user.maskedToken, '••••••••');
  assert.equal(cleaned.brokerKeys[0].token, '••••••••');
  assert.ok(!serialized.includes('9876'));
  assert.ok(!serialized.includes('4321'));
  assert.equal(cleaned.brokerKeys[1].token, undefined);
  assert.equal(cleaned.bots[0].pid, undefined);
  assert.equal(cleaned.bots[0].shardIndex, undefined);
  assert.equal(cleaned.bots[0].executionMode, undefined);
  assert.equal(cleaned.bots[0].state.workdir, undefined);
  assert.equal(cleaned.bots[0].state.last_price, 270);
  assert.equal(cleaned.bots[0].state.multik_state.tema_value, 269.5);
  assert.equal(cleaned.bots[0].state.multik_state.config_signature, undefined);
  assert.equal(cleaned.banners[0].clicksCount, undefined);
  assert.ok(!serialized.includes('enc:v2:'));
  assert.ok(!serialized.includes('/home/user1'));

  // Telegram bind token endpoint retains its single-use top-level bind token
  const tgBind = scrubBffJsonPayload<any>(
    { success: true, token: 'bind_single_use_abc123', deepLink: 'https://t.me/bot?start=bind_abc' },
    { requestPath: '/api/notifications/telegram/bind-token' }
  );
  assert.equal(tgBind.data.token, 'bind_single_use_abc123');

  // Cache headers helper strips ETag and enforces private no-store
  const headers = applyPrivateApiCacheHeaders({
    'content-type': 'application/json',
    etag: '"abc123"',
    'cache-control': 'public, max-age=3600',
  });
  assert.equal(headers.etag, undefined);
  assert.equal(headers['cache-control'], 'no-store, no-cache, must-revalidate, private');
  assert.equal(headers.pragma, 'no-cache');
  assert.equal(headers.expires, '0');
});

test('BFF Gateway live HTTP integration: scrubs intentionally leaky Core responses (including gzip) and preserves PoW salt', async () => {
  const bffSecret = 'test-firewall-bff-secret-32-chars-ok';

  // Mock compromised/leaky Core API returning forbidden fields (including gzipped payload)
  const coreServer = http.createServer((req, res) => {
    if (req.url === '/api/auth/login') {
      const payload = JSON.stringify({
        success: true,
        salt: 'leaked-core-salt',
        user: {
          id: 'u-1',
          email: 'user@example.com',
          name: 'Test',
          role: 'pro',
          tokenVersion: 3,
          telegramChatId: '999888777',
          brokerTokens: { bcs: 'enc:v2:11112222:33334444:555566667777' },
          brokerKeys: [{ id: 'k1', broker: 'bcs', name: 'Main', token: 'enc:v2:aaaa:bbbb:ccccdddd' }],
          maskedToken: '••••••••1234',
        },
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        ETag: '"should-be-stripped"',
        'Cache-Control': 'public, max-age=600',
      });
      res.end(payload);
      return;
    }

    if (req.url === '/api/bots') {
      const gzipped = zlib.gzipSync(
        Buffer.from(
          JSON.stringify({
            success: true,
            data: [
              {
                botId: 'bot-1',
                ticker: 'SBER',
                status: 'running',
                pid: 968785,
                shardIndex: 0,
                executionMode: 'shard',
                state: {
                  last_price: 271.2,
                  workdir: '/home/user1/botik/bot_data/bot-1',
                  pid: 968785,
                  multik_state: { tema_value: 270.1, config_signature: 'sig123' },
                },
              },
            ],
          }),
          'utf-8'
        )
      );
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      });
      res.end(gzipped);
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
    isProd: true,
    powEnabled: false,
    rateLimitPerMin: 100,
    authRateLimitPerMin: 100,
  });
  const bffServer = http.createServer(bffApp);
  await new Promise<void>((resolve) => bffServer.listen(0, '127.0.0.1', resolve));
  const bffPort = (bffServer.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${bffPort}`;

  try {
    // 1. Proxied /api/auth/login scrubs all secrets & sets private no-store headers
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'user@example.com', password: 'Password123!' }),
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, private');
    assert.equal(loginRes.headers.get('pragma'), 'no-cache');
    assert.equal(loginRes.headers.get('etag'), null);
    const loginJson: any = await loginRes.json();
    assert.equal(loginJson.salt, undefined);
    assert.equal(loginJson.user.tokenVersion, undefined);
    assert.equal(loginJson.user.telegramChatId, undefined);
    assert.equal(loginJson.user.brokerTokens, undefined);
    assert.equal(loginJson.user.brokerKeys[0].token, undefined);
    assert.equal(loginJson.user.maskedToken, '••••••••');
    assert.ok(!JSON.stringify(loginJson).includes('1234'));
    assert.ok(!JSON.stringify(loginJson).includes('enc:v2:'));

    // 2. Proxied gzipped /api/bots gets decompressed, scrubbed, and emitted cleanly
    const botsRes = await fetch(`${base}/api/bots`);
    assert.equal(botsRes.status, 200);
    assert.equal(botsRes.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, private');
    const botsJson: any = await botsRes.json();
    assert.equal(botsJson.data[0].botId, 'bot-1');
    assert.equal(botsJson.data[0].pid, undefined);
    assert.equal(botsJson.data[0].shardIndex, undefined);
    assert.equal(botsJson.data[0].executionMode, undefined);
    assert.equal(botsJson.data[0].state.workdir, undefined);
    assert.equal(botsJson.data[0].state.pid, undefined);
    assert.equal(botsJson.data[0].state.last_price, 271.2);
    assert.equal(botsJson.data[0].state.multik_state.tema_value, 270.1);
    assert.equal(botsJson.data[0].state.multik_state.config_signature, undefined);

    // 3. Local BFF /api/security/pow-challenge STILL provides its public one-time nonce salt
    const powRes = await fetch(`${base}/api/security/pow-challenge?scope=login`);
    assert.equal(powRes.status, 200);
    const powJson: any = await powRes.json();
    assert.equal(powJson.success, true);
    assert.ok(typeof powJson.challenge?.salt === 'string' && powJson.challenge.salt.length >= 16);
  } finally {
    bffApp.destroyUpstreamAgent?.();
    await new Promise<void>((resolve) => bffServer.close(() => resolve()));
    await new Promise<void>((resolve) => coreServer.close(() => resolve()));
  }
});

test('Core API live HTTP integration: /auth/login, /auth/me, /user/data, /bots, /banners never leak sensitive fields', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-sanitize-e2e-'));
  const prevCwd = process.cwd();
  process.chdir(tmpRoot);
  process.env.INTERNAL_API_SECRET = 'test-internal-secret-0123456789abcdef0123456789';

  try {
    const expressMod: any = await import('express');
    const express = expressMod.default || expressMod;
    const { apiRouter } = await import('../src/server/apiRouter');
    const { userStore } = await import('../src/server/userStore');
    const { encryptSensitive, signSessionToken } = await import('../src/server/cryptoService');

    const app = express();
    app.use('/api', apiRouter);
    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}/api`;

    try {
      const u = userStore.createUser({
        email: 'sanitize-e2e@example.com',
        name: 'Clean User',
        password: 'Str0ng-Passw0rd!',
      });
      const users = userStore.getUsers();
      const target = users.find((x) => x.id === u.id)!;
      target.globalRefreshToken = encryptSensitive('bcs_super_secret_token_9876543210')!;
      target.brokerTokens = { bcs: target.globalRefreshToken };
      target.brokerKeys = [
        {
          id: 'key-bcs-e2e',
          broker: 'bcs',
          name: 'Main BCS',
          token: target.globalRefreshToken,
          isDefault: true,
          createdAt: new Date().toISOString(),
        },
      ];
      target.telegramChatId = '777111222';
      target.telegramUsername = 'clean_tg';
      target.bots = [
        {
          id: 'bot-e2e-1',
          name: 'SBER Bot',
          ticker: 'SBER',
          keyId: 'key-bcs-e2e',
          token: target.globalRefreshToken,
          userId: target.id,
          userEmail: target.email,
          E: 50000,
          C: 0.5,
          P: 1.5,
          Z: 0.8,
          orderType: 'market',
          state: {
            workdir: '/home/user1/botik/bot_data/bot-e2e-1',
            pid: 554433,
            last_price: 270.5,
            multik_state: { tema_value: 270.0, config_signature: 'deadbeef' },
          },
        },
      ];
      userStore.saveUsers(users);

      const authHeader = {
        Authorization: `Bearer ${signSessionToken(target.id, target.email, target.role, target.tokenVersion || 0)}`,
      };

      // 1. POST /api/auth/login
      const loginRes = await fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.201' },
        body: JSON.stringify({ email: target.email, password: 'Str0ng-Passw0rd!' }),
      });
      assert.equal(loginRes.status, 200);
      assert.ok(loginRes.headers.get('cache-control')?.includes('no-store'));
      const loginJson: any = await loginRes.json();
      const loginText = JSON.stringify(loginJson);
      assert.ok(!loginText.includes('enc:v2:'), 'login must never contain enc:v2 ciphertext');
      assert.ok(!loginText.includes('777111222'), 'login must never leak telegramChatId');
      assert.ok(!loginText.includes('/home/user1'), 'login must never leak workdir');
      assert.ok(!loginText.includes('554433'), 'login must never leak pid');
      assert.ok(!loginText.includes('deadbeef'), 'login must never leak config_signature');
      assert.equal(loginJson.user.brokerTokens, undefined);
      assert.equal(loginJson.user.brokerKeys, undefined);
      assert.equal(loginJson.user.bots, undefined);
      assert.equal(loginJson.user.tokenVersion, undefined);
      assert.equal(loginJson.user.telegramChatId, undefined);
      assert.equal(loginJson.user.hasTelegram, true);
      assert.equal(loginJson.user.hasToken, true);
      assert.equal(loginJson.bots[0].keyId, 'key-bcs-e2e');
      assert.equal(loginJson.bots[0].token, undefined);

      // 2. GET /api/auth/me
      const meRes = await fetch(`${base}/auth/me`, { headers: authHeader });
      assert.equal(meRes.status, 200);
      const meText = JSON.stringify(await meRes.json());
      assert.ok(!meText.includes('enc:v2:'));
      assert.ok(!meText.includes('777111222'));
      assert.ok(!meText.includes('/home/user1'));

      // 3. GET /api/user/data
      const dataRes = await fetch(`${base}/user/data`, { headers: authHeader });
      assert.equal(dataRes.status, 200);
      const dataJson: any = await dataRes.json();
      const dataText = JSON.stringify(dataJson);
      assert.ok(!dataText.includes('enc:v2:'));
      assert.ok(!dataText.includes('bcs_super_secret_token'));
      assert.ok(!dataText.includes('3210'), 'trailing 4 chars must never appear in masked tokens');
      assert.equal(dataJson.brokerKeys[0].token, '••••••••');
      assert.equal(dataJson.user.maskedToken, '••••••••');

      // 3b. userStore.saveBrokerKey & getMaskedBrokerTokens return strict '••••••••' without trailing 4 chars or ciphertext fallback
      const savedKeyRes = userStore.saveBrokerKey(target.id, {
        broker: 'finam',
        name: 'Finam Test',
        token: 'finam_secret_token_xyz9988',
      });
      assert.equal(savedKeyRes.success, true);
      assert.equal(savedKeyRes.key?.token, '••••••••');
      assert.ok(!JSON.stringify(savedKeyRes).includes('9988'));
      assert.ok(!JSON.stringify(savedKeyRes).includes('enc:v2:'));
      const maskedMap = userStore.getMaskedBrokerTokens(target.id);
      assert.equal(maskedMap.bcs, '••••••••');
      assert.equal(maskedMap.finam, '••••••••');

      // 4. GET /api/bots
      const botsRes = await fetch(`${base}/bots`, { headers: authHeader });
      assert.equal(botsRes.status, 200);
      const botsJson: any = await botsRes.json();
      const botsText = JSON.stringify(botsJson);
      assert.ok(!botsText.includes('/home/user1'));
      assert.ok(!botsText.includes('"pid"'));
      assert.ok(!botsText.includes('shardIndex'));
      assert.ok(!botsText.includes('executionMode'));

      // 4b. GET /api/bots/:id/logs/download scrubs server paths, PIDs, and ciphertexts for regular users
      const { botProcessManager } = await import('../src/server/botProcessManager');
      botProcessManager.appendLog(
        'bot-e2e-1',
        'ServerSupervisor | Boot /home/user1/botik/bot_data/bot-e2e-1/state.json (PID: 998877) enc:v2:11112222:33334444:55556666 eyJhbGciOiJIUzI1NiJ9.payload123456.signature7890'
      );
      const dlRes = await fetch(`${base}/bots/bot-e2e-1/logs/download`, { headers: authHeader });
      assert.equal(dlRes.status, 200);
      const dlText = await dlRes.text();
      assert.ok(!dlText.includes('/home/user1'), 'downloaded logs must not contain server paths');
      assert.ok(!dlText.includes('998877'), 'downloaded logs must not contain OS PID');
      assert.ok(!dlText.includes('enc:v2:'), 'downloaded logs must not contain encrypted ciphertexts');
      assert.ok(!dlText.includes('signature7890'), 'downloaded logs must not contain JWT suffix');
      assert.ok(!dlText.includes('ServerSupervisor'), 'downloaded logs must not contain internal supervisor prefix');

      // 5. GET /api/banners returns PromoBannersConfig UI schema without clicksCount or disabled banners
      const bannersRes = await fetch(`${base}/banners`);
      assert.equal(bannersRes.status, 200);
      const bannersJson: any = await bannersRes.json();
      const bannersText = JSON.stringify(bannersJson);
      assert.equal(typeof bannersJson.data.carouselEnabled, 'boolean');
      assert.equal(typeof bannersJson.data.autoplaySeconds, 'number');
      assert.ok(Array.isArray(bannersJson.data.banners) && bannersJson.data.banners.length > 0);
      assert.equal(typeof bannersJson.data.banners[0].titleLine1, 'string');
      assert.ok(!bannersText.includes('clicksCount'), 'public /banners must not expose clicksCount');
      assert.ok(!bannersText.includes('"enabled":false'), 'public /banners must not expose disabled banners');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Client tokenSecurity strips enc:v2 ciphertexts, workdir, pid, userEmail, and internal multik_state', () => {
  const cleaned = stripRawSecretsFromBotConfig({
    id: 'bot-local-1',
    ticker: 'SBER',
    keyId: 'key-bcs-1',
    token: 'enc:v2:1111:2222:3333',
    refreshToken: 'enc:v2:4444:5555:6666',
    workdir: '/home/user1/bot_data/bot-local-1',
    pid: 99999,
    userEmail: 'owner@example.com',
    userId: 'user-1',
    state: {
      workdir: '/home/user1/bot_data/bot-local-1',
      pid: 99999,
      last_price: 270,
      multik_state: { tema_value: 269, config_signature: 'sig-1' },
    },
  });

  assert.equal(cleaned.keyId, 'key-bcs-1');
  assert.equal(cleaned.token, undefined);
  assert.equal(cleaned.refreshToken, undefined);
  assert.equal((cleaned as any).workdir, undefined);
  assert.equal((cleaned as any).pid, undefined);
  assert.equal((cleaned as any).userEmail, undefined);
  assert.equal((cleaned as any).state.workdir, undefined);
  assert.equal((cleaned as any).state.pid, undefined);
  assert.equal((cleaned as any).state.multik_state.config_signature, undefined);
  assert.equal((cleaned as any).state.multik_state.tema_value, 269);
});
