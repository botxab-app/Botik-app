/**
 * Pure, deterministic helpers and cross-tab storage utilities
 * for the fixed 60-minute inactivity auto-logout policy.
 */

export const IDLE_TIMEOUT_MS = 60 * 60 * 1000; // 60 minutes
export const IDLE_WARNING_WINDOW_MS = 2 * 60 * 1000; // 2-minute pre-logout warning
export const ACTIVITY_WRITE_THROTTLE_MS = 15 * 1000; // Throttle localStorage writes

export const IDLE_STORAGE_KEYS = {
  LAST_ACTIVITY: 'botik_last_activity_at',
  IDLE_LOGOUT_EVENT: 'botik_idle_logout_at',
} as const;

export type IdleStatus = 'active' | 'warning' | 'expired';

export interface IdleStateSnapshot {
  status: IdleStatus;
  elapsedMs: number;
  remainingMs: number;
}

/**
 * Safely parses a stored millisecond timestamp.
 */
export function parseStoredTimestamp(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d{10,16}$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

/**
 * Resolves the effective last-activity timestamp across local memory and other browser tabs.
 * Picks the most recent valid timestamp so activity in another open tab keeps the session alive.
 */
export function resolveEffectiveLastActivity(
  localLastActivityAt: number | null,
  storedLastActivityAt: number | null,
  fallbackNow: number
): number {
  const validLocal =
    typeof localLastActivityAt === 'number' && Number.isFinite(localLastActivityAt) && localLastActivityAt > 0
      ? localLastActivityAt
      : null;
  const validStored =
    typeof storedLastActivityAt === 'number' && Number.isFinite(storedLastActivityAt) && storedLastActivityAt > 0
      ? storedLastActivityAt
      : null;

  if (validLocal !== null && validStored !== null) {
    return Math.max(validLocal, validStored);
  }
  if (validLocal !== null) return validLocal;
  if (validStored !== null) return validStored;
  return fallbackNow;
}

/**
 * Computes current idle status using wall-clock difference (resilient to sleep/wake and background throttling).
 */
export function computeIdleState(
  lastActivityAt: number,
  now: number,
  timeoutMs: number = IDLE_TIMEOUT_MS,
  warningWindowMs: number = IDLE_WARNING_WINDOW_MS
): IdleStateSnapshot {
  const safeTimeout = Math.max(1000, Number.isFinite(timeoutMs) ? timeoutMs : IDLE_TIMEOUT_MS);
  const safeWarning = Math.max(0, Math.min(safeTimeout, Number.isFinite(warningWindowMs) ? warningWindowMs : IDLE_WARNING_WINDOW_MS));

  if (!Number.isFinite(lastActivityAt) || !Number.isFinite(now)) {
    return { status: 'active', elapsedMs: 0, remainingMs: safeTimeout };
  }

  // Handle backward clock adjustments without false expiration
  const elapsedMs = Math.max(0, now - lastActivityAt);
  const remainingMs = Math.max(0, safeTimeout - elapsedMs);

  if (elapsedMs >= safeTimeout) {
    return { status: 'expired', elapsedMs, remainingMs: 0 };
  }
  if (remainingMs <= safeWarning) {
    return { status: 'warning', elapsedMs, remainingMs };
  }
  return { status: 'active', elapsedMs, remainingMs };
}

/**
 * Returns true if a localStorage write should be skipped due to throttling.
 */
export function shouldThrottleActivityWrite(
  lastWrittenAt: number | null,
  now: number,
  throttleMs: number = ACTIVITY_WRITE_THROTTLE_MS
): boolean {
  if (lastWrittenAt === null || !Number.isFinite(lastWrittenAt)) return false;
  if (now < lastWrittenAt) return false;
  return now - lastWrittenAt < throttleMs;
}

/**
 * Formats remaining milliseconds as M:SS (e.g. 119_000 -> "1:59", 5_000 -> "0:05").
 */
export function formatRemainingCountdown(remainingMs: number): string {
  const safeMs = Number.isFinite(remainingMs) && remainingMs > 0 ? remainingMs : 0;
  const totalSeconds = Math.ceil(safeMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function readLastActivityAt(): number | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return parseStoredTimestamp(window.localStorage.getItem(IDLE_STORAGE_KEYS.LAST_ACTIVITY));
  } catch {
    return null;
  }
}

export function recordUserActivity(now: number = Date.now()): number {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(IDLE_STORAGE_KEYS.LAST_ACTIVITY, String(Math.floor(now)));
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
  return now;
}

export function clearLastActivityAt(): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(IDLE_STORAGE_KEYS.LAST_ACTIVITY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function broadcastIdleLogout(now: number = Date.now()): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(IDLE_STORAGE_KEYS.IDLE_LOGOUT_EVENT, String(Math.floor(now)));
    }
  } catch {
    // Ignore storage errors
  }
}
