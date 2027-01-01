import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyOptimisticFavoriteToggle,
  buildFavoriteKey,
  countFavoritesForTab,
  createEmptyFavoritesState,
  getPresetFavoritesCount,
  isPresetFavorited,
  isValidFavoriteScope,
  mergeServerFavoritesWithPending,
  normalizeFavoritePresetId,
} from './presetFavorites';

test('scope and presetId validation accepts valid inputs and rejects malformed values', () => {
  assert.equal(isValidFavoriteScope('marketplace'), true);
  assert.equal(isValidFavoriteScope('custom'), true);
  assert.equal(isValidFavoriteScope('system'), true);
  assert.equal(isValidFavoriteScope('other'), false);
  assert.equal(isValidFavoriteScope(null), false);

  assert.equal(normalizeFavoritePresetId('  mkt-123  '), 'mkt-123');
  assert.equal(normalizeFavoritePresetId('   '), null);
  assert.equal(normalizeFavoritePresetId('x'.repeat(161)), null);
  assert.equal(normalizeFavoritePresetId(42), null);
});

test('applyOptimisticFavoriteToggle adds/removes favorites and updates counts without going negative', () => {
  const initial = createEmptyFavoritesState();

  const addedMkt = applyOptimisticFavoriteToggle(initial, 'marketplace', 'mkt-1', 3);
  assert.equal(addedMkt.isFavorite, true);
  assert.equal(addedMkt.favoritesCount, 4);
  assert.equal(isPresetFavorited(addedMkt.nextState, 'marketplace', 'mkt-1'), true);
  assert.equal(getPresetFavoritesCount(addedMkt.nextState, 'marketplace', 'mkt-1'), 4);

  const removedMkt = applyOptimisticFavoriteToggle(addedMkt.nextState, 'marketplace', 'mkt-1');
  assert.equal(removedMkt.isFavorite, false);
  assert.equal(removedMkt.favoritesCount, 3);
  assert.equal(isPresetFavorited(removedMkt.nextState, 'marketplace', 'mkt-1'), false);

  // Removing when count is already 0 must clamp at 0
  const zeroState = {
    ...createEmptyFavoritesState(),
    system: ['balanced'],
    counts: { marketplace: {}, system: { balanced: 0 } },
  };
  const removedSys = applyOptimisticFavoriteToggle(zeroState, 'system', 'balanced');
  assert.equal(removedSys.isFavorite, false);
  assert.equal(removedSys.favoritesCount, 0);

  // Custom preset toggle updates private list without mutating public counts
  const addedCustom = applyOptimisticFavoriteToggle(initial, 'custom', 'custom-42');
  assert.equal(addedCustom.isFavorite, true);
  assert.equal(isPresetFavorited(addedCustom.nextState, 'custom', 'custom-42'), true);
  assert.deepEqual(addedCustom.nextState.counts.marketplace, {});
  assert.deepEqual(addedCustom.nextState.counts.system, {});
});

test('mergeServerFavoritesWithPending preserves in-flight optimistic toggles during background polling', () => {
  const serverStale = {
    marketplace: [],
    custom: ['c-existing'],
    system: [],
    counts: { marketplace: { 'mkt-1': 2 }, system: { balanced: 5 } },
  };

  const currentOptimistic = {
    marketplace: ['mkt-1'],
    custom: ['c-existing'],
    system: ['balanced'],
    counts: { marketplace: { 'mkt-1': 3 }, system: { balanced: 6 } },
  };

  const pending = new Set([buildFavoriteKey('marketplace', 'mkt-1')]);
  const merged = mergeServerFavoritesWithPending(serverStale, currentOptimistic, pending);

  // Pending marketplace toggle is preserved
  assert.equal(isPresetFavorited(merged, 'marketplace', 'mkt-1'), true);
  assert.equal(getPresetFavoritesCount(merged, 'marketplace', 'mkt-1'), 3);

  // Non-pending system entry takes fresh server truth
  assert.equal(isPresetFavorited(merged, 'system', 'balanced'), false);
  assert.equal(getPresetFavoritesCount(merged, 'system', 'balanced'), 5);
});

test('countFavoritesForTab counts only currently existing presets per tab', () => {
  const state = {
    marketplace: ['mkt-1', 'mkt-deleted'],
    custom: ['c-1', 'c-2', 'c-deleted'],
    system: ['balanced'],
    counts: { marketplace: { 'mkt-1': 1 }, system: { balanced: 1 } },
  };

  const marketplaceIds = new Set(['mkt-1', 'mkt-2']);
  const customIds = new Set(['c-1', 'c-2']);
  const systemIds = new Set(['conservative', 'balanced', 'scalper', 'dip_hunter']);

  assert.equal(
    countFavoritesForTab({ state, activeTab: 'marketplace', marketplaceIds, customIds, systemIds }),
    1
  );
  assert.equal(
    countFavoritesForTab({ state, activeTab: 'custom', marketplaceIds, customIds, systemIds }),
    2
  );
  assert.equal(
    countFavoritesForTab({ state, activeTab: 'system', marketplaceIds, customIds, systemIds }),
    1
  );
  assert.equal(
    countFavoritesForTab({ state, activeTab: 'all', marketplaceIds, customIds, systemIds }),
    4
  );
});
