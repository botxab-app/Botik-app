import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPresetParamSummary,
  buildSparklinePaths,
  formatCyclesCount,
  formatDealsCount,
  loadPresetViewMode,
  normalizePresetViewMode,
  PRESET_VIEW_MODE_STORAGE_KEY,
  savePresetViewMode,
  StorageLike,
} from './presetViewMode';
import { PresetConfig } from '../types/bot';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key) => (store.has(key) ? store.get(key)! : null),
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

test('normalizePresetViewMode defaults invalid values to grid and accepts list', () => {
  assert.equal(normalizePresetViewMode('list'), 'list');
  assert.equal(normalizePresetViewMode('grid'), 'grid');
  assert.equal(normalizePresetViewMode('compact'), 'grid');
  assert.equal(normalizePresetViewMode(null), 'grid');
  assert.equal(normalizePresetViewMode(undefined), 'grid');
});

test('loadPresetViewMode and savePresetViewMode round-trip safely', () => {
  const storage = createMemoryStorage();
  assert.equal(loadPresetViewMode(storage), 'grid');

  savePresetViewMode('list', storage);
  assert.equal(storage.getItem(PRESET_VIEW_MODE_STORAGE_KEY), 'list');
  assert.equal(loadPresetViewMode(storage), 'list');

  savePresetViewMode('grid', storage);
  assert.equal(loadPresetViewMode(storage), 'grid');
});

test('loadPresetViewMode handles failing storage gracefully', () => {
  const brokenStorage: StorageLike = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };

  assert.equal(loadPresetViewMode(brokenStorage), 'grid');
  assert.equal(savePresetViewMode('list', brokenStorage), 'list');
});

test('Russian pluralization formats deals and cycles accurately', () => {
  assert.equal(formatDealsCount(0), '0 сделок');
  assert.equal(formatDealsCount(1), '1 сделка');
  assert.equal(formatDealsCount(2), '2 сделки');
  assert.equal(formatDealsCount(5), '5 сделок');
  assert.equal(formatDealsCount(11), '11 сделок');
  assert.equal(formatDealsCount(21), '21 сделка');

  assert.equal(formatCyclesCount(0), '0 циклов');
  assert.equal(formatCyclesCount(1), '1 цикл');
  assert.equal(formatCyclesCount(4), '4 цикла');
  assert.equal(formatCyclesCount(11), '11 циклов');
  assert.equal(formatCyclesCount(24), '24 цикла');
});

test('buildSparklinePaths returns valid SVG line and closed area paths', () => {
  const { linePath, areaPath } = buildSparklinePaths([0, 1.2, 2.03], 2.03, 76, 28);
  assert.ok(linePath.startsWith('M '));
  assert.ok(areaPath.includes('L 76,28 L 0,28 Z'));

  const fallback = buildSparklinePaths(undefined, -1.5, 76, 28);
  assert.ok(fallback.linePath.startsWith('M '));
  assert.ok(fallback.areaPath.endsWith('Z'));
});

test('buildPresetParamSummary extracts parameters for both antigeil and trend bots', () => {
  const antigeilPreset = {
    id: 'a1',
    name: 'Test Grid',
    description: '',
    explanation: '',
    icon: 'Zap',
    badge: 'Balanced',
    tags: [],
    botType: 'antigeil',
    ticker: 'SBER',
    P: 1.5,
    Z: 2.0,
    C: 1.3,
    orderType: 'limit',
  } as unknown as PresetConfig;

  const antigeilParams = buildPresetParamSummary(antigeilPreset);
  assert.equal(antigeilParams.length, 4);
  assert.deepEqual(
    antigeilParams.map((p) => p.value),
    ['-1.5%', '+2%', '1.3x', 'LIMIT']
  );

  const futuresPreset = {
    id: 'f1',
    name: 'Test Futures',
    description: '',
    explanation: '',
    icon: 'Zap',
    badge: 'Pro',
    tags: [],
    botType: 'futures',
    ticker: 'SiM6',
    timeframe: 'M15',
    adverseExitPercent: 4,
    maxPositionPercent: 35,
  } as unknown as PresetConfig;

  const futuresParams = buildPresetParamSummary(futuresPreset);
  assert.equal(futuresParams.length, 3);
  assert.deepEqual(
    futuresParams.map((p) => `${p.label}:${p.value}`),
    ['ТФ:M15', 'Стоп:-4% ГО', 'Лимит ГО:35%']
  );
});
