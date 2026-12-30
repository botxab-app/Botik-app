import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ANTIGEIL_RISK_LIMITS,
  calculateInitialCapital,
  calculateMinRequiredBudget,
  getAntigeilStartPercent,
  normalizeAntigeilParamsForRiskMode,
  normalizeAntigeilRiskMode,
  simulateMartingaleGrid,
} from './martingaleCalculator';

describe('Antigeil risk mode helpers & calculator', () => {
  it('normalizes riskMode safely with low default', () => {
    assert.equal(normalizeAntigeilRiskMode(undefined), 'low');
    assert.equal(normalizeAntigeilRiskMode(''), 'low');
    assert.equal(normalizeAntigeilRiskMode('low'), 'low');
    assert.equal(normalizeAntigeilRiskMode('HIGH'), 'high');
    assert.equal(normalizeAntigeilRiskMode('high'), 'high');
    assert.equal(normalizeAntigeilRiskMode('invalid'), 'low');
  });

  it('computes start percent correctly for low (tiered) vs high (fixed 20%)', () => {
    // Low risk tiers
    assert.equal(getAntigeilStartPercent(5000, 'low'), 0.20);
    assert.equal(getAntigeilStartPercent(9999, 'low'), 0.20);
    assert.equal(getAntigeilStartPercent(10000, 'low'), 0.10);
    assert.equal(getAntigeilStartPercent(49999, 'low'), 0.10);
    assert.equal(getAntigeilStartPercent(50000, 'low'), 0.05);
    assert.equal(getAntigeilStartPercent(500000, 'low'), 0.05);

    // High risk is strictly 20% for any wallet size
    assert.equal(getAntigeilStartPercent(5000, 'high'), 0.20);
    assert.equal(getAntigeilStartPercent(25000, 'high'), 0.20);
    assert.equal(getAntigeilStartPercent(100000, 'high'), 0.20);
    assert.equal(getAntigeilStartPercent(1000000, 'high'), 0.20);
  });

  it('normalizes parameters when switching low -> high and high -> low', () => {
    // low -> high: locks C to 1.0, clamps P into [5, 20], Z into [5, 30]
    const toHigh = normalizeAntigeilParamsForRiskMode('high', { P: 1.5, C: 0.5, Z: 0.8 });
    assert.deepEqual(toHigh, { riskMode: 'high', P: 5, C: 1, Z: 5 });

    // high upper bounds clamping
    const toHighUpper = normalizeAntigeilParamsForRiskMode('high', { P: 45, C: 0.2, Z: 99 });
    assert.deepEqual(toHighUpper, { riskMode: 'high', P: 20, C: 1, Z: 30 });

    // high in-range values preserved while C stays locked at 1.0
    const toHighMid = normalizeAntigeilParamsForRiskMode('high', { P: 12.5, C: 0.7, Z: 18 });
    assert.deepEqual(toHighMid, { riskMode: 'high', P: 12.5, C: 1, Z: 18 });

    // high -> low: unlocks C (resets 1.0 -> 0.8 when option passed), clamps P into [0.5, 5], Z into [0.2, 5]
    const backToLow = normalizeAntigeilParamsForRiskMode(
      'low',
      { P: 12.5, C: 1.0, Z: 18 },
      { resetLowCFromLocked: true }
    );
    assert.deepEqual(backToLow, { riskMode: 'low', P: 5, C: 0.8, Z: 5 });

    // low lower bounds
    const lowMin = normalizeAntigeilParamsForRiskMode('low', { P: 0.1, C: 0.01, Z: 0.05 });
    assert.deepEqual(lowMin, { riskMode: 'low', P: 0.5, C: 0.1, Z: 0.2 });
  });

  it('calculates initial capital M at 20% in high mode vs 5% in low mode for E=100000', () => {
    const lowM = calculateInitialCapital(100000, 100, 1, 'low');
    const highM = calculateInitialCapital(100000, 100, 1, 'high');
    assert.equal(lowM, 5000);
    assert.equal(highM, 20000);
  });

  it('calculates minimum required budget differently for high vs low mode', () => {
    // 1 lot costs 3000 RUB:
    // Low: 3000/0.20 = 15000 (>=10000) -> 3000/0.10 = 30000 (<50000) -> 30000
    assert.equal(calculateMinRequiredBudget(300, 10, 'low'), 30000);
    // High: always 20% -> 3000/0.20 = 15000
    assert.equal(calculateMinRequiredBudget(300, 10, 'high'), 15000);
  });

  it('simulates high-risk grid with 20% start, forced C=1.0, and hard cap of 4 averagings', () => {
    // Pass C=0.5 deliberately — high mode must override it to 1.0
    const sim = simulateMartingaleGrid('TEST', 100000, 0.5, 10, 15, 100, 1, 'high');

    assert.equal(sim.isViable, true);
    assert.equal(sim.initialM, 20000);
    assert.equal(sim.maxSteps, ANTIGEIL_RISK_LIMITS.high.maxSteps);
    assert.equal(sim.maxSteps, 4);
    // Total entries = step 0 (start) + 4 averagings = 5
    assert.equal(sim.steps.length, 5);
    assert.equal(sim.steps[0].buyCost, 20000);
    // Step 1 should target ~20000 (C = 1.0), not 10000 (C = 0.5)
    assert.ok(sim.steps[1].buyCost >= 19800 && sim.steps[1].buyCost <= 20000);
    // Take-profit on step 0 uses Z=15% -> 115
    assert.ok(Math.abs(sim.steps[0].takeProfitPrice - 115) < 1e-6);
  });

  it('keeps low-risk simulation able to exceed 4 averagings when wallet allows', () => {
    const sim = simulateMartingaleGrid('TEST', 100000, 0.8, 1.5, 0.8, 100, 1, 'low');
    assert.equal(sim.isViable, true);
    assert.equal(sim.initialM, 5000);
    assert.ok(sim.maxSteps > 4, `Expected low risk to allow >4 steps, got ${sim.maxSteps}`);
  });
});
