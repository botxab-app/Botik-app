import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { BrokerApiKeyProfile } from '../types/bot';
import {
  normalizeBrokerId,
  isSameBroker,
  resolveStateOnBrokerSwitch,
  resolveStateOnNamedKeySelect,
  resolveMergedBrokerAccountId,
} from './brokerAccountHelpers';
import { userStore } from '../server/userStore';

const sampleKeys: BrokerApiKeyProfile[] = [
  {
    id: 'key_bcs_default',
    broker: 'bcs',
    name: 'Основной БКС',
    token: '••••7xJA',
    accountId: 'фьюч',
    isDefault: true,
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'key_tbank_default',
    broker: 'tinkoff',
    name: 'Основной Т-Банк',
    token: '••••sGpA',
    accountId: '',
    isDefault: true,
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'key_tbank_sub',
    broker: 'tinkoff',
    name: 'Т-Банк Субсчёт',
    token: '••••9999',
    accountId: '2035662321',
    isDefault: false,
    createdAt: '2026-01-01T00:00:00Z',
  },
];

describe('brokerAccountHelpers', () => {
  it('normalizes broker aliases consistently', () => {
    assert.equal(normalizeBrokerId('tbank'), 'tinkoff');
    assert.equal(normalizeBrokerId('TINKOFF'), 'tinkoff');
    assert.equal(normalizeBrokerId('bcs'), 'bcs');
    assert.equal(isSameBroker('tbank', 'tinkoff'), true);
    assert.equal(isSameBroker('bcs', 'tinkoff'), false);
  });

  it('clears BCS account label when switching wizard broker to T-Bank', () => {
    const res = resolveStateOnBrokerSwitch(sampleKeys, 'tinkoff');
    assert.equal(res.keyId, 'key_tbank_default');
    assert.equal(res.accountId, '');
  });

  it('clears keyId and accountId when switching to a broker without saved keys', () => {
    const res = resolveStateOnBrokerSwitch(sampleKeys, 'alor');
    assert.equal(res.keyId, '');
    assert.equal(res.accountId, '');
  });

  it('resets accountId to empty when clicking T-Bank named key without accountId', () => {
    const res = resolveStateOnNamedKeySelect(sampleKeys, 'key_tbank_default');
    assert.equal(res.broker, 'tinkoff');
    assert.equal(res.accountId, '');
  });

  it('applies explicit accountId when clicking a key that defines one', () => {
    const res = resolveStateOnNamedKeySelect(sampleKeys, 'key_tbank_sub');
    assert.equal(res.broker, 'tinkoff');
    assert.equal(res.accountId, '2035662321');
  });

  it('resolves merged brokerAccountId safely on explicit clear, broker switch, and same-broker start', () => {
    // Explicit empty string clears old value
    assert.equal(
      resolveMergedBrokerAccountId({
        incomingBroker: 'tinkoff',
        savedBroker: 'tinkoff',
        incomingAccountId: '',
        hasIncomingAccountId: true,
        savedAccountId: 'фьюч',
      }),
      ''
    );

    // Broker change clears stale accountId even if incoming omits brokerAccountId
    assert.equal(
      resolveMergedBrokerAccountId({
        incomingBroker: 'tinkoff',
        savedBroker: 'bcs',
        hasIncomingAccountId: false,
        savedAccountId: 'фьюч',
      }),
      ''
    );

    // Same-broker start without brokerAccountId preserves manual T-Bank numeric subaccount
    assert.equal(
      resolveMergedBrokerAccountId({
        incomingBroker: 'tinkoff',
        savedBroker: 'tinkoff',
        hasIncomingAccountId: false,
        savedAccountId: '2035662321',
      }),
      '2035662321'
    );
  });
});

describe('userStore.mergeBotConfigPreservingDefined broker isolation', () => {
  it('strips BCS accountId and keyId when changing bot broker to tinkoff', () => {
    const existing = {
      id: 'test_nonexistent_bot_1',
      broker: 'bcs',
      keyId: 'key_bcs_default',
      brokerAccountId: 'фьюч',
      accountId: 'фьюч',
      ticker: 'GLDRUBF',
    };
    const merged = userStore.mergeBotConfigPreservingDefined(existing, {
      broker: 'tinkoff',
      keyId: 'key_tbank_default',
    });
    assert.equal(merged.broker, 'tinkoff');
    assert.equal(merged.keyId, 'key_tbank_default');
    assert.equal(merged.brokerAccountId, undefined);
    assert.equal(merged.accountId, undefined);
  });

  it('honors explicit empty brokerAccountId and removes legacy accountId alias', () => {
    const existing = {
      id: 'test_nonexistent_bot_2',
      broker: 'tinkoff',
      brokerAccountId: 'фьюч',
      accountId: 'фьюч',
    };
    const merged = userStore.mergeBotConfigPreservingDefined(existing, {
      broker: 'tinkoff',
      brokerAccountId: '',
    });
    assert.equal(merged.brokerAccountId, '');
    assert.equal(merged.accountId, undefined);
  });

  it('preserves manual numeric T-Bank subaccount on unrelated partial updates', () => {
    const existing = {
      id: 'test_nonexistent_bot_3',
      broker: 'tinkoff',
      keyId: 'key_tbank_default',
      brokerAccountId: '2035662321',
    };
    const merged = userStore.mergeBotConfigPreservingDefined(existing, {
      name: 'GLDRUBF Renamed',
    });
    assert.equal(merged.brokerAccountId, '2035662321');
    assert.equal(merged.keyId, 'key_tbank_default');
  });
});
