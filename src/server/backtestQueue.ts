import os from 'os';

export type BacktestLane = 'fast' | 'heavy';

export interface BacktestQueueConfig {
  fastSlots: number;
  heavySlots: number;
  maxQueuedPerUser: number;
  maxGlobalQueued: number;
  fastTimeoutMs: number;
  heavyTimeoutMs: number;
}

function parseBoundedIntEnv(
  raw: string | undefined,
  defaultVal: number,
  min: number,
  max: number
): number {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    return defaultVal;
  }
  const n = Number(raw.trim());
  if (!Number.isFinite(n)) return defaultVal;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Resolves two-lane queue slot counts and execution timeouts scaled to host CPU count,
 * with explicit environment variable overrides.
 */
export function resolveBacktestQueueConfig(
  env: NodeJS.ProcessEnv = process.env,
  cpuCount: number = os.cpus().length || 2
): BacktestQueueConfig {
  const defaultFastSlots = cpuCount >= 6 ? 3 : cpuCount >= 3 ? 2 : 1;
  const defaultHeavySlots = cpuCount >= 8 ? 2 : 1;

  return {
    fastSlots: parseBoundedIntEnv(env.BACKTEST_FAST_SLOTS, defaultFastSlots, 1, 16),
    heavySlots: parseBoundedIntEnv(env.BACKTEST_HEAVY_SLOTS, defaultHeavySlots, 1, 8),
    maxQueuedPerUser: parseBoundedIntEnv(env.BACKTEST_MAX_QUEUED_PER_USER, 3, 1, 10),
    maxGlobalQueued: parseBoundedIntEnv(env.BACKTEST_MAX_GLOBAL_QUEUED, 100, 5, 500),
    fastTimeoutMs: parseBoundedIntEnv(env.BACKTEST_FAST_TIMEOUT_MS, 60_000, 10_000, 600_000),
    heavyTimeoutMs: parseBoundedIntEnv(env.BACKTEST_HEAVY_TIMEOUT_MS, 300_000, 30_000, 900_000),
  };
}

/**
 * Classifies a backtest request into the 'fast' or 'heavy' lane:
 *  - fast:  tf_closed, or m1_fast with span <= 30 days
 *  - heavy: m1_liquidity, ticks_real, or m1_fast with span > 30 days
 */
export function classifyBacktestLane(
  mode: string,
  startDate: string,
  endDate: string
): BacktestLane {
  if (mode === 'tf_closed') return 'fast';
  if (mode === 'm1_liquidity' || mode === 'ticks_real') return 'heavy';
  if (mode === 'm1_fast') {
    const startMs = Date.parse(startDate);
    const endMs = Date.parse(endDate);
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      const spanDays = (endMs - startMs) / 86_400_000;
      if (spanDays <= 30) {
        return 'fast';
      }
    }
    return 'heavy';
  }
  return 'heavy';
}

/**
 * Per-lane Fair Round-Robin queue grouped by userId:
 * If User A queues [A1, A2, A3] and User B queues [B1], dequeue order is A1 -> B1 -> A2 -> A3.
 */
export class FairLaneQueue<T extends { userId: string }> {
  private readonly userQueues = new Map<string, T[]>();
  private readonly userOrder: string[] = [];
  private totalCount = 0;

  public enqueue(item: T): void {
    const uid = item.userId;
    let list = this.userQueues.get(uid);
    if (!list) {
      list = [];
      this.userQueues.set(uid, list);
      this.userOrder.push(uid);
    }
    list.push(item);
    this.totalCount += 1;
  }

  public dequeue(): T | undefined {
    while (this.userOrder.length > 0) {
      const uid = this.userOrder.shift()!;
      const list = this.userQueues.get(uid);
      if (!list || list.length === 0) {
        this.userQueues.delete(uid);
        continue;
      }
      const item = list.shift()!;
      this.totalCount = Math.max(0, this.totalCount - 1);
      if (list.length > 0) {
        this.userOrder.push(uid);
      } else {
        this.userQueues.delete(uid);
      }
      return item;
    }
    return undefined;
  }

  public remove(predicate: (item: T) => boolean): T | undefined {
    for (const [uid, list] of this.userQueues.entries()) {
      const idx = list.findIndex(predicate);
      if (idx !== -1) {
        const [removed] = list.splice(idx, 1);
        this.totalCount = Math.max(0, this.totalCount - 1);
        if (list.length === 0) {
          this.userQueues.delete(uid);
          const orderIdx = this.userOrder.indexOf(uid);
          if (orderIdx !== -1) {
            this.userOrder.splice(orderIdx, 1);
          }
        }
        return removed;
      }
    }
    return undefined;
  }

  public drainAll(): T[] {
    const all: T[] = [];
    let next = this.dequeue();
    while (next !== undefined) {
      all.push(next);
      next = this.dequeue();
    }
    return all;
  }

  public size(): number {
    return this.totalCount;
  }

  public countByUser(userId: string): number {
    return this.userQueues.get(userId)?.length ?? 0;
  }

  /**
   * Computes exact 1-based execution positions in fair round-robin order without mutating state.
   */
  public getPositions(getId: (item: T) => string): Map<string, number> {
    const result = new Map<string, number>();
    if (this.totalCount === 0) return result;

    const orderCopy = [...this.userOrder];
    const cursors = new Map<string, number>();
    let pos = 1;

    while (orderCopy.length > 0) {
      const uid = orderCopy.shift()!;
      const list = this.userQueues.get(uid);
      if (!list || list.length === 0) continue;
      const idx = cursors.get(uid) ?? 0;
      if (idx >= list.length) continue;
      result.set(getId(list[idx]), pos++);
      if (idx + 1 < list.length) {
        cursors.set(uid, idx + 1);
        orderCopy.push(uid);
      }
    }
    return result;
  }
}

export interface BacktestTimingSample {
  waitMs: number;
  dataLoadMs: number;
  simulationMs: number;
  totalMs: number;
}

export interface BacktestMetricsSnapshot {
  enqueuedTotal: number;
  completedTotal: number;
  failedTotal: number;
  cancelledTotal: number;
  timedOutTotal: number;
  cacheHitsTotal: number;
  activeFast: number;
  activeHeavy: number;
  queuedFast: number;
  queuedHeavy: number;
  fastSlots: number;
  heavySlots: number;
  sampleCount: number;
  avgWaitMs: number;
  p95WaitMs: number;
  avgDataLoadMs: number;
  avgSimulationMs: number;
  avgTotalMs: number;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return Math.round(sum / values.length);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

export class BacktestMetricsTracker {
  private readonly maxSamples = 200;
  private readonly samples: BacktestTimingSample[] = [];
  public enqueuedTotal = 0;
  public completedTotal = 0;
  public failedTotal = 0;
  public cancelledTotal = 0;
  public timedOutTotal = 0;
  public cacheHitsTotal = 0;

  public recordCompleted(sample: BacktestTimingSample): void {
    this.completedTotal += 1;
    this.samples.push(sample);
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }
  }

  public snapshot(live: {
    activeFast: number;
    activeHeavy: number;
    queuedFast: number;
    queuedHeavy: number;
    fastSlots: number;
    heavySlots: number;
  }): BacktestMetricsSnapshot {
    const waits = this.samples.map((s) => s.waitMs);
    const dataLoads = this.samples.map((s) => s.dataLoadMs);
    const sims = this.samples.map((s) => s.simulationMs);
    const totals = this.samples.map((s) => s.totalMs);

    return {
      enqueuedTotal: this.enqueuedTotal,
      completedTotal: this.completedTotal,
      failedTotal: this.failedTotal,
      cancelledTotal: this.cancelledTotal,
      timedOutTotal: this.timedOutTotal,
      cacheHitsTotal: this.cacheHitsTotal,
      ...live,
      sampleCount: this.samples.length,
      avgWaitMs: mean(waits),
      p95WaitMs: percentile(waits, 95),
      avgDataLoadMs: mean(dataLoads),
      avgSimulationMs: mean(sims),
      avgTotalMs: mean(totals),
    };
  }
}

/**
 * Parses a single line from Python stderr. Returns progress payload if the line is a valid
 * JSON progress message (`{"type":"progress","stage":...,"percent":...}`), otherwise null.
 */
export function parsePythonProgressLine(
  line: string
): { stage: string; percent: number } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.type === 'progress' &&
      typeof parsed.percent === 'number' &&
      Number.isFinite(parsed.percent)
    ) {
      return {
        stage: typeof parsed.stage === 'string' ? parsed.stage.slice(0, 160) : '',
        percent: Math.max(0, Math.min(100, Math.round(parsed.percent))),
      };
    }
  } catch {
    // Non-JSON log line
  }
  return null;
}
