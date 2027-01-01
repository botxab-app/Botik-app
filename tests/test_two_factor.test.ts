import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TwoFactorService,
  TwoFactorError,
  base32Encode,
  base32Decode,
  generateTotpCode,
  verifyTotpCode,
  getTotpTimeStep,
  buildOtpAuthUri,
  generateRecoveryCodes,
  hashRecoveryCode,
  verifyRecoveryCodeAgainstHash,
  maskEmailFor2FA,
  maskTelegramFor2FA,
} from '../src/server/twoFactorService';
import { evaluateApiProxyRoute, isStrictAuthRateLimitPath } from '../bff/bffPolicy';
import { resolveRequiredPowScope } from '../bff/powService';

function createTempService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-2fa-test-'));
  const filePath = path.join(dir, 'two_factor.json');
  const service = new TwoFactorService({
    filePath,
    disablePostgres: true,
    issuer: 'BOTIK-Test',
  });
  return {
    dir,
    filePath,
    service,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('Base32 encode/decode matches RFC 4648 vectors and round-trips random buffers', () => {
  assert.equal(base32Encode(Buffer.from('')), '');
  assert.equal(base32Encode(Buffer.from('f')), 'MY');
  assert.equal(base32Encode(Buffer.from('fo')), 'MZXQ');
  assert.equal(base32Encode(Buffer.from('foo')), 'MZXW6');
  assert.equal(base32Encode(Buffer.from('foob')), 'MZXW6YQ');
  assert.equal(base32Encode(Buffer.from('fooba')), 'MZXW6YTB');
  assert.equal(base32Encode(Buffer.from('foobar')), 'MZXW6YTBOI');

  assert.equal(base32Decode('MZXW6YTBOI').toString('utf8'), 'foobar');
  assert.equal(base32Decode('mzxw-6ytb oi==').toString('utf8'), 'foobar');

  const raw = Buffer.from([0x12, 0x34, 0xab, 0xcd, 0xef, 0x00, 0xff, 0x55, 0xaa, 0x99]);
  assert.deepEqual(base32Decode(base32Encode(raw)), raw);
});

test('RFC 6238 TOTP generation, window validation, and anti-replay', () => {
  // RFC 6238 SHA-1 test seed "12345678901234567890"
  const rfcSecret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
  assert.equal(rfcSecret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');

  // At T = 59s (step 1), RFC 6238 8-digit SHA-1 value is 94287082 -> 6-digit is 287082
  const codeAt59 = generateTotpCode(rfcSecret, 59_000);
  assert.equal(codeAt59, '287082');

  // Valid at current time
  const okCurrent = verifyTotpCode(rfcSecret, codeAt59, { timestampMs: 59_000, window: 1 });
  assert.equal(okCurrent.valid, true);
  assert.equal(okCurrent.matchedStep, 1);

  // Valid within +-1 step (at T = 89s -> step 2, checking code from step 1)
  const okPrevStep = verifyTotpCode(rfcSecret, codeAt59, { timestampMs: 89_000, window: 1 });
  assert.equal(okPrevStep.valid, true);
  assert.equal(okPrevStep.matchedStep, 1);

  // Rejected outside +-1 step (at T = 120s -> step 4, code from step 1)
  const rejectedOld = verifyTotpCode(rfcSecret, codeAt59, { timestampMs: 120_000, window: 1 });
  assert.equal(rejectedOld.valid, false);

  // Anti-replay: same step rejected if lastUsedStep >= matchedStep
  const replayed = verifyTotpCode(rfcSecret, codeAt59, {
    timestampMs: 59_000,
    window: 1,
    lastUsedStep: 1,
  });
  assert.equal(replayed.valid, false);
  assert.equal(replayed.replayed, true);

  // Next step succeeds
  const codeAt90 = generateTotpCode(rfcSecret, 90_000);
  const okNext = verifyTotpCode(rfcSecret, codeAt90, {
    timestampMs: 90_000,
    window: 1,
    lastUsedStep: 1,
  });
  assert.equal(okNext.valid, true);
  assert.equal(okNext.matchedStep, getTotpTimeStep(90_000));

  // URI format
  const uri = buildOtpAuthUri({
    secret: rfcSecret,
    accountName: 'trader@example.com',
    issuer: 'BOTIK',
  });
  assert.match(
    uri,
    /^otpauth:\/\/totp\/BOTIK:trader%40example\.com\?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=BOTIK&algorithm=SHA1&digits=6&period=30$/
  );
});

test('Recovery code generation, normalization, and HMAC verification', () => {
  const codes = generateRecoveryCodes(8);
  assert.equal(codes.length, 8);
  assert.equal(new Set(codes).size, 8);
  for (const code of codes) {
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  }

  const hash = hashRecoveryCode(codes[0]);
  assert.ok(hash.startsWith('rc1:'));
  assert.equal(verifyRecoveryCodeAgainstHash(codes[0], hash), true);
  assert.equal(verifyRecoveryCodeAgainstHash(codes[0].toLowerCase().replace('-', ' '), hash), true);
  assert.equal(verifyRecoveryCodeAgainstHash('AAAA-BBBB', hash), false);
});

test('Masking helpers hide PII cleanly', () => {
  assert.equal(maskEmailFor2FA('alexander@botik.ru'), 'al***@botik.ru');
  assert.equal(maskEmailFor2FA('a@b.ru'), 'a***@b.ru');
  assert.equal(maskTelegramFor2FA('@trader_pro'), '@tr***o');
  assert.equal(maskTelegramFor2FA(undefined), 'Telegram');
});

test('TwoFactorService TOTP setup, login verification, anti-replay, recovery codes, and persistence', async () => {
  const ctx = createTempService();
  try {
    const userId = 'user-totp-1';
    const email = 'trader@botik.ru';
    const baseNow = 1_750_000_000_000;

    // Initially disabled
    const initial = ctx.service.getStatus(userId);
    assert.equal(initial.enabled, false);
    assert.equal(initial.method, null);
    assert.equal(initial.recoveryCodesRemaining, 0);

    // Begin TOTP setup
    const setup = await ctx.service.beginSetup({
      userId,
      email,
      method: 'totp',
      hasTelegram: false,
      now: baseNow,
    });
    assert.ok(setup.setupToken);
    assert.ok(setup.manualSecret);
    assert.ok(setup.qrDataUrl?.startsWith('data:image/png;base64,'));

    // Reject wrong code on confirm
    await assert.rejects(
      () =>
        ctx.service.confirmSetup({
          userId,
          setupToken: setup.setupToken,
          code: '000000',
          now: baseNow,
        }),
      (err: unknown) => err instanceof TwoFactorError && err.code === 'INVALID_CODE'
    );

    // Confirm with valid TOTP code
    const setupCode = generateTotpCode(setup.manualSecret!, baseNow);
    const okConfirm = await ctx.service.confirmSetup({
      userId,
      setupToken: setup.setupToken,
      code: setupCode,
      now: baseNow,
    });
    assert.equal(okConfirm.status.enabled, true);
    assert.equal(okConfirm.status.method, 'totp');
    assert.equal(okConfirm.recoveryCodes.length, 8);

    // Status exposes only public metadata (no secret or hashes)
    const status = ctx.service.getStatus(userId);
    assert.equal(status.enabled, true);
    assert.equal(status.method, 'totp');
    assert.equal(status.recoveryCodesRemaining, 8);
    assert.equal((status as any).totpSecretEnc, undefined);
    assert.equal((status as any).recoveryCodeHashes, undefined);

    // Replay of the exact same TOTP code used during confirm should fail during login
    const challenge1 = ctx.service.beginLoginChallenge({
      userId,
      email,
      rememberMe: true,
      hasTelegram: false,
      now: baseNow + 1000,
    });
    assert.equal(challenge1.method, 'totp');

    await assert.rejects(
      () =>
        ctx.service.verifyLoginChallenge({
          challengeToken: challenge1.challengeToken,
          code: setupCode,
          now: baseNow + 1000,
        }),
      (err: unknown) => err instanceof TwoFactorError && err.code === 'CODE_REPLAYED'
    );

    // Recovery code works once and decrements count
    const firstRecovery = okConfirm.recoveryCodes[0];
    const okRecovery = await ctx.service.verifyLoginChallenge({
      challengeToken: challenge1.challengeToken,
      code: firstRecovery,
      now: baseNow + 2000,
    });
    assert.equal(okRecovery.usedRecoveryCode, true);
    assert.equal(okRecovery.userId, userId);
    assert.equal(okRecovery.rememberMe, true);
    assert.equal(okRecovery.recoveryCodesRemaining, 7);

    // Next TOTP window succeeds
    const challengeNext = ctx.service.beginLoginChallenge({
      userId,
      email,
      rememberMe: false,
      hasTelegram: false,
      now: baseNow + 60_000,
    });
    const nextCode = generateTotpCode(setup.manualSecret!, baseNow + 60_000);
    const okNextLogin = await ctx.service.verifyLoginChallenge({
      challengeToken: challengeNext.challengeToken,
      code: nextCode,
      now: baseNow + 60_000,
    });
    assert.equal(okNextLogin.usedRecoveryCode, false);

    // Reusing the same recovery code fails, and 5 failed attempts lock out login challenge
    const challenge2 = ctx.service.beginLoginChallenge({
      userId,
      email,
      rememberMe: false,
      hasTelegram: false,
      now: baseNow + 90_000,
    });
    await assert.rejects(
      () =>
        ctx.service.verifyLoginChallenge({
          challengeToken: challenge2.challengeToken,
          code: firstRecovery,
          now: baseNow + 90_000,
        }),
      (err: unknown) => err instanceof TwoFactorError && err.code === 'INVALID_CODE'
    );

    for (let i = 0; i < 4; i += 1) {
      await assert.rejects(
        () =>
          ctx.service.verifyLoginChallenge({
            challengeToken: challenge2.challengeToken,
            code: '999999',
            now: baseNow + 90_000,
          }),
        (err: unknown) =>
          err instanceof TwoFactorError && (err.code === 'INVALID_CODE' || err.code === 'TOO_MANY_ATTEMPTS')
      );
    }

    // Challenge is now evicted after 5 failed attempts
    await assert.rejects(
      () =>
        ctx.service.verifyLoginChallenge({
          challengeToken: challenge2.challengeToken,
          code: okConfirm.recoveryCodes[1],
          now: baseNow + 90_000,
        }),
      (err: unknown) => err instanceof TwoFactorError && err.code === 'CHALLENGE_EXPIRED'
    );

    // Persistence across service reload
    const reloaded = new TwoFactorService({
      filePath: ctx.filePath,
      disablePostgres: true,
    });
    const reloadedStatus = reloaded.getStatus(userId);
    assert.equal(reloadedStatus.enabled, true);
    assert.equal(reloadedStatus.method, 'totp');
    assert.equal(reloadedStatus.recoveryCodesRemaining, 7);
  } finally {
    ctx.cleanup();
  }
});

test('TwoFactorService Email OTP, Telegram OTP guard, broker token step-up, regenerate, and disable', async () => {
  const ctx = createTempService();
  try {
    const userId = 'user-otp-2';
    const email = 'alice@botik.ru';
    const baseNow = 1_750_000_000_000;

    // Telegram setup blocked when Telegram is not bound
    await assert.rejects(
      () =>
        ctx.service.beginSetup({
          userId,
          email,
          method: 'telegram',
          hasTelegram: false,
          now: baseNow,
        }),
      (err: unknown) => err instanceof TwoFactorError && err.code === 'TELEGRAM_NOT_LINKED'
    );

    // Email OTP setup & confirm
    const emailSetup = await ctx.service.beginSetup({
      userId,
      email,
      method: 'email',
      hasTelegram: false,
      now: baseNow,
    });
    assert.match(emailSetup.otpCodeToSend || '', /^\d{6}$/);

    const emailConfirmed = await ctx.service.confirmSetup({
      userId,
      setupToken: emailSetup.setupToken,
      code: emailSetup.otpCodeToSend!,
      now: baseNow + 5000,
    });
    assert.equal(emailConfirmed.status.method, 'email');
    assert.equal(emailConfirmed.recoveryCodes.length, 8);

    // Resend cooldown enforced on login challenge, succeeds after 30s
    const loginCh = ctx.service.beginLoginChallenge({
      userId,
      email,
      rememberMe: false,
      hasTelegram: false,
      now: baseNow + 10_000,
    });
    assert.match(loginCh.otpCodeToSend || '', /^\d{6}$/);

    assert.throws(
      () =>
        ctx.service.resendLoginChallenge({
          challengeToken: loginCh.challengeToken,
          now: baseNow + 15_000,
        }),
      (err: unknown) => err instanceof TwoFactorError && err.code === 'RESEND_COOLDOWN'
    );

    const resent = ctx.service.resendLoginChallenge({
      challengeToken: loginCh.challengeToken,
      now: baseNow + 45_000,
    });
    assert.match(resent.otpCodeToSend, /^\d{6}$/);

    const okEmailLogin = await ctx.service.verifyLoginChallenge({
      challengeToken: loginCh.challengeToken,
      code: resent.otpCodeToSend,
      now: baseNow + 46_000,
    });
    assert.equal(okEmailLogin.userId, userId);

    // Broker token step-up challenge & validation
    const stepUpCh = ctx.service.beginActionChallenge({
      userId,
      email,
      purpose: 'broker_token',
      now: baseNow + 50_000,
    });
    assert.match(stepUpCh.otpCodeToSend || '', /^\d{6}$/);

    const verifiedAction = await ctx.service.verifyActionCode({
      userId,
      purpose: 'broker_token',
      code: stepUpCh.otpCodeToSend!,
      challengeId: stepUpCh.challengeId,
      issueStepUpToken: true,
      now: baseNow + 51_000,
    });
    assert.equal(verifiedAction.verified, true);
    assert.ok(verifiedAction.stepUpToken);

    assert.equal(
      ctx.service.validateStepUpToken({
        userId,
        purpose: 'broker_token',
        stepUpToken: verifiedAction.stepUpToken!,
        now: baseNow + 52_000,
      }),
      true
    );
    assert.equal(
      ctx.service.validateStepUpToken({
        userId: 'other-user',
        purpose: 'broker_token',
        stepUpToken: verifiedAction.stepUpToken!,
        now: baseNow + 52_000,
      }),
      false
    );
    assert.equal(
      ctx.service.validateStepUpToken({
        userId,
        purpose: 'disable_2fa',
        stepUpToken: verifiedAction.stepUpToken!,
        now: baseNow + 52_000,
      }),
      false
    );

    // Switch to Telegram OTP when bound
    const tgSetup = await ctx.service.beginSetup({
      userId,
      email,
      method: 'telegram',
      hasTelegram: true,
      telegramUsername: '@alice_botik',
      now: baseNow + 60_000,
    });
    assert.match(tgSetup.otpCodeToSend || '', /^\d{6}$/);
    const tgConfirmed = await ctx.service.confirmSetup({
      userId,
      setupToken: tgSetup.setupToken,
      code: tgSetup.otpCodeToSend!,
      now: baseNow + 61_000,
    });
    assert.equal(tgConfirmed.status.method, 'telegram');

    // Regenerate recovery codes using an OTP challenge
    const regenCh = ctx.service.beginActionChallenge({
      userId,
      email,
      telegramUsername: '@alice_botik',
      purpose: 'regenerate_recovery',
      now: baseNow + 100_000,
    });
    const oldRecovery = tgConfirmed.recoveryCodes[0];
    const regenRes = await ctx.service.regenerateRecoveryCodes({
      userId,
      code: regenCh.otpCodeToSend!,
      challengeId: regenCh.challengeId,
      now: baseNow + 101_000,
    });
    assert.equal(regenRes.recoveryCodes.length, 8);
    assert.ok(!regenRes.recoveryCodes.includes(oldRecovery));

    // Disable 2FA using one of the new recovery codes
    const disableRes = await ctx.service.disableTwoFactor({
      userId,
      code: regenRes.recoveryCodes[0],
      now: baseNow + 105_000,
    });
    assert.equal(disableRes.previousMethod, 'telegram');
    assert.equal(ctx.service.isEnabled(userId), false);

    // Admin reset works cleanly even if re-enabled
    const reSetup = await ctx.service.beginSetup({
      userId,
      email,
      method: 'email',
      hasTelegram: false,
      now: baseNow + 120_000,
    });
    await ctx.service.confirmSetup({
      userId,
      setupToken: reSetup.setupToken,
      code: reSetup.otpCodeToSend!,
      now: baseNow + 121_000,
    });
    assert.equal(ctx.service.isEnabled(userId), true);
    const resetRes = await ctx.service.adminResetTwoFactor(userId);
    assert.equal(resetRes.wasEnabled, true);
    assert.equal(resetRes.previousMethod, 'email');
    assert.equal(ctx.service.isEnabled(userId), false);
  } finally {
    ctx.cleanup();
  }
});

test('BFF route allowlist, strict auth rate limit, and PoW policy cover 2FA verify and resend', () => {
  const verifyDecision = evaluateApiProxyRoute('/api/auth/2fa/verify');
  assert.equal(verifyDecision.allowed, true);
  assert.equal(isStrictAuthRateLimitPath('POST', '/api/auth/2fa/verify'), true);
  assert.equal(resolveRequiredPowScope('POST', '/api/auth/2fa/verify'), 'login');

  const resendDecision = evaluateApiProxyRoute('/api/auth/2fa/resend');
  assert.equal(resendDecision.allowed, true);
  assert.equal(isStrictAuthRateLimitPath('POST', '/api/auth/2fa/resend'), true);
  assert.equal(resolveRequiredPowScope('POST', '/api/auth/2fa/resend'), 'auth');

  const statusDecision = evaluateApiProxyRoute('/api/auth/2fa/status');
  assert.equal(statusDecision.allowed, true);
  assert.equal(isStrictAuthRateLimitPath('GET', '/api/auth/2fa/status'), false);
});
