import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import type { AddressInfo } from 'node:net';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-pow-'));
process.chdir(tmpRoot);
process.env.INTERNAL_API_SECRET = 'test-internal-secret-pow-0123456789abcdef';

import {
  PowService,
  countLeadingZeroBits,
  encodePowSolution,
  resolveRequiredPowScope,
  solvePowChallengeSync,
} from '../bff/powService';
import {
  encodeClientPowSolution,
  sha256LeadingZeroBitsAscii,
  solveClientPowChallenge,
} from '../src/services/powClient';
import { createBffApp } from '../bff/server';
import { MemoryRateLimitStore } from '../src/server/securityMiddleware';

const expressMod: any = await import('express');
const express = expressMod.default || expressMod;
const { apiRouter } = await import('../src/server/apiRouter');
const { emailService } = await import('../src/server/emailService');
const { userStore, hashPasswordAsync, verifyPasswordAsync } = await import('../src/server/userStore');
const { signSessionToken } = await import('../src/server/cryptoService');

test('Client pure-JS SHA-256 matches Node crypto leading zero bits across diverse inputs', () => {
  for (let i = 0; i < 250; i += 1) {
    const sample = `${crypto.randomBytes(16).toString('hex')}:${i * 7919}`;
    const nodeDigest = crypto.createHash('sha256').update(sample, 'utf8').digest();
    const expected = countLeadingZeroBits(nodeDigest);
    const actual = sha256LeadingZeroBitsAscii(sample);
    assert.equal(actual, expected, `Mismatch for input ${sample}`);
  }
});

test('PowService verifies client-solved tokens and blocks tampering, wrong scope, expiry, and replay', async () => {
  const pow = new PowService({
    secret: 'test-pow-secret-key-0123456789',
    baseDifficulty: 10,
    maxDifficulty: 14,
    ttlMs: 60_000,
    maxReplayEntries: 100,
    adaptiveSpikeThresholdPerMin: 5,
  });

  try {
    const now = 1_700_000_000_000;
    const challenge = pow.issueChallenge('auth', now);
    assert.equal(challenge.difficulty, 10);
    assert.equal(challenge.scope, 'auth');

    // Solve with browser client solver
    const clientSolution = await solveClientPowChallenge(challenge);
    const headerToken = encodeClientPowSolution(clientSolution);

    // 1. Wrong scope is rejected
    assert.equal(pow.verify(headerToken, 'feedback', now + 500).valid, false);

    // 2. Expired challenge is rejected
    assert.equal(pow.verify(headerToken, 'auth', challenge.expiresAt + 1).valid, false);

    // 3. Tampered signature is rejected
    const badSig = encodePowSolution({
      ...clientSolution,
      signature: '0'.repeat(64),
    });
    assert.equal(pow.verify(badSig, 'auth', now + 500).valid, false);

    // 4. Tampered nonce is rejected
    const badNonce = encodePowSolution({
      ...clientSolution,
      nonce: clientSolution.nonce + 1,
    });
    if (sha256LeadingZeroBitsAscii(`${challenge.salt}:${clientSolution.nonce + 1}`) < challenge.difficulty) {
      assert.equal(pow.verify(badNonce, 'auth', now + 500).valid, false);
    }

    // 5. Valid solution succeeds once
    const ok = pow.verify(headerToken, 'auth', now + 500);
    assert.equal(ok.valid, true);

    // 6. Replay of the exact same solution is rejected
    const replay = pow.verify(headerToken, 'auth', now + 600);
    assert.equal(replay.valid, false);

    // 7. Adaptive difficulty escalates under high request spike
    for (let i = 0; i < 6; i += 1) {
      pow.issueChallenge('login', now + 1000 + i * 10);
    }
    const escalated = pow.issueChallenge('login', now + 1500);
    assert.equal(escalated.difficulty, 12);

    // 8. Replay cache stays bounded at maxReplayEntries (100)
    for (let i = 0; i < 130; i += 1) {
      const ch = pow.issueChallenge('feedback', now + 70_000 + i);
      const sol = solvePowChallengeSync({ ...ch, difficulty: 10 }); // verify baseDifficulty check on fresh low load
      if (ch.difficulty === 10) {
        pow.verify(sol, 'feedback', now + 70_000 + i);
      }
    }
    assert.ok(pow.getReplayCacheSize() <= 100, `Replay cache exceeded cap: ${pow.getReplayCacheSize()}`);
  } finally {
    pow.destroy();
  }
});

test('resolveRequiredPowScope maps protected POST endpoints accurately', () => {
  assert.equal(resolveRequiredPowScope('POST', '/api/auth/register-request'), 'auth');
  assert.equal(resolveRequiredPowScope('POST', '/api/auth/resend-code'), 'auth');
  assert.equal(resolveRequiredPowScope('POST', '/api/auth/forgot-password'), 'auth');
  assert.equal(resolveRequiredPowScope('POST', '/api/auth/send-verification-email'), 'auth');
  assert.equal(resolveRequiredPowScope('POST', '/api/auth/login'), 'login');
  assert.equal(resolveRequiredPowScope('POST', '/api/auth//login'), 'login');
  assert.equal(resolveRequiredPowScope('POST', '/api/auth/./login'), 'login');
  assert.equal(resolveRequiredPowScope('POST', '/api/auth/%6cogin'), 'login');
  assert.equal(resolveRequiredPowScope('POST', '/api/feedback'), 'feedback');
  assert.equal(resolveRequiredPowScope('POST', '/api/feedback/'), 'feedback');
  assert.equal(resolveRequiredPowScope('GET', '/api/auth/me'), null);
  assert.equal(resolveRequiredPowScope('POST', '/api/bots/123/start'), null);
});

test('BFF Gateway enforces self-hosted PoW at DMZ perimeter before touching Core API', async () => {
  const bffSecret = 'test-bff-pow-secret-32-chars-minimum';
  let coreHitCount = 0;
  let lastUpstreamHeaders: http.IncomingHttpHeaders | null = null;

  const coreServer = http.createServer((req, res) => {
    coreHitCount += 1;
    lastUpstreamHeaders = req.headers;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, reachedCore: true }));
  });
  await new Promise<void>((resolve) => coreServer.listen(0, '127.0.0.1', resolve));
  const corePort = (coreServer.address() as AddressInfo).port;

  const bffApp = createBffApp({
    coreApiUrl: `http://127.0.0.1:${corePort}`,
    bffSharedSecret: bffSecret,
    isProd: true,
    powEnabled: true,
    powDifficulty: 10,
    powMaxDifficulty: 12,
  });
  const bffServer = http.createServer(bffApp);
  await new Promise<void>((resolve) => bffServer.listen(0, '127.0.0.1', resolve));
  const bffPort = (bffServer.address() as AddressInfo).port;
  const bffBase = `http://127.0.0.1:${bffPort}`;

  try {
    // 1. Challenge endpoint served directly by BFF without hitting Core
    const chRes = await fetch(`${bffBase}/api/security/pow-challenge?scope=auth`);
    assert.equal(chRes.status, 200);
    const chJson = await chRes.json();
    assert.equal(chJson.success, true);
    assert.equal(chJson.challenge.scope, 'auth');
    assert.equal(coreHitCount, 0, 'Challenge issuance must never touch Core');

    // 2. Protected routes without PoW are rejected at BFF (403 POW_REQUIRED) and never reach Core
    for (const route of ['/api/auth/register-request', '/api/auth/forgot-password', '/api/auth/login', '/api/feedback']) {
      const blocked = await fetch(`${bffBase}${route}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-BFF-Pow-Verified': '1', // forged header must be ignored/stripped
        },
        body: JSON.stringify({ email: 'bot@example.com' }),
      });
      assert.equal(blocked.status, 403, `${route} without PoW must return 403`);
      const blockedJson = await blocked.json();
      assert.equal(blockedJson.code, 'POW_REQUIRED');
    }
    assert.equal(coreHitCount, 0, 'Blocked botnet requests must never reach Core');

    // 3. Valid solved PoW passes BFF, strips X-Botik-Pow, and injects X-BFF-Pow-Verified: 1
    const sol = await solveClientPowChallenge(chJson.challenge);
    const powToken = encodeClientPowSolution(sol);
    const allowed = await fetch(`${bffBase}/api/auth/register-request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Botik-Pow': powToken,
      },
      body: JSON.stringify({ email: 'human@example.com' }),
    });
    assert.equal(allowed.status, 200);
    assert.equal(coreHitCount, 1);
    assert.equal(lastUpstreamHeaders?.['x-bff-secret'], bffSecret);
    assert.equal(lastUpstreamHeaders?.['x-bff-pow-verified'], '1');
    assert.equal(lastUpstreamHeaders?.['x-botik-pow'], undefined);

    // 4. Replaying the same PoW token is rejected at BFF before touching Core
    const replayed = await fetch(`${bffBase}/api/auth/register-request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Botik-Pow': powToken,
      },
      body: JSON.stringify({ email: 'human2@example.com' }),
    });
    assert.equal(replayed.status, 403);
    assert.equal(coreHitCount, 1, 'Replayed PoW must be rejected at BFF');
  } finally {
    await new Promise<void>((resolve) => bffServer.close(() => resolve()));
    await new Promise<void>((resolve) => coreServer.close(() => resolve()));
  }
});

test('MemoryRateLimitStore bounds map size under distributed unique-IP flood', () => {
  const store = new MemoryRateLimitStore(60_000, 10, 25);
  try {
    const t0 = 1_000_000;
    for (let i = 0; i < 100; i += 1) {
      store.check(`ip:${i}`, t0 + i);
    }
    assert.ok(store.size() <= 25, `Expected bounded size <= 25, got ${store.size()}`);
  } finally {
    store.destroy();
  }
});

test('EmailService global public SMTP quota prevents botnet SMTP bombing', async () => {
  const prevMin = process.env.SMTP_PUBLIC_MAX_PER_MIN;
  const prevHour = process.env.SMTP_PUBLIC_MAX_PER_HOUR;
  const origSendMail = emailService.sendMail.bind(emailService);
  let transportCalls = 0;

  process.env.SMTP_PUBLIC_MAX_PER_MIN = '3';
  process.env.SMTP_PUBLIC_MAX_PER_HOUR = '10';
  emailService._resetPublicSmtpRateLimitForTesting();
  (emailService as any).sendMail = async () => {
    transportCalls += 1;
    return { success: true, simulated: false };
  };

  try {
    for (let i = 0; i < 3; i += 1) {
      const r = await emailService.sendVerificationCode(`user${i}@example.com`, '123456', 'User');
      assert.equal(r.success, true);
      assert.notEqual(r.rateLimited, true);
    }
    const blocked = await emailService.sendVerificationCode('user4@example.com', '123456', 'User');
    assert.equal(blocked.success, false);
    assert.equal(blocked.rateLimited, true);
    assert.equal(transportCalls, 3, 'Blocked email must not open SMTP transport');
  } finally {
    (emailService as any).sendMail = origSendMail;
    if (prevMin === undefined) delete process.env.SMTP_PUBLIC_MAX_PER_MIN;
    else process.env.SMTP_PUBLIC_MAX_PER_MIN = prevMin;
    if (prevHour === undefined) delete process.env.SMTP_PUBLIC_MAX_PER_HOUR;
    else process.env.SMTP_PUBLIC_MAX_PER_HOUR = prevHour;
    emailService._resetPublicSmtpRateLimitForTesting();
  }
});

test('Async bcrypt helpers and production auth lock on /auth/send-verification-email work properly', async () => {
  const hash = await hashPasswordAsync('VeryStr0ng-Pass!');
  assert.ok(hash.startsWith('$2'));
  assert.equal(await verifyPasswordAsync('VeryStr0ng-Pass!', hash), true);
  assert.equal(await verifyPasswordAsync('WrongPass!', hash), false);

  const prevNodeEnv = process.env.NODE_ENV;
  const prevAppSecret = process.env.APP_SECRET_KEY;
  const { _resetCryptoCacheForTesting } = await import('../src/server/cryptoService');
  const origSendMail = emailService.sendMail.bind(emailService);
  (emailService as any).sendMail = async () => ({ success: true, simulated: false });
  emailService._resetPublicSmtpRateLimitForTesting();

  const app = express();
  app.use('/api', apiRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    process.env.NODE_ENV = 'production';
    process.env.APP_SECRET_KEY = 'test-production-app-secret-key-0123456789abcdef';
    _resetCryptoCacheForTesting();
    // Unauthenticated call in production must return 401
    const unauth = await fetch(`http://127.0.0.1:${port}/api/auth/send-verification-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'victim@example.com', name: 'Spam' }),
    });
    assert.equal(unauth.status, 401);

    // Authenticated non-admin trying to spam another user's email must return 403
    const user = userStore.createUser({ email: 'own-user@example.com', name: 'Own', password: 'Str0ng-Passw0rd!' });
    const token = signSessionToken(user.id, user.email, user.role, user.tokenVersion || 0);
    const otherTarget = await fetch(`http://127.0.0.1:${port}/api/auth/send-verification-email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ email: 'other@example.com', name: 'Other' }),
    });
    assert.equal(otherTarget.status, 403);

    // Authenticated user requesting verification for their own email succeeds
    const ownTarget = await fetch(`http://127.0.0.1:${port}/api/auth/send-verification-email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ email: 'own-user@example.com', name: 'Own' }),
    });
    assert.equal(ownTarget.status, 200);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevAppSecret === undefined) delete process.env.APP_SECRET_KEY;
    else process.env.APP_SECRET_KEY = prevAppSecret;
    _resetCryptoCacheForTesting();
    (emailService as any).sendMail = origSendMail;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
