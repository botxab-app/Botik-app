import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAndNormalizeBacktestRequest } from './backtestService';
import type { StoredUser } from './userStore';

const mockUser: StoredUser = {
  id: 'u_test_antigeil',
  email: 'test@example.com',
  name: 'Test User',
  passwordHash: 'hash',
  role: 'user',
  createdAt: new Date().toISOString(),
  bots: [],
  customPresets: [],
} as unknown as StoredUser;

test('Antigeil in tf_closed normalizes timeframe to H1, warmup_bars=0, and 365-day default range', () => {
  const normalized = validateAndNormalizeBacktestRequest(
    {
      strategy: 'antigeil',
      mode: 'tf_closed',
      ticker: 'SBER',
      timeframe: 'M5', // even if saved bot config had M5, Antigeil tf_closed uses H1 OHLC
      endDate: '2026-12-20',
      E: 50000,
      P: 1.5,
      Z: 0.8,
      C: 0.8,
    },
    mockUser
  );

  assert.equal(normalized.strategy, 'antigeil');
  assert.equal(normalized.mode, 'tf_closed');
  assert.equal(normalized.timeframe, 'H1');
  assert.equal(normalized.warmup_bars, 0);

  const startMs = Date.parse(`${normalized.start_date}T00:00:00Z`);
  const endMs = Date.parse(`${normalized.end_date}T00:00:00Z`);
  const spanDays = Math.round((endMs - startMs) / 86_400_000);
  assert.equal(spanDays, 365);
});

test('Multik and Futures in tf_closed preserve M5 timeframe, warmup_bars=600, and 90-day default range', () => {
  const multik = validateAndNormalizeBacktestRequest(
    {
      strategy: 'multik',
      mode: 'tf_closed',
      ticker: 'SBER',
      endDate: '2026-12-20',
    },
    mockUser
  );

  assert.equal(multik.strategy, 'multik');
  assert.equal(multik.timeframe, 'M5');
  assert.equal(multik.warmup_bars, 600);
  const multikSpan = Math.round(
    (Date.parse(`${multik.end_date}T00:00:00Z`) - Date.parse(`${multik.start_date}T00:00:00Z`)) / 86_400_000
  );
  assert.equal(multikSpan, 90);

  const futures = validateAndNormalizeBacktestRequest(
    {
      strategy: 'futures',
      mode: 'tf_closed',
      ticker: 'CNYRUBF',
      endDate: '2026-12-20',
    },
    mockUser
  );

  assert.equal(futures.strategy, 'futures');
  assert.equal(futures.timeframe, 'M5');
  assert.equal(futures.warmup_bars, 600);
  const futuresSpan = Math.round(
    (Date.parse(`${futures.end_date}T00:00:00Z`) - Date.parse(`${futures.start_date}T00:00:00Z`)) / 86_400_000
  );
  assert.equal(futuresSpan, 90);
});
