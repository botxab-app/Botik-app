# -*- coding: utf-8 -*-
"""
trading_bot/candle_db.py
Единое SQL-хранилище исторических свечей (PostgreSQL + локальная SQLite-база)
для общего доступа торговых роботов, движка бэктестирования и выгрузки датасетов
под обучение нейросети.

Таблицы:
  1. market_candles — OHLCV-свечи по (ticker, class_code, timeframe, open_time).
  2. market_candle_coverage — реестр уже загруженных календарных дат MSK по
     (ticker, class_code, timeframe, msk_date), исключающий повторные запросы
     к MOEX ISS за выходные и праздничные дни.
"""

from __future__ import annotations

import os
import sqlite3
import threading
import time as time_module
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

try:
    from .common import logger
    from .candle_store import normalize_candle_time, valid_indicator_candles
    from .adapters.base import MSK_TZ
except ImportError:
    from trading_bot.common import logger
    from trading_bot.candle_store import normalize_candle_time, valid_indicator_candles
    from trading_bot.adapters.base import MSK_TZ

try:
    import psycopg2
    import psycopg2.extras
    HAS_PSYCOPG2 = True
except ImportError:
    psycopg2 = None
    HAS_PSYCOPG2 = False


DEFAULT_SQLITE_DB_PATH = os.path.join("bot_data", "market_candles.sqlite")
TODAY_COVERAGE_TTL_SECONDS = 60.0


def _iso_to_utc_dt(raw: Any) -> Optional[datetime]:
    if raw is None:
        return None
    if isinstance(raw, datetime):
        if raw.tzinfo is None:
            return raw.replace(tzinfo=timezone.utc)
        return raw.astimezone(timezone.utc)
    s = normalize_candle_time(raw)
    if not s:
        return None
    try:
        iso = s[:-1] + "+00:00" if s.endswith("Z") else s
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


class MarketCandleDatabase:
    """
    Потокобезопасный менеджер общей базы данных свечей.
    При наличии PostgreSQL (DATABASE_URL + psycopg2) использует PostgreSQL как
    единственный источник истины (без дублирующих записей и чтений в SQLite).
    При отсутствии PostgreSQL прозрачно работает с локальной SQLite-базой
    (bot_data/market_candles.sqlite) с идентичной схемой таблиц.
    """

    def __init__(
        self,
        sqlite_path: str = DEFAULT_SQLITE_DB_PATH,
        database_url: Optional[str] = None,
    ):
        self.sqlite_path = sqlite_path
        self.database_url = (database_url or os.environ.get("DATABASE_URL") or "").strip() or None
        self._lock = threading.RLock()
        self._sqlite_initialized = False
        self._pg_initialized = False
        self._pg_available: Optional[bool] = None
        self._pg_retry_after: float = 0.0

    def uses_postgres(self) -> bool:
        """
        Возвращает True, если PostgreSQL настроен и активен как основное хранилище.
        Используется загрузчиком данных для отключения дублирующих .json.gz и SQLite записей.
        """
        if self._pg_available is True:
            return True
        if not HAS_PSYCOPG2 or not self.database_url:
            return False
        if self._pg_available is False and time_module.monotonic() < self._pg_retry_after:
            return False
        conn = self._get_pg_conn()
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
            return True
        return False

    def _get_sqlite_conn(self) -> sqlite3.Connection:
        os.makedirs(os.path.dirname(os.path.abspath(self.sqlite_path)), exist_ok=True)
        conn = sqlite3.connect(self.sqlite_path, timeout=30.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        if not self._sqlite_initialized:
            self._init_sqlite_schema(conn)
            self._sqlite_initialized = True
        return conn

    @staticmethod
    def _init_sqlite_schema(conn: sqlite3.Connection) -> None:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS market_candles (
                ticker TEXT NOT NULL,
                class_code TEXT NOT NULL DEFAULT 'TQBR',
                timeframe TEXT NOT NULL,
                open_time TEXT NOT NULL,
                open_ts_ms INTEGER NOT NULL,
                open REAL NOT NULL,
                high REAL NOT NULL,
                low REAL NOT NULL,
                close REAL NOT NULL,
                volume INTEGER NOT NULL,
                updated_at TEXT NOT NULL DEFAULT (datetime('now')),
                PRIMARY KEY (ticker, class_code, timeframe, open_time)
            );

            CREATE TABLE IF NOT EXISTS market_candle_coverage (
                ticker TEXT NOT NULL,
                class_code TEXT NOT NULL DEFAULT 'TQBR',
                timeframe TEXT NOT NULL,
                msk_date TEXT NOT NULL,
                candles_count INTEGER NOT NULL DEFAULT 0,
                updated_at_ts INTEGER NOT NULL,
                PRIMARY KEY (ticker, class_code, timeframe, msk_date)
            );

            CREATE INDEX IF NOT EXISTS idx_market_candles_lookup
                ON market_candles(ticker, class_code, timeframe, open_ts_ms);

            CREATE INDEX IF NOT EXISTS idx_market_candle_coverage_lookup
                ON market_candle_coverage(ticker, class_code, timeframe, msk_date);
            """
        )
        conn.commit()

    def _get_pg_conn(self):
        if not HAS_PSYCOPG2 or not self.database_url:
            return None
        if self._pg_available is False and time_module.monotonic() < self._pg_retry_after:
            return None
        try:
            conn = psycopg2.connect(self.database_url, connect_timeout=5)
            if not self._pg_initialized:
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        CREATE TABLE IF NOT EXISTS market_candles (
                            ticker VARCHAR(32) NOT NULL,
                            class_code VARCHAR(16) NOT NULL DEFAULT 'TQBR',
                            timeframe VARCHAR(8) NOT NULL,
                            open_time TIMESTAMPTZ NOT NULL,
                            open_ts_ms BIGINT NOT NULL,
                            open NUMERIC(18, 6) NOT NULL,
                            high NUMERIC(18, 6) NOT NULL,
                            low NUMERIC(18, 6) NOT NULL,
                            close NUMERIC(18, 6) NOT NULL,
                            volume BIGINT NOT NULL,
                            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                            PRIMARY KEY (ticker, class_code, timeframe, open_time)
                        );
                        CREATE TABLE IF NOT EXISTS market_candle_coverage (
                            ticker VARCHAR(32) NOT NULL,
                            class_code VARCHAR(16) NOT NULL DEFAULT 'TQBR',
                            timeframe VARCHAR(8) NOT NULL,
                            msk_date VARCHAR(10) NOT NULL,
                            candles_count INT NOT NULL DEFAULT 0,
                            updated_at_ts BIGINT NOT NULL,
                            PRIMARY KEY (ticker, class_code, timeframe, msk_date)
                        );
                        CREATE INDEX IF NOT EXISTS idx_market_candles_lookup
                            ON market_candles(ticker, class_code, timeframe, open_ts_ms);
                        CREATE INDEX IF NOT EXISTS idx_market_candle_coverage_lookup
                            ON market_candle_coverage(ticker, class_code, timeframe, msk_date);
                        """
                    )
                conn.commit()
                self._pg_initialized = True
            self._pg_available = True
            self._pg_retry_after = 0.0
            return conn
        except Exception as e:
            self._pg_available = False
            self._pg_retry_after = time_module.monotonic() + 30.0
            logger.debug(f"[CandleDB] PostgreSQL недоступен, используем SQLite: {e}")
            return None

    def get_covered_days(
        self,
        ticker: str,
        timeframe: str,
        start_msk_date: date,
        end_msk_date: date,
        class_code: str = "TQBR",
        today_ttl_sec: float = TODAY_COVERAGE_TTL_SECONDS,
    ) -> Set[str]:
        """
        Возвращает множество дат 'YYYY-MM-DD' в диапазоне [start_msk_date, end_msk_date],
        которые уже загружены в БД (включая выходные дни с 0 свечей).
        Для сегодняшнего дня проверяет свежесть по today_ttl_sec.
        """
        clean_ticker = str(ticker or "SBER").strip().upper()
        clean_board = str(class_code or "TQBR").strip().upper()
        clean_tf = str(timeframe or "M1").strip().upper()
        start_str = start_msk_date.isoformat()
        end_str = end_msk_date.isoformat()
        today_str = datetime.now(MSK_TZ).date().isoformat()
        now_ts = int(time_module.time())

        covered: Set[str] = set()
        with self._lock:
            pg_conn = self._get_pg_conn()
            if pg_conn is not None:
                pg_ok = False
                try:
                    with pg_conn.cursor() as cur:
                        cur.execute(
                            """
                            SELECT msk_date, updated_at_ts
                            FROM market_candle_coverage
                            WHERE ticker = %s AND class_code = %s AND timeframe = %s
                              AND msk_date >= %s AND msk_date <= %s
                            """,
                            (clean_ticker, clean_board, clean_tf, start_str, end_str),
                        )
                        for msk_d, upd_ts in cur.fetchall():
                            if msk_d < today_str or (now_ts - int(upd_ts or 0)) <= today_ttl_sec:
                                covered.add(str(msk_d))
                    pg_ok = True
                except Exception as e:
                    logger.debug(f"[CandleDB] Ошибка чтения покрытия из PG: {e}")
                finally:
                    try:
                        pg_conn.close()
                    except Exception:
                        pass
                # При активном PostgreSQL всегда возвращаем его ответ (включая пустое множество),
                # не обращаясь к локальному SQLite.
                if pg_ok:
                    return covered

            try:
                conn = self._get_sqlite_conn()
                try:
                    cur = conn.execute(
                        """
                        SELECT msk_date, updated_at_ts
                        FROM market_candle_coverage
                        WHERE ticker = ? AND class_code = ? AND timeframe = ?
                          AND msk_date >= ? AND msk_date <= ?
                        """,
                        (clean_ticker, clean_board, clean_tf, start_str, end_str),
                    )
                    for row in cur.fetchall():
                        msk_d = str(row["msk_date"])
                        upd_ts = int(row["updated_at_ts"] or 0)
                        if msk_d < today_str or (now_ts - upd_ts) <= today_ttl_sec:
                            covered.add(msk_d)
                finally:
                    conn.close()
            except Exception as e:
                logger.debug(f"[CandleDB] Ошибка чтения покрытия из SQLite: {e}")

        return covered

    def compute_missing_date_spans(
        self,
        ticker: str,
        timeframe: str,
        start_msk_date: date,
        end_msk_date: date,
        class_code: str = "TQBR",
        today_ttl_sec: float = TODAY_COVERAGE_TTL_SECONDS,
        max_gap_bridge_days: int = 2,
    ) -> Tuple[List[Tuple[date, date]], int, int]:
        """
        Определяет недостающие интервалы дат [span_start, span_end] для докачки с MOEX ISS.
        Возвращает: (список_недостающих_интервалов, кол_во_дней_из_БД, кол_во_недостающих_дней).
        """
        today_msk = datetime.now(MSK_TZ).date()
        eff_end = min(end_msk_date, today_msk)
        if start_msk_date > eff_end:
            return [], 0, 0

        covered = self.get_covered_days(
            ticker=ticker,
            timeframe=timeframe,
            start_msk_date=start_msk_date,
            end_msk_date=eff_end,
            class_code=class_code,
            today_ttl_sec=today_ttl_sec,
        )

        missing_days: List[date] = []
        hits = 0
        misses = 0
        cur = start_msk_date
        while cur <= eff_end:
            if cur.isoformat() in covered:
                hits += 1
            else:
                misses += 1
                missing_days.append(cur)
            cur += timedelta(days=1)

        if not missing_days:
            return [], hits, 0

        spans: List[Tuple[date, date]] = []
        span_s = missing_days[0]
        span_e = missing_days[0]
        for d in missing_days[1:]:
            if (d - span_e).days <= max(1, max_gap_bridge_days):
                span_e = d
            else:
                spans.append((span_s, span_e))
                span_s = d
                span_e = d
        spans.append((span_s, span_e))
        return spans, hits, misses

    def save_candles_and_coverage(
        self,
        ticker: str,
        timeframe: str,
        candles: List[Dict[str, Any]],
        covered_dates: Iterable[date],
        class_code: str = "TQBR",
    ) -> int:
        """
        Сохраняет массив свечей и отмечает покрытые календарные даты MSK в БД (UPSERT).
        Возвращает количество сохранённых валидных свечей.
        """
        clean_ticker = str(ticker or "SBER").strip().upper()
        clean_board = str(class_code or "TQBR").strip().upper()
        clean_tf = str(timeframe or "M1").strip().upper()
        valid = valid_indicator_candles(candles)
        now_ts = int(time_module.time())

        candle_rows: List[Tuple[str, str, str, str, int, float, float, float, float, int]] = []
        counts_by_msk_day: Dict[str, int] = {}

        for c in valid:
            dt_utc = _iso_to_utc_dt(c.get("time"))
            if dt_utc is None:
                continue
            iso_time = dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
            ts_ms = int(dt_utc.timestamp() * 1000)
            o_val = float(c["open"])
            h_val = float(c["high"])
            l_val = float(c["low"])
            c_val = float(c["close"])
            v_val = int(float(c.get("volume", 0) or 0))
            candle_rows.append(
                (clean_ticker, clean_board, clean_tf, iso_time, ts_ms, o_val, h_val, l_val, c_val, v_val)
            )
            msk_day = dt_utc.astimezone(MSK_TZ).strftime("%Y-%m-%d")
            counts_by_msk_day[msk_day] = counts_by_msk_day.get(msk_day, 0) + 1

        coverage_rows: List[Tuple[str, str, str, str, int, int]] = []
        seen_dates: Set[str] = set()
        for d in covered_dates:
            d_str = d.isoformat() if isinstance(d, date) else str(d)[:10]
            if not d_str or d_str in seen_dates:
                continue
            seen_dates.add(d_str)
            coverage_rows.append(
                (clean_ticker, clean_board, clean_tf, d_str, counts_by_msk_day.get(d_str, 0), now_ts)
            )

        with self._lock:
            # 1. При активном PostgreSQL пишем ТОЛЬКО в PostgreSQL (единый источник истины, без SQLite dual-write)
            pg_conn = self._get_pg_conn()
            if pg_conn is not None:
                pg_written = False
                try:
                    with pg_conn.cursor() as cur:
                        pg_ext = getattr(psycopg2, "extensions", None) if psycopg2 is not None else None
                        use_execute_values = (
                            HAS_PSYCOPG2
                            and psycopg2 is not None
                            and hasattr(psycopg2, "extras")
                            and pg_ext is not None
                            and isinstance(pg_conn, pg_ext.connection)
                        )
                        if candle_rows:
                            if use_execute_values:
                                psycopg2.extras.execute_values(
                                    cur,
                                    """
                                    INSERT INTO market_candles (
                                        ticker, class_code, timeframe, open_time, open_ts_ms,
                                        open, high, low, close, volume
                                    ) VALUES %s
                                    ON CONFLICT (ticker, class_code, timeframe, open_time) DO UPDATE SET
                                        open_ts_ms = EXCLUDED.open_ts_ms,
                                        open = EXCLUDED.open,
                                        high = EXCLUDED.high,
                                        low = EXCLUDED.low,
                                        close = EXCLUDED.close,
                                        volume = EXCLUDED.volume,
                                        updated_at = NOW()
                                    """,
                                    candle_rows,
                                )
                            else:
                                cur.executemany(
                                    """
                                    INSERT INTO market_candles (
                                        ticker, class_code, timeframe, open_time, open_ts_ms,
                                        open, high, low, close, volume
                                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                                    ON CONFLICT (ticker, class_code, timeframe, open_time) DO UPDATE SET
                                        open_ts_ms = EXCLUDED.open_ts_ms,
                                        open = EXCLUDED.open,
                                        high = EXCLUDED.high,
                                        low = EXCLUDED.low,
                                        close = EXCLUDED.close,
                                        volume = EXCLUDED.volume,
                                        updated_at = NOW()
                                    """,
                                    candle_rows,
                                )
                        if coverage_rows:
                            if use_execute_values:
                                psycopg2.extras.execute_values(
                                    cur,
                                    """
                                    INSERT INTO market_candle_coverage (
                                        ticker, class_code, timeframe, msk_date, candles_count, updated_at_ts
                                    ) VALUES %s
                                    ON CONFLICT (ticker, class_code, timeframe, msk_date) DO UPDATE SET
                                        candles_count = EXCLUDED.candles_count,
                                        updated_at_ts = EXCLUDED.updated_at_ts
                                    """,
                                    coverage_rows,
                                )
                            else:
                                cur.executemany(
                                    """
                                    INSERT INTO market_candle_coverage (
                                        ticker, class_code, timeframe, msk_date, candles_count, updated_at_ts
                                    ) VALUES (%s, %s, %s, %s, %s, %s)
                                    ON CONFLICT (ticker, class_code, timeframe, msk_date) DO UPDATE SET
                                        candles_count = EXCLUDED.candles_count,
                                        updated_at_ts = EXCLUDED.updated_at_ts
                                    """,
                                    coverage_rows,
                                )
                    pg_conn.commit()
                    pg_written = True
                except Exception as e:
                    logger.debug(f"[CandleDB] Ошибка записи свечей в PostgreSQL: {e}")
                finally:
                    try:
                        pg_conn.close()
                    except Exception:
                        pass

                if pg_written:
                    return len(candle_rows)

            # 2. Fallback: локальная SQLite база (только если PostgreSQL не настроен или недоступен)
            try:
                conn = self._get_sqlite_conn()
                try:
                    with conn:
                        if candle_rows:
                            conn.executemany(
                                """
                                INSERT INTO market_candles (
                                    ticker, class_code, timeframe, open_time, open_ts_ms,
                                    open, high, low, close, volume, updated_at
                                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
                                ON CONFLICT(ticker, class_code, timeframe, open_time) DO UPDATE SET
                                    open_ts_ms = excluded.open_ts_ms,
                                    open = excluded.open,
                                    high = excluded.high,
                                    low = excluded.low,
                                    close = excluded.close,
                                    volume = excluded.volume,
                                    updated_at = datetime('now')
                                """,
                                candle_rows,
                            )
                        if coverage_rows:
                            conn.executemany(
                                """
                                INSERT INTO market_candle_coverage (
                                    ticker, class_code, timeframe, msk_date, candles_count, updated_at_ts
                                ) VALUES (?, ?, ?, ?, ?, ?)
                                ON CONFLICT(ticker, class_code, timeframe, msk_date) DO UPDATE SET
                                    candles_count = excluded.candles_count,
                                    updated_at_ts = excluded.updated_at_ts
                                """,
                                coverage_rows,
                            )
                finally:
                    conn.close()
            except Exception as e:
                logger.debug(f"[CandleDB] Ошибка записи свечей в SQLite: {e}")

        return len(candle_rows)

    def load_candles_range(
        self,
        ticker: str,
        timeframe: str,
        start_dt_utc: datetime,
        end_dt_utc: datetime,
        class_code: str = "TQBR",
    ) -> List[Dict[str, Any]]:
        """
        Выбирает свечи из БД по (ticker, class_code, timeframe) в интервале [start_dt_utc, end_dt_utc]
        в строгом хронологическом порядке (ORDER BY open_ts_ms ASC).
        """
        clean_ticker = str(ticker or "SBER").strip().upper()
        clean_board = str(class_code or "TQBR").strip().upper()
        clean_tf = str(timeframe or "M1").strip().upper()

        # Для дневных свечей D MOEX ISS хранит open_time как 00:00:00 MSK (т.е. 21:00:00 UTC предыдущего дня),
        # поэтому для D расширяем левую границу поиска по open_ts_ms до начала московских суток start_dt_utc
        if clean_tf in ("D", "1D", "D1"):
            s_msk = start_dt_utc.astimezone(MSK_TZ).replace(hour=0, minute=0, second=0, microsecond=0)
            start_ms = int(s_msk.astimezone(timezone.utc).timestamp() * 1000)
        else:
            start_ms = int(start_dt_utc.timestamp() * 1000)
        end_ms = int(end_dt_utc.timestamp() * 1000)

        out: List[Dict[str, Any]] = []
        with self._lock:
            pg_conn = self._get_pg_conn()
            if pg_conn is not None:
                pg_ok = False
                try:
                    with pg_conn.cursor() as cur:
                        cur.execute(
                            """
                            SELECT open_ts_ms, open, high, low, close, volume
                            FROM market_candles
                            WHERE ticker = %s AND class_code = %s AND timeframe = %s
                              AND open_ts_ms >= %s AND open_ts_ms <= %s
                            ORDER BY open_ts_ms ASC
                            """,
                            (clean_ticker, clean_board, clean_tf, start_ms, end_ms),
                        )
                        for ts_ms, o_v, h_v, l_v, c_v, v_v in cur.fetchall():
                            dt_u = datetime.fromtimestamp(int(ts_ms) / 1000.0, tz=timezone.utc)
                            out.append(
                                {
                                    "time": dt_u.strftime("%Y-%m-%dT%H:%M:%SZ"),
                                    "open": float(o_v),
                                    "high": float(h_v),
                                    "low": float(l_v),
                                    "close": float(c_v),
                                    "volume": int(v_v),
                                }
                            )
                    pg_ok = True
                except Exception as e:
                    logger.debug(f"[CandleDB] Ошибка чтения свечей из PG: {e}")
                finally:
                    try:
                        pg_conn.close()
                    except Exception:
                        pass
                # При активном PostgreSQL возвращаем результат напрямую без fallback в SQLite
                if pg_ok:
                    return out

            try:
                conn = self._get_sqlite_conn()
                try:
                    cur = conn.execute(
                        """
                        SELECT open_time, open_ts_ms, open, high, low, close, volume
                        FROM market_candles
                        WHERE ticker = ? AND class_code = ? AND timeframe = ?
                          AND open_ts_ms >= ? AND open_ts_ms <= ?
                        ORDER BY open_ts_ms ASC
                        """,
                        (clean_ticker, clean_board, clean_tf, start_ms, end_ms),
                    )
                    for row in cur.fetchall():
                        out.append(
                            {
                                "time": str(row["open_time"]),
                                "open": float(row["open"]),
                                "high": float(row["high"]),
                                "low": float(row["low"]),
                                "close": float(row["close"]),
                                "volume": int(row["volume"]),
                            }
                        )
                finally:
                    conn.close()
            except Exception as e:
                logger.debug(f"[CandleDB] Ошибка чтения свечей из SQLite: {e}")

        return out

    def export_dataset_for_ml(
        self,
        ticker: str,
        timeframe: str = "H1",
        start_dt_utc: Optional[datetime] = None,
        end_dt_utc: Optional[datetime] = None,
        class_code: str = "TQBR",
    ) -> List[Dict[str, Any]]:
        """
        Выгружает очищенный хронологический ряд свечей из общей БД для обучения нейросети.
        """
        s_dt = start_dt_utc or datetime(2015, 1, 1, 0, 0, 0, tzinfo=timezone.utc)
        e_dt = end_dt_utc or datetime.now(timezone.utc)
        return self.load_candles_range(
            ticker=ticker,
            timeframe=timeframe,
            start_dt_utc=s_dt,
            end_dt_utc=e_dt,
            class_code=class_code,
        )


# Глобальный синглтон БД свечей
candle_db = MarketCandleDatabase()
