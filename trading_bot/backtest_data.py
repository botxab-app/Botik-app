# -*- coding: utf-8 -*-
"""
trading_bot/backtest_data.py
Загрузчик, агрегатор и дисковый кэш исторических рыночных данных для бэктеста:
  1. Минутные свечи (M1) и старшие ТФ из MOEX ISS (с автоматическим warm-up прогревом индикаторов).
  2. Реальные тиковые сделки (AllTrades) из MOEX ISS trades.json / Alor Open API v2.
  3. Детерминированный генератор внутриминутных микро-тиков (для гибридного режима и fallback).
  4. Локальный сжатый дисковый кэш (bot_data/backtest_cache/) с атомарной записью по дням.
"""

from __future__ import annotations

import gzip
import json
import os
import threading
import time as time_module
from dataclasses import dataclass, field, asdict
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

try:
    from .http_client import requests
    from .common import logger
    from .candle_store import normalize_candle_time, valid_indicator_candles
    from .adapters.base import (
        MSK_TZ,
        TickerInfo,
        adjust_price_to_step_decimal,
    )
except ImportError:
    from trading_bot.http_client import requests
    from trading_bot.common import logger
    from trading_bot.candle_store import normalize_candle_time, valid_indicator_candles
    from trading_bot.adapters.base import (
        MSK_TZ,
        TickerInfo,
        adjust_price_to_step_decimal,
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
}

DEFAULT_CACHE_DIR = os.path.join("bot_data", "backtest_cache")
TODAY_CACHE_TTL_SECONDS = 60.0
META_CACHE_TTL_SECONDS = 86400.0


def resolve_timeframe_minutes(timeframe: str | int) -> Tuple[str, int]:
    """Нормализует строковый или числовой таймфрейм к паре (canonical_tf, minutes)."""
    if isinstance(timeframe, int) or (isinstance(timeframe, str) and timeframe.strip().isdigit()):
        mins = max(1, int(timeframe))
        reverse = {1: "M1", 5: "M5", 10: "M10", 15: "M15", 30: "M30", 60: "H1", 240: "H4", 1440: "D"}
        return reverse.get(mins, f"M{mins}"), mins
    tf = str(timeframe or "M5").strip().upper()
    if tf in TIMEFRAME_TO_MINUTES:
        mins = TIMEFRAME_TO_MINUTES[tf]
        canon = {1: "M1", 5: "M5", 10: "M10", 15: "M15", 30: "M30", 60: "H1", 240: "H4", 1440: "D"}.get(mins, tf)
        return canon, mins
    return "M5", 5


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
    Агрегирует список свечей (обычно M1) в целевой таймфрейм в UTC с сохранением хронологии.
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
    """Подготовленный набор данных для прогона бэктеста по 1..3 режимам."""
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
    ticks: List[BacktestTick] = field(default_factory=list)
    ticks_source: str = "none"  # moex_iss_trades | alor_history | synthetic_from_m1 | mixed | none
    cache_hits: Dict[str, Any] = field(default_factory=dict)

    def summary(self) -> Dict[str, Any]:
        real_ticks = sum(1 for t in self.ticks if not t.is_synthetic)
        synth_ticks = len(self.ticks) - real_ticks
        return {
            "ticker": self.ticker,
            "timeframe": self.timeframe,
            "interval_minutes": self.interval_minutes,
            "start_utc": self.start_dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "end_utc": self.end_dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "warmup_m1_count": len(self.warmup_m1_candles),
            "m1_count": len(self.m1_candles),
            "warmup_tf_count": len(self.warmup_tf_candles),
            "tf_count": len(self.tf_candles),
            "ticks_count": len(self.ticks),
            "real_ticks_count": real_ticks,
            "synthetic_ticks_count": synth_ticks,
            "ticks_source": self.ticks_source,
            "lot_size": self.ticker_info.lot_size,
            "price_step": self.ticker_info.price_step,
            "price_scale": self.ticker_info.price_scale,
            "cache_hits": self.cache_hits,
        }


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
    При points_per_candle >= 8 добавляет промежуточные точки шага цены для точного срабатывания
    трейлинг-стопа и лимиток внутри широкой свечи.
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

        # Если запрошено > 4 точек, интерполируем промежуточные точки между ключевыми экстремумами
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
        # Распределяем объём по тикам кратно лоту (если хватает объёма)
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
    Потокобезопасный локальный дисковый кэш исторических данных (по датам в MSK).
    Прошлые закрытые торговые дни кэшируются постоянно, текущий день — с коротким TTL.
    """

    def __init__(self, cache_dir: str = DEFAULT_CACHE_DIR):
        self.cache_dir = cache_dir
        self._lock = threading.RLock()

    def _m1_path(self, ticker: str, msk_day: str) -> str:
        return os.path.join(self.cache_dir, "m1", ticker.upper(), f"{msk_day}.json.gz")

    def _ticks_path(self, ticker: str, msk_day: str) -> str:
        return os.path.join(self.cache_dir, "ticks", ticker.upper(), f"{msk_day}.jsonl.gz")

    def _meta_path(self, ticker: str) -> str:
        return os.path.join(self.cache_dir, "meta", f"{ticker.upper()}.json")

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

    def load_ticker_info(self, ticker: str) -> Optional[TickerInfo]:
        path = self._meta_path(ticker)
        with self._lock:
            if not os.path.exists(path):
                return None
            try:
                if (time_module.time() - os.path.getmtime(path)) > META_CACHE_TTL_SECONDS:
                    return None
                with open(path, "r", encoding="utf-8") as f:
                    d = json.load(f)
                return TickerInfo(
                    ticker=str(d.get("ticker") or ticker.upper()),
                    lot_size=int(d.get("lot_size") or 1),
                    price_step=float(d.get("price_step") or 0.01),
                    price_scale=int(d.get("price_scale") if d.get("price_scale") is not None else 2),
                    can_short=bool(d.get("can_short", True)),
                    class_code=str(d.get("class_code") or "TQBR"),
                    settle_code=str(d.get("settle_code") or "T1"),
                    name=str(d.get("name") or ticker.upper()),
                    currency=str(d.get("currency") or "RUB"),
                )
            except Exception:
                return None

    def save_ticker_info(self, info: TickerInfo) -> None:
        path = self._meta_path(info.ticker)
        with self._lock:
            try:
                os.makedirs(os.path.dirname(path), exist_ok=True)
                tmp = f"{path}.{os.getpid()}.tmp"
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump(asdict(info), f, ensure_ascii=False, indent=2)
                os.replace(tmp, path)
            except Exception as e:
                logger.debug(f"[BacktestCache] Не удалось сохранить meta {info.ticker}: {e}")

    def load_m1_day(self, ticker: str, msk_day: str, ignore_ttl: bool = False) -> Optional[List[Dict[str, Any]]]:
        path = self._m1_path(ticker, msk_day)
        with self._lock:
            if not os.path.exists(path):
                return None
            if not ignore_ttl and not self._is_fresh_for_day(path, msk_day):
                return None
            try:
                with gzip.open(path, "rt", encoding="utf-8") as f:
                    data = json.load(f)
                return data if isinstance(data, list) else None
            except Exception:
                return None

    def save_m1_day(self, ticker: str, msk_day: str, candles: List[Dict[str, Any]]) -> None:
        path = self._m1_path(ticker, msk_day)
        with self._lock:
            try:
                os.makedirs(os.path.dirname(path), exist_ok=True)
                tmp = f"{path}.{os.getpid()}.tmp"
                with gzip.open(tmp, "wt", encoding="utf-8") as f:
                    json.dump(candles, f, ensure_ascii=False)
                os.replace(tmp, path)
            except Exception as e:
                logger.debug(f"[BacktestCache] Не удалось сохранить M1 {ticker}/{msk_day}: {e}")

    def load_ticks_day(self, ticker: str, msk_day: str, ignore_ttl: bool = False) -> Optional[List[BacktestTick]]:
        path = self._ticks_path(ticker, msk_day)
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

    def save_ticks_day(self, ticker: str, msk_day: str, ticks: List[BacktestTick]) -> None:
        path = self._ticks_path(ticker, msk_day)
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
    Унифицированный провайдер исторических данных для 3 режимов бэктеста:
      - mode='m1_fast'      (Режим 1: минутные свечи M1)
      - mode='m1_liquidity' (Режим 2: M1 с разворотом в микро-тики и учётом спреда/объёмов)
      - mode='ticks_real'   (Режим 3: реальные сделки биржи + бесшовный fallback на микро-тики)
    """

    MOEX_BASE = "https://iss.moex.com/iss/engines/stock/markets/shares/boards"
    ALOR_BASE = "https://api.alor.ru"

    def __init__(
        self,
        cache_dir: str = DEFAULT_CACHE_DIR,
        http_session: Optional[Any] = None,
        alor_jwt_token: Optional[str] = None,
    ):
        self.cache = BacktestDataCache(cache_dir=cache_dir)
        self.session = http_session if http_session is not None else requests.Session()
        self.alor_jwt_token = (alor_jwt_token or "").strip() or None

    def get_ticker_info(self, ticker: str, class_code: str = "TQBR") -> TickerInfo:
        clean = str(ticker or "SBER").strip().upper()
        board = str(class_code or "TQBR").strip().upper()

        cached = self.cache.load_ticker_info(clean)
        if cached is not None:
            return cached

        url = f"{self.MOEX_BASE}/{board.lower()}/securities/{clean}.json"
        try:
            resp = self.session.get(url, params={"iss.meta": "off", "iss.only": "securities"}, timeout=6)
            if resp.status_code == 200:
                data = resp.json()
                sec = data.get("securities", {})
                rows = sec.get("data", [])
                cols = sec.get("columns", [])
                if rows and cols:
                    row = dict(zip(cols, rows[0]))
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
            logger.debug(f"[BacktestData] Ошибка загрузки спецификации {clean}: {e}")

        return TickerInfo(ticker=clean, lot_size=1, price_step=0.01, price_scale=2, class_code=board)

    def _fetch_moex_candles_range(
        self,
        ticker: str,
        from_msk_date: str,
        till_msk_date: str,
        iss_interval: int = 1,
        class_code: str = "TQBR",
        max_pages: int = 200,
    ) -> List[Dict[str, Any]]:
        clean = ticker.strip().upper()
        board = str(class_code or "TQBR").strip().lower()
        url = f"{self.MOEX_BASE}/{board}/securities/{clean}/candles.json"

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
            resp = self.session.get(url, params=params, timeout=12)
            if resp.status_code != 200:
                break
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

    def fetch_m1_candles(
        self,
        ticker: str,
        start_dt_utc: datetime,
        end_dt_utc: datetime,
        class_code: str = "TQBR",
        use_cache: bool = True,
    ) -> Tuple[List[Dict[str, Any]], Dict[str, int]]:
        """
        Загружает минутные свечи M1 за [start_dt_utc, end_dt_utc] по дням MSK с кэшированием.
        """
        clean = ticker.strip().upper()
        start_msk_day = start_dt_utc.astimezone(MSK_TZ).date()
        end_msk_day = end_dt_utc.astimezone(MSK_TZ).date()
        today_msk = datetime.now(MSK_TZ).date()

        days: List[date] = []
        cur = start_msk_day
        while cur <= end_msk_day:
            if cur <= today_msk:
                days.append(cur)
            cur += timedelta(days=1)

        all_candles: List[Dict[str, Any]] = []
        missing_days: List[date] = []
        hits = 0
        misses = 0

        for d in days:
            d_str = d.isoformat()
            cached = self.cache.load_m1_day(clean, d_str) if use_cache else None
            if cached is not None:
                hits += 1
                all_candles.extend(cached)
            else:
                misses += 1
                missing_days.append(d)

        # Группируем недостающие дни в непрерывные интервалы для минимизации HTTP-запросов
        if missing_days:
            spans: List[Tuple[date, date]] = []
            span_start = missing_days[0]
            span_prev = missing_days[0]
            for d in missing_days[1:]:
                if (d - span_prev).days <= 3:
                    span_prev = d
                else:
                    spans.append((span_start, span_prev))
                    span_start = d
                    span_prev = d
            spans.append((span_start, span_prev))

            for sp_s, sp_e in spans:
                # Режем слишком широкие интервалы по 14 календарных дней, чтобы не упираться в лимиты MOEX ISS
                chunk_s = sp_s
                while chunk_s <= sp_e:
                    chunk_e = min(sp_e, chunk_s + timedelta(days=13))
                    fetched = self._fetch_moex_candles_range(
                        clean,
                        from_msk_date=chunk_s.isoformat(),
                        till_msk_date=chunk_e.isoformat(),
                        iss_interval=1,
                        class_code=class_code,
                    )
                    by_msk_day: Dict[str, List[Dict[str, Any]]] = {}
                    for bar in fetched:
                        dt_u = parse_utc_datetime(bar.get("time"))
                        if dt_u is None:
                            continue
                        d_key = dt_u.astimezone(MSK_TZ).strftime("%Y-%m-%d")
                        by_msk_day.setdefault(d_key, []).append(bar)

                    # Сохраняем каждый запрошенный день (включая выходные с пустым списком, чтобы не дергать сеть повторно)
                    d_iter = chunk_s
                    while d_iter <= chunk_e:
                        d_key = d_iter.isoformat()
                        day_bars = valid_indicator_candles(by_msk_day.get(d_key, []))
                        if use_cache:
                            self.cache.save_m1_day(clean, d_key, day_bars)
                        if d_iter in missing_days:
                            all_candles.extend(day_bars)
                        d_iter += timedelta(days=1)

                    chunk_s = chunk_e + timedelta(days=1)

        valid_all = valid_indicator_candles(all_candles)
        start_iso = start_dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
        end_iso = end_dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
        filtered = [c for c in valid_all if start_iso <= normalize_candle_time(c.get("time")) <= end_iso]
        return filtered, {"m1_days_hit": hits, "m1_days_miss": misses}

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
        MOEX ISS trades.json возвращает сделки текущей доступной торговой сессии.
        """
        clean = ticker.strip().upper()
        board = str(class_code or "TQBR").strip().lower()
        url = f"{self.MOEX_BASE}/{board}/securities/{clean}/trades.json"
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

    def load_dataset(
        self,
        ticker: str,
        timeframe: str | int = "M5",
        start_dt: Any = None,
        end_dt: Any = None,
        mode: str = "m1_fast",  # m1_fast | m1_liquidity | ticks_real
        warmup_bars: int = 300,
        class_code: str = "TQBR",
        use_cache: bool = True,
        progress_cb: Optional[Callable[[str, int], None]] = None,
    ) -> HistoricalDataset:
        """
        Формирует полный датасет для бэктеста:
          - загружает спецификацию тикера (лот, шаг цены, точность);
          - загружает прогревочные свечи (warm-up) до start_dt;
          - загружает минутные свечи M1 за период [start_dt, end_dt] и агрегирует их в target timeframe;
          - в режимах 'm1_liquidity' и 'ticks_real' готовит поток тиков (реальные + синтетический fallback).
        """
        clean = str(ticker or "SBER").strip().upper()
        canon_tf, tf_mins = resolve_timeframe_minutes(timeframe)
        norm_mode = str(mode or "m1_fast").strip().lower()

        now_utc = datetime.now(timezone.utc)
        end_utc = parse_utc_datetime(end_dt) or now_utc
        # Если передана чистая дата окончания YYYY-MM-DD, включаем весь день до 23:59:59 MSK
        if isinstance(end_dt, str) and len(end_dt.strip()) == 10:
            end_utc = (end_utc.astimezone(MSK_TZ).replace(hour=23, minute=59, second=59)).astimezone(timezone.utc)
        if end_utc > now_utc:
            end_utc = now_utc

        default_days = 1 if norm_mode == "ticks_real" else 14
        start_utc = parse_utc_datetime(start_dt) or (end_utc - timedelta(days=default_days))
        if start_utc >= end_utc:
            start_utc = end_utc - timedelta(days=1)

        if progress_cb:
            progress_cb("Загрузка спецификации инструмента", 10)
        info = self.get_ticker_info(clean, class_code=class_code)

        # 1. Загружаем основной диапазон M1
        if progress_cb:
            progress_cb("Загрузка минутных свечей M1", 30)
        m1_candles, m1_stats = self.fetch_m1_candles(
            clean,
            start_dt_utc=start_utc,
            end_dt_utc=end_utc,
            class_code=class_code,
            use_cache=use_cache,
        )

        # 2. Загружаем warm-up свечи до start_utc (для точного совпадения EMA/MACD/RSI)
        if progress_cb:
            progress_cb("Загрузка истории для прогрева индикаторов", 50)
        warmup_m1: List[Dict[str, Any]] = []
        warmup_tf: List[Dict[str, Any]] = []
        warmup_stats: Dict[str, int] = {"m1_days_hit": 0, "m1_days_miss": 0}
        warmup_end = start_utc - timedelta(seconds=1)
        req_warmup = max(50, int(warmup_bars or 300))

        if tf_mins < 60:
            # На малых ТФ (~500 торговых минут в день) считаем календарный запас с учётом выходных
            est_trading_days = max(2, int((req_warmup * tf_mins) / 480.0) + 2)
            calendar_days = int(est_trading_days * 1.65) + 4
            warmup_start = warmup_end - timedelta(days=calendar_days)
            warmup_m1, warmup_stats = self.fetch_m1_candles(
                clean,
                start_dt_utc=warmup_start,
                end_dt_utc=warmup_end,
                class_code=class_code,
                use_cache=use_cache,
            )
            warmup_tf = aggregate_candles(warmup_m1, tf_mins)[-req_warmup:]
        else:
            # Для H1/H4/D берём часовые/дневные свечи напрямую из MOEX ISS (чтобы не качать полгода M1)
            iss_iv = 24 if tf_mins >= 1440 else 60
            cal_days = max(30, int(req_warmup * (1.7 if iss_iv == 24 else 0.14)) + 20)
            wu_start_msk = (warmup_end.astimezone(MSK_TZ).date() - timedelta(days=cal_days)).isoformat()
            wu_end_msk = warmup_end.astimezone(MSK_TZ).date().isoformat()
            raw_wu = self._fetch_moex_candles_range(
                clean,
                from_msk_date=wu_start_msk,
                till_msk_date=wu_end_msk,
                iss_interval=iss_iv,
                class_code=class_code,
            )
            end_iso = warmup_end.strftime("%Y-%m-%dT%H:%M:%SZ")
            raw_wu = [c for c in raw_wu if normalize_candle_time(c.get("time")) <= end_iso]
            warmup_tf = aggregate_candles(raw_wu, tf_mins)[-req_warmup:]

        tf_candles = aggregate_candles(m1_candles, tf_mins)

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
                day_ticks = self.cache.load_ticks_day(clean, d_str) if use_cache else None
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

                    # Пробуем Alor History при наличии токена, иначе MOEX ISS trades.json (для текущей/последней сессии)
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
                            class_code=class_code,
                            lot_size=info.lot_size,
                        )

                    if real_ticks:
                        has_real = True
                        if use_cache:
                            self.cache.save_ticks_day(clean, d_str, real_ticks)
                        ticks.extend([t for t in real_ticks if start_ms <= t.ts_ms <= end_ms])
                    else:
                        # Бесшовный fallback на синтетические микро-тики по M1, если биржа не отдала старые тики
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
            "m1_days_hit": m1_stats["m1_days_hit"] + warmup_stats["m1_days_hit"],
            "m1_days_miss": m1_stats["m1_days_miss"] + warmup_stats["m1_days_miss"],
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
            ticks=ticks,
            ticks_source=ticks_source,
            cache_hits=cache_hits,
        )
