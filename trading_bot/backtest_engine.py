# -*- coding: utf-8 -*-
"""
trading_bot/backtest_engine.py
Исторический движок бэктестирования для стратегий Botik:
  - 'antigeil' (LongBot — мартингейл / сетка усреднений из martingale_v3.py)
  - 'multik'   (MABot — MA Cross / MA Divergence / MACD / MACD Histogram / RSI из trading_bot/ma_bot.py)
  - 'futures'  (FuturesBot — срочный рынок MOEX FORTS SPBFUT/RFUD из trading_bot/futures_bot.py)

Поддерживает 4 режима исполнения:
  1. 'tf_closed'    — быстрый двухслойный прогон по закрытым свечам старшего ТФ с условным спуском на младший ТФ (Breakeven, Adverse Exit, Trailing Stop, TP/усреднения).
  2. 'm1_fast'      — быстрый прогон по минутным свечам OHLC (O -> L/H -> H/L -> C).
  3. 'm1_liquidity' — гибридный прогон по внутриминутным микро-тикам (спред, комиссии, ликвидность, частичные исполнения).
  4. 'ticks_real'   — точный пошаговый прогон по реальным биржевым сделкам (AllTrades) с fallback на M1 микро-тики.

Изолирован от боевых файлов (bot_data/*/state.json), сетевых уведомлений (Telegram/Push) и реальных счетов брокеров.
"""

from __future__ import annotations

import argparse
import builtins
import ctypes
import json
import logging
import os
import signal
import sys
import time as time_module
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

try:
    from .adapters.backtest_adapter import (
        BROKER_DEFAULT_COMMISSION,
        BROKER_DEFAULT_FUTURES_COMMISSION,
        BacktestExchangeAdapter,
    )
    from .adapters.base import MSK_TZ, TickerInfo, is_futures_class_code
    from .backtest_data import (
        BacktestDataProvider,
        BacktestTick,
        DEFAULT_CACHE_DIR,
        HistoricalDataset,
        bucket_dt_utc,
        parse_utc_datetime,
    )
    from .candle_store import (
        calculate_macd_series,
        calculate_rsi_series,
        calculate_sma_series,
        calculate_tema_series,
    )
    from .common import logger as _bot_logger
except ImportError:
    from trading_bot.adapters.backtest_adapter import (
        BROKER_DEFAULT_COMMISSION,
        BROKER_DEFAULT_FUTURES_COMMISSION,
        BacktestExchangeAdapter,
    )
    from trading_bot.adapters.base import MSK_TZ, TickerInfo, is_futures_class_code
    from trading_bot.backtest_data import (
        BacktestDataProvider,
        BacktestTick,
        DEFAULT_CACHE_DIR,
        HistoricalDataset,
        bucket_dt_utc,
        parse_utc_datetime,
    )
    from trading_bot.candle_store import (
        calculate_macd_series,
        calculate_rsi_series,
        calculate_sma_series,
        calculate_tema_series,
    )
    from trading_bot.common import logger as _bot_logger


_REAL_DATETIME = datetime
_REAL_TIME_FN = time_module.time
_REAL_SLEEP_FN = time_module.sleep


class SimulatedClockContext:
    """
    Контекстный менеджер виртуального времени и изоляции уведомлений для бэктеста.
    Синхронно подменяет time.time, time.sleep, datetime.now/utcnow и emit_trading_event
    в модулях торговых ботов и гарантированно восстанавливает оригиналы при выходе.
    """

    def __init__(self, initial_dt_utc: Optional[datetime] = None):
        dt = initial_dt_utc or _REAL_DATETIME(2026, 1, 1, 7, 0, 0, tzinfo=timezone.utc)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        else:
            dt = dt.astimezone(timezone.utc)
        self.ts: float = float(dt.timestamp())
        self._saved_modules_dt: List[Tuple[Any, str, Any]] = []
        self._saved_emit: List[Tuple[Any, str, Any]] = []
        self._saved_log_levels: List[Tuple[logging.Logger, int]] = []
        self._active = False

    def set_dt(self, dt_utc: datetime) -> None:
        if dt_utc.tzinfo is None:
            dt_utc = dt_utc.replace(tzinfo=timezone.utc)
        else:
            dt_utc = dt_utc.astimezone(timezone.utc)
        self.ts = float(dt_utc.timestamp())

    def set_ts_ms(self, ts_ms: int) -> None:
        self.ts = float(ts_ms) / 1000.0

    def now_utc(self) -> datetime:
        return _REAL_DATETIME.fromtimestamp(self.ts, tz=timezone.utc)

    def _build_sim_datetime_cls(self):
        clock_ref = self

        class _SimDatetimeMeta(type):
            def __instancecheck__(cls, instance: Any) -> bool:
                return builtins.isinstance(instance, _REAL_DATETIME)

            def __subclasscheck__(cls, subclass: type) -> bool:
                return builtins.issubclass(subclass, _REAL_DATETIME)

        class _SimDatetime(_REAL_DATETIME, metaclass=_SimDatetimeMeta):
            @classmethod
            def now(cls, tz=None):
                dt = _REAL_DATETIME.fromtimestamp(clock_ref.ts, tz=timezone.utc)
                if tz is None:
                    return dt.replace(tzinfo=None)
                return dt.astimezone(tz)

            @classmethod
            def utcnow(cls):
                return _REAL_DATETIME.fromtimestamp(clock_ref.ts, tz=timezone.utc).replace(tzinfo=None)

        return _SimDatetime

    def __enter__(self) -> "SimulatedClockContext":
        clock_ref = self
        sim_dt_cls = self._build_sim_datetime_cls()

        # Импортируем модули заранее до патчинга
        import martingale_v3
        import trading_bot.base_bot as base_bot_mod
        import trading_bot.ma_bot as ma_bot_mod
        import trading_bot.futures_bot as futures_bot_mod
        import trading_bot.common as common_mod
        import trading_bot.utils as utils_mod
        import trading_bot.adapters.base as adapter_base_mod

        def _sim_time() -> float:
            return clock_ref.ts

        def _sim_sleep(_sec: float = 0.0) -> None:
            return None

        time_module.time = _sim_time
        time_module.sleep = _sim_sleep

        dt_targets = [
            martingale_v3,
            base_bot_mod,
            ma_bot_mod,
            futures_bot_mod,
            utils_mod,
            adapter_base_mod,
        ]
        self._saved_modules_dt = []
        for mod in dt_targets:
            if hasattr(mod, "datetime"):
                self._saved_modules_dt.append((mod, "datetime", getattr(mod, "datetime")))
                setattr(mod, "datetime", sim_dt_cls)

        def _noop_emit(*_args, **_kwargs):
            return None

        emit_targets = [martingale_v3, base_bot_mod, ma_bot_mod, futures_bot_mod, common_mod]
        self._saved_emit = []
        for mod in emit_targets:
            if hasattr(mod, "emit_trading_event"):
                self._saved_emit.append((mod, "emit_trading_event", getattr(mod, "emit_trading_event")))
                setattr(mod, "emit_trading_event", _noop_emit)

        # Понижаем шум логов при массовом прогоне свечей/тиков (оставляем WARNING+)
        self._saved_log_levels = []
        for lname in ("Botik", "LongBot", "martingale", "trading_bot"):
            lg = logging.getLogger(lname)
            self._saved_log_levels.append((lg, lg.level))
            if lg.level == logging.NOTSET or lg.level < logging.WARNING:
                lg.setLevel(logging.WARNING)
        if _bot_logger.level < logging.WARNING:
            self._saved_log_levels.append((_bot_logger, _bot_logger.level))
            _bot_logger.setLevel(logging.WARNING)

        self._active = True
        return self

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:
        time_module.time = _REAL_TIME_FN
        time_module.sleep = _REAL_SLEEP_FN

        for mod, attr, orig in reversed(self._saved_modules_dt):
            try:
                setattr(mod, attr, orig)
            except Exception:
                pass
        self._saved_modules_dt.clear()

        for mod, attr, orig in reversed(self._saved_emit):
            try:
                setattr(mod, attr, orig)
            except Exception:
                pass
        self._saved_emit.clear()

        for lg, orig_lvl in reversed(self._saved_log_levels):
            try:
                lg.setLevel(orig_lvl)
            except Exception:
                pass
        self._saved_log_levels.clear()
        self._active = False


def _pick(cfg: Dict[str, Any], *keys: str, default: Any = None) -> Any:
    for k in keys:
        if k in cfg and cfg[k] is not None:
            return cfg[k]
    return default


def _to_bool(val: Any, default: bool = False) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return bool(val)
    return str(val).strip().lower() in ("1", "true", "yes", "on", "да")


def _normalize_strategy(config: Dict[str, Any]) -> str:
    raw = str(_pick(config, "strategy", "bot_type", "botType", default="")).strip().lower()
    if raw in ("futures", "forts", "spbfut", "futures_bot", "rfud"):
        return "futures"
    if raw in ("multik", "ma", "ma_bot", "indicators"):
        return "multik"
    if raw in ("antigeil", "martingale", "long", "longbot"):
        return "antigeil"
    if is_futures_class_code(_pick(config, "class_code", "classCode")):
        return "futures"
    if (
        "strategies" in config
        or "fast_period" in config
        or "fastPeriod" in config
        or "use_elliott" in config
        or "useElliott" in config
        or "use_tema" in config
        or "useTema" in config
    ):
        return "multik"
    return "antigeil"


def _normalize_mode(raw_mode: Any) -> str:
    m = str(raw_mode or "m1_fast").strip().lower()
    if m in ("m1_fast", "m1_liquidity", "ticks_real", "tf_closed"):
        return m
    if m in ("simplified", "closed_candles", "tf_fast", "candles_tf"):
        return "tf_closed"
    if m in ("fast", "m1", "candles"):
        return "m1_fast"
    if m in ("liquidity", "hybrid", "micro_ticks"):
        return "m1_liquidity"
    if m in ("ticks", "real_ticks", "alltrades"):
        return "ticks_real"
    return "m1_fast"


def _downsample_equity_curve(points: List[Dict[str, Any]], max_points: int = 400) -> List[Dict[str, Any]]:
    """
    Сжимает кривую доходности до <= max_points точек, сохраняя первую/последнюю точки,
    максимальную просадку и локальный пик капитала.
    """
    n = len(points)
    if n <= max_points:
        return list(points)

    must_keep = {0, n - 1}
    max_eq_idx = max(range(n), key=lambda i: float(points[i].get("equity", 0.0)))
    max_dd_idx = max(range(n), key=lambda i: float(points[i].get("drawdown_pct", 0.0)))
    must_keep.add(max_eq_idx)
    must_keep.add(max_dd_idx)

    step = (n - 1) / float(max(2, max_points - 1))
    chosen = set(must_keep)
    for k in range(max_points):
        idx = min(n - 1, int(round(k * step)))
        chosen.add(idx)

    return [points[i] for i in sorted(chosen)]


class _MultikTradeRecorder:
    """
    Реконструирует аккуратную таблицу завершённых сделок Multik / Futures из фактических биржевых
    исполнений адаптера (fills_log) и причины закрытия, зафиксированной ботом (_last_close_reason).
    """

    def __init__(
        self,
        initial_cash: float,
        point_multiplier: float = 1.0,
        is_futures: bool = False,
        fallback_margin_unit: float = 0.0,
    ):
        self.initial_cash = max(1.0, float(initial_cash))
        self.is_futures = bool(is_futures)
        self.point_multiplier = max(1e-9, float(point_multiplier or 1.0)) if self.is_futures else 1.0
        self.fallback_margin_unit = max(0.0, float(fallback_margin_unit or 0.0))
        self.open_side: Optional[str] = None  # "LONG" | "SHORT"
        self.open_qty: float = 0.0
        self.open_cost: float = 0.0
        self.open_margin: float = 0.0
        self.open_comm: float = 0.0
        self.open_time: Optional[str] = None
        self.open_ts_ms: int = 0
        self.open_entry_reason: Optional[str] = None
        self.open_entry_sources: List[str] = []
        self.closed_trades: List[Dict[str, Any]] = []

    def process_fill(
        self,
        fill: Dict[str, Any],
        entry_reason_hint: Optional[str] = None,
        entry_sources_hint: Optional[List[str]] = None,
        close_reason_hint: Optional[str] = None,
        close_sources_hint: Optional[List[str]] = None,
    ) -> None:
        side = str(fill.get("side") or "").strip().upper()
        qty = float(fill.get("quantity") or 0.0)
        price = float(fill.get("price") or 0.0)
        comm = float(fill.get("commission") or 0.0)
        fill_time = str(fill.get("time") or "")
        fill_ts_ms = int(fill.get("ts_ms") or 0)
        if qty <= 0 or price <= 0 or side not in ("BUY", "SELL"):
            return

        fill_margin = float(fill.get("margin_used") or 0.0)
        if self.is_futures and fill_margin <= 0 and self.fallback_margin_unit > 0:
            fill_margin = qty * self.fallback_margin_unit

        # 1. Плоская позиция или добор в текущую сторону
        if self.open_side is None or self.open_qty <= 1e-9:
            self.open_side = "LONG" if side == "BUY" else "SHORT"
            self.open_qty = qty
            self.open_cost = qty * price
            self.open_margin = fill_margin if self.is_futures else 0.0
            self.open_comm = comm
            self.open_time = fill_time
            self.open_ts_ms = fill_ts_ms
            self.open_entry_reason = entry_reason_hint or "indicator"
            self.open_entry_sources = list(entry_sources_hint or [])
            return

        if (self.open_side == "LONG" and side == "BUY") or (self.open_side == "SHORT" and side == "SELL"):
            self.open_qty += qty
            self.open_cost += qty * price
            if self.is_futures:
                self.open_margin += fill_margin
            self.open_comm += comm
            if entry_sources_hint:
                for src in entry_sources_hint:
                    if src and src not in self.open_entry_sources:
                        self.open_entry_sources.append(src)
            if not self.open_entry_reason and entry_reason_hint:
                self.open_entry_reason = entry_reason_hint
            return

        # 2. Закрытие (полное, частичное или с переворотом)
        closed_qty = min(qty, self.open_qty)
        avg_entry = self.open_cost / self.open_qty if self.open_qty > 0 else price
        entry_comm_share = self.open_comm * (closed_qty / self.open_qty) if self.open_qty > 0 else 0.0
        exit_comm_share = comm * (closed_qty / qty) if qty > 0 else 0.0
        total_comm = entry_comm_share + exit_comm_share

        mult = self.point_multiplier if self.is_futures else 1.0
        if self.open_side == "LONG":
            gross_pnl = (price - avg_entry) * closed_qty * mult
        else:
            gross_pnl = (avg_entry - price) * closed_qty * mult
        net_pnl = gross_pnl - total_comm
        if self.is_futures:
            closed_margin = (self.open_margin * (closed_qty / self.open_qty)) if self.open_qty > 0 else 0.0
            if closed_margin <= 0 and self.fallback_margin_unit > 0:
                closed_margin = self.fallback_margin_unit * closed_qty
            denom = closed_margin if closed_margin > 0 else (avg_entry * closed_qty * mult)
            pnl_pct = (net_pnl / denom * 100.0) if denom > 0 else 0.0
        else:
            closed_margin = 0.0
            entry_notional = avg_entry * closed_qty
            pnl_pct = (net_pnl / entry_notional * 100.0) if entry_notional > 0 else 0.0

        is_partial = closed_qty < (self.open_qty - 1e-6)
        dur_min = round(max(0.0, (fill_ts_ms - self.open_ts_ms) / 60_000.0), 2) if (fill_ts_ms and self.open_ts_ms) else 0.0

        self.closed_trades.append({
            "id": len(self.closed_trades) + 1,
            "side": self.open_side,
            "entry_time": self.open_time,
            "exit_time": fill_time,
            "entry_ts_ms": self.open_ts_ms,
            "exit_ts_ms": fill_ts_ms,
            "duration_minutes": dur_min,
            "entry_price": round(avg_entry, 6),
            "exit_price": round(price, 6),
            "quantity": int(round(closed_qty)),
            "pnl_rub": round(net_pnl, 2),
            "pnl_pct": round(pnl_pct, 3),
            "commission": round(total_comm, 4),
            "entry_reason": self.open_entry_reason or "indicator",
            "entry_sources": list(self.open_entry_sources),
            "exit_reason": close_reason_hint or "indicator",
            "exit_sources": list(close_sources_hint or []),
            "is_partial": is_partial,
        })

        rem_open = self.open_qty - closed_qty
        if rem_open > 1e-6:
            ratio = rem_open / self.open_qty
            self.open_qty = rem_open
            self.open_cost *= ratio
            if self.is_futures:
                self.open_margin = max(0.0, self.open_margin - closed_margin)
            self.open_comm = max(0.0, self.open_comm - entry_comm_share)
        else:
            overflow = qty - closed_qty
            if overflow > 1e-6:
                overflow_margin = float(fill.get("margin_used") or 0.0)
                if self.is_futures and overflow_margin <= 0 and self.fallback_margin_unit > 0:
                    overflow_margin = overflow * self.fallback_margin_unit
                self.open_side = "LONG" if side == "BUY" else "SHORT"
                self.open_qty = overflow
                self.open_cost = overflow * price
                self.open_margin = overflow_margin if self.is_futures else 0.0
                self.open_comm = max(0.0, comm - exit_comm_share)
                self.open_time = fill_time
                self.open_ts_ms = fill_ts_ms
                self.open_entry_reason = entry_reason_hint or "reverse"
                self.open_entry_sources = list(entry_sources_hint or close_sources_hint or [])
            else:
                self.open_side = None
                self.open_qty = 0.0
                self.open_cost = 0.0
                self.open_margin = 0.0
                self.open_comm = 0.0
                self.open_time = None
                self.open_ts_ms = 0
                self.open_entry_reason = None
                self.open_entry_sources = []


def _compute_common_metrics(
    initial_cash: float,
    final_equity: float,
    adapter: BacktestExchangeAdapter,
    closed_trades: List[Dict[str, Any]],
    first_price: float,
    last_price: float,
) -> Dict[str, Any]:
    net_profit_rub = final_equity - initial_cash
    net_profit_pct = (net_profit_rub / initial_cash * 100.0) if initial_cash > 0 else 0.0
    buy_and_hold_pct = ((last_price - first_price) / first_price * 100.0) if (first_price > 0 and last_price > 0) else 0.0

    wins = [t for t in closed_trades if float(t.get("pnl_rub", 0.0)) > 0.0]
    losses = [t for t in closed_trades if float(t.get("pnl_rub", 0.0)) < 0.0]
    total_tr = len(closed_trades)
    win_rate = (len(wins) / total_tr * 100.0) if total_tr > 0 else 0.0

    gross_profit = sum(float(t["pnl_rub"]) for t in wins)
    gross_loss = abs(sum(float(t["pnl_rub"]) for t in losses))
    if gross_loss > 0:
        profit_factor: Optional[float] = round(gross_profit / gross_loss, 3)
    elif gross_profit > 0:
        profit_factor = 999.0
    else:
        profit_factor = 0.0

    avg_win = (gross_profit / len(wins)) if wins else 0.0
    avg_loss = (-gross_loss / len(losses)) if losses else 0.0

    return {
        "initial_cash": round(initial_cash, 2),
        "final_equity": round(final_equity, 2),
        "net_profit_rub": round(net_profit_rub, 2),
        "net_profit_pct": round(net_profit_pct, 2),
        "realized_pnl_rub": round(adapter.realized_pnl, 2),
        "unrealized_pnl_rub": round(net_profit_rub - adapter.realized_pnl, 2),
        "total_commission_rub": round(adapter.total_commission_paid, 2),
        "max_drawdown_rub": round(adapter.max_drawdown_rub, 2),
        "max_drawdown_pct": round(adapter.max_drawdown_pct, 2),
        "buy_and_hold_pct": round(buy_and_hold_pct, 2),
        "total_trades": total_tr,
        "win_trades": len(wins),
        "loss_trades": len(losses),
        "win_rate_pct": round(win_rate, 2),
        "profit_factor": profit_factor,
        "avg_win_rub": round(avg_win, 2),
        "avg_loss_rub": round(avg_loss, 2),
        "total_fills": len(adapter.fills_log),
    }


def _enrich_longbot_trades(
    raw_trades: List[Dict[str, Any]],
    fills_log: List[Dict[str, Any]],
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], Optional[int]]:
    """
    Связывает записи LongBot._backtest_trades с adapter.fills_log для точных комиссий
    (без повторного суммирования при частичных исполнениях одного orderId)
    и формирует список завершённых циклов / частичных закрытий (Вариант Б) для отчёта.
    Возвращает: (enriched_fills, closed_cycles, open_cycle_ts_ms).
    """
    from collections import deque

    # Индексируем уникальные fill-объекты с общим счётчиком оставшегося объёма/комиссии,
    # чтобы одна и та же запись fill не учитывалась дважды по order_id и client_order_id.
    fill_entries: List[Dict[str, Any]] = []
    oid_queues: Dict[str, Any] = {}
    for fl in fills_log:
        entry = {
            "qty_left": int(fl.get("quantity") or 0),
            "comm_left": float(fl.get("commission", 0.0) or 0.0),
            "ts_ms": int(fl.get("ts_ms", 0) or 0),
            "consumed": False,
        }
        fill_entries.append(entry)
        oid_k = str(fl.get("order_id") or "")
        cid_k = str(fl.get("client_order_id") or "")
        if oid_k:
            oid_queues.setdefault(oid_k, deque()).append(entry)
        if cid_k and cid_k != oid_k:
            oid_queues.setdefault(cid_k, deque()).append(entry)

    def _consume_fill_metrics(order_key: str, trade_qty: int) -> Tuple[float, int]:
        q = oid_queues.get(order_key)
        if not q:
            return 0.0, 0
        # Снимаем уже полностью использованные записи из головы очереди
        while q and (q[0]["consumed"] or (q[0]["qty_left"] <= 0 and q[0]["comm_left"] <= 1e-12)):
            q.popleft()
        if not q:
            return 0.0, 0

        ts_out = int(q[0]["ts_ms"] or 0)
        if trade_qty <= 0:
            item = q.popleft()
            item["consumed"] = True
            return float(item["comm_left"]), ts_out

        need = int(trade_qty)
        total_comm = 0.0
        while q and need > 0:
            item = q[0]
            if item["consumed"]:
                q.popleft()
                continue
            avail = int(item["qty_left"])
            if avail <= 0:
                total_comm += float(item["comm_left"])
                item["comm_left"] = 0.0
                item["consumed"] = True
                q.popleft()
                continue
            if avail <= need:
                total_comm += float(item["comm_left"])
                need -= avail
                item["qty_left"] = 0
                item["comm_left"] = 0.0
                item["consumed"] = True
                q.popleft()
            else:
                ratio = float(need) / float(avail)
                part_comm = float(item["comm_left"]) * ratio
                total_comm += part_comm
                item["qty_left"] = avail - need
                item["comm_left"] = max(0.0, float(item["comm_left"]) - part_comm)
                need = 0
        return total_comm, ts_out

    enriched_fills: List[Dict[str, Any]] = []
    closed_cycles: List[Dict[str, Any]] = []

    cycle_open_ts_ms: Optional[int] = None
    cycle_open_time: Optional[str] = None
    cycle_entry_qty: int = 0
    cycle_entry_cost: float = 0.0
    cycle_entry_comm: float = 0.0
    cycle_max_step: int = 0

    for tr in raw_trades:
        rec = dict(tr)
        oid = str(rec.get("orderId") or "")
        qty = int(rec.get("quantity") or 0)
        comm, ts_ms = _consume_fill_metrics(oid, qty)
        if not ts_ms and rec.get("createdAt"):
            dt_p = parse_utc_datetime(rec["createdAt"])
            if dt_p:
                ts_ms = int(dt_p.timestamp() * 1000)

        rec["commission"] = round(comm, 4)
        rec["ts_ms"] = ts_ms
        enriched_fills.append(rec)

        t_type = str(rec.get("tradeType") or "")
        side = str(rec.get("side") or "").upper()
        price = float(rec.get("price") or 0.0)
        step = int(rec.get("step") or 0) if rec.get("step") is not None else 0

        if side == "BUY" or t_type in ("start", "averaging"):
            if cycle_open_ts_ms is None:
                cycle_open_ts_ms = ts_ms
                cycle_open_time = rec.get("createdAt")
                cycle_entry_qty = 0
                cycle_entry_cost = 0.0
                cycle_entry_comm = 0.0
                cycle_max_step = 0
            cycle_entry_qty += qty
            cycle_entry_cost += qty * price
            cycle_entry_comm += comm
            cycle_max_step = max(cycle_max_step, step)
        elif side == "SELL" or t_type in ("take_profit", "take_profit_partial"):
            is_partial_tp = (t_type == "take_profit_partial") or (
                cycle_entry_qty > 0 and 0 < qty < cycle_entry_qty
            )
            avg_in = (cycle_entry_cost / cycle_entry_qty) if cycle_entry_qty > 0 else float(rec.get("entryPrice") or price)
            sold_ratio = min(1.0, float(qty) / float(cycle_entry_qty)) if (cycle_entry_qty > 0 and qty > 0) else 1.0
            alloc_entry_comm = cycle_entry_comm * sold_ratio

            gross = (price - avg_in) * qty
            net = gross - alloc_entry_comm - comm
            base_notional = avg_in * qty
            pnl_pct = (net / base_notional * 100.0) if base_notional > 0 else float(rec.get("realizedPnlPct") or 0.0)
            dur_h = round(max(0.0, (ts_ms - (cycle_open_ts_ms or ts_ms)) / 3_600_000.0), 3)
            dur_min = round(dur_h * 60.0, 2)
            closed_cycles.append({
                "id": len(closed_cycles) + 1,
                "side": "LONG",
                "entry_time": cycle_open_time or rec.get("createdAt"),
                "exit_time": rec.get("createdAt"),
                "entry_ts_ms": cycle_open_ts_ms or ts_ms,
                "exit_ts_ms": ts_ms,
                "duration_minutes": dur_min,
                "duration_hours": dur_h,
                "entry_price": round(avg_in, 6),
                "exit_price": round(price, 6),
                "quantity": qty,
                "steps_used": cycle_max_step + 1,
                "max_step": cycle_max_step,
                "pnl_rub": round(net, 2),
                "pnl_pct": round(pnl_pct, 3),
                "commission": round(alloc_entry_comm + comm, 4),
                "exit_reason": "take_profit_partial" if is_partial_tp else "take_profit",
                "is_partial": bool(is_partial_tp),
            })

            if is_partial_tp and cycle_entry_qty > qty:
                cycle_entry_qty -= qty
                cycle_entry_cost = max(0.0, cycle_entry_cost - avg_in * qty)
                cycle_entry_comm = max(0.0, cycle_entry_comm - alloc_entry_comm)
            else:
                cycle_open_ts_ms = None
                cycle_open_time = None
                cycle_entry_qty = 0
                cycle_entry_cost = 0.0
                cycle_entry_comm = 0.0
                cycle_max_step = 0

    return enriched_fills, closed_cycles, cycle_open_ts_ms


def _build_antigeil_config(config: Dict[str, Any]) -> Dict[str, Any]:
    wallet_e = float(_pick(config, "E", "wallet", "budget", default=50000.0))
    raw_risk_mode = str(_pick(config, "riskMode", "risk_mode", default="low") or "low").strip().lower()
    risk_mode = "high" if raw_risk_mode == "high" else "low"
    return {
        "id": str(_pick(config, "bot_id", "botId", "id", default="backtest_long")),
        "name": str(_pick(config, "name", default=f"Бэктест {config.get('ticker', 'SBER')}")),
        "ticker": str(_pick(config, "ticker", default="SBER")).strip().upper(),
        "broker": "backtest",
        "riskMode": risk_mode,
        "E": wallet_e,
        "P": float(_pick(config, "P", "drop", "dropPercent", default=5.0 if risk_mode == "high" else 1.0)),
        "Z": float(_pick(config, "Z", "tp", "takeProfit", "tpPercent", default=5.0 if risk_mode == "high" else 0.8)),
        "C": 1.0 if risk_mode == "high" else float(_pick(config, "C", "multiplier", default=0.8)),
        "orderType": str(_pick(config, "orderType", "order_type", default="market")).strip().lower(),
        "startAmountM": float(_pick(config, "startAmountM", "startAmount", "start_amount", default=0.0)),
        "startLots": int(_pick(config, "startLots", "start_lots", default=0)),
        "maxStartPriceDeviation": float(_pick(config, "maxStartPriceDeviation", "max_start_price_deviation", default=0.005)),
        "startOrderTimeout": float(_pick(config, "startOrderTimeout", "start_order_timeout", default=30.0)),
        "backtest_mode": True,
    }


def _build_mabot_kwargs(
    config: Dict[str, Any],
    adapter: BacktestExchangeAdapter,
    interval_minutes: int,
    canon_tf: str,
    closed_candles_only: bool = False,
) -> Dict[str, Any]:
    strategies = _pick(config, "strategies", default=None)
    if strategies is not None and not isinstance(strategies, list):
        strategies = [s.strip() for s in str(strategies).split(",") if s.strip()]
    elif isinstance(strategies, list):
        strategies = [str(s).strip() for s in strategies if str(s).strip()]

    use_ma_raw = _pick(config, "use_ma", "useMa", default=None)
    if use_ma_raw is not None:
        use_ma_val = _to_bool(use_ma_raw, True)
    elif strategies is not None:
        use_ma_val = any(str(s).lower().startswith("ma_") for s in strategies)
    else:
        use_ma_val = True

    tema_period_raw = _pick(config, "tema_period", "temaPeriod", default=9)
    tema_long_raw = _pick(config, "tema_long_bars", "temaLongBars", default=3)
    tema_short_raw = _pick(config, "tema_short_bars", "temaShortBars", default=1)
    tema_flat_raw = _pick(config, "tema_flat_exit_bars", "temaFlatExitBars", default=0)

    return {
        "refresh_token": "backtest",
        "ticker": str(_pick(config, "ticker", default="SBER")).strip().upper(),
        "fast_period": int(_pick(config, "fast_period", "fastPeriod", default=9)),
        "slow_period": int(_pick(config, "slow_period", "slowPeriod", default=21)),
        "interval_minutes": int(interval_minutes),
        "max_position_percent": float(_pick(config, "max_position_percent", "maxPositionPercent", default=50.0)),
        "trade_mode": str(_pick(config, "trade_mode", "tradeMode", default="long")).strip().lower(),
        "order_type": str(_pick(config, "order_type", "orderType", default="market")).strip().lower(),
        "clear_console": False,
        "strategies": strategies,
        "signal_combine_mode": str(_pick(config, "signal_combine_mode", "signalCombineMode", default="any")).strip().lower(),
        "strategy_weights": _pick(config, "strategy_weights", "strategyWeights", default=None),
        "ma_strategy": str(_pick(config, "ma_strategy", "maStrategy", default="cross")).strip().lower(),
        "divergence_percent": float(_pick(config, "divergence_percent", "divergencePercent", default=0.5)),
        "divergence_entry_distance": float(_pick(config, "divergence_entry_distance", "divergenceEntryDistance", default=0.01)),
        "ma_hysteresis": max(0.0, float(_pick(config, "ma_hysteresis", "maHysteresis", default=0.0) or 0.0)),
        "macd_hysteresis": max(0.0, float(_pick(config, "macd_hysteresis", "macdHysteresis", default=0.0) or 0.0)),
        "use_ma": use_ma_val,
        "use_macd": _to_bool(_pick(config, "use_macd", "useMacd", default=False), False),
        "use_macd_hist": _to_bool(_pick(config, "use_macd_hist", "useMacdHist", default=False), False),
        "macd_fast": int(_pick(config, "macd_fast", "macdFast", default=12)),
        "macd_slow": int(_pick(config, "macd_slow", "macdSlow", default=26)),
        "macd_signal": int(_pick(config, "macd_signal", "macdSignal", default=9)),
        "hist_bars_threshold": int(_pick(config, "hist_bars_threshold", "histBarsThreshold", default=3)),
        "adverse_exit_percent": float(_pick(config, "adverse_exit_percent", "adverseExitPercent", default=0.7)),
        "use_trailing_stop": _to_bool(_pick(config, "use_trailing_stop", "useTrailingStop", default=False), False),
        "use_breakeven": _to_bool(_pick(config, "use_breakeven", "useBreakeven", default=False), False),
        "breakeven_percent": float(_pick(config, "breakeven_percent", "breakevenPercent", default=1.5)),
        "use_bias": _to_bool(_pick(config, "use_bias", "useBias", default=False), False),
        "use_rsi": _to_bool(_pick(config, "use_rsi", "useRsi", default=False), False),
        "rsi_period": int(_pick(config, "rsi_period", "rsiPeriod", default=14)),
        "rsi_overbought": float(_pick(config, "rsi_overbought", "rsiOverbought", default=70.0)),
        "rsi_oversold": float(_pick(config, "rsi_oversold", "rsiOversold", default=30.0)),
        "use_elliott": (
            _to_bool(_pick(config, "use_elliott", "useElliott", default=False), False)
            or any("elliott" in str(s).lower() for s in (strategies or []))
        ),
        "elliott_zigzag_pct": max(
            0.05, float(_pick(config, "elliott_zigzag_pct", "elliottZigzagPct", default=0.8) or 0.8)
        ),
        "elliott_pivot_bars": max(
            1, int(_pick(config, "elliott_pivot_bars", "elliottPivotBars", default=3) or 3)
        ),
        "elliott_cluster_tolerance_pct": max(
            0.05,
            float(_pick(config, "elliott_cluster_tolerance_pct", "elliottClusterTolerancePct", default=0.45) or 0.45),
        ),
        "elliott_require_confirmation": _to_bool(
            _pick(config, "elliott_require_confirmation", "elliottRequireConfirmation", default=True),
            True,
        ),
        "use_tema": (
            _to_bool(_pick(config, "use_tema", "useTema", default=False), False)
            or any(str(s).lower() == "tema" for s in (strategies or []))
        ),
        "tema_period": max(1, min(50, int(tema_period_raw if tema_period_raw is not None else 9))),
        "tema_long_bars": max(1, min(10, int(tema_long_raw if tema_long_raw is not None else 3))),
        "tema_short_bars": max(1, min(10, int(tema_short_raw if tema_short_raw is not None else 1))),
        "tema_flat_exit_bars": max(0, min(10, int(tema_flat_raw if tema_flat_raw is not None else 0))),
        "use_candle_subscription": False,
        "candle_timeframe": canon_tf,
        "bot_id": str(_pick(config, "bot_id", "botId", "id", default="backtest_multik")),
        "name": str(_pick(config, "name", default=f"Бэктест {config.get('ticker', 'SBER')}")),
        "adapter": adapter,
        "broker": "backtest",
        "backtest_mode": True,
        "closed_candles_only": bool(closed_candles_only),
    }


def _build_futures_kwargs(
    config: Dict[str, Any],
    adapter: BacktestExchangeAdapter,
    interval_minutes: int,
    canon_tf: str,
    closed_candles_only: bool = False,
    class_code: str = "SPBFUT",
) -> Dict[str, Any]:
    kwargs = _build_mabot_kwargs(
        config=config,
        adapter=adapter,
        interval_minutes=interval_minutes,
        canon_tf=canon_tf,
        closed_candles_only=closed_candles_only,
    )
    kwargs["bot_id"] = str(_pick(config, "bot_id", "botId", "id", default="backtest_futures"))
    kwargs["trade_mode"] = str(_pick(config, "trade_mode", "tradeMode", default="both")).strip().lower()
    kwargs["class_code"] = class_code if is_futures_class_code(class_code) else "SPBFUT"
    kwargs["bot_type"] = "futures"

    max_c_raw = _pick(config, "max_contracts", "maxContracts", default=None)
    kwargs["max_contracts"] = int(max_c_raw) if (max_c_raw is not None and int(max_c_raw) > 0) else None

    close_exp_raw = _pick(config, "close_before_expiration_days", "closeBeforeExpirationDays", default=1)
    kwargs["close_before_expiration_days"] = max(0, int(close_exp_raw if close_exp_raw is not None else 1))

    kwargs["auto_close_on_expiration"] = _to_bool(
        _pick(config, "auto_close_on_expiration", "autoCloseOnExpiration", default=True),
        True,
    )

    kwargs["allow_min_one_contract"] = _to_bool(
        _pick(config, "allow_min_one_contract", "allowMinOneContract", default=False),
        False,
    )

    avoid_clr_raw = _pick(config, "avoid_clearing_minutes", "avoidClearingMinutes", default=2)
    kwargs["avoid_clearing_minutes"] = max(0, min(15, int(avoid_clr_raw if avoid_clr_raw is not None else 2)))

    fb_step_raw = _pick(config, "fallback_step_price", "fallbackStepPrice", "step_price", "stepPrice", default=None)
    kwargs["fallback_step_price"] = (
        float(fb_step_raw) if (fb_step_raw is not None and float(fb_step_raw) > 0) else None
    )

    fb_im_raw = _pick(
        config,
        "fallback_initial_margin",
        "fallbackInitialMargin",
        "initial_margin",
        "initialMargin",
        default=None,
    )
    kwargs["fallback_initial_margin"] = (
        float(fb_im_raw) if (fb_im_raw is not None and float(fb_im_raw) > 0) else None
    )
    return kwargs


def _downsample_chart_candles(
    candles: List[Dict[str, Any]],
    max_total: int = 440,
    preserve_tail: int = 120,
) -> List[Dict[str, Any]]:
    """
    Ограничивает размер массива свечей для графика, сохраняя последние preserve_tail
    свечей без изменений (для режимов 'Последние 120' / 'Последние 60') и агрегируя
    более раннюю историю в OHLCV-бары (для режима 'Весь период').
    """
    n = len(candles)
    if n <= max_total or max_total <= preserve_tail:
        return candles

    head_budget = max(1, max_total - preserve_tail)
    head = candles[: n - preserve_tail]
    tail = candles[n - preserve_tail :]

    if len(head) <= head_budget:
        return candles

    stride = max(1, (len(head) + head_budget - 1) // head_budget)
    compressed_head: List[Dict[str, Any]] = []
    for i in range(0, len(head), stride):
        chunk = head[i : i + stride]
        if not chunk:
            continue
        first_c = chunk[0]
        last_c = chunk[-1]
        agg: Dict[str, Any] = {
            "time": first_c.get("time"),
            "open": float(first_c["open"]),
            "high": max(float(c["high"]) for c in chunk),
            "low": min(float(c["low"]) for c in chunk),
            "close": float(last_c["close"]),
            "volume": sum(int(c.get("volume", 0) or 0) for c in chunk),
        }
        if "fast_ma" in last_c and last_c["fast_ma"] is not None:
            agg["fast_ma"] = last_c["fast_ma"]
        if "slow_ma" in last_c and last_c["slow_ma"] is not None:
            agg["slow_ma"] = last_c["slow_ma"]
        for ind_key in ("tema", "macd", "macd_signal", "macd_hist", "rsi"):
            if ind_key in last_c and last_c[ind_key] is not None:
                agg[ind_key] = last_c[ind_key]
        compressed_head.append(agg)

    return compressed_head + tail


def _enrich_candles_with_indicators(
    warmup_tf: List[Dict[str, Any]],
    tf_candles: List[Dict[str, Any]],
    fast_period: int,
    slow_period: int,
    use_ma: bool,
    use_macd: bool = False,
    macd_fast: int = 12,
    macd_slow: int = 26,
    macd_signal: int = 9,
    use_rsi: bool = False,
    rsi_period: int = 14,
    use_tema: bool = False,
    tema_period: int = 9,
) -> List[Dict[str, Any]]:
    """Добавляет значения индикаторов (MA, TEMA, MACD, RSI) к свечам тестового периода для отрисовки на графике."""
    if not tf_candles:
        return []
    combined = list(warmup_tf or []) + list(tf_candles)
    offset = len(warmup_tf or [])
    if use_ma and fast_period > 0 and slow_period > 0:
        fast_series = calculate_sma_series(combined, fast_period)
        slow_series = calculate_sma_series(combined, slow_period)
    else:
        fast_series = [None] * len(combined)
        slow_series = [None] * len(combined)

    if use_tema and tema_period > 0:
        tema_series = calculate_tema_series(combined, period=tema_period)
    else:
        tema_series = [None] * len(combined)

    if use_macd:
        macd_data = calculate_macd_series(
            combined,
            fast=macd_fast,
            slow=macd_slow,
            signal=macd_signal,
        )
        macd_series = macd_data["macd"]
        macd_sig_series = macd_data["macd_signal"]
        macd_hist_series = macd_data["macd_hist"]
    else:
        macd_series = [None] * len(combined)
        macd_sig_series = [None] * len(combined)
        macd_hist_series = [None] * len(combined)

    if use_rsi and rsi_period > 0:
        rsi_series = calculate_rsi_series(combined, period=rsi_period)
    else:
        rsi_series = [None] * len(combined)

    out: List[Dict[str, Any]] = []
    for i, c in enumerate(tf_candles):
        item = {
            "time": c.get("time"),
            "open": float(c["open"]),
            "high": float(c["high"]),
            "low": float(c["low"]),
            "close": float(c["close"]),
            "volume": int(float(c.get("volume", 0) or 0)),
        }
        idx = offset + i
        if idx < len(fast_series) and fast_series[idx] is not None:
            item["fast_ma"] = round(float(fast_series[idx]), 6)
        if idx < len(slow_series) and slow_series[idx] is not None:
            item["slow_ma"] = round(float(slow_series[idx]), 6)
        if idx < len(tema_series) and tema_series[idx] is not None:
            item["tema"] = round(float(tema_series[idx]), 6)
        if idx < len(macd_series) and macd_series[idx] is not None:
            item["macd"] = round(float(macd_series[idx]), 6)
        if idx < len(macd_sig_series) and macd_sig_series[idx] is not None:
            item["macd_signal"] = round(float(macd_sig_series[idx]), 6)
        if idx < len(macd_hist_series) and macd_hist_series[idx] is not None:
            item["macd_hist"] = round(float(macd_hist_series[idx]), 6)
        if idx < len(rsi_series) and rsi_series[idx] is not None:
            item["rsi"] = round(float(rsi_series[idx]), 4)
        out.append(item)
    return _downsample_chart_candles(out)


def run_backtest(
    config: Dict[str, Any],
    dataset: Optional[HistoricalDataset] = None,
    progress_cb: Optional[Callable[[str, int], None]] = None,
    cache_dir: str = DEFAULT_CACHE_DIR,
) -> Dict[str, Any]:
    """
    Выполняет полный исторический прогон стратегии (LongBot, MABot или FuturesBot) в одном из 4 режимов:
      - 'tf_closed'
      - 'm1_fast'
      - 'm1_liquidity'
      - 'ticks_real'
    """
    t_started = _REAL_TIME_FN()
    cfg = dict(config or {})

    strategy = _normalize_strategy(cfg)
    if (
        strategy != "multik"
        and _pick(cfg, "strategy", "bot_type", "botType", default=None) is None
        and dataset is not None
        and getattr(dataset.ticker_info, "is_futures", False)
    ):
        strategy = "futures"

    mode = _normalize_mode(_pick(cfg, "mode", "backtestMode", "backtest_mode", default="m1_fast"))
    ticker = str(_pick(cfg, "ticker", default="SBER")).strip().upper()
    raw_class_code = _pick(cfg, "class_code", "classCode", default=None)
    if raw_class_code is None or not str(raw_class_code).strip():
        class_code = "SPBFUT" if strategy == "futures" else "TQBR"
    else:
        class_code = str(raw_class_code).strip().upper()
        if strategy == "futures" and not is_futures_class_code(class_code):
            class_code = "SPBFUT"

    timeframe = _pick(cfg, "candle_timeframe", "candleTimeframe", "timeframe", default="M5")
    broker_profile = str(_pick(cfg, "broker", "brokerProfile", default="bcs")).strip().lower()
    if broker_profile == "backtest":
        broker_profile = "bcs"

    # 1. Загрузка/подготовка исторических данных (до включения виртуальных часов)
    t_data_start = _REAL_TIME_FN()
    if dataset is None:
        if progress_cb:
            progress_cb("Загрузка исторических рыночных данных", 5)

        def _data_progress_cb(stage: str, pct: int) -> None:
            if progress_cb:
                clamped = max(0, min(100, int(pct)))
                mapped = 5 + int(round(clamped * 0.40))
                progress_cb(stage, mapped)

        default_warmup = 0 if strategy == "antigeil" else 600
        load_tf = "H1" if (strategy == "antigeil" and mode == "tf_closed" and not _pick(cfg, "timeframe", "candle_timeframe", default=None)) else timeframe
        include_sub_tf = not (strategy == "antigeil" and mode == "tf_closed")
        provider = BacktestDataProvider(
            cache_dir=cache_dir,
            alor_jwt_token=_pick(cfg, "alor_jwt_token", "alorJwtToken", default=None),
        )
        dataset = provider.load_dataset(
            ticker=ticker,
            timeframe=load_tf,
            start_dt=_pick(cfg, "start_date", "startDate", "from", default=None),
            end_dt=_pick(cfg, "end_date", "endDate", "to", default=None),
            mode=mode,
            warmup_bars=int(_pick(cfg, "warmup_bars", "warmupBars", default=default_warmup)),
            class_code=class_code,
            use_cache=_to_bool(_pick(cfg, "use_cache", "useCache", default=True), True),
            progress_cb=_data_progress_cb if progress_cb else None,
            include_sub_tf=include_sub_tf,
        )

    fb_step_raw = _pick(cfg, "fallback_step_price", "fallbackStepPrice", "step_price", "stepPrice", default=None)
    fb_step_price = float(fb_step_raw) if (fb_step_raw is not None and float(fb_step_raw) > 0) else None
    fb_im_raw = _pick(
        cfg,
        "fallback_initial_margin",
        "fallbackInitialMargin",
        "initial_margin",
        "initialMargin",
        default=None,
    )
    fb_initial_margin = float(fb_im_raw) if (fb_im_raw is not None and float(fb_im_raw) > 0) else None
    exp_override_raw = _pick(cfg, "expiration_date", "expirationDate", default=None)
    exp_override = str(exp_override_raw).strip() if exp_override_raw else None

    if strategy == "futures":
        if not is_futures_class_code(getattr(dataset.ticker_info, "class_code", None)):
            dataset.ticker_info.class_code = class_code
        dataset.ticker_info.lot_size = 1
        dataset.ticker_info.can_short = True
        if (not dataset.ticker_info.step_price or float(dataset.ticker_info.step_price) <= 0) and fb_step_price:
            dataset.ticker_info.step_price = fb_step_price
        if (
            not dataset.ticker_info.initial_margin_buy or float(dataset.ticker_info.initial_margin_buy) <= 0
        ) and fb_initial_margin:
            dataset.ticker_info.initial_margin_buy = fb_initial_margin
        if (
            not dataset.ticker_info.initial_margin_sell or float(dataset.ticker_info.initial_margin_sell) <= 0
        ) and fb_initial_margin:
            dataset.ticker_info.initial_margin_sell = fb_initial_margin
        if exp_override:
            dataset.ticker_info.expiration_date = exp_override

    if mode == "tf_closed":
        if not dataset.tf_candles:
            raise ValueError(
                f"Нет исторических свечей ({dataset.timeframe}) по тикеру {dataset.ticker} за выбранный период "
                f"({dataset.start_dt_utc.strftime('%Y-%m-%d')} .. {dataset.end_dt_utc.strftime('%Y-%m-%d')})."
            )
    elif not dataset.m1_candles:
        raise ValueError(
            f"Нет исторических минутных свечей по тикеру {dataset.ticker} за выбранный период "
            f"({dataset.start_dt_utc.strftime('%Y-%m-%d')} .. {dataset.end_dt_utc.strftime('%Y-%m-%d')})."
        )

    # Для режимов m1_liquidity / ticks_real убеждаемся, что поток тиков подготовлен
    if mode in ("m1_liquidity", "ticks_real") and not dataset.ticks:
        try:
            from .backtest_data import synthesize_ticks_from_m1
        except ImportError:
            from trading_bot.backtest_data import synthesize_ticks_from_m1
        dataset.ticks = synthesize_ticks_from_m1(
            dataset.m1_candles,
            lot_size=dataset.ticker_info.lot_size,
            price_step=dataset.ticker_info.price_step,
            price_scale=dataset.ticker_info.price_scale,
            points_per_candle=8,
        )
        if dataset.ticks_source == "none":
            dataset.ticks_source = "synthetic_from_m1"

    data_load_ms = int(round((_REAL_TIME_FN() - t_data_start) * 1000))

    # 2. Капитал, комиссия и параметры биржевой симуляции
    wallet_e = float(_pick(cfg, "E", "wallet", "budget", default=50000.0))
    raw_initial_cash = _pick(cfg, "initial_cash", "initialCash", "initialCapital", default=None)
    if raw_initial_cash is not None and float(raw_initial_cash) > 0:
        initial_cash = float(raw_initial_cash)
    else:
        initial_cash = max(1000.0, wallet_e) if strategy == "antigeil" else 100000.0

    raw_comm = _pick(cfg, "commission_rate", "commissionRate", default=None)
    if raw_comm is not None:
        commission_rate = max(0.0, float(raw_comm))
    elif _pick(cfg, "commission_percent", "commissionPercent", default=None) is not None:
        commission_rate = max(0.0, float(_pick(cfg, "commission_percent", "commissionPercent")) / 100.0)
    else:
        is_fut_comm = (strategy == "futures" or getattr(dataset.ticker_info, "is_futures", False))
        commission_rate = (
            BROKER_DEFAULT_FUTURES_COMMISSION.get(broker_profile, 0.00025)
            if is_fut_comm
            else BROKER_DEFAULT_COMMISSION.get(broker_profile, 0.0004)
        )

    raw_comm_mode = str(_pick(cfg, "commission_mode", "commissionMode", default="percent") or "percent").strip().lower()
    commission_mode = "per_contract" if (raw_comm_mode == "per_contract" and (strategy == "futures" or getattr(dataset.ticker_info, "is_futures", False))) else "percent"
    raw_per_contract = _pick(cfg, "commission_per_contract", "commissionPerContract", default=0.0)
    commission_per_contract = max(0.0, float(raw_per_contract or 0.0))
    raw_ex_fee = _pick(cfg, "exchange_fee_per_contract", "exchangeFeePerContract", default=0.0)
    exchange_fee_per_contract = max(0.0, float(raw_ex_fee or 0.0))
    commission_tariff = str(_pick(cfg, "commission_tariff", "commissionTariff", default="") or "").strip()

    spread_steps_raw = _pick(cfg, "spread_steps", "spreadSteps", default=None)
    spread_steps = int(spread_steps_raw) if spread_steps_raw is not None else None
    liq_raw = _pick(cfg, "liquidity_factor", "liquidityFactor", default=None)
    liquidity_factor = float(liq_raw) if liq_raw is not None else None
    respect_schedule = _to_bool(_pick(cfg, "respect_moex_schedule", "respectMoexSchedule", default=True), True)

    default_trade_mode = "both" if strategy == "futures" else "long"
    trade_mode_str = str(_pick(cfg, "trade_mode", "tradeMode", default=default_trade_mode)).strip().lower()
    is_trend_strategy = strategy in ("multik", "futures")
    allow_short = (is_trend_strategy and trade_mode_str in ("short", "both"))

    # Определяем стартовые время и цену
    first_bar = dataset.tf_candles[0] if (mode == "tf_closed" and dataset.tf_candles) else dataset.m1_candles[0]
    first_bar_dt = parse_utc_datetime(first_bar.get("time")) or dataset.start_dt_utc
    if mode in ("m1_liquidity", "ticks_real") and dataset.ticks:
        first_tick = dataset.ticks[0]
        start_sim_dt = datetime.fromtimestamp(first_tick.ts_ms / 1000.0, tz=timezone.utc)
        start_price = float(first_tick.price)
        if first_bar_dt < start_sim_dt:
            start_sim_dt = first_bar_dt
    else:
        start_sim_dt = first_bar_dt
        start_price = float(first_bar["open"])

    # Если есть прогревочные свечи — начальная опорная цена до открытия первой свечи
    init_ref_price = (
        float(dataset.warmup_tf_candles[-1]["close"])
        if dataset.warmup_tf_candles
        else start_price
    )

    settle_clearing_vm = _to_bool(_pick(cfg, "settle_clearing_vm", "settleClearingVm", default=True), True)
    adapter = BacktestExchangeAdapter(
        ticker_info=dataset.ticker_info,
        initial_cash=initial_cash,
        mode=mode,
        commission_rate=commission_rate,
        broker_profile=broker_profile,
        spread_steps=spread_steps,
        liquidity_factor=liquidity_factor,
        respect_moex_schedule=respect_schedule,
        allow_short=allow_short,
        warmup_candles=dataset.warmup_tf_candles,
        candle_timeframe_minutes=dataset.interval_minutes,
        fallback_step_price=fb_step_price,
        fallback_initial_margin=fb_initial_margin,
        commission_mode=commission_mode,
        commission_per_contract=commission_per_contract,
        exchange_fee_per_contract=exchange_fee_per_contract,
        settle_clearing_vm=settle_clearing_vm,
    )
    adapter.update_market_price(init_ref_price, dt_utc=start_sim_dt)
    adapter.record_equity_point(mark_price=init_ref_price)

    if progress_cb:
        progress_cb("Запуск симуляции стратегии на истории", 50)

    # 3. Запуск выбранного робота под виртуальным временем SimulatedClockContext
    t_sim_start = _REAL_TIME_FN()
    max_step_reached = 0
    budget_exhausted_events = 0
    was_budget_exhausted = False
    multik_recorder = _MultikTradeRecorder(
        initial_cash=initial_cash,
        point_multiplier=adapter._point_multiplier(),
        is_futures=(strategy == "futures" or adapter.is_futures),
        fallback_margin_unit=adapter._unit_margin_rub("buy", init_ref_price) if (strategy == "futures" or adapter.is_futures) else 0.0,
    )
    processed_fills_idx = 0
    bot_obj: Any = None

    with SimulatedClockContext(initial_dt_utc=start_sim_dt) as clock:
        if strategy == "antigeil":
            import martingale_v3
            long_cfg = _build_antigeil_config(cfg)
            bot_obj = martingale_v3.LongBot(
                long_cfg,
                token="",
                bot_id=long_cfg["id"],
                user_id="backtest",
                adapter=adapter,
                backtest_mode=True,
            )
            bot_obj.lot_size = dataset.ticker_info.lot_size
            bot_obj.price_step = dataset.ticker_info.price_step
            bot_obj.scale = dataset.ticker_info.price_scale
            bot_obj.cached_price = init_ref_price
            bot_obj.preflight_passed = True
        elif strategy == "futures":
            try:
                from .futures_bot import FuturesBot
            except ImportError:
                from trading_bot.futures_bot import FuturesBot
            fut_kwargs = _build_futures_kwargs(
                cfg,
                adapter,
                dataset.interval_minutes,
                dataset.timeframe,
                closed_candles_only=(mode == "tf_closed"),
                class_code=class_code,
            )
            bot_obj = FuturesBot(**fut_kwargs)
            if exp_override:
                bot_obj.expiration_date = exp_override
        else:
            try:
                from .ma_bot import MABot
            except ImportError:
                from trading_bot.ma_bot import MABot
            ma_kwargs = _build_mabot_kwargs(
                cfg,
                adapter,
                dataset.interval_minutes,
                dataset.timeframe,
                closed_candles_only=(mode == "tf_closed"),
            )
            bot_obj = MABot(**ma_kwargs)

        def _sync_after_fills(matched_list: List[Dict[str, Any]]) -> None:
            nonlocal processed_fills_idx
            if is_trend_strategy and matched_list:
                bot_obj.reconcile_active_orders(force=True)
            # Подхватываем любые новые fills в трекер сделок Multik / Futures
            if is_trend_strategy:
                meta_hist = getattr(bot_obj, "_order_meta_history", None) or {}
                while processed_fills_idx < len(adapter.fills_log):
                    fl = adapter.fills_log[processed_fills_idx]
                    processed_fills_idx += 1
                    cid = str(fl.get("client_order_id") or "")
                    oid = str(fl.get("order_id") or "")
                    ord_meta = meta_hist.get(cid) or meta_hist.get(oid) or {}

                    entry_reason_hint = (
                        ord_meta.get("signal_reason")
                        or getattr(bot_obj, "_last_entry_reason", None)
                    )
                    entry_sources_hint = (
                        list(ord_meta.get("signal_sources") or [])
                        if "signal_sources" in ord_meta
                        else list(getattr(bot_obj, "_last_entry_sources", None) or [])
                    )
                    close_reason_hint = (
                        ord_meta.get("signal_reason")
                        or getattr(bot_obj, "_last_close_reason", None)
                    )
                    close_sources_hint = (
                        list(ord_meta.get("signal_sources") or [])
                        if "signal_sources" in ord_meta
                        else list(getattr(bot_obj, "_last_close_sources", None) or [])
                    )

                    prev_closed_len = len(multik_recorder.closed_trades)
                    multik_recorder.process_fill(
                        fl,
                        entry_reason_hint=entry_reason_hint,
                        entry_sources_hint=entry_sources_hint,
                        close_reason_hint=close_reason_hint,
                        close_sources_hint=close_sources_hint,
                    )
                    if len(multik_recorder.closed_trades) > prev_closed_len and multik_recorder.open_side is None:
                        bot_obj._last_close_reason = None
                        bot_obj._last_close_sources = []

        def _on_bot_step(dt_utc: datetime, price_val: float, matched_list: List[Dict[str, Any]]) -> None:
            nonlocal max_step_reached, budget_exhausted_events, was_budget_exhausted
            _sync_after_fills(matched_list)
            bot_obj.run_tick()
            _sync_after_fills([])

            if strategy == "antigeil":
                if getattr(bot_obj, "position_open", False):
                    cur_s = int(getattr(bot_obj, "current_step", 0) or 0)
                    if cur_s > max_step_reached:
                        max_step_reached = cur_s
                    cur_inv = float(getattr(bot_obj, "current_invested", 0.0) or 0.0)
                    is_exhausted = cur_inv >= (float(bot_obj.E) * 0.95)
                    if is_exhausted and not was_budget_exhausted:
                        budget_exhausted_events += 1
                    was_budget_exhausted = is_exhausted
                else:
                    was_budget_exhausted = False

        sub_tf_descents = 0
        sub_bars_evaluated = 0

        exp_date_str = str(
            getattr(bot_obj, "expiration_date", None)
            or getattr(dataset.ticker_info, "expiration_date", None)
            or ""
        ).strip()
        exp_date_obj = None
        if exp_date_str:
            try:
                exp_date_obj = datetime.fromisoformat(exp_date_str.split("T")[0].split(" ")[0]).date()
            except Exception:
                exp_date_obj = None
        exp_settlement_override = _pick(
            cfg,
            "expiration_settlement_price",
            "expirationSettlementPrice",
            default=None,
        )
        exp_settle_price_override = (
            float(exp_settlement_override)
            if (exp_settlement_override is not None and float(exp_settlement_override) > 0)
            else None
        )
        expiration_settled_info: Optional[Dict[str, Any]] = None
        last_on_or_before_exp_dt: Optional[datetime] = None
        last_on_or_before_exp_price: float = float(init_ref_price or 0.0)

        def _try_force_expiration_settlement(settle_dt: datetime, settle_price: float) -> None:
            nonlocal expiration_settled_info
            if not (strategy == "futures" or adapter.is_futures):
                return
            if exp_date_obj is None or expiration_settled_info is not None:
                return
            if abs(adapter.position_qty) <= 1e-9:
                return
            eff_p = float(exp_settle_price_override or settle_price or adapter.current_price or 0.0)
            if eff_p <= 0:
                return
            closed_qty_abs = int(round(abs(adapter.position_qty)))
            closed_side = "LONG" if adapter.position_qty > 0 else "SHORT"
            clock.set_dt(settle_dt)
            bot_obj._last_close_reason = "expiration_settlement"
            bot_obj._last_close_sources = ["expiration_guard"]
            res = adapter.force_settle_expiration(dataset.ticker, settlement_price=eff_p, dt_utc=settle_dt)
            if res is not None and res.executed_qty > 0:
                bot_obj.position_open = False
                bot_obj.short_position_open = False
                bot_obj.current_quantity = 0.0
                bot_obj.short_quantity = 0.0
                bot_obj.average_price = 0.0
                bot_obj.short_average_price = 0.0
                bot_obj.current_invested = 0.0
                bot_obj.short_invested = 0.0
                bot_obj._peak_position_price = None
                bot_obj._expiration_auto_closed = True
                if hasattr(bot_obj, "clear_deferred_order"):
                    bot_obj.clear_deferred_order("Принудительная экспирация контракта")
                _sync_after_fills([])
                adapter.record_equity_point(mark_price=float(res.avg_price or eff_p))
                expiration_settled_info = {
                    "time": settle_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "price": round(float(res.avg_price or eff_p), dataset.ticker_info.price_scale),
                    "quantity": closed_qty_abs,
                    "side": closed_side,
                    "expiration_date": exp_date_obj.isoformat(),
                }

        def _track_exp_transition(bar_dt_utc: datetime, bar_price: float) -> None:
            nonlocal last_on_or_before_exp_dt, last_on_or_before_exp_price
            if exp_date_obj is None or expiration_settled_info is not None:
                return
            d_msk = bar_dt_utc.astimezone(MSK_TZ).date()
            if d_msk <= exp_date_obj:
                last_on_or_before_exp_dt = bar_dt_utc
                if bar_price > 0:
                    last_on_or_before_exp_price = float(bar_price)
            elif last_on_or_before_exp_dt is not None and abs(adapter.position_qty) > 1e-9:
                _try_force_expiration_settlement(last_on_or_before_exp_dt, last_on_or_before_exp_price)

        # ----------------- ПРОГОН ПО РЕЖИМУ -----------------
        if mode == "tf_closed" and not is_trend_strategy:
            # Antigeil (LongBot) — Вариант А: лёгкий прогон по одному ТФ (по умолчанию H1) через OHLC-точки
            # без подгрузки младшего ТФ и без прогрева индикаторов, с пошаговым проходом каскада уровней -P% / +Z%.
            main_mins = max(1, int(dataset.interval_minutes or 60))
            bar_span_sec = max(60, main_mins * 60)
            price_scale_ag = int(getattr(dataset.ticker_info, "price_scale", 2) or 2)
            total_main_bars = len(dataset.tf_candles)
            tf_prog_stride = max(1, total_main_bars // 25) if total_main_bars else 1
            prev_ag_price = float(init_ref_price)

            def _eval_ag_point(pt_dt: datetime, pt_price: float, is_open_pt: bool) -> None:
                clock.set_dt(pt_dt)
                matched_pt = adapter.match_price_point(
                    price=pt_price,
                    available_volume_shares=None,
                    dt_utc=pt_dt,
                    allow_gap_improvement=is_open_pt,
                )
                _on_bot_step(pt_dt, pt_price, matched_pt)

            for main_idx, main_bar in enumerate(dataset.tf_candles):
                if progress_cb and (main_idx + 1) % tf_prog_stride == 0:
                    sim_pct = 50 + int(((main_idx + 1) / float(total_main_bars)) * 45)
                    progress_cb(f"Стресс-тест Antigeil ({main_idx + 1}/{total_main_bars})", min(95, sim_pct))

                main_time_key = str(main_bar.get("time") or "")
                main_open_dt = parse_utc_datetime(main_time_key) or clock.now_utc()
                if main_mins >= 1440:
                    msk_open = main_open_dt.astimezone(MSK_TZ)
                    main_close_dt = msk_open.replace(hour=23, minute=49, second=59, microsecond=0).astimezone(timezone.utc)
                    if main_close_dt <= main_open_dt:
                        main_close_dt = main_open_dt + timedelta(seconds=bar_span_sec - 1)
                else:
                    main_close_dt = main_open_dt + timedelta(seconds=bar_span_sec - 1)

                effective_span_sec = max(60.0, (main_close_dt - main_open_dt).total_seconds())
                waypoints = adapter.intrabar_waypoints_m1(main_bar)
                # Распределяем 4 точки OHLC равномерно внутри свечи с шагом > 10 сек (кулдаун LongBot после TP)
                wp_ratios = (0.0, 0.30, 0.65, 0.98)

                for wp_idx, (wp_price, is_open) in enumerate(waypoints):
                    wp_price_f = float(wp_price)
                    ratio = wp_ratios[wp_idx] if wp_idx < len(wp_ratios) else 0.99
                    wp_dt = main_open_dt + timedelta(seconds=int(round(effective_span_sec * ratio)))
                    if wp_dt > main_close_dt:
                        wp_dt = main_close_dt
                    cur_clk = clock.now_utc()
                    if wp_dt < cur_clk:
                        wp_dt = cur_clk

                    # Внутрибаровый каскад уровней сетки на движении от prev_ag_price к wp_price_f (без гэпов на open)
                    if not is_open and bot_obj is not None:
                        if wp_price_f < prev_ag_price:
                            # Движение вниз: проверяем последовательные триггеры усреднения -P%
                            sub_dt = cur_clk
                            for _ in range(10):
                                if not getattr(bot_obj, "position_open", False):
                                    break
                                max_steps_ag = int(getattr(bot_obj, "max_steps", 0) or 0)
                                cur_step_before = int(getattr(bot_obj, "current_step", 0) or 0)
                                if max_steps_ag > 0 and cur_step_before >= max_steps_ag:
                                    break
                                ref_last = float(getattr(bot_obj, "last_trade_price", 0.0) or getattr(bot_obj, "average_price", 0.0) or 0.0)
                                if ref_last <= 0:
                                    break
                                drop_lvl = round(ref_last * (1.0 - float(bot_obj.P) / 100.0), price_scale_ag)
                                if drop_lvl <= 0 or wp_price_f > drop_lvl or drop_lvl >= prev_ag_price:
                                    break
                                sub_dt = min(wp_dt, sub_dt + timedelta(seconds=15))
                                _eval_ag_point(sub_dt, drop_lvl, False)
                                prev_ag_price = drop_lvl
                                if int(getattr(bot_obj, "current_step", 0) or 0) <= cur_step_before:
                                    break
                        elif wp_price_f > prev_ag_price and getattr(bot_obj, "position_open", False):
                            # Движение вверх: если пересекаем TP, фиксируем на уровне tp_price до конечной точки
                            avg_p_ag = float(getattr(bot_obj, "average_price", 0.0) or 0.0)
                            if avg_p_ag > 0:
                                tp_lvl = round(avg_p_ag * (1.0 + float(bot_obj.Z) / 100.0), price_scale_ag)
                                if prev_ag_price < tp_lvl < wp_price_f:
                                    tp_dt = min(wp_dt, max(cur_clk + timedelta(seconds=15), wp_dt - timedelta(seconds=20)))
                                    _eval_ag_point(tp_dt, tp_lvl, False)
                                    prev_ag_price = tp_lvl
                                    if wp_dt < tp_dt + timedelta(seconds=15):
                                        wp_dt = min(main_close_dt, tp_dt + timedelta(seconds=15))

                    _eval_ag_point(wp_dt, wp_price_f, is_open)
                    prev_ag_price = wp_price_f

                main_close = float(main_bar["close"])
                adapter.record_equity_point(mark_price=main_close)

        elif mode == "tf_closed":
            sub_map = dataset.sub_candles_by_main_time or {}
            main_mins = max(1, int(dataset.interval_minutes or 5))
            sub_mins = max(1, int(dataset.sub_interval_minutes or 1))

            def _sub_bar_close_dt(sb_open: datetime) -> datetime:
                if sub_mins >= 1440:
                    sb_msk = sb_open.astimezone(MSK_TZ)
                    return sb_msk.replace(hour=23, minute=49, second=59, microsecond=0).astimezone(timezone.utc)
                return bucket_dt_utc(sb_open, sub_mins) + timedelta(minutes=sub_mins)

            total_main_bars = len(dataset.tf_candles)
            tf_prog_stride = max(1, total_main_bars // 25) if total_main_bars else 1
            for main_idx, main_bar in enumerate(dataset.tf_candles):
                if progress_cb and (main_idx + 1) % tf_prog_stride == 0:
                    sim_pct = 50 + int(((main_idx + 1) / float(total_main_bars)) * 45)
                    progress_cb(f"Симуляция по свечам ({main_idx + 1}/{total_main_bars})", min(95, sim_pct))
                main_time_key = str(main_bar.get("time") or "")
                sub_bars = sub_map.get(main_time_key) or []
                main_high = float(main_bar["high"])
                main_low = float(main_bar["low"])
                main_close = float(main_bar["close"])

                main_open_dt = parse_utc_datetime(main_time_key)
                if main_open_dt is None:
                    main_close_dt = clock.now_utc()
                elif main_mins >= 10080:
                    msk_open = main_open_dt.astimezone(MSK_TZ)
                    monday_msk = (msk_open - timedelta(days=msk_open.weekday())).replace(
                        hour=0, minute=0, second=0, microsecond=0
                    )
                    week_end_utc = (monday_msk + timedelta(days=6)).replace(
                        hour=23, minute=49, second=59, microsecond=0
                    ).astimezone(timezone.utc)
                    if sub_bars:
                        last_sb_open = parse_utc_datetime(sub_bars[-1].get("time"))
                        if last_sb_open is not None:
                            sb_close = _sub_bar_close_dt(last_sb_open)
                            main_close_dt = min(week_end_utc, max(main_open_dt, sb_close))
                        else:
                            main_close_dt = max(main_open_dt, week_end_utc)
                    else:
                        main_close_dt = max(main_open_dt, week_end_utc)
                elif main_mins >= 1440:
                    msk_open = main_open_dt.astimezone(MSK_TZ)
                    day_end_utc = msk_open.replace(hour=23, minute=49, second=59, microsecond=0).astimezone(timezone.utc)
                    if sub_bars:
                        last_sb_open = parse_utc_datetime(sub_bars[-1].get("time"))
                        if last_sb_open is not None:
                            sb_close = _sub_bar_close_dt(last_sb_open)
                            main_close_dt = min(day_end_utc, max(main_open_dt, sb_close))
                        else:
                            main_close_dt = max(main_open_dt, day_end_utc)
                    else:
                        main_close_dt = max(main_open_dt, day_end_utc)
                else:
                    main_close_dt = bucket_dt_utc(main_open_dt, main_mins) + timedelta(minutes=main_mins)
                    if sub_bars:
                        last_sb_open = parse_utc_datetime(sub_bars[-1].get("time"))
                        if last_sb_open is not None:
                            last_sb_close = _sub_bar_close_dt(last_sb_open)
                            if last_sb_close > main_close_dt:
                                main_close_dt = last_sb_close

                # 1. Условный спуск на закрытые свечи младшего ТФ (только если есть открытая позиция/лимитка и свеча выходит за пороги)
                if sub_bars:
                    has_pending = bool(bot_obj.has_pending_orders())
                    use_be = bool(getattr(bot_obj, "use_breakeven", False))
                    max_be_pct = (
                        float(bot_obj._get_max_breakeven_percent())
                        if hasattr(bot_obj, "_get_max_breakeven_percent")
                        else 100.0
                    )
                    be_pct = max(0.1, min(max_be_pct, float(getattr(bot_obj, "breakeven_percent", 1.5) or 1.5)))
                    adv_pct = max(0.05, float(getattr(bot_obj, "adverse_exit_percent", 0.7) or 0.7))
                    use_tr = bool(getattr(bot_obj, "use_trailing_stop", False))
                    is_fut_roe = (
                        (strategy == "futures" or adapter.is_futures)
                        and hasattr(bot_obj, "_get_protection_margin_and_qty")
                    )
                    fut_mult = adapter._point_multiplier() if is_fut_roe else 1.0

                    need_sub = False
                    if bot_obj.position_open and bot_obj.average_price > 0:
                        avg_p = float(bot_obj.average_price)
                        cur_peak = float(getattr(bot_obj, "_peak_position_price", None) or avg_p)
                        if cur_peak < avg_p:
                            cur_peak = avg_p
                        pot_peak = max(cur_peak, main_high) if use_tr else avg_p
                        if is_fut_roe and fut_mult > 0:
                            eff_qty, margin_used = bot_obj._get_protection_margin_and_qty("long", avg_p)
                            rub_per_pt = eff_qty * fut_mult
                            if margin_used > 0 and rub_per_pt > 0:
                                be_delta_pts = (be_pct / 100.0) * margin_used / rub_per_pt
                                adv_delta_pts = (adv_pct / 100.0) * margin_used / rub_per_pt
                                be_price = avg_p + be_delta_pts - 1e-6
                                adv_trigger = pot_peak - adv_delta_pts + 1e-6
                            else:
                                be_price = avg_p * (1.0 + be_pct / 100.0)
                                adv_trigger = pot_peak * (1.0 - adv_pct / 100.0)
                        else:
                            be_price = avg_p * (1.0 + be_pct / 100.0)
                            adv_trigger = pot_peak * (1.0 - adv_pct / 100.0)
                        need_sub = (
                            (use_be and main_high >= be_price)
                            or (main_low <= adv_trigger)
                            or (use_tr and main_high > cur_peak)
                            or has_pending
                        )
                    elif bot_obj.short_position_open and bot_obj.short_average_price > 0:
                        avg_p = float(bot_obj.short_average_price)
                        cur_peak = float(getattr(bot_obj, "_peak_position_price", None) or avg_p)
                        if cur_peak <= 0 or cur_peak > avg_p:
                            cur_peak = avg_p
                        pot_peak = min(cur_peak, main_low) if use_tr else avg_p
                        if is_fut_roe and fut_mult > 0:
                            eff_qty, margin_used = bot_obj._get_protection_margin_and_qty("short", avg_p)
                            rub_per_pt = eff_qty * fut_mult
                            if margin_used > 0 and rub_per_pt > 0:
                                be_delta_pts = (be_pct / 100.0) * margin_used / rub_per_pt
                                adv_delta_pts = (adv_pct / 100.0) * margin_used / rub_per_pt
                                be_price = avg_p - be_delta_pts + 1e-6
                                adv_trigger = pot_peak + adv_delta_pts - 1e-6
                            else:
                                be_price = avg_p * (1.0 - be_pct / 100.0)
                                adv_trigger = pot_peak * (1.0 + adv_pct / 100.0)
                        else:
                            be_price = avg_p * (1.0 - be_pct / 100.0)
                            adv_trigger = pot_peak * (1.0 + adv_pct / 100.0)
                        need_sub = (
                            (use_be and main_low <= be_price)
                            or (main_high >= adv_trigger)
                            or (use_tr and main_low < cur_peak)
                            or has_pending
                        )
                    elif has_pending:
                        need_sub = True

                    if need_sub:
                        sub_tf_descents += 1
                        for sb in sub_bars:
                            sub_bars_evaluated += 1
                            sb_open_dt = parse_utc_datetime(sb.get("time"))
                            if sb_open_dt is not None:
                                sb_dt = min(main_close_dt, _sub_bar_close_dt(sb_open_dt))
                            else:
                                sb_dt = main_close_dt
                            sb_close = float(sb["close"])
                            clock.set_dt(sb_dt)
                            matched = adapter.match_price_point(
                                price=sb_close,
                                available_volume_shares=None,
                                dt_utc=sb_dt,
                                allow_gap_improvement=False,
                            )
                            _sync_after_fills(matched)
                            exec_sb_price = float(adapter.current_price or sb_close)
                            closed_early = bot_obj.evaluate_closed_sub_bar_protection(
                                exec_sb_price,
                                main_bar_key=main_time_key,
                            )
                            _sync_after_fills([])
                            if closed_early:
                                adapter.record_equity_point(mark_price=exec_sb_price)
                                break

                # 2. Закрытие свечи старшего ТФ: один пересчёт индикаторов и оценка сигналов
                main_eval_dt = max(main_close_dt, clock.now_utc())

                clock.set_dt(main_eval_dt)
                matched = adapter.match_price_point(
                    price=main_close,
                    available_volume_shares=None,
                    dt_utc=main_eval_dt,
                    allow_gap_improvement=False,
                )
                bot_obj.apply_closed_candle(main_bar)
                _on_bot_step(main_eval_dt, main_close, matched)
                if getattr(bot_obj, "deferred_order", None) is not None and not bot_obj.has_pending_orders():
                    _on_bot_step(main_eval_dt, main_close, [])

                adapter.record_equity_point(mark_price=main_close)
                _track_exp_transition(main_eval_dt, main_close)

        elif mode == "m1_fast":
            total_m1_bars = len(dataset.m1_candles)
            m1_prog_stride = max(1, total_m1_bars // 25) if total_m1_bars else 1
            for bar_idx, bar in enumerate(dataset.m1_candles):
                if progress_cb and (bar_idx + 1) % m1_prog_stride == 0:
                    sim_pct = 50 + int(((bar_idx + 1) / float(total_m1_bars)) * 45)
                    progress_cb(f"Симуляция M1 ({bar_idx + 1}/{total_m1_bars})", min(95, sim_pct))
                bar_dt = parse_utc_datetime(bar.get("time")) or clock.now_utc()
                _track_exp_transition(bar_dt, float(bar["close"]))
                waypoints = adapter.intrabar_waypoints_m1(bar)
                for idx, (wp_price, is_open) in enumerate(waypoints):
                    wp_dt = bar_dt.replace(second=min(59, idx * 15))
                    clock.set_dt(wp_dt)
                    matched = adapter.match_price_point(
                        price=wp_price,
                        available_volume_shares=None,
                        dt_utc=wp_dt,
                        allow_gap_improvement=is_open,
                    )
                    _on_bot_step(wp_dt, wp_price, matched)
                adapter.append_closed_m1_candle(bar)
                adapter.record_equity_point(mark_price=float(bar["close"]))
                _track_exp_transition(bar_dt.replace(second=59), float(bar["close"]))

        else:
            # Режимы 'm1_liquidity' и 'ticks_real'
            m1_list = dataset.m1_candles
            m1_bounds: List[Tuple[datetime, Dict[str, Any]]] = []
            for bar in m1_list:
                b_dt = parse_utc_datetime(bar.get("time"))
                if b_dt is not None:
                    m1_bounds.append((b_dt + timedelta(seconds=59), bar))
            m1_idx = 0

            # В ticks_real (где может быть 100k+ сделок) оцениваем индикаторы/логику бота
            # при любом срабатывании лимитки, изменении цены при открытой позиции или раз в 1с
            min_eval_gap_ms = 0 if mode == "m1_liquidity" else 1000
            last_eval_ts_ms = -1
            last_eval_price = 0.0
            step_move_trigger = max(dataset.ticker_info.price_step * 2.0, start_price * 0.0005)

            total_ticks = len(dataset.ticks)
            tick_prog_stride = max(1, total_ticks // 25) if total_ticks else 1
            for tick_idx, tick in enumerate(dataset.ticks):
                if progress_cb and (tick_idx + 1) % tick_prog_stride == 0:
                    sim_pct = 50 + int(((tick_idx + 1) / float(total_ticks)) * 45)
                    progress_cb(f"Симуляция тиков ({tick_idx + 1}/{total_ticks})", min(95, sim_pct))
                tick_dt = datetime.fromtimestamp(tick.ts_ms / 1000.0, tz=timezone.utc)
                _track_exp_transition(tick_dt, float(tick.price))

                # Закрываем минутные бары, которые завершились к моменту тика
                while m1_idx < len(m1_bounds) and m1_bounds[m1_idx][0] <= tick_dt:
                    end_b_dt, closed_bar = m1_bounds[m1_idx]
                    adapter.append_closed_m1_candle(closed_bar)
                    adapter.record_equity_point(mark_price=float(closed_bar["close"]))
                    m1_idx += 1

                clock.set_ts_ms(tick.ts_ms)
                matched = adapter.process_tick(tick)
                if is_trend_strategy and matched:
                    bot_obj.reconcile_active_orders(force=True)

                has_pos = abs(adapter.position_qty) > 1e-9
                should_eval = (
                    last_eval_ts_ms < 0
                    or bool(matched)
                    or (tick.ts_ms - last_eval_ts_ms >= min_eval_gap_ms)
                    or (has_pos and abs(tick.price - last_eval_price) >= step_move_trigger and tick.ts_ms > last_eval_ts_ms)
                )

                if should_eval:
                    last_eval_ts_ms = tick.ts_ms
                    last_eval_price = tick.price
                    _on_bot_step(tick_dt, tick.price, matched if not is_trend_strategy else [])
                elif matched:
                    _sync_after_fills(matched)

            # Дозакрываем оставшиеся M1 свечи
            while m1_idx < len(m1_bounds):
                _, closed_bar = m1_bounds[m1_idx]
                adapter.append_closed_m1_candle(closed_bar)
                adapter.record_equity_point(mark_price=float(closed_bar["close"]))
                m1_idx += 1

        # Принудительная экспирация на последнем баре по расчётной цене, если контракт достиг/прошёл дату экспирации
        if exp_date_obj is not None and abs(adapter.position_qty) > 1e-9 and expiration_settled_info is None:
            end_sim_dt = clock.now_utc()
            if end_sim_dt.astimezone(MSK_TZ).date() >= exp_date_obj:
                _try_force_expiration_settlement(
                    end_sim_dt,
                    float(adapter.current_price or (dataset.tf_candles[-1]["close"] if mode == "tf_closed" and dataset.tf_candles else dataset.m1_candles[-1]["close"])),
                )

    # 4. Финализация метрик и отчёта
    simulation_ms = int(round((_REAL_TIME_FN() - t_sim_start) * 1000))
    if progress_cb:
        progress_cb("Формирование отчёта и графиков", 96)
    primary_bars = dataset.tf_candles if (mode == "tf_closed" and dataset.tf_candles) else dataset.m1_candles
    first_price = float(primary_bars[0]["open"])
    last_bar = primary_bars[-1]
    last_price = float(adapter.current_price or last_bar["close"])
    final_equity = adapter.get_equity(mark_price=last_price)

    open_pos_summary: Optional[Dict[str, Any]] = None
    point_mult = adapter._point_multiplier()
    if abs(adapter.position_qty) > 1e-9:
        pos_side = "long" if adapter.position_qty > 0 else "short"
        abs_q = abs(adapter.position_qty)
        avg_p = float(adapter.position_avg_price or last_price)
        unreal_rub = (last_price - avg_p) * adapter.position_qty * point_mult
        if strategy == "futures" or adapter.is_futures:
            denom = float(adapter.blocked_margin or 0.0)
            if denom <= 0:
                denom = adapter._unit_margin_rub("buy" if adapter.position_qty > 0 else "sell", avg_p) * abs_q
            if denom <= 0:
                denom = avg_p * abs_q * point_mult
            unreal_pct = (unreal_rub / denom * 100.0) if denom > 0 else 0.0
        else:
            entry_val = avg_p * abs_q
            unreal_pct = (unreal_rub / entry_val * 100.0) if entry_val > 0 else 0.0
        open_pos_summary = {
            "side": pos_side,
            "quantity": int(round(abs_q)),
            "average_price": round(avg_p, dataset.ticker_info.price_scale),
            "current_price": round(last_price, dataset.ticker_info.price_scale),
            "unrealized_pnl_rub": round(unreal_rub, 2),
            "unrealized_pnl_pct": round(unreal_pct, 2),
        }
        if strategy == "antigeil" and bot_obj is not None:
            open_pos_summary["step"] = int(getattr(bot_obj, "current_step", 0) or 0)

    strategy_metrics: Dict[str, Any] = {}
    if strategy == "antigeil":
        raw_trades = list(getattr(bot_obj, "_backtest_trades", []) or [])
        enriched_fills, closed_trades, open_cycle_ts_ms = _enrich_longbot_trades(raw_trades, adapter.fills_log)
        full_closed = [c for c in closed_trades if not c.get("is_partial")]
        durations = [float(c.get("duration_hours", 0.0)) for c in (full_closed or closed_trades)]
        max_closed_dur = max(durations) if durations else 0.0

        # Учитываем длительность открытой (незакрытой на конец периода) позиции — честное время «зависания»
        open_dur_h = 0.0
        if open_pos_summary is not None and open_cycle_ts_ms is not None and open_cycle_ts_ms > 0:
            last_bar_dt_end = parse_utc_datetime(last_bar.get("time")) or dataset.end_dt_utc
            last_ts_ms = int(last_bar_dt_end.timestamp() * 1000)
            open_dur_h = max(0.0, (last_ts_ms - open_cycle_ts_ms) / 3_600_000.0)
        max_hold_h = round(max(max_closed_dur, open_dur_h), 3)

        first_bar_dt_span = parse_utc_datetime(primary_bars[0].get("time")) or dataset.start_dt_utc
        last_bar_dt_span = parse_utc_datetime(last_bar.get("time")) or dataset.end_dt_utc
        span_days_ag = max(1.0, (last_bar_dt_span - first_bar_dt_span).total_seconds() / 86400.0)
        cycles_done = int(getattr(bot_obj, "cycles_completed", len(full_closed)) or len(full_closed))
        cycles_per_mo = round(cycles_done / (span_days_ag / 30.4375), 2) if span_days_ag >= 1.0 else float(cycles_done)

        strategy_metrics = {
            "cycles_completed": cycles_done,
            "max_step_reached": max_step_reached,
            "avg_cycle_duration_hours": round(sum(durations) / len(durations), 3) if durations else 0.0,
            "max_cycle_duration_hours": round(max_closed_dur, 3),
            "max_hold_duration_hours": max_hold_h,
            "cycles_per_month": cycles_per_mo,
            "budget_exhausted_count": budget_exhausted_events,
            "fills": enriched_fills,
        }
    else:
        closed_trades = list(multik_recorder.closed_trades)
        long_tr = [t for t in closed_trades if t["side"] == "LONG"]
        short_tr = [t for t in closed_trades if t["side"] == "SHORT"]
        reason_counts: Dict[str, int] = {}
        for t in closed_trades:
            r = str(t.get("exit_reason") or "indicator")
            srcs = [str(s) for s in (t.get("exit_sources") or []) if s]
            key = f"indicator:{'+'.join(srcs)}" if (r == "indicator" and srcs) else r
            reason_counts[key] = reason_counts.get(key, 0) + 1
        strategy_metrics = {
            "long_trades": len(long_tr),
            "short_trades": len(short_tr),
            "long_pnl_rub": round(sum(float(t["pnl_rub"]) for t in long_tr), 2),
            "short_pnl_rub": round(sum(float(t["pnl_rub"]) for t in short_tr), 2),
            "exit_reasons": reason_counts,
        }

    summary = _compute_common_metrics(
        initial_cash=initial_cash,
        final_equity=final_equity,
        adapter=adapter,
        closed_trades=closed_trades,
        first_price=first_price,
        last_price=last_price,
    )
    summary["open_position_at_end"] = open_pos_summary
    summary.update({k: v for k, v in strategy_metrics.items() if k != "fills"})
    if mode == "tf_closed" and is_trend_strategy:
        summary["sub_timeframe"] = dataset.sub_timeframe
        summary["sub_tf_descents"] = sub_tf_descents
        summary["sub_bars_evaluated"] = sub_bars_evaluated
    if strategy == "futures":
        im_val = float(
            getattr(bot_obj, "initial_margin_buy", None)
            or dataset.ticker_info.initial_margin_buy
            or adapter.fallback_initial_margin
            or 0.0
        )
        sp_val = float(
            getattr(bot_obj, "step_price", None)
            or dataset.ticker_info.step_price
            or adapter.fallback_step_price
            or 0.0
        )
        summary["step_price"] = round(sp_val, 6) if sp_val > 0 else None
        summary["price_step"] = float(dataset.ticker_info.price_step or 1.0)
        summary["initial_margin"] = round(im_val, 2) if im_val > 0 else None
        summary["expiration_date"] = getattr(bot_obj, "expiration_date", None) or dataset.ticker_info.expiration_date
        max_c = getattr(bot_obj, "max_contracts", None)
        if max_c is not None:
            summary["max_contracts"] = int(max_c)
        summary["clearing_settlements_count"] = int(adapter.clearing_settlements_count)
        summary["clearing_settled_vm_rub"] = round(float(adapter.clearing_settled_vm_rub or 0.0), 2)
        summary["expiration_settled"] = bool(expiration_settled_info is not None)
        if expiration_settled_info is not None:
            summary["expiration_settlement_price"] = expiration_settled_info["price"]

    fast_p = int(_pick(cfg, "fast_period", "fastPeriod", default=9))
    slow_p = int(_pick(cfg, "slow_period", "slowPeriod", default=21))
    if is_trend_strategy and bot_obj is not None:
        use_ma_flag = bool(getattr(bot_obj, "use_ma", False))
        use_macd_flag = bool(getattr(bot_obj, "use_macd", False) or getattr(bot_obj, "use_macd_hist", False))
        use_rsi_flag = bool(getattr(bot_obj, "use_rsi", False))
        use_elliott_flag = bool(getattr(bot_obj, "use_elliott", False))
        use_tema_flag = bool(getattr(bot_obj, "use_tema", False))
        macd_fast_p = int(getattr(bot_obj, "macd_fast", 12) or 12)
        macd_slow_p = int(getattr(bot_obj, "macd_slow", 26) or 26)
        macd_signal_p = int(getattr(bot_obj, "macd_signal", 9) or 9)
        rsi_p = int(getattr(bot_obj, "rsi_period", 14) or 14)
        tema_p = int(getattr(bot_obj, "tema_period", 9) or 9)
        if use_rsi_flag:
            summary["rsi_overbought"] = float(getattr(bot_obj, "rsi_overbought", 70.0) or 70.0)
            summary["rsi_oversold"] = float(getattr(bot_obj, "rsi_oversold", 30.0) or 30.0)
        if use_elliott_flag:
            eff_scale = int(getattr(dataset.ticker_info, "price_scale", 4) or 4)
            summary["use_elliott"] = True
            summary["elliott_zigzag_pct"] = float(getattr(bot_obj, "elliott_zigzag_pct", 0.8) or 0.8)
            summary["elliott_pivot_bars"] = int(getattr(bot_obj, "elliott_pivot_bars", 3) or 3)
            summary["elliott_cluster_tolerance_pct"] = float(getattr(bot_obj, "elliott_cluster_tolerance_pct", 0.45) or 0.45)
            summary["elliott_require_confirmation"] = bool(getattr(bot_obj, "elliott_require_confirmation", True))
            ew_snap = bot_obj._build_elliott_state_snapshot(eff_scale=eff_scale)
            if ew_snap:
                summary["elliott"] = ew_snap
        if use_tema_flag:
            summary["use_tema"] = True
            summary["tema_period"] = tema_p
            summary["tema_long_bars"] = int(getattr(bot_obj, "tema_long_bars", 3) or 3)
            summary["tema_short_bars"] = int(getattr(bot_obj, "tema_short_bars", 1) or 1)
            summary["tema_flat_exit_bars"] = int(getattr(bot_obj, "tema_flat_exit_bars", 0) or 0)
    else:
        use_ma_flag = False
        use_macd_flag = False
        use_rsi_flag = False
        use_elliott_flag = False
        use_tema_flag = False
        macd_fast_p = 12
        macd_slow_p = 26
        macd_signal_p = 9
        rsi_p = 14
        tema_p = 9

    chart_candles = _enrich_candles_with_indicators(
        dataset.warmup_tf_candles,
        dataset.tf_candles,
        fast_period=fast_p,
        slow_period=slow_p,
        use_ma=use_ma_flag,
        use_macd=use_macd_flag,
        macd_fast=macd_fast_p,
        macd_slow=macd_slow_p,
        macd_signal=macd_signal_p,
        use_rsi=use_rsi_flag,
        rsi_period=rsi_p,
        use_tema=use_tema_flag,
        tema_period=tema_p,
    )

    warnings: List[Dict[str, str]] = []
    if strategy == "futures" or adapter.is_futures:
        # п. 4.2: предупреждение о постоянных ГО и STEPPRICE на истории
        basic_asset_str = str(
            getattr(bot_obj, "basic_asset", None) or getattr(dataset.ticker_info, "basic_asset", None) or ""
        ).strip().upper()
        fx_linked_assets = ("RI", "RTS", "BR", "GD", "GOLD", "ED", "NG", "SILV", "SI", "CNY", "USD", "EUR", "CR")
        is_fx_linked = any(basic_asset_str.startswith(pfx) for pfx in fx_linked_assets) or ticker[:2] in ("RI", "BR", "GD", "NG", "ED", "SI", "CR")
        im_disp = summary.get("initial_margin") or adapter._unit_margin_rub("buy", last_price)
        sp_disp = summary.get("step_price") or getattr(dataset.ticker_info, "step_price", None) or adapter.fallback_step_price
        warnings.append({
            "code": "constant_futures_spec",
            "severity": "warn",
            "title": "Постоянные ГО и стоимость шага цены",
            "message": (
                f"На всём периоде бэктеста использованы постоянные ГО ({round(float(im_disp or 0), 2):,.0f} ₽) "
                f"и стоимость шага цены ({sp_disp or '—'} ₽) на дату расчёта. В реальных торгах биржа пересчитывает ГО ежедневно"
                + (
                    ", а для валютных и сырьевых контрактов (RI/BR/GD/Si и др.) стоимость шага меняется каждый день вслед за курсом доллара."
                    if is_fx_linked
                    else "."
                )
            ),
        })

        # п. 4.3: проверка жизненного цикла контракта (выход за экспирацию, ранняя низкая ликвидность, 1 контракт без роллирования)
        exp_str = str(
            summary.get("expiration_date")
            or getattr(bot_obj, "expiration_date", None)
            or getattr(dataset.ticker_info, "expiration_date", None)
            or ""
        ).strip()
        warnings.append({
            "code": "single_contract_no_roll",
            "severity": "info",
            "title": "Один контракт без роллирования",
            "message": (
                f"Симуляция проведена строго по одному контракту {dataset.ticker} без автоматического переключения (роллирования) на следующую серию."
            ),
        })
        if exp_str:
            try:
                exp_dt = datetime.fromisoformat(exp_str.split("T")[0].split(" ")[0]).date()
                start_msk_dt = dataset.start_dt_utc.astimezone(MSK_TZ).date()
                end_msk_dt = dataset.end_dt_utc.astimezone(MSK_TZ).date()
                if end_msk_dt > exp_dt:
                    warnings.append({
                        "code": "outside_expiration_range",
                        "severity": "warn",
                        "title": "Период выходит за дату экспирации",
                        "message": (
                            f"Дата окончания теста ({end_msk_dt.isoformat()}) позже даты экспирации контракта {dataset.ticker} ({exp_dt.isoformat()})."
                        ),
                    })
                days_before_exp = (exp_dt - start_msk_dt).days
                if days_before_exp > 90:
                    warnings.append({
                        "code": "early_low_liquidity",
                        "severity": "warn",
                        "title": "Ранний период с низкой ликвидностью",
                        "message": (
                            f"Начало теста ({start_msk_dt.isoformat()}) отстоит от экспирации ({exp_dt.isoformat()}) на {days_before_exp} дн. "
                            f"Более чем за 90 дней до экспирации объёмы торгов в дальних сериях FORTS минимальны, а спреды шире."
                        ),
                    })
            except Exception:
                pass
        else:
            warnings.append({
                "code": "missing_expiration_date",
                "severity": "info",
                "title": "Дата экспирации не определена",
                "message": "Не удалось получить LASTTRADEDATE контракта для автоматической проверки диапазона экспирации.",
            })
        if expiration_settled_info is not None:
            warnings.append({
                "code": "forced_expiration_settlement",
                "severity": "info",
                "title": "Принудительная экспирация позиции",
                "message": (
                    f"Позиция {expiration_settled_info['side']} ({expiration_settled_info['quantity']} контр.) "
                    f"принудительно закрыта на экспирации ({expiration_settled_info['expiration_date']}) "
                    f"по расчётной цене {expiration_settled_info['price']} пт."
                ),
            })

    # п. 4.4: допущения внутриминутного / по-свечного моделирования
    if mode == "m1_fast":
        warnings.append({
            "code": "intrabar_m1_assumptions",
            "severity": "info",
            "title": "Допущения режима M1 (быстрый)",
            "message": "Внутри каждой минутной свечи используется синтетический путь цены O → L/H → H/L → C без реального стакана и ленты сделок AllTrades.",
        })
    elif mode == "m1_liquidity" or dataset.ticks_source == "synthetic_from_m1":
        warnings.append({
            "code": "intrabar_m1_assumptions",
            "severity": "info",
            "title": "Синтетические микро-тики из M1",
            "message": "Поток внутриминутных тиков восстановлен синтетически из OHLC минутных свечей; порядок срабатывания близких стопов и тейков внутри одной минуты приближённый.",
        })
    elif mode == "tf_closed":
        if strategy == "antigeil":
            warnings.append({
                "code": "antigeil_h1_stress_test",
                "severity": "info",
                "title": f"Стресс-тест сетки Antigeil по свечам {dataset.timeframe} (OHLC)",
                "message": (
                    f"Симуляция выполнена по свечам {dataset.timeframe} (O → L/H → H/L → C) с пошаговым проходом уровней −P%/+Z% "
                    f"без подгрузки младшего ТФ и прогрева. Доходность сетки сильно зависит от тренда в выбранном окне — "
                    f"оценивайте параметры в связке с будущей сеткой от текущей цены, макс. шагом и сроком зависания."
                ),
            })
        else:
            warnings.append({
                "code": "tf_closed_assumptions",
                "severity": "info",
                "title": "По закрытым свечам без внутрибаровых тиков",
                "message": (
                    f"Индикаторы оцениваются по закрытым свечам {dataset.timeframe}, а защитные выходы (Adverse/Breakeven) — "
                    f"по закрытию свечей младшего ТФ {dataset.sub_timeframe or 'M1'} без моделирования внутрибаровых проколов."
                ),
            })

    commission_info = {
        "mode": adapter.commission_mode,
        "rate": commission_rate,
        "percent": round(commission_rate * 100.0, 6),
        "per_contract_rub": round(adapter.commission_per_contract, 4),
        "exchange_fee_rub": round(adapter.exchange_fee_per_contract, 4),
        "tariff": commission_tariff,
    }

    elapsed_ms = int(round((_REAL_TIME_FN() - t_started) * 1000))
    if progress_cb:
        progress_cb("Отчёт бэктеста сформирован", 100)

    report: Dict[str, Any] = {
        "ok": True,
        "strategy": strategy,
        "mode": mode,
        "broker_profile": broker_profile,
        "commission_rate": commission_rate,
        "commission_info": commission_info,
        "warnings": warnings,
        "elapsed_ms": elapsed_ms,
        "data_load_ms": data_load_ms,
        "simulation_ms": simulation_ms,
        "dataset": dataset.summary(),
        "summary": summary,
        "trades": closed_trades,
        "fills": strategy_metrics.get("fills") if strategy == "antigeil" else adapter.fills_log,
        "equity_curve": _downsample_equity_curve(adapter.equity_curve, max_points=400),
        "candles": chart_candles,
    }
    if strategy == "futures" or adapter.is_futures:
        report["clearing_events"] = list(adapter.clearing_events)
    if use_elliott_flag and bot_obj is not None:
        ew_raw = getattr(bot_obj, "_elliott_status", None) or {}
        ew_report = dict(summary.get("elliott") or {})
        ew_report["pivots"] = list(ew_raw.get("pivots") or [])
        ew_report["clusters"] = list(ew_raw.get("clusters") or [])
        report["elliott"] = ew_report
    return report


def _configure_stdio_for_json_cli() -> None:
    """Перенаправляет все логи Python-логгеров в stderr, чтобы stdout оставался чистым JSON."""
    root_lg = logging.getLogger()
    all_loggers = [root_lg] + [
        lg for lg in logging.Logger.manager.loggerDict.values() if isinstance(lg, logging.Logger)
    ]
    for lg in all_loggers:
        for h in lg.handlers:
            if isinstance(h, logging.StreamHandler) and getattr(h, "stream", None) is sys.stdout:
                h.stream = sys.stderr
    if not root_lg.handlers:
        handler = logging.StreamHandler(sys.stderr)
        handler.setLevel(logging.WARNING)
        root_lg.addHandler(handler)


def _parse_cpu_affinity_spec(spec: str) -> Set[int]:
    """Парсит список ядер CPU в формате '2,3' или '0,2-4' в множество индексов."""
    result: Set[int] = set()
    raw = str(spec or "").strip()
    if not raw:
        return result
    for part in raw.split(","):
        token = part.strip()
        if not token:
            continue
        if "-" in token:
            bounds = token.split("-", 1)
            if len(bounds) != 2 or not bounds[0].isdigit() or not bounds[1].isdigit():
                continue
            lo, hi = int(bounds[0]), int(bounds[1])
            if 0 <= lo <= hi <= 1024 and (hi - lo) <= 256:
                result.update(range(lo, hi + 1))
        elif token.isdigit():
            val = int(token)
            if 0 <= val <= 1024:
                result.add(val)
    return result


def _apply_linux_process_guards(env: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """
    Включает самозащиту дочернего процесса бэктеста на Linux VPS (PM2):
      1. prctl(PR_SET_PDEATHSIG, SIGTERM) + проверка BACKTEST_PARENT_PID: процесс
         завершится, даже если родительский Node.js получит SIGKILL.
      2. Повышение /proc/self/oom_score_adj до 1000 (без root): при нехватке RAM
         OOM Killer всегда выберет бэктест раньше PostgreSQL и боевых шардов robot_host.py.
      3. Опциональный CPU affinity (BACKTEST_CPU_AFFINITY) — пересечение с доступными ядрами.
      4. Консервативный RLIMIT_CPU (BACKTEST_RLIMIT_CPU_SEC) и opt-in RLIMIT_AS (BACKTEST_RLIMIT_AS_MB).

    Вызывается только из CLI main(), чтобы импорт модуля в тестах не менял процесс-вызывающий.
    """
    src_env = os.environ if env is None else env
    status: Dict[str, Any] = {
        "platform": sys.platform,
        "pdeathsig_set": False,
        "orphan_detected": False,
        "oom_score_adj": None,
        "affinity": None,
        "rlimit_cpu": None,
        "rlimit_as_mb": None,
    }

    if not sys.platform.startswith("linux"):
        return status

    # 1. SIGTERM handler -> корректный SystemExit(143) с выполнением finally-блоков
    def _handle_sigterm(_signum: int, _frame: Any) -> None:
        raise SystemExit(143)

    try:
        signal.signal(signal.SIGTERM, _handle_sigterm)
    except (OSError, ValueError):
        pass

    # 2. prctl(PR_SET_PDEATHSIG, SIGTERM) — ядро Linux пошлёт SIGTERM при гибели родителя
    PR_SET_PDEATHSIG = 1
    try:
        libc = ctypes.CDLL("libc.so.6")
        if libc.prctl(PR_SET_PDEATHSIG, int(signal.SIGTERM), 0, 0, 0) == 0:
            status["pdeathsig_set"] = True
    except Exception:
        pass

    # Проверка гонки: если родитель успел умереть между fork() и prctl(), ppid уже сменился
    raw_expected_ppid = str(src_env.get("BACKTEST_PARENT_PID", "")).strip()
    if raw_expected_ppid.isdigit():
        expected_ppid = int(raw_expected_ppid)
        if expected_ppid > 0 and os.getppid() != expected_ppid:
            status["orphan_detected"] = True
            raise SystemExit(143)

    # 3. OOM score adj: разрешено повышать до 1000 без прав root
    raw_oom = str(src_env.get("BACKTEST_OOM_SCORE_ADJ", "1000")).strip().lower()
    if raw_oom not in ("", "off", "none", "false", "disabled"):
        try:
            oom_val = max(0, min(1000, int(raw_oom)))
            with open("/proc/self/oom_score_adj", "w", encoding="ascii") as f:
                f.write(f"{oom_val}\n")
            status["oom_score_adj"] = oom_val
        except (OSError, ValueError):
            pass

    # 4. Опциональный CPU affinity (если задан через env)
    raw_affinity = str(src_env.get("BACKTEST_CPU_AFFINITY", "")).strip()
    if raw_affinity and hasattr(os, "sched_setaffinity") and hasattr(os, "sched_getaffinity"):
        try:
            requested = _parse_cpu_affinity_spec(raw_affinity)
            if requested:
                allowed = set(os.sched_getaffinity(0))
                target = requested & allowed
                if target:
                    os.sched_setaffinity(0, target)
                    status["affinity"] = sorted(target)
        except (OSError, ValueError):
            pass

    # 5. Консервативные resource.setrlimit (CPU всегда при заданном env, AS — только opt-in)
    try:
        import resource

        raw_cpu = str(src_env.get("BACKTEST_RLIMIT_CPU_SEC", "")).strip()
        if raw_cpu.isdigit():
            cpu_soft = max(5, min(3600, int(raw_cpu)))
            _cur_soft, cur_hard = resource.getrlimit(resource.RLIMIT_CPU)
            if cur_hard != resource.RLIM_INFINITY:
                cpu_soft = min(cpu_soft, cur_hard)
                cpu_hard = min(cur_hard, cpu_soft + 5)
            else:
                cpu_hard = cpu_soft + 5
            resource.setrlimit(resource.RLIMIT_CPU, (cpu_soft, cpu_hard))
            status["rlimit_cpu"] = (cpu_soft, cpu_hard)

        raw_as_mb = str(src_env.get("BACKTEST_RLIMIT_AS_MB", "")).strip()
        if raw_as_mb.isdigit():
            as_mb = int(raw_as_mb)
            if as_mb >= 512:
                as_bytes = as_mb * 1024 * 1024
                _cur_soft, cur_hard = resource.getrlimit(resource.RLIMIT_AS)
                if cur_hard != resource.RLIM_INFINITY:
                    as_bytes = min(as_bytes, cur_hard)
                    as_hard = cur_hard
                else:
                    as_hard = as_bytes
                resource.setrlimit(resource.RLIMIT_AS, (as_bytes, as_hard))
                status["rlimit_as_mb"] = int(as_bytes // (1024 * 1024))
    except Exception:
        pass

    return status


def _make_cli_progress_cb(min_interval_sec: float = 0.5) -> Callable[[str, int], None]:
    last_emit_ts = 0.0
    last_pct = -1
    last_stage = ""

    def _emit(stage: str, percent: int) -> None:
        nonlocal last_emit_ts, last_pct, last_stage
        now_ts = _REAL_TIME_FN()
        pct = max(0, min(100, int(percent)))
        stage_str = str(stage or "").strip()
        is_first = last_emit_ts == 0.0
        is_final = pct >= 100
        if not is_first and not is_final:
            if (now_ts - last_emit_ts) < min_interval_sec:
                return
            if pct == last_pct and stage_str == last_stage:
                return
        last_emit_ts = now_ts
        last_pct = pct
        last_stage = stage_str
        try:
            sys.stderr.write(
                json.dumps(
                    {"type": "progress", "stage": stage_str, "percent": pct},
                    ensure_ascii=False,
                )
                + "\n"
            )
            sys.stderr.flush()
        except Exception:
            pass

    return _emit


def main() -> int:
    parser = argparse.ArgumentParser(description="Botik Historical Backtest Runner")
    parser.add_argument("--config-json", type=str, default="", help="JSON строка с параметрами бэктеста")
    parser.add_argument("--config-file", type=str, default="", help="Путь к JSON файлу с параметрами бэктеста")
    parser.add_argument("--json", action="store_true", help="Выводить только чистый JSON в stdout")
    args = parser.parse_args()

    real_stdout = sys.stdout
    sys.stdout = sys.stderr
    _configure_stdio_for_json_cli()
    _apply_linux_process_guards()

    try:
        if args.config_json:
            cfg = json.loads(args.config_json)
        elif args.config_file:
            with open(args.config_file, "r", encoding="utf-8") as f:
                cfg = json.load(f)
        else:
            raw_stdin = sys.stdin.read().strip()
            if not raw_stdin:
                raise ValueError("Не передана конфигурация бэктеста (--config-json, --config-file или stdin).")
            cfg = json.loads(raw_stdin)

        cli_progress_cb = _make_cli_progress_cb(0.5) if args.json else None
        report = run_backtest(cfg, progress_cb=cli_progress_cb)
        _configure_stdio_for_json_cli()
        real_stdout.write(json.dumps(report, ensure_ascii=False) + "\n")
        real_stdout.flush()
        return 0
    except Exception as exc:
        err_payload = {
            "ok": False,
            "error": str(exc),
        }
        real_stdout.write(json.dumps(err_payload, ensure_ascii=False) + "\n")
        real_stdout.flush()
        return 1
    finally:
        sys.stdout = real_stdout


if __name__ == "__main__":
    sys.exit(main())
