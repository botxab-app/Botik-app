import os
import tempfile
import unittest
from datetime import date, datetime, timezone
from typing import Any, Dict, List, Tuple

from trading_bot.backtest_data import BacktestDataProvider
from trading_bot.candle_db import MarketCandleDatabase


class _InMemoryPgStorage:
    """Minimal in-memory PostgreSQL table emulator for market_candles and market_candle_coverage."""

    def __init__(self) -> None:
        self.candles: Dict[Tuple[str, str, str, str], Tuple[Any, ...]] = {}
        self.coverage: Dict[Tuple[str, str, str, str], Tuple[int, int]] = {}
        self.query_count = 0


class _FakePgCursor:
    def __init__(self, storage: _InMemoryPgStorage) -> None:
        self._storage = storage
        self._rows: List[Tuple[Any, ...]] = []

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def execute(self, sql: str, params: Tuple[Any, ...] = ()) -> None:
        self._storage.query_count += 1
        norm = " ".join(sql.split()).upper()
        if norm.startswith("SELECT PG_ADVISORY_LOCK") or norm.startswith("SELECT PG_ADVISORY_UNLOCK"):
            self._rows = [(True,)]
            return

        if "FROM MARKET_CANDLE_COVERAGE" in norm and norm.startswith("SELECT"):
            ticker, board, tf, start_s, end_s = params
            out = []
            for (t, b, f, d_str), (_cnt, upd_ts) in self._storage.coverage.items():
                if t == ticker and b == board and f == tf and start_s <= d_str <= end_s:
                    out.append((d_str, upd_ts))
            self._rows = sorted(out, key=lambda x: x[0])
            return

        if "FROM MARKET_CANDLES" in norm and norm.startswith("SELECT"):
            ticker, board, tf, start_ms, end_ms = params
            out = []
            for (t, b, f, _open_time), row in self._storage.candles.items():
                ts_ms = row[4]
                if t == ticker and b == board and f == tf and start_ms <= ts_ms <= end_ms:
                    out.append((ts_ms, row[5], row[6], row[7], row[8], row[9]))
            self._rows = sorted(out, key=lambda x: x[0])
            return

        raise AssertionError(f"Unexpected SQL in fake PG cursor: {sql}")

    def executemany(self, sql: str, rows: List[Tuple[Any, ...]]) -> None:
        self._storage.query_count += 1
        norm = " ".join(sql.split()).upper()
        if "INSERT INTO MARKET_CANDLES" in norm:
            for r in rows:
                key = (r[0], r[1], r[2], r[3])
                self._storage.candles[key] = r
            return
        if "INSERT INTO MARKET_CANDLE_COVERAGE" in norm:
            for r in rows:
                key = (r[0], r[1], r[2], r[3])
                self._storage.coverage[key] = (r[4], r[5])
            return
        raise AssertionError(f"Unexpected executemany SQL: {sql}")

    def fetchall(self) -> List[Tuple[Any, ...]]:
        return list(self._rows)


class _FakePgConnection:
    def __init__(self, storage: _InMemoryPgStorage) -> None:
        self._storage = storage
        self.closed = False

    def cursor(self) -> _FakePgCursor:
        return _FakePgCursor(self._storage)

    def commit(self) -> None:
        pass

    def close(self) -> None:
        self.closed = True


class _FakePgCandleDb(MarketCandleDatabase):
    """MarketCandleDatabase subclass backed by an in-memory fake PG connection."""

    def __init__(self, sqlite_path: str, storage: _InMemoryPgStorage) -> None:
        super().__init__(sqlite_path=sqlite_path, database_url="postgresql://fake/test")
        self._storage = storage
        self._pg_initialized = True
        self._pg_available = True

    def _get_pg_conn(self):
        return _FakePgConnection(self._storage)


class _FakeMoexResponse:
    def __init__(self, payload: Dict[str, Any]) -> None:
        self.status_code = 200
        self._payload = payload

    def json(self) -> Dict[str, Any]:
        return self._payload

    def raise_for_status(self) -> None:
        pass


class _FakeMoexSession:
    def __init__(self) -> None:
        self.calls = 0

    def get(self, url: str, params: Dict[str, Any] = None, timeout: Any = None):
        self.calls += 1
        return _FakeMoexResponse(
            {
                "candles": {
                    "columns": ["open", "close", "high", "low", "value", "volume", "begin", "end"],
                    "data": [
                        [300.0, 300.5, 301.0, 299.8, 50000.0, 200, "2026-01-15 10:00:00", "2026-01-15 10:00:59"],
                        [300.5, 301.2, 301.5, 300.1, 60000.0, 250, "2026-01-15 10:01:00", "2026-01-15 10:01:59"],
                    ],
                }
            }
        )


class TestCandleDbSingleSourceOfTruth(unittest.TestCase):
    def test_pg_active_disables_sqlite_and_m1_gz_dual_writes_and_empty_fallthrough(self):
        with tempfile.TemporaryDirectory(prefix="botik-pg-ssot-") as tmp_dir:
            sqlite_path = os.path.join(tmp_dir, "market_candles.sqlite")
            storage = _InMemoryPgStorage()
            db = _FakePgCandleDb(sqlite_path=sqlite_path, storage=storage)

            self.assertTrue(db.uses_postgres())

            # 1. Empty reads against active PG must NOT create or query SQLite
            covered = db.get_covered_days("SBER", "M1", date(2026, 1, 15), date(2026, 1, 15))
            self.assertEqual(covered, set())
            empty_bars = db.load_candles_range(
                "SBER",
                "M1",
                datetime(2026, 1, 15, 0, 0, tzinfo=timezone.utc),
                datetime(2026, 1, 15, 20, 59, tzinfo=timezone.utc),
            )
            self.assertEqual(empty_bars, [])
            self.assertFalse(
                os.path.exists(sqlite_path),
                "Active PostgreSQL must not create SQLite file on empty reads",
            )

            # 2. Fetch M1 candles via BacktestDataProvider -> writes ONLY to PG (no SQLite, no .json.gz)
            fake_sess = _FakeMoexSession()
            provider = BacktestDataProvider(cache_dir=tmp_dir, http_session=fake_sess, db=db)

            candles, stats = provider.fetch_timeframe_candles(
                ticker="SBER",
                timeframe="M1",
                start_dt_utc=datetime(2026, 1, 15, 0, 0, tzinfo=timezone.utc),
                end_dt_utc=datetime(2026, 1, 15, 20, 59, tzinfo=timezone.utc),
                class_code="TQBR",
                use_cache=True,
            )
            self.assertEqual(len(candles), 2)
            self.assertEqual(fake_sess.calls, 1)
            self.assertEqual(len(storage.candles), 2)
            self.assertEqual(len(storage.coverage), 1)
            self.assertFalse(
                os.path.exists(sqlite_path),
                "Active PostgreSQL must not dual-write SQLite",
            )
            self.assertFalse(
                os.path.exists(os.path.join(tmp_dir, "m1")),
                "Active PostgreSQL must not write legacy M1 .json.gz files",
            )

            # 3. Direct save_m1_day under PG active also skips .json.gz files
            provider.cache.save_m1_day("SBER", "2026-01-16", candles, class_code="TQBR")
            self.assertFalse(os.path.exists(os.path.join(tmp_dir, "m1")))
            self.assertFalse(os.path.exists(sqlite_path))

            # 4. Second fetch for the same date hits PG directly with 0 HTTP requests
            candles2, stats2 = provider.fetch_timeframe_candles(
                ticker="SBER",
                timeframe="M1",
                start_dt_utc=datetime(2026, 1, 15, 0, 0, tzinfo=timezone.utc),
                end_dt_utc=datetime(2026, 1, 15, 20, 59, tzinfo=timezone.utc),
                class_code="TQBR",
                use_cache=True,
            )
            self.assertEqual(len(candles2), 2)
            self.assertEqual(fake_sess.calls, 1, "Second fetch must be served from PG without HTTP")
            self.assertEqual(stats2["db_days_hit"], 1)
            self.assertEqual(stats2["db_days_miss"], 0)
            self.assertFalse(os.path.exists(sqlite_path))

    def test_sqlite_fallback_works_when_pg_is_not_configured(self):
        with tempfile.TemporaryDirectory(prefix="botik-sqlite-fb-") as tmp_dir:
            sqlite_path = os.path.join(tmp_dir, "market_candles.sqlite")
            db = MarketCandleDatabase(sqlite_path=sqlite_path, database_url="")
            self.assertFalse(db.uses_postgres())

            fake_sess = _FakeMoexSession()
            provider = BacktestDataProvider(cache_dir=tmp_dir, http_session=fake_sess, db=db)

            candles, _ = provider.fetch_timeframe_candles(
                ticker="SBER",
                timeframe="M1",
                start_dt_utc=datetime(2026, 1, 15, 0, 0, tzinfo=timezone.utc),
                end_dt_utc=datetime(2026, 1, 15, 20, 59, tzinfo=timezone.utc),
                class_code="TQBR",
                use_cache=True,
            )
            self.assertEqual(len(candles), 2)
            self.assertTrue(os.path.exists(sqlite_path))
            self.assertTrue(os.path.exists(os.path.join(tmp_dir, "m1", "SBER", "2026-01-15.json.gz")))

            # Second fetch hits SQLite with 0 additional HTTP requests
            candles2, stats2 = provider.fetch_timeframe_candles(
                ticker="SBER",
                timeframe="M1",
                start_dt_utc=datetime(2026, 1, 15, 0, 0, tzinfo=timezone.utc),
                end_dt_utc=datetime(2026, 1, 15, 20, 59, tzinfo=timezone.utc),
                class_code="TQBR",
                use_cache=True,
            )
            self.assertEqual(len(candles2), 2)
            self.assertEqual(fake_sess.calls, 1)
            self.assertEqual(stats2["db_days_hit"], 1)


if __name__ == "__main__":
    unittest.main()
