# -*- coding: utf-8 -*-
"""
trading_bot/backtest_data.py
Загрузчик, агрегатор и общее SQL-хранилище исторических рыночных данных для бэктеста:
  1. Свечи любого таймфрейма (M1, M5, M10, M15, M30, H1, H4, D) с приоритетным чтением из общей БД
     (PostgreSQL / SQLite `market_candles`) и умной докачкой только недостающих интервалов из MOEX ISS.
  2. Двухуровневая синхронизация «Старший ТФ + Младший ТФ» со строгим совпадением даты и времени
     первой и последней свечи обоих таймфреймов.
  3. Реальные тиковые сделки (AllTrades) из MOEX ISS trades.json / Alor Open API v2.
  4. Детерминированный генератор внутриминутных микро-тиков (для гибридного режима и fallback).
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
import gzip
import hashlib
import json
import os
import threading
import time as time_module
from dataclasses import dataclass, field, asdict
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

try:
    import fcntl
except ImportError:
    fcntl = None  # Windows fallback

try:
    from .http_client import requests
    from .common import logger
    from .candle_store import normalize_candle_time, valid_indicator_candles
    from .candle_db import MarketCandleDatabase, DEFAULT_SQLITE_DB_PATH
    from .adapters.base import (
        MSK_TZ,
        TickerInfo,
        adjust_price_to_step_decimal,
        is_futures_class_code,
    )
except ImportError:
    from trading_bot.http_client import requests
    from trading_bot.common import logger
    from trading_bot.candle_store import normalize_candle_time, valid_indicator_candles
    from trading_bot.candle_db import MarketCandleDatabase, DEFAULT_SQLITE_DB_PATH
    from trading_bot.adapters.base import (
        MSK_TZ,
        TickerInfo,
        adjust_price_to_step_decimal,
        is_futures_class_code,
    )


TIMEFRAME_TO_MINUTES: Dict[str, int] = {
    "M1": 1,
    "1M": 1,
    "M5": 5,
    "5M": 5,
    "M10": 10,
    "10M": 10,
    "M15": 15,
    "15M": 15,
    "M30": 30,
    "30M": 30,
    "H1": 60,
    "1H": 60,
    "H4": 240,
    "4H": 240,
    "D": 1440,
    "1D": 1440,
    "D1": 1440,
    "W": 10080,
    "1W": 10080,
    "W1": 10080,
}

# Таблица выбора младшего таймфрейма для проверки внутрисвечных событий (Breakeven / Adverse Exit)
MAIN_TO_SUB_TIMEFRAME: Dict[str, Tuple[str, int]] = {
    "W": ("D", 1440),
    "D": ("H1", 60),
    "H4": ("H1", 60),
    "H1": ("M10", 10),
    "M30": ("M10", 10),
    "M15": ("M1", 1),
    "M10": ("M1", 1),
    "M5": ("M1", 1),
    "M1": ("M1", 1),
}

# Нативные интервалы свечей MOEX ISS: 1 (M1), 10 (M10), 60 (H1), 24 (D), 7 (W)
TIMEFRAME_TO_MOEX_SOURCE: Dict[str, Tuple[str, int, int]] = {
    # canon_tf -> (source_canon_tf, moex_iss_interval, chunk_calendar_days)
    "M1": ("M1", 1, 14),
    "M5": ("M1", 1, 14),
    "M10": ("M10", 10, 90),
    "M15": ("M1", 1, 14),
    "M30": ("M10", 10, 90),
    "H1": ("H1", 60, 180),
    "H4": ("H1", 60, 180),
    "D": ("D", 24, 365),
    "W": ("W", 7, 2920),
}

DEFAULT_CACHE_DIR = os.path.join("bot_data", "backtest_cache")
TODAY_CACHE_TTL_SECONDS = 60.0
META_CACHE_TTL_SECONDS = 86400.0


def resolve_timeframe_minutes(timeframe: str | int) -> Tuple[str, int]:
    """Нормализует строковый или числовой таймфрейм к паре (canonical_tf, minutes)."""
    if isinstance(timeframe, int) or (isinstance(timeframe, str) and timeframe.strip().isdigit()):
        mins = max(1, int(timeframe))
        reverse = {1: "M1", 5: "M5", 10: "M10", 15: "M15", 30: "M30", 60: "H1", 240: "H4", 1440: "D", 10080: "W"}
        return reverse.get(mins, f"M{mins}"), mins
    tf = str(timeframe or "M5").strip().upper()
    if tf in TIMEFRAME_TO_MINUTES:
        mins = TIMEFRAME_TO_MINUTES[tf]
        canon = {1: "M1", 5: "M5", 10: "M10", 15: "M15", 30: "M30", 60: "H1", 240: "H4", 1440: "D", 10080: "W"}.get(mins, tf)
        return canon, mins
    return "M5", 5


def resolve_sub_timeframe(timeframe: str | int) -> Tuple[str, int]:
    """
    Возвращает младший таймфрейм (sub_tf, sub_minutes) для переданного старшего таймфрейма.
    Например: D -> ('H1', 60), H4 -> ('H1', 60), H1 -> ('M10', 10), M15 -> ('M1', 1).
    """
    canon_tf, _ = resolve_timeframe_minutes(timeframe)
    return MAIN_TO_SUB_TIMEFRAME.get(canon_tf, ("M1", 1))


def parse_utc_datetime(raw: Any) -> Optional[datetime]:
    """Парсит дату/время (ISO строку, YYYY-MM-DD или datetime) в timezone-aware UTC datetime."""
    if raw is None:
        return None
    if isinstance(raw, datetime):
        if raw.tzinfo is None:
            return raw.replace(tzinfo=MSK_TZ).astimezone(timezone.utc)
        return raw.astimezone(timezone.utc)
    if isinstance(raw, date):
        return datetime(raw.year, raw.month, raw.day, 0, 0, 0, tzinfo=MSK_TZ).astimezone(timezone.utc)

    s = str(raw).strip()
    if not s:
        return None
    if len(s) == 10 and s[4] == "-" and s[7] == "-":
        try:
            d = date.fromisoformat(s)
            return datetime(d.year, d.month, d.day, 0, 0, 0, tzinfo=MSK_TZ).astimezone(timezone.utc)
        except Exception:
            return None

    try:
        iso = s.replace(" ", "T")
        if iso.endswith("Z"):
            iso = iso[:-1] + "+00:00"
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def parse_moex_msk_datetime(raw: Any) -> Optional[datetime]:
    """Парсит дату/время MOEX ISS (по умолчанию MSK UTC+3) в timezone-aware UTC datetime."""
    if not raw:
        return None
    s = str(raw).strip()
    if not s:
        return None
    try:
        iso = s.replace(" ", "T")
        if iso.endswith("Z"):
            dt = datetime.fromisoformat(iso[:-1] + "+00:00")
            return dt.astimezone(timezone.utc)
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=MSK_TZ)
        return dt.astimezone(timezone.utc)
    except Exception:
        pass
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            dt = datetime.strptime(s[:19], fmt).replace(tzinfo=MSK_TZ)
            return dt.astimezone(timezone.utc)
        except Exception:
            continue
    return None


def bucket_dt_utc(dt_utc: datetime, interval_minutes: int) -> datetime:
    """Выравнивает UTC datetime к началу свечного интервала (совпадает с MABot/PaperAdapter)."""
    if dt_utc.tzinfo is None:
        dt_utc = dt_utc.replace(tzinfo=timezone.utc)
    else:
        dt_utc = dt_utc.astimezone(timezone.utc)

    mins = max(1, int(interval_minutes or 1))
    if mins >= 10080:
        msk_dt = dt_utc.astimezone(MSK_TZ)
        monday_msk = (msk_dt - timedelta(days=msk_dt.weekday())).replace(
            hour=0, minute=0, second=0, microsecond=0
        )
        return monday_msk.astimezone(timezone.utc)
    if mins >= 1440:
        msk_dt = dt_utc.astimezone(MSK_TZ)
        msk_day_start = msk_dt.replace(hour=0, minute=0, second=0, microsecond=0)
        return msk_day_start.astimezone(timezone.utc)
    if mins >= 60:
        bucket_hours = max(1, mins // 60)
        h = (dt_utc.hour // bucket_hours) * bucket_hours
        return dt_utc.replace(hour=h, minute=0, second=0, microsecond=0)
    m = (dt_utc.minute // mins) * mins
    return dt_utc.replace(minute=m, second=0, microsecond=0)


def aggregate_candles(candles: List[Dict[str, Any]], target_minutes: int) -> List[Dict[str, Any]]:
    """
    Агрегирует список свечей (например, M1 или H1) в целевой таймфрейм в UTC с сохранением хронологии.
    """
    if not candles:
        return []
    mins = max(1, int(target_minutes or 1))
    valid = valid_indicator_candles(candles)
    if mins == 1:
        return valid

    buckets: Dict[datetime, Dict[str, Any]] = {}
    for c in valid:
        dt_utc = parse_utc_datetime(c.get("time") or c.get("datetime_start") or c.get("timestamp"))
        if dt_utc is None:
            continue
        b_dt = bucket_dt_utc(dt_utc, mins)
        o_v = float(c["open"])
        h_v = float(c["high"])
        l_v = float(c["low"])
        c_v = float(c["close"])
        v_v = int(float(c.get("volume", 0) or 0))

        existing = buckets.get(b_dt)
        if existing is None:
            buckets[b_dt] = {
                "time": b_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "open": o_v,
                "high": h_v,
                "low": l_v,
                "close": c_v,
                "volume": v_v,
            }
        else:
            if h_v > existing["high"]:
                existing["high"] = h_v
            if l_v < existing["low"]:
                existing["low"] = l_v
            existing["close"] = c_v
            existing["volume"] += v_v

    return [buckets[k] for k in sorted(buckets.keys())]


def align_main_and_sub_candles(
    main_candles: List[Dict[str, Any]],
    sub_candles: List[Dict[str, Any]],
    main_minutes: int,
    sub_minutes: int,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], Dict[str, List[Dict[str, Any]]]]:
    """
    Синхронизирует ряды свечей старшего (main_candles) и младшего (sub_candles) таймфреймов так, чтобы:
      1. Дата и время начала первой свечи старшего ТФ строго совпадали с первой свечой младшего ТФ
         (aligned_main[0]['time'] == aligned_sub[0]['time']).
      2. Границы окончания последней свечи старшего и младшего ТФ совпадали.
      3. Каждой свече старшего ТФ был сопоставлен точный упорядоченный список входящих в неё свечей
         младшего ТФ (sub_by_main_time[main_bar['time']]).
    """
    valid_main = valid_indicator_candles(main_candles)
    valid_sub = valid_indicator_candles(sub_candles)

    if not valid_main and not valid_sub:
        return [], [], {}

    # Если младший ТФ совпадает со старшим (например, M1 -> M1) или один из списков пуст
    if not valid_sub or main_minutes <= sub_minutes:
        by_time = {str(c["time"]): [dict(c)] for c in valid_main}
        return valid_main, [dict(c) for c in valid_main], by_time

    if not valid_main:
        valid_main = aggregate_candles(valid_sub, main_minutes)

    def _bucket_key(c_dict: Dict[str, Any]) -> Optional[datetime]:
        dt_u = parse_utc_datetime(c_dict.get("time"))
        if dt_u is None:
            return None
        return bucket_dt_utc(dt_u, main_minutes)

    sub_by_bucket: Dict[datetime, List[Dict[str, Any]]] = {}
    for sc in valid_sub:
        bk = _bucket_key(sc)
        if bk is not None:
            sub_by_bucket.setdefault(bk, []).append(dict(sc))

    main_by_bucket: Dict[datetime, Dict[str, Any]] = {}
    for mc in valid_main:
        bk = _bucket_key(mc)
        if bk is not None:
            main_by_bucket[bk] = dict(mc)

    # Если в младшем ТФ есть бары для корзин, которых не оказалось в main_by_bucket — достраиваем агрегацией
    for bk, s_list in sub_by_bucket.items():
        if bk not in main_by_bucket and s_list:
            agg_one = aggregate_candles(s_list, main_minutes)
            if agg_one:
                main_by_bucket[bk] = agg_one[0]

    common_buckets = sorted(bk for bk in main_by_bucket.keys() if bk in sub_by_bucket and sub_by_bucket[bk])
    if not common_buckets:
        by_time = {str(c["time"]): [dict(c)] for c in valid_main}
        return valid_main, [dict(c) for c in valid_main], by_time

    aligned_main: List[Dict[str, Any]] = []
    aligned_sub: List[Dict[str, Any]] = []
    sub_by_main_time: Dict[str, List[Dict[str, Any]]] = {}

    for bk in common_buckets:
        m_bar = dict(main_by_bucket[bk])
        s_bars = sub_by_bucket[bk]
        first_sub_time = str(s_bars[0]["time"])
        last_sub_time = str(s_bars[-1]["time"])

        # Синхронизируем временную метку открытия старшей свечи с первой младшей свечой этой корзины
        m_bar["time"] = first_sub_time
        m_bar["close_time"] = last_sub_time
        m_bar["high"] = max(float(m_bar["high"]), max(float(s["high"]) for s in s_bars))
        m_bar["low"] = min(float(m_bar["low"]), min(float(s["low"]) for s in s_bars))

        aligned_main.append(m_bar)
        aligned_sub.extend(s_bars)
        sub_by_main_time[first_sub_time] = s_bars

    return aligned_main, aligned_sub, sub_by_main_time


@dataclass
class BacktestTick:
    """Отдельная биржевая или синтетическая сделка (тик) для пошагового бэктеста."""
    ts_ms: int
    time: str
    price: float
    quantity: int  # в акциях (штуках)
    side: str = "UNKNOWN"  # BUY | SELL | UNKNOWN
    trade_id: str = ""
    is_synthetic: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return {
            "ts_ms": self.ts_ms,
            "time": self.time,
            "price": self.price,
            "quantity": self.quantity,
            "side": self.side,
            "trade_id": self.trade_id,
            "is_synthetic": self.is_synthetic,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "BacktestTick":
        return cls(
            ts_ms=int(d.get("ts_ms") or 0),
            time=str(d.get("time") or ""),
            price=float(d.get("price") or 0.0),
            quantity=max(1, int(d.get("quantity") or 1)),
            side=str(d.get("side") or "UNKNOWN").upper(),
            trade_id=str(d.get("trade_id") or ""),
            is_synthetic=bool(d.get("is_synthetic", False)),
        )


@dataclass
class HistoricalDataset:
    """Подготовленный набор данных для прогона бэктеста по 1..4 режимам."""
    ticker: str
    ticker_info: TickerInfo
    timeframe: str
    interval_minutes: int
    start_dt_utc: datetime
    end_dt_utc: datetime
    warmup_m1_candles: List[Dict[str, Any]] = field(default_factory=list)
    m1_candles: List[Dict[str, Any]] = field(default_factory=list)
    warmup_tf_candles: List[Dict[str, Any]] = field(default_factory=list)
    tf_candles: List[Dict[str, Any]] = field(default_factory=list)
    sub_timeframe: str = "M1"
    sub_interval_minutes: int = 1
    sub_tf_candles: List[Dict[str, Any]] = field(default_factory=list)
    sub_candles_by_main_time: Dict[str, List[Dict[str, Any]]] = field(default_factory=dict)
    ticks: List[BacktestTick] = field(default_factory=list)
    ticks_source: str = "none"  # moex_iss_trades | alor_history | synthetic_from_m1 | mixed | sub_tf_closed | none
    cache_hits: Dict[str, Any] = field(default_factory=dict)

    def summary(self) -> Dict[str, Any]:
        real_ticks = sum(1 for t in self.ticks if not t.is_synthetic)
        synth_ticks = len(self.ticks) - real_ticks
        first_main_time = self.tf_candles[0].get("time") if self.tf_candles else None
        last_main_time = (
            (self.tf_candles[-1].get("close_time") or self.tf_candles[-1].get("time"))
            if self.tf_candles
            else None
        )
        first_sub_time = self.sub_tf_candles[0].get("time") if self.sub_tf_candles else None
        last_sub_time = self.sub_tf_candles[-1].get("time") if self.sub_tf_candles else None
        is_fut = bool(self.ticker_info.is_futures)
        summary_dict: Dict[str, Any] = {
            "ticker": self.ticker,
            "class_code": self.ticker_info.class_code,
            "is_futures": is_fut,
            "timeframe": self.timeframe,
            "interval_minutes": self.interval_minutes,
            "sub_timeframe": self.sub_timeframe,
            "sub_interval_minutes": self.sub_interval_minutes,
            "start_utc": self.start_dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "end_utc": self.end_dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "first_main_candle_time": first_main_time,
            "last_main_candle_time": last_main_time,
            "first_sub_candle_time": first_sub_time,
            "last_sub_candle_time": last_sub_time,
            "warmup_m1_count": len(self.warmup_m1_candles),
            "m1_count": len(self.m1_candles),
            "warmup_tf_count": len(self.warmup_tf_candles),
            "tf_count": len(self.tf_candles),
            "sub_tf_count": len(self.sub_tf_candles),
            "ticks_count": len(self.ticks),
            "real_ticks_count": real_ticks,
            "synthetic_ticks_count": synth_ticks,
            "ticks_source": self.ticks_source,
            "lot_size": self.ticker_info.lot_size,
            "price_step": self.ticker_info.price_step,
            "price_scale": self.ticker_info.price_scale,
            "cache_hits": self.cache_hits,
        }
        if is_fut:
            summary_dict["step_price"] = self.ticker_info.step_price
            summary_dict["initial_margin_buy"] = self.ticker_info.initial_margin_buy
            summary_dict["initial_margin_sell"] = self.ticker_info.initial_margin_sell
            summary_dict["expiration_date"] = self.ticker_info.expiration_date
            summary_dict["basic_asset"] = self.ticker_info.basic_asset
        return summary_dict


def synthesize_ticks_from_m1(
    m1_candles: List[Dict[str, Any]],
    lot_size: int = 1,
    price_step: float = 0.01,
    price_scale: int = 2,
    points_per_candle: int = 4,
) -> List[BacktestTick]:
    """
    Детерминированно разворачивает каждую минутную свечу M1 в поток внутриминутных микро-тиков.
    Траектория внутри бара исключает look-ahead bias:
      - Бычья свеча (close >= open): Open -> Low -> High -> Close
      - Медвежья свеча (close < open): Open -> High -> Low -> Close
    """
    if not m1_candles:
        return []

    lot = max(1, int(lot_size or 1))
    step = float(price_step or 0.01)
    scale = max(0, int(price_scale if price_scale is not None else 2))
    sub_steps = max(4, min(12, int(points_per_candle or 4)))

    ticks: List[BacktestTick] = []
    for idx, c in enumerate(m1_candles):
        dt_utc = parse_utc_datetime(c.get("time"))
        if dt_utc is None:
            continue
        base_ms = int(dt_utc.timestamp() * 1000)
        o_p = adjust_price_to_step_decimal(float(c["open"]), step, scale)
        h_p = adjust_price_to_step_decimal(float(c["high"]), step, scale)
        l_p = adjust_price_to_step_decimal(float(c["low"]), step, scale)
        c_p = adjust_price_to_step_decimal(float(c["close"]), step, scale)
        vol = max(lot, int(float(c.get("volume", 0) or 0)))

        if c_p >= o_p:
            waypoints = [o_p, l_p, h_p, c_p]
        else:
            waypoints = [o_p, h_p, l_p, c_p]

        if sub_steps >= 8:
            expanded: List[float] = []
            for w_i in range(len(waypoints) - 1):
                p0 = waypoints[w_i]
                p1 = waypoints[w_i + 1]
                mid = adjust_price_to_step_decimal((p0 + p1) / 2.0, step, scale)
                expanded.append(p0)
                if mid != p0 and mid != p1:
                    expanded.append(mid)
            expanded.append(waypoints[-1])
            prices = expanded
        else:
            prices = waypoints

        n_pts = len(prices)
        total_lots = max(n_pts, vol // lot) if vol >= lot * n_pts else n_pts
        base_lots = total_lots // n_pts
        rem_lots = total_lots % n_pts

        for p_i, p_val in enumerate(prices):
            if p_val <= 0:
                continue
            offset_ms = min(59_000, int((p_i * 58_000) / max(1, n_pts - 1)))
            tick_ms = base_ms + offset_ms
            tick_dt = datetime.fromtimestamp(tick_ms / 1000.0, tz=timezone.utc)
            pts_lots = base_lots + (1 if p_i < rem_lots else 0)
            qty_shares = max(1, pts_lots * lot)
            if p_i == 0:
                side = "BUY" if c_p >= o_p else "SELL"
            else:
                prev_p = prices[p_i - 1]
                side = "BUY" if p_val >= prev_p else "SELL"

            ticks.append(
                BacktestTick(
                    ts_ms=tick_ms,
                    time=tick_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    price=p_val,
                    quantity=qty_shares,
                    side=side,
                    trade_id=f"syn_{idx}_{p_i}",
                    is_synthetic=True,
                )
            )

    return ticks


class BacktestDataCache:
    """
    Потокобезопасный локальный дисковый кэш метаданных тикеров и тиковых сделок (по датам в MSK),
    совмещённый с общей SQL-базой свечей MarketCandleDatabase.
    """

    def __init__(self, cache_dir: str = DEFAULT_CACHE_DIR, db: Optional[MarketCandleDatabase] = None):
        self.cache_dir = cache_dir
        self._lock = threading.RLock()
        sqlite_path = (
            os.path.join(cache_dir, "market_candles.sqlite")
            if cache_dir != DEFAULT_CACHE_DIR
            else DEFAULT_SQLITE_DB_PATH
        )
        self.db = db if db is not None else MarketCandleDatabase(sqlite_path=sqlite_path)

    @staticmethod
    def _ticker_cache_key(ticker: str, class_code: str = "TQBR") -> str:
        clean = ticker.strip().upper()
        if is_futures_class_code(class_code):
            return f"{clean}__SPBFUT"
        return clean

    def _m1_path(self, ticker: str, msk_day: str, class_code: str = "TQBR") -> str:
        return os.path.join(self.cache_dir, "m1", self._ticker_cache_key(ticker, class_code), f"{msk_day}.json.gz")

    def _ticks_path(self, ticker: str, msk_day: str, class_code: str = "TQBR") -> str:
        return os.path.join(self.cache_dir, "ticks", self._ticker_cache_key(ticker, class_code), f"{msk_day}.jsonl.gz")

    def _meta_path(self, ticker: str, class_code: str = "TQBR") -> str:
        return os.path.join(self.cache_dir, "meta", f"{self._ticker_cache_key(ticker, class_code)}.json")

    @staticmethod
    def _is_fresh_for_day(path: str, msk_day: str, today_ttl: float = TODAY_CACHE_TTL_SECONDS) -> bool:
        if not os.path.exists(path):
            return False
        today_msk = datetime.now(MSK_TZ).strftime("%Y-%m-%d")
        if msk_day < today_msk:
            return True
        try:
            age = time_module.time() - os.path.getmtime(path)
            return age <= today_ttl
        except OSError:
            return False

    def load_ticker_info(self, ticker: str, class_code: str = "TQBR") -> Optional[TickerInfo]:
        path = self._meta_path(ticker, class_code=class_code)
        with self._lock:
            if not os.path.exists(path):
                return None
            try:
                if (time_module.time() - os.path.getmtime(path)) > META_CACHE_TTL_SECONDS:
                    return None
                with open(path, "r", encoding="utf-8") as f:
                    d = json.load(f)
                cached_cc = str(d.get("class_code") or class_code or "TQBR")
                if is_futures_class_code(class_code) and not is_futures_class_code(cached_cc):
                    return None
                return TickerInfo(
                    ticker=str(d.get("ticker") or ticker.upper()),
                    lot_size=int(d.get("lot_size") or 1),
                    price_step=float(d.get("price_step") or 0.01),
                    price_scale=int(d.get("price_scale") if d.get("price_scale") is not None else 2),
                    can_short=bool(d.get("can_short", True)),
                    class_code=cached_cc,
                    settle_code=str(d.get("settle_code") or ("T0" if is_futures_class_code(cached_cc) else "T1")),
                    name=str(d.get("name") or ticker.upper()),
                    currency=str(d.get("currency") or "RUB"),
                    step_price=float(d["step_price"]) if d.get("step_price") is not None else None,
                    initial_margin_buy=float(d["initial_margin_buy"]) if d.get("initial_margin_buy") is not None else None,
                    initial_margin_sell=float(d["initial_margin_sell"]) if d.get("initial_margin_sell") is not None else None,
                    expiration_date=str(d["expiration_date"]) if d.get("expiration_date") else None,
                    basic_asset=str(d["basic_asset"]) if d.get("basic_asset") else None,
                )
            except Exception:
                return None

    def save_ticker_info(self, info: TickerInfo) -> None:
        path = self._meta_path(info.ticker, class_code=info.class_code)
        with self._lock:
            try:
                os.makedirs(os.path.dirname(path), exist_ok=True)
                tmp = f"{path}.{os.getpid()}.tmp"
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump(asdict(info), f, ensure_ascii=False, indent=2)
                os.replace(tmp, path)
            except Exception as e:
                logger.debug(f"[BacktestCache] Не удалось сохранить meta {info.ticker}: {e}")

    def load_m1_day(self, ticker: str, msk_day: str, ignore_ttl: bool = False, class_code: str = "TQBR") -> Optional[List[Dict[str, Any]]]:
        path = self._m1_path(ticker, msk_day, class_code=class_code)
        with self._lock:
            if os.path.exists(path):
                if ignore_ttl or self._is_fresh_for_day(path, msk_day):
                    try:
                        with gzip.open(path, "rt", encoding="utf-8") as f:
                            data = json.load(f)
                        if isinstance(data, list):
                            return data
                    except Exception:
                        pass
        return None

    def save_m1_day(
        self,
        ticker: str,
        msk_day: str,
        candles: List[Dict[str, Any]],
        class_code: str = "TQBR",
        write_db: bool = True,
    ) -> None:
        board = "SPBFUT" if is_futures_class_code(class_code) else (str(class_code or "TQBR").strip().upper() or "TQBR")
        pg_active = hasattr(self.db, "uses_postgres") and self.db.uses_postgres()

        # При активном PostgreSQL отключаем дублирующую запись дневных .json.gz файлов на диск
        if not pg_active:
            path = self._m1_path(ticker, msk_day, class_code=board)
            with self._lock:
                try:
                    os.makedirs(os.path.dirname(path), exist_ok=True)
                    tmp = f"{path}.{os.getpid()}.tmp"
                    with gzip.open(tmp, "wt", encoding="utf-8") as f:
                        json.dump(candles, f, ensure_ascii=False)
                    os.replace(tmp, path)
                except Exception as e:
                    logger.debug(f"[BacktestCache] Не удалось сохранить M1 {ticker}/{msk_day}: {e}")

        if write_db:
            try:
                d_obj = date.fromisoformat(msk_day)
                self.db.save_candles_and_coverage(
                    ticker=ticker,
                    timeframe="M1",
                    candles=candles,
                    covered_dates=[d_obj],
                    class_code=board,
                )
            except Exception:
                pass

    def load_ticks_day(self, ticker: str, msk_day: str, ignore_ttl: bool = False, class_code: str = "TQBR") -> Optional[List[BacktestTick]]:
        path = self._ticks_path(ticker, msk_day, class_code=class_code)
        with self._lock:
            if not os.path.exists(path):
                return None
            if not ignore_ttl and not self._is_fresh_for_day(path, msk_day, today_ttl=30.0):
                return None
            try:
                ticks: List[BacktestTick] = []
                with gzip.open(path, "rt", encoding="utf-8") as f:
                    for line in f:
                        line = line.strip()
                        if not line:
                            continue
                        ticks.append(BacktestTick.from_dict(json.loads(line)))
                return ticks
            except Exception:
                return None

    def save_ticks_day(self, ticker: str, msk_day: str, ticks: List[BacktestTick], class_code: str = "TQBR") -> None:
        path = self._ticks_path(ticker, msk_day, class_code=class_code)
        with self._lock:
            try:
                os.makedirs(os.path.dirname(path), exist_ok=True)
                tmp = f"{path}.{os.getpid()}.tmp"
                with gzip.open(tmp, "wt", encoding="utf-8") as f:
                    for t in ticks:
                        f.write(json.dumps(t.to_dict(), ensure_ascii=False) + "\n")
                os.replace(tmp, path)
            except Exception as e:
                logger.debug(f"[BacktestCache] Не удалось сохранить ticks {ticker}/{msk_day}: {e}")


class BacktestDataProvider:
    """
    Унифицированный провайдер исторических данных для всех режимов бэктеста:
      - mode='tf_closed'    (Упрощённый быстрый режим: закрытые свечи старшего ТФ + условный младший ТФ)
      - mode='m1_fast'      (Минутные свечи M1)
      - mode='m1_liquidity' (M1 с разворотом в микро-тики и учётом спреда/объёмов)
      - mode='ticks_real'   (Реальные сделки биржи + бесшовный fallback на микро-тики)

    Поддерживает акции (MOEX stock/shares) и срочный рынок FORTS (SPBFUT/RFUD).
    Все загруженные свечи сохраняются в общую БД (`market_candles` + `market_candle_coverage`),
    а при повторных обращениях сначала читаются из БД с докачкой только недостающих интервалов.
    """

    MOEX_BASE = "https://iss.moex.com/iss/engines/stock/markets/shares/boards"
    FORTS_BASE = "https://iss.moex.com/iss/engines/futures/markets/forts/boards/rfud"
    ALOR_BASE = "https://api.alor.ru"

    _thread_locks_guard = threading.Lock()
    _thread_locks: Dict[str, threading.Lock] = {}

    def __init__(
        self,
        cache_dir: str = DEFAULT_CACHE_DIR,
        http_session: Optional[Any] = None,
        alor_jwt_token: Optional[str] = None,
        db: Optional[MarketCandleDatabase] = None,
    ):
        self.cache = BacktestDataCache(cache_dir=cache_dir, db=db)
        self.db = self.cache.db
        self._custom_http_session = http_session is not None
        self.session = http_session if http_session is not None else requests.Session()
        self.alor_jwt_token = (alor_jwt_token or "").strip() or None

    @classmethod
    def _get_thread_lock(cls, lock_key: str) -> threading.Lock:
        with cls._thread_locks_guard:
            lk = cls._thread_locks.get(lock_key)
            if lk is None:
                if len(cls._thread_locks) > 512:
                    cls._thread_locks.clear()
                lk = threading.Lock()
                cls._thread_locks[lock_key] = lk
            return lk

    @staticmethod
    def _advisory_lock_key_int64(lock_key: str) -> int:
        digest = hashlib.sha256(lock_key.encode("utf-8")).digest()
        return int.from_bytes(digest[:8], "big", signed=True)

    @contextmanager
    def _cross_process_download_lock(self, lock_key: str):
        """
        Межпроцессная блокировка single-flight для докачки данных из MOEX ISS:
          1) Если доступен PostgreSQL — использует pg_advisory_lock(bigint).
          2) Иначе (локальный SQLite/файлы) — использует fcntl.flock по безопасному SHA-256 lock-файлу.
        Всегда дополнительно сериализует потоки внутри текущего процесса.
        """
        thread_lock = self._get_thread_lock(lock_key)
        with thread_lock:
            pg_conn = None
            adv_key = self._advisory_lock_key_int64(lock_key)
            if hasattr(self.db, "_get_pg_conn"):
                try:
                    pg_conn = self.db._get_pg_conn()
                except Exception:
                    pg_conn = None

            if pg_conn is not None:
                locked = False
                try:
                    with pg_conn.cursor() as cur:
                        cur.execute("SELECT pg_advisory_lock(%s)", (adv_key,))
                    pg_conn.commit()
                    locked = True
                except Exception as e:
                    logger.debug(f"[BacktestData] pg_advisory_lock fallback ({lock_key}): {e}")
                    try:
                        pg_conn.close()
                    except Exception:
                        pass
                    pg_conn = None

                if pg_conn is not None and locked:
                    try:
                        yield
                    finally:
                        try:
                            with pg_conn.cursor() as cur:
                                cur.execute("SELECT pg_advisory_unlock(%s)", (adv_key,))
                            pg_conn.commit()
                        except Exception:
                            pass
                        try:
                            pg_conn.close()
                        except Exception:
                            pass
                    return

            # Fallback: POSIX file lock under cache_dir/.locks/<sha256>.lock
            if fcntl is not None:
                lock_file = None
                try:
                    locks_dir = os.path.join(self.cache.cache_dir, ".locks")
                    os.makedirs(locks_dir, exist_ok=True)
                    digest_hex = hashlib.sha256(lock_key.encode("utf-8")).hexdigest()[:24]
                    lock_path = os.path.join(locks_dir, f"{digest_hex}.lock")
                    lock_file = open(lock_path, "a+", encoding="utf-8")
                    fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
                except Exception as e:
                    logger.debug(f"[BacktestData] fcntl.flock skipped ({lock_key}): {e}")
                    if lock_file is not None:
                        try:
                            lock_file.close()
                        except Exception:
                            pass
                        lock_file = None

                if lock_file is not None:
                    try:
                        yield
                    finally:
                        try:
                            fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
                        except Exception:
                            pass
                        try:
                            lock_file.close()
                        except Exception:
                            pass
                    return

            yield

    @staticmethod
    def _normalize_board_code(class_code: Optional[str]) -> str:
        raw = str(class_code or "TQBR").strip().upper() or "TQBR"
        if is_futures_class_code(raw):
            return "SPBFUT"
        return raw

    def _build_security_url(self, ticker: str, class_code: str = "TQBR", suffix: str = "") -> str:
        clean = str(ticker or "").strip().upper()
        if is_futures_class_code(class_code):
            base = f"{self.FORTS_BASE}/securities/{clean}"
        else:
            board = str(class_code or "TQBR").strip().lower() or "tqbr"
            base = f"{self.MOEX_BASE}/{board}/securities/{clean}"
        if suffix:
            return f"{base}/{suffix.lstrip('/')}"
        return f"{base}.json"

    @staticmethod
    def _infer_decimals_from_step(step: float, fallback: int = 2) -> int:
        if not step or step <= 0:
            return fallback
        s = f"{float(step):.8f}".rstrip("0")
        if "." in s:
            return len(s.split(".")[1])
        return 0

    def get_ticker_info(self, ticker: str, class_code: str = "TQBR") -> TickerInfo:
        clean = str(ticker or "SBER").strip().upper()
        board = self._normalize_board_code(class_code)
        is_fut = is_futures_class_code(board)

        cached = self.cache.load_ticker_info(clean, class_code=board)
        if cached is not None:
            if not is_fut or (cached.step_price and cached.step_price > 0):
                return cached

        with self._cross_process_download_lock(f"meta:{board}:{clean}"):
            cached = self.cache.load_ticker_info(clean, class_code=board)
            if cached is not None:
                if not is_fut or (cached.step_price and cached.step_price > 0):
                    return cached

            url = self._build_security_url(clean, class_code=board)
            params = {"iss.meta": "off", "iss.only": "securities,marketdata" if is_fut else "securities"}
            try:
                resp = self.session.get(url, params=params, timeout=6)
                if resp.status_code == 200:
                    data = resp.json()
                    sec = data.get("securities", {})
                    rows = sec.get("data", [])
                    cols = sec.get("columns", [])
                    if rows and cols:
                        row = dict(zip(cols, rows[0]))
                        if is_fut:
                            raw_step = float(row.get("MINSTEP") or 0.0)
                            min_step = raw_step if raw_step > 0 else 1.0
                            raw_step_price = float(row.get("STEPPRICE") or 0.0)
                            step_price: Optional[float] = raw_step_price if raw_step_price > 0 else None
                            raw_dec = row.get("DECIMALS")
                            decimals = int(raw_dec) if raw_dec is not None else self._infer_decimals_from_step(min_step, 0)
                            raw_im = float(row.get("INITIALMARGIN") or 0.0)
                            im_buy = raw_im if raw_im > 0 else None
                            im_sell = raw_im if raw_im > 0 else None
                            exp_raw = str(row.get("LASTTRADEDATE") or row.get("MATDATE") or "").strip() or None
                            asset_raw = str(row.get("ASSETCODE") or "").strip().upper() or None
                            info = TickerInfo(
                                ticker=clean,
                                lot_size=1,
                                price_step=min_step,
                                price_scale=max(0, decimals),
                                can_short=True,
                                class_code="SPBFUT",
                                settle_code="T0",
                                name=str(row.get("SHORTNAME") or row.get("SECNAME") or clean),
                                step_price=step_price,
                                initial_margin_buy=im_buy,
                                initial_margin_sell=im_sell,
                                expiration_date=exp_raw,
                                basic_asset=asset_raw,
                            )
                        else:
                            info = TickerInfo(
                                ticker=clean,
                                lot_size=max(1, int(row.get("LOTSIZE") or 1)),
                                price_step=float(row.get("MINSTEP") or 0.01),
                                price_scale=int(row.get("DECIMALS") if row.get("DECIMALS") is not None else 2),
                                can_short=True,
                                class_code=board,
                                name=str(row.get("SHORTNAME") or row.get("SECNAME") or clean),
                            )
                        self.cache.save_ticker_info(info)
                        return info
            except Exception as e:
                logger.debug(f"[BacktestData] Ошибка загрузки спецификации {clean} ({board}): {e}")

            if is_fut:
                expired_info = self._fetch_expired_forts_ticker_info(clean)
                if expired_info is not None:
                    self.cache.save_ticker_info(expired_info)
                    return expired_info
                return TickerInfo(
                    ticker=clean,
                    lot_size=1,
                    price_step=1.0,
                    price_scale=0,
                    can_short=True,
                    class_code="SPBFUT",
                    settle_code="T0",
                    step_price=None,
                )
            return TickerInfo(ticker=clean, lot_size=1, price_step=0.01, price_scale=2, class_code=board)

    def _fetch_expired_forts_ticker_info(self, clean_ticker: str) -> Optional[TickerInfo]:
        """Fallback-запрос спецификации экспирированного фьючерса через общий /iss/securities/{SECID}.json."""
        url = f"https://iss.moex.com/iss/securities/{clean_ticker}.json"
        try:
            resp = self.session.get(url, params={"iss.meta": "off", "iss.only": "description"}, timeout=6)
            if resp.status_code != 200:
                return None
            payload = resp.json()
            desc = payload.get("description", {})
            cols = desc.get("columns", [])
            rows = desc.get("data", [])
            if not cols or not rows or "name" not in cols or "value" not in cols:
                return None
            i_name = cols.index("name")
            i_val = cols.index("value")
            kv: Dict[str, str] = {}
            for r in rows:
                if len(r) > max(i_name, i_val) and r[i_name]:
                    kv[str(r[i_name]).strip().upper()] = str(r[i_val] if r[i_val] is not None else "").strip()

            group = kv.get("GROUP", "").lower()
            has_forts_fields = any(k in kv for k in ("ASSETCODE", "LSTDELDATE", "MATDATE", "INITIALMARGIN", "STEPPRICE"))
            if group and "futures" not in group and not has_forts_fields:
                return None
            if not kv or not has_forts_fields:
                return None

            def _opt_float(key: str) -> Optional[float]:
                raw = kv.get(key)
                if not raw:
                    return None
                try:
                    v = float(raw.replace(",", "."))
                    return v if v > 0 else None
                except ValueError:
                    return None

            min_step = _opt_float("MINSTEP") or 1.0
            step_price = _opt_float("STEPPRICE")
            raw_dec = kv.get("DECIMALS")
            try:
                decimals = max(0, int(raw_dec)) if raw_dec not in (None, "") else self._infer_decimals_from_step(min_step, 0)
            except ValueError:
                decimals = self._infer_decimals_from_step(min_step, 0)
            if min_step == 1.0 and step_price and step_price < 1.0:
                pass
            im_val = _opt_float("INITIALMARGIN")
            exp_raw = kv.get("LSTDELDATE") or kv.get("LASTTRADEDATE") or kv.get("MATDATE") or None
            asset_raw = (kv.get("ASSETCODE") or "").upper() or None
            name_val = kv.get("SHORTNAME") or kv.get("NAME") or clean_ticker
            return TickerInfo(
                ticker=clean_ticker,
                lot_size=1,
                price_step=min_step,
                price_scale=decimals,
                can_short=True,
                class_code="SPBFUT",
                settle_code="T0",
                name=name_val,
                step_price=step_price,
                initial_margin_buy=im_val,
                initial_margin_sell=im_val,
                expiration_date=exp_raw,
                basic_asset=asset_raw,
            )
        except Exception as e:
            logger.debug(f"[BacktestData] Fallback description для экспирированного {clean_ticker} не удался: {e}")
            return None

    @staticmethod
    def _infer_futures_precision_from_candles(info: TickerInfo, candles: List[Dict[str, Any]]) -> None:
        """Если спека FORTS не получена (экспирация/офлайн), уточняет price_scale/price_step по ценам свечей."""
        if not info.is_futures or info.name or info.step_price is not None or not candles:
            return
        max_dec = 0
        for bar in candles[:120]:
            for key in ("open", "high", "low", "close"):
                val = bar.get(key)
                if val is None:
                    continue
                try:
                    fval = float(val)
                except (TypeError, ValueError):
                    continue
                if fval <= 0:
                    continue
                s = f"{fval:.6f}".rstrip("0").rstrip(".")
                if "." in s:
                    max_dec = max(max_dec, min(4, len(s.split(".")[1])))
        if max_dec > info.price_scale:
            info.price_scale = max_dec
            info.price_step = round(10.0 ** (-max_dec), max_dec)

    def _fetch_moex_candles_range(
        self,
        ticker: str,
        from_msk_date: str,
        till_msk_date: str,
        iss_interval: int = 1,
        class_code: str = "TQBR",
        max_pages: int = 200,
        http_session: Optional[Any] = None,
        retry_delays: Tuple[float, ...] = (0.35, 1.0),
    ) -> List[Dict[str, Any]]:
        clean = ticker.strip().upper()
        url = self._build_security_url(clean, class_code=class_code, suffix="candles.json")
        sess = http_session if http_session is not None else self.session
        retryable_statuses = (429, 500, 502, 503, 504)

        rows_out: List[Dict[str, Any]] = []
        start = 0
        for _ in range(max_pages):
            params = {
                "interval": iss_interval,
                "from": from_msk_date,
                "till": till_msk_date,
                "start": start,
                "iss.meta": "off",
                "iss.only": "candles",
            }
            resp = None
            last_exc: Optional[Exception] = None
            max_attempts = 1 + len(retry_delays)
            for attempt in range(max_attempts):
                try:
                    resp = sess.get(url, params=params, timeout=12)
                    last_exc = None
                except Exception as exc:
                    last_exc = exc
                    resp = None
                    if attempt < len(retry_delays):
                        time_module.sleep(retry_delays[attempt])
                        continue
                    raise RuntimeError(
                        f"Сбой сети MOEX ISS при загрузке свечей {clean} ({class_code}, "
                        f"interval={iss_interval}, {from_msk_date}..{till_msk_date}, start={start}): {exc}"
                    ) from exc

                if resp.status_code == 200:
                    break
                if resp.status_code in retryable_statuses and attempt < len(retry_delays):
                    time_module.sleep(retry_delays[attempt])
                    continue
                raise RuntimeError(
                    f"MOEX ISS вернул HTTP {resp.status_code} при загрузке свечей {clean} ({class_code}, "
                    f"interval={iss_interval}, {from_msk_date}..{till_msk_date}, start={start})"
                )

            if resp is None or resp.status_code != 200:
                raise RuntimeError(
                    f"MOEX ISS не вернул корректный ответ для {clean} ({from_msk_date}..{till_msk_date})"
                )

            payload = resp.json()
            c_block = payload.get("candles", {})
            cd = c_block.get("data", [])
            cols = c_block.get("columns", [])
            if not cd or not cols:
                break

            idx_map = {name: i for i, name in enumerate(cols)}
            i_begin = idx_map.get("begin")
            i_open = idx_map.get("open")
            i_high = idx_map.get("high")
            i_low = idx_map.get("low")
            i_close = idx_map.get("close")
            i_vol = idx_map.get("volume")
            if None in (i_begin, i_open, i_high, i_low, i_close):
                break

            for row in cd:
                dt_utc = parse_moex_msk_datetime(row[i_begin])
                if dt_utc is None:
                    continue
                try:
                    c_val = float(row[i_close] or 0.0)
                    o_val = float(row[i_open] or 0.0)
                    h_val = float(row[i_high] or 0.0)
                    l_val = float(row[i_low] or 0.0)
                    v_val = int(float(row[i_vol] or 0)) if i_vol is not None else 0
                except (TypeError, ValueError):
                    continue
                if min(o_val, h_val, l_val, c_val) <= 0.0 or v_val <= 0:
                    continue
                rows_out.append({
                    "time": dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "open": o_val,
                    "high": h_val,
                    "low": l_val,
                    "close": c_val,
                    "volume": v_val,
                })

            if len(cd) < 500:
                break
            start += len(cd)

        return valid_indicator_candles(rows_out)

    def fetch_timeframe_candles(
        self,
        ticker: str,
        timeframe: str | int,
        start_dt_utc: datetime,
        end_dt_utc: datetime,
        class_code: str = "TQBR",
        use_cache: bool = True,
    ) -> Tuple[List[Dict[str, Any]], Dict[str, int]]:
        """
        Универсальный загрузчик свечей любого таймфрейма (M1, M5, M10, M15, M30, H1, H4, D)
        с приоритетным обращением к общей базе данных (`market_candles` + `market_candle_coverage`).
        При нехватке данных докачивает из MOEX ISS ТОЛЬКО недостающие интервалы дат и сохраняет их в БД.
        """
        clean = ticker.strip().upper()
        board = self._normalize_board_code(class_code)
        canon_tf, tf_mins = resolve_timeframe_minutes(timeframe)
        source_tf, iss_interval, max_chunk_days = TIMEFRAME_TO_MOEX_SOURCE.get(
            canon_tf, ("M1", 1, 14)
        )
        _, source_mins = resolve_timeframe_minutes(source_tf)

        start_msk_day = start_dt_utc.astimezone(MSK_TZ).date()
        end_msk_day = end_dt_utc.astimezone(MSK_TZ).date()
        today_msk = datetime.now(MSK_TZ).date()
        eff_end_day = min(end_msk_day, today_msk)

        if not use_cache:
            # Прямая загрузка без обращения к БД/кэшу
            chunks: List[Tuple[date, date]] = []
            c_s = start_msk_day
            while c_s <= eff_end_day:
                c_e = min(eff_end_day, c_s + timedelta(days=max_chunk_days - 1))
                chunks.append((c_s, c_e))
                c_s = c_e + timedelta(days=1)

            raw_bars: List[Dict[str, Any]] = []
            for ch_s, ch_e in chunks:
                raw_bars.extend(
                    self._fetch_moex_candles_range(
                        clean,
                        from_msk_date=ch_s.isoformat(),
                        till_msk_date=ch_e.isoformat(),
                        iss_interval=iss_interval,
                        class_code=board,
                    )
                )
            out_bars = aggregate_candles(raw_bars, tf_mins) if tf_mins != source_mins else valid_indicator_candles(raw_bars)
            filtered = self._filter_candles_by_utc_bounds(out_bars, canon_tf, start_dt_utc, end_dt_utc)
            total_days = max(0, (eff_end_day - start_msk_day).days + 1)
            return filtered, {"db_days_hit": 0, "db_days_miss": total_days}

        pg_active = hasattr(self.db, "uses_postgres") and self.db.uses_postgres()

        # Для локального SQLite-режима проверяем существующие .json.gz файлы и мигрируем их в БД;
        # при активном PostgreSQL БД является единым источником истины без сканирования диска.
        if source_tf == "M1" and not pg_active:
            pre_spans, _, _ = self.db.compute_missing_date_spans(
                ticker=clean,
                timeframe="M1",
                start_msk_date=start_msk_day,
                end_msk_date=eff_end_day,
                class_code=board,
            )
            for sp_s, sp_e in pre_spans:
                cur_d = sp_s
                while cur_d <= sp_e:
                    d_str = cur_d.isoformat()
                    gz_bars = self.cache.load_m1_day(clean, d_str, class_code=board)
                    if gz_bars is not None:
                        self.db.save_candles_and_coverage(
                            ticker=clean,
                            timeframe="M1",
                            candles=gz_bars,
                            covered_dates=[cur_d],
                            class_code=board,
                        )
                    cur_d += timedelta(days=1)

        # Если запрошен производный ТФ (например, M5/M15 из M1), но нативный source_tf уже есть в БД — агрегируем локально без сети
        if canon_tf != source_tf:
            pre_canon_missing, _, _ = self.db.compute_missing_date_spans(
                ticker=clean,
                timeframe=canon_tf,
                start_msk_date=start_msk_day,
                end_msk_date=eff_end_day,
                class_code=board,
            )
            for sp_s, sp_e in pre_canon_missing:
                src_missing, _, _ = self.db.compute_missing_date_spans(
                    ticker=clean,
                    timeframe=source_tf,
                    start_msk_date=sp_s,
                    end_msk_date=sp_e,
                    class_code=board,
                )
                miss_days: set = set()
                for ms_s, ms_e in src_missing:
                    d_it = ms_s
                    while d_it <= ms_e:
                        miss_days.add(d_it)
                        d_it += timedelta(days=1)

                covered_sub_days: List[date] = []
                d_it = sp_s
                while d_it <= sp_e:
                    if d_it not in miss_days:
                        covered_sub_days.append(d_it)
                    d_it += timedelta(days=1)

                if covered_sub_days:
                    range_start_utc = datetime(
                        covered_sub_days[0].year,
                        covered_sub_days[0].month,
                        covered_sub_days[0].day,
                        0,
                        0,
                        0,
                        tzinfo=MSK_TZ,
                    ).astimezone(timezone.utc)
                    range_end_utc = datetime(
                        covered_sub_days[-1].year,
                        covered_sub_days[-1].month,
                        covered_sub_days[-1].day,
                        23,
                        59,
                        59,
                        tzinfo=MSK_TZ,
                    ).astimezone(timezone.utc)
                    src_bars = self.db.load_candles_range(
                        ticker=clean,
                        timeframe=source_tf,
                        start_dt_utc=range_start_utc,
                        end_dt_utc=range_end_utc,
                        class_code=board,
                    )
                    agg_bars = aggregate_candles(src_bars, tf_mins)
                    self.db.save_candles_and_coverage(
                        ticker=clean,
                        timeframe=canon_tf,
                        candles=agg_bars,
                        covered_dates=covered_sub_days,
                        class_code=board,
                    )

        # 1. Проверяем покрытие в общей БД по целевому таймфрейму (или исходному нативному ТФ MOEX ISS)
        missing_spans, db_hits, db_misses = self.db.compute_missing_date_spans(
            ticker=clean,
            timeframe=canon_tf,
            start_msk_date=start_msk_day,
            end_msk_date=eff_end_day,
            class_code=board,
        )

        # 2. Если есть недостающие интервалы — сериализуем докачку между процессами (pg_advisory_lock / flock)
        #    и перепроверяем покрытие внутри блокировки, чтобы исключить дублирование запросов к MOEX ISS.
        if missing_spans:
            with self._cross_process_download_lock(f"candles:{board}:{clean}:{source_tf}"):
                # Перепроверяем покрытие в БД: параллельный процесс мог уже докачать эти же даты
                missing_spans, db_hits, db_misses = self.db.compute_missing_date_spans(
                    ticker=clean,
                    timeframe=canon_tf,
                    start_msk_date=start_msk_day,
                    end_msk_date=eff_end_day,
                    class_code=board,
                )

                # Если запрошен производный ТФ (M5/M15/M30/H4), проверяем не появился ли source_tf за время ожидания
                if missing_spans and canon_tf != source_tf:
                    for sp_s, sp_e in list(missing_spans):
                        src_missing, _, _ = self.db.compute_missing_date_spans(
                            ticker=clean,
                            timeframe=source_tf,
                            start_msk_date=sp_s,
                            end_msk_date=sp_e,
                            class_code=board,
                        )
                        if not src_missing:
                            covered_days_agg: List[date] = []
                            d_it = sp_s
                            while d_it <= sp_e:
                                covered_days_agg.append(d_it)
                                d_it += timedelta(days=1)
                            range_start_utc = datetime(
                                sp_s.year, sp_s.month, sp_s.day, 0, 0, 0, tzinfo=MSK_TZ
                            ).astimezone(timezone.utc)
                            range_end_utc = datetime(
                                sp_e.year, sp_e.month, sp_e.day, 23, 59, 59, tzinfo=MSK_TZ
                            ).astimezone(timezone.utc)
                            src_bars = self.db.load_candles_range(
                                ticker=clean,
                                timeframe=source_tf,
                                start_dt_utc=range_start_utc,
                                end_dt_utc=range_end_utc,
                                class_code=board,
                            )
                            agg_bars = aggregate_candles(src_bars, tf_mins)
                            self.db.save_candles_and_coverage(
                                ticker=clean,
                                timeframe=canon_tf,
                                candles=agg_bars,
                                covered_dates=covered_days_agg,
                                class_code=board,
                            )
                    missing_spans, db_hits, db_misses = self.db.compute_missing_date_spans(
                        ticker=clean,
                        timeframe=canon_tf,
                        start_msk_date=start_msk_day,
                        end_msk_date=eff_end_day,
                        class_code=board,
                    )

                if missing_spans:
                    # Разбиваем широкие интервалы на чанки оптимальной длины
                    chunks_to_fetch: List[Tuple[date, date]] = []
                    for sp_s, sp_e in missing_spans:
                        c_s = sp_s
                        while c_s <= sp_e:
                            c_e = min(sp_e, c_s + timedelta(days=max_chunk_days - 1))
                            chunks_to_fetch.append((c_s, c_e))
                            c_s = c_e + timedelta(days=1)

                    def _fetch_one_chunk(chunk_pair: Tuple[date, date]) -> Tuple[date, date, List[Dict[str, Any]]]:
                        ch_s, ch_e = chunk_pair
                        own_sess = not self._custom_http_session
                        sess = self.session if self._custom_http_session else requests.Session()
                        try:
                            fetched_list = self._fetch_moex_candles_range(
                                clean,
                                from_msk_date=ch_s.isoformat(),
                                till_msk_date=ch_e.isoformat(),
                                iss_interval=iss_interval,
                                class_code=board,
                                http_session=sess,
                            )
                        finally:
                            if own_sess and hasattr(sess, "close"):
                                try:
                                    sess.close()
                                except Exception:
                                    pass
                        return ch_s, ch_e, fetched_list

                    fetched_chunks: List[Tuple[date, date, List[Dict[str, Any]]]] = []
                    if len(chunks_to_fetch) == 1 or self._custom_http_session:
                        for cp in chunks_to_fetch:
                            fetched_chunks.append(_fetch_one_chunk(cp))
                    else:
                        max_workers = min(4, len(chunks_to_fetch))
                        with ThreadPoolExecutor(max_workers=max_workers) as pool:
                            futures = [pool.submit(_fetch_one_chunk, cp) for cp in chunks_to_fetch]
                            for fut in as_completed(futures):
                                fetched_chunks.append(fut.result())
                        fetched_chunks.sort(key=lambda item: item[0])

                    for ch_s, ch_e, raw_chunk_bars in fetched_chunks:
                        covered_days_list: List[date] = []
                        d_iter = ch_s
                        while d_iter <= ch_e:
                            covered_days_list.append(d_iter)
                            d_iter += timedelta(days=1)

                        # Сохраняем нативный ТФ MOEX ISS в общую БД
                        self.db.save_candles_and_coverage(
                            ticker=clean,
                            timeframe=source_tf,
                            candles=raw_chunk_bars,
                            covered_dates=covered_days_list,
                            class_code=board,
                        )

                        # Если запрошен производный ТФ (например, H4 из H1, M30 из M10, M5/M15 из M1) — агрегируем и тоже сохраняем в БД
                        if canon_tf != source_tf:
                            agg_bars = aggregate_candles(raw_chunk_bars, tf_mins)
                            self.db.save_candles_and_coverage(
                                ticker=clean,
                                timeframe=canon_tf,
                                candles=agg_bars,
                                covered_dates=covered_days_list,
                                class_code=board,
                            )

                        # Для локального SQLite-режима сохраняем дневные .json.gz файлы (без повторной записи в БД);
                        # при активном PostgreSQL .json.gz дублирование отключено.
                        if source_tf == "M1" and not pg_active:
                            by_msk_day: Dict[str, List[Dict[str, Any]]] = {}
                            for bar in raw_chunk_bars:
                                dt_u = parse_utc_datetime(bar.get("time"))
                                if dt_u is not None:
                                    d_k = dt_u.astimezone(MSK_TZ).strftime("%Y-%m-%d")
                                    by_msk_day.setdefault(d_k, []).append(bar)
                            for d_obj in covered_days_list:
                                d_k = d_obj.isoformat()
                                self.cache.save_m1_day(
                                    clean,
                                    d_k,
                                    valid_indicator_candles(by_msk_day.get(d_k, [])),
                                    class_code=board,
                                    write_db=False,
                                )

        # 3. Загружаем полный готовый ряд из общей БД
        db_candles = self.db.load_candles_range(
            ticker=clean,
            timeframe=canon_tf,
            start_dt_utc=start_dt_utc,
            end_dt_utc=end_dt_utc,
            class_code=board,
        )
        filtered = self._filter_candles_by_utc_bounds(db_candles, canon_tf, start_dt_utc, end_dt_utc)
        return filtered, {"db_days_hit": db_hits, "db_days_miss": db_misses}

    @staticmethod
    def _filter_candles_by_utc_bounds(
        candles: List[Dict[str, Any]],
        canon_tf: str,
        start_dt_utc: datetime,
        end_dt_utc: datetime,
    ) -> List[Dict[str, Any]]:
        if not candles:
            return []
        valid = valid_indicator_candles(candles)
        if canon_tf == "D":
            s_msk_d = start_dt_utc.astimezone(MSK_TZ).date()
            e_msk_d = end_dt_utc.astimezone(MSK_TZ).date()
            out: List[Dict[str, Any]] = []
            for c in valid:
                dt_u = parse_utc_datetime(c.get("time"))
                if dt_u is not None and s_msk_d <= dt_u.astimezone(MSK_TZ).date() <= e_msk_d:
                    out.append(c)
            return out

        start_iso = start_dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
        end_iso = end_dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
        return [c for c in valid if start_iso <= normalize_candle_time(c.get("time")) <= end_iso]

    def fetch_m1_candles(
        self,
        ticker: str,
        start_dt_utc: datetime,
        end_dt_utc: datetime,
        class_code: str = "TQBR",
        use_cache: bool = True,
    ) -> Tuple[List[Dict[str, Any]], Dict[str, int]]:
        """
        Загружает минутные свечи M1 за [start_dt_utc, end_dt_utc] через общую БД свечей
        с умной докачкой только недостающих дней из MOEX ISS.
        """
        candles, stats = self.fetch_timeframe_candles(
            ticker=ticker,
            timeframe="M1",
            start_dt_utc=start_dt_utc,
            end_dt_utc=end_dt_utc,
            class_code=class_code,
            use_cache=use_cache,
        )
        return candles, {
            "m1_days_hit": stats.get("db_days_hit", 0),
            "m1_days_miss": stats.get("db_days_miss", 0),
        }

    def fetch_moex_iss_trades(
        self,
        ticker: str,
        target_msk_date: Optional[date] = None,
        class_code: str = "TQBR",
        lot_size: int = 1,
        max_pages: int = 80,
    ) -> List[BacktestTick]:
        """
        Загружает реальные тиковые сделки текущей/последней сессии из публичного MOEX ISS trades.json.
        """
        clean = ticker.strip().upper()
        url = self._build_security_url(clean, class_code=class_code, suffix="trades.json")
        lot = max(1, int(lot_size or 1))

        ticks: List[BacktestTick] = []
        start = 0
        page_limit = 5000
        seen_ids: set = set()

        for _ in range(max_pages):
            params = {
                "iss.meta": "off",
                "iss.only": "trades",
                "start": start,
                "limit": page_limit,
            }
            resp = self.session.get(url, params=params, timeout=12)
            if resp.status_code != 200:
                break
            payload = resp.json()
            t_block = payload.get("trades", {})
            rows = t_block.get("data", [])
            cols = t_block.get("columns", [])
            if not rows or not cols:
                break

            col_idx = {name: i for i, name in enumerate(cols)}
            i_tradeno = col_idx.get("TRADENO")
            i_time = col_idx.get("TRADETIME")
            i_systime = col_idx.get("SYSTIME")
            i_tradedate = col_idx.get("TRADEDATE")
            i_price = col_idx.get("PRICE")
            i_qty = col_idx.get("QUANTITY")
            i_bs = col_idx.get("BUYSELL")
            if i_price is None or (i_time is None and i_systime is None):
                break

            for row in rows:
                try:
                    price = float(row[i_price] or 0.0)
                    if price <= 0.0:
                        continue
                    raw_qty = int(float(row[i_qty] or 1)) if i_qty is not None else 1
                    shares = max(1, raw_qty * lot)

                    trade_id = str(row[i_tradeno]) if i_tradeno is not None else ""
                    if trade_id and trade_id in seen_ids:
                        continue
                    if trade_id:
                        seen_ids.add(trade_id)

                    dt_utc: Optional[datetime] = None
                    sys_str = str(row[i_systime] or "").strip() if i_systime is not None else ""
                    date_str = str(row[i_tradedate] or "").strip() if i_tradedate is not None else ""
                    time_str = str(row[i_time] or "").strip() if i_time is not None else ""

                    if date_str and time_str:
                        dt_utc = parse_moex_msk_datetime(f"{date_str[:10]} {time_str[:8]}")
                    elif sys_str and time_str and len(sys_str) >= 10:
                        dt_utc = parse_moex_msk_datetime(f"{sys_str[:10]} {time_str[:8]}")
                    elif sys_str:
                        dt_utc = parse_moex_msk_datetime(sys_str)

                    if dt_utc is None:
                        continue
                    if target_msk_date is not None and dt_utc.astimezone(MSK_TZ).date() != target_msk_date:
                        continue

                    raw_side = str(row[i_bs] or "").strip().upper() if i_bs is not None else ""
                    side = "BUY" if raw_side == "B" else ("SELL" if raw_side == "S" else "UNKNOWN")
                    ts_ms = int(dt_utc.timestamp() * 1000)

                    ticks.append(
                        BacktestTick(
                            ts_ms=ts_ms,
                            time=dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
                            price=price,
                            quantity=shares,
                            side=side,
                            trade_id=trade_id,
                            is_synthetic=False,
                        )
                    )
                except (TypeError, ValueError):
                    continue

            if len(rows) < page_limit:
                break
            start += len(rows)

        ticks.sort(key=lambda t: (t.ts_ms, t.trade_id))
        return ticks

    def fetch_alor_ticks(
        self,
        ticker: str,
        start_dt_utc: datetime,
        end_dt_utc: datetime,
        lot_size: int = 1,
        jwt_token: Optional[str] = None,
    ) -> List[BacktestTick]:
        """
        Загружает реальные исторические сделки из Alor Open API v2 (/md/v2/Securities/MOEX/{ticker}/alltrades/history).
        """
        tok = (jwt_token or self.alor_jwt_token or "").strip()
        if not tok:
            return []

        clean = ticker.strip().upper()
        lot = max(1, int(lot_size or 1))
        url = f"{self.ALOR_BASE}/md/v2/Securities/MOEX/{clean}/alltrades/history"
        headers = {"Authorization": f"Bearer {tok}"}

        ticks: List[BacktestTick] = []
        seen_ids: set = set()
        cursor_from = int(start_dt_utc.timestamp())
        end_ts = int(end_dt_utc.timestamp())

        for _ in range(100):
            if cursor_from >= end_ts:
                break
            params = {"from": cursor_from, "to": end_ts, "limit": 5000}
            try:
                resp = self.session.get(url, headers=headers, params=params, timeout=12)
                if resp.status_code != 200:
                    break
                payload = resp.json()
                items = payload.get("list", []) if isinstance(payload, dict) else (payload if isinstance(payload, list) else [])
                if not items:
                    break

                max_item_sec = cursor_from
                added = 0
                for item in items:
                    tid = str(item.get("id") or "")
                    if tid and tid in seen_ids:
                        continue
                    price = float(item.get("price") or 0.0)
                    if price <= 0.0:
                        continue
                    raw_ts = int(item.get("timestamp") or 0)
                    ts_ms = raw_ts if raw_ts > 10_000_000_000 else raw_ts * 1000
                    sec = ts_ms // 1000
                    if sec > max_item_sec:
                        max_item_sec = sec
                    qty_lots = max(1, int(item.get("qty") or 1))
                    side_raw = str(item.get("side") or "").strip().upper()
                    side = "BUY" if side_raw in ("BUY", "B") else ("SELL" if side_raw in ("SELL", "S") else "UNKNOWN")
                    dt_utc = datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc)
                    if tid:
                        seen_ids.add(tid)
                    ticks.append(
                        BacktestTick(
                            ts_ms=ts_ms,
                            time=dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
                            price=price,
                            quantity=qty_lots * lot,
                            side=side,
                            trade_id=tid,
                            is_synthetic=False,
                        )
                    )
                    added += 1

                if len(items) < 5000 or added == 0:
                    break
                cursor_from = max(cursor_from + 1, max_item_sec)
            except Exception as e:
                logger.debug(f"[BacktestData] Ошибка загрузки тиков Alor {clean}: {e}")
                break

        ticks.sort(key=lambda t: (t.ts_ms, t.trade_id))
        return ticks

    def _load_warmup_for_timeframe(
        self,
        ticker: str,
        canon_tf: str,
        tf_mins: int,
        warmup_end_utc: datetime,
        req_warmup: int,
        class_code: str,
        use_cache: bool,
    ) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], Dict[str, int]]:
        """
        Загружает прогревочные свечи (warm-up) до start_utc через общую БД свечей.
        При нехватке свечей из-за праздников или низкой ликвидности автоматически расширяет окно назад.
        Возвращает (warmup_m1, warmup_tf, stats).
        """
        if tf_mins < 60:
            est_trading_days = max(2, int((req_warmup * tf_mins) / 480.0) + 2)
            calendar_days = int(est_trading_days * 1.7) + 5
        elif tf_mins < 1440:
            bars_per_day = max(1.0, 480.0 / float(tf_mins))
            est_trading_days = max(5, int(req_warmup / bars_per_day) + 3)
            calendar_days = int(est_trading_days * 1.7) + 12
        elif tf_mins < 10080:
            # Для D: 600 торговых дней ~= 920-1050 календарных дней с учётом праздников
            calendar_days = max(60, int(req_warmup * 1.8) + 30)
        else:
            # Для W: потолок до 400 недельных свечей (~7.7-8 лет); для молодых бумаг вернутся все доступные
            req_warmup = min(req_warmup, 400)
            calendar_days = max(180, min(2950, int(req_warmup * 7) + 45))

        # Загружаем с небольшим запасом (+6 баров) на случай отсечения пограничной свечи на стыке с start_utc
        target_fetch = req_warmup + 6
        raw_wu: List[Dict[str, Any]] = []
        wu_stats: Dict[str, int] = {"db_days_hit": 0, "db_days_miss": 0}
        cur_days = calendar_days
        max_attempts = 3 if canon_tf != "W" else 2

        for attempt in range(max_attempts):
            warmup_start_utc = warmup_end_utc - timedelta(days=cur_days)
            try:
                fetched, st = self.fetch_timeframe_candles(
                    ticker=ticker,
                    timeframe=canon_tf,
                    start_dt_utc=warmup_start_utc,
                    end_dt_utc=warmup_end_utc,
                    class_code=class_code,
                    use_cache=use_cache,
                )
            except Exception as e:
                if attempt > 0:
                    logger.debug(f"[BacktestData] Остановка расширения прогрева {ticker} ({canon_tf}): {e}")
                    break
                raise
            wu_stats["db_days_hit"] += int(st.get("db_days_hit", 0) or 0)
            wu_stats["db_days_miss"] += int(st.get("db_days_miss", 0) or 0)
            if attempt > 0 and len(fetched) <= len(raw_wu):
                raw_wu = fetched if len(fetched) > len(raw_wu) else raw_wu
                break
            raw_wu = fetched
            if len(raw_wu) >= target_fetch:
                break
            if canon_tf == "W" and cur_days >= 2950:
                break
            extra = max(10, int(cur_days * 0.6))
            cur_days = min(2950, cur_days + extra) if canon_tf == "W" else (cur_days + extra)

        warmup_tf = raw_wu[-target_fetch:]
        warmup_m1 = raw_wu[-req_warmup:] if canon_tf == "M1" else []
        return warmup_m1, warmup_tf, wu_stats

    def load_dataset(
        self,
        ticker: str,
        timeframe: str | int = "M5",
        start_dt: Any = None,
        end_dt: Any = None,
        mode: str = "m1_fast",  # tf_closed | m1_fast | m1_liquidity | ticks_real
        warmup_bars: int = 600,
        class_code: str = "TQBR",
        use_cache: bool = True,
        progress_cb: Optional[Callable[[str, int], None]] = None,
        include_sub_tf: bool = True,
    ) -> HistoricalDataset:
        """
        Формирует полный датасет для бэктеста с использованием общей БД свечей:
          - загружает спецификацию тикера (лот, шаг цены, точность);
          - загружает прогревочные свечи (warm-up, по умолчанию 600 / до 400 для W, либо 0 для безиндикаторных стратегий);
          - в режиме 'tf_closed' (упрощённый по закрытым свечам) загружает свечи старшего ТФ
            и (при include_sub_tf=True) младшего ТФ со строгим выравниванием начальной и конечной свечи;
          - при include_sub_tf=False в 'tf_closed' загружает только один ТФ (например H1 для Antigeil OHLC);
          - в режимах 'm1_fast', 'm1_liquidity', 'ticks_real' загружает M1 и агрегирует в target timeframe.
        """
        clean = str(ticker or "SBER").strip().upper()
        board = self._normalize_board_code(class_code)
        canon_tf, tf_mins = resolve_timeframe_minutes(timeframe)
        sub_tf, sub_mins = resolve_sub_timeframe(canon_tf)
        norm_mode = str(mode or "m1_fast").strip().lower()
        if norm_mode in ("simplified", "closed_candles", "tf_fast", "candles_tf"):
            norm_mode = "tf_closed"

        now_utc = datetime.now(timezone.utc)
        end_utc = parse_utc_datetime(end_dt) or now_utc
        if isinstance(end_dt, str) and len(end_dt.strip()) == 10:
            end_utc = (end_utc.astimezone(MSK_TZ).replace(hour=23, minute=59, second=59)).astimezone(timezone.utc)
        if end_utc > now_utc:
            end_utc = now_utc

        default_days = 1 if norm_mode == "ticks_real" else (30 if norm_mode == "tf_closed" else 14)
        start_utc = parse_utc_datetime(start_dt) or (end_utc - timedelta(days=default_days))
        if start_utc >= end_utc:
            start_utc = end_utc - timedelta(days=1)

        if progress_cb:
            progress_cb("Загрузка спецификации инструмента", 10)
        info = self.get_ticker_info(clean, class_code=board)

        warmup_end = start_utc - timedelta(seconds=1)
        if warmup_bars is not None and int(warmup_bars) <= 0:
            req_warmup = 0
        else:
            req_warmup = max(20, int(warmup_bars if (warmup_bars is not None and int(warmup_bars) > 0) else 600))
            if canon_tf == "W":
                req_warmup = min(req_warmup, 400)

        # ==================== РЕЖИМ 0: УПРОЩЁННЫЙ ПО ЗАКРЫТЫМ СВЕЧАМ (СТАРШИЙ ТФ + ОПЦИОНАЛЬНО МЛАДШИЙ ТФ) ====================
        if norm_mode == "tf_closed":
            if progress_cb:
                progress_cb(f"Загрузка свечей ({canon_tf}) из БД / MOEX ISS", 30)
            raw_main, main_stats = self.fetch_timeframe_candles(
                clean,
                timeframe=canon_tf,
                start_dt_utc=start_utc,
                end_dt_utc=end_utc,
                class_code=board,
                use_cache=use_cache,
            )

            if not include_sub_tf:
                aligned_main = [dict(c) for c in raw_main]
                aligned_sub = []
                sub_by_main = {}
                sub_stats = {"db_days_hit": 0, "db_days_miss": 0}
                sub_tf_out = canon_tf
                sub_mins_out = tf_mins
            else:
                if progress_cb:
                    progress_cb(f"Загрузка младшего таймфрейма ({sub_tf}) из БД / MOEX ISS", 45)
                if sub_tf == canon_tf:
                    raw_sub = [dict(c) for c in raw_main]
                    sub_stats = {"db_days_hit": main_stats.get("db_days_hit", 0), "db_days_miss": 0}
                else:
                    raw_sub, sub_stats = self.fetch_timeframe_candles(
                        clean,
                        timeframe=sub_tf,
                        start_dt_utc=start_utc,
                        end_dt_utc=end_utc,
                        class_code=board,
                        use_cache=use_cache,
                    )

                # Синхронизируем время начала и окончания старшего и младшего ТФ
                aligned_main, aligned_sub, sub_by_main = align_main_and_sub_candles(
                    raw_main,
                    raw_sub,
                    main_minutes=tf_mins,
                    sub_minutes=sub_mins,
                )
                sub_tf_out = sub_tf
                sub_mins_out = sub_mins

            # Для недельного ТФ W потолок тестовой выборки — 400 свечей (~7.7-8 лет).
            # Если бумага существует меньше (например, 1 год / ~52 свечи), берутся все доступные свечи.
            if canon_tf == "W" and len(aligned_main) > 400:
                aligned_main = aligned_main[-400:]
                kept_keys = {str(c.get("time") or "") for c in aligned_main}
                sub_by_main = {k: v for k, v in sub_by_main.items() if k in kept_keys}
                aligned_sub = []
                for mc in aligned_main:
                    aligned_sub.extend(sub_by_main.get(str(mc.get("time") or ""), []))

            if req_warmup > 0:
                if progress_cb:
                    progress_cb("Загрузка истории для прогрева индикаторов", 70)
                warmup_m1, warmup_tf, wu_stats = self._load_warmup_for_timeframe(
                    clean,
                    canon_tf=canon_tf,
                    tf_mins=tf_mins,
                    warmup_end_utc=warmup_end,
                    req_warmup=req_warmup,
                    class_code=board,
                    use_cache=use_cache,
                )
            else:
                warmup_m1, warmup_tf, wu_stats = [], [], {"db_days_hit": 0, "db_days_miss": 0}

            # Исключаем возможное пересечение последней прогревочной свечи с первой свечой тестового периода
            if aligned_main and warmup_tf:
                first_test_key = normalize_candle_time(aligned_main[0].get("time"))
                first_test_dt = parse_utc_datetime(aligned_main[0].get("time"))
                first_test_msk_day = first_test_dt.astimezone(MSK_TZ).date() if first_test_dt else None
                first_test_msk_monday = (
                    (first_test_dt.astimezone(MSK_TZ) - timedelta(days=first_test_dt.astimezone(MSK_TZ).weekday())).date()
                    if first_test_dt
                    else None
                )
                clean_wu: List[Dict[str, Any]] = []
                for wc in warmup_tf:
                    wk = normalize_candle_time(wc.get("time"))
                    if wk >= first_test_key:
                        continue
                    if canon_tf == "D" and first_test_msk_day is not None:
                        w_dt = parse_utc_datetime(wc.get("time"))
                        if w_dt and w_dt.astimezone(MSK_TZ).date() >= first_test_msk_day:
                            continue
                    elif canon_tf == "W" and first_test_msk_monday is not None:
                        w_dt = parse_utc_datetime(wc.get("time"))
                        if w_dt:
                            w_msk = w_dt.astimezone(MSK_TZ)
                            w_monday = (w_msk - timedelta(days=w_msk.weekday())).date()
                            if w_monday >= first_test_msk_monday:
                                continue
                    clean_wu.append(wc)
                warmup_tf = clean_wu[-req_warmup:]
            elif req_warmup > 0:
                warmup_tf = warmup_tf[-req_warmup:]
            else:
                warmup_tf = []

            if info.is_futures:
                self._infer_futures_precision_from_candles(info, aligned_main or raw_main or aligned_sub or warmup_tf)

            if progress_cb:
                progress_cb("Исторические данные готовы", 100)

            cache_hits = {
                "m1_days_hit": main_stats.get("db_days_hit", 0) + sub_stats.get("db_days_hit", 0) + wu_stats.get("db_days_hit", 0),
                "m1_days_miss": main_stats.get("db_days_miss", 0) + sub_stats.get("db_days_miss", 0) + wu_stats.get("db_days_miss", 0),
                "main_tf_days_hit": main_stats.get("db_days_hit", 0),
                "main_tf_days_miss": main_stats.get("db_days_miss", 0),
                "sub_tf_days_hit": sub_stats.get("db_days_hit", 0),
                "sub_tf_days_miss": sub_stats.get("db_days_miss", 0),
                "ticks_days_hit": 0,
                "ticks_days_miss": 0,
            }

            ticks_src = (
                ("h1_ohlc" if canon_tf == "H1" else "tf_ohlc")
                if not include_sub_tf
                else "sub_tf_closed"
            )

            return HistoricalDataset(
                ticker=clean,
                ticker_info=info,
                timeframe=canon_tf,
                interval_minutes=tf_mins,
                start_dt_utc=start_utc,
                end_dt_utc=end_utc,
                warmup_m1_candles=warmup_m1,
                m1_candles=aligned_sub if include_sub_tf else aligned_main,
                warmup_tf_candles=warmup_tf,
                tf_candles=aligned_main,
                sub_timeframe=sub_tf_out,
                sub_interval_minutes=sub_mins_out,
                sub_tf_candles=aligned_sub,
                sub_candles_by_main_time=sub_by_main,
                ticks=[],
                ticks_source=ticks_src,
                cache_hits=cache_hits,
            )

        # ==================== РЕЖИМЫ 1..3: ПО МИНУТНЫМ СВЕЧАМ И ТИКАМ ====================
        if progress_cb:
            progress_cb("Загрузка минутных свечей M1", 30)
        m1_candles, m1_stats = self.fetch_m1_candles(
            clean,
            start_dt_utc=start_utc,
            end_dt_utc=end_utc,
            class_code=board,
            use_cache=use_cache,
        )

        if req_warmup > 0:
            if progress_cb:
                progress_cb("Загрузка истории для прогрева индикаторов", 50)
            warmup_m1, warmup_tf, wu_stats = self._load_warmup_for_timeframe(
                clean,
                canon_tf=canon_tf,
                tf_mins=tf_mins,
                warmup_end_utc=warmup_end,
                req_warmup=req_warmup,
                class_code=board,
                use_cache=use_cache,
            )
            warmup_tf = warmup_tf[-req_warmup:]
        else:
            warmup_m1, warmup_tf, wu_stats = [], [], {"db_days_hit": 0, "db_days_miss": 0}

        raw_tf_candles = aggregate_candles(m1_candles, tf_mins)
        raw_sub_candles = m1_candles if sub_mins == 1 else aggregate_candles(m1_candles, sub_mins)
        tf_candles, sub_tf_candles, sub_by_main = align_main_and_sub_candles(
            raw_tf_candles,
            raw_sub_candles,
            main_minutes=tf_mins,
            sub_minutes=sub_mins,
        )
        if info.is_futures:
            self._infer_futures_precision_from_candles(info, m1_candles or tf_candles or warmup_m1)

        # 3. Загрузка / синтез тикового потока для Режимов 2 и 3
        ticks: List[BacktestTick] = []
        ticks_source = "none"
        ticks_hits = 0
        ticks_misses = 0

        if norm_mode == "m1_liquidity":
            if progress_cb:
                progress_cb("Построение потока микро-тиков по объёмам M1", 75)
            ticks = synthesize_ticks_from_m1(
                m1_candles,
                lot_size=info.lot_size,
                price_step=info.price_step,
                price_scale=info.price_scale,
                points_per_candle=8,
            )
            ticks_source = "synthetic_from_m1"

        elif norm_mode == "ticks_real":
            if progress_cb:
                progress_cb("Загрузка реальных биржевых сделок (AllTrades)", 75)
            start_msk_d = start_utc.astimezone(MSK_TZ).date()
            end_msk_d = end_utc.astimezone(MSK_TZ).date()
            today_msk_d = now_utc.astimezone(MSK_TZ).date()

            m1_by_day: Dict[str, List[Dict[str, Any]]] = {}
            for bar in m1_candles:
                dt_u = parse_utc_datetime(bar.get("time"))
                if dt_u:
                    m1_by_day.setdefault(dt_u.astimezone(MSK_TZ).strftime("%Y-%m-%d"), []).append(bar)

            has_real = False
            has_synth = False
            start_ms = int(start_utc.timestamp() * 1000)
            end_ms = int(end_utc.timestamp() * 1000)

            cur_d = start_msk_d
            while cur_d <= end_msk_d:
                if cur_d > today_msk_d:
                    cur_d += timedelta(days=1)
                    continue
                d_str = cur_d.isoformat()
                day_ticks = self.cache.load_ticks_day(clean, d_str, class_code=board) if use_cache else None
                if day_ticks is not None:
                    ticks_hits += 1
                    real_day = [t for t in day_ticks if not t.is_synthetic]
                    if real_day:
                        has_real = True
                    else:
                        has_synth = True
                    ticks.extend([t for t in day_ticks if start_ms <= t.ts_ms <= end_ms])
                else:
                    ticks_misses += 1
                    day_start_utc = datetime(cur_d.year, cur_d.month, cur_d.day, 0, 0, 0, tzinfo=MSK_TZ).astimezone(timezone.utc)
                    day_end_utc = datetime(cur_d.year, cur_d.month, cur_d.day, 23, 59, 59, tzinfo=MSK_TZ).astimezone(timezone.utc)
                    real_ticks: List[BacktestTick] = []

                    if self.alor_jwt_token:
                        real_ticks = self.fetch_alor_ticks(
                            clean,
                            start_dt_utc=day_start_utc,
                            end_dt_utc=day_end_utc,
                            lot_size=info.lot_size,
                        )
                    if not real_ticks and (today_msk_d - cur_d).days <= 3:
                        real_ticks = self.fetch_moex_iss_trades(
                            clean,
                            target_msk_date=cur_d,
                            class_code=board,
                            lot_size=info.lot_size,
                        )

                    if real_ticks:
                        has_real = True
                        if use_cache:
                            self.cache.save_ticks_day(clean, d_str, real_ticks, class_code=board)
                        ticks.extend([t for t in real_ticks if start_ms <= t.ts_ms <= end_ms])
                    else:
                        day_m1 = m1_by_day.get(d_str, [])
                        if day_m1:
                            has_synth = True
                            synth = synthesize_ticks_from_m1(
                                day_m1,
                                lot_size=info.lot_size,
                                price_step=info.price_step,
                                price_scale=info.price_scale,
                                points_per_candle=8,
                            )
                            ticks.extend([t for t in synth if start_ms <= t.ts_ms <= end_ms])

                cur_d += timedelta(days=1)

            ticks.sort(key=lambda t: (t.ts_ms, t.trade_id))
            if has_real and has_synth:
                ticks_source = "mixed"
            elif has_real:
                ticks_source = "alor_history" if self.alor_jwt_token else "moex_iss_trades"
            elif has_synth:
                ticks_source = "synthetic_from_m1"

        if progress_cb:
            progress_cb("Исторические данные готовы", 100)

        cache_hits = {
            "m1_days_hit": m1_stats["m1_days_hit"] + wu_stats.get("db_days_hit", 0),
            "m1_days_miss": m1_stats["m1_days_miss"] + wu_stats.get("db_days_miss", 0),
            "ticks_days_hit": ticks_hits,
            "ticks_days_miss": ticks_misses,
        }

        return HistoricalDataset(
            ticker=clean,
            ticker_info=info,
            timeframe=canon_tf,
            interval_minutes=tf_mins,
            start_dt_utc=start_utc,
            end_dt_utc=end_utc,
            warmup_m1_candles=warmup_m1,
            m1_candles=m1_candles,
            warmup_tf_candles=warmup_tf,
            tf_candles=tf_candles,
            sub_timeframe=sub_tf,
            sub_interval_minutes=sub_mins,
            sub_tf_candles=sub_tf_candles,
            sub_candles_by_main_time=sub_by_main,
            ticks=ticks,
            ticks_source=ticks_source,
            cache_hits=cache_hits,
        )
