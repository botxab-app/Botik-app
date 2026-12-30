import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  DevicePinService,
  DevicePinError,
  DEVICE_PIN_MAX_ATTEMPTS,
  DEVICE_PIN_TTL_MS,
  MAX_TRUSTED_DEVICES_PER_USER,
  validatePinFormat,
  isTrivialPin,
  sanitizeDeviceName,
  inferTrustedDeviceName,
  extractDeviceTokenFromCookieHeader,
} from '../src/server/devicePinService';
import { resolveRequiredPowScope } from '../bff/powService';

function createTempService(opts?: { maxAttempts?: number; ttlMs?: number }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-pin-test-'));
  const filePath = path.join(dir, 'trusted_devices.json');
  const service = new DevicePinService({
    storageFilePath: filePath,
    usePostgres: false,
    bcryptRounds: 4, // fast deterministic cost for tests
    maxAttempts: opts?.maxAttempts ?? DEVICE_PIN_MAX_ATTEMPTS,
    ttlMs: opts?.ttlMs ?? DEVICE_PIN_TTL_MS,
  });
  return {
    dir,
    filePath,
    service,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('validatePinFormat accepts 4-6 digits and rejects invalid inputs', () => {
  assert.equal(validatePinFormat('4341').valid, true);
  assert.equal(validatePinFormat('59201').valid, true);
  assert.equal(validatePinFormat('847291').valid, true);

  assert.equal(validatePinFormat('123').valid, false);
  assert.equal(validatePinFormat('1234567').valid, false);
  assert.equal(validatePinFormat('43a1').valid, false);
  assert.equal(validatePinFormat('').valid, false);
  assert.equal(validatePinFormat(4341).valid, false);
});

test('isTrivialPin blocks repeated and sequential PINs while allowing normal 4-6 digit PINs', () => {
  assert.equal(isTrivialPin('0000'), true);
  assert.equal(isTrivialPin('777777'), true);
  assert.equal(isTrivialPin('1234'), true);
  assert.equal(isTrivialPin('123456'), true);
  assert.equal(isTrivialPin('654321'), true);
  assert.equal(isTrivialPin('9876'), true);

  assert.equal(isTrivialPin('4341'), false);
  assert.equal(isTrivialPin('2580'), false);
  assert.equal(isTrivialPin('904215'), false);
});

test('sanitizeDeviceName and inferTrustedDeviceName produce clean safe labels', () => {
  assert.equal(sanitizeDeviceName('  My\x00 PC\nHome  ', 'Fallback'), 'My PC Home');
  assert.equal(sanitizeDeviceName('   ', 'Fallback'), 'Fallback');
  assert.equal(
    inferTrustedDeviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:134.0) Gecko/20100101 Firefox/134.0'),
    'Windows • Firefox'
  );
  assert.equal(
    inferTrustedDeviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'),
    'Mac • Chrome'
  );
});

test('extractDeviceTokenFromCookieHeader extracts valid tokens and rejects malformed cookies', () => {
  const validToken = 'a'.repeat(43);
  assert.equal(
    extractDeviceTokenFromCookieHeader(`botik_session=abc; botik_device=${validToken}; theme=dark`),
    validToken
  );
  assert.equal(extractDeviceTokenFromCookieHeader('botik_device=short'), '');
  assert.equal(extractDeviceTokenFromCookieHeader('botik_device=bad$chars!'.repeat(4)), '');
  assert.equal(extractDeviceTokenFromCookieHeader(undefined), '');
});

test('PoW protects POST /api/auth/pin/login and skips GET /api/auth/pin/status', () => {
  assert.equal(resolveRequiredPowScope('POST', '/api/auth/pin/login'), 'login');
  assert.equal(resolveRequiredPowScope('POST', '/auth/pin/login'), 'login');
  assert.equal(resolveRequiredPowScope('GET', '/api/auth/pin/status'), null);
});

test('DevicePinService setup persists only hashes, rotates token on update, and verifies PIN login', async () => {
  const ctx = createTempService();
  try {
    const setup = await ctx.service.setupDevicePin({
      userId: 'user-1',
      pin: '4341',
      deviceName: 'Рабочий Firefox',
    });

    assert.equal(setup.replacedExisting, false);
    assert.equal(setup.device.deviceName, 'Рабочий Firefox');
    assert.equal(setup.device.isCurrentDevice, true);
    assert.ok(setup.rawDeviceToken.length >= 40);

    // Persisted JSON must NEVER contain plaintext PIN or plaintext device token
    const rawDisk = fs.readFileSync(ctx.filePath, 'utf-8');
    assert.equal(rawDisk.includes('4341'), false);
    assert.equal(rawDisk.includes(setup.rawDeviceToken), false);

    // Unauthenticated status must NOT leak userId or email
    const status = await ctx.service.getDeviceStatus(setup.rawDeviceToken);
    assert.equal(status.hasTrustedDevice, true);
    assert.equal(status.deviceName, 'Рабочий Firefox');
    assert.equal(status.remainingAttempts, 5);
    assert.equal((status as any).userId, undefined);
    assert.equal((status as any).email, undefined);

    // Successful login
    const login = await ctx.service.verifyDevicePinLogin({
      rawDeviceToken: setup.rawDeviceToken,
      pin: '4341',
    });
    assert.equal(login.userId, 'user-1');
    assert.equal(login.deviceId, setup.device.id);

    // Updating PIN rotates the device token (old token becomes invalid)
    const updated = await ctx.service.setupDevicePin({
      userId: 'user-1',
      pin: '859204',
      deviceName: 'Рабочий Firefox (обновлён)',
      existingDeviceToken: setup.rawDeviceToken,
    });
    assert.equal(updated.replacedExisting, true);
    assert.notEqual(updated.rawDeviceToken, setup.rawDeviceToken);

    const oldStatus = await ctx.service.getDeviceStatus(setup.rawDeviceToken);
    assert.equal(oldStatus.hasTrustedDevice, false);
    assert.equal(oldStatus.shouldClearCookie, true);

    const newLogin = await ctx.service.verifyDevicePinLogin({
      rawDeviceToken: updated.rawDeviceToken,
      pin: '859204',
    });
    assert.equal(newLogin.userId, 'user-1');
  } finally {
    ctx.cleanup();
  }
});

test('DevicePinService persists failed attempts across restarts and auto-revokes on 5th wrong PIN', async () => {
  const ctx = createTempService();
  try {
    const setup = await ctx.service.setupDevicePin({
      userId: 'user-lockout',
      pin: '7391',
      deviceName: 'Home PC',
    });

    // Fail 3 times on instance 1
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await assert.rejects(
        () => ctx.service.verifyDevicePinLogin({ rawDeviceToken: setup.rawDeviceToken, pin: '9998' }),
        (err: any) => {
          assert.ok(err instanceof DevicePinError);
          assert.equal(err.code, 'WRONG_PIN');
          assert.equal(err.remainingAttempts, 5 - attempt);
          assert.equal(err.shouldClearCookie, undefined);
          return true;
        }
      );
    }

    // Reload from disk in a brand new service instance -> counter must persist at 3
    const reloaded = new DevicePinService({
      storageFilePath: ctx.filePath,
      usePostgres: false,
      bcryptRounds: 4,
    });

    // 4th failure
    await assert.rejects(
      () => reloaded.verifyDevicePinLogin({ rawDeviceToken: setup.rawDeviceToken, pin: '9998' }),
      (err: any) => {
        assert.ok(err instanceof DevicePinError);
        assert.equal(err.code, 'WRONG_PIN');
        assert.equal(err.remainingAttempts, 1);
        return true;
      }
    );

    // 5th failure -> auto-revocation + clear cookie
    await assert.rejects(
      () => reloaded.verifyDevicePinLogin({ rawDeviceToken: setup.rawDeviceToken, pin: '9998' }),
      (err: any) => {
        assert.ok(err instanceof DevicePinError);
        assert.equal(err.code, 'DEVICE_PIN_REVOKED');
        assert.equal(err.remainingAttempts, 0);
        assert.equal(err.shouldClearCookie, true);
        return true;
      }
    );

    // Even the correct PIN must now be rejected because the device was revoked
    await assert.rejects(
      () => reloaded.verifyDevicePinLogin({ rawDeviceToken: setup.rawDeviceToken, pin: '7391' }),
      (err: any) => {
        assert.ok(err instanceof DevicePinError);
        assert.equal(err.code, 'DEVICE_NOT_TRUSTED');
        assert.equal(err.shouldClearCookie, true);
        return true;
      }
    );
    assert.equal(reloaded.listForUser('user-lockout').length, 0);
  } finally {
    ctx.cleanup();
  }
});

test('DevicePinService enforces 30-day expiry, ownership checks, revokeAll, and per-user device limit', async () => {
  const ctx = createTempService();
  try {
    const t0 = Date.UTC(2026, 0, 1, 0, 0, 0);
    const devA = await ctx.service.setupDevicePin({
      userId: 'user-a',
      pin: '4341',
      deviceName: 'User A PC',
      now: t0,
    });
    const devB = await ctx.service.setupDevicePin({
      userId: 'user-b',
      pin: '5829',
      deviceName: 'User B PC',
      now: t0,
    });

    // User B cannot revoke User A's device (ownership enforcement)
    await assert.rejects(
      () => ctx.service.revokeDevice('user-b', devA.device.id),
      (err: any) => {
        assert.ok(err instanceof DevicePinError);
        assert.equal(err.status, 404);
        assert.equal(err.code, 'DEVICE_NOT_FOUND');
        return true;
      }
    );

    // After 30 days + 1ms, devA expires and is removed
    const afterExpiry = t0 + DEVICE_PIN_TTL_MS + 1;
    await assert.rejects(
      () => ctx.service.verifyDevicePinLogin({ rawDeviceToken: devA.rawDeviceToken, pin: '4341', now: afterExpiry }),
      (err: any) => {
        assert.ok(err instanceof DevicePinError);
        assert.equal(err.code, 'DEVICE_EXPIRED');
        assert.equal(err.shouldClearCookie, true);
        return true;
      }
    );

    // revokeAllForUser removes all user-b devices without affecting others
    const devA2 = await ctx.service.setupDevicePin({ userId: 'user-a', pin: '4341', now: t0 });
    const removedCount = await ctx.service.revokeAllForUser('user-b');
    assert.equal(removedCount, 1);
    assert.equal(ctx.service.listForUser('user-b', undefined, t0).length, 0);
    assert.equal(ctx.service.listForUser('user-a', devA2.rawDeviceToken, t0).length, 1);

    // Enforce MAX_TRUSTED_DEVICES_PER_USER limit
    for (let i = 1; i < MAX_TRUSTED_DEVICES_PER_USER; i += 1) {
      await ctx.service.setupDevicePin({ userId: 'user-a', pin: '4341', deviceName: `Dev ${i}`, now: t0 });
    }
    await assert.rejects(
      () => ctx.service.setupDevicePin({ userId: 'user-a', pin: '4341', deviceName: 'Overflow', now: t0 }),
      (err: any) => {
        assert.ok(err instanceof DevicePinError);
        assert.equal(err.code, 'DEVICE_LIMIT_REACHED');
        return true;
      }
    );
  } finally {
    ctx.cleanup();
  }
});
