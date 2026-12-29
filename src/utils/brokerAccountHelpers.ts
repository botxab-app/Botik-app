import type { BrokerApiKeyProfile, BrokerType } from '../types/bot';

/**
 * Normalizes broker identifiers so aliases like 'tbank' map consistently to 'tinkoff'.
 */
export function normalizeBrokerId(broker?: string | null): string {
  const clean = String(broker || 'bcs').trim().toLowerCase();
  if (clean === 'tbank') return 'tinkoff';
  return clean || 'bcs';
}

export function isSameBroker(a?: string | null, b?: string | null): boolean {
  return normalizeBrokerId(a) === normalizeBrokerId(b);
}

/**
 * Resolves the selected key ID and brokerAccountId when the user switches broker in the wizard.
 * Always resets brokerAccountId to the new broker key's own accountId (or empty string),
 * preventing account IDs (e.g. BCS subaccount labels like "фьюч") from leaking into another broker.
 */
export function resolveStateOnBrokerSwitch(
  keysList: BrokerApiKeyProfile[],
  targetBroker: BrokerType
): { keyId: string; accountId: string; matchedKey?: BrokerApiKeyProfile } {
  const matchingKey =
    keysList.find((k) => isSameBroker(k.broker, targetBroker) && k.isDefault) ||
    keysList.find((k) => isSameBroker(k.broker, targetBroker));

  if (matchingKey) {
    return {
      keyId: matchingKey.id,
      accountId: String(matchingKey.accountId || '').trim(),
      matchedKey: matchingKey,
    };
  }

  return {
    keyId: '',
    accountId: '',
  };
}

/**
 * Resolves broker and brokerAccountId when the user clicks a saved named API key in the wizard.
 * Always sets accountId to the chosen key's accountId (or '' when the key uses broker default),
 * never keeping a stale accountId from a previously selected key or broker.
 */
export function resolveStateOnNamedKeySelect(
  keysList: BrokerApiKeyProfile[],
  keyId: string
): { broker?: BrokerType; accountId: string; matchedKey?: BrokerApiKeyProfile } {
  const key = keysList.find((k) => k.id === keyId);
  if (!key) {
    return { accountId: '' };
  }
  return {
    broker: key.broker,
    accountId: String(key.accountId || '').trim(),
    matchedKey: key,
  };
}

/**
 * Resolves the effective brokerAccountId when merging/starting a bot on the server.
 * - If incoming explicitly supplies brokerAccountId (including empty string ""), uses it.
 * - If broker changed compared to saved config, clears stale brokerAccountId instead of inheriting it.
 * - Otherwise preserves savedBrokerAccountId.
 */
export function resolveMergedBrokerAccountId(params: {
  incomingBroker?: string | null;
  savedBroker?: string | null;
  incomingAccountId?: string | null;
  hasIncomingAccountId: boolean;
  savedAccountId?: string | null;
}): string {
  if (params.hasIncomingAccountId) {
    return String(params.incomingAccountId || '').trim();
  }
  if (params.incomingBroker && params.savedBroker && !isSameBroker(params.incomingBroker, params.savedBroker)) {
    return '';
  }
  return String(params.savedAccountId || '').trim();
}
