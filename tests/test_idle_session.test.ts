import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVITY_WRITE_THROTTLE_MS,
  IDLE_TIMEOUT_MS,
  IDLE_WARNING_WINDOW_MS,
  computeIdleState,
  formatRemainingCountdown,
  parseStoredTimestamp,
  resolveEffectiveLastActivity,
  shouldThrottleActivityWrite,
} from '../src/utils/idleSession';

test('idle timeout defaults to strictly 60 minutes with 2-minute warning window', () => {
  assert.equal(IDLE_TIMEOUT_MS, 60 * 60 * 1000);
  assert.equal(IDLE_WARNING_WINDOW_MS, 2 * 60 * 1000);
  assert.equal(ACTIVITY_WRITE_THROTTLE_MS, 15 * 1000);
});

test('computeIdleState transitions cleanly across active -> warning -> expired boundaries', () => {
  const start = 1_700_000_000_000;

  // 0 minutes elapsed -> active
  const s0 = computeIdleState(start, start);
  assert.equal(s0.status, 'active');
  assert.equal(s0.elapsedMs, 0);
  assert.equal(s0.remainingMs, IDLE_TIMEOUT_MS);

  // 57m 59s elapsed -> still active
  const s57 = computeIdleState(start, start + 57 * 60 * 1000 + 59 * 1000);
  assert.equal(s57.status, 'active');
  assert.equal(s57.remainingMs, 2 * 60 * 1000 + 1000);

  // 58m 00s elapsed -> enters warning window (2:00 remaining)
  const s58 = computeIdleState(start, start + 58 * 60 * 1000);
  assert.equal(s58.status, 'warning');
  assert.equal(s58.remainingMs, 2 * 60 * 1000);

  // 59m 59s elapsed -> still warning (0:01 remaining)
  const s59 = computeIdleState(start, start + 59 * 60 * 1000 + 59 * 1000);
  assert.equal(s59.status, 'warning');
  assert.equal(s59.remainingMs, 1000);

  // Exactly 60m 00s elapsed -> expired
  const s60 = computeIdleState(start, start + 60 * 60 * 1000);
  assert.equal(s60.status, 'expired');
  assert.equal(s60.remainingMs, 0);

  // 3 hours elapsed (e.g. laptop sleep/wake) -> expired
  const s180 = computeIdleState(start, start + 180 * 60 * 1000);
  assert.equal(s180.status, 'expired');
  assert.equal(s180.remainingMs, 0);
});

test('computeIdleState handles backward clock skew safely without false expiration', () => {
  const start = 1_700_000_000_000;
  const skewedNow = start - 5 * 60 * 1000;
  const snap = computeIdleState(start, skewedNow);
  assert.equal(snap.status, 'active');
  assert.equal(snap.elapsedMs, 0);
  assert.equal(snap.remainingMs, IDLE_TIMEOUT_MS);
});

test('parseStoredTimestamp rejects malformed, empty, negative, or injected strings', () => {
  assert.equal(parseStoredTimestamp(null), null);
  assert.equal(parseStoredTimestamp(undefined), null);
  assert.equal(parseStoredTimestamp(''), null);
  assert.equal(parseStoredTimestamp('not-a-number'), null);
  assert.equal(parseStoredTimestamp('-1700000000000'), null);
  assert.equal(parseStoredTimestamp('12345'), null);
  assert.equal(parseStoredTimestamp('1700000000000;alert(1)'), null);
  assert.equal(parseStoredTimestamp('1700000000000'), 1_700_000_000_000);
});

test('resolveEffectiveLastActivity picks the newest timestamp across open browser tabs', () => {
  const now = 1_700_003_600_000;
  const tabA = now - 55 * 60 * 1000;
  const tabB = now - 2 * 60 * 1000;

  assert.equal(resolveEffectiveLastActivity(tabA, tabB, now), tabB);
  assert.equal(resolveEffectiveLastActivity(tabB, tabA, now), tabB);
  assert.equal(resolveEffectiveLastActivity(null, tabA, now), tabA);
  assert.equal(resolveEffectiveLastActivity(tabA, null, now), tabA);
  assert.equal(resolveEffectiveLastActivity(null, null, now), now);
});

test('shouldThrottleActivityWrite skips rapid writes within throttle window and allows after', () => {
  const t0 = 1_700_000_000_000;
  assert.equal(shouldThrottleActivityWrite(null, t0), false);
  assert.equal(shouldThrottleActivityWrite(t0, t0 + 1000), true);
  assert.equal(shouldThrottleActivityWrite(t0, t0 + ACTIVITY_WRITE_THROTTLE_MS - 1), true);
  assert.equal(shouldThrottleActivityWrite(t0, t0 + ACTIVITY_WRITE_THROTTLE_MS), false);
  assert.equal(shouldThrottleActivityWrite(t0, t0 - 5000), false);
});

test('formatRemainingCountdown formats minutes and zero-padded seconds cleanly', () => {
  assert.equal(formatRemainingCountdown(120_000), '2:00');
  assert.equal(formatRemainingCountdown(119_100), '2:00');
  assert.equal(formatRemainingCountdown(119_000), '1:59');
  assert.equal(formatRemainingCountdown(65_000), '1:05');
  assert.equal(formatRemainingCountdown(9_000), '0:09');
  assert.equal(formatRemainingCountdown(1), '0:01');
  assert.equal(formatRemainingCountdown(0), '0:00');
  assert.equal(formatRemainingCountdown(-5000), '0:00');
  assert.equal(formatRemainingCountdown(Number.NaN), '0:00');
});
