import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BacktestStore } from '../src/server/backtestStore';
import { BacktestHttpError } from '../src/server/backtestService';

function makeSampleReport() {
  return {
    ok: true,
    strategy: 'multik',
    mode: 'tf_closed',
    broker_profile: 'bcs',
    elapsed_ms: 150,
    summary: {
      net_profit_pct: 5.4,
      max_drawdown_pct: 1.2,
      win_rate_pct: 62.5,
      total_trades: 8,
    },
    dataset: {
      ticker: 'SBER',
      timeframe: 'H1',
      start_utc: '2026-01-01T07:00:00Z',
      end_utc: '2026-01-20T15:00:00Z',
    },
    equity_curve: [
      { time: '2026-01-01T07:00:00Z', equity: 100000 },
      { time: '2026-01-20T15:00:00Z', equity: 105400 },
    ],
    candles: [
      {
        time: '2026-01-01T07:00:00Z',
        open: 300,
        high: 305,
        low: 299,
        close: 304,
        volume: 1000,
        fast_ma: 301.5,
        slow_ma: 300.2,
        rsi: 55.1,
      },
    ],
    fills: [],
  };
}

function createFakePgHarness() {
  const rowsById = new Map<string, Record<string, any>>();
  const queriesLog: Array<{ sql: string; params: any[] }> = [];

  async function queryFn<T = any>(text: string, params: any[] = []): Promise<{ rows: T[] }> {
    const sql = text.replace(/\s+/g, ' ').trim();
    queriesLog.push({ sql, params });

    if (/^SELECT 1 AS one FROM saved_backtests/i.test(sql)) {
      return { rows: (rowsById.size > 0 ? [{ one: 1 }] : []) as unknown as T[] };
    }

    if (/^SELECT COUNT\(\*\)::int AS cnt FROM saved_backtests WHERE user_id = \$1/i.test(sql)) {
      const cnt = Array.from(rowsById.values()).filter((r) => r.user_id === params[0]).length;
      return { rows: [{ cnt }] as unknown as T[] };
    }

    if (/^INSERT INTO saved_backtests/i.test(sql)) {
      const row = {
        id: params[0],
        share_token: params[1],
        user_id: params[2],
        author_name: params[3],
        title: params[4],
        strategy: params[5],
        mode: params[6],
        ticker: params[7],
        timeframe: params[8],
        start_date: params[9],
        end_date: params[10],
        is_public: params[11],
        include_config: params[12],
        params: JSON.parse(params[13]),
        summary: JSON.parse(params[14]),
        dataset: JSON.parse(params[15]),
        report: JSON.parse(params[16]),
        views_count: params[17],
        created_at: params[18],
        updated_at: params[19],
      };
      if (!rowsById.has(row.id)) {
        rowsById.set(row.id, row);
      }
      return { rows: [] };
    }

    if (/^SELECT .* FROM saved_backtests WHERE user_id = \$1/i.test(sql)) {
      const includeReport = /\breport\b/i.test(sql);
      const list = Array.from(rowsById.values())
        .filter((r) => r.user_id === params[0])
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .map((r) => {
          if (includeReport) return { ...r };
          const { report: _omit, ...meta } = r;
          return meta;
        });
      return { rows: list as unknown as T[] };
    }

    if (/^SELECT .* FROM saved_backtests WHERE id = \$1 AND user_id = \$2/i.test(sql)) {
      const r = rowsById.get(params[0]);
      if (!r || r.user_id !== params[1]) return { rows: [] };
      const includeReport = /\breport\b/i.test(sql);
      if (includeReport) return { rows: [{ ...r }] as unknown as T[] };
      const { report: _omit, ...meta } = r;
      return { rows: [meta] as unknown as T[] };
    }

    if (/^SELECT .* FROM saved_backtests WHERE id = \$1/i.test(sql)) {
      const r = rowsById.get(params[0]);
      if (!r) return { rows: [] };
      const includeReport = /\breport\b/i.test(sql);
      if (includeReport) return { rows: [{ ...r }] as unknown as T[] };
      const { report: _omit, ...meta } = r;
      return { rows: [meta] as unknown as T[] };
    }

    if (/^SELECT .* FROM saved_backtests WHERE share_token = \$1/i.test(sql)) {
      const r = Array.from(rowsById.values()).find((item) => item.share_token === params[0]);
      if (!r) return { rows: [] };
      return { rows: [{ ...r }] as unknown as T[] };
    }

    if (/^UPDATE saved_backtests SET title = \$1, is_public = \$2, include_config = \$3, updated_at = \$4 WHERE id = \$5/i.test(sql)) {
      const r = rowsById.get(params[4]);
      if (!r) return { rows: [] };
      r.title = params[0];
      r.is_public = params[1];
      r.include_config = params[2];
      r.updated_at = params[3];
      const { report: _omit, ...meta } = r;
      return { rows: [meta] as unknown as T[] };
    }

    if (/^UPDATE saved_backtests SET views_count = views_count \+ 1 WHERE id = \$1 RETURNING views_count/i.test(sql)) {
      const r = rowsById.get(params[0]);
      if (!r) return { rows: [] };
      r.views_count = (r.views_count || 0) + 1;
      return { rows: [{ views_count: r.views_count }] as unknown as T[] };
    }

    if (/^DELETE FROM saved_backtests WHERE id = \$1/i.test(sql)) {
      rowsById.delete(params[0]);
      return { rows: [] };
    }

    throw new Error(`Unexpected SQL in fake PG harness: ${sql}`);
  }

  return { queryFn, queriesLog, rowsById };
}

test('BacktestStore in PostgreSQL mode uses metadata-only queries, atomic views_count, zero RAM cache, and zero disk writes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-btstore-pg-'));
  const pg = createFakePgHarness();
  const store = new BacktestStore({
    stateDir: tmpDir,
    isPostgresActive: () => true,
    queryFn: pg.queryFn,
  });

  const owner: any = { id: 'u_owner', name: 'Owner', role: 'user' };
  const stranger: any = { id: 'u_stranger', name: 'Stranger', role: 'user' };
  const admin: any = { id: 'u_admin', name: 'Admin', role: 'admin' };

  try {
    // 1. Save backtest -> stored in PG, ZERO RAM cache, ZERO saved_backtests.json on disk
    const saved = await store.saveBacktest(
      {
        title: 'SBER H1 Test',
        isPublic: true,
        includeConfig: false,
        params: {
          strategy: 'multik',
          mode: 'tf_closed',
          ticker: 'SBER',
          timeframe: 'H1',
          fastPeriod: 12,
          slowPeriod: 26,
          alor_jwt_token: 'secret-must-be-stripped',
        },
        report: makeSampleReport(),
      },
      owner
    );

    assert.equal(store.getMemoryCacheSize(), 0, 'PG mode must never cache reports in Node RAM');
    assert.equal(
      fs.existsSync(path.join(tmpDir, 'saved_backtests.json')),
      false,
      'PG mode must never write saved_backtests.json'
    );
    assert.equal((saved.params as any).alor_jwt_token, undefined);

    // 2. listByUser -> metadata-only query (MUST NOT select `report` column)
    const beforeListIdx = pg.queriesLog.length;
    const list = await store.listByUser(owner.id);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, saved.id);
    assert.equal((list[0] as any).report, undefined);
    const listSql = pg.queriesLog[beforeListIdx].sql;
    assert.equal(/\breport\b/i.test(listSql), false, `listByUser SQL must not select report: ${listSql}`);

    // 3. Ownership isolation on getByIdForUser (stranger -> 403, admin -> allowed)
    await assert.rejects(
      () => store.getByIdForUser(saved.id, stranger),
      (err: any) => err instanceof BacktestHttpError && err.status === 403
    );
    const adminView = await store.getByIdForUser(saved.id, admin);
    assert.equal(adminView.id, saved.id);
    assert.equal(adminView.isOwner, false);

    // 4. updateShareSettings -> metadata-only queries (never loads or writes report)
    const beforeUpdateIdx = pg.queriesLog.length;
    await assert.rejects(
      () => store.updateShareSettings(saved.id, stranger, { title: 'Hacked' }),
      (err: any) => err instanceof BacktestHttpError && err.status === 403
    );
    const updated = await store.updateShareSettings(saved.id, owner, {
      title: 'Updated SBER Title',
      isPublic: true,
      includeConfig: false,
    });
    assert.equal(updated.title, 'Updated SBER Title');
    for (const q of pg.queriesLog.slice(beforeUpdateIdx)) {
      assert.equal(/\breport\b/i.test(q.sql), false, `updateShareSettings must not touch report: ${q.sql}`);
    }

    // 5. getSharedByToken -> atomic views_count = views_count + 1 for non-owner, strips strategy & indicators
    const beforeShareIdx = pg.queriesLog.length;
    const sharedForStranger = await store.getSharedByToken(saved.shareToken, stranger.id);
    assert.equal(sharedForStranger.viewsCount, 1);
    assert.equal(sharedForStranger.userId, '', 'non-owner must not see owner userId');
    assert.equal((sharedForStranger.params as any).fastPeriod, undefined, 'strategy params must be stripped when includeConfig=false');
    assert.equal((sharedForStranger.report.candles?.[0] as any)?.fast_ma, undefined, 'indicators must be stripped when includeConfig=false');
    const atomicUpdateRan = pg.queriesLog
      .slice(beforeShareIdx)
      .some((q) => /SET views_count = views_count \+ 1/i.test(q.sql));
    assert.equal(atomicUpdateRan, true, 'must increment views_count atomically in SQL');

    // Owner viewing own share link must NOT increment views_count and gets full config
    const sharedForOwner = await store.getSharedByToken(saved.shareToken, owner.id);
    assert.equal(sharedForOwner.viewsCount, 1);
    assert.equal((sharedForOwner.params as any).fastPeriod, 12);

    // 6. Metadata helpers for marketplace (zero report column)
    const beforeMetaIdx = pg.queriesLog.length;
    const ownedMeta = await store.getMetaIfOwned(saved.id, owner.id);
    assert.ok(ownedMeta);
    assert.equal(ownedMeta!.id, saved.id);
    assert.equal(await store.getMetaIfOwned(saved.id, stranger.id), null);
    for (const q of pg.queriesLog.slice(beforeMetaIdx)) {
      assert.equal(/\breport\b/i.test(q.sql), false);
    }

    // 7. deleteById enforces ownership & deletes from PG
    await assert.rejects(
      () => store.deleteById(saved.id, stranger),
      (err: any) => err instanceof BacktestHttpError && err.status === 403
    );
    await store.deleteById(saved.id, owner);
    assert.equal((await store.listByUser(owner.id)).length, 0);

    // Final invariant checks
    assert.equal(store.getMemoryCacheSize(), 0);
    assert.equal(fs.existsSync(path.join(tmpDir, 'saved_backtests.json')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BacktestStore falls back to local saved_backtests.json cleanly when PostgreSQL is inactive', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-btstore-local-'));
  const owner: any = { id: 'u_local', name: 'Local User', role: 'user' };

  try {
    const store1 = new BacktestStore({
      stateDir: tmpDir,
      isPostgresActive: () => false,
    });
    const saved = await store1.saveBacktest(
      {
        title: 'Local Test',
        isPublic: true,
        includeConfig: true,
        params: { strategy: 'multik', mode: 'tf_closed', ticker: 'SBER', timeframe: 'H1' },
        report: makeSampleReport(),
      },
      owner
    );
    assert.equal(fs.existsSync(path.join(tmpDir, 'saved_backtests.json')), true);

    // Reload fresh store from disk
    const store2 = new BacktestStore({
      stateDir: tmpDir,
      isPostgresActive: () => false,
    });
    const list = await store2.listByUser(owner.id);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, saved.id);

    const shared = await store2.getSharedByToken(saved.shareToken, 'u_guest');
    assert.equal(shared.viewsCount, 1);

    await store2.deleteById(saved.id, owner);
    assert.equal((await store2.listByUser(owner.id)).length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BacktestStore merges legacy saved_backtests.json into non-empty PostgreSQL via ON CONFLICT DO NOTHING and caches completion in .pg-merged', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-btstore-merge-'));
  const pg = createFakePgHarness();
  const sampleReport = makeSampleReport();

  try {
    // 1. Pre-populate PG with bt_existing (PG has newer title)
    pg.rowsById.set('bt_existing', {
      id: 'bt_existing',
      share_token: 'tok_existing',
      user_id: 'u_owner',
      author_name: 'Owner',
      title: 'PG Authoritative Title',
      strategy: 'multik',
      mode: 'tf_closed',
      ticker: 'SBER',
      timeframe: 'H1',
      start_date: '2026-01-01',
      end_date: '2026-01-20',
      is_public: false,
      include_config: false,
      params: { strategy: 'multik' },
      summary: sampleReport.summary,
      dataset: sampleReport.dataset,
      report: sampleReport,
      views_count: 5,
      created_at: '2026-01-21T10:00:00.000Z',
      updated_at: '2026-01-21T10:00:00.000Z',
    });

    // 2. Write legacy saved_backtests.json containing bt_existing (stale title) + bt_missing_1 + bt_missing_2
    const legacyPath = path.join(tmpDir, 'saved_backtests.json');
    const makeLegacyRec = (id: string, title: string, createdAt: string) => ({
      id,
      shareToken: `tok_${id}`,
      userId: 'u_owner',
      authorName: 'Owner',
      title,
      strategy: 'multik',
      mode: 'tf_closed',
      ticker: 'SBER',
      timeframe: 'H1',
      startDate: '2026-01-01',
      endDate: '2026-01-20',
      isPublic: false,
      includeConfig: false,
      params: { strategy: 'multik' },
      summary: sampleReport.summary,
      dataset: sampleReport.dataset,
      report: sampleReport,
      viewsCount: 0,
      createdAt,
      updatedAt: createdAt,
    });

    fs.writeFileSync(
      legacyPath,
      JSON.stringify([
        makeLegacyRec('bt_existing', 'Stale Legacy Title', '2026-01-19T10:00:00.000Z'),
        makeLegacyRec('bt_missing_1', 'Legacy Missing 1', '2026-01-18T10:00:00.000Z'),
        makeLegacyRec('bt_missing_2', 'Legacy Missing 2', '2026-01-17T10:00:00.000Z'),
      ]),
      'utf-8'
    );

    // 3. First BacktestStore instance in PG mode merges all missing records while keeping PG version of bt_existing
    const store1 = new BacktestStore({
      stateDir: tmpDir,
      isPostgresActive: () => true,
      queryFn: pg.queryFn,
    });
    const list1 = await store1.listByUser('u_owner');
    assert.equal(list1.length, 3);
    const byId = new Map(list1.map((r) => [r.id, r]));
    assert.equal(byId.get('bt_existing')?.title, 'PG Authoritative Title', 'ON CONFLICT DO NOTHING must preserve existing PG row');
    assert.equal(byId.get('bt_missing_1')?.title, 'Legacy Missing 1');
    assert.equal(byId.get('bt_missing_2')?.title, 'Legacy Missing 2');

    const markerPath = `${legacyPath}.pg-merged`;
    assert.equal(fs.existsSync(markerPath), true, 'successful merge must write .pg-merged marker');

    // 4. Second BacktestStore instance sees matching .pg-merged marker and skips all INSERTs
    const beforeSecondStart = pg.queriesLog.length;
    const store2 = new BacktestStore({
      stateDir: tmpDir,
      isPostgresActive: () => true,
      queryFn: pg.queryFn,
    });
    const list2 = await store2.listByUser('u_owner');
    assert.equal(list2.length, 3);
    const secondInserts = pg.queriesLog
      .slice(beforeSecondStart)
      .filter((q) => /^INSERT INTO saved_backtests/i.test(q.sql));
    assert.equal(secondInserts.length, 0, 'subsequent start with matching .pg-merged must issue zero INSERT queries');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BacktestStore retries legacy merge if any record failed to insert and only writes .pg-merged on full success', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botik-btstore-merge-retry-'));
  const pg = createFakePgHarness();
  const sampleReport = makeSampleReport();
  let shouldFailOnce = true;

  const flakyQueryFn: typeof pg.queryFn = async (text, params = []) => {
    if (/^INSERT INTO saved_backtests/i.test(text.trim()) && params[0] === 'bt_flaky' && shouldFailOnce) {
      shouldFailOnce = false;
      throw new Error('simulated transient PG error');
    }
    return pg.queryFn(text, params);
  };

  try {
    const legacyPath = path.join(tmpDir, 'saved_backtests.json');
    const markerPath = `${legacyPath}.pg-merged`;
    const makeRec = (id: string, title: string) => ({
      id,
      shareToken: `tok_${id}`,
      userId: 'u_owner',
      authorName: 'Owner',
      title,
      strategy: 'multik',
      mode: 'tf_closed',
      ticker: 'SBER',
      timeframe: 'H1',
      startDate: '2026-01-01',
      endDate: '2026-01-20',
      isPublic: false,
      includeConfig: false,
      params: { strategy: 'multik' },
      summary: sampleReport.summary,
      dataset: sampleReport.dataset,
      report: sampleReport,
      viewsCount: 0,
      createdAt: '2026-01-20T10:00:00.000Z',
      updatedAt: '2026-01-20T10:00:00.000Z',
    });

    fs.writeFileSync(
      legacyPath,
      JSON.stringify([
        makeRec('bt_flaky', 'Flaky Record'),
        makeRec('bt_ok', 'Healthy Record'),
      ]),
      'utf-8'
    );

    // 1. First store encounters transient failure on bt_flaky -> bt_ok still merges, marker NOT created
    const store1 = new BacktestStore({
      stateDir: tmpDir,
      isPostgresActive: () => true,
      queryFn: flakyQueryFn,
    });
    const list1 = await store1.listByUser('u_owner');
    assert.equal(list1.length, 1);
    assert.equal(list1[0].id, 'bt_ok');
    assert.equal(fs.existsSync(markerPath), false, 'partial failure must NOT write .pg-merged marker');

    // 2. Next store instance retries cleanly, inserts bt_flaky, and creates .pg-merged marker
    const store2 = new BacktestStore({
      stateDir: tmpDir,
      isPostgresActive: () => true,
      queryFn: flakyQueryFn,
    });
    const list2 = await store2.listByUser('u_owner');
    assert.equal(list2.length, 2);
    assert.equal(fs.existsSync(markerPath), true, 'full retry success must write .pg-merged marker');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
