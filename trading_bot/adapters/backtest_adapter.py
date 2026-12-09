# -*- coding: utf-8 -*-
"""
trading_bot/adapters/backtest_adapter.py
Виртуальный биржевой адаптер и движок сведения заявок (Matching Engine) для бэктеста.
Поддерживает 3 режима детализации:
  1. 'm1_fast'      — быстрое сведение по минутным свечам OHLC (O -> L/H -> H/L -> C).
  2. 'm1_liquidity' — сведение по внутриминутным микро-тикам с учётом спреда и объёма бара (частичное исполнение).
  3. 'ticks_real'   — точное сведение стопов, тейков и лимиток по реальным биржевым сделкам (AllTrades).
"""

from __future__ import annotations

import threading
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

try:
    from .base import (
        AccountBalance,
        BaseExchangeAdapter,
        MSK_TZ,
        OrderResult,
        OrderSide,
        OrderStatus,
        OrderType,
        Position,
        TickerInfo,
        TradingSessionAvailability,
        adjust_price_to_step_decimal,
        adjust_quantity_to_lot,
        classify_market_msk_window,
    )
    from ..backtest_data import (
        BacktestTick,
        aggregate_candles,
        parse_utc_datetime,
        resolve_timeframe_minutes,
    )
except ImportError:
    from trading_bot.adapters.base import (
        AccountBalance,
        BaseExchangeAdapter,
        MSK_TZ,
        OrderResult,
        OrderSide,
        OrderStatus,
        OrderType,
        Position,
        TickerInfo,
        TradingSessionAvailability,
        adjust_price_to_step_decimal,
        adjust_quantity_to_lot,
        classify_market_msk_window,
    )
    from trading_bot.backtest_data import (
        BacktestTick,
        aggregate_candles,
        parse_utc_datetime,
        resolve_timeframe_minutes,
    )


BROKER_DEFAULT_COMMISSION: Dict[str, float] = {
    "bcs": 0.0003,       # 0.03%
    "tinkoff": 0.0004,   # 0.04%
    "tbank": 0.0004,     # 0.04%
    "finam": 0.00035,    # 0.035%
    "alor": 0.0003,      # 0.03%
    "paper": 0.0004,     # 0.04%
}

BROKER_DEFAULT_FUTURES_COMMISSION: Dict[str, float] = {
    "bcs": 0.00005,      # 0.005% от номинала контракта FORTS (~1-4 ₽/контракт)
    "tinkoff": 0.00005,  # 0.005%
    "tbank": 0.00005,    # 0.005%
    "finam": 0.00005,    # 0.005%
    "alor": 0.00005,     # 0.005%
    "paper": 0.00005,    # 0.005%
}


@dataclass
class SimulatedOrder:
    order_id: str
    client_order_id: str
    ticker: str
    side: OrderSide
    order_type: OrderType
    requested_qty: int
    remaining_qty: int
    limit_price: float
    created_at_utc: datetime
    status: OrderStatus = OrderStatus.NEW
    executed_qty: int = 0
    total_fill_value: float = 0.0
    commission: float = 0.0
    reserved_cash: float = 0.0
    error_message: Optional[str] = None
    updated_at_utc: Optional[datetime] = None

    @property
    def avg_price(self) -> float:
        if self.executed_qty <= 0:
            return 0.0
        return self.total_fill_value / float(self.executed_qty)

    def to_order_result(self, broker_id: str = "backtest") -> OrderResult:
        return OrderResult(
            success=self.status != OrderStatus.REJECTED,
            order_id=self.order_id,
            client_order_id=self.client_order_id,
            status=self.status,
            executed_qty=float(self.executed_qty),
            avg_price=float(self.avg_price),
            commission=float(self.commission),
            error_message=self.error_message,
            broker=broker_id,
            timestamp=self.updated_at_utc or self.created_at_utc,
            raw_data={
                "ticker": self.ticker,
                "side": self.side.value,
                "order_type": self.order_type.value,
                "price": self.limit_price,
                "quantity": self.requested_qty,
                "remaining_qty": self.remaining_qty,
            },
        )


class BacktestExchangeAdapter(BaseExchangeAdapter):
    """
    Виртуальный брокерский адаптер для исторического бэктеста.
    Не выполняет сетевых запросов; все операции работают по виртуальным часам и историческим данным.
    """

    def __init__(
        self,
        ticker_info: TickerInfo,
        initial_cash: float = 100000.0,
        mode: str = "m1_fast",
        commission_rate: Optional[float] = None,
        broker_profile: str = "bcs",
        spread_steps: Optional[int] = None,
        liquidity_factor: Optional[float] = None,
        respect_moex_schedule: bool = True,
        allow_short: bool = True,
        warmup_candles: Optional[List[Dict[str, Any]]] = None,
        candle_timeframe_minutes: int = 5,
        fallback_step_price: Optional[float] = None,
        fallback_initial_margin: Optional[float] = None,
    ):
        self._broker_id = "backtest"
        self._broker_name = f"Бэктест ({mode})"
        self.broker_profile = str(broker_profile or "bcs").strip().lower()
        self.mode = str(mode or "m1_fast").strip().lower()
        if self.mode not in ("tf_closed", "m1_fast", "m1_liquidity", "ticks_real"):
            self.mode = "m1_fast"

        self.ticker_info = ticker_info
        self.ticker = ticker_info.ticker.strip().upper()
        self.is_futures = bool(getattr(ticker_info, "is_futures", False))
        self.lot_size = 1 if self.is_futures else max(1, int(ticker_info.lot_size or 1))
        raw_step = float(ticker_info.price_step or 0.0)
        self.price_step = raw_step if raw_step > 0 else (1.0 if self.is_futures else 0.01)
        self.price_scale = int(
            ticker_info.price_scale
            if ticker_info.price_scale is not None
            else (0 if (self.is_futures and self.price_step >= 1.0) else 2)
        )
        self.fallback_step_price: Optional[float] = (
            float(fallback_step_price) if (fallback_step_price is not None and float(fallback_step_price) > 0) else None
        )
        self.fallback_initial_margin: Optional[float] = (
            float(fallback_initial_margin)
            if (fallback_initial_margin is not None and float(fallback_initial_margin) > 0)
            else None
        )

        self.initial_cash = max(0.0, float(initial_cash))
        self.cash = self.initial_cash
        self.blocked_margin: float = 0.0
        default_comm = (
            BROKER_DEFAULT_FUTURES_COMMISSION.get(self.broker_profile, 0.00005)
            if self.is_futures
            else BROKER_DEFAULT_COMMISSION.get(self.broker_profile, 0.0004)
        )
        self.commission_rate = float(
            commission_rate
            if commission_rate is not None
            else default_comm
        )
        self.spread_steps = int(
            spread_steps
            if spread_steps is not None
            else (0 if self.mode in ("m1_fast", "tf_closed") else 1)
        )
        self.liquidity_factor = float(
            liquidity_factor
            if liquidity_factor is not None
            else (1.0 if self.mode in ("m1_fast", "tf_closed") else (0.5 if self.mode == "m1_liquidity" else 0.75))
        )
        self.respect_moex_schedule = bool(respect_moex_schedule)
        self.allow_short = bool(allow_short)

        self._lock = threading.RLock()
        self.current_time_utc: datetime = datetime(2026, 1, 1, 7, 0, 0, tzinfo=timezone.utc)
        self.current_price: float = 0.0
        self.current_bid: Optional[float] = None
        self.current_ask: Optional[float] = None
        self.last_tick_side: str = "UNKNOWN"

        # Позиция по тикеру (знаковая: >0 long, <0 short, 0 flat)
        self.position_qty: float = 0.0
        self.position_avg_price: float = 0.0
        self.realized_pnl: float = 0.0
        self.total_commission_paid: float = 0.0

        # Учёт ордеров
        self._orders_by_id: Dict[str, SimulatedOrder] = {}
        self._orders_by_cid: Dict[str, SimulatedOrder] = {}
        self._active_order_ids: List[str] = []
        self._order_seq: int = 0

        # История свечей без заглядывания в будущее (warmup + текущие закрытые/живые)
        self._tf_minutes = max(1, int(candle_timeframe_minutes or 5))
        self._m1_history: List[Dict[str, Any]] = []
        self._warmup_tf_candles: List[Dict[str, Any]] = list(warmup_candles or [])

        # Метрики и журнал сделок
        self.fills_log: List[Dict[str, Any]] = []
        self.equity_curve: List[Dict[str, Any]] = []
        self.max_equity: float = self.initial_cash
        self.min_equity: float = self.initial_cash
        self.max_drawdown_rub: float = 0.0
        self.max_drawdown_pct: float = 0.0

    def _point_multiplier(self) -> float:
        """Коэффициент перевода 1 пункта цены контракта в рубли (step_price / price_step)."""
        if not self.is_futures:
            return 1.0
        sp = getattr(self.ticker_info, "step_price", None)
        eff_sp = (
            float(sp)
            if (sp is not None and float(sp) > 0)
            else float(self.fallback_step_price or self.price_step or 1.0)
        )
        ps = float(self.price_step or 1.0)
        return eff_sp / ps

    def _unit_notional_rub(self, price: float) -> float:
        """Номинал 1 бумаги или 1 фьючерсного контракта в рублях по цене `price`."""
        p = float(price or 0.0)
        if p <= 0:
            return 0.0
        return p * self._point_multiplier()

    def _unit_margin_rub(self, side: str = "buy", price: float = 0.0) -> float:
        """Требуемое обеспечение (в рублях) за 1 контракт FORTS или полная стоимость акции на споте."""
        if not self.is_futures:
            return float(price or self.current_price or 0.0)
        is_short = str(side or "").strip().lower() in ("sell", "short", "2")
        eff_im = self.ticker_info.effective_initial_margin("sell" if is_short else "buy")
        if eff_im is not None and float(eff_im) > 0:
            return float(eff_im)
        if self.fallback_initial_margin is not None and self.fallback_initial_margin > 0:
            return float(self.fallback_initial_margin)
        notional = self._unit_notional_rub(price or self.current_price or 0.0)
        if notional > 0:
            return round(notional * 0.25, 2)
        return 0.0

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return self._broker_name

    def authenticate(self) -> bool:
        return True

    # ==================== ВИРТУАЛЬНЫЕ ЧАСЫ И РЫНОЧНОЕ СОСТОЯНИЕ ====================

    def advance_time(self, dt_utc: datetime) -> None:
        if dt_utc.tzinfo is None:
            dt_utc = dt_utc.replace(tzinfo=timezone.utc)
        else:
            dt_utc = dt_utc.astimezone(timezone.utc)
        with self._lock:
            self.current_time_utc = dt_utc

    def update_market_price(
        self,
        price: float,
        dt_utc: Optional[datetime] = None,
        side: str = "UNKNOWN",
    ) -> None:
        if dt_utc is not None:
            self.advance_time(dt_utc)
        if price and price > 0:
            p = adjust_price_to_step_decimal(float(price), self.price_step, self.price_scale)
            with self._lock:
                self.current_price = p
                self.last_tick_side = str(side or "UNKNOWN").upper()
                half_spread = max(0, self.spread_steps) * self.price_step
                if half_spread <= 0:
                    self.current_bid = p
                    self.current_ask = p
                elif self.last_tick_side == "BUY":
                    self.current_ask = p
                    self.current_bid = max(self.price_step, adjust_price_to_step_decimal(p - half_spread, self.price_step, self.price_scale))
                elif self.last_tick_side == "SELL":
                    self.current_bid = p
                    self.current_ask = adjust_price_to_step_decimal(p + half_spread, self.price_step, self.price_scale)
                else:
                    self.current_bid = max(self.price_step, adjust_price_to_step_decimal(p - half_spread, self.price_step, self.price_scale))
                    self.current_ask = adjust_price_to_step_decimal(p + half_spread, self.price_step, self.price_scale)

    def get_trading_availability(
        self,
        ticker: Optional[str] = None,
        order_type: str = "market",
    ) -> TradingSessionAvailability:
        if not self.respect_moex_schedule or self.mode == "tf_closed":
            return TradingSessionAvailability(
                available=True,
                reason="Backtest: закрытие свечи торговой сессии",
                market_available=True,
                limit_available=True,
                session_key="BACKTEST:OPEN",
            )

        is_mkt = (order_type or "market").strip().lower() == "market"
        win_key, mkt_win, lim_win, win_label = classify_market_msk_window(
            self.current_time_utc,
            class_code=getattr(self.ticker_info, "class_code", "TQBR"),
        )
        prefix = "FORTS" if self.is_futures else "MOEX"
        avail = mkt_win if is_mkt else lim_win
        if not lim_win:
            reason = f"{prefix}: торги закрыты ({win_label})"
        elif not mkt_win and is_mkt:
            reason = f"{prefix}: {win_label} — разрешены только лимитные заявки"
        else:
            reason = f"{prefix}: {win_label}"
        return TradingSessionAvailability(
            available=avail,
            reason=reason,
            market_available=mkt_win,
            limit_available=lim_win,
            session_key=win_key,
        )

    def is_trading_available(
        self,
        ticker: Optional[str] = None,
        order_type: str = "market",
    ) -> Tuple[bool, str]:
        res = self.get_trading_availability(ticker=ticker, order_type=order_type)
        return res.available, res.reason

    # ==================== ПОРТФЕЛЬ, БАЛАНС И КАПИТАЛ ====================

    def _reserved_buy_cash(self) -> float:
        total = 0.0
        for oid in self._active_order_ids:
            o = self._orders_by_id.get(oid)
            if o and not o.status.is_terminal() and o.reserved_cash > 0:
                total += o.reserved_cash
        return total

    def get_equity(self, mark_price: Optional[float] = None) -> float:
        with self._lock:
            p = float(mark_price if (mark_price and mark_price > 0) else self.current_price)
            if abs(self.position_qty) <= 1e-9 or p <= 0:
                return float(self.cash + self.blocked_margin)
            if self.is_futures:
                vm = (p - self.position_avg_price) * self.position_qty * self._point_multiplier()
                return float(self.cash + self.blocked_margin + vm)
            return float(self.cash + self.position_qty * p)

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        with self._lock:
            eq = self.get_equity()
            reserved_orders = self._reserved_buy_cash()
            if self.is_futures:
                avail = max(0.0, self.cash - reserved_orders)
                blocked = self.blocked_margin + reserved_orders
            elif self.position_qty >= -1e-9:
                avail = max(0.0, self.cash - reserved_orders)
                blocked = reserved_orders
            else:
                short_notional = abs(self.position_qty) * max(0.0, self.current_price or self.position_avg_price)
                avail = max(0.0, eq - short_notional - reserved_orders)
                blocked = short_notional + reserved_orders
            return AccountBalance(
                currency="RUB",
                available=round(avail, 4),
                blocked=round(blocked, 4),
                total=round(eq, 4),
                settle_terms={"T0": avail, "T1": avail, "T365": avail},
                broker=self._broker_id,
                timestamp=self.current_time_utc,
            )

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[float, float]:
        clean = str(ticker or self.ticker).strip().upper()
        if clean != self.ticker:
            return 0.0, 0.0
        with self._lock:
            if abs(self.position_qty) <= 1e-9:
                return 0.0, 0.0
            return float(self.position_qty), float(self.position_avg_price)

    def get_positions(self, force_refresh: bool = False) -> List[Position]:
        with self._lock:
            if abs(self.position_qty) <= 1e-9:
                return []
            cur_p = float(self.current_price or self.position_avg_price)
            pnl = (cur_p - self.position_avg_price) * self.position_qty * self._point_multiplier()
            return [
                Position(
                    ticker=self.ticker,
                    quantity=float(self.position_qty),
                    average_price=float(self.position_avg_price),
                    current_price=cur_p,
                    unrealized_pnl=pnl,
                    currency="RUB",
                    broker=self._broker_id,
                )
            ]

    def record_equity_point(self, mark_price: Optional[float] = None) -> Dict[str, Any]:
        with self._lock:
            p = float(mark_price if (mark_price and mark_price > 0) else self.current_price)
            eq = self.get_equity(p)
            if eq > self.max_equity:
                self.max_equity = eq
            if eq < self.min_equity:
                self.min_equity = eq
            dd_rub = max(0.0, self.max_equity - eq)
            dd_pct = (dd_rub / self.max_equity * 100.0) if self.max_equity > 0 else 0.0
            if dd_rub > self.max_drawdown_rub:
                self.max_drawdown_rub = dd_rub
            if dd_pct > self.max_drawdown_pct:
                self.max_drawdown_pct = dd_pct

            pt = {
                "ts_ms": int(self.current_time_utc.timestamp() * 1000),
                "time": self.current_time_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "price": round(p, self.price_scale),
                "equity": round(eq, 2),
                "cash": round(self.cash, 2),
                "position_qty": self.position_qty,
                "drawdown_rub": round(dd_rub, 2),
                "drawdown_pct": round(dd_pct, 3),
            }
            self.equity_curve.append(pt)
            return pt

    # ==================== СПЕЦИФИКАЦИЯ И СВЕЧИ ====================

    def get_ticker_info(self, ticker: str) -> Optional[TickerInfo]:
        return self.ticker_info

    def get_ticker_price(self, ticker: str) -> Optional[float]:
        with self._lock:
            return float(self.current_price) if self.current_price > 0 else None

    def set_warmup_candles(self, candles: List[Dict[str, Any]], timeframe_minutes: Optional[int] = None) -> None:
        with self._lock:
            if timeframe_minutes:
                self._tf_minutes = max(1, int(timeframe_minutes))
            self._warmup_tf_candles = list(candles or [])

    def append_closed_m1_candle(self, bar: Dict[str, Any]) -> None:
        with self._lock:
            self._m1_history.append(dict(bar))

    def get_candles(
        self,
        ticker: str,
        interval_minutes: int = 5,
        count: int = 100,
    ) -> Optional[List[Dict[str, Any]]]:
        """Возвращает исторические свечи строго до текущего виртуального времени (без look-ahead)."""
        with self._lock:
            req = max(1, int(count or 100))
            if interval_minutes == self._tf_minutes and not self._m1_history:
                return list(self._warmup_tf_candles[-req:])
            if self._m1_history:
                agg = aggregate_candles(self._m1_history, interval_minutes)
                combined = list(self._warmup_tf_candles) + agg
                return combined[-req:]
            return list(self._warmup_tf_candles[-req:])

    # ==================== ИСПОЛНЕНИЕ ОРДЕРОВ И СВЕДЕНИЕ ====================

    def _market_exec_price(self, side: OrderSide) -> float:
        p = float(self.current_price or 0.0)
        if p <= 0:
            return 0.0
        if self.mode in ("m1_fast", "tf_closed") or self.spread_steps <= 0:
            return adjust_price_to_step_decimal(p, self.price_step, self.price_scale)
        if side.is_buy():
            raw = self.current_ask if (self.current_ask and self.current_ask >= p) else (p + self.spread_steps * self.price_step)
            return adjust_price_to_step_decimal(raw, self.price_step, self.price_scale)
        raw = self.current_bid if (self.current_bid and self.current_bid <= p) else max(self.price_step, p - self.spread_steps * self.price_step)
        return adjust_price_to_step_decimal(raw, self.price_step, self.price_scale)

    def _apply_fill(self, order: SimulatedOrder, fill_qty: int, fill_price: float) -> Tuple[int, float]:
        """
        Применяет частичное или полное исполнение к виртуальному портфелю, балансу и позиции.
        Для срочного рынка FORTS (is_futures=True) учитывает ГО (blocked_margin) и вариационную маржу.
        Возвращает (фактически_исполненное_кол-во, комиссия).
        """
        if fill_qty <= 0 or fill_price <= 0:
            return 0, 0.0

        qty = min(int(fill_qty), order.remaining_qty)
        if qty <= 0:
            return 0, 0.0

        if self.is_futures:
            return self._apply_futures_fill(order, qty, fill_price)

        notional = float(qty) * float(fill_price)
        comm = round(notional * self.commission_rate, 6)

        if order.side.is_buy():
            # Проверяем баланс для новой покупки (если закрываем SHORT — не требуем резерва сверх equity)
            closing_short_qty = min(qty, max(0, int(round(-self.position_qty)))) if self.position_qty < 0 else 0
            opening_long_qty = qty - closing_short_qty
            if opening_long_qty > 0:
                needed = opening_long_qty * fill_price + comm
                avail_cash = self.cash + order.reserved_cash
                if avail_cash + 1e-6 < needed:
                    # Понижаем объём до доступных лотов, если не хватает кеша
                    max_lots = int(max(0.0, avail_cash - comm) // (self.lot_size * fill_price))
                    allowed_open = max_lots * self.lot_size
                    qty = closing_short_qty + allowed_open
                    if qty <= 0:
                        return 0, 0.0
                    notional = float(qty) * float(fill_price)
                    comm = round(notional * self.commission_rate, 6)

            # Освобождаем зарезервированные средства пропорционально (или полностью на финале)
            if order.reserved_cash > 0:
                release = min(order.reserved_cash, float(qty) * order.limit_price * (1.0 + self.commission_rate))
                order.reserved_cash = max(0.0, order.reserved_cash - release)

            self.cash -= (notional + comm)

            prev_qty = self.position_qty
            prev_avg = self.position_avg_price
            if prev_qty >= 0:
                new_qty = prev_qty + qty
                new_avg = ((prev_qty * prev_avg) + notional) / new_qty if new_qty > 0 else 0.0
                trade_pnl = -comm
            else:
                # Покрытие SHORT (и возможный переворот в LONG)
                covered = min(float(qty), abs(prev_qty))
                trade_pnl = (prev_avg - fill_price) * covered - comm
                self.realized_pnl += trade_pnl
                new_qty = prev_qty + qty
                if new_qty < -1e-9:
                    new_avg = prev_avg
                elif new_qty > 1e-9:
                    new_avg = fill_price
                else:
                    new_qty = 0.0
                    new_avg = 0.0

            self.position_qty = new_qty
            self.position_avg_price = new_avg

        else:
            # SELL (закрытие LONG и/или открытие SHORT)
            closing_long_qty = min(qty, max(0, int(round(self.position_qty)))) if self.position_qty > 0 else 0
            opening_short_qty = qty - closing_long_qty
            if opening_short_qty > 0 and not self.allow_short:
                qty = closing_long_qty
                if qty <= 0:
                    return 0, 0.0
                notional = float(qty) * float(fill_price)
                comm = round(notional * self.commission_rate, 6)

            self.cash += (notional - comm)
            prev_qty = self.position_qty
            prev_avg = self.position_avg_price
            if prev_qty <= 0:
                new_qty = prev_qty - qty
                new_avg = ((abs(prev_qty) * prev_avg) + notional) / abs(new_qty) if abs(new_qty) > 0 else 0.0
                trade_pnl = -comm
            else:
                closed = min(float(qty), prev_qty)
                trade_pnl = (fill_price - prev_avg) * closed - comm
                self.realized_pnl += trade_pnl
                new_qty = prev_qty - qty
                if new_qty > 1e-9:
                    new_avg = prev_avg
                elif new_qty < -1e-9:
                    new_avg = fill_price
                else:
                    new_qty = 0.0
                    new_avg = 0.0

            self.position_qty = new_qty
            self.position_avg_price = new_avg

        self.total_commission_paid += comm
        order.executed_qty += qty
        order.remaining_qty = max(0, order.remaining_qty - qty)
        order.total_fill_value += notional
        order.commission += comm
        order.updated_at_utc = self.current_time_utc

        if order.remaining_qty == 0:
            order.status = OrderStatus.FILLED
            order.reserved_cash = 0.0
            if order.order_id in self._active_order_ids:
                self._active_order_ids.remove(order.order_id)
        else:
            order.status = OrderStatus.PARTIALLY_FILLED

        self.fills_log.append({
            "ts_ms": int(self.current_time_utc.timestamp() * 1000),
            "time": self.current_time_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "order_id": order.order_id,
            "client_order_id": order.client_order_id,
            "ticker": order.ticker,
            "side": order.side.value,
            "order_type": order.order_type.value,
            "quantity": qty,
            "price": round(fill_price, self.price_scale),
            "notional": round(notional, 2),
            "commission": round(comm, 4),
            "realized_pnl": round(trade_pnl, 2),
            "position_after": self.position_qty,
            "avg_price_after": round(self.position_avg_price, self.price_scale),
        })
        return qty, comm

    def _apply_futures_fill(self, order: SimulatedOrder, qty: int, fill_price: float) -> Tuple[int, float]:
        """Исполнение фьючерсной заявки FORTS с блокировкой/освобождением ГО и начислением вариационной маржи."""
        mult = self._point_multiplier()
        unit_notional = self._unit_notional_rub(fill_price)
        unit_im = self._unit_margin_rub("buy" if order.side.is_buy() else "sell", fill_price)

        if order.side.is_sell() and not self.allow_short:
            closing_long = min(qty, max(0, int(round(self.position_qty)))) if self.position_qty > 0 else 0
            qty = closing_long
            if qty <= 0:
                return 0, 0.0

        # Сколько контрактов закрывает текущую противоположную позицию и сколько открывает новую
        if order.side.is_buy():
            closing_qty = min(qty, max(0, int(round(-self.position_qty)))) if self.position_qty < -1e-9 else 0
        else:
            closing_qty = min(qty, max(0, int(round(self.position_qty)))) if self.position_qty > 1e-9 else 0
        opening_qty = qty - closing_qty

        notional = float(qty) * unit_notional
        comm = round(notional * self.commission_rate, 6)

        if opening_qty > 0:
            # Резервирование доступного кеша под ГО новой (или добираемой) позиции
            released_margin_est = (
                self.blocked_margin * (float(closing_qty) / abs(self.position_qty))
                if (closing_qty > 0 and abs(self.position_qty) > 1e-9)
                else 0.0
            )
            gross_vm_est = 0.0
            if closing_qty > 0:
                if order.side.is_buy():
                    gross_vm_est = (self.position_avg_price - fill_price) * float(closing_qty) * mult
                else:
                    gross_vm_est = (fill_price - self.position_avg_price) * float(closing_qty) * mult
            other_reserved = max(0.0, self._reserved_buy_cash() - order.reserved_cash)
            avail_after_close = max(0.0, self.cash - other_reserved) + released_margin_est + gross_vm_est
            per_contract_cost = unit_im + unit_notional * self.commission_rate
            closing_comm_est = float(closing_qty) * unit_notional * self.commission_rate
            if avail_after_close + 1e-6 < (opening_qty * per_contract_cost + closing_comm_est):
                max_open = int(max(0.0, avail_after_close - closing_comm_est) // max(1e-6, per_contract_cost))
                qty = closing_qty + max_open
                if qty <= 0:
                    return 0, 0.0
                opening_qty = qty - closing_qty
                notional = float(qty) * unit_notional
                comm = round(notional * self.commission_rate, 6)

        if order.reserved_cash > 0:
            est_unit_res = self._unit_margin_rub("buy" if order.side.is_buy() else "sell", order.limit_price) + (
                self._unit_notional_rub(order.limit_price) * self.commission_rate
            )
            release = min(order.reserved_cash, float(qty) * est_unit_res)
            order.reserved_cash = max(0.0, order.reserved_cash - release)

        prev_qty = self.position_qty
        prev_avg = self.position_avg_price
        margin_used_in_fill = float(opening_qty) * unit_im

        if closing_qty > 0 and abs(prev_qty) > 1e-9:
            close_ratio = min(1.0, float(closing_qty) / abs(prev_qty))
            released_margin = self.blocked_margin * close_ratio
            self.blocked_margin = max(0.0, self.blocked_margin - released_margin)
            if prev_qty > 0:
                gross_vm = (fill_price - prev_avg) * float(closing_qty) * mult
            else:
                gross_vm = (prev_avg - fill_price) * float(closing_qty) * mult
            trade_pnl = gross_vm - comm
            self.realized_pnl += trade_pnl
            self.cash += released_margin + gross_vm - comm
            if opening_qty > 0:
                # Переворот через 0: блокируем ГО для открытой части в новую сторону
                new_margin = float(opening_qty) * unit_im
                self.cash -= new_margin
                self.blocked_margin += new_margin
                self.position_qty = float(opening_qty) if order.side.is_buy() else -float(opening_qty)
                self.position_avg_price = float(fill_price)
            else:
                rem_qty = abs(prev_qty) - float(closing_qty)
                if rem_qty <= 1e-9:
                    self.position_qty = 0.0
                    self.position_avg_price = 0.0
                    self.blocked_margin = 0.0
                else:
                    self.position_qty = rem_qty if prev_qty > 0 else -rem_qty
                    self.position_avg_price = prev_avg
        else:
            # Чистое открытие или усреднение в ту же сторону
            new_margin = float(qty) * unit_im
            self.cash -= (new_margin + comm)
            self.blocked_margin += new_margin
            abs_prev = abs(prev_qty)
            abs_new = abs_prev + float(qty)
            self.position_avg_price = ((abs_prev * prev_avg) + (float(qty) * float(fill_price))) / abs_new if abs_new > 0 else 0.0
            self.position_qty = abs_new if order.side.is_buy() else -abs_new
            trade_pnl = -comm

        self.total_commission_paid += comm
        order.executed_qty += qty
        order.remaining_qty = max(0, order.remaining_qty - qty)
        order.total_fill_value += float(qty) * float(fill_price)
        order.commission += comm
        order.updated_at_utc = self.current_time_utc

        if order.remaining_qty == 0:
            order.status = OrderStatus.FILLED
            order.reserved_cash = 0.0
            if order.order_id in self._active_order_ids:
                self._active_order_ids.remove(order.order_id)
        else:
            order.status = OrderStatus.PARTIALLY_FILLED

        self.fills_log.append({
            "ts_ms": int(self.current_time_utc.timestamp() * 1000),
            "time": self.current_time_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "order_id": order.order_id,
            "client_order_id": order.client_order_id,
            "ticker": order.ticker,
            "side": order.side.value,
            "order_type": order.order_type.value,
            "quantity": qty,
            "price": round(fill_price, self.price_scale),
            "notional": round(notional, 2),
            "margin_used": round(margin_used_in_fill, 2),
            "commission": round(comm, 4),
            "realized_pnl": round(trade_pnl, 2),
            "position_after": self.position_qty,
            "avg_price_after": round(self.position_avg_price, self.price_scale),
        })
        return qty, comm

    def _new_order_ids(self, client_order_id: Optional[str]) -> Tuple[str, str]:
        self._order_seq += 1
        oid = f"bt_{self._order_seq}_{uuid.uuid4().hex[:6]}"
        cid = (client_order_id or "").strip() or f"cid_{oid}"
        return oid, cid

    def _opening_qty_for_order(self, side: OrderSide, qty: int) -> int:
        if side.is_buy():
            closing = min(qty, max(0, int(round(-self.position_qty)))) if self.position_qty < -1e-9 else 0
        else:
            closing = min(qty, max(0, int(round(self.position_qty)))) if self.position_qty > 1e-9 else 0
        return max(0, qty - closing)

    def _estimate_futures_available_for_order(
        self,
        side: OrderSide,
        closing_qty: int,
        ref_price: float,
    ) -> Tuple[float, float, float]:
        """
        Возвращает (available_total_with_close, released_margin_est, gross_vm_est),
        учитывая освобождаемое ГО и вариационную маржу при перевороте одним ордером.
        """
        bal = self.get_balance()
        avail_rub = bal.available if bal else max(0.0, self.cash - self._reserved_buy_cash())
        if closing_qty <= 0 or abs(self.position_qty) <= 1e-9:
            return avail_rub, 0.0, 0.0
        released_margin = self.blocked_margin * min(1.0, float(closing_qty) / abs(self.position_qty))
        mult = self._point_multiplier()
        if side.is_buy():
            gross_vm = (self.position_avg_price - float(ref_price)) * float(closing_qty) * mult
        else:
            gross_vm = (float(ref_price) - self.position_avg_price) * float(closing_qty) * mult
        return max(0.0, avail_rub + released_margin + gross_vm), released_margin, gross_vm

    def place_market_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        client_order_id: Optional[str] = None,
    ) -> OrderResult:
        clean = str(ticker or self.ticker).strip().upper()
        with self._lock:
            avail_sess = self.get_trading_availability(clean, order_type="market")
            if not avail_sess.available:
                oid, cid = self._new_order_ids(client_order_id)
                ord_obj = SimulatedOrder(
                    order_id=oid,
                    client_order_id=cid,
                    ticker=clean,
                    side=side,
                    order_type=OrderType.MARKET,
                    requested_qty=int(quantity or 0),
                    remaining_qty=0,
                    limit_price=0.0,
                    created_at_utc=self.current_time_utc,
                    status=OrderStatus.REJECTED,
                    error_message=avail_sess.reason,
                )
                self._orders_by_id[oid] = ord_obj
                self._orders_by_cid[cid] = ord_obj
                return ord_obj.to_order_result(self._broker_id)

            adj_qty = adjust_quantity_to_lot(quantity, self.lot_size)
            exec_price = self._market_exec_price(side)
            oid, cid = self._new_order_ids(client_order_id)

            if adj_qty <= 0 or exec_price <= 0:
                ord_obj = SimulatedOrder(
                    order_id=oid,
                    client_order_id=cid,
                    ticker=clean,
                    side=side,
                    order_type=OrderType.MARKET,
                    requested_qty=adj_qty,
                    remaining_qty=0,
                    limit_price=0.0,
                    created_at_utc=self.current_time_utc,
                    status=OrderStatus.REJECTED,
                    error_message="Некорректный объём или рыночная цена недоступна",
                )
                self._orders_by_id[oid] = ord_obj
                self._orders_by_cid[cid] = ord_obj
                return ord_obj.to_order_result(self._broker_id)

            if self.is_futures:
                opening_qty = self._opening_qty_for_order(side, adj_qty)
                if opening_qty > 0:
                    closing_qty = adj_qty - opening_qty
                    avail_rub, _, _ = self._estimate_futures_available_for_order(side, closing_qty, exec_price)
                    unit_im = self._unit_margin_rub("buy" if side.is_buy() else "sell", exec_price)
                    unit_comm = self._unit_notional_rub(exec_price) * self.commission_rate
                    per_contract = unit_im + unit_comm
                    closing_comm = closing_qty * unit_comm
                    needed = opening_qty * per_contract + closing_comm
                    if avail_rub + 1e-6 < needed:
                        max_open = int(max(0.0, avail_rub - closing_comm) // max(1e-6, per_contract))
                        if closing_qty + max_open >= 1:
                            adj_qty = closing_qty + max_open
                        else:
                            ord_obj = SimulatedOrder(
                                order_id=oid,
                                client_order_id=cid,
                                ticker=clean,
                                side=side,
                                order_type=OrderType.MARKET,
                                requested_qty=adj_qty,
                                remaining_qty=0,
                                limit_price=exec_price,
                                created_at_utc=self.current_time_utc,
                                status=OrderStatus.REJECTED,
                                error_message=f"Недостаточно ГО: требуется {needed:.2f} ₽, доступно {avail_rub:.2f} ₽",
                            )
                            self._orders_by_id[oid] = ord_obj
                            self._orders_by_cid[cid] = ord_obj
                            return ord_obj.to_order_result(self._broker_id)
            elif side.is_buy() and self.position_qty >= 0:
                bal = self.get_balance()
                avail_rub = bal.available if bal else self.cash
                needed = adj_qty * exec_price * (1.0 + self.commission_rate)
                if avail_rub + 1e-6 < needed:
                    max_lots = int(max(0.0, avail_rub) // (self.lot_size * exec_price * (1.0 + self.commission_rate)))
                    if max_lots >= 1 and adj_qty * exec_price <= avail_rub * 1.01:
                        adj_qty = max_lots * self.lot_size
                    else:
                        ord_obj = SimulatedOrder(
                            order_id=oid,
                            client_order_id=cid,
                            ticker=clean,
                            side=side,
                            order_type=OrderType.MARKET,
                            requested_qty=adj_qty,
                            remaining_qty=0,
                            limit_price=exec_price,
                            created_at_utc=self.current_time_utc,
                            status=OrderStatus.REJECTED,
                            error_message=f"Недостаточно средств: требуется {needed:.2f} ₽, доступно {avail_rub:.2f} ₽",
                        )
                        self._orders_by_id[oid] = ord_obj
                        self._orders_by_cid[cid] = ord_obj
                        return ord_obj.to_order_result(self._broker_id)

            ord_obj = SimulatedOrder(
                order_id=oid,
                client_order_id=cid,
                ticker=clean,
                side=side,
                order_type=OrderType.MARKET,
                requested_qty=adj_qty,
                remaining_qty=adj_qty,
                limit_price=exec_price,
                created_at_utc=self.current_time_utc,
            )
            self._orders_by_id[oid] = ord_obj
            self._orders_by_cid[cid] = ord_obj
            filled_qty, _ = self._apply_fill(ord_obj, adj_qty, exec_price)
            if filled_qty <= 0:
                ord_obj.status = OrderStatus.REJECTED
                ord_obj.remaining_qty = 0
                ord_obj.error_message = "Ордер отклонён (недостаточно средств или запрет шорта)"
            return ord_obj.to_order_result(self._broker_id)

    def place_limit_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        price: float,
        client_order_id: Optional[str] = None,
    ) -> OrderResult:
        clean = str(ticker or self.ticker).strip().upper()
        with self._lock:
            avail_sess = self.get_trading_availability(clean, order_type="limit")
            if not avail_sess.available:
                oid, cid = self._new_order_ids(client_order_id)
                ord_obj = SimulatedOrder(
                    order_id=oid,
                    client_order_id=cid,
                    ticker=clean,
                    side=side,
                    order_type=OrderType.LIMIT,
                    requested_qty=int(quantity or 0),
                    remaining_qty=0,
                    limit_price=float(price or 0.0),
                    created_at_utc=self.current_time_utc,
                    status=OrderStatus.REJECTED,
                    error_message=avail_sess.reason,
                )
                self._orders_by_id[oid] = ord_obj
                self._orders_by_cid[cid] = ord_obj
                return ord_obj.to_order_result(self._broker_id)

            adj_qty = adjust_quantity_to_lot(quantity, self.lot_size)
            adj_price = adjust_price_to_step_decimal(float(price or 0.0), self.price_step, self.price_scale)
            oid, cid = self._new_order_ids(client_order_id)

            if adj_qty <= 0 or adj_price <= 0:
                ord_obj = SimulatedOrder(
                    order_id=oid,
                    client_order_id=cid,
                    ticker=clean,
                    side=side,
                    order_type=OrderType.LIMIT,
                    requested_qty=adj_qty,
                    remaining_qty=0,
                    limit_price=adj_price,
                    created_at_utc=self.current_time_utc,
                    status=OrderStatus.REJECTED,
                    error_message="Некорректный объём или цена лимитной заявки",
                )
                self._orders_by_id[oid] = ord_obj
                self._orders_by_cid[cid] = ord_obj
                return ord_obj.to_order_result(self._broker_id)

            reserved = 0.0
            if self.is_futures:
                opening_qty = self._opening_qty_for_order(side, adj_qty)
                if opening_qty > 0:
                    closing_qty = adj_qty - opening_qty
                    avail_rub, released_est, gross_vm_est = self._estimate_futures_available_for_order(
                        side, closing_qty, adj_price
                    )
                    unit_im = self._unit_margin_rub("buy" if side.is_buy() else "sell", adj_price)
                    unit_comm = self._unit_notional_rub(adj_price) * self.commission_rate
                    per_contract = unit_im + unit_comm
                    closing_comm = closing_qty * unit_comm
                    needed = opening_qty * per_contract + closing_comm
                    if avail_rub + 1e-6 < needed:
                        max_open = int(max(0.0, avail_rub - closing_comm) // max(1e-6, per_contract))
                        if closing_qty + max_open >= 1:
                            adj_qty = closing_qty + max_open
                            opening_qty = max_open
                            needed = opening_qty * per_contract + closing_comm
                        else:
                            ord_obj = SimulatedOrder(
                                order_id=oid,
                                client_order_id=cid,
                                ticker=clean,
                                side=side,
                                order_type=OrderType.LIMIT,
                                requested_qty=adj_qty,
                                remaining_qty=0,
                                limit_price=adj_price,
                                created_at_utc=self.current_time_utc,
                                status=OrderStatus.REJECTED,
                                error_message=f"Недостаточно ГО для лимитной заявки: требуется {needed:.2f} ₽, доступно {avail_rub:.2f} ₽",
                            )
                            self._orders_by_id[oid] = ord_obj
                            self._orders_by_cid[cid] = ord_obj
                            return ord_obj.to_order_result(self._broker_id)
                    reserved = max(0.0, needed - released_est - gross_vm_est)
            elif side.is_buy() and self.position_qty >= 0:
                bal = self.get_balance()
                avail_rub = bal.available if bal else self.cash
                needed = adj_qty * adj_price * (1.0 + self.commission_rate)
                if avail_rub + 1e-6 < needed:
                    max_lots = int(max(0.0, avail_rub) // (self.lot_size * adj_price * (1.0 + self.commission_rate)))
                    if max_lots >= 1 and adj_qty * adj_price <= avail_rub * 1.01:
                        adj_qty = max_lots * self.lot_size
                        needed = adj_qty * adj_price * (1.0 + self.commission_rate)
                    else:
                        ord_obj = SimulatedOrder(
                            order_id=oid,
                            client_order_id=cid,
                            ticker=clean,
                            side=side,
                            order_type=OrderType.LIMIT,
                            requested_qty=adj_qty,
                            remaining_qty=0,
                            limit_price=adj_price,
                            created_at_utc=self.current_time_utc,
                            status=OrderStatus.REJECTED,
                            error_message=f"Недостаточно средств для лимитной заявки: требуется {needed:.2f} ₽, доступно {avail_rub:.2f} ₽",
                        )
                        self._orders_by_id[oid] = ord_obj
                        self._orders_by_cid[cid] = ord_obj
                        return ord_obj.to_order_result(self._broker_id)
                reserved = needed

            ord_obj = SimulatedOrder(
                order_id=oid,
                client_order_id=cid,
                ticker=clean,
                side=side,
                order_type=OrderType.LIMIT,
                requested_qty=adj_qty,
                remaining_qty=adj_qty,
                limit_price=adj_price,
                created_at_utc=self.current_time_utc,
                reserved_cash=reserved,
            )
            self._orders_by_id[oid] = ord_obj
            self._orders_by_cid[cid] = ord_obj
            self._active_order_ids.append(oid)

            # Проверка немедленного пересечения рынка (aggressive limit)
            mkt_ref = self._market_exec_price(side)
            if mkt_ref > 0:
                if side.is_buy() and mkt_ref <= adj_price:
                    self._apply_fill(ord_obj, adj_qty, mkt_ref)
                elif side.is_sell() and mkt_ref >= adj_price:
                    self._apply_fill(ord_obj, adj_qty, mkt_ref)

            return ord_obj.to_order_result(self._broker_id)

    def cancel_order(self, order_id: str, client_order_id: Optional[str] = None) -> bool:
        keys = [str(k).strip() for k in (order_id, client_order_id) if k and str(k).strip()]
        if not keys:
            return False
        with self._lock:
            ord_obj = None
            for k in keys:
                ord_obj = self._orders_by_id.get(k) or self._orders_by_cid.get(k)
                if ord_obj is not None:
                    break
            if ord_obj is None or ord_obj.status.is_terminal():
                return False
            ord_obj.status = OrderStatus.CANCELLED
            ord_obj.remaining_qty = 0
            ord_obj.reserved_cash = 0.0
            ord_obj.updated_at_utc = self.current_time_utc
            if ord_obj.order_id in self._active_order_ids:
                self._active_order_ids.remove(ord_obj.order_id)
            return True

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        with self._lock:
            for k in (client_order_id, order_id):
                if not k:
                    continue
                s = str(k).strip()
                ord_obj = self._orders_by_cid.get(s) or self._orders_by_id.get(s)
                if ord_obj is not None:
                    return ord_obj.to_order_result(self._broker_id)
        return None

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        clean = (ticker or "").strip().upper()
        with self._lock:
            out: List[OrderResult] = []
            for oid in list(self._active_order_ids):
                ord_obj = self._orders_by_id.get(oid)
                if ord_obj and not ord_obj.status.is_terminal():
                    if clean and ord_obj.ticker != clean:
                        continue
                    out.append(ord_obj.to_order_result(self._broker_id))
            return out

    # ==================== МЕТОДЫ СВЕДЕНИЯ ПО ИСТОРИИ (3 РЕЖИМА) ====================

    def match_price_point(
        self,
        price: float,
        available_volume_shares: Optional[int] = None,
        dt_utc: Optional[datetime] = None,
        side_hint: str = "UNKNOWN",
        allow_gap_improvement: bool = False,
    ) -> List[Dict[str, Any]]:
        """
        Универсальный шаг сведения активных лимитных ордеров при достижении цены `price`.
        - Если `available_volume_shares` задан (Режимы 2 и 3), лимитный ордер заполняется
          только в пределах доступного объёма сделки с учётом `liquidity_factor` и кратности `lot_size`
          (при нехватке объёма возникает реалистичный PARTIALLY_FILLED).
        - Если `available_volume_shares` is None (Режим 1 m1_fast), лимитный ордер исполняется полностью.
        """
        if price <= 0:
            return []

        matched_events: List[Dict[str, Any]] = []
        with self._lock:
            self.update_market_price(price, dt_utc=dt_utc, side=side_hint)
            if self.respect_moex_schedule:
                avail_lim = self.get_trading_availability(self.ticker, order_type="limit")
                if not avail_lim.limit_available:
                    return []

            rem_pool = available_volume_shares
            for oid in list(self._active_order_ids):
                ord_obj = self._orders_by_id.get(oid)
                if ord_obj is None or ord_obj.status.is_terminal() or ord_obj.remaining_qty <= 0:
                    continue

                can_fill = False
                exec_p = ord_obj.limit_price

                if ord_obj.side.is_buy() and price <= ord_obj.limit_price + 1e-9:
                    can_fill = True
                    exec_p = min(ord_obj.limit_price, price) if allow_gap_improvement else ord_obj.limit_price
                elif ord_obj.side.is_sell() and price >= ord_obj.limit_price - 1e-9:
                    can_fill = True
                    exec_p = max(ord_obj.limit_price, price) if allow_gap_improvement else ord_obj.limit_price

                if not can_fill:
                    continue

                if rem_pool is None:
                    qty_to_fill = ord_obj.remaining_qty
                else:
                    if rem_pool <= 0:
                        continue
                    # Если сделка прошла строго лучше лимита — доступна вся ликвидность тика;
                    # на точном касании лимитной цены берём долю с учётом очереди в стакане.
                    strictly_through = (
                        (ord_obj.side.is_buy() and price < ord_obj.limit_price - 1e-9)
                        or (ord_obj.side.is_sell() and price > ord_obj.limit_price + 1e-9)
                    )
                    factor = 1.0 if strictly_through else max(0.1, min(1.0, self.liquidity_factor))
                    cap_shares = int(rem_pool * factor)
                    cap_lots = cap_shares // self.lot_size
                    if cap_lots <= 0 and rem_pool >= self.lot_size:
                        cap_lots = 1
                    cap_aligned = cap_lots * self.lot_size
                    qty_to_fill = min(ord_obj.remaining_qty, cap_aligned)
                    if qty_to_fill <= 0:
                        continue

                filled_qty, comm = self._apply_fill(ord_obj, qty_to_fill, exec_p)
                if filled_qty > 0:
                    if rem_pool is not None:
                        rem_pool = max(0, rem_pool - filled_qty)
                    matched_events.append({
                        "order_id": ord_obj.order_id,
                        "client_order_id": ord_obj.client_order_id,
                        "side": ord_obj.side.value,
                        "filled_qty": filled_qty,
                        "avg_price": exec_p,
                        "commission": comm,
                        "status": ord_obj.status.value,
                    })

        return matched_events

    def process_tick(self, tick: BacktestTick) -> List[Dict[str, Any]]:
        """Сведение по одной реальной или синтетической сделке (Режимы 2 и 3)."""
        dt_utc = datetime.fromtimestamp(tick.ts_ms / 1000.0, tz=timezone.utc) if tick.ts_ms > 0 else parse_utc_datetime(tick.time)
        return self.match_price_point(
            price=float(tick.price),
            available_volume_shares=max(self.lot_size, int(tick.quantity)),
            dt_utc=dt_utc,
            side_hint=tick.side,
            allow_gap_improvement=False,
        )

    @staticmethod
    def intrabar_waypoints_m1(bar: Dict[str, Any]) -> List[Tuple[float, bool]]:
        """
        Возвращает детерминированную последовательность ценовых точек внутри M1 свечи:
          - Бычья (close >= open): Open (gap=True) -> Low -> High -> Close
          - Медвежья (close < open): Open (gap=True) -> High -> Low -> Close
        """
        o = float(bar["open"])
        h = float(bar["high"])
        l = float(bar["low"])
        c = float(bar["close"])
        if c >= o:
            raw = [(o, True), (l, False), (h, False), (c, False)]
        else:
            raw = [(o, True), (h, False), (l, False), (c, False)]

        deduped: List[Tuple[float, bool]] = []
        for p, is_open in raw:
            if not deduped or abs(deduped[-1][0] - p) > 1e-9:
                deduped.append((p, is_open))
        return deduped

    def process_m1_bar(self, bar: Dict[str, Any]) -> List[Dict[str, Any]]:
        """
        Сведение активных ордеров на минутной свече M1 (Режим 1 m1_fast).
        """
        dt_utc = parse_utc_datetime(bar.get("time")) or self.current_time_utc
        events: List[Dict[str, Any]] = []
        for idx, (wp_price, is_open) in enumerate(self.intrabar_waypoints_m1(bar)):
            wp_dt = dt_utc.replace(second=min(59, idx * 15))
            ev = self.match_price_point(
                price=wp_price,
                available_volume_shares=None,
                dt_utc=wp_dt,
                allow_gap_improvement=is_open,
            )
            if ev:
                events.extend(ev)
        self.append_closed_m1_candle(bar)
        return events
