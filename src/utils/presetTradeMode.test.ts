import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getTradeDirectionBadgeMeta,
  matchesTradeModeFilter,
  resolvePresetTradeMode,
} from './presetTradeMode';

test('resolvePresetTradeMode always returns long for antigeil and unspecified botType', () => {
  assert.equal(resolvePresetTradeMode('antigeil', undefined), 'long');
  assert.equal(resolvePresetTradeMode('antigeil', 'short'), 'long');
  assert.equal(resolvePresetTradeMode('antigeil', 'both'), 'long');
  assert.equal(resolvePresetTradeMode(undefined, 'short'), 'long');
  assert.equal(resolvePresetTradeMode('', 'both'), 'long');
});

test('resolvePresetTradeMode normalizes multik and futures trade modes with both fallback', () => {
  assert.equal(resolvePresetTradeMode('multik', 'long'), 'long');
  assert.equal(resolvePresetTradeMode('multik', 'SHORT'), 'short');
  assert.equal(resolvePresetTradeMode('multik', ' Both '), 'both');
  assert.equal(resolvePresetTradeMode('multik', undefined), 'both');
  assert.equal(resolvePresetTradeMode('multik', 'invalid'), 'both');

  assert.equal(resolvePresetTradeMode('futures', 'long'), 'long');
  assert.equal(resolvePresetTradeMode('futures', 'short'), 'short');
  assert.equal(resolvePresetTradeMode('futures', 'both'), 'both');
  assert.equal(resolvePresetTradeMode('futures', null), 'both');
});

test('matchesTradeModeFilter accurately filters presets by direction', () => {
  assert.equal(matchesTradeModeFilter('antigeil', undefined, 'all'), true);
  assert.equal(matchesTradeModeFilter('antigeil', undefined, 'long'), true);
  assert.equal(matchesTradeModeFilter('antigeil', undefined, 'short'), false);
  assert.equal(matchesTradeModeFilter('antigeil', undefined, 'both'), false);

  assert.equal(matchesTradeModeFilter('multik', 'short', 'short'), true);
  assert.equal(matchesTradeModeFilter('multik', 'short', 'long'), false);
  assert.equal(matchesTradeModeFilter('futures', undefined, 'both'), true);
  assert.equal(matchesTradeModeFilter('futures', 'long', 'long'), true);
});

test('getTradeDirectionBadgeMeta returns expected uppercase labels', () => {
  assert.equal(getTradeDirectionBadgeMeta('antigeil', undefined).label, 'LONG');
  assert.equal(getTradeDirectionBadgeMeta('multik', 'short').label, 'SHORT');
  assert.equal(getTradeDirectionBadgeMeta('futures', 'both').label, 'BOTH');
});
