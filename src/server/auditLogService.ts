import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { query, isPostgresConfigured } from './db';
import { getAuditLogHmacKey } from './cryptoService';

export type AuditOutcome = 'success' | 'failure' | 'denied';

export interface AuditLogEntry {
  id: string;
  seq: number;
  timestamp: string;
  action: string;
  actorUserId?: string;
  actorEmail?: string;
  targetId?: string;
  ip?: string;
  outcome: AuditOutcome;
  metadata?: Record<string, any>;
  prevHash: string;
  entryHash: string;
}

const GENESIS_HASH = '0'.repeat(64);
const SENSITIVE_META_KEY_RE = /(pass|password|token|secret|cookie|authorization|apikey|api_key|code|refresh|private)/i;

function scrubMetadata(input?: Record<string, any>): Record<string, any> {
  if (!input || typeof input !== 'object') return {};
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(input)) {
    if (SENSITIVE_META_KEY_RE.test(k)) {
      clean[k] = '[REDACTED]';
      continue;
    }
    if (v === null || v === undefined) continue;
    if (typeof v === 'string') {
      clean[k] = v.length > 300 ? `${v.slice(0, 300)}...` : v;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      clean[k] = v;
    } else if (typeof v === 'object' && !Array.isArray(v)) {
      clean[k] = scrubMetadata(v);
    } else if (Array.isArray(v)) {
      clean[k] = v.slice(0, 20).map((item) =>
        typeof item === 'object' && item !== null ? scrubMetadata(item) : item
      );
    }
  }
  return clean;
}

function canonicalPayload(entry: Omit<AuditLogEntry, 'entryHash'>): string {
  return JSON.stringify([
    entry.id,
    entry.seq,
    entry.timestamp,
    entry.action,
    entry.actorUserId || '',
    entry.actorEmail || '',
    entry.targetId || '',
    entry.ip || '',
    entry.outcome,
    entry.metadata || {},
    entry.prevHash,
  ]);
}

function computeEntryHash(entry: Omit<AuditLogEntry, 'entryHash'>): string {
  const key = getAuditLogHmacKey();
  return crypto.createHmac('sha256', key).update(canonicalPayload(entry)).digest('hex');
}

class AuditLogService {
  private filePath: string;
  private entries: AuditLogEntry[] = [];
  private lastHash: string = GENESIS_HASH;
  private lastSeq: number = 0;

  constructor() {
    const stateDir = path.join(process.cwd(), 'state');
    if (!fs.existsSync(stateDir)) {
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      } catch (_) {}
    }
    this.filePath = path.join(stateDir, 'audit_log.jsonl');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const lines = fs
        .readFileSync(this.filePath, 'utf-8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

      const loaded: AuditLogEntry[] = [];
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as AuditLogEntry;
          if (parsed && parsed.id && parsed.entryHash) {
            loaded.push(parsed);
          }
        } catch (_) {}
      }

      if (loaded.length > 0) {
        this.entries = loaded.slice(-2000);
        const tail = loaded[loaded.length - 1];
        this.lastHash = tail.entryHash;
        this.lastSeq = tail.seq || loaded.length;
      }
    } catch (err: any) {
      console.warn('[AuditLogService] Failed to load audit_log.jsonl:', err?.message || err);
    }
  }

  /**
   * Appends a tamper-evident, HMAC hash-chained audit record.
   * Sensitive metadata keys (passwords, tokens, codes) are automatically redacted.
   */
  public record(params: {
    action: string;
    actorUserId?: string;
    actorEmail?: string;
    targetId?: string;
    ip?: string;
    outcome?: AuditOutcome;
    metadata?: Record<string, any>;
  }): AuditLogEntry {
    const seq = this.lastSeq + 1;
    const base: Omit<AuditLogEntry, 'entryHash'> = {
      id: `aud-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      seq,
      timestamp: new Date().toISOString(),
      action: String(params.action || 'unknown').slice(0, 120),
      actorUserId: params.actorUserId ? String(params.actorUserId).slice(0, 128) : undefined,
      actorEmail: params.actorEmail ? String(params.actorEmail).toLowerCase().slice(0, 255) : undefined,
      targetId: params.targetId ? String(params.targetId).slice(0, 160) : undefined,
      ip: params.ip ? String(params.ip).slice(0, 64) : undefined,
      outcome: params.outcome || 'success',
      metadata: scrubMetadata(params.metadata),
      prevHash: this.lastHash,
    };

    const entryHash = computeEntryHash(base);
    const entry: AuditLogEntry = { ...base, entryHash };

    this.lastHash = entryHash;
    this.lastSeq = seq;
    this.entries.push(entry);
    if (this.entries.length > 2000) {
      this.entries = this.entries.slice(-2000);
    }

    try {
      fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf-8', mode: 0o600 });
      try { fs.chmodSync(this.filePath, 0o600); } catch (_) {}
    } catch (err: any) {
      console.error('[AuditLogService] Failed to append audit entry to disk:', err?.message || err);
    }

    if (isPostgresConfigured()) {
      query(
        `INSERT INTO audit_logs (id, seq, timestamp, action, actor_user_id, actor_email, target_id, ip, outcome, metadata, prev_hash, entry_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (id) DO NOTHING`,
        [
          entry.id,
          entry.seq,
          entry.timestamp,
          entry.action,
          entry.actorUserId || null,
          entry.actorEmail || null,
          entry.targetId || null,
          entry.ip || null,
          entry.outcome,
          JSON.stringify(entry.metadata || {}),
          entry.prevHash,
          entry.entryHash,
        ]
      ).catch((err) => {
        console.warn('[AuditLogService] PG audit insert warning:', err?.message || err);
      });
    }

    return entry;
  }

  /**
   * Returns most recent audit log entries (newest first) with optional filtering.
   */
  public getRecentLogs(options?: { limit?: number; action?: string; actorUserId?: string }): AuditLogEntry[] {
    const limit = Math.min(500, Math.max(1, Number(options?.limit) || 100));
    let list = this.entries;
    if (options?.action) {
      const prefix = options.action.trim().toLowerCase();
      list = list.filter((e) => e.action.toLowerCase().startsWith(prefix));
    }
    if (options?.actorUserId) {
      list = list.filter((e) => e.actorUserId === options.actorUserId);
    }
    return list.slice(-limit).reverse();
  }

  /**
   * Verifies the cryptographic HMAC hash chain integrity across the persisted JSONL log.
   */
  public verifyChain(): { valid: boolean; checkedCount: number; brokenAtSeq?: number; reason?: string } {
    let source: AuditLogEntry[] = this.entries;
    if (fs.existsSync(this.filePath)) {
      try {
        const lines = fs
          .readFileSync(this.filePath, 'utf-8')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        source = lines.map((line) => JSON.parse(line) as AuditLogEntry);
      } catch (err: any) {
        return { valid: false, checkedCount: 0, reason: `Malformed audit log file: ${err?.message || err}` };
      }
    }

    let expectedPrevHash = GENESIS_HASH;
    for (let i = 0; i < source.length; i++) {
      const entry = source[i];
      if (entry.prevHash !== expectedPrevHash) {
        return {
          valid: false,
          checkedCount: i,
          brokenAtSeq: entry.seq,
          reason: 'prevHash chain discontinuity detected',
        };
      }
      const { entryHash, ...rest } = entry;
      const recomputed = computeEntryHash(rest);
      const a = Buffer.from(entryHash || '', 'utf-8');
      const b = Buffer.from(recomputed, 'utf-8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return {
          valid: false,
          checkedCount: i,
          brokenAtSeq: entry.seq,
          reason: 'entryHash HMAC mismatch (entry tampered)',
        };
      }
      expectedPrevHash = entryHash;
    }

    return { valid: true, checkedCount: source.length };
  }
}

export const auditLogService = new AuditLogService();
