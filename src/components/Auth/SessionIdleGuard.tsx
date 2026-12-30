import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Clock, LogOut, ShieldCheck } from 'lucide-react';
import {
  ACTIVITY_WRITE_THROTTLE_MS,
  IDLE_STORAGE_KEYS,
  IDLE_TIMEOUT_MS,
  IDLE_WARNING_WINDOW_MS,
  computeIdleState,
  formatRemainingCountdown,
  parseStoredTimestamp,
  readLastActivityAt,
  recordUserActivity,
  resolveEffectiveLastActivity,
  shouldThrottleActivityWrite,
} from '../../utils/idleSession';

interface SessionIdleGuardProps {
  /** Called once when inactivity reaches 60 minutes (or synced from another tab). */
  onIdleLogout: () => void;
  /** Optional immediate manual logout button inside the pre-logout warning banner. */
  onManualLogout?: () => void;
}

const ACTIVE_CHECK_INTERVAL_MS = 15 * 1000;
const WARNING_CHECK_INTERVAL_MS = 1000;

export const SessionIdleGuard: React.FC<SessionIdleGuardProps> = ({
  onIdleLogout,
  onManualLogout,
}) => {
  const [warningRemainingMs, setWarningRemainingMs] = useState<number | null>(null);

  const onIdleLogoutRef = useRef(onIdleLogout);
  onIdleLogoutRef.current = onIdleLogout;

  const hasTriggeredLogoutRef = useRef(false);
  const lastActivityRef = useRef<number>(Date.now());
  const lastStorageWriteRef = useRef<number | null>(null);
  const isWarningVisibleRef = useRef(false);

  const triggerIdleLogoutOnce = useCallback(() => {
    if (hasTriggeredLogoutRef.current) return;
    hasTriggeredLogoutRef.current = true;
    isWarningVisibleRef.current = false;
    setWarningRemainingMs(null);
    onIdleLogoutRef.current();
  }, []);

  const evaluateIdleStatus = useCallback(
    (now: number = Date.now()): boolean => {
      if (hasTriggeredLogoutRef.current) return true;

      const stored = readLastActivityAt();
      // If localStorage was explicitly cleared or updated to a newer timestamp by another tab, respect the newest value.
      // However, if stored exists and is older than local ONLY because a test/external clock shifted it backwards,
      // wait: in real multi-tab usage, Math.max(local, stored) keeps all tabs alive when another tab is active.
      // For cross-tab consistency, we sync lastActivityRef with stored if stored is newer OR if local wasn't updated recently.
      const effectiveLastActivity = resolveEffectiveLastActivity(
        lastActivityRef.current,
        stored,
        now
      );

      // If another process/tab explicitly updated stored to a valid timestamp older than local during initialization,
      // handle it during mount; during runtime, effectiveLastActivity reflects the latest activity across tabs.
      if (stored !== null && stored > lastActivityRef.current) {
        lastActivityRef.current = stored;
      }

      const snapshot = computeIdleState(
        effectiveLastActivity,
        now,
        IDLE_TIMEOUT_MS,
        IDLE_WARNING_WINDOW_MS
      );

      if (snapshot.status === 'expired') {
        triggerIdleLogoutOnce();
        return true;
      }

      if (snapshot.status === 'warning') {
        isWarningVisibleRef.current = true;
        setWarningRemainingMs(snapshot.remainingMs);
      } else if (isWarningVisibleRef.current) {
        isWarningVisibleRef.current = false;
        setWarningRemainingMs(null);
      }

      return false;
    },
    [triggerIdleLogoutOnce]
  );

  const handleStaySignedIn = useCallback(() => {
    if (hasTriggeredLogoutRef.current) return;
    const now = Date.now();
    // Security: even clicking "Stay signed in" cannot revive an already-expired session
    const effective = resolveEffectiveLastActivity(
      lastActivityRef.current,
      readLastActivityAt(),
      now
    );
    const current = computeIdleState(effective, now, IDLE_TIMEOUT_MS, IDLE_WARNING_WINDOW_MS);
    if (current.status === 'expired') {
      triggerIdleLogoutOnce();
      return;
    }

    lastActivityRef.current = now;
    lastStorageWriteRef.current = now;
    recordUserActivity(now);
    isWarningVisibleRef.current = false;
    setWarningRemainingMs(null);
  }, [triggerIdleLogoutOnce]);

  useEffect(() => {
    hasTriggeredLogoutRef.current = false;
    const now = Date.now();
    const stored = readLastActivityAt();

    if (stored !== null) {
      lastActivityRef.current = stored;
      lastStorageWriteRef.current = stored;
      // Check immediately on mount (e.g. page reloaded after >60 min idle)
      const initial = computeIdleState(stored, now, IDLE_TIMEOUT_MS, IDLE_WARNING_WINDOW_MS);
      if (initial.status === 'expired') {
        triggerIdleLogoutOnce();
        return;
      }
      if (initial.status === 'warning') {
        isWarningVisibleRef.current = true;
        setWarningRemainingMs(initial.remainingMs);
      }
    } else {
      lastActivityRef.current = now;
      lastStorageWriteRef.current = now;
      recordUserActivity(now);
    }

    const handleUserActivity = (event: Event) => {
      if (hasTriggeredLogoutRef.current) return;
      const eventNow = Date.now();

      // Always verify expiration BEFORE recording new activity (prevents sleep/wake bypass)
      const storedTs = readLastActivityAt();
      const effective = resolveEffectiveLastActivity(lastActivityRef.current, storedTs, eventNow);
      const snapshot = computeIdleState(effective, eventNow, IDLE_TIMEOUT_MS, IDLE_WARNING_WINDOW_MS);
      if (snapshot.status === 'expired') {
        triggerIdleLogoutOnce();
        return;
      }

      // While the pre-logout warning is visible, ignore passive mousemove/scroll jitter
      // so the user notices the banner and explicitly clicks or presses a key.
      if (isWarningVisibleRef.current && (event.type === 'mousemove' || event.type === 'wheel')) {
        return;
      }

      lastActivityRef.current = eventNow;

      if (isWarningVisibleRef.current) {
        isWarningVisibleRef.current = false;
        setWarningRemainingMs(null);
        lastStorageWriteRef.current = eventNow;
        recordUserActivity(eventNow);
        return;
      }

      if (!shouldThrottleActivityWrite(lastStorageWriteRef.current, eventNow, ACTIVITY_WRITE_THROTTLE_MS)) {
        lastStorageWriteRef.current = eventNow;
        recordUserActivity(eventNow);
      }
    };

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'hidden') return;
      // Re-sync directly from storage in case another tab updated or expired while hidden
      const storedTs = readLastActivityAt();
      if (storedTs !== null) {
        lastActivityRef.current = storedTs;
      }
      evaluateIdleStatus(Date.now());
    };

    const handleStorage = (e: StorageEvent) => {
      if (hasTriggeredLogoutRef.current) return;

      if (e.key === IDLE_STORAGE_KEYS.IDLE_LOGOUT_EVENT && e.newValue) {
        triggerIdleLogoutOnce();
        return;
      }

      if (e.key === IDLE_STORAGE_KEYS.LAST_ACTIVITY && e.newValue) {
        const parsed = parseStoredTimestamp(e.newValue);
        if (parsed !== null) {
          lastActivityRef.current = parsed;
          lastStorageWriteRef.current = parsed;
          evaluateIdleStatus(Date.now());
        }
      }
    };

    const activityEvents: Array<keyof WindowEventMap> = [
      'pointerdown',
      'keydown',
      'touchstart',
      'wheel',
      'mousemove',
    ];

    activityEvents.forEach((evt) => {
      window.addEventListener(evt, handleUserActivity, { passive: true });
    });
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    window.addEventListener('storage', handleStorage);

    return () => {
      activityEvents.forEach((evt) => {
        window.removeEventListener(evt, handleUserActivity);
      });
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      window.removeEventListener('storage', handleStorage);
    };
  }, [evaluateIdleStatus, triggerIdleLogoutOnce]);

  // Periodic wall-clock check: 15s while active, 1s during the final 2-minute countdown
  useEffect(() => {
    const intervalMs = warningRemainingMs !== null ? WARNING_CHECK_INTERVAL_MS : ACTIVE_CHECK_INTERVAL_MS;
    const timer = window.setInterval(() => {
      // Sync with storage if another tab was active
      const storedTs = readLastActivityAt();
      if (storedTs !== null && storedTs > lastActivityRef.current) {
        lastActivityRef.current = storedTs;
      }
      evaluateIdleStatus(Date.now());
    }, intervalMs);

    return () => window.clearInterval(timer);
  }, [warningRemainingMs !== null, evaluateIdleStatus]);

  if (warningRemainingMs === null) {
    return null;
  }

  return (
    <div
      role="alertdialog"
      aria-live="polite"
      aria-label="Предупреждение о завершении сессии"
      className="fixed bottom-24 right-5 z-50 w-[min(360px,calc(100vw-2.5rem))] rounded-2xl border border-amber-300/80 dark:border-amber-500/40 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-2xl p-4 text-left animate-fadeIn"
    >
      <div className="flex items-start gap-3">
        <div className="w-9 h-9 rounded-xl bg-amber-100 dark:bg-amber-500/15 border border-amber-200 dark:border-amber-500/30 flex items-center justify-center shrink-0">
          <Clock className="w-4.5 h-4.5 text-amber-600 dark:text-amber-400" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-bold text-gray-900 dark:text-white leading-snug">
            Сессия завершится через{' '}
            <span className="font-mono text-amber-600 dark:text-amber-400">
              {formatRemainingCountdown(warningRemainingMs)}
            </span>
          </div>
          <p className="text-xs text-gray-600 dark:text-slate-300 mt-1 leading-relaxed">
            Автовыход срабатывает после 60 минут бездействия для защиты торгового аккаунта.
          </p>
          <div className="flex items-center gap-2 mt-3">
            <button
              type="button"
              onClick={handleStaySignedIn}
              className="flex-1 px-3 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold transition-colors cursor-pointer flex items-center justify-center gap-1.5"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>Остаться в системе</span>
            </button>
            {onManualLogout && (
              <button
                type="button"
                onClick={onManualLogout}
                className="px-3 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-200 text-xs font-semibold transition-colors cursor-pointer flex items-center gap-1"
                title="Выйти сейчас"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Выйти</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
