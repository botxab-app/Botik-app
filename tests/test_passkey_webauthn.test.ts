import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  PasskeyChallengeStore,
  PasskeyError,
  PasskeyService,
  inferDefaultPasskeyName,
  resolveWebAuthnContextFromParams,
  sanitizePasskeyName,
  toWebAuthnUserIdBytes,
} from '../src/server/passkeyService';
import { resolveRequiredPowScope } from '../bff/powService';
import { evaluateApiProxyRoute } from '../bff/bffPolicy';
import {
  SHORT_SESSION_TTL_MS,
  getSessionTtlMs,
  signSessionToken,
  verifySessionToken,
} from '../src/server/cryptoService';

test('resolveWebAuthnContextFromParams resolves localhost dev context cleanly', () => {
  const ctx = resolveWebAuthnContextFromParams({
    socketAddr: '127.0.0.1',
    hostHeader: 'localhost:3000',
    originHeader: 'http://localhost:3000',
    secure: false,
    env: {},
  });
  assert.equal(ctx.rpID, 'localhost');
  assert.equal(ctx.rpName, 'BOTIK');
  assert.ok(ctx.expectedOrigins.includes('http://localhost:3000'));
});

test('resolveWebAuthnContextFromParams trusts X-Forwarded-Host only from trusted proxy sockets', () => {
  const fromProxy = resolveWebAuthnContextFromParams({
    socketAddr: '127.0.0.1',
    hostHeader: 'trading-core:4000',
    forwardedHostHeader: 'botik.online',
    forwardedProtoHeader: 'https',
    originHeader: 'https://botik.online',
    env: {},
  });
  assert.equal(fromProxy.rpID, 'botik.online');
  assert.deepEqual(fromProxy.expectedOrigins, ['https://botik.online']);

  const fromUntrustedExternal = resolveWebAuthnContextFromParams({
    socketAddr: '203.0.113.45',
    hostHeader: 'botik.online',
    forwardedHostHeader: 'evil-phishing.example',
    forwardedProtoHeader: 'https',
    originHeader: 'https://evil-phishing.example',
    secure: true,
    env: {},
  });
  assert.equal(fromUntrustedExternal.rpID, 'botik.online');
  assert.ok(fromUntrustedExternal.expectedOrigins.includes('https://botik.online'));
  assert.ok(!fromUntrustedExternal.expectedOrigins.includes('https://evil-phishing.example'));
});

test('resolveWebAuthnContextFromParams respects explicit WEBAUTHN_* env overrides and ignores insecure origins', () => {
  const ctx = resolveWebAuthnContextFromParams({
    socketAddr: '127.0.0.1',
    hostHeader: 'localhost:3000',
    env: {
      WEBAUTHN_RP_ID: 'botik.online',
      WEBAUTHN_RP_NAME: 'BOTIK Pro',
      WEBAUTHN_ORIGIN: 'https://botik.online, http://insecure.example, https://app.botik.online/',
    },
  });
  assert.equal(ctx.rpID, 'botik.online');
  assert.equal(ctx.rpName, 'BOTIK Pro');
  assert.deepEqual(ctx.expectedOrigins, ['https://botik.online', 'https://app.botik.online']);
});

test('PasskeyChallengeStore enforces single-use replay protection, user binding, and TTL expiry', () => {
  const store = new PasskeyChallengeStore(1000, 10);
  try {
    const issued = store.issue({
      type: 'registration',
      challenge: 'abc123',
      rpID: 'localhost',
      expectedOrigins: ['http://localhost:3000'],
      userId: 'user-1',
      now: 1000,
    });

    // Wrong user rejected AND challenge immediately consumed (prevents probing/replay)
    assert.equal(store.consume(issued.id, 'registration', 'user-2', 1100), null);
    assert.equal(store.consume(issued.id, 'registration', 'user-1', 1100), null);

    // Valid consume works exactly once
    const issued2 = store.issue({
      type: 'authentication',
      challenge: 'def456',
      rpID: 'localhost',
      expectedOrigins: ['http://localhost:3000'],
      now: 2000,
    });
    const consumed = store.consume(issued2.id, 'authentication', undefined, 2500);
    assert.ok(consumed);
    assert.equal(consumed.challenge, 'def456');
    assert.equal(store.consume(issued2.id, 'authentication', undefined, 2500), null);

    // Expired challenge rejected
    const issued3 = store.issue({
      type: 'authentication',
      challenge: 'ghi789',
      rpID: 'localhost',
      expectedOrigins: ['http://localhost:3000'],
      now: 3000,
    });
    assert.equal(store.consume(issued3.id, 'authentication', undefined, 4500), null);
  } finally {
    store.destroy();
  }
});

test('PasskeyService generates WebAuthn registration and discoverable auth options and enforces ownership/persistence', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-passkey-test-'));
  const filePath = path.join(tmpDir, 'passkeys.json');
  const service = new PasskeyService({ storageFilePath: filePath, usePostgres: false });

  try {
    const context = {
      rpID: 'localhost',
      rpName: 'BOTIK',
      expectedOrigins: ['http://localhost:3000'],
    };

    const reg = await service.beginRegistration({
      user: { id: 'user-a', email: 'a@botik.online', name: 'Trader A' },
      context,
    });
    assert.ok(reg.challengeId.length >= 20);
    assert.equal(reg.options.rp.id, 'localhost');
    assert.equal(reg.options.authenticatorSelection?.residentKey, 'required');
    assert.equal(reg.options.authenticatorSelection?.userVerification, 'required');

    const auth = await service.beginAuthentication({ context });
    assert.ok(auth.challengeId.length >= 20);
    assert.equal(auth.options.rpId, 'localhost');
    assert.equal(auth.options.userVerification, 'required');
    assert.deepEqual(auth.options.allowCredentials, []);

    // Seed stored passkey to test sanitization, rename, IDOR protection, and delete
    const seeded = [
      {
        id: 'cred-id-user-a-1',
        userId: 'user-a',
        name: 'MacBook Pro',
        publicKey: 'c2VjcmV0LXB1YmxpYy1rZXk',
        counter: 1,
        deviceType: 'multiDevice',
        backedUp: true,
        transports: ['internal'],
        aaguid: '00000000-0000-0000-0000-000000000000',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: null,
      },
    ];
    fs.writeFileSync(filePath, JSON.stringify(seeded), 'utf-8');

    const reloaded = new PasskeyService({ storageFilePath: filePath, usePostgres: false });
    try {
      const listA = reloaded.listForUser('user-a');
      assert.equal(listA.length, 1);
      assert.equal(listA[0].name, 'MacBook Pro');
      assert.equal('publicKey' in listA[0], false);

      // IDOR check: user-b cannot list, rename, or delete user-a's passkey
      assert.equal(reloaded.listForUser('user-b').length, 0);
      await assert.rejects(
        () => reloaded.renamePasskey('user-b', 'cred-id-user-a-1', 'Hacked'),
        (err: any) => err instanceof PasskeyError && err.status === 404
      );
      await assert.rejects(
        () => reloaded.deletePasskey('user-b', 'cred-id-user-a-1'),
        (err: any) => err instanceof PasskeyError && err.status === 404
      );

      // Owner can rename and delete
      const renamed = await reloaded.renamePasskey('user-a', 'cred-id-user-a-1', '  Work Mac\n\t ');
      assert.equal(renamed.name, 'Work Mac');

      const deleted = await reloaded.deletePasskey('user-a', 'cred-id-user-a-1');
      assert.equal(deleted.id, 'cred-id-user-a-1');
      assert.equal(reloaded.listForUser('user-a').length, 0);
    } finally {
      reloaded.destroy();
    }
  } finally {
    service.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Helper sanitization, userId byte cap, BFF policy, and PoW scope work as expected', () => {
  assert.equal(sanitizePasskeyName('  My\x00 Key\n1  ', 'Fallback'), 'My Key 1');
  assert.equal(sanitizePasskeyName('   ', 'Fallback'), 'Fallback');
  assert.equal(inferDefaultPasskeyName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), 'Mac (Touch ID / iCloud)');
  assert.equal(inferDefaultPasskeyName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)'), 'iPhone (Face ID / Touch ID)');
  assert.ok(toWebAuthnUserIdBytes('x'.repeat(120)).byteLength <= 64);

  assert.equal(evaluateApiProxyRoute('/api/auth/passkey/login/options').allowed, true);
  assert.equal(evaluateApiProxyRoute('/api/auth/passkey/login/verify').allowed, true);
  assert.equal(resolveRequiredPowScope('POST', '/api/auth/passkey/login/verify'), 'login');
  assert.equal(resolveRequiredPowScope('POST', '/api/auth/passkey/login/options'), null);
});

test('signSessionToken supports 8-hour short session TTL and clamps to configured max TTL', () => {
  assert.equal(SHORT_SESSION_TTL_MS, 8 * 60 * 60 * 1000);

  const shortToken = signSessionToken('user-short-1', 'short@botik.online', 'trader', 0, {
    ttlMs: SHORT_SESSION_TTL_MS,
  });
  const verifiedShort = verifySessionToken(shortToken);
  assert.ok(verifiedShort);
  assert.equal(verifiedShort.userId, 'user-short-1');

  const shortPayload = JSON.parse(Buffer.from(shortToken.split('.')[1], 'base64url').toString('utf-8'));
  assert.equal(shortPayload.expiresAt - shortPayload.issuedAt, SHORT_SESSION_TTL_MS);

  // Attempting to request a TTL longer than configured max is clamped down to getSessionTtlMs()
  const clampedToken = signSessionToken('user-clamp-1', 'clamp@botik.online', 'trader', 0, {
    ttlMs: getSessionTtlMs() * 10,
  });
  const clampedPayload = JSON.parse(Buffer.from(clampedToken.split('.')[1], 'base64url').toString('utf-8'));
  assert.equal(clampedPayload.expiresAt - clampedPayload.issuedAt, getSessionTtlMs());
});
