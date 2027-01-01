import fs from 'fs';
import path from 'path';
import { query, isPostgresConfigured } from './db';
import { PresetFavoriteScope, PresetFavoritesState } from '../types/bot';
import {
  isValidFavoriteScope,
  normalizeFavoritePresetId,
  SYSTEM_PRESET_IDS,
} from '../utils/presetFavorites';

export interface PresetFavoriteRecord {
  userId: string;
  scope: PresetFavoriteScope;
  presetId: string;
  createdAt: string;
}

const MAX_FAVORITES_PER_USER = 500;

function makeRecordKey(userId: string, scope: PresetFavoriteScope, presetId: string): string {
  return `${userId}\u0000${scope}\u0000${presetId}`;
}

export class PresetFavoritesService {
  private filePath: string;
  private records: Map<string, PresetFavoriteRecord> = new Map();
  private userLocks: Map<string, Promise<void>> = new Map();
  private persistToDisk: boolean;
  private usePostgres: boolean;

  constructor(options?: { filePath?: string; persistToDisk?: boolean; usePostgres?: boolean }) {
    this.persistToDisk = options?.persistToDisk ?? true;
    this.usePostgres = options?.usePostgres ?? true;

    const stateDir = path.join(process.cwd(), 'state');
    if (this.persistToDisk && !options?.filePath && !fs.existsSync(stateDir)) {
      try {
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      } catch (_) {}
    }

    this.filePath = options?.filePath || path.join(stateDir, 'preset_favorites.json');

    if (this.persistToDisk) {
      this.loadFromDisk();
    }

    if (this.usePostgres && isPostgresConfigured()) {
      this.syncFromPostgres().catch((err) => {
        console.warn('[PresetFavoritesService] PG initial sync warning:', err.message);
      });
    }
  }

  private async withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const key = String(userId || '').trim() || 'default';
    const prev = this.userLocks.get(key) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current, () => current);
    this.userLocks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.userLocks.get(key) === tail) {
        this.userLocks.delete(key);
      }
    }
  }

  private atomicWriteJson(targetPath: string, data: PresetFavoriteRecord[]): void {
    if (!this.persistToDisk) return;
    const tempPath = `${targetPath}.tmp.${Date.now()}.${Math.random().toString(36).substring(2, 6)}`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tempPath, targetPath);
    } catch (err: any) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch (_) {}
      console.error(`[PresetFavoritesService] Failed to write ${targetPath}:`, err.message);
    }
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        return;
      }
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const list = JSON.parse(raw);
      if (!Array.isArray(list)) return;

      for (const item of list) {
        if (!item || typeof item.userId !== 'string') continue;
        if (!isValidFavoriteScope(item.scope)) continue;
        const cleanId = normalizeFavoritePresetId(item.presetId);
        if (!cleanId) continue;
        const rec: PresetFavoriteRecord = {
          userId: item.userId.trim(),
          scope: item.scope,
          presetId: cleanId,
          createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
        };
        if (!rec.userId) continue;
        this.records.set(makeRecordKey(rec.userId, rec.scope, rec.presetId), rec);
      }
    } catch (err: any) {
      console.error('[PresetFavoritesService] Error loading preset_favorites.json:', err.message);
    }
  }

  private saveToDisk(): void {
    if (!this.persistToDisk) return;
    this.atomicWriteJson(this.filePath, Array.from(this.records.values()));
  }

  private async syncFromPostgres(): Promise<void> {
    if (!this.usePostgres || !isPostgresConfigured()) return;
    try {
      const res = await query<any>(
        `SELECT user_id, scope, preset_id, created_at FROM preset_favorites ORDER BY created_at DESC`
      );
      if (res.rows.length === 0 && this.records.size > 0) {
        for (const rec of Array.from(this.records.values())) {
          await query(
            `INSERT INTO preset_favorites (user_id, scope, preset_id, created_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (user_id, scope, preset_id) DO NOTHING`,
            [rec.userId, rec.scope, rec.presetId, rec.createdAt]
          ).catch(() => {});
        }
      } else {
        this.records.clear();
        for (const row of res.rows) {
          if (!row?.user_id || !isValidFavoriteScope(row.scope)) continue;
          const cleanId = normalizeFavoritePresetId(row.preset_id);
          if (!cleanId) continue;
          const rec: PresetFavoriteRecord = {
            userId: String(row.user_id),
            scope: row.scope,
            presetId: cleanId,
            createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
          };
          this.records.set(makeRecordKey(rec.userId, rec.scope, rec.presetId), rec);
        }
        this.saveToDisk();
      }
    } catch (err: any) {
      console.warn('[PresetFavoritesService] syncFromPostgres error:', err.message);
    }
  }

  public isFavorite(
    userId: string | undefined,
    scope: PresetFavoriteScope,
    presetId: string
  ): boolean {
    if (!userId || !presetId) return false;
    return this.records.has(makeRecordKey(userId, scope, presetId));
  }

  public getFavoritesCount(scope: 'marketplace' | 'system', presetId: string): number {
    if (!presetId) return 0;
    let count = 0;
    for (const rec of this.records.values()) {
      if (rec.scope === scope && rec.presetId === presetId) {
        count++;
      }
    }
    return count;
  }

  /**
   * Returns caller's favorites (empty arrays for guests) plus strictly public aggregate counts
   * for 'marketplace' and 'system' presets. Private 'custom' counts are never aggregated or exposed.
   */
  public getFavoritesSnapshot(
    callerUserId?: string,
    options?: {
      validMarketplaceIds?: ReadonlySet<string>;
      validCustomIds?: ReadonlySet<string>;
    }
  ): PresetFavoritesState {
    const marketplaceUserRecs: PresetFavoriteRecord[] = [];
    const customUserRecs: PresetFavoriteRecord[] = [];
    const systemUserRecs: PresetFavoriteRecord[] = [];

    const marketplaceCounts: Record<string, number> = {};
    const systemCounts: Record<string, number> = {};

    for (const rec of this.records.values()) {
      if (rec.scope === 'marketplace') {
        if (options?.validMarketplaceIds && !options.validMarketplaceIds.has(rec.presetId)) {
          continue;
        }
        marketplaceCounts[rec.presetId] = (marketplaceCounts[rec.presetId] || 0) + 1;
        if (callerUserId && rec.userId === callerUserId) {
          marketplaceUserRecs.push(rec);
        }
      } else if (rec.scope === 'system') {
        if (!SYSTEM_PRESET_IDS.has(rec.presetId)) {
          continue;
        }
        systemCounts[rec.presetId] = (systemCounts[rec.presetId] || 0) + 1;
        if (callerUserId && rec.userId === callerUserId) {
          systemUserRecs.push(rec);
        }
      } else if (rec.scope === 'custom') {
        if (callerUserId && rec.userId === callerUserId) {
          if (options?.validCustomIds && !options.validCustomIds.has(rec.presetId)) {
            continue;
          }
          customUserRecs.push(rec);
        }
      }
    }

    const byNewest = (a: PresetFavoriteRecord, b: PresetFavoriteRecord) =>
      new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();

    marketplaceUserRecs.sort(byNewest);
    customUserRecs.sort(byNewest);
    systemUserRecs.sort(byNewest);

    return {
      marketplace: marketplaceUserRecs.map((r) => r.presetId),
      custom: customUserRecs.map((r) => r.presetId),
      system: systemUserRecs.map((r) => r.presetId),
      counts: {
        marketplace: marketplaceCounts,
        system: systemCounts,
      },
    };
  }

  public async toggleFavorite(
    userId: string,
    rawScope: unknown,
    rawPresetId: unknown,
    validators: {
      marketplaceExists: (id: string) => boolean;
      customExists: (id: string) => boolean;
      validMarketplaceIds?: ReadonlySet<string>;
      validCustomIds?: ReadonlySet<string>;
    }
  ): Promise<{
    success: boolean;
    status?: number;
    error?: string;
    isFavorite?: boolean;
    favoritesCount?: number;
    snapshot?: PresetFavoritesState;
  }> {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId) {
      return { success: false, status: 401, error: 'Войдите в аккаунт, чтобы сохранять настройки в «Избранное»' };
    }

    if (!isValidFavoriteScope(rawScope)) {
      return { success: false, status: 400, error: 'Некорректная категория шаблона для избранного' };
    }

    const presetId = normalizeFavoritePresetId(rawPresetId);
    if (!presetId) {
      return { success: false, status: 400, error: 'Некорректный идентификатор шаблона' };
    }

    const scope: PresetFavoriteScope = rawScope;

    return this.withUserLock(cleanUserId, async () => {
      const recordKey = makeRecordKey(cleanUserId, scope, presetId);
      const alreadyExists = this.records.has(recordKey);

      if (alreadyExists) {
        this.records.delete(recordKey);
        this.saveToDisk();
        if (this.usePostgres && isPostgresConfigured()) {
          await query(
            `DELETE FROM preset_favorites WHERE user_id = $1 AND scope = $2 AND preset_id = $3`,
            [cleanUserId, scope, presetId]
          ).catch((err) => {
            console.error('[PresetFavoritesService] PG delete error:', err.message);
          });
        }

        const favoritesCount =
          scope === 'marketplace' || scope === 'system'
            ? this.getFavoritesCount(scope, presetId)
            : 0;

        return {
          success: true,
          isFavorite: false,
          favoritesCount,
          snapshot: this.getFavoritesSnapshot(cleanUserId, {
            validMarketplaceIds: validators.validMarketplaceIds,
            validCustomIds: validators.validCustomIds,
          }),
        };
      }

      // Validate existence & ownership before adding a favorite
      if (scope === 'marketplace') {
        if (!validators.marketplaceExists(presetId)) {
          return { success: false, status: 404, error: 'Настройка не найдена на витрине Маркетплейса' };
        }
      } else if (scope === 'custom') {
        if (!validators.customExists(presetId)) {
          return { success: false, status: 404, error: 'Шаблон не найден в вашей коллекции' };
        }
      } else if (scope === 'system') {
        if (!SYSTEM_PRESET_IDS.has(presetId)) {
          return { success: false, status: 404, error: 'Базовый шаблон не найден' };
        }
      }

      // Enforce per-user cap to prevent unbounded storage abuse
      let userTotal = 0;
      for (const rec of this.records.values()) {
        if (rec.userId === cleanUserId) {
          userTotal++;
        }
      }
      if (userTotal >= MAX_FAVORITES_PER_USER) {
        return {
          success: false,
          status: 400,
          error: `Достигнут лимит избранного (${MAX_FAVORITES_PER_USER} настроек). Удалите неактуальные записи.`,
        };
      }

      const now = new Date().toISOString();
      const newRec: PresetFavoriteRecord = {
        userId: cleanUserId,
        scope,
        presetId,
        createdAt: now,
      };
      this.records.set(recordKey, newRec);
      this.saveToDisk();

      if (this.usePostgres && isPostgresConfigured()) {
        await query(
          `INSERT INTO preset_favorites (user_id, scope, preset_id, created_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id, scope, preset_id) DO NOTHING`,
          [cleanUserId, scope, presetId, now]
        ).catch((err) => {
          console.error('[PresetFavoritesService] PG insert error:', err.message);
        });
      }

      const favoritesCount =
        scope === 'marketplace' || scope === 'system'
          ? this.getFavoritesCount(scope, presetId)
          : 0;

      return {
        success: true,
        isFavorite: true,
        favoritesCount,
        snapshot: this.getFavoritesSnapshot(cleanUserId, {
          validMarketplaceIds: validators.validMarketplaceIds,
          validCustomIds: validators.validCustomIds,
        }),
      };
    });
  }

  /**
   * Removes all favorites targeting a specific marketplace preset (when unpublished)
   * or a specific user's custom preset (when deleted).
   */
  public async removeTargetFavorites(
    scope: 'marketplace' | 'custom',
    presetId: string,
    ownerUserId?: string
  ): Promise<void> {
    const cleanId = normalizeFavoritePresetId(presetId);
    if (!cleanId) return;

    let changed = false;
    for (const [key, rec] of Array.from(this.records.entries())) {
      if (rec.scope !== scope || rec.presetId !== cleanId) continue;
      if (scope === 'custom' && ownerUserId && rec.userId !== ownerUserId) continue;
      this.records.delete(key);
      changed = true;
    }

    if (changed) {
      this.saveToDisk();
    }

    if (this.usePostgres && isPostgresConfigured()) {
      if (scope === 'custom' && ownerUserId) {
        await query(
          `DELETE FROM preset_favorites WHERE scope = $1 AND preset_id = $2 AND user_id = $3`,
          [scope, cleanId, ownerUserId]
        ).catch((err) => {
          console.error('[PresetFavoritesService] PG removeTargetFavorites error:', err.message);
        });
      } else {
        await query(
          `DELETE FROM preset_favorites WHERE scope = $1 AND preset_id = $2`,
          [scope, cleanId]
        ).catch((err) => {
          console.error('[PresetFavoritesService] PG removeTargetFavorites error:', err.message);
        });
      }
    }
  }

  /**
   * Prunes any user 'custom' favorites whose preset IDs are no longer in the user's customPresets list.
   */
  public async pruneUserCustomFavorites(
    userId: string,
    validCustomIds: ReadonlySet<string>
  ): Promise<void> {
    const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!cleanUserId) return;

    const staleIds: string[] = [];
    for (const [key, rec] of Array.from(this.records.entries())) {
      if (rec.userId === cleanUserId && rec.scope === 'custom' && !validCustomIds.has(rec.presetId)) {
        this.records.delete(key);
        staleIds.push(rec.presetId);
      }
    }

    if (staleIds.length === 0) return;

    this.saveToDisk();

    if (this.usePostgres && isPostgresConfigured()) {
      await query(
        `DELETE FROM preset_favorites WHERE user_id = $1 AND scope = 'custom' AND preset_id = ANY($2::varchar[])`,
        [cleanUserId, staleIds]
      ).catch((err) => {
        console.error('[PresetFavoritesService] PG pruneUserCustomFavorites error:', err.message);
      });
    }
  }
}

export const presetFavoritesService = new PresetFavoritesService();
