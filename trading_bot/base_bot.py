# trading_bot/base_bot.py
# Базовый класс для работы с API БКС: авторизация, WebSocket, заявки, баланс, позиции

import json
import sys
import io
import os
try:
    import requests
    from requests.adapters import HTTPAdapter
    from urllib3.poolmanager import PoolManager
except ImportError:
    try:
        from .http_client import requests, HTTPAdapter
    except ImportError:
        from trading_bot.http_client import requests, HTTPAdapter
    PoolManager = object

try:
    import websocket
except ImportError:
    websocket = None

try:
    import websockets
except ImportError:
    websockets = None

from datetime import datetime, timedelta, time, timezone
import time as time_module
from typing import Dict, Optional, List, Any, Tuple, Callable
import uuid
from decimal import Decimal, InvalidOperation, ROUND_FLOOR, ROUND_CEILING, ROUND_HALF_UP
import ssl
import threading
import asyncio
from collections import Counter
import traceback
from builtins import isinstance
from dataclasses import dataclass, asdict

try:
    from .common import logger, clean_emoji, emit_trading_event
    from .candle_subscriber import LastCandleSubscriber
    from .utils import is_empty_candle, check_ticker_exists, is_market_open, get_market_availability, get_futures_spec_moex, get_exchange_now_utc
    from .adapters import (
        BaseExchangeAdapter,
        ExchangeAdapterFactory,
        MSK_TZ,
        OrderSide,
        OrderType,
        OrderStatus,
        OrderResult,
        AccountBalance,
        Position,
        TickerInfo,
        TradingSessionAvailability,
        is_futures_class_code,
        get_forts_clearing_window_end_utc,
    )
except ImportError:
    from common import logger, clean_emoji, emit_trading_event
    from candle_subscriber import LastCandleSubscriber
    from utils import is_empty_candle, check_ticker_exists, is_market_open, get_market_availability, get_futures_spec_moex, get_exchange_now_utc
    from adapters import (
        BaseExchangeAdapter,
        ExchangeAdapterFactory,
        MSK_TZ,
        OrderSide,
        OrderType,
        OrderStatus,
        OrderResult,
        AccountBalance,
        Position,
        TickerInfo,
        TradingSessionAvailability,
        is_futures_class_code,
        get_forts_clearing_window_end_utc,
    )


KNOWN_LOT_SIZES: Dict[str, int] = {
    "SNGS": 100,
    "SNGSP": 10,
    "GAZP": 10,
    "VTBR": 1,
    "MOEX": 10,
    "ALRS": 10,
    "NLMK": 10,
    "TATN": 1,
    "TATNP": 1,
    "FLOT": 10,
    "MAGN": 10,
    "MTSS": 10,
    "AFLT": 10,
    "IRAO": 100,
    "FEES": 10000,
    "HYDR": 1000,
    "RUAL": 10,
    "SELG": 10,
    "SBER": 1,
    "SBERP": 1,
    "ROSN": 1,
    "LKOH": 1,
    "GMKN": 10,
    "YDEX": 1,
    "YNDX": 1,
    "NVTK": 1,
    "MGNT": 1,
    "PLZL": 1,
    "PIKK": 1,
    "OZON": 1,
    "VKCO": 1,
    "T": 1,
    "TCSG": 1,
}


@dataclass
class OrderBookLevel:
    price: float
    quantity: int

@dataclass
class OrderBook:
    ticker: str
    class_code: str
    depth: int
    timestamp: datetime
    bids: List[OrderBookLevel]
    asks: List[OrderBookLevel]
    bid_volume: int
    ask_volume: int
    limit_up: Optional[float] = None
    limit_down: Optional[float] = None
    is_consistent: bool = True
    
    def get_spread(self) -> Optional[float]:
        if self.bids and self.asks:
            return self.asks[0].price - self.bids[0].price
        return None
    
    def get_imbalance(self) -> int:
        return self.bid_volume - self.ask_volume
    
    def get_mid_price(self) -> Optional[float]:
        spread = self.get_spread()
        if spread is not None and self.bids and self.asks:
            return (self.bids[0].price + self.asks[0].price) / 2
        return None


def compute_orderbook_chase_plan(
    *,
    side: str,
    my_price: float,
    my_rem_qty: float,
    best_bid: Optional[float],
    best_bid_qty: float,
    best_ask: Optional[float],
    best_ask_qty: float,
    step: float,
    order_age_sec: float = 0.0,
    dwell_taker_sec: float = 2.0,
    allow_taker_on_min_spread: bool = True,
    aggressive_exit: bool = False,
    chase_count: int = 0,
) -> Dict[str, Any]:
    """
    Чистая функция планирования перестановки активной лимитной заявки по текущему стакану.
    Правила:
      1. Никогда не перебивает саму себя, если наша заявка уже единственная лучшая в стакане
         (best_ask == my_price и best_ask_qty <= my_rem_qty для SELL; симметрично для BUY).
      2. Как только мы перестали быть первыми в стакане (перебили ценой или впереди/рядом чужой объём):
         - если спред >= 2 шагов: переставляемся на 1 шаг лучше рынка (best_ask - step / best_bid + step) — Maker #1;
         - если спред == 1 шаг (минимальный): при allow_taker_on_min_spread=True допускается удар в
           встречный край стакана (best_bid для SELL / best_ask для BUY — Taker), сразу при перебитии
           или после короткого ожидания dwell_taker_sec на общей лучшей цене.
      3. Для защитного агрессивного выхода (aggressive_exit=True) бьёт в рынок со сдвигом до 2 шагов.
    Возвращает словарь: {"action": "hold"|"reprice", "target_price": Optional[float], "mode": str, "reason": str}.
    """
    eff_step = float(step or 0.0)
    if eff_step <= 0:
        eff_step = 0.01
    eps = eff_step * 0.25

    try:
        my_p = float(my_price or 0.0)
        rem_q = max(0.0, float(my_rem_qty or 0.0))
        b_bid = float(best_bid or 0.0)
        b_ask = float(best_ask or 0.0)
        b_bid_q = max(0.0, float(best_bid_qty or 0.0))
        b_ask_q = max(0.0, float(best_ask_qty or 0.0))
    except (TypeError, ValueError):
        return {"action": "hold", "target_price": None, "mode": "none", "reason": "invalid_inputs"}

    if my_p <= 0 or b_bid <= 0 or b_ask <= 0 or b_ask < b_bid:
        return {"action": "hold", "target_price": None, "mode": "none", "reason": "no_orderbook"}

    mid = (b_bid + b_ask) / 2.0
    if mid > 0 and ((b_ask - b_bid) / mid) > 0.05:
        return {"action": "hold", "target_price": None, "mode": "none", "reason": "abnormal_spread"}

    side_norm = str(side or "").strip().lower()
    is_buy = side_norm in ("buy", "long", "1")
    spread = b_ask - b_bid
    has_two_tick_spread = spread >= (2.0 * eff_step - eps)

    if aggressive_exit:
        shift_ticks = min(2, max(0, int(chase_count or 0)))
        if is_buy:
            target = b_ask + shift_ticks * eff_step
            if my_p < b_ask - eps:
                return {"action": "reprice", "target_price": target, "mode": "taker_strike", "reason": "aggressive_exit_chase"}
            if order_age_sec >= dwell_taker_sec:
                next_ticks = min(2, shift_ticks + 1)
                next_target = b_ask + next_ticks * eff_step
                if next_target > my_p + eps:
                    return {"action": "reprice", "target_price": next_target, "mode": "taker_strike", "reason": "aggressive_exit_step"}
            return {"action": "hold", "target_price": None, "mode": "taker_strike", "reason": "aggressive_exit_at_market"}
        else:
            target = max(eff_step, b_bid - shift_ticks * eff_step)
            if my_p > b_bid + eps:
                return {"action": "reprice", "target_price": target, "mode": "taker_strike", "reason": "aggressive_exit_chase"}
            if order_age_sec >= dwell_taker_sec:
                next_ticks = min(2, shift_ticks + 1)
                next_target = max(eff_step, b_bid - next_ticks * eff_step)
                if next_target < my_p - eps:
                    return {"action": "reprice", "target_price": next_target, "mode": "taker_strike", "reason": "aggressive_exit_step"}
            return {"action": "hold", "target_price": None, "mode": "taker_strike", "reason": "aggressive_exit_at_market"}

    if is_buy:
        # 1) Мы уже строго лучше лучшего Bid
        if my_p > b_bid + eps:
            return {"action": "hold", "target_price": None, "mode": "maker_first", "reason": "strictly_first"}
        # 2) Мы стоим ровно на лучшем Bid
        if abs(my_p - b_bid) <= eps:
            if b_bid_q <= 0 or b_bid_q <= rem_q + 1e-6:
                return {"action": "hold", "target_price": None, "mode": "maker_first", "reason": "sole_first_in_book"}
            # На лучшем Bid есть чужой объём (мы не одни первые в очереди)
            if has_two_tick_spread:
                return {
                    "action": "reprice",
                    "target_price": b_bid + eff_step,
                    "mode": "maker_first",
                    "reason": "shared_top_level_step_ahead",
                }
            if allow_taker_on_min_spread and order_age_sec >= dwell_taker_sec:
                return {
                    "action": "reprice",
                    "target_price": b_ask,
                    "mode": "taker_strike",
                    "reason": "min_spread_queue_taker",
                }
            return {"action": "hold", "target_price": None, "mode": "maker_first", "reason": "min_spread_dwell_wait"}
        # 3) Нас перебили (best_bid > my_price) — мы больше не первые в стакане!
        if has_two_tick_spread:
            return {
                "action": "reprice",
                "target_price": b_bid + eff_step,
                "mode": "maker_first",
                "reason": "outbid_step_ahead",
            }
        if allow_taker_on_min_spread:
            return {
                "action": "reprice",
                "target_price": b_ask,
                "mode": "taker_strike",
                "reason": "outbid_min_spread_taker",
            }
        return {
            "action": "reprice",
            "target_price": b_bid,
            "mode": "maker_join",
            "reason": "outbid_join_best",
        }
    else:
        # SELL: симметричная логика
        # 1) Мы уже строго лучше лучшего Ask
        if my_p < b_ask - eps:
            return {"action": "hold", "target_price": None, "mode": "maker_first", "reason": "strictly_first"}
        # 2) Мы стоим ровно на лучшем Ask
        if abs(my_p - b_ask) <= eps:
            if b_ask_q <= 0 or b_ask_q <= rem_q + 1e-6:
                return {"action": "hold", "target_price": None, "mode": "maker_first", "reason": "sole_first_in_book"}
            # На лучшем Ask стоит чужой объём — мы не единственные первые в очереди
            if has_two_tick_spread:
                return {
                    "action": "reprice",
                    "target_price": max(eff_step, b_ask - eff_step),
                    "mode": "maker_first",
                    "reason": "shared_top_level_step_ahead",
                }
            if allow_taker_on_min_spread and order_age_sec >= dwell_taker_sec:
                return {
                    "action": "reprice",
                    "target_price": b_bid,
                    "mode": "taker_strike",
                    "reason": "min_spread_queue_taker",
                }
            return {"action": "hold", "target_price": None, "mode": "maker_first", "reason": "min_spread_dwell_wait"}
        # 3) Нас перебили (best_ask < my_price) — мы больше не первые в стакане!
        if has_two_tick_spread:
            return {
                "action": "reprice",
                "target_price": max(eff_step, b_ask - eff_step),
                "mode": "maker_first",
                "reason": "outbid_step_ahead",
            }
        if allow_taker_on_min_spread:
            return {
                "action": "reprice",
                "target_price": b_bid,
                "mode": "taker_strike",
                "reason": "outbid_min_spread_taker",
            }
        return {
            "action": "reprice",
            "target_price": b_ask,
            "mode": "maker_join",
            "reason": "outbid_join_best",
        }


class BCSBaseBot:
    _GLOBAL_RECOVERY_LOCK = threading.Lock()
    
    def __init__(
        self,
        refresh_token: str,
        order_type: str = "market",
        clear_console: bool = True,
        candle_interval: int = 60,
        workdir: str = ".",
        adapter: Optional[BaseExchangeAdapter] = None,
        broker: str = "bcs",
        account_id: Optional[str] = None,
        user_id: Optional[str] = None,
        backtest_mode: bool = False,
        class_code: str = "TQBR",
    ):
        self.workdir = workdir
        self.user_id: Optional[str] = (str(user_id).strip() if user_id else None) or (os.environ.get("USER_ID", "").strip() or None)
        self.refresh_token = refresh_token
        self.order_type = order_type
        self.clear_console = clear_console
        self.backtest_mode: bool = bool(backtest_mode or str(broker or "").strip().lower() == "backtest" or (adapter is not None and getattr(adapter, "broker_id", "") == "backtest"))

        # Инициализация унифицированного коннектора (Adapter / Facade)
        if adapter is not None:
            self.adapter = adapter
        else:
            self.adapter = ExchangeAdapterFactory.create(
                broker=broker,
                token=refresh_token,
                account_id=account_id,
                workdir=workdir
            )
        self.broker_id = self.adapter.broker_id
        self.broker_name = self.adapter.broker_name
        self.account_id: Optional[str] = account_id or getattr(self.adapter, 'account_id', None)
        self._placed_order_ids: set = set()

        self.access_token: Optional[str] = None
        self.token_expiry: Optional[datetime] = None
        self.base_url = "https://be.broker.ru"
        self.session = None
        if not self.backtest_mode and requests is not None:
            try:
                self.session = requests.Session()
                retries = HTTPAdapter(max_retries=3)
                self.session.mount('https://', retries)

                class TLSAdapter(HTTPAdapter):
                    def init_poolmanager(self, *args, **kwargs):
                        try:
                            try:
                                from .tls_utils import create_broker_ssl_context
                            except ImportError:
                                from tls_utils import create_broker_ssl_context
                            context = create_broker_ssl_context("base_bot")
                        except Exception:
                            context = ssl.create_default_context()
                            context.minimum_version = ssl.TLSVersion.TLSv1_2
                        kwargs['ssl_context'] = context
                        return super().init_poolmanager(*args, **kwargs)

                self.session.mount('https://', TLSAdapter())
            except Exception:
                pass

        if self.broker_id == "bcs" and self.refresh_token:
            self.get_access_token()
        else:
            self.adapter.authenticate()
            self.broker_name = self.adapter.broker_name
            adapter_account = getattr(self.adapter, 'account_id', None) or getattr(self.adapter, 'client_id', None)
            if adapter_account and (not self.account_id or self.account_id != adapter_account):
                self.account_id = adapter_account

        self.ws_orders_lock = threading.Lock()
        self.ws = None
        self.ws_thread = None
        self.ws_connected = False
        self.ws_last_pong = time_module.time()

        self.orders_ws_thread = None
        self.execution_ws_thread = None
        self.execution_ws = None
        self.orders_stream_connected = False
        self.execution_stream_connected = False

        self.ticker: Optional[str] = None
        self.settle_code: Optional[str] = None
        self.lot_size: int = 1
        self.price_step: Optional[float] = None
        self.minimum_step: Optional[float] = None
        self.price_scale: Optional[int] = None
        self.is_can_short: Optional[bool] = None
        self.is_qualified_only: Optional[bool] = None
        self.class_code: str = str(class_code or "TQBR").strip().upper() or "TQBR"
        self.step_price: Optional[float] = None
        self.initial_margin_buy: Optional[float] = None
        self.initial_margin_sell: Optional[float] = None
        self.expiration_date: Optional[str] = None
        self.basic_asset: Optional[str] = None
        self._position_data_unknown: bool = False

        self.current_quantity: float = 0.0
        self.current_invested: float = 0.0
        self.average_price: float = 0.0
        self.position_open: bool = False

        self.short_quantity: float = 0.0
        self.short_invested: float = 0.0
        self.short_average_price: float = 0.0
        self.short_position_open: bool = False
        self._short_reject_count: int = 0
        self._short_disabled: bool = False
        self._own_position_confirmed: bool = False
        self._own_position_side: str = "flat"
        self._own_position_qty: float = 0.0
        self._own_average_price: float = 0.0
        self._open_position_commission: float = 0.0
        self._last_ignored_external_qty: float = 0.0
        self._order_retry_cooldown_until: float = 0.0
        self.deferred_order: Optional[Dict[str, Any]] = None
        self._last_chase_count: int = 0
        self._next_order_context: Optional[Dict[str, Any]] = None

        self.active_orders: List[str] = []
        self.orders_confirmed: Dict[str, bool] = {}
        self._active_order_meta: Dict[str, Dict[str, Any]] = {}
        self._active_order_lock = threading.RLock()
        self._bot_cancelled_order_ids: set = set()
        self._last_planka_log: Dict[str, float] = {}
        self._last_fill_ts_for_whipsaw: float = 0.0
        self.last_api_error: Optional[str] = None
        self.free_cash: Optional[float] = None
        self.free_cash_t0: Optional[float] = None
        self.free_cash_t365: Optional[float] = None 
        self.total_unrealized_pl: float = 0.0 

        self.last_balance_check: float = 0
        self.cached_price: Optional[float] = None
        self.last_price_fetch: float = 0
        self._live_price_confirmed: bool = False
        self._bot_started_at: float = time_module.time()
        self._pending_price_outlier: Optional[Tuple[float, float]] = None
        self._last_price_guard_log_ts: float = 0.0
        self._configured_order_type: str = str(order_type or "market").strip().lower()
        self._session_limit_override: bool = False
        self._market_reject_count: int = 0
        self._last_session_key: Optional[str] = None
        self.order_type = self._configured_order_type
        self.clear_console = clear_console
        self.PASSIVE_ACCUMULATION_THRESHOLD_RUB: float = 100000.0

        self.total_pnl_state_file = os.path.join(self.workdir, "total_pnl_state.json")
        self.daily_loss_limit_file = os.path.join(self.workdir, "daily_loss_limit_state.json")

        self.available_cash: Optional[float] = None
        self.available_cash_t1: Optional[float] = None

        self.daily_pnl_pct: float = 0.0
        self.daily_initial_equity: Optional[float] = None
        self._daily_date: Optional[str] = None
        self.last_equity_update: float = 0

        self.total_initial_equity: Optional[float] = None
        self.risk_reference_equity: Optional[float] = None
        self.risk_reference_equity_file = os.path.join(self.workdir, "position_risk_state.json")
        self.total_pnl_pct: float = 0.0
        self.total_pnl_abs: float = 0.0

        self.daily_loss_limit: Optional[float] = None
        self.daily_loss_exceeded: bool = False
        self.daily_loss_date: Optional[str] = None
        self.daily_realized_pl = 0.0

        self.unrealized_pl: float = 0.0
        self.realized_pl: float = 0.0
        self.total_pl: float = 0.0
        self.trades_count: int = 0

        self.execution_history: List[Dict] = []
        self._processed_order_pl_ids: set = set()
        self._order_pl_applied_qty: Dict[str, float] = {}
        self._order_pl_applied_comm: Dict[str, float] = {}
        self._order_pos_applied_qty: Dict[str, float] = {}
        self._processed_execution_ids: set = set()
        self._processed_execution_ids_max: int = 1000
        self._orders_in_flight: int = 0
        self._order_meta_history: Dict[str, Dict] = {}
        self._loss_limit_warned_key: Optional[str] = None
        self.realized_pl_file = os.path.join(self.workdir, "realized_pl_state.json")

        if not self.backtest_mode:
            self._load_total_pnl_state()
            self._load_daily_loss_state()
            self._load_realized_pl_state()
            self._load_risk_reference_equity()

        self.cached_bid: Optional[float] = None
        self.cached_ask: Optional[float] = None
        self.cached_spread: Optional[float] = None
        self.realtime_candle: Optional[Dict] = None
        self.candle_interval = candle_interval
    
        self.ws_portfolio_data: Optional[Dict] = None
        self.ws_positions: Dict[str, Dict] = {}
        self.ws_orders: Dict[str, Dict] = {}

        self.last_ws_balance_update = 0
        self.balance_update_from_ws = False
        self.first_balance_received = False
        self.confirmed_balance = None

        self.market_ws = None
        self.market_ws_thread = None
        self.market_ws_connected = False

        self.last_order_book: Optional[OrderBook] = None
        self.order_book_depth: int = 20
        self.order_book_subscribed: bool = False
        self.order_book_update_time: float = 0.0

        self.orderbook_ws = None
        self.orderbook_ws_thread = None
        self.orderbook_ws_connected = False
        self._orderbook_async_loop = None
        self._orderbook_wake_event = threading.Event()

        self.candle_subscriber: Optional['LastCandleSubscriber'] = None
        self.last_candle_callback = None
        self._order_creation_time: Dict[str, float] = {}
        self._bypass_loss_check: bool = False

        self.current_candle: Optional[Dict] = None
        self.candle_history: List[Dict] = []

        self._recovery_busy = False
        self._recovery_busy_lock = threading.Lock()
        self._recovery_cooldown_until = 0.0
        self._recovery_last_attempt_time = 0.0
        self._rest_rate_limited_until = 0.0
        self._rest_rate_limit_log_time = 0.0
        self._rest_night_block_start_hour = 21.0
        self._rest_night_block_end_hour = 3.0

        self._portfolio_ws_snapshot_valid = False
        self._portfolio_ws_snapshot_time = 0.0
        self._portfolio_ws_last_message_time = 0.0
        self._limits_ws_snapshot_valid = False
        self._limits_ws_snapshot_time = 0.0

        self._connection_state = {
            'status': 'unknown',
            'disconnect_start': 0,
            'reconnect_attempts': 0,
            'last_successful_ping': 0,
            'consecutive_failures': 0,
            'recovery_mode': False,
            'position_frozen': False,
            'last_position_check': 0,
            'position_snapshot': None,
            'last_failure_stage': None,
            'last_failure_reason': None,
            'last_failure_time': 0,
            'last_success_time': 0,
            'total_recovery_failures': 0,
        }

        self._recovery_config = {
            'max_reconnect_attempts': 20,
            'reconnect_delay_base': 5,
            'reconnect_delay_max': 300,
            'health_check_interval': 30,
            'position_freeze_duration': 300,
            'emergency_exit_threshold': 600,
            'price_fallback_ttl': 120,
            'portfolio_ws_stale_after': 30,
            'limits_ws_stale_after': 30,
            'rest_retry_after_429': 30,
            'recovery_health_log_interval': 30,
            'recovery_min_attempt_interval': 5,
            'recovery_success_cooldown': 15,
            'startup_grace_period': 15.0,
        }

        self._startup_timestamp = time_module.time()
        self._next_reconnect_attempt_time = 0.0
        self._last_reconnect_max_warn_time = 0.0

        self._recovery_cache = {
            'last_known_price': None,
            'last_known_position': None,
            'last_known_balance': None,
            'last_known_time': 0,
            'pending_orders': [],
            'unconfirmed_trades': [],
            'restored': False,
        }

        self._last_consistency_check = 0
        self._last_reopen_check = 0
        self._sync_in_progress = False
        self.ws_last_reconnect = 0

        self._money_limits = {}
        self._depo_limits = {}
        self._ws_positions_by_term = {}
        self._position_lock = threading.RLock()

        self._trading_schedule_cache: Optional[Dict[str, Any]] = None
        self._trading_schedule_cache_key: Optional[Tuple[str, str, str]] = None
        self._trading_schedule_cache_time: float = 0.0
        self._trading_schedule_ttl: int = 86400
        self._trading_status_cache: Optional[Dict[str, Any]] = None
        self._trading_status_cache_time: float = 0.0
        self._trading_status_ttl: int = 5
        self._market_state: str = 'UNKNOWN'
        self._market_state_reason: str = 'Статус еще не получен'
        self._market_state_next_change: Optional[datetime] = None
        self._market_log_last_key = None
        self._market_log_last_time = 0.0
        self._balance_log_last_time = 0.0
        self._orderbook_log_last_time = 0.0

        self.is_active = True
        self._setup_signal_handlers()

        if self.broker_id == "bcs" and self.refresh_token:
            self._start_websocket()
            self._start_orders_websocket()
            self._start_execution_websocket()
            self._start_orderbook_websocket()
            logger.info("BCSBaseBot инициализирован: BCS schedule/status + streams")
        else:
            self.ws_connected = False
            self.orders_stream_connected = True
            self.execution_stream_connected = True
            logger.info(f"Unified Connector инициализирован: брокер {self.broker_name} (ID: {self.broker_id})")

    def _setup_signal_handlers(self):
        import signal
        def signal_handler(signum, frame):
            signal_name = signal.Signals(signum).name
            logger.info(f"📡 Получен сигнал {signal_name}, выполняем graceful shutdown...")
            self._save_recovery_snapshot()
            self.is_active = False
            self._connection_state['recovery_mode'] = False
            for order_id in self.active_orders[:]:
                try:
                    self.cancel_order(order_id)
                    logger.info(f"   Отменена заявка: {order_id}")
                except Exception:
                    pass
            logger.info("✅ Graceful shutdown завершён")
    
        try:
            signal.signal(signal.SIGINT, signal_handler)
            signal.signal(signal.SIGTERM, signal_handler)
        except Exception as e:
            logger.warning(f"Не удалось настроить обработчики сигналов: {e}")

    def _recovery_failure(self, stage: str, reason: str) -> None:
        now = time_module.time()
        self._connection_state['last_failure_stage'] = stage
        self._connection_state['last_failure_reason'] = str(reason)
        self._connection_state['last_failure_time'] = now
        self._connection_state['total_recovery_failures'] += 1
        elapsed = now - self._connection_state.get('disconnect_start', now)
        logger.error(
            f"[RECOVERY] FAIL stage={stage}; reason={reason}; elapsed={elapsed:.1f}s; "
            f"attempt={self._connection_state.get('reconnect_attempts', 0)}/{self._recovery_config['max_reconnect_attempts']}"
        )

    def _recovery_success(self, stage: str) -> None:
        self._connection_state['last_success_time'] = time_module.time()
        logger.debug(f"[RECOVERY] OK stage={stage}")

    def _portfolio_ws_fresh(self) -> bool:
        if not self.ws_connected or not self._portfolio_ws_snapshot_valid:
            return False
        age = time_module.time() - self._portfolio_ws_snapshot_time
        return age <= self._recovery_config['portfolio_ws_stale_after']

    def _limits_ws_fresh(self) -> bool:
        if not self._limits_ws_snapshot_valid:
            return False
        age = time_module.time() - self._limits_ws_snapshot_time
        return age <= self._recovery_config['limits_ws_stale_after']

    def _cached_schedule_has_open_session(self, now: Optional[datetime] = None) -> Optional[bool]:
        schedule = getattr(self, '_trading_schedule_cache', None)
        cache_key = getattr(self, '_trading_schedule_cache_key', None)
        now = now or datetime.now(timezone.utc)
        if not schedule or not isinstance(now, datetime):
            return None

        now_utc = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
        now_msk_date = now_utc.astimezone(MSK_TZ).date().isoformat()
        now_utc_date = now_utc.date().isoformat()
        cls_code = str(getattr(self, 'class_code', 'TQBR') or 'TQBR')
        tkr = str(getattr(self, 'ticker', 'SBER') or 'SBER')
        if cache_key not in ((cls_code, tkr, now_msk_date), (cls_code, tkr, now_utc_date)):
            return None

        sessions = schedule.get('sessions')
        if not isinstance(sessions, list):
            return None
        if not sessions and not schedule.get('is_holiday', False):
            return None
        for session in sessions:
            start = session.get('start')
            end = session.get('end')
            status = str(session.get('status') or '').upper()
            if not isinstance(start, datetime) or not isinstance(end, datetime):
                continue
            if start.tzinfo is None:
                start = start.replace(tzinfo=timezone.utc)
            if end.tzinfo is None:
                end = end.replace(tzinfo=timezone.utc)
            if end < start:
                end = end + timedelta(days=1)
            if status == 'OPEN' and start <= now_utc <= end:
                return True
        return False

    def _is_rest_night_blocked(self, now: Optional[datetime] = None) -> bool:
        now = now or datetime.now(timezone.utc)
        hour = now.hour + now.minute / 60.0 + now.second / 3600.0
        # 21:00 - 03:00 UTC соответствует ночному технологическому окну 00:00 - 06:00 МСК
        return hour >= self._rest_night_block_start_hour or hour < self._rest_night_block_end_hour

    def _rest_request_allowed(self) -> bool:
        now = datetime.now(timezone.utc)
        now_ts = time_module.time()
        if now_ts < self._rest_rate_limited_until:
            return False
        cached_open = self._cached_schedule_has_open_session(now)
        if cached_open is False:
            return False
        if cached_open is None and self._is_rest_night_blocked(now):
            return False
        return True

    def _mark_rest_rate_limited(self, retry_after: Optional[float] = None, source: str = 'REST') -> None:
        delay = max(1.0, float(retry_after or self._recovery_config['rest_retry_after_429']))
        self._rest_rate_limited_until = max(self._rest_rate_limited_until, time_module.time() + delay)
        now = time_module.time()
        if now - self._rest_rate_limit_log_time >= 5:
            self._rest_rate_limit_log_time = now
            logger.warning(f'[REST-RATE-LIMIT] {source}: HTTP 429; REST disabled for ~{delay:.0f}s')

    def _parse_retry_after(self, response) -> Optional[float]:
        try:
            value = response.headers.get('Retry-After')
            if value is not None:
                return float(value)
        except Exception:
            pass
        return None

    def _check_internet_connection_detailed(self) -> Tuple[bool, str]:
        import socket
        try:
            addresses = socket.getaddrinfo('be.broker.ru', 443, type=socket.SOCK_STREAM)
            ip = addresses[0][4][0] if addresses else None
            if not ip:
                return False, 'DNS be.broker.ru: пустой ответ'
        except Exception as e:
            return False, f'DNS be.broker.ru: {type(e).__name__}: {e}'
        try:
            with socket.create_connection(('be.broker.ru', 443), timeout=5):
                pass
            return True, f'TCP be.broker.ru:443 доступен ({ip})'
        except Exception as e:
            return False, f'TCP be.broker.ru:443 недоступен ({ip}): {type(e).__name__}: {e}'

    def _log_recovery_health(self) -> None:
        logger.debug(
            '[RECOVERY] HEALTH '
            f"portfolio_ws={self.ws_connected}; orders_ws={self.orders_stream_connected}; "
            f"execution_ws={self.execution_stream_connected}; orderbook_ws={self.orderbook_ws_connected}; "
            f"access_token={'yes' if self.access_token else 'no'}; ticker={self.ticker}; "
            f"position={self.current_quantity}; short={self.short_quantity}; balance={self.free_cash}"
        )

    def _save_recovery_snapshot(self):
        self._recovery_cache['last_known_price'] = self.cached_price
        self._recovery_cache['last_known_position'] = {
            'quantity': self.current_quantity,
            'average_price': self.average_price,
            'invested': self.current_invested,
            'position_open': self.position_open
        }
        self._recovery_cache['last_known_balance'] = self.free_cash
        self._recovery_cache['last_known_time'] = time_module.time()
        self._recovery_cache['pending_orders'] = self.active_orders.copy()
    
        try:
            snapshot = {
                'timestamp': self._recovery_cache['last_known_time'],
                'price': self._recovery_cache['last_known_price'],
                'position': self._recovery_cache['last_known_position'],
                'balance': self._recovery_cache['last_known_balance'],
                'orders': self._recovery_cache['pending_orders']
            }
            snap_path = os.path.join(self.workdir, 'recovery_snapshot.json')
            with open(snap_path, 'w', encoding='utf-8') as f:
                json.dump(snapshot, f, indent=2, ensure_ascii=False)
        except Exception as e:
            logger.debug(f"Не удалось сохранить снимок: {e}")

    def _load_recovery_snapshot(self) -> bool:
        try:
            snap_path = os.path.join(self.workdir, 'recovery_snapshot.json')
            if not os.path.exists(snap_path):
                return False
            with open(snap_path, 'r', encoding='utf-8') as f:
                snapshot = json.load(f)
            snapshot_time = snapshot.get('timestamp', 0)
            if time_module.time() - snapshot_time > 3600:
                return False
            self.current_quantity = 0.0
            self.average_price = 0.0
            self.current_invested = 0.0
            self.position_open = False
            self.short_quantity = 0.0
            self.short_average_price = 0.0
            self.short_invested = 0.0
            self.short_position_open = False
            self.cached_price = snapshot.get('price')
            self.free_cash = snapshot.get('balance')
            self._recovery_cache['pending_orders'] = snapshot.get('orders', [])
            return True
        except Exception as e:
            logger.error(f"Ошибка загрузки снимка: {e}")
            return False

    def _enter_recovery_mode(self, reason: str = "Сбой соединения"):
        now = time_module.time()
        if self._connection_state['recovery_mode']:
            return
        if now < self._recovery_cooldown_until:
            return
        logger.warning(f"⚠️ ВХОД В РЕЖИМ ВОССТАНОВЛЕНИЯ: {reason}")
        self._save_recovery_snapshot()
        self._connection_state['recovery_mode'] = True
        self._connection_state['disconnect_start'] = time_module.time()
        self._connection_state['status'] = 'disconnected'
        self._connection_state['reconnect_attempts'] = 0
        self._connection_state['position_frozen'] = True

    def _exit_recovery_mode(self):
        if not self._connection_state['recovery_mode']:
            return False
        self._connection_state['recovery_mode'] = False
        self._connection_state['status'] = 'connected'
        self._connection_state['position_frozen'] = False
        self._connection_state['reconnect_attempts'] = 0
        self._connection_state['consecutive_failures'] = 0
        self._connection_state['last_success_time'] = time_module.time()
        self._recovery_cooldown_until = self._connection_state['last_success_time'] + self._recovery_config['recovery_success_cooldown']
        logger.info("✅ ВЫХОД ИЗ РЕЖИМА ВОССТАНОВЛЕНИЯ")
        return True

    def _handle_recovery(self) -> bool:
        if not self._connection_state['recovery_mode']:
            return True
        if not self._GLOBAL_RECOVERY_LOCK.acquire(blocking=False):
            return False
        if not self._recovery_busy_lock.acquire(blocking=False):
            self._GLOBAL_RECOVERY_LOCK.release()
            return False
        now = time_module.time()
        min_interval = self._recovery_config['recovery_min_attempt_interval']
        if now - self._recovery_last_attempt_time < min_interval:
            self._recovery_busy_lock.release()
            self._GLOBAL_RECOVERY_LOCK.release()
            return False
        self._recovery_last_attempt_time = now
        self._recovery_busy = True
        try:
            elapsed = time_module.time() - self._connection_state['disconnect_start']
            internet_ok, internet_reason = self._check_internet_connection_detailed()
            if not internet_ok:
                self._recovery_failure('internet', internet_reason)
                return False

            self._start_websocket()
            self._start_orders_websocket()
            self._start_execution_websocket()

            critical_ready = (self.ws_connected and self.orders_stream_connected and self.execution_stream_connected)
            portfolio_fresh = self._portfolio_ws_fresh()
            if not critical_ready or not portfolio_fresh:
                return False

            if self.free_cash is not None:
                self.available_cash = self.available_cash if self.available_cash is not None else self.free_cash
                self._recalc_pnl_from_current_balance()

            if self.ticker is not None:
                real_qty, real_avg = self._get_reliable_position(force_rest=False)
                if real_qty is not None:
                    self._sync_position_from_ws(real_qty, real_avg, term=self._get_position_settle_code())

            exited = self._exit_recovery_mode()
            self._save_recovery_snapshot()
            return True
        finally:
            self._recovery_busy = False
            self._recovery_busy_lock.release()
            self._GLOBAL_RECOVERY_LOCK.release()

    def _handle_reconnect_attempt(self) -> bool:
        if not self._connection_state['recovery_mode']:
            return True
        now = time_module.time()
        if now < self._recovery_cooldown_until or now < getattr(self, '_next_reconnect_attempt_time', 0.0):
            return False
        attempts = self._connection_state['reconnect_attempts']
        max_attempts = self._recovery_config['max_reconnect_attempts']
        if attempts >= max_attempts:
            now_ts = time_module.time()
            if now_ts - getattr(self, '_last_reconnect_max_warn_time', 0.0) >= 60.0:
                self._last_reconnect_max_warn_time = now_ts
                logger.warning(
                    "⚠️ Превышено максимальное количество попыток переподключения торговых WS брокера. "
                    "Робот продолжает отслеживать котировки и рассчитывать индикаторы; торговые операции приостановлены."
                )
            return False
        delay = min(
            self._recovery_config['reconnect_delay_base'] * (2 ** attempts),
            self._recovery_config['reconnect_delay_max']
        )
        self._connection_state['reconnect_attempts'] += 1
        self._next_reconnect_attempt_time = now + delay
        # Неблокирующий шедулинг: НИКАКОГО time.sleep(delay) в основном потоке,
        # чтобы котировки, расчет MA/индикаторов и обновление карточки UI не зависали!
        return True

    def _check_and_handle_connection(self) -> bool:
        now = time_module.time()
        # 1. Grace-период при первом старте бота:
        # Даем фоновым сокетам время спокойно выполнить сетевое рукопожатие без ложного входа в recovery mode
        grace_period = getattr(self, '_recovery_config', {}).get('startup_grace_period', 15.0)
        if (now - getattr(self, '_startup_timestamp', 0.0)) < grace_period:
            if not self.ws_connected or not self.orders_stream_connected or not self.execution_stream_connected:
                return False
            return True

        if self._connection_state['recovery_mode']:
            if self._handle_recovery():
                return True
            self._handle_reconnect_attempt()
            return False

        if not self.ws_connected or not self.orders_stream_connected or not self.execution_stream_connected:
            self._enter_recovery_mode("WS потоки недоступны")
            return False
        return True

    def _get_price_safe(self, max_age: int = 30) -> Optional[float]:
        if self.cached_price is not None:
            age = time_module.time() - self.last_price_fetch
            if age < max_age:
                return self.cached_price
        if self._rest_request_allowed():
            price = self._get_price_rest()
            if price:
                self.cached_price = price
                self.last_price_fetch = time_module.time()
                return price
        if self._recovery_cache['last_known_price']:
            age = time_module.time() - self._recovery_cache['last_known_time']
            if age < self._recovery_config['price_fallback_ttl']:
                return self._recovery_cache['last_known_price']
        return None

    def get_access_token(self) -> bool:
        # В режиме общего адаптера БКС используем единый потокобезопасный BcsAdapter.get_valid_token(),
        # чтобы исключить конкурентные запросы refresh_token к Keycloak БКС от нескольких роботов счёта.
        if (
            getattr(self, "broker_id", "bcs") == "bcs"
            and getattr(self, "adapter", None) is not None
            and hasattr(self.adapter, "get_valid_token")
        ):
            try:
                tok = self.adapter.get_valid_token()
                if tok:
                    self.access_token = tok
                    exp_ts = float(getattr(self.adapter, "token_expiry", 0) or 0)
                    now_ts = time_module.time()
                    if exp_ts > now_ts + 60:
                        self.token_expiry = datetime.fromtimestamp(exp_ts - 60, tz=timezone.utc)
                    else:
                        self.token_expiry = datetime.now(timezone.utc) + timedelta(minutes=15)
                    return True
            except Exception:
                pass

        auth_url = f"{self.base_url}/trade-api-keycloak/realms/tradeapi/protocol/openid-connect/token"
        for attempt in range(3):
            try:
                payload = {
                    'client_id': 'trade-api-write',
                    'refresh_token': self.refresh_token,
                    'grant_type': 'refresh_token'
                }
                response = self.session.post(auth_url, data=payload, timeout=10)
                if response.status_code == 200:
                    data = response.json()
                    self.access_token = data.get('access_token')
                    expires_in = data.get('expires_in', 86400)
                    self.token_expiry = datetime.now(timezone.utc) + timedelta(seconds=max(1, expires_in - 300))
                    return True
                if response.status_code in (400, 401, 403):
                    return False
            except Exception as e:
                pass
            if attempt < 2:
                time_module.sleep(2 ** attempt)
        return False

    def ensure_valid_token(self) -> bool:
        if self.access_token is None or self.token_expiry is None or datetime.now(timezone.utc) >= self.token_expiry:
            return self.get_access_token()
        return True

    def start_candle_subscription(self, instruments: List[Dict[str, str]], time_frame: str = "M1", callback: Optional[Callable] = None):
        self.last_candle_callback = callback
        if getattr(self, "broker_id", "bcs") in ("tinkoff", "tbank"):
            try:
                from .tinkoff_subscriber import TinkoffStreamSubscriber
            except ImportError:
                try:
                    from tinkoff_subscriber import TinkoffStreamSubscriber
                except ImportError:
                    TinkoffStreamSubscriber = None
            if TinkoffStreamSubscriber is not None:
                token = getattr(self.adapter, "api_token", "") or self.refresh_token
                acc_id = getattr(self.adapter, "account_id", None) or getattr(self, "account_id", None)
                self.candle_subscriber = TinkoffStreamSubscriber(
                    token=token,
                    on_candle_update=self._on_candle_update,
                    on_price_update=self._on_price_update,
                    on_orderbook_update=self._on_orderbook_update,
                    adapter=self.adapter,
                    account_id=acc_id,
                    on_order_state_update=self._on_tbank_order_state,
                    on_trades_update=self._on_tbank_order_trades,
                )
                self.candle_subscriber.start(instruments, time_frame)
                self.ws_connected = bool(getattr(self.candle_subscriber, "is_connected", False))
                self.orders_stream_connected = bool(getattr(self.candle_subscriber, "orders_stream_connected", False))
                self.execution_stream_connected = bool(getattr(self.candle_subscriber, "trades_stream_connected", False))
                if hasattr(self.adapter, 'stream_subscriber'):
                    self.adapter.stream_subscriber = self.candle_subscriber
                logger.info(f"🚀 [T-Bank] Bidirectional gRPC / WebSocket MarketDataStream + OrdersStream запущены для {instruments} (ТФ: {time_frame})")
                return

        if getattr(self, "broker_id", "bcs") == "alor":
            try:
                from .alor_subscriber import AlorStreamSubscriber
            except ImportError:
                try:
                    from alor_subscriber import AlorStreamSubscriber
                except ImportError:
                    AlorStreamSubscriber = None
            if AlorStreamSubscriber is not None:
                token_provider = getattr(self.adapter, "get_jwt_token", None) or (lambda: getattr(self.adapter, "jwt_token", "") or self.refresh_token)
                self.candle_subscriber = AlorStreamSubscriber(
                    token_provider=token_provider,
                    on_candle_update=self._on_candle_update,
                    on_price_update=self._on_price_update,
                    on_orderbook_update=self._on_orderbook_update
                )
                self.candle_subscriber.start(instruments, time_frame)
                self.ws_connected = bool(getattr(self.candle_subscriber, "is_connected", False))
                if hasattr(self.adapter, 'stream_subscriber'):
                    self.adapter.stream_subscriber = self.candle_subscriber
                logger.info(f"🚀 [Алор] WebSocket Market Data Stream запущен для {instruments} (ТФ: {time_frame})")
                return

        if getattr(self, "broker_id", "bcs") == "finam":
            try:
                from .finam_subscriber import FinamStreamSubscriber
            except ImportError:
                try:
                    from finam_subscriber import FinamStreamSubscriber
                except ImportError:
                    FinamStreamSubscriber = None
            if FinamStreamSubscriber is not None:
                token_provider = getattr(self.adapter, "get_jwt_token", None) or (lambda: getattr(self.adapter, "jwt_token", "") or self.refresh_token)
                acc_id = getattr(self.adapter, "client_id", None) or getattr(self, "account_id", None)
                self.candle_subscriber = FinamStreamSubscriber(
                    token_provider=token_provider,
                    account_id=acc_id,
                    adapter=self.adapter,
                    on_candle_update=self._on_candle_update,
                    on_price_update=self._on_price_update,
                    on_orderbook_update=self._on_orderbook_update,
                    on_order_update=self._on_finam_order_state,
                    on_trade_update=self._on_finam_order_trade,
                )
                self.candle_subscriber.start(instruments, time_frame)
                self.ws_connected = bool(getattr(self.candle_subscriber, "is_connected", False))
                self.orders_stream_connected = bool(getattr(self.candle_subscriber, "orders_stream_connected", False))
                self.execution_stream_connected = bool(getattr(self.candle_subscriber, "trades_stream_connected", False))
                if hasattr(self.adapter, 'stream_subscriber'):
                    self.adapter.stream_subscriber = self.candle_subscriber
                logger.info(f"🚀 [Финам] gRPC / WebSocket Stream (Quotes, Bars, Orders, Trades) запущен для {instruments} (ТФ: {time_frame})")
                return

        try:
            self.candle_subscriber = LastCandleSubscriber(
                refresh_token=self.refresh_token,
                on_candle_update=self._on_candle_update,
                on_price_update=self._on_price_update,
                on_orderbook_update=self._on_orderbook_update,
                on_quotes_update=self._on_quotes_update,
            )
        except TypeError:
            self.candle_subscriber = LastCandleSubscriber(
                refresh_token=self.refresh_token,
                on_candle_update=self._on_candle_update,
                on_price_update=self._on_price_update,
                on_orderbook_update=self._on_orderbook_update,
            )
        self.candle_subscriber.start(instruments, time_frame)

    def _on_orderbook_update(self, data: Dict[str, Any]):
        try:
            self._process_orderbook_data(data)
        except Exception:
            pass

    def _on_quotes_update(self, data: Dict[str, Any]):
        """Принимает события Quotes (dataType=3) от БКС для живого обновления брокерского ГО (buyDepo/sellDepo)."""
        try:
            if not isinstance(data, dict):
                return
            nested_data = data.get("data") if isinstance(data.get("data"), dict) else {}
            nested_quote = data.get("quote") if isinstance(data.get("quote"), dict) else {}
            ticker = str(
                data.get("ticker")
                or nested_data.get("ticker")
                or nested_quote.get("ticker")
                or self.ticker
                or ""
            ).strip().upper()
            if self.ticker and ticker and ticker != str(self.ticker).strip().upper():
                return

            sources = [data]
            if nested_data:
                sources.append(nested_data)
            if nested_quote:
                sources.append(nested_quote)

            def _pick_margin(keys: Tuple[str, ...]) -> float:
                for src in sources:
                    for k in keys:
                        raw = src.get(k)
                        if raw is None or raw == "":
                            continue
                        try:
                            val = float(raw)
                            if val > 0:
                                return val
                        except (TypeError, ValueError):
                            continue
                return 0.0

            buy_depo = _pick_margin(("buyDepo", "buy_depo", "initialMarginOnBuy", "initial_margin_buy", "buyMargin", "initialMargin", "depo"))
            sell_depo = _pick_margin(("sellDepo", "sell_depo", "initialMarginOnSell", "initial_margin_sell", "sellMargin", "initialMargin", "depo"))
            if buy_depo <= 0 and sell_depo <= 0:
                return
            adapter = getattr(self, "adapter", None)
            if adapter is not None and hasattr(adapter, "update_broker_margin"):
                try:
                    adapter.update_broker_margin(
                        ticker or str(self.ticker or ""),
                        buy_depo=buy_depo if buy_depo > 0 else None,
                        sell_depo=sell_depo if sell_depo > 0 else None,
                        source="bcs_quotes_ws",
                    )
                except Exception:
                    pass
            margin_cb = getattr(self, "_on_quotes_margin_update", None)
            if callable(margin_cb):
                margin_cb(
                    buy_depo=buy_depo if buy_depo > 0 else None,
                    sell_depo=sell_depo if sell_depo > 0 else None,
                    source="bcs_quotes_ws",
                )
        except Exception:
            pass

    def _validate_market_price(
        self,
        candidate_price: float,
        source: str = "adapter",
        max_deviation_pct: float = 4.0,
    ) -> Tuple[bool, str]:
        """
        Защита от аномальных стартовых и единичных выбросных котировок
        (например, 5722.00 при последней свече 5409.00 или при живом стакане 5408..5410).
        - Для backtest_mode всегда пропускает цену без искажения.
        - Проверяет отклонение от свежего двухстороннего стакана (<=30с, спред <=2%).
        - Проверяет отклонение от последней валидной свечи / опорной цены; для потока сделок (stream)
          реальный гэп подтверждается либо свежим стаканом, либо двумя подряд согласованными тиками в пределах 10с.
        """
        try:
            cand = float(candidate_price or 0.0)
        except (TypeError, ValueError):
            return False, "invalid_number"
        if cand <= 0:
            return False, "non_positive"
        if getattr(self, "backtest_mode", False):
            return True, ""

        now = time_module.time()

        # 1. Проверяем свежий двухсторонний стакан (самый надёжный рыночный ориентир)
        ob_mid = 0.0
        ob_ts = float(getattr(self, "order_book_update_time", 0.0) or 0.0)
        c_bid = float(getattr(self, "cached_bid", 0.0) or 0.0)
        c_ask = float(getattr(self, "cached_ask", 0.0) or 0.0)
        if ob_ts > 0 and (now - ob_ts) <= 30.0 and c_bid > 0 and c_ask >= c_bid and ((c_ask - c_bid) / c_bid) <= 0.02:
            ob_mid = (c_bid + c_ask) / 2.0
            dev_ob_pct = abs(cand - ob_mid) / ob_mid * 100.0
            if dev_ob_pct > max_deviation_pct:
                return False, f"deviates {dev_ob_pct:.2f}% from live orderbook mid={ob_mid:.4f}"
            # Котировка согласуется со свежим стаканом (в том числе при реальном утреннем гэпе!)
            self._pending_price_outlier = None
            return True, ""

        # 2. Опорная цена из последней валидной свечи (или подтверждённой cached_price)
        ref_p = 0.0
        candles = getattr(self, "candles", None) or []
        if candles:
            try:
                ref_p = float(candles[-1].get("close") or 0.0)
            except (TypeError, ValueError, AttributeError):
                ref_p = 0.0
        if ref_p <= 0:
            ref_p = float(getattr(self, "cached_price", 0.0) or 0.0)

        if ref_p > 0:
            dev_ref_pct = abs(cand - ref_p) / ref_p * 100.0
            if dev_ref_pct > max_deviation_pct:
                # Для живого потока сделок допускаем подтверждение реального гэпа вторым согласованным тиком за 10с
                if source == "stream":
                    pending = getattr(self, "_pending_price_outlier", None)
                    if pending and (now - pending[1]) <= 10.0 and pending[0] > 0:
                        if abs(cand - pending[0]) / pending[0] <= 0.01:
                            self._pending_price_outlier = None
                            return True, "confirmed_gap"
                    self._pending_price_outlier = (cand, now)
                return False, f"deviates {dev_ref_pct:.2f}% from ref={ref_p:.4f} (limit {max_deviation_pct:.1f}%)"

        self._pending_price_outlier = None
        return True, ""

    def _log_anomalous_price_rejected(self, price: float, source: str, reason: str) -> None:
        now = time_module.time()
        if now - float(getattr(self, "_last_price_guard_log_ts", 0.0) or 0.0) >= 60.0:
            self._last_price_guard_log_ts = now
            logger.warning(
                f"🛡️ [Price Guard] Отклонена аномальная котировка {self.ticker} ({source}): "
                f"{price} ({reason}). Используется последняя валидная цена={getattr(self, 'cached_price', None)}."
            )

    def _on_price_update(self, price: float) -> bool:
        if not price or price <= 0:
            return False
        ok, reason = self._validate_market_price(price, source="stream", max_deviation_pct=5.0)
        if not ok:
            self._log_anomalous_price_rejected(price, "stream", reason)
            return False
        self.cached_price = price
        self.last_price_fetch = time_module.time()
        self._live_price_confirmed = True
        if hasattr(self, 'adapter') and hasattr(self.adapter, 'update_cached_stream_price'):
            self.adapter.update_cached_stream_price(price, ticker=self.ticker)
        return True

    def _on_candle_update(self, candle):
        if self.last_candle_callback:
            try:
                self.last_candle_callback(candle)
            except Exception as e:
                logger.error(f"Ошибка в callback свечи: {e}")
        if hasattr(self, 'realtime_candle'):
            self.realtime_candle = candle.to_dict()
        if hasattr(self, 'cached_price') and candle.close:
            ok, reason = self._validate_market_price(candle.close, source="stream", max_deviation_pct=5.0)
            if ok:
                self.cached_price = candle.close
                self.last_price_fetch = time_module.time()
                self._live_price_confirmed = True
            else:
                self._log_anomalous_price_rejected(candle.close, "stream_candle", reason)

    def stop_candle_subscription(self):
        if self.candle_subscriber:
            self.candle_subscriber.stop()
            self.candle_subscriber = None

    def _on_tbank_order_state(self, order_state: Dict[str, Any]):
        """
        Обработчик событий gRPC-потока Т-Банка OrdersStreamService/OrderStateStream.
        Мгновенно синхронизирует статусы поручений (FILL, PARTIALLYFILL, CANCELLED, REJECTED).
        """
        try:
            if not isinstance(order_state, dict):
                return
            event_ticker = str(order_state.get("ticker") or "").strip().upper()
            if not event_ticker and hasattr(self, "adapter") and self.adapter:
                uid = str(order_state.get("instrumentUid") or "")
                event_ticker = getattr(self.adapter, "_id_to_ticker", {}).get(uid, "")
            if event_ticker and self.ticker and event_ticker != self.ticker.strip().upper():
                return

            event_account = str(order_state.get("accountId") or "").strip()
            order_id = str(order_state.get("orderId") or "").strip()
            req_id = str(order_state.get("orderRequestId") or "").strip()

            placed_ids = getattr(self, "_placed_order_ids", set())
            dir_str = str(order_state.get("direction") or "").upper()
            event_is_buy = "BUY" in dir_str
            with self._active_order_lock:
                tracked_key = None
                meta = None
                meta_hist = getattr(self, "_order_meta_history", {})
                if req_id and req_id in self._active_order_meta:
                    tracked_key = req_id
                    meta = self._active_order_meta.get(req_id)
                elif order_id and order_id in self._active_order_meta:
                    tracked_key = order_id
                    meta = self._active_order_meta.get(order_id)
                else:
                    for k, m in self._active_order_meta.items():
                        if order_id and str(m.get("order_id") or "") == order_id:
                            tracked_key = k
                            meta = m
                            break
                if meta is None and getattr(self, "_orders_in_flight", 0) > 0:
                    for k, m in self._active_order_meta.items():
                        if m.get("in_flight") and not m.get("order_id"):
                            m_is_buy = str(m.get("side") or "").lower() in ("buy", "long", "1")
                            if m_is_buy == event_is_buy:
                                tracked_key = k
                                meta = m
                                if order_id:
                                    m["order_id"] = order_id
                                    self._placed_order_ids.add(order_id)
                                    meta_hist[order_id] = m
                                break
                if meta is None:
                    meta = (meta_hist.get(req_id) if req_id else None) or (meta_hist.get(order_id) if order_id else None)

            is_own_order = bool(
                tracked_key
                or meta is not None
                or (req_id and (req_id in self.active_orders or req_id in placed_ids))
                or (order_id and (order_id in self.active_orders or order_id in placed_ids))
            )
            # Отсекаем исторический снимок старых ордеров при старте/переподключении стрима и чужие заявки
            if not is_own_order:
                return

            raw_st = str(order_state.get("executionReportStatus") or "")
            lot_size = int(order_state.get("lotSize") or getattr(self, "lot_size", 1) or 1)
            lots_req = int(order_state.get("lotsRequested", 0) or 0)
            lots_exec = int(order_state.get("lotsExecuted", 0) or 0)
            exec_qty = float(lots_exec * lot_size)

            # Определяем среднюю цену исполнения 1 акции из сделок (trades) или orderPrice
            avg_price = 0.0
            trades = order_state.get("trades") or []
            if isinstance(trades, list) and trades:
                total_t_val = 0.0
                total_t_qty = 0
                for tr in trades:
                    tp_dict = tr.get("price") or {}
                    tp = float(int(tp_dict.get("units", 0) or 0)) + float(int(tp_dict.get("nano", 0) or 0)) / 1e9
                    tq = int(tr.get("quantity", 0) or 0)
                    if tp > 0 and tq > 0:
                        total_t_val += tp * tq
                        total_t_qty += tq
                if total_t_qty > 0:
                    avg_price = total_t_val / total_t_qty
            if avg_price <= 0 and meta:
                avg_price = float(meta.get("price") or self.cached_price or 0.0)
            avg_price = self._sanitize_execution_price(avg_price, meta=meta, source="T-Bank OrdersStream")

            side_code = (
                "1"
                if "BUY" in dir_str or (meta and str(meta.get("side", "")).lower() in ("buy", "long", "1"))
                else "2"
            )

            if raw_st == "EXECUTION_REPORT_STATUS_FILL":
                with self._active_order_lock:
                    already_applied = max(
                        float((meta or {}).get("applied_qty", 0.0) or 0.0),
                        float(self._order_pos_applied_qty.get(req_id, 0.0) if req_id else 0.0),
                        float(self._order_pos_applied_qty.get(order_id, 0.0) if order_id else 0.0),
                    )
                    if exec_qty > 0 and already_applied >= exec_qty - 1e-6:
                        for rm_key in (tracked_key, req_id, order_id):
                            if rm_key:
                                self._remove_active_order(rm_key)
                        return

                    if meta is not None:
                        meta["status"] = OrderStatus.FILLED
                        if order_id:
                            meta["order_id"] = order_id
                        if meta.get("is_short") and not meta.get("is_closing"):
                            self._short_reject_count = 0
                    pending_rev_tinkoff = self._prepare_deferred_on_fill(meta)

                    delta_qty = max(0.0, exec_qty - already_applied)
                    if exec_qty > 0:
                        if meta is not None:
                            meta["applied_qty"] = exec_qty
                        if req_id:
                            self._order_pos_applied_qty[req_id] = exec_qty
                        if order_id:
                            self._order_pos_applied_qty[order_id] = exec_qty

                # Извлекаем комиссию брокера из события OrderStateStream, метаданных PostOrder или GetOrderState
                exec_comm = 0.0
                for comm_key in ("executedCommission", "initialCommission", "serviceCommission"):
                    c_dict = order_state.get(comm_key)
                    if isinstance(c_dict, dict):
                        c_val = float(int(c_dict.get("units", 0) or 0)) + float(int(c_dict.get("nano", 0) or 0)) / 1e9
                        if c_val > 0:
                            exec_comm += c_val
                if exec_comm <= 0 and meta is not None:
                    exec_comm = float(meta.get("commission") or 0.0)
                if exec_comm <= 0 and hasattr(self, "adapter") and self.adapter and (order_id or req_id):
                    try:
                        st_res = self.adapter.get_order_status(order_id or req_id, client_order_id=req_id or order_id)
                        if st_res and float(getattr(st_res, "commission", 0.0) or 0.0) > 0:
                            exec_comm = float(st_res.commission)
                            if meta is not None:
                                meta["commission"] = exec_comm
                    except Exception:
                        pass

                logger.info(
                    f"⚡ [T-Bank OrdersStream] Ордер {order_id} (req={req_id}) ИСПОЛНЕН (FILL): "
                    f"{exec_qty:.0f} шт. по {avg_price:.4f} ₽"
                    + (f" (комиссия: {exec_comm:.2f} ₽)" if exec_comm > 0 else "")
                )
                if exec_qty > 0 and avg_price > 0:
                    self._update_realized_pl_from_execution(
                        {
                            "orderId": order_id or req_id,
                            "clientOrderId": req_id or order_id,
                            "ticker": self.ticker,
                            "side": side_code,
                            "executedQuantity": exec_qty,
                            "price": avg_price,
                            "commission": exec_comm,
                        },
                        _already_deduped=True,
                        meta=meta,
                    )
                if delta_qty > 0:
                    self._apply_local_execution(side_code, delta_qty, avg_price, is_closing=bool((meta or {}).get("is_closing", False)))
                self._restore_pending_reverse_if_flat(meta, pending_rev_tinkoff)
                for rm_key in (tracked_key, req_id, order_id):
                    if rm_key:
                        self._remove_active_order(rm_key)
                self.update_balance()
                self.sync_positions(force_rest=True)

            elif raw_st == "EXECUTION_REPORT_STATUS_PARTIALLYFILL":
                with self._active_order_lock:
                    already_applied = max(
                        float((meta or {}).get("applied_qty", 0.0) or 0.0),
                        float(self._order_pos_applied_qty.get(req_id, 0.0) if req_id else 0.0),
                        float(self._order_pos_applied_qty.get(order_id, 0.0) if order_id else 0.0),
                    )
                    delta_qty = max(0.0, exec_qty - already_applied)
                    if meta is not None:
                        meta["status"] = OrderStatus.PARTIALLY_FILLED
                        if not meta.get("partial_fill_at"):
                            meta["partial_fill_at"] = time_module.time()
                        if delta_qty > 0:
                            meta["applied_qty"] = exec_qty
                    if delta_qty > 0:
                        if req_id:
                            self._order_pos_applied_qty[req_id] = exec_qty
                        if order_id:
                            self._order_pos_applied_qty[order_id] = exec_qty
                if delta_qty > 0:
                    if exec_qty > 0 and avg_price > 0:
                        self._update_realized_pl_from_execution(
                            {
                                "orderId": order_id or req_id,
                                "clientOrderId": req_id or order_id,
                                "ticker": self.ticker,
                                "side": side_code,
                                "executedQuantity": exec_qty,
                                "price": avg_price,
                                "commission": float((meta or {}).get("commission", 0.0) or 0.0),
                            },
                            _already_deduped=True,
                            meta=meta,
                        )
                    self._apply_local_execution(side_code, delta_qty, avg_price, is_closing=bool((meta or {}).get("is_closing", False)))

            elif raw_st in ("EXECUTION_REPORT_STATUS_CANCELLED", "EXECUTION_REPORT_STATUS_REJECTED"):
                is_rejected = raw_st == "EXECUTION_REPORT_STATUS_REJECTED"
                reject_meta_copy = None
                err_reason = str(
                    order_state.get("message")
                    or order_state.get("rejectReason")
                    or order_state.get("statusInfo")
                    or ("REJECTED" if is_rejected else "")
                ).strip()
                with self._active_order_lock:
                    cancelled_by_bot = self._is_order_cancelled_by_bot(req_id, order_id, meta=meta)
                    if meta is not None:
                        meta["status"] = OrderStatus.REJECTED if is_rejected else OrderStatus.CANCELLED
                        if not is_rejected and not cancelled_by_bot:
                            logger.info(
                                f"🔄 [T-Bank OrdersStream] Заявка {order_id} снята биржей. Регистрация заявки вдогонку..."
                            )
                            self._register_deferred_order(meta, reason="SESSION_END_CANCELLED")
                        elif is_rejected:
                            if self._is_session_or_clearing_error(err_reason):
                                self._register_deferred_order(meta, reason="SESSION_CLOSED")
                            else:
                                reject_meta_copy = dict(meta)
                if reject_meta_copy is not None:
                    self._handle_sync_order_reject(
                        side=str(reject_meta_copy.get("side") or ("buy" if side_code == "1" else "sell")),
                        qty=int(reject_meta_copy.get("quantity") or (lots_req * lot_size) or 1),
                        price=reject_meta_copy.get("price") or avg_price or self.cached_price,
                        is_short=bool(reject_meta_copy.get("is_short", False)),
                        is_closing=bool(reject_meta_copy.get("is_closing", False)),
                        err_text=err_reason or "Заявка отклонена биржей (T-Bank OrderStateStream REJECTED)",
                        is_limit=(getattr(self, "order_type", "limit") == "limit"),
                    )
                if tracked_key:
                    self._remove_active_order(tracked_key)
                elif req_id:
                    self._remove_active_order(req_id)
                elif order_id:
                    self._remove_active_order(order_id)
        except Exception as e:
            logger.debug(f"[T-Bank OrdersStream] Ошибка обработки состояния ордера: {e}")

    def _on_tbank_order_trades(self, order_trades: Dict[str, Any]):
        """
        Обработчик событий gRPC-потока Т-Банка OrdersStreamService/TradesStream.
        """
        try:
            if not isinstance(order_trades, dict):
                return
            event_account = str(order_trades.get("accountId") or "").strip()
            order_id = str(order_trades.get("orderId") or "").strip()
            uid = str(order_trades.get("instrumentUid") or "")
            figi = str(order_trades.get("figi") or "")

            event_ticker = ""
            if hasattr(self, "adapter") and self.adapter:
                id_map = getattr(self.adapter, "_id_to_ticker", {})
                event_ticker = id_map.get(uid) or id_map.get(figi) or ""
            if event_ticker and self.ticker and event_ticker.upper() != self.ticker.strip().upper():
                return

            with self._active_order_lock:
                meta = self._active_order_meta.get(order_id)
                if not meta:
                    for _, m in self._active_order_meta.items():
                        if order_id and str(m.get("order_id") or "") == order_id:
                            meta = m
                            break

            placed_ids = getattr(self, "_placed_order_ids", set())
            is_own_order = bool(meta or (order_id and (order_id in self.active_orders or order_id in placed_ids)))
            if not is_own_order:
                return

            dir_str = str(order_trades.get("direction") or "")
            side_code = (
                "1"
                if "BUY" in dir_str or (meta and str(meta.get("side", "")).lower() in ("buy", "long", "1"))
                else "2"
            )

            for tr in order_trades.get("trades") or []:
                trade_id = str(tr.get("tradeId") or "").strip()
                if trade_id:
                    with self.ws_orders_lock:
                        if trade_id in self._processed_execution_ids:
                            continue
                        self._processed_execution_ids.add(trade_id)
                tp_dict = tr.get("price") or {}
                tp = float(int(tp_dict.get("units", 0) or 0)) + float(int(tp_dict.get("nano", 0) or 0)) / 1e9
                tq = float(tr.get("quantity", 0) or 0)
                if tq > 0 and tp > 0:
                    logger.info(
                        f"⚡ [T-Bank TradesStream] Сделка {trade_id} по ордеру {order_id}: "
                        f"{'BUY' if side_code == '1' else 'SELL'} {tq:.0f} шт. по {tp:.4f} ₽"
                    )
        except Exception as e:
            logger.debug(f"[T-Bank TradesStream] Ошибка обработки сделки: {e}")

    def _on_finam_order_state(self, order_event: Dict[str, Any]):
        """
        Обработчик событий потоков Финам SubscribeOrders / SubscribeOrderTrade / WS ORDERS.
        Мгновенно синхронизирует статусы поручений с учетом полной матрицы 29 статусов Finam OrderStatus.
        """
        try:
            if not isinstance(order_event, dict):
                return
            event_ticker = str(order_event.get("ticker") or "").split("@")[0].strip().upper()
            if event_ticker and self.ticker and event_ticker != self.ticker.strip().upper():
                return

            order_id = str(order_event.get("order_id") or "").strip()
            cid = str(order_event.get("client_order_id") or "").strip()

            placed_ids = getattr(self, "_placed_order_ids", set())
            side_str = str(order_event.get("side") or "").upper()
            event_is_buy = "BUY" in side_str
            with self._active_order_lock:
                tracked_key = None
                meta = None
                meta_hist = getattr(self, "_order_meta_history", {})
                if cid and cid in self._active_order_meta:
                    tracked_key = cid
                    meta = self._active_order_meta.get(cid)
                elif order_id and order_id in self._active_order_meta:
                    tracked_key = order_id
                    meta = self._active_order_meta.get(order_id)
                else:
                    for k, m in self._active_order_meta.items():
                        if order_id and str(m.get("order_id") or "") == order_id:
                            tracked_key = k
                            meta = m
                            break
                # Если ордер исполнился за 5-10 мс до возврата синхронного PlaceOrder RPC (и в событии нет client_order_id)
                if meta is None and getattr(self, "_orders_in_flight", 0) > 0:
                    for k, m in self._active_order_meta.items():
                        if m.get("in_flight") and not m.get("order_id"):
                            m_is_buy = str(m.get("side") or "").lower() in ("buy", "long", "1")
                            if m_is_buy == event_is_buy:
                                tracked_key = k
                                meta = m
                                if order_id:
                                    m["order_id"] = order_id
                                    self._placed_order_ids.add(order_id)
                                    meta_hist[order_id] = m
                                break
                if meta is None:
                    meta = (meta_hist.get(cid) if cid else None) or (meta_hist.get(order_id) if order_id else None)

            is_own_order = bool(
                tracked_key
                or meta is not None
                or (cid and (cid in self.active_orders or cid in placed_ids))
                or (order_id and (order_id in self.active_orders or order_id in placed_ids))
            )
            # СТРОГАЯ ЗАЩИТА ОТ ПОВТОРА ИСТОРИЧЕСКОГО СНИМКА (SNAPSHOT) ПРИ ПЕРЕЗАПУСКЕ / ПЕРЕПОДКЛЮЧЕНИИ:
            # При подключении к SubscribeOrders Финам выгружает все исполненные за день заявки в произвольном порядке.
            # Игнорируем любые заявки, которые не выставлялись текущим процессом робота.
            if not is_own_order:
                return

            raw_st = str(order_event.get("status") or "").upper()
            exec_qty = float(order_event.get("executed_quantity") or 0.0)
            stream_avg_price = float(order_event.get("avg_price") or 0.0)
            limit_price = float(order_event.get("limit_price") or 0.0)
            avg_price = stream_avg_price or limit_price
            comm = float(order_event.get("commission") or 0.0)
            status_desc = str(order_event.get("status_description") or "").strip()

            # Полная классификация по 29 статусам Finam Trade API:
            # Переходные статусы (PENDING_CANCEL, PENDING_NEW, SUSPENDED, FORWARDING, WAIT, GUARD_TIME, CORRECTION)
            # НЕ являются терминальными и не должны удалять заявку из active_orders до финального подтверждения биржи.
            is_partial = "PARTIAL" in raw_st
            is_filled = not is_partial and (
                "FILLED" in raw_st
                or "EXECUTED" in raw_st
            )
            is_pending = (
                "PENDING_CANCEL" in raw_st
                or "PENDING_NEW" in raw_st
                or "PENDING" in raw_st
                or "FORWARDING" in raw_st
                or "SUSPENDED" in raw_st
                or "GUARD_TIME" in raw_st
                or "CORRECTION" in raw_st
                or "LINK_WAIT" in raw_st
                or raw_st in ("ORDER_STATUS_WAIT", "WAIT")
            )
            is_cancelled = not is_pending and any(
                k in raw_st for k in ("CANCEL", "REPLACED", "DONE_FOR_DAY", "EXPIRED")
            )
            is_rejected = not is_pending and any(
                k in raw_st for k in ("REJECT", "DENIED", "FAILED", "DISABLED")
            )

            # Если из SubscribeTrades уже пришли реальные сделки по этому order_id — берем точную средневзвешенную цену и комиссию.
            # При промежуточном статусе PARTIALLY_FILLED НЕ заменяем exec_qty суммой всех сделок из кэша,
            # чтобы не поглотить полный объем до прихода FILLED и не пропустить расчет реализованного P&L.
            if order_id and hasattr(self, "adapter") and hasattr(self.adapter, "get_cached_order_trade_stats"):
                t_qty, t_avg_p, t_comm = self.adapter.get_cached_order_trade_stats(order_id)
                if (not is_partial or exec_qty <= 0) and t_qty > exec_qty:
                    exec_qty = t_qty
                if t_avg_p > 0:
                    avg_price = t_avg_p
                if t_comm > 0:
                    comm = t_comm

            used_fallback_price = False
            if avg_price <= 0 and meta:
                avg_price = float(meta.get("price") or self.cached_price or 0.0)
                used_fallback_price = True

            side_code = (
                "1"
                if "BUY" in side_str or (meta and str(meta.get("side", "")).lower() in ("buy", "long", "1"))
                else "2"
            )

            if is_filled:
                if exec_qty <= 0 and meta:
                    exec_qty = float(meta.get("quantity") or 0.0)
                with self._active_order_lock:
                    already_applied = max(
                        float((meta or {}).get("applied_qty", 0.0) or 0.0),
                        float(self._order_pos_applied_qty.get(cid, 0.0) if cid else 0.0),
                        float(self._order_pos_applied_qty.get(order_id, 0.0) if order_id else 0.0),
                        float(self._order_pos_applied_qty.get(tracked_key, 0.0) if tracked_key else 0.0),
                    )
                    already_filled_status = (meta is not None and meta.get("status") == OrderStatus.FILLED)
                    is_closing_order = bool((meta or {}).get("is_closing")) or (
                        (meta or {}).get("prev_pos_side") in ("long", "short")
                        and (
                            (side_code == "2" and (meta or {}).get("prev_pos_side") == "long")
                            or (side_code == "1" and (meta or {}).get("prev_pos_side") == "short")
                        )
                    )
                    pl_tracker = getattr(self, "_order_pl_applied_qty", {}) or {}
                    already_pl_qty = max(
                        float((meta or {}).get("pl_applied_qty", 0.0) or 0.0),
                        float(pl_tracker.get(cid, 0.0) if cid else 0.0),
                        float(pl_tracker.get(order_id, 0.0) if order_id else 0.0),
                        float(pl_tracker.get(tracked_key, 0.0) if tracked_key else 0.0),
                    )
                    needs_pl = is_closing_order and exec_qty > 0 and already_pl_qty < exec_qty - 1e-6
                    # Если этот ордер уже был полностью учтен ранее (включая P&L для закрывающей сделки)
                    if exec_qty > 0 and already_applied >= exec_qty - 1e-6 and already_filled_status and not needs_pl:
                        for rm_key in (tracked_key, cid, order_id):
                            if rm_key:
                                self._remove_active_order(rm_key)
                        return

                    if meta is not None:
                        meta["status"] = OrderStatus.FILLED
                        if order_id:
                            meta["order_id"] = order_id
                        if meta.get("is_short") and not meta.get("is_closing"):
                            self._short_reject_count = 0
                    pending_rev_finam = self._prepare_deferred_on_fill(meta)

                    delta_qty = max(0.0, exec_qty - already_applied)
                    if exec_qty > 0:
                        if meta is not None:
                            meta["applied_qty"] = exec_qty
                        if cid:
                            self._order_pos_applied_qty[cid] = exec_qty
                        if order_id:
                            self._order_pos_applied_qty[order_id] = exec_qty
                        if tracked_key:
                            self._order_pos_applied_qty[tracked_key] = exec_qty

                    # Сохраняем снимок исполненного ордера для возможного дообновления цены/комиссии из SubscribeTrades
                    if not hasattr(self, "_finam_recent_filled_orders"):
                        self._finam_recent_filled_orders = {}
                    if order_id:
                        self._finam_recent_filled_orders[order_id] = {
                            "order_id": order_id,
                            "client_order_id": cid or order_id,
                            "side_code": side_code,
                            "exec_qty": exec_qty,
                            "applied_price": avg_price,
                            "applied_commission": comm,
                            "used_fallback_price": used_fallback_price,
                            "is_closing": bool((meta or {}).get("is_closing", False)),
                            "is_short": bool((meta or {}).get("is_short", False)),
                            "meta": dict(meta) if isinstance(meta, dict) else {},
                            "timestamp": time_module.time(),
                        }

                logger.info(
                    f"⚡ [Финам OrdersStream] Ордер {order_id} (cid={cid}) ИСПОЛНЕН (FILLED): "
                    f"{exec_qty:.0f} шт. по {avg_price:.4f} ₽"
                )
                if exec_qty > 0 and avg_price > 0:
                    self._update_realized_pl_from_execution(
                        {
                            "orderId": order_id or cid,
                            "clientOrderId": cid or order_id,
                            "ticker": self.ticker,
                            "side": side_code,
                            "executedQuantity": exec_qty,
                            "price": avg_price,
                            "commission": comm,
                        },
                        _already_deduped=True,
                        meta=meta,
                    )
                if delta_qty > 0:
                    self._apply_local_execution(side_code, delta_qty, avg_price, is_closing=bool((meta or {}).get("is_closing", False)))
                self._restore_pending_reverse_if_flat(meta, pending_rev_finam)
                for rm_key in (tracked_key, cid, order_id):
                    if rm_key:
                        self._remove_active_order(rm_key)
                self.update_balance()
                self.sync_positions(force_rest=True)

            elif is_partial:
                with self._active_order_lock:
                    already_applied = max(
                        float((meta or {}).get("applied_qty", 0.0) or 0.0),
                        float(self._order_pos_applied_qty.get(cid, 0.0) if cid else 0.0),
                        float(self._order_pos_applied_qty.get(order_id, 0.0) if order_id else 0.0),
                        float(self._order_pos_applied_qty.get(tracked_key, 0.0) if tracked_key else 0.0),
                    )
                    delta_qty = max(0.0, exec_qty - already_applied)
                    if meta is not None:
                        meta["status"] = OrderStatus.PARTIALLY_FILLED
                        if order_id:
                            meta["order_id"] = order_id
                        if not meta.get("partial_fill_at"):
                            meta["partial_fill_at"] = time_module.time()
                        if delta_qty > 0:
                            meta["applied_qty"] = exec_qty
                    if delta_qty > 0:
                        if cid:
                            self._order_pos_applied_qty[cid] = exec_qty
                        if order_id:
                            self._order_pos_applied_qty[order_id] = exec_qty
                        if tracked_key:
                            self._order_pos_applied_qty[tracked_key] = exec_qty
                if delta_qty > 0:
                    if exec_qty > 0 and avg_price > 0:
                        self._update_realized_pl_from_execution(
                            {
                                "orderId": order_id or cid,
                                "clientOrderId": cid or order_id,
                                "ticker": self.ticker,
                                "side": side_code,
                                "executedQuantity": exec_qty,
                                "price": avg_price,
                                "commission": comm,
                            },
                            _already_deduped=True,
                            meta=meta,
                        )
                    self._apply_local_execution(side_code, delta_qty, avg_price, is_closing=bool((meta or {}).get("is_closing", False)))

            elif is_pending:
                with self._active_order_lock:
                    if meta is not None:
                        if order_id:
                            meta["order_id"] = order_id
                        if "PENDING_CANCEL" in raw_st:
                            logger.debug(f"⏳ [Финам OrdersStream] Ордер {order_id} в процессе отмены ({raw_st})...")

            elif is_cancelled or is_rejected:
                reject_meta_copy = None
                with self._active_order_lock:
                    cancelled_by_bot = self._is_order_cancelled_by_bot(cid or tracked_key, order_id, meta=meta)
                    if meta is not None:
                        meta["status"] = OrderStatus.CANCELLED if is_cancelled else OrderStatus.REJECTED
                        if is_rejected and status_desc and self._is_session_or_clearing_error(status_desc):
                            logger.info(
                                f"⏸️ [Финам OrdersStream] Отказ по ордеру {order_id} из-за сессии/аукциона ({status_desc}). "
                                f"Сохранена отложенная заявка вдогонку."
                            )
                            self._register_deferred_order(meta, reason="SESSION_CLOSED")
                        elif is_rejected:
                            reject_meta_copy = dict(meta)
                        elif is_cancelled and not cancelled_by_bot:
                            logger.info(
                                f"🔄 [Финам OrdersStream] Заявка {order_id} снята биржей ({raw_st}). Регистрация заявки вдогонку..."
                            )
                            self._register_deferred_order(meta, reason="SESSION_END_CANCELLED")
                for rm_key in (tracked_key, cid, order_id):
                    if rm_key:
                        self._remove_active_order(rm_key)
                if reject_meta_copy is not None:
                    self._handle_sync_order_reject(
                        str(reject_meta_copy.get("side") or ("buy" if side_code == "1" else "sell")),
                        int(reject_meta_copy.get("quantity") or 0),
                        reject_meta_copy.get("price"),
                        bool(reject_meta_copy.get("is_short", False)),
                        bool(reject_meta_copy.get("is_closing", False)),
                        status_desc or raw_st,
                        is_limit=(self.order_type == "limit"),
                    )
        except Exception as e:
            logger.debug(f"[Финам OrdersStream] Ошибка обработки состояния ордера: {e}")

    def _on_finam_order_trade(self, trade_event: Dict[str, Any]):
        """
        Обработчик событий потоков Финам SubscribeTrades / SubscribeOrderTrade / WS TRADES.
        Устраняет гонку потоков между SubscribeOrders и SubscribeTrades:
        - если сделка пришла раньше статуса FILLED — обогащает активный ордер точной ценой и комиссией;
        - если сделка пришла на несколько миллисекунд позже статуса FILLED — дообновляет фактическую
          цену исполнения, комиссию, среднюю цену позиции и реализованный P&L.
        """
        try:
            if not isinstance(trade_event, dict):
                return
            event_ticker = str(trade_event.get("ticker") or "").split("@")[0].strip().upper()
            if event_ticker and self.ticker and event_ticker != self.ticker.strip().upper():
                return

            trade_id = str(trade_event.get("trade_id") or "").strip()
            order_id = str(trade_event.get("order_id") or "").strip()
            cid = str(trade_event.get("client_order_id") or "").strip()
            tp = float(trade_event.get("price") or 0.0)
            tq = float(trade_event.get("quantity") or 0.0)
            comm = float(trade_event.get("commission") or 0.0)
            side_str = str(trade_event.get("side") or "").upper()
            event_is_buy = "BUY" in side_str

            if tq <= 0 or tp <= 0:
                return

            placed_ids = getattr(self, "_placed_order_ids", set())
            recent_map = getattr(self, "_finam_recent_filled_orders", {})
            with self._active_order_lock:
                active_meta = None
                if cid and cid in self._active_order_meta:
                    active_meta = self._active_order_meta.get(cid)
                elif order_id and order_id in self._active_order_meta:
                    active_meta = self._active_order_meta.get(order_id)
                else:
                    for _, m in self._active_order_meta.items():
                        if order_id and str(m.get("order_id") or "") == order_id:
                            active_meta = m
                            break
                if active_meta is None and getattr(self, "_orders_in_flight", 0) > 0:
                    for _, m in self._active_order_meta.items():
                        if m.get("in_flight") and not m.get("order_id"):
                            m_is_buy = str(m.get("side") or "").lower() in ("buy", "long", "1")
                            if m_is_buy == event_is_buy:
                                active_meta = m
                                if order_id:
                                    m["order_id"] = order_id
                                    self._placed_order_ids.add(order_id)
                                    self._order_meta_history[order_id] = m
                                break

            is_own_trade = bool(
                active_meta is not None
                or (cid and (cid in self.active_orders or cid in placed_ids))
                or (order_id and (order_id in self.active_orders or order_id in placed_ids or order_id in recent_map))
            )
            # Игнорируем исторический снимок старых сделок за день при старте/переподключении SubscribeTrades
            if not is_own_trade:
                return

            if trade_id:
                with self.ws_orders_lock:
                    if trade_id in self._processed_execution_ids:
                        return
                    self._processed_execution_ids.add(trade_id)

            p_unit = self._get_price_unit() if hasattr(self, "_get_price_unit") else "₽"
            logger.info(
                f"⚡ [Финам TradesStream] Сделка {trade_id or '-'} по ордеру {order_id}: "
                f"{'BUY' if 'BUY' in side_str else 'SELL'} {tq:.0f} шт. по {tp:.4f} {p_unit} "
                f"(комиссия: {comm:.4f} ₽)"
            )

            # Получаем агрегированные данные по всем сделкам этого ордера из кэша адаптера
            agg_qty, agg_avg_price, agg_comm = tq, tp, abs(comm)
            if order_id and hasattr(self, "adapter") and hasattr(self.adapter, "get_cached_order_trade_stats"):
                c_qty, c_avg_p, c_comm = self.adapter.get_cached_order_trade_stats(order_id)
                if c_qty > 0 and c_avg_p > 0:
                    agg_qty, agg_avg_price, agg_comm = c_qty, c_avg_p, c_comm

            # 1. Если ордер еще числится в _active_order_meta (SubscribeTrades опередил SubscribeOrders)
            with self._active_order_lock:
                if active_meta is not None:
                    active_meta["price"] = agg_avg_price
                    active_meta["commission"] = agg_comm
                    if order_id:
                        active_meta["order_id"] = order_id

            # 2. Если SubscribeOrders(FILLED) сработал чуть раньше SubscribeTrades — дообновляем P&L и цену позиции
            recent_info = recent_map.get(order_id) if order_id else None

            with self.ws_orders_lock:
                # Проверяем, есть ли закрывающая сделка по этому ордеру в execution_history
                matched_hist = None
                for entry in reversed(self.execution_history):
                    e_oid = str(entry.get("order_id") or "").strip()
                    if e_oid and (e_oid == order_id or (cid and e_oid == cid)):
                        matched_hist = entry
                        break

                if matched_hist is not None:
                    old_price = float(matched_hist.get("price", 0.0) or 0.0)
                    old_comm = float(matched_hist.get("commission", 0.0) or 0.0)
                    old_pl = float(matched_hist.get("pl", 0.0) or 0.0)
                    entry_avg = float(matched_hist.get("entry_price", 0.0) or 0.0)
                    closing_qty = float(matched_hist.get("quantity", 0.0) or 0.0)
                    h_side = str(matched_hist.get("side") or "")

                    if closing_qty > 0 and entry_avg > 0 and (abs(old_price - agg_avg_price) > 1e-6 or abs(old_comm - agg_comm) > 1e-6):
                        new_pl = self._calculate_raw_trade_pl(h_side, closing_qty, entry_avg, agg_avg_price) - agg_comm
                        pl_diff = new_pl - old_pl
                        self.realized_pl += pl_diff
                        self.daily_realized_pl += pl_diff
                        matched_hist["price"] = agg_avg_price
                        matched_hist["commission"] = agg_comm
                        matched_hist["pl"] = round(new_pl, 4)
                        self._save_realized_pl_state()
                        self._save_daily_loss_state()
                        logger.info(
                            f"🔄 [Финам TradesStream] Уточнен P&L по ордеру {order_id} из фактической сделки: "
                            f"цена {old_price:.4f} -> {agg_avg_price:.4f} {p_unit}, комиссия {agg_comm:.4f} ₽, "
                            f"скорректированный P&L сделки: {new_pl:+.2f} ₽ (итого: {self.realized_pl:+.2f} ₽)"
                        )

            # Если это был открывающий ордер, исполненный по ориентировочной цене (used_fallback_price)
            if recent_info and recent_info.get("used_fallback_price") and not recent_info.get("is_closing"):
                old_applied_p = float(recent_info.get("applied_price") or 0.0)
                if abs(old_applied_p - agg_avg_price) > 1e-6:
                    with self._position_lock:
                        if recent_info.get("side_code") == "1" and self.position_open and self.current_quantity > 0:
                            self.average_price = agg_avg_price
                            self.current_invested = self._compute_position_invested(
                                self.current_quantity, self.average_price, side="long"
                            )
                        elif recent_info.get("side_code") == "2" and self.short_position_open and self.short_quantity > 0:
                            self.short_average_price = agg_avg_price
                            self.short_invested = self._compute_position_invested(
                                self.short_quantity, self.short_average_price, side="short"
                            )
                    recent_info["applied_price"] = agg_avg_price
                    recent_info["used_fallback_price"] = False
        except Exception as e:
            logger.debug(f"[Финам TradesStream] Ошибка обработки сделки: {e}")

    def _start_orderbook_websocket(self):
        if not str(getattr(self, "ticker", "") or "").strip():
            # Тикер ещё не назначен (например, на раннем этапе BCSBaseBot.__init__) —
            # дожидаемся повторного вызова из MABot.__init__ после загрузки параметров инструмента.
            return
        if self.orderbook_ws_thread is not None and self.orderbook_ws_thread.is_alive():
            return

        async def orderbook_loop_async():
            ws_url = "wss://ws.broker.ru/trade-api-market-data-connector/api/v1/market-data/ws"
            reconnect_delay = 5
            while self.is_active:
                try:
                    if not self.ensure_valid_token():
                        await asyncio.sleep(reconnect_delay)
                        continue
                    access_token = self.access_token
                    if not access_token:
                        await asyncio.sleep(reconnect_delay)
                        continue

                    class_code = str(getattr(self, 'class_code', 'TQBR') or 'TQBR').strip().upper()
                    subscribe_message = {
                        "subscribeType": 0,
                        "dataType": 0,
                        "depth": self.order_book_depth,
                        "instruments": [{"ticker": self.ticker, "classCode": class_code}]
                    }
                    is_futures_cc = class_code in ("SPBFUT", "RFUD", "FUT", "FORTS")
                    quotes_subscribe_message = {
                        "subscribeType": 0,
                        "dataType": 3,
                        "instruments": [{"ticker": self.ticker, "classCode": class_code}]
                    }

                    connect_kwargs = {
                        "ping_interval": 30,
                        "ping_timeout": 10,
                        "open_timeout": 10,
                    }
                    try:
                        import inspect
                        sig = inspect.signature(websockets.connect)
                        if 'additional_headers' in sig.parameters:
                            connect_kwargs['additional_headers'] = {"Authorization": f"Bearer {access_token}"}
                        else:
                            connect_kwargs['extra_headers'] = {"Authorization": f"Bearer {access_token}"}
                    except Exception:
                        connect_kwargs['extra_headers'] = {"Authorization": f"Bearer {access_token}"}

                    async with websockets.connect(ws_url, **connect_kwargs) as ws:
                        self.orderbook_ws = ws
                        self.orderbook_ws_connected = True
                        await ws.send(json.dumps(subscribe_message))
                        if is_futures_cc:
                            await ws.send(json.dumps(quotes_subscribe_message))

                        async for message in ws:
                            if not self.is_active:
                                break
                            try:
                                data = json.loads(message)
                                if data.get("errors"):
                                    logger.warning(f"[OrderBookWS] БКС WS ошибка: {data.get('errors')}")
                                response_type = data.get("responseType")
                                if response_type == "OrderBookSuccess":
                                    self.order_book_subscribed = True
                                elif response_type == "OrderBook":
                                    self._process_orderbook_data(data)
                                elif response_type == "Quotes":
                                    self._on_quotes_update(data)
                            except Exception:
                                pass
                except Exception as exc:
                    self.orderbook_ws_connected = False
                    self.orderbook_ws = None

                if self.is_active:
                    await asyncio.sleep(reconnect_delay)

        def orderbook_thread_loop():
            loop = asyncio.new_event_loop()
            self._orderbook_async_loop = loop
            asyncio.set_event_loop(loop)
            try:
                loop.run_until_complete(orderbook_loop_async())
            except Exception:
                pass
            finally:
                self._orderbook_async_loop = None

        self.orderbook_ws_thread = threading.Thread(target=orderbook_thread_loop, daemon=True, name="OrderBookWS")
        self.orderbook_ws_thread.start()

    def _start_websocket(self):
        if self.ws_thread is not None and self.ws_thread.is_alive():
            return
        self.ws_thread = threading.Thread(target=self._websocket_loop, daemon=True)
        self.ws_thread.start()

    def _websocket_loop(self):
        while self.is_active:
            try:
                if not self.ensure_valid_token():
                    time_module.sleep(5)
                    continue
                ws_url = "wss://ws.broker.ru/trade-api-bff-portfolio/api/v1/portfolio/ws"
                headers = {'Authorization': f'Bearer {self.access_token}'}
                self.ws = websocket.WebSocketApp(
                    ws_url,
                    on_open=self._on_ws_open,
                    on_message=self._on_ws_message,
                    on_error=self._on_ws_error,
                    on_close=self._on_ws_close,
                    header=headers
                )
                self.ws.run_forever(ping_interval=30, ping_timeout=10)
            except Exception as e:
                logger.error(f"Portfolio WS error: {e}")
            time_module.sleep(5)

    def _start_orders_websocket(self):
        if self.orders_ws_thread is not None and self.orders_ws_thread.is_alive():
            return

        def orders_loop():
            last_err_log = 0.0
            ws_urls = [
                "wss://ws.broker.ru/trade-api-bff-operations/api/v1/orders/transaction/ws",
                "wss://ws.broker.ru/trade-api-bff-operations/api/v1/orders/transaction-status",
            ]
            url_idx = 0
            while self.is_active:
                opened_ok = False
                try:
                    if not self.ensure_valid_token():
                        time_module.sleep(5)
                        continue
                    ws_url = ws_urls[url_idx % len(ws_urls)]
                    headers = {'Authorization': f'Bearer {self.access_token}'}

                    def _on_ord_open(w):
                        nonlocal opened_ok
                        opened_ok = True
                        self.orders_stream_connected = True
                        logger.info(f"✅ [Orders WS БКС] Подключение к потоку статусов заявок установлено ({ws_url})")

                    def _on_ord_error(w, err):
                        nonlocal last_err_log
                        self.orders_stream_connected = False
                        now_e = time_module.time()
                        if now_e - last_err_log >= 60.0:
                            last_err_log = now_e
                            logger.warning(f"⚠️ [Orders WS БКС] Ошибка WebSocket ({ws_url}): {err}")

                    def _on_ord_close(w, c, m):
                        self.orders_stream_connected = False
                        logger.debug(f"[Orders WS БКС] Соединение закрыто (code={c}, msg={m})")

                    ws = websocket.WebSocketApp(
                        ws_url,
                        on_open=_on_ord_open,
                        on_message=self._on_orders_message,
                        on_error=_on_ord_error,
                        on_close=_on_ord_close,
                        header=headers
                    )
                    ws.run_forever(ping_interval=30, ping_timeout=10)
                except Exception as e:
                    now_e = time_module.time()
                    if now_e - last_err_log >= 60.0:
                        last_err_log = now_e
                        logger.warning(f"⚠️ [Orders WS БКС] Исключение в потоке статусов заявок: {e}")
                if not opened_ok:
                    url_idx += 1
                time_module.sleep(5)

        self.orders_ws_thread = threading.Thread(target=orders_loop, daemon=True)
        self.orders_ws_thread.start()

    def _start_execution_websocket(self):
        if self.execution_ws_thread is not None and self.execution_ws_thread.is_alive():
            return

        def execution_loop():
            last_err_log = 0.0
            while self.is_active:
                try:
                    if not self.ensure_valid_token():
                        time_module.sleep(5)
                        continue
                    ws_url = "wss://ws.broker.ru/trade-api-bff-operations/api/v1/orders/execution/ws"
                    headers = {'Authorization': f'Bearer {self.access_token}'}

                    def _on_exec_open(w):
                        self.execution_stream_connected = True
                        logger.info("✅ [Execution WS БКС] Подключение к потоку сделок установлено")

                    def _on_exec_error(w, err):
                        nonlocal last_err_log
                        self.execution_stream_connected = False
                        now_e = time_module.time()
                        if now_e - last_err_log >= 60.0:
                            last_err_log = now_e
                            logger.warning(f"⚠️ [Execution WS БКС] Ошибка WebSocket ({ws_url}): {err}")

                    def _on_exec_close(w, c, m):
                        self.execution_stream_connected = False
                        logger.debug(f"[Execution WS БКС] Соединение закрыто (code={c}, msg={m})")

                    ws = websocket.WebSocketApp(
                        ws_url,
                        on_open=_on_exec_open,
                        on_message=self._on_execution_message,
                        on_error=_on_exec_error,
                        on_close=_on_exec_close,
                        header=headers,
                    )
                    self.execution_ws = ws
                    ws.run_forever(ping_interval=30, ping_timeout=10)
                except Exception as e:
                    now_e = time_module.time()
                    if now_e - last_err_log >= 60.0:
                        last_err_log = now_e
                        logger.warning(f"⚠️ [Execution WS БКС] Исключение в потоке сделок: {e}")
                time_module.sleep(5)

        self.execution_ws_thread = threading.Thread(target=execution_loop, daemon=True, name="ExecutionWS")
        self.execution_ws_thread.start()

    def _subscribe_orderbook(self, ws):
        if not self.ticker or ws is None or not self._orderbook_async_loop:
            return False
        subscribe_message = {
            "subscribeType": 0,
            "dataType": 0,
            "depth": self.order_book_depth,
            "instruments": [{"ticker": self.ticker, "classCode": getattr(self, 'class_code', 'TQBR') or 'TQBR'}]
        }
        async def _send():
            try:
                await ws.send(json.dumps(subscribe_message))
                return True
            except Exception:
                return False
        try:
            future = asyncio.run_coroutine_threadsafe(_send(), self._orderbook_async_loop)
            future.result(timeout=5)
            return True
        except Exception:
            return False

    def _process_orderbook_data(self, data: Dict[str, Any]) -> None:
        try:
            def _extract_num_price(raw_val: Any) -> float:
                if raw_val is None:
                    return 0.0
                if isinstance(raw_val, dict):
                    units = float(raw_val.get('units', 0) or 0)
                    nano = float(raw_val.get('nano', 0) or 0)
                    return units + nano / 1e9
                return float(raw_val or 0.0)

            def _parse_levels(raw_levels):
                res = []
                for item in raw_levels or []:
                    if isinstance(item, dict):
                        raw_p = item.get('price') if item.get('price') is not None else item.get('p')
                        p = _extract_num_price(raw_p)
                        raw_q = item.get('quantity') if item.get('quantity') is not None else item.get('q')
                        q = int(float(raw_q or 0))
                        if p > 0:
                            res.append(OrderBookLevel(price=p, quantity=q))
                    elif isinstance(item, (list, tuple)) and len(item) >= 2:
                        p = _extract_num_price(item[0])
                        q = int(float(item[1] or 0))
                        if p > 0:
                            res.append(OrderBookLevel(price=p, quantity=q))
                    elif isinstance(item, (list, tuple)) and len(item) == 1:
                        p = _extract_num_price(item[0])
                        if p > 0:
                            res.append(OrderBookLevel(price=p, quantity=0))
                return res

            parsed_bids = _parse_levels(data.get('bids', []))
            parsed_asks = _parse_levels(data.get('asks', []))

            raw_ts = data.get('dateTime') or data.get('time') or ''
            if raw_ts:
                try:
                    ob_ts = datetime.fromisoformat(str(raw_ts).replace('Z', '+00:00'))
                except Exception:
                    ob_ts = datetime.now(timezone.utc)
            else:
                ob_ts = datetime.now(timezone.utc)

            limit_up_val = _extract_num_price(data.get('limitUp'))
            limit_down_val = _extract_num_price(data.get('limitDown'))
            is_cons = bool(data.get('isConsistent', True))

            bid_vol = int(float(data.get('bidVolume') or sum(l.quantity for l in parsed_bids) or 0))
            ask_vol = int(float(data.get('askVolume') or sum(l.quantity for l in parsed_asks) or 0))

            self.last_order_book = OrderBook(
                ticker=str(data.get('ticker') or self.ticker or ''),
                class_code=str(data.get('classCode') or self.class_code or 'TQBR'),
                depth=int(data.get('depth', 20) or 20),
                timestamp=ob_ts,
                bids=parsed_bids,
                asks=parsed_asks,
                bid_volume=bid_vol,
                ask_volume=ask_vol,
                limit_up=limit_up_val if limit_up_val > 0 else None,
                limit_down=limit_down_val if limit_down_val > 0 else None,
                is_consistent=is_cons,
            )
            self.order_book_update_time = time_module.time()

            if self.last_order_book.bids and self.last_order_book.asks:
                self.cached_bid = self.last_order_book.bids[0].price
                self.cached_ask = self.last_order_book.asks[0].price
                self.cached_spread = self.cached_ask - self.cached_bid
                if self.cached_bid > 0 and self.cached_ask >= self.cached_bid and ((self.cached_ask - self.cached_bid) / self.cached_bid) <= 0.02:
                    self._live_price_confirmed = True
                    if self.cached_price is None or self.cached_price <= 0:
                        self.cached_price = (self.cached_bid + self.cached_ask) / 2
                        self.last_price_fetch = time_module.time()
            elif self.last_order_book.bids:
                # В стакане есть только спрос (нет предложений — верхняя планка или пустой ask)
                self.cached_bid = self.last_order_book.bids[0].price
                self.cached_ask = None
                self.cached_spread = None
            elif self.last_order_book.asks:
                # В стакане есть только предложение (нет спроса — нижняя планка или пустой bid)
                self.cached_ask = self.last_order_book.asks[0].price
                self.cached_bid = None
                self.cached_spread = None
            else:
                # Пустой стакан с обеих сторон
                self.cached_bid = None
                self.cached_ask = None
                self.cached_spread = None

            # Если есть активные заявки в стакане — мгновенно будим основной цикл для проверки первенства
            if getattr(self, 'active_orders', None):
                wake_ev = getattr(self, '_orderbook_wake_event', None)
                if wake_ev is not None:
                    wake_ev.set()
        except Exception as e:
            logger.debug(f"[OrderBook] Ошибка разбора стакана: {e}")

    def get_orderbook_planka_state(self, side: Optional[str] = None, max_age: float = 30.0) -> Dict[str, Any]:
        """
        Определяет наличие планки (ценового лимита) по актуальному стакану:
        - UPPER_PLANKA: в стакане есть спрос (bids), но полностью отсутствуют предложения (asks).
          Блокирует выставление/перестановку BUY; для SELL правило НЕ действует.
        - LOWER_PLANKA: в стакане есть предложение (asks), но полностью отсутствует спрос (bids).
          Блокирует выставление/перестановку SELL; для BUY правило НЕ действует.
        - EMPTY_BOOK: обе стороны стакана пусты или стакан неконсистентен (isConsistent=False).
        """
        ob = getattr(self, 'last_order_book', None)
        ob_ts = float(getattr(self, 'order_book_update_time', 0.0) or 0.0)
        if ob is None or ob_ts <= 0 or (time_module.time() - ob_ts) > max_age:
            return {'state': 'NONE', 'blocked': False, 'reason': ''}

        has_bids = bool(ob.bids and ob.bids[0].price > 0)
        has_asks = bool(ob.asks and ob.asks[0].price > 0)
        is_consistent = getattr(ob, 'is_consistent', True)

        if not is_consistent or (not has_bids and not has_asks):
            return {
                'state': 'EMPTY_BOOK',
                'blocked': True,
                'reason': 'пустой или неконсистентный стакан' if not is_consistent else 'в стакане нет заявок ни на покупку, ни на продажу',
            }

        if has_bids and not has_asks:
            limit_up = getattr(ob, 'limit_up', None)
            extra = f" (верхний лимит {limit_up})" if (limit_up and ob.bids[0].price >= limit_up - 1e-9) else ""
            state = 'UPPER_PLANKA'
            reason = f"верхняя планка{extra}: в стакане есть только спрос (bid={ob.bids[0].price}), нет цены предложения (asks)"
        elif has_asks and not has_bids:
            limit_down = getattr(ob, 'limit_down', None)
            extra = f" (нижний лимит {limit_down})" if (limit_down and ob.asks[0].price <= limit_down + 1e-9) else ""
            state = 'LOWER_PLANKA'
            reason = f"нижняя планка{extra}: в стакане есть только предложение (ask={ob.asks[0].price}), нет цены спроса (bids)"
        else:
            return {'state': 'NORMAL', 'blocked': False, 'reason': ''}

        if not side:
            return {'state': state, 'blocked': False, 'reason': reason}

        side_norm = str(side).strip().lower()
        is_buy = side_norm in ('buy', 'long', '1')
        if is_buy and state == 'UPPER_PLANKA':
            return {'state': state, 'blocked': True, 'reason': reason}
        if (not is_buy) and state == 'LOWER_PLANKA':
            return {'state': state, 'blocked': True, 'reason': reason}
        return {'state': state, 'blocked': False, 'reason': reason}

    def _on_ws_open(self, ws):
        self.ws_connected = True
        self.ws_last_reconnect = time_module.time()
        self._depo_limits = {}
        self._money_limits = {}
        self._ws_positions_by_term = {}
        self._portfolio_ws_snapshot_valid = False
        self._portfolio_ws_snapshot_time = 0.0

    def _on_ws_message(self, ws, message):
        try:
            data = json.loads(message)
            if isinstance(data, list):
                settle_code = self._get_position_settle_code() or "T1"
                accepted_terms = {"T365", settle_code, "T1", "T2", "T0"}
                for item in data:
                    if not isinstance(item, dict):
                        continue
                    item_type = item.get('type')
                    term = self._normalize_settle_code(item.get('term') or 'T365')
                    if item_type == 'moneyLimit' and item.get('currency') in ('RUB', 'SUR', 'RUR'):
                        qty = float(item.get('quantity', 0) or 0)
                        locked = float(item.get('locked', 0) or 0)
                        avail = max(0.0, qty - locked)
                        self._money_limits[term] = avail
                        if term == 'T365' or (term == settle_code and 'T365' not in self._money_limits):
                            self.free_cash = avail
                            self.available_cash = avail
                    elif term in accepted_terms:
                        self._process_portfolio_item(item)
                self._portfolio_ws_snapshot_valid = True
                self._portfolio_ws_snapshot_time = time_module.time()
        except Exception:
            pass

    def _is_same_account(self, event_account: str) -> bool:
        target_acc = str(getattr(self, 'account_id', '') or getattr(self.adapter, 'account_id', '') or '').strip()
        ev_acc = str(event_account or '').strip()
        if not target_acc or not ev_acc:
            return True
        if target_acc == ev_acc:
            return True
        if getattr(self, 'broker_id', 'bcs') == 'bcs' and len(target_acc) >= 10 and len(ev_acc) >= 10:
            if target_acc[:10] == ev_acc[:10]:
                return True
        return False

    @staticmethod
    def _parse_bcs_ws_order_status(raw_status: Any) -> int:
        if raw_status is None:
            return -1
        try:
            return int(raw_status)
        except (TypeError, ValueError):
            s = str(raw_status).strip().upper()
            text_map = {
                'NEW': 0, 'CREATED': 0, 'ACTIVE': 0,
                'PARTIALLY_FILLED': 1, 'PARTIALLYFILLED': 1, 'PARTIAL': 1,
                'FILLED': 2, 'EXECUTED': 2, 'DONE': 2,
                'CANCELLED': 4, 'CANCELED': 4, 'CANCEL': 4,
                'REPLACED': 5,
                'PENDING_CANCEL': 6,
                'REJECTED': 8, 'FAILED': 8, 'ERROR': 8,
                'PENDING_REPLACE': 9,
                'PENDING_NEW': 10, 'PENDING': 10,
            }
            return text_map.get(s, -1)

    def _on_orders_message(self, ws, message):
        try:
            data = json.loads(message)
            client_order_id = data.get('originalClientOrderId') or data.get('clientOrderId')
            order_data = data.get('data')
            if isinstance(order_data, list):
                order_data = order_data[-1] if order_data else None
            if not isinstance(order_data, dict):
                return
            if not client_order_id:
                client_order_id = order_data.get('originalClientOrderId') or order_data.get('clientOrderId')
            if not client_order_id:
                return

            # Игнорировать ордера по чужим тикерам
            event_ticker = str(
                order_data.get('ticker') or
                order_data.get('secCode') or
                order_data.get('instrument') or
                order_data.get('securityCode') or
                data.get('ticker') or
                ''
            ).strip().upper()
            if event_ticker and self.ticker and event_ticker != self.ticker.strip().upper():
                return

            # Игнорировать ордера по чужим счетам (для БКС совпадение первых 10 символов считается тем же счетом)
            event_account = str(
                order_data.get('account') or
                order_data.get('clientCode') or
                order_data.get('accountId') or
                data.get('account') or
                ''
            ).strip()
            placed_ids = getattr(self, '_placed_order_ids', set())
            order_id_val = str(order_data.get('orderId') or '').strip()
            is_own_order = bool(
                client_order_id in self.active_orders
                or client_order_id in placed_ids
                or (order_id_val and order_id_val in placed_ids)
            )
            if not self._is_same_account(event_account) and not is_own_order:
                return

            status_code = self._parse_bcs_ws_order_status(
                order_data.get('orderStatus') if order_data.get('orderStatus') is not None else order_data.get('status')
            )
            exec_qty = float(order_data.get('executedQuantity', 0) or 0)
            ord_qty = float(order_data.get('orderQuantity', 0) or 0)
            with self.ws_orders_lock:
                self.ws_orders[client_order_id] = {
                    'status_code': status_code,
                    'executedQuantity': exec_qty,
                    'orderQuantity': ord_qty,
                }
            if status_code == 2:
                should_remove = False
                with self._active_order_lock:
                    meta = self._active_order_meta.get(client_order_id, {})
                    if meta.get('is_short') and not meta.get('is_closing'):
                        self._short_reject_count = 0
                    pending_rev_bcs_ord = self._prepare_deferred_on_fill(meta)
                    self._restore_pending_reverse_if_flat(meta, pending_rev_bcs_ord)
                    applied_so_far = float((meta or {}).get('applied_qty', 0.0) or 0.0)
                    target_q = float((meta or {}).get('quantity', 0.0) or ord_qty or 0.0)
                    if target_q > 0 and applied_so_far >= target_q - 1e-6:
                        should_remove = True
                    else:
                        # Даем 0.5с потоку Execution WS дослать сделку, иначе reconcile_active_orders сверит её по REST
                        self._order_creation_time[client_order_id] = min(
                            self._order_creation_time.get(client_order_id, time_module.time()),
                            time_module.time() - 1.5,
                        )
                if should_remove:
                    logger.info(f"⚡ [Orders WS БКС] Ордер {client_order_id} подтвержден как ИСПОЛНЕН (FILLED)")
                    self._remove_active_order(client_order_id)
            elif status_code == 4:
                with self._active_order_lock:
                    meta = self._active_order_meta.get(client_order_id) or getattr(self, '_order_meta_history', {}).get(client_order_id)
                    cancelled_by_bot = self._is_order_cancelled_by_bot(client_order_id, order_id_val, meta=meta)
                    if meta and not cancelled_by_bot and (ord_qty <= 0 or exec_qty < ord_qty):
                        logger.info(
                            f"🔄 [Orders WS] Заявка {client_order_id} отменена биржей (конец сессии / снятие). "
                            f"Регистрация отложенной заявки вдогонку..."
                        )
                        self._register_deferred_order(meta, reason="SESSION_END_CANCELLED")
                self._remove_active_order(client_order_id)
            elif status_code in (5, 8):
                raw_reason = (
                    order_data.get('rejectReason')
                    or order_data.get('message')
                    or order_data.get('error')
                    or order_data.get('comment')
                    or data.get('rejectReason')
                    or data.get('message')
                )
                if hasattr(self, 'adapter') and self.adapter and hasattr(self.adapter, 'explain_reject_reason'):
                    err_reason = self.adapter.explain_reject_reason(raw_reason, order_data)
                else:
                    err_reason = str(raw_reason or "Заявка отклонена брокером (Orders WS REJECTED)").strip()
                reject_meta_copy = None
                with self._active_order_lock:
                    meta = self._active_order_meta.get(client_order_id)
                    if meta is not None:
                        meta['status'] = OrderStatus.REJECTED
                        if self._is_session_or_clearing_error(err_reason):
                            self._register_deferred_order(meta, reason="SESSION_CLOSED")
                        else:
                            reject_meta_copy = dict(meta)
                if reject_meta_copy is not None:
                    self._handle_sync_order_reject(
                        side=str(reject_meta_copy.get('side') or 'buy'),
                        qty=int(reject_meta_copy.get('quantity') or ord_qty or 1),
                        price=reject_meta_copy.get('price') or self.cached_price,
                        is_short=bool(reject_meta_copy.get('is_short', False)),
                        is_closing=bool(reject_meta_copy.get('is_closing', False)),
                        err_text=err_reason,
                        is_limit=(getattr(self, 'order_type', 'limit') == 'limit'),
                    )
                self._remove_active_order(client_order_id)
        except Exception as e:
            logger.debug(f"[Orders WS БКС] Ошибка обработки сообщения: {e}")

    def _on_execution_message(self, ws, message):
        try:
            data = json.loads(message)
            order_data = data.get('data')
            if isinstance(order_data, list):
                order_data = order_data[-1] if order_data else None
            if not isinstance(order_data, dict):
                return

            # 1. СТРОГАЯ ИЗОЛЯЦИЯ ПО ТИКЕРУ:
            # Игнорируем сделки по другим инструментам (например, сделка по DATA не должна влиять на LKOH)
            event_ticker = str(
                order_data.get('ticker') or
                order_data.get('secCode') or
                order_data.get('instrument') or
                order_data.get('securityCode') or
                data.get('ticker') or
                ''
            ).strip().upper()
            if event_ticker and self.ticker and event_ticker != self.ticker.strip().upper():
                return

            client_order_id = str(
                order_data.get('clientOrderId') or
                data.get('clientOrderId') or
                order_data.get('originalClientOrderId') or
                ''
            ).strip()
            order_id = str(order_data.get('orderId') or '').strip()

            placed_ids = getattr(self, '_placed_order_ids', set())
            is_own_order = False
            with self.ws_orders_lock:
                if client_order_id and (client_order_id in self.active_orders or client_order_id in placed_ids):
                    is_own_order = True
                elif order_id and (order_id in self.active_orders or order_id in placed_ids):
                    is_own_order = True

            # 2. СТРОГАЯ ИЗОЛЯЦИЯ ПО СЧЕТУ (для БКС совпадение первых 10 символов считается тем же счетом):
            event_account = str(
                order_data.get('account') or
                order_data.get('clientCode') or
                order_data.get('accountId') or
                data.get('account') or
                ''
            ).strip()
            if not self._is_same_account(event_account) and not is_own_order:
                return

            # 3. ПРОВЕРКА ПРИНАДЛЕЖНОСТИ ОРДЕРА:
            # Если бот находится ВНЕ рынка (flat) и не выставлял этот ордер,
            # чужие сделки не должны списывать комиссию в P&L робота
            has_local_orders = bool(self.active_orders or placed_ids)
            if has_local_orders and not (self.position_open or self.short_position_open) and not is_own_order:
                return

            execution_id = order_data.get('executionId')
            if execution_id:
                with self.ws_orders_lock:
                    if execution_id in self._processed_execution_ids:
                        return
                    self._processed_execution_ids.add(execution_id)
            with self._active_order_lock:
                meta_hist = getattr(self, '_order_meta_history', {})
                meta_for_exec = (
                    self._active_order_meta.get(client_order_id)
                    or self._active_order_meta.get(order_id)
                    or meta_hist.get(client_order_id)
                    or meta_hist.get(order_id)
                )
            self._update_realized_pl_from_execution(order_data, _already_deduped=True, meta=meta_for_exec)
            raw_last_q = order_data.get('lastQuantity')
            raw_cum_q = order_data.get('executedQuantity') or order_data.get('filledQuantity')
            exec_p = float(order_data.get('price') or order_data.get('averagePrice') or self.cached_price or 0.0)
            raw_s = str(order_data.get('side') or (meta_for_exec or {}).get('side') or '').strip().lower()
            if raw_s and (raw_last_q is not None or raw_cum_q is not None):
                order_fully_filled_via_exec = False
                order_cap_qty = 0.0
                new_applied = 0.0
                with self._active_order_lock:
                    already_applied = max(
                        float((meta_for_exec or {}).get('applied_qty', 0.0) or 0.0),
                        float(self._order_pos_applied_qty.get(client_order_id, 0.0) if client_order_id else 0.0),
                        float(self._order_pos_applied_qty.get(order_id, 0.0) if order_id else 0.0),
                    )
                    order_cap_qty = float(
                        order_data.get('orderQuantity')
                        or order_data.get('quantity')
                        or (meta_for_exec or {}).get('quantity')
                        or (meta_for_exec or {}).get('qty')
                        or 0.0
                    )
                    if raw_last_q is not None and float(raw_last_q or 0.0) > 0:
                        inc_q = float(raw_last_q)
                        if order_cap_qty > 0:
                            rem_cap = max(0.0, order_cap_qty - already_applied)
                            delta_pos_qty = min(inc_q, rem_cap)
                        else:
                            delta_pos_qty = inc_q
                    elif raw_cum_q is not None and float(raw_cum_q or 0.0) > 0:
                        cum_q = float(raw_cum_q)
                        if order_cap_qty > 0:
                            cum_q = min(cum_q, order_cap_qty)
                        delta_pos_qty = max(0.0, cum_q - already_applied)
                    if delta_pos_qty > 0:
                        new_applied = already_applied + delta_pos_qty
                        if meta_for_exec is not None:
                            meta_for_exec['applied_qty'] = new_applied
                        if client_order_id:
                            self._order_pos_applied_qty[client_order_id] = new_applied
                        if order_id:
                            self._order_pos_applied_qty[order_id] = new_applied
                        if order_cap_qty > 0 and new_applied >= order_cap_qty - 1e-6:
                            order_fully_filled_via_exec = True
                if delta_pos_qty > 0:
                    self._apply_local_execution(raw_s, delta_pos_qty, exec_p, is_closing=bool((meta_for_exec or {}).get('is_closing', False)))
                if order_fully_filled_via_exec:
                    with self._active_order_lock:
                        if meta_for_exec is not None:
                            meta_for_exec['status'] = OrderStatus.FILLED
                            if meta_for_exec.get('is_short') and not meta_for_exec.get('is_closing'):
                                self._short_reject_count = 0
                        pending_rev_bcs_exec = self._prepare_deferred_on_fill(meta_for_exec)
                        self._restore_pending_reverse_if_flat(meta_for_exec, pending_rev_bcs_exec)
                    for rm_key in (client_order_id, order_id):
                        if rm_key:
                            self._remove_active_order(rm_key)
                    logger.info(
                        f"⚡ [Execution WS] Ордер {client_order_id or order_id} полностью исполнен ({new_applied:.0f}/{order_cap_qty:.0f} шт.)"
                    )
            self.update_balance()
            self.sync_positions(force_rest=True)
        except Exception as e:
            logger.debug(f"[Execution WS БКС] Ошибка обработки сделки: {e}")

    def _on_ws_error(self, ws, error):
        self.ws_connected = False

    def _on_ws_close(self, ws, code, msg):
        self.ws_connected = False

    def _process_portfolio_item(self, item: Dict, defer_sync: bool = False):
        try:
            item_type = str(item.get('type') or '')
            upper_type = str(item.get('upperType') or '')
            if item_type == 'moneyLimit':
                return
            raw_ticker = str(
                item.get('ticker')
                or item.get('symbol')
                or item.get('instrument')
                or item.get('security')
                or item.get('id')
                or ''
            ).strip().upper()
            if not raw_ticker and item_type not in ('security', 'depoLimit') and upper_type != 'security':
                return
            if not raw_ticker:
                return
            ticker = raw_ticker.split('@')[0].split(':')[0].strip()
            term = self._normalize_settle_code(item.get('term') or 'T365') or 'T365'
            settle_code = self._get_position_settle_code() or 'T1'
            if term not in ('T365', settle_code, 'T1', 'T2', 'T0'):
                return
            qty = self._normalize_position_qty(item)
            avg_price = float(item.get('averagePrice', 0) or item.get('balancePrice', 0) or 0)
            key = f'{ticker}_{term}'
            pos_data = {
                'ticker': ticker, 'term': term, 'quantity': qty, 'average_price': avg_price,
                'current_price': float(item.get('currentPrice', 0) or 0)
            }
            self._depo_limits[key] = pos_data
            self._ws_positions_by_term[key] = pos_data
            # В БКС T365 имеет наивысший приоритет, не перезаписываем его нулевым T0/T1
            existing = self.ws_positions.get(ticker)
            if not existing or term == 'T365' or (existing.get('term') != 'T365' and qty != 0):
                self.ws_positions[ticker] = pos_data.copy()
            if not defer_sync and self.ticker and ticker == self.ticker.strip().upper():
                if term == 'T365' or f'{ticker}_T365' not in self._ws_positions_by_term:
                    self._sync_position_from_ws(qty, avg_price, term=term)
        except Exception:
            pass

    def _get_reliable_position(self, force_rest: bool = False) -> Tuple[Optional[float], Optional[float]]:
        if self.ticker is None:
            return None, None
        clean_t = self.ticker.strip().upper()
        settle_code = self._get_position_settle_code() or 'T1'
        by_term = getattr(self, '_ws_positions_by_term', {})
        # Если в кэше WS есть T365 — возвращаем его напрямую (даже если quantity == 0.0 после закрытия),
        # не проваливаясь в старые нерассчитанные остатки T0/T1
        pos_t365 = by_term.get(f'{clean_t}_T365')
        if isinstance(pos_t365, dict):
            q_365 = float(pos_t365.get('quantity', 0.0) or 0.0)
            avg_365 = float(pos_t365.get('average_price', 0.0) or 0.0) if abs(q_365) > 0 else 0.0
            return q_365, avg_365
        for t_cand in (settle_code, 'T1', 'T2', 'T0'):
            pos = by_term.get(f'{clean_t}_{t_cand}')
            if isinstance(pos, dict) and abs(float(pos.get('quantity', 0.0) or 0.0)) > 0:
                return float(pos.get('quantity', 0.0)), float(pos.get('average_price', 0.0))
        pos_settle = by_term.get(f'{clean_t}_{settle_code}')
        if isinstance(pos_settle, dict):
            return float(pos_settle.get('quantity', 0.0)), float(pos_settle.get('average_price', 0.0))
        if self.position_open:
            return self.current_quantity, self.average_price
        if self.short_position_open:
            return -self.short_quantity, self.short_average_price
        return 0.0, 0.0

    def _apply_local_execution(self, side: str, exec_qty: float, exec_price: float, is_closing: bool = False) -> None:
        """
        Мгновенно отражает подтвержденное исполнение ордера (FILLED / PARTIALLY_FILLED) в локальном состоянии позиции.
        Служит защитой от задержки обновления /portfolio (T365) на стороне брокера после сделки.
        При is_closing=True жестко ограничивает списание до 0.0, чтобы закрывающий ордер никогда не перевернул
        позицию в фантомную противоположную сторону при повторном уведомлении или преждевременном обнулении.
        """
        if exec_qty <= 0:
            return
        if getattr(self, '_market_reject_count', 0) > 0:
            self._market_reject_count = 0
            logger.info("✅ [Order Mode] Исполнена заявка — счётчик реджектов market-заявок сброшен.")
        self._last_local_fill_ts = time_module.time()
        self._last_fill_ts_for_whipsaw = self._last_local_fill_ts
        self._zero_pos_confirm_count = 0
        self._zero_pos_first_ts = 0.0
        s_norm = str(side or '').strip().lower()
        is_buy = s_norm in ('1', 'buy', 'long')
        p = exec_price if exec_price > 0 else (self.cached_price or 0.0)

        with self._position_lock:
            signed_curr = float(self.current_quantity) if self.position_open else (-float(self.short_quantity) if self.short_position_open else 0.0)
            signed_delta = float(exec_qty) if is_buy else -float(exec_qty)
            new_signed = signed_curr + signed_delta
            if is_closing:
                if not is_buy:
                    # Закрытие LONG продажей: не позволяем уйти ниже 0 в фантомный SHORT
                    if signed_curr >= 0:
                        new_signed = max(0.0, signed_curr - float(exec_qty))
                    else:
                        return
                else:
                    # Закрытие SHORT покупкой: не позволяем уйти выше 0 в фантомный LONG
                    if signed_curr <= 0:
                        new_signed = min(0.0, signed_curr + float(exec_qty))
                    else:
                        return

            if abs(new_signed) < 1e-6:
                self.current_quantity = 0.0
                self.position_open = False
                self.average_price = 0.0
                self.current_invested = 0.0
                self.short_quantity = 0.0
                self.short_position_open = False
                self.short_average_price = 0.0
                self.short_invested = 0.0
                self._own_position_confirmed = False
                self._own_position_side = "flat"
                self._own_position_qty = 0.0
                self._own_average_price = 0.0
                self._open_position_commission = 0.0
            elif new_signed > 0:
                if signed_curr > 0 and is_buy:
                    # Докупка в LONG — пересчитываем средневзвешенную цену входа
                    if self.average_price > 0 and p > 0:
                        total_cost = (signed_curr * self.average_price) + (exec_qty * p)
                        self.average_price = total_cost / new_signed
                    elif p > 0:
                        self.average_price = p
                elif signed_curr > 0 and not is_buy:
                    # Частичное закрытие LONG — средняя цена входа НЕ меняется
                    if self.average_price <= 0 and p > 0:
                        self.average_price = p
                elif p > 0:
                    # Открытие нового LONG с нуля или переворот из SHORT в LONG
                    self.average_price = p
                self.current_quantity = new_signed
                self.position_open = True
                self.current_invested = self._compute_position_invested(self.current_quantity, self.average_price, side='long')
                self.short_quantity = 0.0
                self.short_position_open = False
                self.short_average_price = 0.0
                self.short_invested = 0.0
                self._own_position_confirmed = True
                self._own_position_side = "long"
                self._own_position_qty = self.current_quantity
                self._own_average_price = self.average_price
            else:
                abs_short = abs(new_signed)
                if signed_curr < 0 and not is_buy:
                    # Допродажа в SHORT — пересчитываем средневзвешенную цену входа
                    if self.short_average_price > 0 and p > 0:
                        total_cost = (abs(signed_curr) * self.short_average_price) + (exec_qty * p)
                        self.short_average_price = total_cost / abs_short
                    elif p > 0:
                        self.short_average_price = p
                elif signed_curr < 0 and is_buy:
                    # Частичное закрытие SHORT — средняя цена входа НЕ меняется
                    if self.short_average_price <= 0 and p > 0:
                        self.short_average_price = p
                elif p > 0:
                    # Открытие нового SHORT с нуля или переворот из LONG в SHORT
                    self.short_average_price = p
                self.short_quantity = abs_short
                self.short_position_open = True
                self.short_invested = self._compute_position_invested(self.short_quantity, self.short_average_price, side='short')
                self.current_quantity = 0.0
                self.position_open = False
                self.average_price = 0.0
                self.current_invested = 0.0
                self._own_position_confirmed = True
                self._own_position_side = "short"
                self._own_position_qty = self.short_quantity
                self._own_average_price = self.short_average_price

        self._save_realized_pl_state()

    def sync_position_reliable(self, force_rest: bool = False) -> bool:
        recent_fill_age = time_module.time() - getattr(self, '_last_local_fill_ts', 0.0)
        local_signed = (
            float(self.current_quantity)
            if self.position_open
            else (-float(self.short_quantity) if self.short_position_open else 0.0)
        )
        if hasattr(self, 'adapter') and self.adapter:
            qty, avg = self.adapter.get_position(self.ticker, force_refresh=force_rest)
            # КРИТИЧЕСКАЯ ЗАЩИТА: если адаптер вернул None (ошибка сети / тайм-аут gRPC / отключение Transaq),
            # ни в коем случае не приводим None к 0.0 и не сбрасываем открытую позицию!
            if qty is None:
                self._connection_state['position_frozen'] = True
                return False
            remote_signed = float(qty)
            # Защита от задержки клиринга и пересчета averagePositionPrice в REST /portfolio (1–15 сек после сделки):
            # в течение 15 секунд после любого подтвержденного исполнения (_last_local_fill_ts)
            # не позволяем REST /portfolio менять локальную позицию или затирать цену входа нулем
            if recent_fill_age < 15.0:
                if abs(remote_signed - local_signed) > 1e-6:
                    logger.debug(
                        f"🛡️ [Position Guard] Игнорируем устаревший срез REST /portfolio по {self.ticker} "
                        f"({remote_signed} шт.) в течение {recent_fill_age:.1f}с после сделки: "
                        f"сохраняем актуальную локальную позицию ({local_signed} шт.)."
                    )
                self._connection_state['position_frozen'] = False
                return True
            self._sync_position_from_ws(remote_signed, avg or 0.0, term=self._get_position_settle_code())
            self._connection_state['position_frozen'] = False
            return True
        real_qty, real_avg = self._get_reliable_position(force_rest)
        if real_qty is None:
            return False
        if recent_fill_age < 15.0:
            self._connection_state['position_frozen'] = False
            return True
        self._sync_position_from_ws(real_qty, real_avg or 0.0, term=self._get_position_settle_code())
        self._connection_state['position_frozen'] = False
        return True

    def check_position_consistency(self) -> bool:
        real_qty, _ = self._get_reliable_position()
        if real_qty is None:
            return False
        local_signed = float(self.current_quantity) if self.position_open else (-float(self.short_quantity) if self.short_position_open else 0.0)
        return abs(real_qty - local_signed) < 0.01

    def detect_position_reopen(self) -> bool:
        return False

    def _sync_position_from_ws(self, ws_qty: Optional[float], ws_avg_price: Optional[float], term: Optional[str] = None):
        if ws_qty is None:
            return
        settle_code = self._get_position_settle_code()
        if not settle_code:
            return
        qty = float(ws_qty)
        avg = float(ws_avg_price or 0.0)

        # 1. Защита от перезаписи локальной позиции или цены входа в течение 15 секунд после сделки (_last_local_fill_ts)
        recent_fill_age = time_module.time() - getattr(self, '_last_local_fill_ts', 0.0)
        if recent_fill_age < 15.0:
            with self._position_lock:
                if self.position_open and self.average_price <= 0 and avg > 0:
                    self.average_price = avg
                    self._own_average_price = avg
                    self.current_invested = self._compute_position_invested(self.current_quantity, self.average_price, side='long')
                elif self.short_position_open and self.short_average_price <= 0 and avg > 0:
                    self.short_average_price = avg
                    self._own_average_price = avg
                    self.short_invested = self._compute_position_invested(self.short_quantity, self.short_average_price, side='short')
            return

        with self._position_lock:
            # 2. ИЗОЛЯЦИЯ СОБСТВЕННОЙ ПОЗИЦИИ РОБОТА:
            # Если робот находится вне рынка (flat) и сам не покупал/не шортил бумагу,
            # внешние (ручные или чужие) позиции на счете брокера ИГНОРИРУЮТСЯ и не присваиваются роботу.
            if not self.position_open and not self.short_position_open and not getattr(self, '_own_position_confirmed', False):
                if abs(qty) > 1e-6:
                    last_ign = float(getattr(self, '_last_ignored_external_qty', 0.0) or 0.0)
                    if abs(qty - last_ign) > 1e-6:
                        self._last_ignored_external_qty = qty
                        logger.info(
                            f"ℹ️ [Position Isolation] На счете обнаружена внешняя позиция по {self.ticker} "
                            f"({qty:+.0f} шт.), открытая вне этого робота — игнорируем."
                        )
                else:
                    self._last_ignored_external_qty = 0.0
                return

            # 3. Если робот удерживает собственную позицию LONG:
            if self.position_open and self.current_quantity > 0:
                if qty <= 1e-6:
                    # Защита 1: Во внеторговое время (ночью / в клиринг / в аукцион) позиция не может быть закрыта вручную на бирже,
                    # поэтому нулевой остаток от брокера — это технический сбой шлюза/клиринга. Игнорируем!
                    try:
                        market_open_now, _ = self.is_trading_available(self.ticker)
                    except Exception:
                        market_open_now = True
                    if not market_open_now:
                        logger.debug(
                            f"🛡️ [Position Guard] Получен 0 шт. по {self.ticker} во внеторговое время — "
                            f"сохраняем открытую позицию LONG ({self.current_quantity:.0f} шт.)."
                        )
                        return

                    if self.has_pending_orders():
                        self.reconcile_active_orders(force=True)
                    if not self.has_pending_orders():
                        # Защита 2: Требуем минимум 3 последовательных подтверждения нуля на протяжении >= 60 секунд
                        # во время активной торговой сессии, чтобы исключить сброс при 1-секундном лаге портфеля
                        now_z = time_module.time()
                        z_cnt = int(getattr(self, '_zero_pos_confirm_count', 0) or 0) + 1
                        z_first = float(getattr(self, '_zero_pos_first_ts', 0.0) or 0.0)
                        if z_cnt == 1 or z_first <= 0.0:
                            z_first = now_z
                        self._zero_pos_confirm_count = z_cnt
                        self._zero_pos_first_ts = z_first
                        z_elapsed = now_z - z_first
                        if z_cnt < 3 or z_elapsed < 60.0:
                            logger.info(
                                f"⏳ [Position Guard] Брокер вернул 0 шт. по открытой позиции LONG {self.ticker} "
                                f"(проверка {z_cnt}/3, {z_elapsed:.0f}с/60с) — ожидаем повторного подтверждения..."
                            )
                            return

                        self._zero_pos_confirm_count = 0
                        self._zero_pos_first_ts = 0.0
                        logger.info(
                            f"ℹ️ [Position Sync] Открытая роботом позиция LONG по {self.ticker} ({self.current_quantity:.0f} шт.) "
                            f"больше не числится на счете брокера (подтверждено закрытие извне) — сбрасываем локальную позицию."
                        )
                        self.current_quantity = 0.0
                        self.position_open = False
                        self.average_price = 0.0
                        self.current_invested = 0.0
                        self._own_position_confirmed = False
                        self._own_position_side = "flat"
                        self._own_position_qty = 0.0
                        self._own_average_price = 0.0
                        self._open_position_commission = 0.0
                        if self.ticker in self.ws_positions:
                            self.ws_positions.pop(self.ticker, None)
                        if settle_code:
                            self._ws_positions_by_term.pop(f'{self.ticker}_{settle_code}', None)
                            self._depo_limits.pop(f'{self.ticker}_{settle_code}', None)
                        self._save_realized_pl_state()
                else:
                    self._zero_pos_confirm_count = 0
                    self._zero_pos_first_ts = 0.0
                    # Не увеличиваем позицию бота от ручных докупок извне; уменьшаем только если часть продана извне
                    # и нет активных ордеров (в Finam GetAccount.positions включает теоретические позиции по активным лимиткам)
                    if qty < self.current_quantity and not self.has_pending_orders():
                        self.current_quantity = qty
                        self._own_position_qty = qty
                    # НИКОГДА не затираем известную цену входа бота (self.average_price > 0) нулем или cached_price!
                    if self.average_price <= 0 and avg > 0:
                        self.average_price = avg
                        self._own_average_price = avg
                    self.current_invested = self._compute_position_invested(self.current_quantity, self.average_price, side='long')
                return

            # 4. Если робот удерживает собственную позицию SHORT:
            if self.short_position_open and self.short_quantity > 0:
                if qty >= -1e-6:
                    try:
                        market_open_now, _ = self.is_trading_available(self.ticker)
                    except Exception:
                        market_open_now = True
                    if not market_open_now:
                        logger.debug(
                            f"🛡️ [Position Guard] Получен 0 шт. по {self.ticker} во внеторговое время — "
                            f"сохраняем открытую позицию SHORT (-{self.short_quantity:.0f} шт.)."
                        )
                        return

                    if self.has_pending_orders():
                        self.reconcile_active_orders(force=True)
                    if not self.has_pending_orders():
                        now_z = time_module.time()
                        z_cnt = int(getattr(self, '_zero_pos_confirm_count', 0) or 0) + 1
                        z_first = float(getattr(self, '_zero_pos_first_ts', 0.0) or 0.0)
                        if z_cnt == 1 or z_first <= 0.0:
                            z_first = now_z
                        self._zero_pos_confirm_count = z_cnt
                        self._zero_pos_first_ts = z_first
                        z_elapsed = now_z - z_first
                        if z_cnt < 3 or z_elapsed < 60.0:
                            logger.info(
                                f"⏳ [Position Guard] Брокер вернул 0 шт. по открытой позиции SHORT {self.ticker} "
                                f"(проверка {z_cnt}/3, {z_elapsed:.0f}с/60с) — ожидаем повторного подтверждения..."
                            )
                            return

                        self._zero_pos_confirm_count = 0
                        self._zero_pos_first_ts = 0.0
                        logger.info(
                            f"ℹ️ [Position Sync] Открытая роботом позиция SHORT по {self.ticker} (-{self.short_quantity:.0f} шт.) "
                            f"больше не числится на счете брокера (подтверждено закрытие извне) — сбрасываем локальную позицию."
                        )
                        self.short_quantity = 0.0
                        self.short_position_open = False
                        self.short_average_price = 0.0
                        self.short_invested = 0.0
                        self._own_position_confirmed = False
                        self._own_position_side = "flat"
                        self._own_position_qty = 0.0
                        self._own_average_price = 0.0
                        self._open_position_commission = 0.0
                        if self.ticker in self.ws_positions:
                            self.ws_positions.pop(self.ticker, None)
                        if settle_code:
                            self._ws_positions_by_term.pop(f'{self.ticker}_{settle_code}', None)
                            self._depo_limits.pop(f'{self.ticker}_{settle_code}', None)
                        self._save_realized_pl_state()
                else:
                    self._zero_pos_confirm_count = 0
                    self._zero_pos_first_ts = 0.0
                    abs_q = abs(qty)
                    if abs_q < self.short_quantity and not self.has_pending_orders():
                        self.short_quantity = abs_q
                        self._own_position_qty = abs_q
                    if self.short_average_price <= 0 and avg > 0:
                        self.short_average_price = avg
                        self._own_average_price = avg
                    self.short_invested = self._compute_position_invested(self.short_quantity, self.short_average_price, side='short')
                return

    def get_available_cash(self, force_refresh: bool = False) -> float:
        now = time_module.time()
        last_check = getattr(self, 'last_balance_check', 0.0) or 0.0
        # Для унифицированных коннекторов (Финам, Т-Банк, Алор) или если баланс еще не загружен / равен 0,
        # актуализируем свободные средства через адаптер (с кэшем 10 секунд)
        need_fetch = (
            force_refresh
            or (self.available_cash is None and self.free_cash is None)
            or (getattr(self, 'broker_id', 'bcs') != 'bcs' and (now - last_check >= 10.0))
            or ((self.available_cash or self.free_cash or 0.0) <= 0.0 and (now - last_check >= 5.0))
        )
        if need_fetch and hasattr(self, 'adapter') and self.adapter:
            try:
                bal = self.adapter.get_balance(force_refresh=force_refresh)
                self.last_balance_check = now
                if bal is not None:
                    self.free_cash = float(bal.available or 0.0)
                    self.available_cash = float(bal.available or 0.0)
                    return self.available_cash
            except Exception as e:
                logger.debug(f"Ошибка запроса баланса в get_available_cash: {e}")
        return float(self.available_cash or self.free_cash or 0.0)

    def update_balance(self) -> None:
        new_balance = self.get_account_balance()
        if new_balance is not None:
            self.free_cash = new_balance
            self.available_cash = new_balance
            self.last_balance_check = time_module.time()

    def sync_positions(self, force_rest: bool = False) -> None:
        self.sync_position_reliable(force_rest=force_rest)

    def get_account_balance(self) -> Optional[float]:
        if hasattr(self, 'adapter') and self.adapter:
            bal = self.adapter.get_balance()
            if bal is not None:
                self.free_cash = float(bal.available or 0.0)
                self.available_cash = float(bal.available or 0.0)
                self.last_balance_check = time_module.time()
                return self.available_cash
        if self.free_cash is not None:
            return self.free_cash
        return None

    def ensure_sufficient_funds(self, required_amount: float) -> bool:
        if self.free_cash is None:
            self.update_balance()
        return bool(self.free_cash is not None and self.free_cash >= required_amount)

    def _calculate_total_equity(self) -> float:
        total = self.free_cash or 0.0
        for ticker, pos in self.ws_positions.items():
            qty = pos.get('quantity', 0)
            price = pos.get('current_price', 0)
            if qty > 0 and price > 0:
                total += qty * price
        return total

    def _normalize_position_qty(self, item: Dict) -> float:
        try:
            qty = float(item.get('quantity', 0) or 0)
            direction = str(item.get('direction', '') or '').upper()
            side = str(item.get('side', '') or '').upper()
            if qty < 0 or direction == 'SHORT' or side == 'SELL':
                return -abs(qty)
            return abs(qty)
        except Exception:
            return 0.0

    def _load_realized_pl_state(self):
        try:
            if os.path.exists(self.realized_pl_file):
                with open(self.realized_pl_file, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                self.realized_pl = float(data.get('realized_pl', 0.0) or 0.0)
                saved_hist = data.get('execution_history')
                if isinstance(saved_hist, list):
                    self.execution_history = saved_hist[-200:]
                self.trades_count = max(
                    int(data.get('trades_count', 0) or 0),
                    len(self.execution_history)
                )
                saved_pl_qty = data.get('order_pl_applied_qty')
                if isinstance(saved_pl_qty, dict):
                    for k, v in saved_pl_qty.items():
                        try:
                            self._order_pl_applied_qty[str(k)] = float(v or 0.0)
                        except Exception:
                            pass
                saved_pl_comm = data.get('order_pl_applied_comm')
                if isinstance(saved_pl_comm, dict):
                    for k, v in saved_pl_comm.items():
                        try:
                            self._order_pl_applied_comm[str(k)] = float(v or 0.0)
                        except Exception:
                            pass
                saved_pos_qty = data.get('order_pos_applied_qty')
                if isinstance(saved_pos_qty, dict):
                    for k, v in saved_pos_qty.items():
                        try:
                            self._order_pos_applied_qty[str(k)] = float(v or 0.0)
                        except Exception:
                            pass
                saved_exec_ids = data.get('processed_execution_ids')
                if isinstance(saved_exec_ids, list):
                    for eid in saved_exec_ids[-self._processed_execution_ids_max:]:
                        if eid:
                            self._processed_execution_ids.add(str(eid))

                # Дополнительно индексируем уже сохраненные в execution_history ордера,
                # чтобы при перезапуске бота они никогда не начислялись повторно
                for entry in self.execution_history:
                    if isinstance(entry, dict):
                        e_oid = str(entry.get('order_id') or '').strip()
                        e_qty = float(entry.get('quantity') or 0.0)
                        if e_oid and e_qty > 0:
                            self._order_pl_applied_qty[e_oid] = max(
                                float(self._order_pl_applied_qty.get(e_oid, 0.0)),
                                e_qty
                            )
                            self._order_pos_applied_qty[e_oid] = max(
                                float(self._order_pos_applied_qty.get(e_oid, 0.0)),
                                e_qty
                            )

                # Восстанавливаем подтвержденную собственную позицию робота (если она была открыта ордером этого бота)
                self._open_position_commission = float(data.get('open_position_commission', 0.0) or 0.0)
                if 'own_position_confirmed' in data:
                    self._own_position_confirmed = bool(data.get('own_position_confirmed', False))
                    self._own_position_side = str(data.get('own_position_side') or 'flat').lower()
                    self._own_position_qty = float(data.get('own_position_qty', 0.0) or 0.0)
                    self._own_average_price = float(data.get('own_average_price', 0.0) or 0.0)
                    if self._own_position_confirmed and self._own_position_qty > 0:
                        if self._own_position_side == 'short':
                            self.short_position_open = True
                            self.short_quantity = self._own_position_qty
                            self.short_average_price = self._own_average_price
                            self.short_invested = self._compute_position_invested(self.short_quantity, self.short_average_price, side='short')
                        else:
                            self.position_open = True
                            self.current_quantity = self._own_position_qty
                            self.average_price = self._own_average_price
                            self.current_invested = self._compute_position_invested(self.current_quantity, self.average_price, side='long')

                self._sanitize_corrupted_pl_history()

            # Дополнительно синхронизируемся с state.json, если в нем сохранены накопленные показатели того же тикера
            workdir_state = os.path.join(self.workdir, "state.json")
            if os.path.exists(workdir_state):
                with open(workdir_state, 'r', encoding='utf-8') as sf:
                    sdata = json.load(sf)
                saved_ticker = str(sdata.get('ticker') or '').strip().upper()
                cur_ticker = str(getattr(self, 'ticker', '') or '').strip().upper()
                if saved_ticker and cur_ticker and saved_ticker != cur_ticker:
                    sdata = {}
                if self.realized_pl == 0.0 and sdata.get('total_realized_profit'):
                    self.realized_pl = float(sdata.get('total_realized_profit') or 0.0)
                if self.trades_count == 0 and sdata.get('cycles_completed'):
                    self.trades_count = int(sdata.get('cycles_completed') or 0)
                # Миграция при первом запуске после обновления: восстанавливаем позицию из state.json ТОЛЬКО если
                # она была явно подтверждена как собственная сделка бота (own_position_confirmed) или соответствует сигналу входа
                if not self._own_position_confirmed and sdata.get('position_open') and float(sdata.get('current_quantity') or 0.0) > 0:
                    m_state = sdata.get('multik_state') or {}
                    pos_side = str(m_state.get('position_side') or 'long').lower()
                    last_sig = str(m_state.get('last_signal') or '').upper()
                    is_genuine_bot_pos = (
                        bool(m_state.get('own_position_confirmed'))
                        or bool(sdata.get('own_position_confirmed'))
                        or (pos_side == 'long' and last_sig == 'BUY')
                        or (pos_side == 'short' and last_sig == 'SELL')
                    )
                    if is_genuine_bot_pos:
                        q_val = float(sdata.get('current_quantity') or 0.0)
                        avg_val = float(sdata.get('average_price') or 0.0)
                        self._own_position_confirmed = True
                        self._own_position_side = pos_side
                        self._own_position_qty = q_val
                        self._own_average_price = avg_val
                        if pos_side == 'short':
                            self.short_position_open = True
                            self.short_quantity = q_val
                            self.short_average_price = avg_val
                            self.short_invested = self._compute_position_invested(q_val, avg_val, side='short')
                        else:
                            self.position_open = True
                            self.current_quantity = q_val
                            self.average_price = avg_val
                            self.current_invested = self._compute_position_invested(q_val, avg_val, side='long')
        except Exception:
            self.realized_pl = getattr(self, 'realized_pl', 0.0) or 0.0
            self.trades_count = getattr(self, 'trades_count', 0) or 0

    def _sanitize_corrupted_pl_history(self):
        """
        Автоматическая очистка фантомных записей P&L, возникших при историческом replay SubscribeOrders
        (когда серия ордеров за весь день приходила за доли секунды при переподключении стрима,
        вызывая ложный переворот в SHORT на LONG-боте и деление total_cost на остаток позиции).
        """
        try:
            if not isinstance(self.execution_history, list) or not self.execution_history:
                return

            trade_mode_cfg = str(getattr(self, 'trade_mode', '') or '').strip().lower()
            if not trade_mode_cfg:
                cfg_path = os.path.join(self.workdir, "config.json")
                if os.path.exists(cfg_path):
                    try:
                        with open(cfg_path, 'r', encoding='utf-8') as cf:
                            cdata = json.load(cf)
                        trade_mode_cfg = str(cdata.get('tradeMode') or cdata.get('trade_mode') or '').strip().lower()
                    except Exception:
                        pass

            def _parse_ts(ts_str: str) -> float:
                if not ts_str:
                    return 0.0
                try:
                    return datetime.fromisoformat(str(ts_str).replace('Z', '+00:00')).timestamp()
                except Exception:
                    return 0.0

            corrupted_indices = set()
            corrupted_timestamps = []

            for idx, entry in enumerate(self.execution_history):
                if not isinstance(entry, dict):
                    continue
                side = str(entry.get('side') or '').strip()
                ep = float(entry.get('entry_price') or 0.0)
                xp = float(entry.get('price') or 0.0)
                qty = float(entry.get('quantity') or 0.0)
                pl_val = float(entry.get('pl') or 0.0)

                is_phantom = False
                # 1. Закрытие SHORT (side == '1') в роботе, настроенном строго на LONG (или наоборот)
                if trade_mode_cfg == 'long' and side == '1':
                    is_phantom = True
                elif trade_mode_cfg == 'short' and side == '2':
                    is_phantom = True
                # 2. Аномальный разрыв цены входа и выхода (> 30%) из-за бага деления на остаток позиции
                elif ep > 0 and xp > 0 and abs(ep - xp) / xp > 0.30:
                    is_phantom = True
                # 3. Несоответствие записанного pl математической разнице цен (при наслоении дублей)
                elif ep > 0 and xp > 0 and qty > 0:
                    expected_raw = self._calculate_raw_trade_pl(side, qty, ep, xp)
                    comm = float(entry.get('commission') or 0.0)
                    if abs(pl_val - (expected_raw - comm)) > max(50.0, abs(expected_raw) * 0.25):
                        is_phantom = True

                if is_phantom:
                    corrupted_indices.add(idx)
                    ts_val = _parse_ts(str(entry.get('timestamp') or ''))
                    if ts_val > 0:
                        corrupted_timestamps.append(ts_val)

            # 4. Если обнаружен пакетный вброс из SubscribeOrders (несколько сделок за < 3 секунд),
            # помечаем все записи, попавшие в этот же 3-секундный интервал пакетного replay
            if corrupted_timestamps:
                for idx, entry in enumerate(self.execution_history):
                    if idx in corrupted_indices or not isinstance(entry, dict):
                        continue
                    ts_val = _parse_ts(str(entry.get('timestamp') or ''))
                    if ts_val > 0 and any(abs(ts_val - cts) <= 3.0 for cts in corrupted_timestamps):
                        corrupted_indices.add(idx)

            if not corrupted_indices:
                return

            removed_pl = 0.0
            removed_count = 0
            clean_history = []
            for idx, entry in enumerate(self.execution_history):
                if idx in corrupted_indices:
                    removed_pl += float(entry.get('pl') or 0.0)
                    removed_count += 1
                else:
                    clean_history.append(entry)

            old_pl = self.realized_pl
            old_trades = self.trades_count
            self.execution_history = clean_history
            self.realized_pl = round(self.realized_pl - removed_pl, 4)
            self.trades_count = max(len(clean_history), max(0, int(self.trades_count) - removed_count))

            logger.warning(
                f"🧹 [P&L Self-Heal] Удалено {removed_count} фантомных записей из истории сделок {self.ticker} "
                f"(сумма искажения: {removed_pl:+.2f} ₽). P&L восстановлен: {old_pl:+.2f} ₽ -> {self.realized_pl:+.2f} ₽ "
                f"(сделок: {old_trades} -> {self.trades_count})."
            )

            self._save_realized_pl_state()

            # Синхронно корректируем daily_loss_limit_state.json, если искажение произошло сегодня
            if os.path.exists(self.daily_loss_limit_file):
                try:
                    with open(self.daily_loss_limit_file, 'r', encoding='utf-8') as df:
                        ddata = json.load(df)
                    cur_daily = float(ddata.get('daily_realized_pl', 0.0) or 0.0)
                    if abs(cur_daily - old_pl) < 5000.0 or cur_daily > abs(removed_pl) * 0.5:
                        ddata['daily_realized_pl'] = round(cur_daily - removed_pl, 4)
                        self.daily_realized_pl = ddata['daily_realized_pl']
                        with open(self.daily_loss_limit_file, 'w', encoding='utf-8') as df:
                            json.dump(ddata, df, ensure_ascii=False, indent=2)
                except Exception:
                    pass

            # Синхронно обновляем state.json в рабочей папке бота
            workdir_state = os.path.join(self.workdir, "state.json")
            if os.path.exists(workdir_state):
                try:
                    with open(workdir_state, 'r', encoding='utf-8') as sf:
                        sdata = json.load(sf)
                    changed_state = False
                    if 'total_realized_profit' in sdata and abs(float(sdata.get('total_realized_profit') or 0.0) - old_pl) < 1.0:
                        sdata['total_realized_profit'] = round(self.realized_pl, 4)
                        changed_state = True
                    if 'realized_pl' in sdata:
                        sdata['realized_pl'] = round(self.realized_pl, 4)
                        changed_state = True
                    if 'trades_count' in sdata:
                        sdata['trades_count'] = self.trades_count
                        changed_state = True
                    if changed_state:
                        with open(workdir_state, 'w', encoding='utf-8') as sf:
                            json.dump(sdata, sf, ensure_ascii=False, indent=2)
                except Exception:
                    pass
        except Exception as e:
            logger.debug(f"Ошибка в _sanitize_corrupted_pl_history: {e}")

    def _save_realized_pl_state(self):
        if getattr(self, 'backtest_mode', False):
            self.trades_count = max(int(getattr(self, 'trades_count', 0) or 0), len(self.execution_history))
            return
        try:
            self.trades_count = max(int(getattr(self, 'trades_count', 0) or 0), len(self.execution_history))
            pl_qty_map = dict(list((getattr(self, '_order_pl_applied_qty', {}) or {}).items())[-500:])
            pl_comm_map = dict(list((getattr(self, '_order_pl_applied_comm', {}) or {}).items())[-500:])
            pos_qty_map = dict(list((getattr(self, '_order_pos_applied_qty', {}) or {}).items())[-500:])
            exec_ids_list = list(getattr(self, '_processed_execution_ids', set()) or set())[-500:]
            with open(self.realized_pl_file, 'w', encoding='utf-8') as f:
                json.dump({
                    'realized_pl': round(self.realized_pl, 4),
                    'trades_count': self.trades_count,
                    'execution_history': self.execution_history[-200:],
                    'order_pl_applied_qty': pl_qty_map,
                    'order_pl_applied_comm': pl_comm_map,
                    'order_pos_applied_qty': pos_qty_map,
                    'processed_execution_ids': exec_ids_list,
                    'own_position_confirmed': bool(getattr(self, '_own_position_confirmed', False)),
                    'own_position_side': str(getattr(self, '_own_position_side', 'flat') or 'flat'),
                    'own_position_qty': float(getattr(self, '_own_position_qty', 0.0) or 0.0),
                    'own_average_price': float(getattr(self, '_own_average_price', 0.0) or 0.0),
                    'open_position_commission': round(float(getattr(self, '_open_position_commission', 0.0) or 0.0), 4),
                }, f, ensure_ascii=False, indent=2)
        except Exception:
            pass

    def _compute_position_invested(self, qty: float, avg_price: float, side: str = 'long') -> float:
        """Возвращает объем задействованного капитала для позиции (акции: qty*avg, фьючерсы: заблокированное ГО)."""
        return float(qty or 0.0) * float(avg_price or 0.0)

    def _get_price_unit(self) -> str:
        return "пт." if is_futures_class_code(getattr(self, "class_code", None)) else "₽"

    def _calculate_raw_trade_pl(self, side: str, qty: float, entry_price: float, exit_price: float) -> float:
        """Рассчитывает валовый P&L в рублях до вычета комиссии (переопределяется во FuturesBot через step_price)."""
        pts = (float(entry_price) - float(exit_price)) if str(side) == '1' else (float(exit_price) - float(entry_price))
        return float(qty) * pts

    def get_effective_capital(self) -> float:
        """
        Возвращает реальный задействованный рабочий капитал робота (в рублях):
        1. Если есть совершенные сделки в execution_history — берет средний фактический объем входа по сделкам (quantity * entry_price).
        2. Если робот сейчас находится в позиции — берет текущий объем открытой позиции (current_invested / short_invested).
        3. Иначе рассчитывает плановый рабочий объем от доступного баланса счета: available_cash * (max_position_percent / 100).
        """
        try:
            if isinstance(self.execution_history, list) and self.execution_history:
                trade_capitals = []
                for item in self.execution_history:
                    if not isinstance(item, dict):
                        continue
                    q = float(item.get('quantity') or 0.0)
                    ep = float(item.get('entry_price') or item.get('price') or 0.0)
                    if q > 0 and ep > 0:
                        trade_capitals.append(q * ep)
                if trade_capitals:
                    return round(sum(trade_capitals) / len(trade_capitals), 2)

            if self.position_open and self.current_invested > 0:
                return round(float(self.current_invested), 2)
            if self.short_position_open and self.short_invested > 0:
                return round(float(self.short_invested), 2)

            cash = float(self.available_cash or self.free_cash or 0.0)
            if cash > 0:
                max_pct = float(getattr(self, 'max_position_percent', 50.0) or 50.0)
                return round(cash * (min(100.0, max(1.0, max_pct)) / 100.0), 2)
        except Exception:
            pass
        return 0.0

    def get_realized_pnl_pct(self) -> float:
        """
        Рассчитывает реальную накопленную процентную доходность стратегии (total_pnl_pct):
        1. По точным данным каждой закрытой сделки из execution_history: сумма (pl_i / (quantity_i * entry_price_i) * 100).
        2. Если история сделок пуста, но есть ненулевой realized_pl — делит realized_pl на get_effective_capital().
        """
        try:
            if isinstance(self.execution_history, list) and self.execution_history:
                total_pct = 0.0
                valid_trades = 0
                for item in self.execution_history:
                    if not isinstance(item, dict):
                        continue
                    q = float(item.get('quantity') or 0.0)
                    ep = float(item.get('entry_price') or item.get('price') or 0.0)
                    pl_val = float(item.get('pl') or 0.0)
                    cap = q * ep
                    if cap > 0:
                        total_pct += (pl_val / cap) * 100.0
                        valid_trades += 1
                if valid_trades > 0:
                    return round(total_pct, 2)

            if self.realized_pl != 0:
                eff_cap = self.get_effective_capital()
                if eff_cap > 0:
                    return round((float(self.realized_pl) / eff_cap) * 100.0, 2)
        except Exception:
            pass
        return 0.0

    def _load_total_pnl_state(self):
        try:
            if os.path.exists(self.total_pnl_state_file):
                with open(self.total_pnl_state_file, 'r') as f:
                    data = json.load(f)
                self.total_initial_equity = data.get('total_initial_equity')
        except Exception:
            self.total_initial_equity = None

    def _save_total_pnl_state(self):
        if getattr(self, 'backtest_mode', False):
            return
        try:
            with open(self.total_pnl_state_file, 'w') as f:
                json.dump({'total_initial_equity': self.total_initial_equity, 'total_pnl_abs': self.total_pnl_abs}, f, indent=2)
        except Exception:
            pass

    def _update_realized_pl_from_execution(self, order_data: Dict, _already_deduped: bool = False, meta: Optional[Dict] = None):
        try:
            # 1. Защита по тикеру: если пришла сделка по чужому инструменту, немедленно выходим
            event_ticker = str(
                order_data.get('ticker') or
                order_data.get('secCode') or
                order_data.get('instrument') or
                order_data.get('securityCode') or
                ''
            ).strip().upper()
            if event_ticker and self.ticker and event_ticker != self.ticker.strip().upper():
                return

            # Актуализируем торговые сутки (03:45 UTC) ДО начисления P&L, чтобы первая утренняя сделка
            # закрытия перенесенной позиции не затиралась при последующем открытии новой позиции
            self.check_daily_loss_limit()

            meta_dict = meta if isinstance(meta, dict) else {}
            client_order_id = str(
                order_data.get('clientOrderId') or
                order_data.get('originalClientOrderId') or
                meta_dict.get('client_order_id') or
                ''
            ).strip()
            order_id = str(
                order_data.get('orderId') or
                meta_dict.get('order_id') or
                ''
            ).strip()

            if not meta_dict and (client_order_id or order_id):
                with self._active_order_lock:
                    meta_hist = getattr(self, '_order_meta_history', {})
                    found_meta = (
                        self._active_order_meta.get(client_order_id)
                        or self._active_order_meta.get(order_id)
                        or meta_hist.get(client_order_id)
                        or meta_hist.get(order_id)
                    )
                    if isinstance(found_meta, dict):
                        meta_dict = found_meta
                        if not client_order_id:
                            client_order_id = str(meta_dict.get('client_order_id') or '').strip()
                        if not order_id:
                            order_id = str(meta_dict.get('order_id') or '').strip()

            if not hasattr(self, '_order_pl_applied_qty') or self._order_pl_applied_qty is None:
                self._order_pl_applied_qty = {}
            if not hasattr(self, '_order_pl_applied_comm') or self._order_pl_applied_comm is None:
                self._order_pl_applied_comm = {}

            raw_side = str(order_data.get('side') or meta_dict.get('side') or '').strip().lower()
            side = '1' if raw_side in ('1', 'buy', 'long') else ('2' if raw_side in ('2', 'sell', 'short') else '')

            last_qty_val = float(order_data.get('lastQuantity') or 0.0)
            cum_exec_qty = float(
                order_data.get('executedQuantity') or
                order_data.get('filledQuantity') or
                0.0
            )
            fallback_qty = float(meta_dict.get('quantity') or 0.0)
            is_incremental_fill = last_qty_val > 0

            with self.ws_orders_lock:
                already_pl_qty = max(
                    float(self._order_pl_applied_qty.get(client_order_id, 0.0) if client_order_id else 0.0),
                    float(self._order_pl_applied_qty.get(order_id, 0.0) if order_id else 0.0),
                    float(meta_dict.get('pl_applied_qty', 0.0) or 0.0),
                )
                already_pl_comm = max(
                    float(self._order_pl_applied_comm.get(client_order_id, 0.0) if client_order_id else 0.0),
                    float(self._order_pl_applied_comm.get(order_id, 0.0) if order_id else 0.0),
                    float(meta_dict.get('pl_applied_comm', 0.0) or 0.0),
                )

                raw_comm = float(order_data.get('commission', 0) or 0.0)
                if is_incremental_fill:
                    # Инкрементальный трейд из Execution WS (например, БКС шлёт каждую сделку в стакане отдельно)
                    if cum_exec_qty > 0 and already_pl_qty >= cum_exec_qty - 1e-6:
                        return
                    if cum_exec_qty > 0 and (already_pl_qty + last_qty_val) > cum_exec_qty + 1e-6:
                        quantity = max(0.0, cum_exec_qty - already_pl_qty)
                    else:
                        quantity = last_qty_val
                    commission = raw_comm
                else:
                    # Кумулятивный отчёт об исполнении ордера (REST Reconciliation, Cancel Sync, OrderState)
                    total_qty = cum_exec_qty if cum_exec_qty > 0 else fallback_qty
                    quantity = max(0.0, total_qty - already_pl_qty)
                    commission = max(0.0, raw_comm - already_pl_comm) if raw_comm > 0 else 0.0

            price = float(
                order_data.get('price') or
                order_data.get('averagePrice') or
                meta_dict.get('price') or
                self.cached_price or
                0
            )
            if quantity <= 1e-6 or price <= 0 or not side:
                return

            # 2. Реализованный P&L фиксируется при закрытии позиции (включая закрытие по неттингу).
            # Используем снимок позиции из meta (на момент выставления заявки) ИЛИ текущее состояние позиции,
            # чтобы быстрый sync_positions() не затирал цену входа до расчета P&L.
            prev_pos_side = str(meta_dict.get('prev_pos_side') or '').lower()
            prev_qty = float(meta_dict.get('prev_qty') or 0.0)
            prev_avg_price = float(meta_dict.get('prev_avg_price') or 0.0)

            pl = 0.0
            is_closing = False
            closing_qty = 0.0
            entry_avg = 0.0

            bot_trade_mode = str(getattr(self, 'trade_mode', 'both') or 'both').strip().lower()

            if side == '1' and bot_trade_mode != 'long':
                if prev_pos_side == 'short' and prev_avg_price > 0:
                    rem_to_close = max(0.0, prev_qty - already_pl_qty) if prev_qty > 0 else quantity
                    closing_qty = min(quantity, rem_to_close) if prev_qty > 0 else quantity
                    entry_avg = prev_avg_price
                    pl = self._calculate_raw_trade_pl(side, closing_qty, entry_avg, price) - commission
                    is_closing = closing_qty > 1e-6
                elif self.short_position_open and self.short_average_price > 0:
                    closing_qty = min(quantity, self.short_quantity) if self.short_quantity > 0 else quantity
                    entry_avg = self.short_average_price
                    pl = self._calculate_raw_trade_pl(side, closing_qty, entry_avg, price) - commission
                    is_closing = closing_qty > 1e-6
            elif side == '2' and bot_trade_mode != 'short':
                if prev_pos_side == 'long' and prev_avg_price > 0:
                    rem_to_close = max(0.0, prev_qty - already_pl_qty) if prev_qty > 0 else quantity
                    closing_qty = min(quantity, rem_to_close) if prev_qty > 0 else quantity
                    entry_avg = prev_avg_price
                    pl = self._calculate_raw_trade_pl(side, closing_qty, entry_avg, price) - commission
                    is_closing = closing_qty > 1e-6
                elif self.position_open and self.average_price > 0:
                    closing_qty = min(quantity, self.current_quantity) if self.current_quantity > 0 else quantity
                    entry_avg = self.average_price
                    pl = self._calculate_raw_trade_pl(side, closing_qty, entry_avg, price) - commission
                    is_closing = closing_qty > 1e-6

            if is_closing:
                new_applied_qty = already_pl_qty + closing_qty
                new_applied_comm = already_pl_comm + commission
                with self.ws_orders_lock:
                    if client_order_id:
                        self._order_pl_applied_qty[client_order_id] = new_applied_qty
                        self._order_pl_applied_comm[client_order_id] = new_applied_comm
                    if order_id:
                        self._order_pl_applied_qty[order_id] = new_applied_qty
                        self._order_pl_applied_comm[order_id] = new_applied_comm
                    if isinstance(meta, dict):
                        meta['pl_applied_qty'] = new_applied_qty
                        meta['pl_applied_comm'] = new_applied_comm
                    if isinstance(meta_dict, dict):
                        meta_dict['pl_applied_qty'] = new_applied_qty
                        meta_dict['pl_applied_comm'] = new_applied_comm

                self.realized_pl += pl
                self.daily_realized_pl += pl

                # Проверяем, есть ли уже запись по этому закрывающему ордеру в execution_history (при исполнении несколькими частями)
                matched_hist = None
                for entry in reversed(self.execution_history):
                    e_oid = str(entry.get('order_id') or '').strip()
                    if e_oid and ((order_id and e_oid == order_id) or (client_order_id and e_oid == client_order_id)):
                        matched_hist = entry
                        break

                is_additional_fill = matched_hist is not None
                if matched_hist is not None:
                    old_q = float(matched_hist.get('quantity', 0.0) or 0.0)
                    old_p = float(matched_hist.get('price', 0.0) or 0.0)
                    old_pl = float(matched_hist.get('pl', 0.0) or 0.0)
                    old_comm = float(matched_hist.get('commission', 0.0) or 0.0)
                    total_q = old_q + closing_qty
                    avg_exit_p = ((old_q * old_p) + (closing_qty * price)) / total_q if total_q > 0 else price
                    total_order_pl = old_pl + pl
                    matched_hist['timestamp'] = datetime.now(timezone.utc).isoformat()
                    matched_hist['quantity'] = total_q
                    matched_hist['price'] = round(avg_exit_p, 6)
                    matched_hist['pl'] = round(total_order_pl, 4)
                    matched_hist['commission'] = round(old_comm + commission, 4)
                    matched_entry_p = float(matched_hist.get('entry_price') or entry_avg or avg_exit_p)
                    matched_cap = self._compute_position_invested(
                        total_q,
                        matched_entry_p,
                        side=('short' if side == '1' else 'long'),
                    )
                    if matched_cap > 0:
                        matched_hist['capital'] = round(matched_cap, 2)
                else:
                    trade_cap = self._compute_position_invested(
                        closing_qty,
                        entry_avg,
                        side=('short' if side == '1' else 'long'),
                    )
                    self.execution_history.append({
                        'timestamp': datetime.now(timezone.utc).isoformat(),
                        'order_id': order_id or client_order_id,
                        'side': side,
                        'quantity': closing_qty,
                        'entry_price': entry_avg,
                        'price': price,
                        'capital': round(trade_cap, 2),
                        'pl': round(pl, 4),
                        'commission': commission
                    })
                    self.trades_count = max(int(getattr(self, 'trades_count', 0) or 0) + 1, len(self.execution_history))

                self.check_daily_loss_limit()
                self._save_realized_pl_state()
                self._save_daily_loss_state()
                if hasattr(self, 'save_state'):
                    try:
                        self.save_state()
                    except Exception:
                        pass

                scale = getattr(self, 'price_scale', 3) or 3
                p_unit = self._get_price_unit()
                if is_additional_fill and matched_hist is not None:
                    logger.info(
                        f"💰 [P&L] Доисполнение сделки закрытия {self.ticker}: {pl:+.2f} ₽ "
                        f"(+{closing_qty:.0f} шт. по {price:.{scale}f} {p_unit}; всего по ордеру {matched_hist['quantity']:.0f} шт., "
                        f"сделка: {matched_hist['pl']:+.2f} ₽). Итоговый P&L: {self.realized_pl:+.2f} ₽ | Сделок: {self.trades_count}"
                    )
                else:
                    logger.info(
                        f"💰 [P&L] Зафиксирована сделка закрытия {self.ticker}: {pl:+.2f} ₽ "
                        f"({closing_qty:.0f} шт., вход {entry_avg:.{scale}f} {p_unit} -> выход {price:.{scale}f} {p_unit}). "
                        f"Итоговый P&L: {self.realized_pl:+.2f} ₽ | Сделок: {self.trades_count}"
                    )

                bot_id_val = getattr(self, 'bot_id', self.ticker)
                bot_name_val = getattr(self, 'name', self.ticker)
                broker_val = getattr(self, 'broker_name', 'БКС')

                if pl > 0:
                    emit_trading_event(
                        bot_id=bot_id_val,
                        user_id=getattr(self, 'user_id', None),
                        category="take_profit",
                        severity="success",
                        title=f"🎯 {bot_name_val}: Фиксация прибыли",
                        message=f"Закрытие позиции {self.ticker}: профит +{pl:.2f} ₽ (объём {closing_qty:.0f} шт. по {price:.{scale}f} {p_unit}). Итоговый накопленный P&L: {self.realized_pl:.2f} ₽.",
                        ticker=self.ticker,
                        bot_name=bot_name_val,
                        broker=broker_val,
                        details={
                            "price": price,
                            "quantity": closing_qty,
                            "profitRub": pl,
                            "tradeType": "take_profit"
                        }
                    )
                else:
                    emit_trading_event(
                        bot_id=bot_id_val,
                        user_id=getattr(self, 'user_id', None),
                        category="trades",
                        severity="info",
                        title=f"📤 {bot_name_val}: Закрытие позиции",
                        message=f"Закрытие позиции {self.ticker}: результат {pl:.2f} ₽ (объём {closing_qty:.0f} шт. по {price:.{scale}f} {p_unit}). Накопленный P&L: {self.realized_pl:.2f} ₽.",
                        ticker=self.ticker,
                        bot_name=bot_name_val,
                        broker=broker_val,
                        details={
                            "price": price,
                            "quantity": closing_qty,
                            "profitRub": pl,
                            "tradeType": "sell"
                        }
                    )
            elif commission > 0:
                # Учет брокерской комиссии при открытии/наборе позиции, чтобы P&L робота совпадал с реальным счетом
                new_applied_qty = already_pl_qty + quantity
                new_applied_comm = already_pl_comm + commission
                with self.ws_orders_lock:
                    if client_order_id:
                        self._order_pl_applied_qty[client_order_id] = new_applied_qty
                        self._order_pl_applied_comm[client_order_id] = new_applied_comm
                    if order_id:
                        self._order_pl_applied_qty[order_id] = new_applied_qty
                        self._order_pl_applied_comm[order_id] = new_applied_comm
                    if isinstance(meta, dict):
                        meta['pl_applied_qty'] = new_applied_qty
                        meta['pl_applied_comm'] = new_applied_comm
                    if isinstance(meta_dict, dict):
                        meta_dict['pl_applied_qty'] = new_applied_qty
                        meta_dict['pl_applied_comm'] = new_applied_comm
                self.realized_pl -= commission
                self.daily_realized_pl -= commission
                self.check_daily_loss_limit()
                self._save_realized_pl_state()
                self._save_daily_loss_state()
                if hasattr(self, 'save_state'):
                    try:
                        self.save_state()
                    except Exception:
                        pass
        except Exception as e:
            logger.debug(f"Ошибка расчёта P&L: {e}")

    def _load_daily_loss_state(self):
        try:
            if os.path.exists(self.daily_loss_limit_file):
                with open(self.daily_loss_limit_file, 'r') as f:
                    d = json.load(f)
                self.daily_loss_exceeded = d.get('daily_loss_exceeded', False)
                self.daily_loss_date = d.get('daily_loss_date')
                self.daily_realized_pl = d.get('daily_realized_pl', 0.0)
        except Exception:
            pass

    def _save_daily_loss_state(self):
        if getattr(self, 'backtest_mode', False):
            return
        try:
            with open(self.daily_loss_limit_file, 'w') as f:
                json.dump({
                    'daily_loss_exceeded': self.daily_loss_exceeded,
                    'daily_loss_date': self.daily_loss_date,
                    'daily_realized_pl': self.daily_realized_pl
                }, f, indent=2)
        except Exception:
            pass

    def check_daily_loss_limit(self) -> Tuple[bool, float]:
        # Сброс суточного лимита перед утренней сессией MOEX (в 03:45 UTC / 06:45 МСК)
        now_utc = datetime.now(timezone.utc)
        trading_day = (now_utc - timedelta(hours=3, minutes=45)).strftime("%Y-%m-%d")
        if self.daily_loss_date != trading_day:
            self.daily_loss_exceeded = False
            self.daily_loss_date = trading_day
            self.daily_realized_pl = 0.0
            self._loss_limit_warned_key = None
            self._save_daily_loss_state()

        if self.daily_loss_limit is None or self.daily_loss_limit <= 0:
            if self.daily_loss_exceeded:
                self.daily_loss_exceeded = False
                self._loss_limit_warned_key = None
                self._save_daily_loss_state()
            return False, 0.0

        was_exceeded = bool(getattr(self, 'daily_loss_exceeded', False))
        current_loss = abs(min(0.0, self.daily_realized_pl))
        if current_loss >= self.daily_loss_limit:
            self.daily_loss_exceeded = True
            self._save_daily_loss_state()
            if not was_exceeded:
                logger.warning(
                    f"⛔ [RISK] Превышен суточный лимит потерь ({current_loss:.2f} ₽ / лимит: {self.daily_loss_limit:.2f} ₽). "
                    f"Новые открывающие сделки заблокированы до следующей торговой сессии (03:45 UTC)."
                )
                emit_trading_event(
                    bot_id=getattr(self, 'bot_id', self.ticker),
                    user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="error",
                    title=f"⛔ {getattr(self, 'name', self.ticker)}: Превышен суточный лимит потерь",
                    message=f"Текущий убыток дня составил {current_loss:.2f} ₽ (лимит: {self.daily_loss_limit:.2f} ₽). Новые сделки заблокированы до следующей торговой сессии.",
                    ticker=self.ticker,
                    bot_name=getattr(self, 'name', self.ticker),
                    broker=getattr(self, 'broker_name', 'БКС'),
                    details={
                        "currentLoss": current_loss,
                        "limit": self.daily_loss_limit
                    }
                )
            return True, current_loss

        if was_exceeded:
            self.daily_loss_exceeded = False
            self._loss_limit_warned_key = None
            self._save_daily_loss_state()
        return False, current_loss

    def set_daily_loss_limit(self, limit_rub: float):
        self.daily_loss_limit = max(0.0, float(limit_rub))
        self.check_daily_loss_limit()

    def _recalc_pnl_from_current_balance(self):
        total_equity = self._calculate_total_equity()
        if self.total_initial_equity is None and total_equity > 0:
            self.total_initial_equity = total_equity
            self._save_total_pnl_state()
        if self.total_initial_equity and self.total_initial_equity > 0:
            self.total_pnl_abs = total_equity - self.total_initial_equity
            self.total_pnl_pct = (self.total_pnl_abs / self.total_initial_equity) * 100

    @staticmethod
    def _normalize_settle_code(value: Any) -> Optional[str]:
        if value is None:
            return None
        raw = str(value).strip().upper().replace(" ", "").replace("_", "").replace("-", "").replace("+", "")
        if raw.startswith("TPLUS"):
            raw = "T" + raw[5:]
        if raw in ("Y", "T365"):
            return "T365"
        if raw.startswith("T") and raw[1:].isdigit():
            return raw
        return raw or 'T1'

    def _get_position_settle_code(self) -> Optional[str]:
        return self._normalize_settle_code(getattr(self, "settle_code", "T1")) or 'T1'

    @staticmethod
    def _extract_secondary_boards(item: Dict[str, Any]) -> List[str]:
        sb = item.get("secondaryBoards")
        if not sb:
            return []
        res = []
        if isinstance(sb, list):
            for entry in sb:
                if isinstance(entry, str):
                    s = entry.strip().upper()
                    if s:
                        res.append(s)
                elif isinstance(entry, dict):
                    val = entry.get("classCode") or entry.get("board") or entry.get("name") or entry.get("code") or entry.get("id") or ""
                    if val:
                        res.append(str(val).strip().upper())
        elif isinstance(sb, str) and sb.strip():
            parts = [p.strip().upper() for p in sb.replace(",", " ").split() if p.strip()]
            res.extend(parts)
        return res

    @staticmethod
    def _has_tqbr_board(item: Dict[str, Any]) -> bool:
        boards = item.get("boards")
        if isinstance(boards, list):
            for b in boards:
                if isinstance(b, dict):
                    cc = str(b.get("classCode") or "").strip().upper()
                    ex = str(b.get("exchange") or "").strip().upper()
                    if cc == "TQBR" and (not ex or "MOEX" in ex):
                        return True
                elif isinstance(b, str) and b.strip().upper() == "TQBR":
                    return True
        return False

    @staticmethod
    def _is_small_or_spb(val: str) -> bool:
        v = str(val or "").upper().strip()
        return any(term in v for term in ("SMALL", "SMAL", "SPB", "SPBEX", "СПБ"))

    @classmethod
    def _is_pure_moex(cls, val: str) -> bool:
        v = str(val or "").upper().strip()
        if cls._is_small_or_spb(v):
            return False
        return v in ("MOEX", "TQBR") or "MOEX" in v.split("_") or "MOEX" in v.split()

    def _select_moex_instrument(self, items: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        if not items:
            return None
        if len(items) == 1:
            return items[0]

        # 1. Главный приоритет: массив boards содержит {'classCode': 'TQBR', 'exchange': 'MOEX'}
        for it in items:
            if not isinstance(it, dict):
                continue
            if self._has_tqbr_board(it):
                return it

        # 2. Поиск по secondaryBoards: строго MOEX (без small moex и SPB)
        for it in items:
            if not isinstance(it, dict):
                continue
            boards = self._extract_secondary_boards(it)
            if boards:
                has_moex = any(self._is_pure_moex(b) for b in boards)
                has_small = any(self._is_small_or_spb(b) for b in boards)
                if has_moex and not has_small:
                    return it

        # 3. Поиск по classCode / board == TQBR или MOEX (без small/spb)
        for it in items:
            if not isinstance(it, dict):
                continue
            c_code = str(it.get("classCode") or "").upper().strip()
            board = str(it.get("board") or "").upper().strip()
            if (c_code == "TQBR" or self._is_pure_moex(board)) and not self._is_small_or_spb(c_code) and not self._is_small_or_spb(board):
                return it

        # 4. Отфильтровываем любые элементы со SMALL/SMAL или SPB
        valid_items = []
        for it in items:
            if not isinstance(it, dict):
                continue
            c_code = str(it.get("classCode") or "").upper().strip()
            board = str(it.get("board") or "").upper().strip()
            s_boards = self._extract_secondary_boards(it)
            b_list = it.get("boards") if isinstance(it.get("boards"), list) else []
            b_codes = [str(b.get("classCode") or b.get("exchange") or "") for b in b_list if isinstance(b, dict)]
            if (
                self._is_small_or_spb(c_code)
                or self._is_small_or_spb(board)
                or any(self._is_small_or_spb(b) for b in s_boards)
                or (b_codes and all(self._is_small_or_spb(bc) for bc in b_codes))
            ):
                continue
            valid_items.append(it)

        if valid_items:
            return valid_items[0]

        return items[0]

    def get_instrument_info(self, ticker: str, class_code: Optional[str] = None, force_refresh: bool = False) -> Optional[Dict]:
        ticker = str(ticker or "").strip().upper()
        if not ticker:
            return None
        target_cc = str(class_code or getattr(self, 'class_code', 'TQBR') or 'TQBR').strip().upper() or 'TQBR'
        if hasattr(self, 'adapter') and self.adapter:
            try:
                info = self.adapter.get_ticker_info(ticker, class_code=target_cc, force_refresh=force_refresh)
            except TypeError:
                try:
                    info = self.adapter.get_ticker_info(ticker, class_code=target_cc)
                except TypeError:
                    info = self.adapter.get_ticker_info(ticker)
            if info:
                resolved_cc = str(getattr(info, 'class_code', None) or target_cc).strip().upper()
                if is_futures_class_code(resolved_cc) or is_futures_class_code(target_cc):
                    lot = 1
                else:
                    lot = int(info.lot_size or 0)
                    if lot <= 0 and ticker in KNOWN_LOT_SIZES:
                        lot = KNOWN_LOT_SIZES[ticker]
                self.lot_size = max(1, lot)
                raw_ps = getattr(info, 'price_step', None)
                if is_futures_class_code(resolved_cc) or is_futures_class_code(target_cc):
                    self.price_step = float(raw_ps) if (raw_ps is not None and float(raw_ps) > 0) else None
                else:
                    self.price_step = float(raw_ps or 0.01)
                self.minimum_step = self.price_step
                self.is_can_short = bool(getattr(info, 'can_short', True))
                self.settle_code = self._normalize_settle_code(getattr(info, 'settle_code', None)) or "T1"
                if is_futures_class_code(resolved_cc):
                    self.class_code = resolved_cc
                self.step_price = getattr(info, 'step_price', None)
                self.initial_margin_buy = getattr(info, 'initial_margin_buy', None)
                self.initial_margin_sell = getattr(info, 'initial_margin_sell', None)
                self.expiration_date = getattr(info, 'expiration_date', None)
                self.basic_asset = getattr(info, 'basic_asset', None)
                scale = int(info.price_scale if info.price_scale is not None else -1)
                if scale < 0:
                    if not self.price_step:
                        scale = 0 if (is_futures_class_code(resolved_cc) or is_futures_class_code(target_cc)) else 2
                    elif self.price_step < 0.0001:
                        scale = 6
                    elif self.price_step < 0.001:
                        scale = 5
                    elif self.price_step < 0.01:
                        scale = 4
                    elif self.price_step < 0.1:
                        scale = 3
                    else:
                        scale = 2
                self.price_scale = scale
                return {
                    "ticker": ticker,
                    "classCode": resolved_cc,
                    "lotSize": self.lot_size,
                    "priceStep": self.price_step,
                    "minimumStep": self.minimum_step,
                    "stepPrice": self.step_price,
                    "initialMarginBuy": self.initial_margin_buy,
                    "initialMarginSell": self.initial_margin_sell,
                    "expirationDate": self.expiration_date,
                    "basicAsset": self.basic_asset,
                    "scale": self.price_scale,
                    "settleCode": self.settle_code,
                    "canShort": self.is_can_short,
                }
        if is_futures_class_code(target_cc):
            moex_spec = get_futures_spec_moex(ticker, force_refresh=force_refresh)
            if moex_spec:
                self.class_code = str(moex_spec.get("class_code") or target_cc).strip().upper()
                self.lot_size = 1
                raw_moex_ps = moex_spec.get("price_step")
                self.price_step = float(raw_moex_ps) if (raw_moex_ps is not None and float(raw_moex_ps) > 0) else None
                self.minimum_step = self.price_step
                self.price_scale = int(moex_spec.get("price_scale") if moex_spec.get("price_scale") is not None else 0)
                self.step_price = moex_spec.get("step_price")
                broker_id_norm = str(getattr(self, "broker_id", "bcs") or "bcs").strip().lower()
                is_real_broker = (
                    not getattr(self, "backtest_mode", False)
                    and broker_id_norm not in ("paper", "backtest", "")
                )
                if not is_real_broker:
                    self.initial_margin_buy = moex_spec.get("initial_margin_buy")
                    self.initial_margin_sell = moex_spec.get("initial_margin_sell")
                self.expiration_date = moex_spec.get("expiration_date")
                self.basic_asset = moex_spec.get("basic_asset")
                self.is_can_short = True
                self.settle_code = "T0"
                return {
                    "ticker": ticker,
                    "classCode": self.class_code,
                    "lotSize": self.lot_size,
                    "priceStep": self.price_step,
                    "minimumStep": self.minimum_step,
                    "stepPrice": self.step_price,
                    "initialMarginBuy": self.initial_margin_buy,
                    "initialMarginSell": self.initial_margin_sell,
                    "expirationDate": self.expiration_date,
                    "basicAsset": self.basic_asset,
                    "scale": self.price_scale,
                    "settleCode": self.settle_code,
                    "canShort": True,
                }
        if not self.ensure_valid_token():
            return None
        url = f"{self.base_url}/trade-api-information-service/api/v1/instruments/by-tickers"
        try:
            resp = self.session.post(url, headers={"Authorization": f"Bearer {self.access_token}"}, json={"tickers": [ticker]}, timeout=10)
            if resp.status_code == 200:
                data = resp.json()
                items = data if isinstance(data, list) else data.get("instruments", [])
                if items:
                    item = self._select_moex_instrument(items) or items[0]
                    if is_futures_class_code(target_cc):
                        lot = 1
                    else:
                        lot = int(item.get("lotSize") or 0)
                        if lot <= 0 and ticker in KNOWN_LOT_SIZES:
                            lot = KNOWN_LOT_SIZES[ticker]
                    self.lot_size = max(1, lot)
                    step = item.get("minimumStep") or item.get("priceStep")
                    raw_scale = item.get("scale")
                    if step:
                        self.minimum_step = float(step)
                        self.price_step = float(step)
                        if raw_scale is not None:
                            self.price_scale = int(raw_scale)
                        elif self.price_step < 0.0001:
                            self.price_scale = 6
                        elif self.price_step < 0.001:
                            self.price_scale = 5
                        elif self.price_step < 0.01:
                            self.price_scale = 4
                        elif self.price_step < 0.1:
                            self.price_scale = 3
                        else:
                            self.price_scale = 2
                    self.settle_code = self._normalize_settle_code(item.get("settleCode")) or "T1"
                    return {
                        "ticker": ticker,
                        "lotSize": self.lot_size,
                        "priceStep": self.price_step,
                        "minimumStep": self.minimum_step,
                        "scale": self.price_scale,
                        "settleCode": self.settle_code,
                    }
        except Exception:
            pass
        return None

    get_ticker_info = get_instrument_info

    def get_current_price(self, force_update: bool = False) -> Optional[float]:
        now = time_module.time()
        if getattr(self, 'backtest_mode', False) and hasattr(self, 'adapter') and self.adapter:
            cls_code = getattr(self, 'class_code', None)
            try:
                p = self.adapter.get_ticker_price(self.ticker, class_code=cls_code)
            except TypeError:
                p = self.adapter.get_ticker_price(self.ticker)
            if p and p > 0:
                self.cached_price = p
                self.last_price_fetch = now
                return p
            return self.cached_price

        # 1. Если цена уже получена из WebSocket/стрима и свежая, возвращаем её
        if self.cached_price is not None and not force_update:
            if hasattr(self, 'last_price_fetch') and (now - self.last_price_fetch) < 15:
                return self.cached_price

        # 2. Опрашиваем актуальную цену у адаптера брокера (Т-Банк, БКС, Финам и т.д.)
        if hasattr(self, 'adapter') and self.adapter:
            cls_code = getattr(self, 'class_code', None)
            try:
                p = self.adapter.get_ticker_price(self.ticker, class_code=cls_code)
            except TypeError:
                p = self.adapter.get_ticker_price(self.ticker)
            if p and p > 0:
                ok, reason = self._validate_market_price(p, source="adapter", max_deviation_pct=4.0)
                if ok:
                    self.cached_price = p
                    self.last_price_fetch = now
                    return p
                self._log_anomalous_price_rejected(p, "adapter", reason)

        # 3. REST БКС / стакан
        p = self._get_price_rest()
        if p and p > 0:
            ok, reason = self._validate_market_price(p, source="rest", max_deviation_pct=4.0)
            if ok:
                self.cached_price = p
                self.last_price_fetch = now
                return p
            self._log_anomalous_price_rejected(p, "rest", reason)

        if self.last_order_book and self.last_order_book.bids and self.last_order_book.asks:
            b_p = float(getattr(self.last_order_book.bids[0], 'price', 0.0) or 0.0)
            a_p = float(getattr(self.last_order_book.asks[0], 'price', 0.0) or 0.0)
            if b_p > 0 and a_p > 0 and a_p >= b_p and ((a_p - b_p) / b_p) <= 0.02:
                self.cached_price = (b_p + a_p) / 2
                self.last_price_fetch = now
                return self.cached_price

        # 4. Запасной fallback: последняя свеча из хранилища (только если адаптеры недоступны)
        if self.candles and len(self.candles) > 0:
            c_p = float(self.candles[-1].get('close', 0.0) or 0.0)
            if c_p > 0:
                self.cached_price = c_p
                self.last_price_fetch = now
                return c_p

        return self.cached_price

    def _get_price_rest(self) -> Optional[float]:
        if not self.ensure_valid_token() or not self.ticker:
            return None
        try:
            url = f"{self.base_url}/trade-api-market-data-connector/api/v1/orderbook"
            resp = self.session.get(url, headers={'Authorization': f'Bearer {self.access_token}'}, params={'classCode': self.class_code, 'ticker': self.ticker, 'depth': 1}, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                bids = data.get('bids', [])
                asks = data.get('asks', [])
                if bids or asks:
                    def _lvl_price(lvl):
                        if isinstance(lvl, dict):
                            return float(lvl.get('price') or lvl.get('p') or 0.0)
                        if isinstance(lvl, (list, tuple)) and len(lvl) > 0:
                            return float(lvl[0])
                        return 0.0
                    b_p = _lvl_price(bids[0]) if bids else 0.0
                    a_p = _lvl_price(asks[0]) if asks else 0.0
                    p = 0.0
                    if b_p > 0 and a_p > 0 and a_p >= b_p and ((a_p - b_p) / b_p) <= 0.02:
                        p = (b_p + a_p) / 2
                    if p > 0:
                        ok, reason = self._validate_market_price(p, source="rest", max_deviation_pct=4.0)
                        if not ok:
                            self._log_anomalous_price_rejected(p, "rest", reason)
                            return None
                        self.cached_price = p
                        self.last_price_fetch = time_module.time()
                        return p
        except Exception:
            pass
        return None

    def get_candles(self, ticker: Optional[str], interval_minutes: int, count: int) -> Optional[List[Dict]]:
        t = ticker or self.ticker
        if hasattr(self, 'adapter') and self.adapter:
            cls_code = getattr(self, 'class_code', None)
            try:
                bars = self.adapter.get_candles(t, interval_minutes=interval_minutes, count=count, class_code=cls_code)
            except TypeError:
                bars = self.adapter.get_candles(t, interval_minutes=interval_minutes, count=count)
            if bars:
                bars.sort(key=lambda x: str(x.get("time") or ""))
                return bars[-count:] if len(bars) > count else bars
            return None
        if not ticker or not self.ensure_valid_token():
            return None
        interval_map = {1: "M1", 5: "M5", 15: "M15", 30: "M30", 60: "H1", 240: "H4", 1440: "D", 10080: "W"}
        eff_interval = max(1, int(interval_minutes or 5))
        tf = interval_map.get(eff_interval, "M5")
        end_date = datetime.now(timezone.utc)
        if eff_interval >= 10080:
            count = min(max(1, int(count or 400)), 400)
            needed_calendar_days = max(180, min(2950, int(count * 7) + 45))
            max_chunk_span = timedelta(days=min(3000, needed_calendar_days))
        elif eff_interval >= 1440:
            count = max(1, int(count or 100))
            needed_calendar_days = max(90, int(count * 1.75) + 30)
            max_chunk_span = timedelta(minutes=eff_interval * 1200)
        else:
            count = max(1, int(count or 100))
            trading_hours_per_day = 9 if eff_interval >= 60 else 14
            needed_calendar_days = max(10, int((count * eff_interval) / (trading_hours_per_day * 60) * 1.9) + 10)
            max_chunk_span = timedelta(minutes=eff_interval * 1200)
        first_chunk_span = min(max_chunk_span, timedelta(days=needed_calendar_days))
        try:
            url = f"{self.base_url}/trade-api-market-data-connector/api/v1/candles-chart"
            by_time: Dict[str, Dict[str, Any]] = {}
            cur_end = end_date
            max_chunks = 14 if eff_interval < 10080 else 2
            empty_streak = 0
            for chunk_idx in range(max_chunks):
                span = first_chunk_span if chunk_idx == 0 else max_chunk_span
                win_start = cur_end - span
                cur_start = win_start
                had_err = False
                added = 0
                for _ in range(4):
                    start_iso = cur_start.strftime("%Y-%m-%dT%H:%M:%SZ")
                    end_iso = cur_end.strftime("%Y-%m-%dT%H:%M:%SZ")
                    params = {
                        'classCode': self.class_code, 'ticker': ticker,
                        'startDate': start_iso,
                        'endDate': end_iso,
                        'timeFrame': tf
                    }
                    resp = self.session.get(url, headers={'Authorization': f'Bearer {self.access_token}'}, params=params, timeout=15)
                    if resp.status_code != 200:
                        had_err = True
                        logger.warning(
                            f"⚠️ [BCSBaseBot] HTTP {resp.status_code} при загрузке свечей {ticker} "
                            f"({self.class_code}, {tf}, {start_iso}..{end_iso})"
                        )
                        break
                    bars = resp.json().get('bars', [])
                    if not bars:
                        break
                    for b in bars:
                        t_val = b.get('time')
                        if not t_val or is_empty_candle(b) or int(b.get('volume', 0) or 0) <= 0:
                            continue
                        k = str(t_val)
                        if k not in by_time:
                            added += 1
                        by_time[k] = {
                            'time': t_val, 'open': float(b.get('open', 0)),
                            'high': float(b.get('high', 0)), 'low': float(b.get('low', 0)),
                            'close': float(b.get('close', 0)), 'volume': int(b.get('volume', 0))
                        }
                    if len(bars) < 500:
                        break
                    last_time = bars[-1].get('time')
                    if not last_time:
                        break
                    try:
                        dt_last = datetime.fromisoformat(str(last_time).replace("Z", "+00:00"))
                        if dt_last.tzinfo is None:
                            dt_last = dt_last.replace(tzinfo=timezone.utc)
                        else:
                            dt_last = dt_last.astimezone(timezone.utc)
                        if dt_last >= cur_end - timedelta(minutes=eff_interval):
                            break
                        next_start = dt_last + timedelta(minutes=eff_interval)
                        if next_start <= cur_start:
                            break
                        cur_start = next_start
                    except Exception:
                        break
                if len(by_time) >= count:
                    break
                if had_err and added == 0:
                    break
                if added == 0:
                    empty_streak += 1
                    if empty_streak >= 3:
                        break
                else:
                    empty_streak = 0
                cur_end = win_start

            if by_time:
                res = sorted(by_time.values(), key=lambda x: str(x.get("time") or ""))
                return res[-count:] if len(res) > count else res
        except Exception as e:
            logger.error(f"Candles error: {e}")
        return None

    def adjust_quantity_to_lot(self, quantity: int) -> int:
        quantity = max(1, int(quantity or 1))
        lot_size = max(1, int(self.lot_size or 1))
        lots = max(1, quantity // lot_size)
        return lots * lot_size

    def adjust_price_to_step(self, price: float, side: Optional[str] = None) -> float:
        step = self.minimum_step or self.price_step or 0.01
        scale = getattr(self, 'price_scale', 2) or 2
        side_norm = str(side or '').strip().lower()
        try:
            step_dec = Decimal(str(step))
            val_dec = Decimal(str(price))
            # Для покупки округляем к верхней границе шага (Ask), для продажи — к нижней (Bid),
            # чтобы лимитная заявка от mid_price сразу забирала ликвидность в стакане, а не висела пассивно
            if side_norm in ('buy', 'long', '1'):
                rounding_mode = ROUND_CEILING
            elif side_norm in ('sell', 'short', '2'):
                rounding_mode = ROUND_FLOOR
            else:
                rounding_mode = ROUND_HALF_UP
            ticks = (val_dec / step_dec).quantize(Decimal('1'), rounding=rounding_mode)
            res = float(ticks * step_dec)
            return round(res, scale)
        except Exception:
            return round(round(float(price) / float(step)) * float(step), scale)

    EMERGENCY_PROTECTIVE_EXIT_REASONS = frozenset({
        "adverse_exit",
        "trailing_stop",
        "breakdown_cross",
        "expiration",
    })

    def _is_futures_maker_policy_active(self) -> bool:
        """
        Возвращает True, если для текущего робота действует политика Варианта 2 (FORTS):
        - Входы (open_long/open_short) и штатные выходы (indicator/breakeven/tema_flat_exit) — строго пассивно (Maker: BUY по Bid, SELL по Ask).
        - Защитные аварийные выходы (adverse_exit/trailing_stop/breakdown_cross/expiration) — агрессивно (Taker: SELL по Bid, BUY по Ask, со сдвигом на 1–2 шага при Order Chasing).
        """
        if getattr(self, 'backtest_mode', False):
            return False
        return (
            str(getattr(self, 'bot_type', '') or '').strip().lower() == 'futures'
            or is_futures_class_code(getattr(self, 'class_code', None))
        )

    def _is_emergency_protective_exit_reason(self, reason: Optional[str] = None) -> bool:
        """Определяет, относится ли причина закрытия к аварийным защитным выходам (агрессивное исполнение)."""
        r = str(reason or '').strip().lower()
        if not r:
            ctx = getattr(self, '_next_order_context', None)
            if isinstance(ctx, dict) and ctx.get('reason'):
                r = str(ctx.get('reason')).strip().lower()
        if not r:
            r = str(getattr(self, '_last_close_reason', '') or '').strip().lower()
        return r in self.EMERGENCY_PROTECTIVE_EXIT_REASONS

    def _refresh_orderbook_if_stale(self, max_age: float = 30.0) -> bool:
        """
        Если кэшированный стакан устарел (> max_age сек) или отсутствует, запрашивает свежие
        лучшие цены (best_bid, best_ask) у брокерского адаптера (или REST БКС) и обновляет кэш.
        """
        now = time_module.time()
        ob_age = now - float(getattr(self, 'order_book_update_time', 0.0) or 0.0)
        if (
            ob_age <= max_age
            and self.cached_bid
            and self.cached_ask
            and self.cached_bid > 0
            and self.cached_ask > 0
            and self.cached_ask >= self.cached_bid
        ):
            return True

        if getattr(self, 'backtest_mode', False) or not self.ticker:
            return False

        bid_ask: Optional[Tuple[float, float]] = None
        if hasattr(self, 'adapter') and self.adapter and hasattr(self.adapter, 'get_best_bid_ask'):
            try:
                try:
                    bid_ask = self.adapter.get_best_bid_ask(self.ticker, class_code=getattr(self, 'class_code', None))
                except TypeError:
                    bid_ask = self.adapter.get_best_bid_ask(self.ticker)
            except Exception as e:
                logger.debug(f"[{self.ticker}] Ошибка обновления стакана через адаптер: {e}")
        elif not (hasattr(self, 'adapter') and self.adapter) and self.ensure_valid_token():
            try:
                url = f"{self.base_url}/trade-api-market-data-connector/api/v1/orderbook"
                resp = self.session.get(
                    url,
                    headers={'Authorization': f'Bearer {self.access_token}'},
                    params={'classCode': self.class_code, 'ticker': self.ticker, 'depth': 1},
                    timeout=5,
                )
                if resp.status_code == 200:
                    data = resp.json()
                    bids = data.get('bids', [])
                    asks = data.get('asks', [])
                    def _lvl_p(lvl):
                        if isinstance(lvl, dict):
                            return float(lvl.get('price') or lvl.get('p') or 0.0)
                        if isinstance(lvl, (list, tuple)) and len(lvl) > 0:
                            return float(lvl[0])
                        return 0.0
                    b_p = _lvl_p(bids[0]) if bids else 0.0
                    a_p = _lvl_p(asks[0]) if asks else 0.0
                    if b_p > 0 and a_p > 0 and a_p >= b_p:
                        bid_ask = (b_p, a_p)
            except Exception:
                pass

        if bid_ask and len(bid_ask) == 2:
            b_val = float(bid_ask[0] or 0.0)
            a_val = float(bid_ask[1] or 0.0)
            if b_val > 0 and a_val > 0 and a_val >= b_val:
                mid = (b_val + a_val) / 2.0
                ok, reason = self._validate_market_price(mid, source="orderbook_refresh", max_deviation_pct=5.0)
                if not ok:
                    self._log_anomalous_price_rejected(mid, "orderbook_refresh", reason)
                    return False
                ts_now = time_module.time()
                self.cached_bid = b_val
                self.cached_ask = a_val
                self.cached_spread = max(0.0, a_val - b_val)
                self.order_book_update_time = ts_now
                if not self.cached_price or (ts_now - float(getattr(self, 'last_price_fetch', 0.0) or 0.0)) >= 15.0:
                    self.cached_price = mid
                    self.last_price_fetch = ts_now
                return True
        return False

    def get_execution_limit_price(
        self,
        side: str,
        explicit_limit_price: Optional[float] = None,
        passive: bool = False,
        aggressive_ticks: int = 0,
    ) -> Optional[float]:
        """
        Определяет оптимальную цену лимитной заявки с учетом стакана:
        - Если передана явная цена, округляет её по шагу цены (с учетом aggressive_ticks при агрессивном выходе).
        - Если кэш стакана устарел (> 30 сек), запрашивает свежий стакан у брокера.
        - Если passive=True (Maker-заявка для фьючерсов или пассивный набор крупной позиции > 100 000 ₽):
          строго берет лучший Bid для BUY и лучший Ask для SELL, никогда не перешагивая спред.
        - Если passive=False (агрессивная Marketable Limit):
          берет лучший Ask для BUY и лучший Bid для SELL; при aggressive_ticks > 0 (1–2 шага на
          перестановках защитного выхода) сдвигает цену на min(2, aggressive_ticks) шагов в сторону рынка.
        """
        side_norm = str(side or '').strip().lower()
        is_buy = side_norm in ('buy', 'long', '1')
        # Для пассивной заявки BUY округляем вниз ('sell'), для пассивной SELL — вверх ('buy')
        round_side = ('sell' if is_buy else 'buy') if passive else side
        step = float(self.minimum_step or self.price_step or 0.01)
        eff_ticks = 0 if passive else max(0, min(2, int(aggressive_ticks or 0)))

        if explicit_limit_price and explicit_limit_price > 0:
            adj_p = float(explicit_limit_price)
            if eff_ticks > 0:
                adj_p = (adj_p + eff_ticks * step) if is_buy else max(step, adj_p - eff_ticks * step)
            return self.adjust_price_to_step(adj_p, side=round_side)

        self._refresh_orderbook_if_stale(max_age=30.0)
        now = time_module.time()
        ob_age = now - float(getattr(self, 'order_book_update_time', 0.0) or 0.0)

        if ob_age <= 30.0 and self.cached_bid and self.cached_ask and self.cached_bid > 0 and self.cached_ask > 0 and self.cached_ask >= self.cached_bid:
            mid = (self.cached_bid + self.cached_ask) / 2.0
            spread_pct = ((self.cached_ask - self.cached_bid) / mid) * 100.0 if mid > 0 else 0.0
            if 0.0 <= spread_pct <= 2.0:
                if passive:
                    # Ставимся первыми в стакан с наилучшей ценой (Maker #1):
                    # при спреде >= 2 шагов улучшаем лучший Bid/Ask на 1 шаг (не перешагивая спред);
                    # при спреде 1 шаг — встаём на лучший Bid (BUY) / лучший Ask (SELL).
                    spread_val = float(self.cached_ask) - float(self.cached_bid)
                    if spread_val >= (2.0 * step - step * 0.25):
                        target_p = (float(self.cached_bid) + step) if is_buy else max(step, float(self.cached_ask) - step)
                    else:
                        target_p = float(self.cached_bid) if is_buy else float(self.cached_ask)
                else:
                    target_p = float(self.cached_ask) if is_buy else float(self.cached_bid)
                    if eff_ticks > 0:
                        target_p = (target_p + eff_ticks * step) if is_buy else max(step, target_p - eff_ticks * step)
                return self.adjust_price_to_step(target_p, side=round_side)

        raw_p = self.get_current_price()
        if not raw_p or raw_p <= 0:
            return None
        target_p = float(raw_p)
        if eff_ticks > 0:
            target_p = (target_p + eff_ticks * step) if is_buy else max(step, target_p - eff_ticks * step)
        return self.adjust_price_to_step(target_p, side=round_side)

    def _should_preserve_deferred_on_fill(self, meta: Optional[Dict[str, Any]]) -> bool:
        """
        Возвращает True, если при полном исполнении текущего ордера нужно сохранить deferred_order:
        - при закрытии позиции, если в очереди стоит разворот REVERSE_TO_LONG / REVERSE_TO_SHORT;
        - при исполнении 1-го агрессивного транша (до 100 000 ₽), если в очереди стоит 2-й пассивный транш PASSIVE_ACCUMULATION.
        """
        def_ord = getattr(self, 'deferred_order', None)
        if not isinstance(def_ord, dict):
            return False
        reason = str(def_ord.get('reason') or '')
        if meta and meta.get('is_closing') and reason in ('REVERSE_TO_LONG', 'REVERSE_TO_SHORT'):
            return True
        if reason == 'PASSIVE_ACCUMULATION' and not (meta and meta.get('passive_entry')):
            return True
        return False

    def _prepare_deferred_on_fill(self, meta: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        """
        Сбрасывает счетчик перестановок (_last_chase_count = 0) при полном исполнении ордера,
        изолирует счетчик для отложенного разворота REVERSE_TO_* и извлекает pending_reverse_order
        для восстановления после обнуления позиции.
        """
        self._last_chase_count = 0
        if self._should_preserve_deferred_on_fill(meta):
            def_ord = getattr(self, 'deferred_order', None)
            if isinstance(def_ord, dict) and def_ord.get('reason') in ('REVERSE_TO_LONG', 'REVERSE_TO_SHORT'):
                def_ord['chases_count'] = 0
            return None
        pending_rev = (
            (meta.get('pending_reverse_order') if isinstance(meta, dict) else None)
            or ((getattr(self, 'deferred_order', None) or {}).get('pending_reverse_order'))
        )
        self.clear_deferred_order()
        if isinstance(pending_rev, dict):
            cleaned = dict(pending_rev)
            cleaned['chases_count'] = 0
            return cleaned
        return None

    def _restore_pending_reverse_if_flat(self, meta: Optional[Dict[str, Any]], pending_rev: Optional[Dict[str, Any]]) -> None:
        """Восстанавливает отложенный разворот REVERSE_TO_* с обнуленным счетчиком после полного закрытия позиции."""
        if (
            isinstance(pending_rev, dict)
            and (meta or {}).get('is_closing')
            and not self.position_open
            and not self.short_position_open
        ):
            restored = dict(pending_rev)
            restored['chases_count'] = 0
            self.deferred_order = restored
            self._last_chase_count = 0

    @staticmethod
    def _is_session_or_clearing_error(err_msg: Optional[str]) -> bool:
        if not err_msg:
            return False
        lower = str(err_msg).lower()
        keywords = (
            "биржа закрыта",
            "вне торговой сессии",
            "сессия закрыта",
            "рынок закрыт",
            "не принимает заявки",
            "transaction not available",
            "market closed",
            "trading session closed",
            "код 2",
            "слишком поздно",
            "код 4",
            "аукцион",
            "auction",
            "клиринг",
            "clearing",
            "приостановлен",
            "код 8",
            "торги по этому финансовому инструменту сейчас не проводятся",
            "торги не проводятся",
            "сейчас не проводятся",
        )
        return any(k in lower for k in keywords)

    def _mark_order_cancelled_by_bot(self, oid: Optional[str], alt_oid: Optional[str] = None, meta: Optional[Dict[str, Any]] = None) -> None:
        with self._active_order_lock:
            if not hasattr(self, '_bot_cancelled_order_ids') or self._bot_cancelled_order_ids is None:
                self._bot_cancelled_order_ids = set()
            if oid:
                self._bot_cancelled_order_ids.add(str(oid).strip())
            if alt_oid:
                self._bot_cancelled_order_ids.add(str(alt_oid).strip())
            if isinstance(meta, dict):
                meta['cancelled_by_bot'] = True
                m_cid = meta.get('client_order_id')
                m_oid = meta.get('order_id')
                if m_cid:
                    self._bot_cancelled_order_ids.add(str(m_cid).strip())
                if m_oid:
                    self._bot_cancelled_order_ids.add(str(m_oid).strip())

    def _unmark_order_cancelled_by_bot(self, oid: Optional[str], alt_oid: Optional[str] = None, meta: Optional[Dict[str, Any]] = None) -> None:
        with self._active_order_lock:
            cset = getattr(self, '_bot_cancelled_order_ids', None)
            if isinstance(cset, set):
                if oid:
                    cset.discard(str(oid).strip())
                if alt_oid:
                    cset.discard(str(alt_oid).strip())
                if isinstance(meta, dict):
                    if meta.get('client_order_id'):
                        cset.discard(str(meta.get('client_order_id')).strip())
                    if meta.get('order_id'):
                        cset.discard(str(meta.get('order_id')).strip())
            if isinstance(meta, dict):
                meta['cancelled_by_bot'] = False

    def _is_order_cancelled_by_bot(self, oid: Optional[str] = None, alt_oid: Optional[str] = None, meta: Optional[Dict[str, Any]] = None) -> bool:
        if isinstance(meta, dict) and meta.get('cancelled_by_bot'):
            return True
        cset = getattr(self, '_bot_cancelled_order_ids', None) or set()
        for key in (
            oid,
            alt_oid,
            meta.get('client_order_id') if isinstance(meta, dict) else None,
            meta.get('order_id') if isinstance(meta, dict) else None,
        ):
            if key and str(key).strip() in cset:
                return True
        return False

    def _register_deferred_order(self, meta: Dict[str, Any], reason: str) -> None:
        """
        Сохраняет намерение на сделку («заявка вдогонку»), если ордер:
        - был снят биржей в связи с окончанием торговой сессии (SESSION_END_CANCELLED),
        - был отклонен из-за закрытия сессии / клиринга (SESSION_CLOSED),
        - частично исполнился и требует доисполнения остатка (PARTIAL_FILL_REMAINDER),
        - не исполнился по лимитной цене за отведенный таймаут и требует перестановки (LIMIT_CHASE_TIMEOUT).
        """
        if not meta:
            return
        now = time_module.time()
        prev_def = getattr(self, 'deferred_order', None) or {}
        is_reverse_reg = reason in ("REVERSE_TO_LONG", "REVERSE_TO_SHORT")
        sig_reason_early = str(
            meta.get('signal_reason')
            or meta.get('signal_kind')
            or prev_def.get('signal_reason')
            or prev_def.get('signal_kind')
            or ''
        ).strip().lower()
        is_emergency_close_fut = (
            bool(meta.get('is_closing', False))
            and self._is_futures_maker_policy_active()
            and sig_reason_early in self.EMERGENCY_PROTECTIVE_EXIT_REASONS
        )
        is_passive_entry = bool(
            meta.get('passive_entry', False)
            or reason == "PASSIVE_ACCUMULATION"
            or (is_reverse_reg and self._is_futures_maker_policy_active())
        ) and not is_emergency_close_fut
        is_aggressive_exit = bool(
            meta.get('aggressive_exit', False) or is_emergency_close_fut
        ) and not is_passive_entry
        if is_reverse_reg:
            # Изоляция счетчика Order Chasing при развороте: новая входная нога всегда начинает с 0
            chases = 0
            self._last_chase_count = 0
        elif reason in ("PARTIAL_FILL_REMAINDER", "PASSIVE_ACCUMULATION") and not meta.get('increment_chase'):
            chases = int(meta.get('chases_count') or 0)
            self._last_chase_count = chases
        else:
            chases = int(meta.get('chases_count') or prev_def.get('chases_count') or getattr(self, '_last_chase_count', 0) or 0)
        if reason == "LIMIT_CHASE_TIMEOUT" or (reason == "PASSIVE_ACCUMULATION" and meta.get('increment_chase')):
            # Безлимитное преследование цены: счётчик перестановок ведётся только для диагностики и никогда не сбрасывает заявку
            chases += 1
            self._last_chase_count = chases

        side_raw = str(meta.get('side') or 'buy').strip().lower()
        side_norm = 'buy' if side_raw in ('buy', 'long', '1') else 'sell'
        sig_price = float(
            meta.get('signal_price')
            or prev_def.get('signal_price')
            or meta.get('price')
            or self.cached_price
            or 0.0
        )
        orig_created = now if is_reverse_reg else float(prev_def.get('created_at') or meta.get('registered_at') or now)
        rem_qty = int(float(meta.get('remaining_quantity') or meta.get('quantity') or 0) or 0)

        self.deferred_order = {
            "side": side_norm,
            "is_short": bool(meta.get('is_short', False)),
            "is_closing": bool(meta.get('is_closing', False)),
            "passive_entry": is_passive_entry,
            "aggressive_exit": is_aggressive_exit,
            "signal_price": sig_price,
            "reason": reason,
            "created_at": orig_created,
            "updated_at": now,
            "chases_count": chases,
        }
        sig_reason = (
            meta.get('signal_reason')
            or meta.get('signal_kind')
            or prev_def.get('signal_reason')
            or prev_def.get('signal_kind')
        )
        sig_sources = (
            meta.get('signal_sources')
            if meta.get('signal_sources') is not None
            else prev_def.get('signal_sources')
        )
        if sig_reason:
            self.deferred_order["signal_reason"] = str(sig_reason)
            self.deferred_order["signal_kind"] = str(sig_reason)
        if sig_sources:
            self.deferred_order["signal_sources"] = [str(s) for s in sig_sources if s]
        if rem_qty > 0:
            self.deferred_order["quantity"] = rem_qty
        # Если закрывающая заявка (например, PARTIAL_FILL_REMAINDER или LIMIT_CHASE_TIMEOUT)
        # временно вытеснила REVERSE_TO_LONG / REVERSE_TO_SHORT, сохраняем разворот внутри
        # pending_reverse_order, чтобы восстановить его сразу после полного закрытия остатка позиции
        pending_rev = meta.get("pending_reverse_order")
        if not isinstance(pending_rev, dict) and isinstance(prev_def, dict):
            if prev_def.get("reason") in ("REVERSE_TO_LONG", "REVERSE_TO_SHORT") and bool(meta.get("is_closing", False)):
                pending_rev = dict(prev_def)
            elif isinstance(prev_def.get("pending_reverse_order"), dict) and bool(meta.get("is_closing", False)):
                pending_rev = dict(prev_def["pending_reverse_order"])
        if isinstance(pending_rev, dict):
            pending_rev_clean = dict(pending_rev)
            pending_rev_clean["chases_count"] = 0
            self.deferred_order["pending_reverse_order"] = pending_rev_clean
        scale = getattr(self, 'price_scale', 4) or 4
        qty_note = f", остаток={rem_qty} шт." if (rem_qty > 0 and reason in ("PARTIAL_FILL_REMAINDER", "PASSIVE_ACCUMULATION")) else ""
        if is_passive_entry:
            mode_note = " [лучшая цена стакана / Maker #1]"
        elif is_aggressive_exit:
            mode_note = " [агрессивно Taker]"
        else:
            mode_note = ""
        logger.info(
            f"📌 [Заявка вдогонку] Сохранена отложенная заявка {side_norm.upper()} "
            f"({'SHORT' if self.deferred_order['is_short'] else ('CLOSE' if self.deferred_order['is_closing'] else 'LONG')}){mode_note} "
            f"по {self.ticker}: причина={reason}, цена сигнала={sig_price:.{scale}f} ₽{qty_note}, перестановка #{chases}"
        )
        if hasattr(self, 'save_state'):
            try:
                self.save_state()
            except Exception:
                pass

    def clear_deferred_order(self, reason: str = "") -> None:
        if getattr(self, 'deferred_order', None) is not None:
            if reason:
                logger.info(f"🧹 [Заявка вдогонку] Отложенная заявка по {self.ticker} сброшена: {reason}")
            self.deferred_order = None
            if hasattr(self, 'save_state'):
                try:
                    self.save_state()
                except Exception:
                    pass

    def _register_active_order(self, client_order_id: str, order_id: Optional[str] = None, meta: Optional[Dict] = None) -> None:
        with self._active_order_lock:
            if client_order_id not in self.active_orders:
                self.active_orders.append(client_order_id)
            if not hasattr(self, '_placed_order_ids') or self._placed_order_ids is None:
                self._placed_order_ids = set()
            self._placed_order_ids.add(str(client_order_id))
            if order_id:
                self._placed_order_ids.add(str(order_id))
            now_ts = time_module.time()
            self._order_creation_time[client_order_id] = now_ts
            m = dict(meta or {})
            if order_id:
                m['order_id'] = str(order_id)
            m['client_order_id'] = str(client_order_id)
            m['registered_at'] = now_ts
            m['status'] = OrderStatus.NEW
            m['applied_qty'] = float(m.get('applied_qty', 0.0) or 0.0)
            if 'prev_pos_side' not in m:
                if self.position_open and self.current_quantity > 0:
                    m['prev_pos_side'] = 'long'
                    m['prev_qty'] = float(self.current_quantity)
                    m['prev_avg_price'] = float(self.average_price)
                elif self.short_position_open and self.short_quantity > 0:
                    m['prev_pos_side'] = 'short'
                    m['prev_qty'] = float(self.short_quantity)
                    m['prev_avg_price'] = float(self.short_average_price)
                else:
                    m['prev_pos_side'] = 'flat'
                    m['prev_qty'] = 0.0
                    m['prev_avg_price'] = 0.0
            if getattr(self, '_last_chase_count', 0) > 0 and 'chases_count' not in m:
                m['chases_count'] = self._last_chase_count
            next_ctx = getattr(self, '_next_order_context', None)
            if isinstance(next_ctx, dict):
                if not m.get('signal_reason') and next_ctx.get('reason'):
                    m['signal_reason'] = next_ctx.get('reason')
                if 'signal_sources' not in m and next_ctx.get('sources') is not None:
                    m['signal_sources'] = list(next_ctx.get('sources') or [])
            self._active_order_meta[client_order_id] = m
            if not hasattr(self, '_order_meta_history') or self._order_meta_history is None:
                self._order_meta_history = {}
            self._order_meta_history[str(client_order_id)] = m
            if order_id:
                self._order_meta_history[str(order_id)] = m
            if len(self._order_meta_history) > 500:
                oldest_key = next(iter(self._order_meta_history))
                self._order_meta_history.pop(oldest_key, None)

    def _remove_active_order(self, client_order_id: str) -> None:
        with self._active_order_lock:
            if client_order_id in self.active_orders:
                self.active_orders.remove(client_order_id)
            meta = self._active_order_meta.pop(client_order_id, None)
            if meta and meta.get('order_id') in self.active_orders:
                self.active_orders.remove(meta['order_id'])
            self._order_creation_time.pop(client_order_id, None)

    def _sanitize_execution_price(
        self,
        reported_price: Any,
        meta: Optional[Dict] = None,
        source: str = "REST",
    ) -> float:
        """
        Защита от аномальных цен исполнения (например, когда брокерский REST/gRPC вернул
        стоимость фьючерса в рублях вместо пунктов котировки).
        """
        try:
            rep = float(reported_price or 0.0)
        except Exception:
            rep = 0.0
        ref = 0.0
        if isinstance(meta, dict):
            try:
                ref = float(meta.get('price') or 0.0)
            except Exception:
                ref = 0.0
        if ref <= 0.0:
            try:
                ref = float(getattr(self, 'cached_price', 0.0) or 0.0)
            except Exception:
                ref = 0.0
        if rep <= 0.0:
            return ref
        if ref <= 0.0:
            return rep

        ratio = rep / ref
        if 0.5 <= ratio <= 1.5:
            return rep

        is_fut = (
            is_futures_class_code(getattr(self, 'class_code', None))
            or str(getattr(self, 'bot_type', '') or '').lower() == 'futures'
        )
        if is_fut:
            ps = float(getattr(self, 'price_step', None) or getattr(self, 'minimum_step', None) or 0.0)
            sp = float(getattr(self, 'step_price', None) or 0.0)
            if ps > 0 and sp > 0:
                mult = sp / ps
                if abs(mult - 1.0) > 1e-6:
                    converted = rep / mult
                    if abs(converted - ref) / ref <= 0.15:
                        logger.warning(
                            f"⚠️ [Price Guard] Аномальная цена исполнения {rep:.4f} ({source}) для фьючерса {self.ticker} "
                            f"при ориентире {ref:.4f} пт. — пересчитана из валюты в пункты (/{mult:.4f} -> {converted:.4f} пт.)."
                        )
                        return converted

        logger.warning(
            f"⚠️ [Price Guard] Отклонена аномальная цена исполнения {rep:.4f} ({source}) для {self.ticker} "
            f"при ориентире {ref:.4f} (отклонение {ratio:.2f}x) — используем ориентир {ref:.4f}."
        )
        return ref

    _ORDERBOOK_CHASE_MIN_INTERVAL_SEC = 1.0
    _ORDERBOOK_CHASE_DWELL_TAKER_SEC = 2.0

    def _get_orderbook_top_of_book(self, max_age: float = 30.0) -> Tuple[Optional[float], float, Optional[float], float]:
        """Возвращает (best_bid, best_bid_qty, best_ask, best_ask_qty) из свежего стакана."""
        now = time_module.time()
        ob_ts = float(getattr(self, 'order_book_update_time', 0.0) or 0.0)
        if ob_ts <= 0 or (now - ob_ts) > max_age:
            return None, 0.0, None, 0.0
        ob = getattr(self, 'last_order_book', None)
        if ob is not None and getattr(ob, 'bids', None) and getattr(ob, 'asks', None):
            try:
                b0 = ob.bids[0]
                a0 = ob.asks[0]
                bp = float(getattr(b0, 'price', 0.0) or 0.0)
                bq = float(getattr(b0, 'quantity', 0.0) or 0.0)
                ap = float(getattr(a0, 'price', 0.0) or 0.0)
                aq = float(getattr(a0, 'quantity', 0.0) or 0.0)
                if bp > 0 and ap > 0 and ap >= bp:
                    return bp, bq, ap, aq
            except Exception:
                pass
        c_bid = float(getattr(self, 'cached_bid', 0.0) or 0.0)
        c_ask = float(getattr(self, 'cached_ask', 0.0) or 0.0)
        if c_bid > 0 and c_ask > 0 and c_ask >= c_bid:
            return c_bid, 0.0, c_ask, 0.0
        return None, 0.0, None, 0.0

    def _fast_reprice_active_order(
        self,
        oid: str,
        meta: Dict[str, Any],
        target_price: float,
        reason: str,
        mode: str = "maker_first",
        force_same_price: bool = False,
    ) -> bool:
        """
        Быстро переставляет активную лимитную заявку на новую лучшую цену стакана:
        1. Сначала пытается нативно изменить заявку на бирже (БКС update_order / Т-Банк replace_order)
           без снятия и без 5-секундной паузы цикла.
        2. При отсутствии нативного edit или отказе — мгновенный cancel + немедленный place_limit_order
           в том же вызове (и только при ошибке повторного выставления — перевод в deferred_order).
        Лимита числа перестановок нет; встроен антифлуд >= 1.0с на ордер.
        """
        if not oid or not isinstance(meta, dict):
            return False
        now = time_module.time()
        min_iv = float(getattr(self, '_ORDERBOOK_CHASE_MIN_INTERVAL_SEC', 1.0) or 1.0)
        last_rep_ts = float(meta.get('last_reprice_ts') or 0.0)
        if not force_same_price and last_rep_ts > 0 and (now - last_rep_ts) < min_iv:
            return False

        side = str(meta.get('side') or 'buy').strip().lower()
        is_buy = side in ('buy', 'long', '1')
        step = float(getattr(self, 'minimum_step', None) or getattr(self, 'price_step', None) or 0.01)
        if step <= 0:
            step = 0.01

        is_taker_mode = (mode == "taker_strike")
        round_side = side if is_taker_mode else ('sell' if is_buy else 'buy')
        adj_target = self.adjust_price_to_step(float(target_price), side=round_side)
        if not adj_target or adj_target <= 0:
            return False

        old_price = float(meta.get('price') or 0.0)
        if not force_same_price and old_price > 0 and abs(adj_target - old_price) < (step * 0.25):
            return False

        planka = self.get_orderbook_planka_state(side)
        if planka.get('blocked'):
            p_log_map = getattr(self, '_last_planka_log', None)
            if isinstance(p_log_map, dict):
                if now - float(p_log_map.get(str(oid), 0.0) or 0.0) >= 60.0:
                    p_log_map[str(oid)] = now
                    logger.info(
                        f"⏸️ [Планка] Заявка {oid} ({side.upper()}) оставлена без перестановки: {planka.get('reason')}"
                    )
            return False

        avail, _ = self.is_trading_available(self.ticker)
        if not avail:
            return False

        orig_qty = float(meta.get('quantity') or 0.0)
        applied_qty = float(meta.get('applied_qty') or 0.0)
        rem_qty = max(0, int(round(orig_qty - applied_qty)))
        if rem_qty <= 0:
            return False

        prev_chases = int(meta.get('chases_count') or getattr(self, '_last_chase_count', 0) or 0)
        new_chases = prev_chases + 1
        scale = int(getattr(self, 'price_scale', 4) or 4)
        mode_tag = "TAKER (удар в стакан)" if is_taker_mode else "MAKER #1 (лучшая цена)"
        meta['last_reprice_ts'] = now

        adapter = getattr(self, 'adapter', None)
        broker_id = str(getattr(self, 'broker_id', 'bcs') or 'bcs').strip().lower()
        alt_oid = meta.get('order_id')

        # --- Путь А: Нативное изменение заявки (БКС update_order / Т-Банк replace_order) ---
        native_res = None
        if adapter is not None:
            if broker_id == 'bcs' and hasattr(adapter, 'update_order'):
                try:
                    native_res = adapter.update_order(
                        order_id=str(alt_oid or oid),
                        quantity=rem_qty,
                        price=adj_target,
                        order_type=OrderType.LIMIT,
                        ticker=self.ticker,
                        client_order_id=oid,
                    )
                except Exception as e:
                    logger.debug(f"[OrderBook Chase] БКС update_order({oid}) ошибка: {e}")
                    native_res = None
            elif broker_id in ('tinkoff', 'tbank') and alt_oid and hasattr(adapter, 'replace_order'):
                try:
                    native_res = adapter.replace_order(
                        order_id=str(alt_oid),
                        quantity=rem_qty,
                        price=adj_target,
                        ticker=self.ticker,
                    )
                except Exception as e:
                    logger.debug(f"[OrderBook Chase] Т-Банк replace_order({alt_oid}) ошибка: {e}")
                    native_res = None

        if native_res is not None and getattr(native_res, 'success', False):
            new_cid = str(getattr(native_res, 'client_order_id', None) or oid)
            new_exchange_oid = str(getattr(native_res, 'order_id', None) or alt_oid or new_cid)
            with self._active_order_lock:
                if new_cid != oid:
                    self._mark_order_cancelled_by_bot(oid, alt_oid, meta=None)
                    if oid in self.active_orders:
                        idx = self.active_orders.index(oid)
                        self.active_orders[idx] = new_cid
                    elif new_cid not in self.active_orders:
                        self.active_orders.append(new_cid)
                    self._active_order_meta.pop(oid, None)
                    self._active_order_meta[new_cid] = meta
                    self._order_creation_time.pop(oid, None)
                    self._order_creation_time[new_cid] = now
                else:
                    self._order_creation_time[oid] = now
                meta['price'] = adj_target
                meta['order_id'] = new_exchange_oid
                meta['client_order_id'] = new_cid
                meta['chases_count'] = new_chases
                meta['last_reprice_ts'] = now
                meta['last_rest_status_ts'] = now
                if getattr(native_res, 'status', None):
                    meta['status'] = native_res.status
                if hasattr(self, '_placed_order_ids') and isinstance(self._placed_order_ids, set):
                    self._placed_order_ids.add(new_cid)
                    if new_exchange_oid:
                        self._placed_order_ids.add(new_exchange_oid)
            self._last_chase_count = new_chases
            logger.info(
                f"⚡ [OrderBook Chase #{new_chases}] Нативно переставлена заявка {side.upper()} {self.ticker} "
                f"({rem_qty} шт.): {old_price:.{scale}f} -> {adj_target:.{scale}f} [{mode_tag}, причина={reason}]"
            )
            if getattr(native_res, 'status', None) == OrderStatus.FILLED:
                exec_qty = float(getattr(native_res, 'executed_qty', 0.0) or rem_qty)
                exec_price = self._sanitize_execution_price(
                    getattr(native_res, 'avg_price', None) or adj_target,
                    meta=meta,
                    source="Native Reprice Fill",
                )
                side_code = '1' if is_buy else '2'
                self._update_realized_pl_from_execution(
                    {
                        'orderId': new_exchange_oid,
                        'clientOrderId': new_cid,
                        'ticker': self.ticker,
                        'side': side_code,
                        'executedQuantity': exec_qty + applied_qty,
                        'price': exec_price,
                        'commission': float(getattr(native_res, 'commission', 0.0) or 0.0),
                    },
                    _already_deduped=True,
                    meta=meta,
                )
                if exec_qty > 0:
                    self._apply_local_execution(side_code, exec_qty, exec_price, is_closing=bool(meta.get('is_closing', False)))
                    meta['applied_qty'] = applied_qty + exec_qty
                pending_rev = self._prepare_deferred_on_fill(meta)
                self._restore_pending_reverse_if_flat(meta, pending_rev)
                self._remove_active_order(new_cid)
                self.sync_positions(force_rest=True)
                self.update_balance()
            return True

        # --- Путь Б: Быстрый cancel + немедленный place_limit_order (без 5-секундного ожидания цикла) ---
        logger.info(
            f"🏃 [OrderBook Chase #{new_chases}] Перестановка заявки {side.upper()} {self.ticker} ({oid}): "
            f"{old_price:.{scale}f} -> {adj_target:.{scale}f} [{mode_tag}, причина={reason}]"
        )
        self._mark_order_cancelled_by_bot(oid, alt_oid, meta=meta)
        cancelled_ok = self.cancel_order(oid)

        if not cancelled_ok:
            # Проверяем, не исполнилась ли заявка перед отменой и не осталась ли она активной на бирже
            with self._active_order_lock:
                still_tracked = oid in self.active_orders
            if not still_tracked:
                # cancel_order уже обработал полное исполнение (FILLED) и удалил ордер
                return True
            still_on_exchange = False
            if adapter is not None:
                try:
                    post_st = adapter.get_order_status(alt_oid or oid, client_order_id=oid)
                    if post_st and post_st.status == OrderStatus.FILLED:
                        exec_price = self._sanitize_execution_price(post_st.avg_price, meta=meta, source="OrderBook Chase Fill")
                        exec_qty = float(post_st.executed_qty or meta.get('quantity') or 0.0)
                        already_app = float(meta.get('applied_qty', 0.0) or 0.0)
                        delta_q = max(0.0, exec_qty - already_app)
                        side_code = '1' if is_buy else '2'
                        self._update_realized_pl_from_execution(
                            {
                                'orderId': post_st.order_id or alt_oid or oid,
                                'clientOrderId': post_st.client_order_id or oid,
                                'ticker': self.ticker,
                                'side': side_code,
                                'executedQuantity': exec_qty,
                                'price': exec_price,
                                'commission': float(getattr(post_st, 'commission', 0.0) or 0.0),
                            },
                            _already_deduped=True,
                            meta=meta,
                        )
                        if delta_q > 0:
                            self._apply_local_execution(side_code, delta_q, exec_price, is_closing=bool(meta.get('is_closing', False)))
                            meta['applied_qty'] = exec_qty
                        pending_rev = self._prepare_deferred_on_fill(meta)
                        self._restore_pending_reverse_if_flat(meta, pending_rev)
                        self._remove_active_order(oid)
                        self.sync_positions(force_rest=True)
                        self.update_balance()
                        return True
                    active_b_orders = adapter.get_active_orders(self.ticker)
                    b_ids = {str(o.order_id) for o in active_b_orders} | {str(o.client_order_id) for o in active_b_orders}
                    if oid in b_ids or (alt_oid and str(alt_oid) in b_ids):
                        still_on_exchange = True
                except Exception:
                    pass
            if still_on_exchange:
                self._unmark_order_cancelled_by_bot(oid, alt_oid, meta=meta)
                logger.warning(
                    f"⚠️ [OrderBook Chase] Заявка {oid} всё ещё активна на бирже — дубль не выставляется."
                )
                return False

        # Вычисляем фактический остаток после отмены (с учётом возможного частичного исполнения в cancel_order)
        new_rem_qty = max(0, int(round(float(meta.get('quantity') or 0.0) - float(meta.get('applied_qty') or 0.0))))
        chase_meta = dict(meta)
        chase_meta['remaining_quantity'] = new_rem_qty
        chase_meta['chases_count'] = prev_chases
        orig_passive = bool(meta.get('passive_entry', False))
        orig_aggr = bool(meta.get('aggressive_exit', False)) and not orig_passive
        is_short_flag = bool(meta.get('is_short', False))
        is_closing_flag = bool(meta.get('is_closing', False))

        self._remove_active_order(oid)
        if new_rem_qty <= 0:
            self.sync_positions()
            return True

        new_oid = None
        if hasattr(self, 'place_limit_order') and callable(self.place_limit_order):
            try:
                new_oid = self.place_limit_order(
                    side,
                    new_rem_qty,
                    adj_target,
                    is_short=is_short_flag,
                    is_closing=is_closing_flag,
                    passive_entry=orig_passive,
                    aggressive_exit=orig_aggr,
                )
            except Exception as e:
                logger.warning(f"⚠️ [OrderBook Chase] Ошибка немедленной перестановки {self.ticker}: {e}")
                new_oid = None

        if new_oid:
            with self._active_order_lock:
                new_meta = self._active_order_meta.get(new_oid)
                if isinstance(new_meta, dict):
                    new_meta['chases_count'] = new_chases
                    new_meta['last_reprice_ts'] = now
                    for k in ('signal_price', 'signal_reason', 'signal_kind', 'signal_sources', 'pending_reverse_order'):
                        if k in meta and meta[k] is not None:
                            new_meta[k] = meta[k]
            self._last_chase_count = new_chases
            return True

        # Если мгновенно перевыставить не удалось — сохраняем в безлимитную очередь вдогонку
        if orig_passive and not is_closing_flag and not self._is_futures_maker_policy_active():
            chase_meta['increment_chase'] = True
            chase_reason = "PASSIVE_ACCUMULATION"
        else:
            chase_reason = "LIMIT_CHASE_TIMEOUT"
        self._register_deferred_order(chase_meta, reason=chase_reason)
        self.sync_positions()
        return True

    def _maybe_chase_active_order_by_orderbook(self, oid: str, meta: Dict[str, Any], now: float) -> bool:
        """
        Проверяет, является ли активная лимитная заявка первой в стакане.
        Если заявку перебили или впереди чужой объём — немедленно переставляет её на лучшую цену
        (или бьёт в встречный край стакана как Taker на 1-тиковом спреде).
        """
        if getattr(self, 'backtest_mode', False):
            return False
        if not oid or not isinstance(meta, dict) or meta.get('in_flight'):
            return False

        my_price = float(meta.get('price') or 0.0)
        if my_price <= 0:
            return False

        best_bid, best_bid_qty, best_ask, best_ask_qty = self._get_orderbook_top_of_book(max_age=30.0)
        if not best_bid or not best_ask:
            return False

        step = float(getattr(self, 'minimum_step', None) or getattr(self, 'price_step', None) or 0.01)
        if step <= 0:
            step = 0.01

        created_at = float(self._order_creation_time.get(oid, now) or now)
        order_age = max(0.0, now - created_at)
        rem_qty = max(0.0, float(meta.get('quantity') or 0.0) - float(meta.get('applied_qty') or 0.0))
        if rem_qty <= 0:
            return False

        plan = compute_orderbook_chase_plan(
            side=str(meta.get('side') or 'buy'),
            my_price=my_price,
            my_rem_qty=rem_qty,
            best_bid=best_bid,
            best_bid_qty=best_bid_qty,
            best_ask=best_ask,
            best_ask_qty=best_ask_qty,
            step=step,
            order_age_sec=order_age,
            dwell_taker_sec=float(getattr(self, '_ORDERBOOK_CHASE_DWELL_TAKER_SEC', 2.0) or 2.0),
            allow_taker_on_min_spread=True,
            aggressive_exit=bool(meta.get('aggressive_exit', False)) and not bool(meta.get('passive_entry', False)),
            chase_count=int(meta.get('chases_count') or 0),
        )
        if plan.get('action') != 'reprice' or not plan.get('target_price'):
            return False

        return self._fast_reprice_active_order(
            oid,
            meta,
            float(plan['target_price']),
            reason=str(plan.get('reason') or 'orderbook_chase'),
            mode=str(plan.get('mode') or 'maker_first'),
        )

    def reconcile_active_orders(self, force: bool = False) -> None:
        """
        Фоновая двухфазная сверка (Reconciliation) активных ордеров по REST и живое удержание первенства в стакане:
        1. Проверяет первенство активных лимитных заявок в стакане (OrderBook Chase) с мгновенной перестановкой.
        2. Запрашивает статус через adapter.get_order_status(id) / adapter.get_active_orders().
        3. Защита от race condition: терминальный статус (FILLED, CANCELLED, REJECTED) монотонен
           и не может быть перезаписан промежуточным.
        4. При устаревшем/недоступном стакане > 90 сек выполняет страховочную перестановку без лимита попыток.
        5. При снятии заявки биржей в конце сессии (CANCELLED) сохраняет отложенную заявку (deferred_order)
           для автоматического исполнения на следующей сессии при сохранении тренда.
        """
        with self._active_order_lock:
            current_orders = list(self.active_orders)
        if not current_orders:
            return

        now = time_module.time()
        for oid in current_orders:
            created_at = self._order_creation_time.get(oid, now)
            meta = self._active_order_meta.get(oid, {})
            if meta.get('in_flight'):
                continue

            # Если до первого планового REST-опроса (< 2с) живой стакан уже показал, что нашу лимитную заявку
            # перебили, переставляем её немедленно (с антифлуд-паузой >= 1.0с внутри _fast_reprice_active_order)
            is_chased_limit = bool(
                self.order_type == "limit" or meta.get('passive_entry') or meta.get('aggressive_exit')
            )
            if not force and not getattr(self, 'backtest_mode', False) and (now - created_at < 2.0):
                if is_chased_limit:
                    self._maybe_chase_active_order_by_orderbook(oid, meta, now)
                continue

            # Ограничиваем частоту REST-опросов статуса до 1 раза в 2с, если не force/backtest,
            # при этом проверку первенства в стакане выполняем на каждом быстром тике (0.5с / по WS-событию)!
            last_rest_ts = float(meta.get('last_rest_status_ts') or 0.0)
            if not force and not getattr(self, 'backtest_mode', False) and (now - last_rest_ts) < 2.0:
                if is_chased_limit:
                    self._maybe_chase_active_order_by_orderbook(oid, meta, now)
                continue
            meta['last_rest_status_ts'] = now

            # Проверяем статус через брокерский адаптер
            res = None
            if hasattr(self, 'adapter') and self.adapter:
                alt_oid = meta.get('order_id')
                if getattr(self, 'broker_id', 'bcs') in ('tinkoff', 'tbank', 'finam') and alt_oid:
                    res = self.adapter.get_order_status(alt_oid, client_order_id=oid)
                    if not res and alt_oid != oid:
                        res = self.adapter.get_order_status(oid, client_order_id=alt_oid)
                else:
                    res = self.adapter.get_order_status(oid, client_order_id=alt_oid)
                    if not res and alt_oid and alt_oid != oid:
                        res = self.adapter.get_order_status(alt_oid, client_order_id=oid)
            
            if res:
                with self._active_order_lock:
                    prev_status = meta.get('status', OrderStatus.NEW)
                    # Монотонность терминального статуса: если уже терминален, не понижаем
                    if prev_status in (OrderStatus.FILLED, OrderStatus.CANCELLED, OrderStatus.REJECTED):
                        self._remove_active_order(oid)
                        continue

                    if res.status == OrderStatus.FILLED:
                        logger.info(f"✅ [Reconciliation] Ордер {oid} подтвержден как ИСПОЛНЕН (FILLED) через REST")
                        meta['status'] = OrderStatus.FILLED
                        if meta.get('is_short') and not meta.get('is_closing'):
                            self._short_reject_count = 0
                        pending_rev = self._prepare_deferred_on_fill(meta)
                        exec_price = self._sanitize_execution_price(res.avg_price, meta=meta, source="REST Reconciliation")
                        exec_qty = float(res.executed_qty or meta.get('quantity') or 0.0)
                        pos_tracker = getattr(self, '_order_pos_applied_qty', {}) or {}
                        already_applied = max(
                            float(meta.get('applied_qty', 0.0) or 0.0),
                            float(pos_tracker.get(oid, 0.0) or 0.0),
                            float(pos_tracker.get(str(res.order_id or ''), 0.0) or 0.0),
                            float(pos_tracker.get(str(res.client_order_id or ''), 0.0) or 0.0),
                        )
                        delta_qty = max(0.0, exec_qty - already_applied)
                        side_code = '1' if str(meta.get('side', '')).lower() in ('buy', 'long', '1') else '2'
                        self._update_realized_pl_from_execution(
                            {
                                'orderId': res.order_id or meta.get('order_id') or oid,
                                'clientOrderId': res.client_order_id or meta.get('client_order_id') or oid,
                                'ticker': self.ticker,
                                'side': side_code,
                                'executedQuantity': exec_qty,
                                'price': exec_price,
                                'commission': float(getattr(res, 'commission', 0.0) or 0.0),
                            },
                            _already_deduped=True,
                            meta=meta,
                        )
                        if delta_qty > 0:
                            self._apply_local_execution(side_code, delta_qty, exec_price, is_closing=bool(meta.get('is_closing', False)))
                            meta['applied_qty'] = exec_qty
                            if hasattr(self, '_order_pos_applied_qty'):
                                self._order_pos_applied_qty[oid] = exec_qty
                                if res.order_id:
                                    self._order_pos_applied_qty[str(res.order_id)] = exec_qty
                                if res.client_order_id:
                                    self._order_pos_applied_qty[str(res.client_order_id)] = exec_qty
                        else:
                            # Даже если Execution WS уже учел объем ранее (delta_qty == 0),
                            # обновляем метку времени локальной сделки и гарантируем консистентность позиции
                            self._last_local_fill_ts = time_module.time()
                            with self._position_lock:
                                if meta.get('is_closing'):
                                    prev_q = float(meta.get('prev_qty') or 0.0)
                                    if side_code == '1' and self.short_position_open and exec_qty >= max(1.0, prev_q) - 1e-6:
                                        self.short_quantity = 0.0
                                        self.short_position_open = False
                                        self.short_average_price = 0.0
                                        self.short_invested = 0.0
                                    elif side_code == '2' and self.position_open and exec_qty >= max(1.0, prev_q) - 1e-6:
                                        self.current_quantity = 0.0
                                        self.position_open = False
                                        self.average_price = 0.0
                                        self.current_invested = 0.0
                                elif exec_qty > 0 and not self.position_open and not self.short_position_open:
                                    # Если открывающий ордер исполнен, но локальная позиция была сброшена устаревшим WS-пакетом
                                    if side_code == '1':
                                        self.current_quantity = exec_qty
                                        self.position_open = True
                                        self.average_price = exec_price if exec_price > 0 else (self.cached_price or 0.0)
                                        self.current_invested = self._compute_position_invested(self.current_quantity, self.average_price, side='long')
                                    elif side_code == '2' and meta.get('is_short'):
                                        self.short_quantity = exec_qty
                                        self.short_position_open = True
                                        self.short_average_price = exec_price if exec_price > 0 else (self.cached_price or 0.0)
                                        self.short_invested = self._compute_position_invested(self.short_quantity, self.short_average_price, side='short')
                        self._restore_pending_reverse_if_flat(meta, pending_rev)
                        self._remove_active_order(oid)
                        self.sync_positions(force_rest=True)
                        self.update_balance()
                    elif res.status in (OrderStatus.CANCELLED, OrderStatus.REJECTED):
                        err_text = f" ({res.error_message})" if res.error_message else ""
                        logger.info(f"🚫 [Reconciliation] Ордер {oid} завершен со статусом {res.status.value}{err_text} через REST")
                        meta['status'] = res.status
                        is_session_err = self._is_session_or_clearing_error(res.error_message)

                        # Если до отмены часть ордера успела исполниться — учитываем P&L и списываем/зачисляем дельту в локальную позицию
                        exec_qty_before_cancel = float(res.executed_qty or 0.0)
                        if exec_qty_before_cancel > 0:
                            already_applied = float(meta.get('applied_qty', 0.0) or 0.0)
                            delta_qty = max(0.0, exec_qty_before_cancel - already_applied)
                            exec_price = float(res.avg_price or meta.get('price') or self.cached_price or 0.0)
                            side_code = '1' if str(meta.get('side', '')).lower() in ('buy', 'long', '1') else '2'
                            self._update_realized_pl_from_execution(
                                {
                                    'orderId': res.order_id or meta.get('order_id') or oid,
                                    'clientOrderId': res.client_order_id or meta.get('client_order_id') or oid,
                                    'ticker': self.ticker,
                                    'side': side_code,
                                    'executedQuantity': exec_qty_before_cancel,
                                    'price': exec_price,
                                    'commission': float(getattr(res, 'commission', 0.0) or 0.0),
                                },
                                _already_deduped=True,
                                meta=meta,
                            )
                            if delta_qty > 0:
                                self._apply_local_execution(side_code, delta_qty, exec_price, is_closing=bool(meta.get('is_closing', False)))
                                meta['applied_qty'] = exec_qty_before_cancel
                            orig_qty = float(meta.get('quantity', 0.0) or 0.0)
                            if orig_qty > exec_qty_before_cancel:
                                meta['quantity'] = max(0, int(orig_qty - exec_qty_before_cancel))

                        if res.status == OrderStatus.REJECTED:
                            self._handle_sync_order_reject(
                                str(meta.get('side') or 'buy'),
                                int(meta.get('quantity') or 0),
                                meta.get('price'),
                                bool(meta.get('is_short', False)),
                                bool(meta.get('is_closing', False)),
                                str(res.error_message or ''),
                                is_limit=(self.order_type == "limit"),
                            )
                        elif res.status == OrderStatus.CANCELLED:
                            if not self._is_order_cancelled_by_bot(oid, meta.get('order_id'), meta=meta):
                                logger.info(
                                    f"🔄 [Reconciliation] Заявка {oid} снята биржей (окончание торговой сессии / истечение срока). "
                                    f"Создана отложенная заявка вдогонку."
                                )
                                self._register_deferred_order(meta, reason="SESSION_END_CANCELLED")

                        self._remove_active_order(oid)
                        self.sync_positions()
                    elif res.status == OrderStatus.PARTIALLY_FILLED:
                        total_exec = float(res.executed_qty or 0.0)
                        pos_tracker = getattr(self, '_order_pos_applied_qty', {}) or {}
                        already_applied = max(
                            float(meta.get('applied_qty', 0.0) or 0.0),
                            float(pos_tracker.get(oid, 0.0) or 0.0),
                            float(pos_tracker.get(str(res.order_id or ''), 0.0) or 0.0),
                            float(pos_tracker.get(str(res.client_order_id or ''), 0.0) or 0.0),
                        )
                        delta_qty = max(0.0, total_exec - already_applied)
                        if delta_qty > 0:
                            exec_price = self._sanitize_execution_price(res.avg_price, meta=meta, source="REST Partial Fill")
                            side_code = '1' if str(meta.get('side', '')).lower() in ('buy', 'long', '1') else '2'
                            self._update_realized_pl_from_execution(
                                {
                                    'orderId': res.order_id or meta.get('order_id') or oid,
                                    'clientOrderId': res.client_order_id or meta.get('client_order_id') or oid,
                                    'ticker': self.ticker,
                                    'side': side_code,
                                    'executedQuantity': total_exec,
                                    'price': exec_price,
                                    'commission': float(getattr(res, 'commission', 0.0) or 0.0),
                                },
                                _already_deduped=True,
                                meta=meta,
                            )
                            self._apply_local_execution(side_code, delta_qty, exec_price, is_closing=bool(meta.get('is_closing', False)))
                            meta['applied_qty'] = total_exec
                            if hasattr(self, '_order_pos_applied_qty'):
                                self._order_pos_applied_qty[oid] = total_exec
                                if res.order_id:
                                    self._order_pos_applied_qty[str(res.order_id)] = total_exec
                                if res.client_order_id:
                                    self._order_pos_applied_qty[str(res.client_order_id)] = total_exec
                            logger.info(
                                f"📊 [Partial Fill] Зафиксировано частичное исполнение по ордеру {oid}: "
                                f"+{delta_qty:.0f} шт. (всего исполнено {total_exec:.0f} шт., "
                                f"остаток позиции LONG={self.current_quantity:.0f}, SHORT={self.short_quantity:.0f})."
                            )

                        partial_start = meta.get('partial_fill_at')
                        if not partial_start:
                            meta['partial_fill_at'] = now
                            meta['status'] = OrderStatus.PARTIALLY_FILLED
                            logger.info(f"⏳ [Reconciliation] Ордер {oid} частично исполнен (qty={res.executed_qty}). Ожидание доисполнения по стакану (таймаут 2 мин)...")
                            self.sync_positions()
                        else:
                            elapsed = now - partial_start
                            if elapsed >= 120.0:  # 2 минуты таймаут
                                planka = self.get_orderbook_planka_state(meta.get('side'))
                                if planka.get('blocked'):
                                    last_p_log = self._last_planka_log.get(str(oid), 0.0)
                                    if now - last_p_log >= 60.0:
                                        self._last_planka_log[str(oid)] = now
                                        logger.info(
                                            f"⏸️ [Планка] Частично исполненный ордер {oid} оставлен в стакане без снятия остатка: {planka.get('reason')}"
                                        )
                                    continue

                                logger.warning(f"⏱️ [Reconciliation] Таймаут частичного исполнения ордера {oid} ({elapsed:.0f} с). Отмена неисполненного остатка на бирже и подготовка доисполнения...")
                                orig_order_qty = float(meta.get('orig_quantity') or meta.get('quantity') or 0.0)
                                if orig_order_qty <= float(meta.get('applied_qty') or 0.0):
                                    orig_order_qty = max(orig_order_qty, float(res.executed_qty or 0.0))
                                self._mark_order_cancelled_by_bot(oid, res.order_id or meta.get('order_id'), meta=meta)
                                if float(res.executed_qty or 0.0) > 0:
                                    exec_price = self._sanitize_execution_price(res.avg_price, meta=meta, source="REST Partial Timeout")
                                    self._update_realized_pl_from_execution(
                                        {
                                            'orderId': res.order_id or meta.get('order_id') or oid,
                                            'clientOrderId': res.client_order_id or meta.get('client_order_id') or oid,
                                            'ticker': self.ticker,
                                            'side': '1' if str(meta.get('side', '')).lower() in ('buy', 'long', '1') else '2',
                                            'executedQuantity': float(res.executed_qty),
                                            'price': exec_price,
                                            'commission': float(getattr(res, 'commission', 0.0) or 0.0),
                                        },
                                        _already_deduped=True,
                                        meta=meta,
                                    )
                                cancel_ok = self.cancel_order(oid)
                                if not cancel_ok and oid in self.active_orders and hasattr(self, 'adapter') and self.adapter:
                                    try:
                                        alt_oid = meta.get('order_id')
                                        active_b_orders = self.adapter.get_active_orders(self.ticker)
                                        b_ids = {str(o.order_id) for o in active_b_orders} | {str(o.client_order_id) for o in active_b_orders}
                                        if oid in b_ids or (alt_oid and str(alt_oid) in b_ids):
                                            self._unmark_order_cancelled_by_bot(oid, alt_oid, meta=meta)
                                            logger.warning(
                                                f"⚠️ [Reconciliation] Отмена остатка ордера {oid} не подтверждена — ордер ещё активен на бирже. "
                                                f"Сохраняем отслеживание без дублирования заявки."
                                            )
                                            continue
                                    except Exception:
                                        pass
                                self._remove_active_order(oid)
                                final_exec_qty = float(meta.get('applied_qty') or res.executed_qty or 0.0)
                                rem_qty = max(0, int(round(orig_order_qty - final_exec_qty)))
                                self.sync_positions(force_rest=True)
                                self.update_balance()

                                # Доисполнение неисполненного остатка после таймаута частичного исполнения
                                if cancel_ok and rem_qty > 0:
                                    is_cl = bool(meta.get('is_closing', False))
                                    s_norm = str(meta.get('side') or '').lower()
                                    is_buy_side = s_norm in ('buy', 'long', '1')
                                    need_finish_close = is_cl and (
                                        (not is_buy_side and self.position_open and self.current_quantity > 0)
                                        or (is_buy_side and self.short_position_open and self.short_quantity > 0)
                                    )
                                    lot_sz = max(1, int(getattr(self, 'lot_size', 1) or 1))
                                    need_finish_entry = (not is_cl) and rem_qty >= lot_sz
                                    if need_finish_close or need_finish_entry:
                                        rem_meta = dict(meta)
                                        rem_meta['remaining_quantity'] = (
                                            int(self.current_quantity) if (need_finish_close and not is_buy_side)
                                            else (int(self.short_quantity) if (need_finish_close and is_buy_side) else rem_qty)
                                        )
                                        # Если при наборе позиции уже набрано >= 100 000 ₽, переводим добор в пассивный режим по спросу
                                        rem_reason = "PARTIAL_FILL_REMAINDER"
                                        if need_finish_entry:
                                            accum_rub = (
                                                self._compute_position_invested(
                                                    float(self.current_quantity or 0.0),
                                                    float(self.average_price or self.cached_price or 0.0),
                                                    side='long',
                                                )
                                                if is_buy_side
                                                else self._compute_position_invested(
                                                    float(self.short_quantity or 0.0),
                                                    float(self.short_average_price or self.cached_price or 0.0),
                                                    side='short',
                                                )
                                            )
                                            if meta.get('passive_entry') or accum_rub >= float(getattr(self, 'PASSIVE_ACCUMULATION_THRESHOLD_RUB', 100000.0)):
                                                rem_meta['passive_entry'] = True
                                                rem_reason = "PASSIVE_ACCUMULATION"
                                        self._register_deferred_order(rem_meta, reason=rem_reason)
                    elif res.status in (OrderStatus.NEW, OrderStatus.PENDING) and (
                        self.order_type == "limit" or meta.get('passive_entry') or meta.get('aggressive_exit')
                    ):
                        # 1. Живое удержание первенства в стакане: переставляем заявку сразу, как только
                        # она перестаёт быть первой в стакане (с допуском удара в best_bid/best_ask при спреде 1 тик)
                        chased_live = self._maybe_chase_active_order_by_orderbook(oid, meta, now)
                        if chased_live:
                            continue

                        elapsed_new = now - created_at
                        # 2. Страховочный фоллбэк на случай устаревшего/недоступного WS-стакана (>= 90 сек)
                        if elapsed_new >= 90.0:
                            planka = self.get_orderbook_planka_state(meta.get('side'))
                            if planka.get('blocked'):
                                last_p_log = self._last_planka_log.get(str(oid), 0.0)
                                if now - last_p_log >= 60.0:
                                    self._last_planka_log[str(oid)] = now
                                    logger.info(
                                        f"⏸️ [Планка] Заявка {oid} ({meta.get('side', '').upper()}) оставлена в стакане без перестановки: {planka.get('reason')}"
                                    )
                                continue
                            avail, _ = self.is_trading_available(self.ticker)
                            if avail:
                                is_passive_chase = bool(meta.get('passive_entry', False))
                                is_aggr_exit_chase = bool(meta.get('aggressive_exit', False)) and not is_passive_chase
                                chase_side = str(meta.get('side') or 'buy')
                                self._refresh_orderbook_if_stale(max_age=1.0)
                                target_fallback = self.get_execution_limit_price(
                                    chase_side,
                                    passive=is_passive_chase,
                                    aggressive_ticks=(min(2, int(meta.get('chases_count', 0) or 0) + 1) if is_aggr_exit_chase else 0),
                                )
                                if target_fallback and target_fallback > 0:
                                    repriced = self._fast_reprice_active_order(
                                        oid,
                                        meta,
                                        target_fallback,
                                        reason="fallback_timeout_90s",
                                        mode=("taker_strike" if is_aggr_exit_chase else "maker_first"),
                                        force_same_price=True,
                                    )
                                    if repriced:
                                        continue
                                # Если мгновенная перестановка не удалась — классический cancel + deferred
                                logger.info(
                                    f"🏃 [Order Chasing] Лимитная заявка {oid} не исполнилась за {elapsed_new:.0f} с "
                                    f"(уровень {meta.get('price')}). Отмена и постановка в очередь перестановки..."
                                )
                                self._mark_order_cancelled_by_bot(oid, meta.get('order_id'), meta=meta)
                                cancelled_ok = self.cancel_order(oid)
                                chase_meta = dict(meta)
                                if is_passive_chase and not meta.get('is_closing') and not self._is_futures_maker_policy_active():
                                    chase_meta['increment_chase'] = True
                                    chase_reason = "PASSIVE_ACCUMULATION"
                                else:
                                    chase_reason = "LIMIT_CHASE_TIMEOUT"
                                if cancelled_ok:
                                    self._remove_active_order(oid)
                                    self._register_deferred_order(chase_meta, reason=chase_reason)
                                    self.sync_positions()
                                else:
                                    still_on_exchange = False
                                    if hasattr(self, 'adapter') and self.adapter:
                                        try:
                                            alt_oid = meta.get('order_id')
                                            post_st = self.adapter.get_order_status(alt_oid or oid, client_order_id=oid)
                                            if post_st and post_st.status == OrderStatus.FILLED:
                                                logger.info(
                                                    f"✅ [Order Chasing] Заявка {oid} успела полностью исполниться перед отменой (FILLED)!"
                                                )
                                                exec_price = self._sanitize_execution_price(post_st.avg_price, meta=meta, source="REST Order Chasing")
                                                exec_qty = float(post_st.executed_qty or meta.get('quantity') or 0.0)
                                                already_applied = float(meta.get('applied_qty', 0.0) or 0.0)
                                                delta_qty = max(0.0, exec_qty - already_applied)
                                                side_code = '1' if str(meta.get('side', '')).lower() in ('buy', 'long', '1') else '2'
                                                self._update_realized_pl_from_execution(
                                                    {
                                                        'orderId': post_st.order_id or alt_oid or oid,
                                                        'clientOrderId': post_st.client_order_id or oid,
                                                        'ticker': self.ticker,
                                                        'side': side_code,
                                                        'executedQuantity': exec_qty,
                                                        'price': exec_price,
                                                        'commission': float(getattr(post_st, 'commission', 0.0) or 0.0),
                                                    },
                                                    _already_deduped=True,
                                                    meta=meta,
                                                )
                                                if delta_qty > 0:
                                                    self._apply_local_execution(side_code, delta_qty, exec_price, is_closing=bool(meta.get('is_closing', False)))
                                                    meta['applied_qty'] = exec_qty
                                                pending_rev_chase = self._prepare_deferred_on_fill(meta)
                                                self._restore_pending_reverse_if_flat(meta, pending_rev_chase)
                                                self._remove_active_order(oid)
                                                self.sync_positions(force_rest=True)
                                                self.update_balance()
                                                continue
                                            active_b_orders = self.adapter.get_active_orders(self.ticker)
                                            b_ids = {str(o.order_id) for o in active_b_orders} | {str(o.client_order_id) for o in active_b_orders}
                                            if oid in b_ids or (alt_oid and str(alt_oid) in b_ids):
                                                still_on_exchange = True
                                        except Exception:
                                            pass
                                    if still_on_exchange:
                                        self._unmark_order_cancelled_by_bot(oid, meta.get('order_id'), meta=meta)
                                        logger.warning(
                                            f"⚠️ [Order Chasing] Заявка {oid} (order_id={meta.get('order_id')}) всё ещё активна на бирже, "
                                            f"отмена не подтверждена. Повторная заявка НЕ выставляется во избежание дублирования."
                                        )
                                    else:
                                        self._remove_active_order(oid)
                                        self._register_deferred_order(chase_meta, reason=chase_reason)
                                        self.sync_positions()
            else:
                # Если прошло более 8 секунд, а ордер так и не найден в активных заявках брокера
                if now - created_at > 8.0:
                    if hasattr(self, 'adapter') and self.adapter:
                        try:
                            active_b_orders = self.adapter.get_active_orders(self.ticker)
                            b_ids = {str(o.order_id) for o in active_b_orders} | {str(o.client_order_id) for o in active_b_orders}
                            if oid not in b_ids and meta.get('order_id') not in b_ids:
                                logger.info(f"🧹 [Reconciliation] Ордер {oid} больше не числится на бирже. Удаление из очереди активных.")
                                self._remove_active_order(oid)
                                self.sync_positions()
                        except Exception:
                            pass

    def has_pending_orders(self) -> bool:
        return bool(self.active_orders)

    def has_pending_buy_orders(self) -> bool:
        with self._active_order_lock:
            for oid in self.active_orders:
                meta = self._active_order_meta.get(oid, {})
                side = str(meta.get('side', '')).lower()
                if side in ('buy', 'long', '1'):
                    return True
        return False

    def has_pending_sell_orders(self) -> bool:
        with self._active_order_lock:
            for oid in self.active_orders:
                meta = self._active_order_meta.get(oid, {})
                side = str(meta.get('side', '')).lower()
                if side in ('sell', 'short', '2'):
                    return True
        return False

    def can_open_new_position(self, is_short: bool = False) -> bool:
        if self._connection_state.get('recovery_mode') or self._connection_state.get('position_frozen'):
            return False
        if time_module.time() < getattr(self, '_order_retry_cooldown_until', 0.0):
            return False
        exceeded, _ = self.check_daily_loss_limit()
        if exceeded or self.daily_loss_exceeded:
            return False
        if is_short and getattr(self, '_short_disabled', False):
            return False
        if is_short:
            return not self.has_pending_sell_orders()
        else:
            return not self.has_pending_buy_orders()

    def _load_risk_reference_equity(self) -> None:
        try:
            if os.path.exists(self.risk_reference_equity_file):
                with open(self.risk_reference_equity_file, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                val = data.get('risk_reference_equity')
                if val and float(val) > 0:
                    self.risk_reference_equity = float(val)
        except Exception:
            pass

    def _save_risk_reference_equity(self) -> None:
        if getattr(self, 'backtest_mode', False):
            return
        try:
            if self.risk_reference_equity is not None:
                with open(self.risk_reference_equity_file, 'w', encoding='utf-8') as f:
                    json.dump({'risk_reference_equity': self.risk_reference_equity}, f, indent=2)
        except Exception:
            pass

    def get_position_risk_base(self) -> Optional[float]:
        if self.risk_reference_equity and self.risk_reference_equity > 0:
            return self.risk_reference_equity
        eq = self._calculate_total_equity()
        if eq > 0:
            self.risk_reference_equity = eq
            self._save_risk_reference_equity()
            return eq
        return None

    @staticmethod
    def _clean_broker_error_text(err_text: Optional[str]) -> str:
        """Очищает текст ошибки брокера от технического gRPC-дампа, tracking_id и управляющих символов (\\x0c)."""
        raw = str(err_text or "").strip()
        if not raw:
            return ""
        import re as _re
        m_det = _re.search(r'details\s*=\s*"(.*)"\s*(?:\n\s*debug_error_string|\n\s*>|$)', raw, flags=_re.DOTALL)
        if m_det:
            raw = m_det.group(1).strip()
        raw = _re.sub(r"\s*\[tracking_id=[^\]]+\]", "", raw, flags=_re.IGNORECASE).strip()
        raw = _re.sub(r"^(?:Ошибка\s+(?:Финам\s+gRPC|gRPC|REST\s+\d+)\s*:\s*)+", "", raw, flags=_re.IGNORECASE).strip()
        raw = _re.sub(r"^(?:gRPC\s+[A-Z_]+\s*:\s*)+", "", raw, flags=_re.IGNORECASE).strip()
        raw = _re.sub(r"^(?:INVALID_ARGUMENT|FAILED_PRECONDITION|PERMISSION_DENIED|INTERNAL|UNKNOWN)\s*:\s*", "", raw, flags=_re.IGNORECASE).strip()
        raw = _re.sub(r"^(?:INVALID_ARGUMENT|FAILED_PRECONDITION|PERMISSION_DENIED|INTERNAL|UNKNOWN)\s*:\s*", "", raw, flags=_re.IGNORECASE).strip()
        code_match = _re.match(r"^(\[\d+\]|\{-?\d+\})", raw)
        code_prefix = code_match.group(1) if code_match else ""
        if "\x0c" in raw:
            parts = [p.strip() for p in raw.split("\x0c") if p.strip()]
            if len(parts) >= 2:
                ru_part = parts[-1].strip()
                raw = f"{code_prefix} {ru_part}".strip() if (code_prefix and not ru_part.startswith(code_prefix)) else ru_part
            elif parts:
                raw = parts[0]
        raw = raw.replace('""', '').strip()
        raw = _re.sub(r"\s{2,}", " ", raw)
        if raw in ("30079", "[30079]"):
            raw = "[30079] Инструмент недоступен для неквалифицированных инвесторов / требуется тестирование"
        elif raw in ("30081", "[30081]"):
            raw = "[30081] Для совершения сделки необходимо пройти тестирование у брокера"
        return raw

    @staticmethod
    def _is_qualification_or_testing_error(err_text: Optional[str]) -> bool:
        """Проверяет, вызван ли отказ брокера отсутствием тестирования или статуса квалифицированного инвестора (Финам, Т-Банк, БКС)."""
        if not err_text:
            return False
        lower = str(err_text).lower()
        qual_markers = (
            'квалификац',
            'qualification',
            'тестирован',
            '[257]',
            'требующие тестирования',
            'qualified investor',
            'неквалифицирован',
            'unqualified',
            '30079',
            '30081',
            'недоступен для',
            'пройти тестирование',
            'нет прав на торговлю',
            'нет прав',
            'код 10',
            'code 10',
            'not authorized',
        )
        return any(m in lower for m in qual_markers)

    @staticmethod
    def _is_knur_uncovered_666_error(err_text: Optional[str]) -> bool:
        """
        Определяет отказ шлюза Финам/Transaq с кодом [666] (КНУР — требование подтверждения
        непокрытой позиции через <insist>, которое отсутствует в Finam Trade API gRPC/REST).
        """
        if not err_text:
            return False
        lower = str(err_text).lower()
        return (
            '[666]' in lower
            or 'код 666' in lower
            or 'code 666' in lower
            or 'может возникнуть/увеличиться непокрытая позиция' in lower
            or ('кнур' in lower and 'непокрыт' in lower)
        )

    def effective_order_type(self) -> str:
        if getattr(self, '_configured_order_type', 'market') == 'limit' or getattr(self, '_session_limit_override', False):
            return 'limit'
        return getattr(self, '_configured_order_type', 'market') or 'market'

    def _sync_session_order_mode(self, avail: TradingSessionAvailability) -> None:
        new_key = str(getattr(avail, 'session_key', '') or '').strip()
        prev_key = getattr(self, '_last_session_key', None)
        if new_key and new_key != prev_key:
            self._last_session_key = new_key
            if prev_key is not None:
                if getattr(self, '_market_reject_count', 0) > 0:
                    logger.info(
                        f"🔄 [Order Mode] Смена торговой сессии ({prev_key} -> {new_key}): "
                        f"сброс счётчика реджектов market-заявок."
                    )
                self._market_reject_count = 0
                if (
                    getattr(self, '_session_limit_override', False)
                    and avail.market_available
                    and getattr(self, '_configured_order_type', 'market') == 'market'
                ):
                    self._session_limit_override = False
                    logger.info(
                        f"🔄 [Order Mode] Новая сессия {new_key} разрешает рыночные заявки: "
                        f"возврат order_type -> 'market'."
                    )

        if (
            getattr(self, '_configured_order_type', 'market') == 'market'
            and avail.limit_only
            and not avail.is_otc_blocked
            and not getattr(self, '_session_limit_override', False)
        ):
            self._session_limit_override = True
            logger.info(
                f"ℹ️ [Order Mode] Сессия/брокер допускает только лимитные заявки ({avail.reason}). "
                f"Автопереключение order_type -> 'limit' на текущую сессию без ожидания 3 реджектов."
            )
        self.order_type = self.effective_order_type()

    @staticmethod
    def _is_market_order_mode_reject(err_text: Optional[str]) -> bool:
        """
        Определяет отказ, вызванный именно запретом рыночных заявок / режимом торгов.
        Исключает нехватку средств, квалификацию/тестирование, КНУР [666], ошибки лотности/шага цены, клиринг и сетевые сбои.
        """
        if not err_text:
            return False
        lower = str(err_text).lower()
        excluded = (
            'недостаточно средств', 'insufficient', 'превышен лимит', 'limit exceeded', '[12]', '{12}', 'код 12', 'code 12',
            'квалификац', 'qualification', 'тестирован', '30079', '30081', '[257]', 'нет прав', 'код 10', 'code 10',
            '[666]', 'код 666', 'code 666', 'кнур', 'непокрытая позиция',
            'лот', 'lot', 'шаг цены', 'price step', 'минимальн', 'кратн',
            'timeout', 'deadline', 'unavailable', 'connection', 'сетевая ошибка', 'network',
            'биржа закрыта', 'рынок закрыт', 'сессия закрыта', 'выходной', 'market closed', 'trading session closed',
            'клиринг', 'clearing', 'break_in_trading',
        )
        if any(ex in lower for ex in excluded):
            return False
        mode_markers = (
            'рыночн', 'market order', 'order_type', 'order type', 'тип заявк', 'типа заявк',
            'только лимит', 'only limit', 'ordrejreason=11', 'ordrejreason: 11', 'rejreason=11',
            'аукцион', 'auction', 'секци', 'режим торг', 'режима торг', 'приостановлен',
            'недоступны рыночные', 'запрещена подача рыночных', 'market orders are not',
            'order_type_market', 'transaction not available',
        )
        return any(m in lower for m in mode_markers)

    def get_clearing_cooldown_seconds(self) -> float:
        """
        Вычисляет длительность паузы (в секундах) до завершения клиринга FORTS (14:05:05 или 19:05:05 МСК)
        с учетом синхронизированного времени биржи. Если инструмент не фьючерс или время вне окна клиринга,
        возвращает стандартный защитный интервал (60 с для клирингового реджекта фьючерса, 30 с для фондовой секции).
        """
        cls_code = str(getattr(self, 'class_code', '') or '').strip().upper()
        is_fut = is_futures_class_code(cls_code) or str(getattr(self, 'bot_type', '') or '').lower() == 'futures'
        if not is_fut:
            return 30.0
        try:
            ref_utc = get_exchange_now_utc(adapter=getattr(self, 'adapter', None))
            in_clr, _, clr_end_utc = get_forts_clearing_window_end_utc(ref_utc, pre_buffer_minutes=5)
            if in_clr and clr_end_utc is not None:
                rem = (clr_end_utc - ref_utc).total_seconds() + 5.0
                return max(30.0, min(1200.0, rem))
        except Exception:
            pass
        return 60.0

    def _handle_sync_order_reject(self, side: str, qty: int, price: Optional[float], is_short: bool, is_closing: bool, err_text: str, is_limit: bool) -> None:
        now_ts = time_module.time()
        clean_err = self._clean_broker_error_text(err_text) or str(err_text or "").strip()
        lower_err = clean_err.lower()

        is_funds_err = any(
            t in lower_err
            for t in (
                'недостаточно средств',
                'insufficient funds',
                'превышен лимит',
                'limit exceeded',
                '[12]',
                '{12}',
                'код 12',
                'code 12',
            )
        )
        is_knur_666_err = self._is_knur_uncovered_666_error(clean_err)
        is_qual_err = self._is_qualification_or_testing_error(clean_err)
        is_session_err = self._is_session_or_clearing_error(clean_err)
        is_mode_reject = (not is_limit) and (not is_knur_666_err) and self._is_market_order_mode_reject(clean_err)

        switched_to_limit_now = False
        if (
            is_mode_reject
            and getattr(self, '_configured_order_type', 'market') == 'market'
            and not getattr(self, '_session_limit_override', False)
        ):
            self._market_reject_count = int(getattr(self, '_market_reject_count', 0) or 0) + 1
            logger.warning(
                f"⚠️ [Order Mode] Реджект рыночной заявки по режиму торгов ({self._market_reject_count}/3): {clean_err}"
            )
            if self._market_reject_count >= 3:
                self._session_limit_override = True
                self.order_type = self.effective_order_type()
                switched_to_limit_now = True
                logger.warning(
                    f"🔄 [Order Mode] Получено 3 отказа по режиму торгов для market-заявок ({self.ticker}). "
                    f"Переключаем order_type -> 'limit' до конца текущей торговой сессии!"
                )
                emit_trading_event(
                    bot_id=getattr(self, 'bot_id', self.ticker),
                    user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="warn",
                    title=f"🔄 {getattr(self, 'name', self.ticker)}: Переход на лимитные заявки",
                    message=(
                        f"Брокер {getattr(self, 'broker_name', 'Брокер')} 3 раза отклонил рыночную заявку по {self.ticker} "
                        f"из-за ограничений режима торгов ({clean_err}). Бот переключен на 'limit' до конца текущей сессии."
                    ),
                    ticker=self.ticker,
                    bot_name=getattr(self, 'name', self.ticker),
                    broker=getattr(self, 'broker_name', 'Брокер'),
                    details={"rejectCount": self._market_reject_count, "errorCode": clean_err[:200]},
                )

        # Для ошибки КНУР [666] или квалификации/тестирования ставим защитный кулдаун 30 минут (1800 с) сразу,
        # не тратя повторные попытки и не сжигая лимит реджектов;
        # для клиринга/закрытой сессии FORTS — до окончания клирингового окна (14:05:05 / 19:05:05 МСК)
        session_cd = self.get_clearing_cooldown_seconds() if is_session_err else 30.0
        cooldown_sec = (
            1800.0
            if (is_knur_666_err or is_qual_err)
            else (1.0 if switched_to_limit_now else (session_cd if is_session_err else 15.0))
        )
        if is_session_err:
            self._clearing_cooldown_until_ts = max(
                float(getattr(self, '_clearing_cooldown_until_ts', 0.0) or 0.0),
                now_ts + session_cd,
            )
        if switched_to_limit_now:
            self._order_retry_cooldown_until = now_ts + cooldown_sec
        else:
            self._order_retry_cooldown_until = max(
                getattr(self, '_order_retry_cooldown_until', 0.0),
                now_ts + cooldown_sec
            )

        bot_id_val = getattr(self, 'bot_id', self.ticker)
        bot_name_val = getattr(self, 'name', self.ticker)
        broker_val = getattr(self, 'broker_name', 'БКС')
        order_kind = "лимитную" if is_limit else "рыночную"

        if is_session_err or switched_to_limit_now:
            next_ctx = getattr(self, '_next_order_context', None) or {}
            logger.info(
                f"⏸️ [Order Gate] Брокер отклонил заявку ({clean_err}). "
                f"Сохранена отложенная заявка вдогонку{' (в режиме limit)' if switched_to_limit_now else f' до открытия торгов (пауза {cooldown_sec:.0f} с)'}."
            )
            self._register_deferred_order(
                {
                    'side': side,
                    'quantity': qty,
                    'price': price or self.cached_price,
                    'is_short': is_short,
                    'is_closing': is_closing,
                    'signal_reason': next_ctx.get('reason'),
                    'signal_sources': next_ctx.get('sources'),
                },
                reason="MODE_LIMIT_SWITCH" if switched_to_limit_now else ("CLEARING_DEFERRED_EXIT" if is_closing else "SESSION_CLOSED")
            )
        elif is_knur_666_err:
            logger.error(
                f"⛔ [КНУР / Код 666] Заявка ({side.upper()} {qty} шт. {self.ticker}) отклонена без повторных попыток: "
                f"{clean_err}. Для торговли через Finam Trade API переведите счёт с КНУР на КСУР в Личном кабинете Финам. "
                f"Новые попытки входа приостановлены на 30 минут."
            )
            if now_ts - getattr(self, '_last_order_knur666_notif', 0.0) > 1800.0:
                self._last_order_knur666_notif = now_ts
                emit_trading_event(
                    bot_id=bot_id_val,
                    user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="error",
                    title=f"⛔ {bot_name_val}: Ограничение КНУР (код 666)",
                    message=(
                        f"Брокер {broker_val} отклонил {order_kind} заявку ({side.upper()} {qty} шт. {self.ticker}) с кодом [666]: "
                        f"счёт находится в категории КНУР (начальный уровень риска), шлюз Transaq требует подтверждение <insist>, "
                        f"которое не поддерживается в Finam Trade API gRPC/REST. Переведите счёт в категорию КСУР в Личном кабинете Финам. "
                        f"Повторные попытки приостановлены на 30 мин."
                    ),
                    ticker=self.ticker,
                    bot_name=bot_name_val,
                    broker=broker_val,
                    details={"errorCode": "666", "reason": "KNUR_INSIST_UNSUPPORTED", "rawError": clean_err[:300], "quantity": qty, "price": price}
                )
        elif is_qual_err:
            logger.warning(
                f"⛔ [Order Gate] Брокер {broker_val} отклонил заявку ({self.ticker}) из-за ограничений квалификации/тестирования: "
                f"{clean_err}. Повторные попытки входа приостановлены на 30 минут."
            )
            if now_ts - getattr(self, '_last_order_qual_err_notif', 0.0) > 1800.0:
                self._last_order_qual_err_notif = now_ts
                emit_trading_event(
                    bot_id=bot_id_val,
                    user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="error",
                    title=f"⛔ {bot_name_val}: Требуется тестирование / квалификация",
                    message=(
                        f"Брокер {broker_val} отклонил {order_kind} заявку по инструменту {self.ticker}: {clean_err}. "
                        f"Пройдите соответствующее тестирование или подтвердите квалификацию в личном кабинете брокера. "
                        f"Повторные попытки отложены на 30 мин."
                    ),
                    ticker=self.ticker,
                    bot_name=bot_name_val,
                    broker=broker_val,
                    details={"errorCode": clean_err[:200], "quantity": qty, "price": price}
                )
        elif is_funds_err:
            if now_ts - getattr(self, '_last_order_funds_err_notif', 0.0) > 1800.0:
                self._last_order_funds_err_notif = now_ts
                emit_trading_event(
                    bot_id=bot_id_val,
                    user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="warn",
                    title=f"⚠️ {bot_name_val}: Недостаточно средств",
                    message=f"Брокер {broker_val} отклонил {order_kind} заявку: {clean_err or 'Недостаточно средств на счёте'}. Вход отложен.",
                    ticker=self.ticker,
                    bot_name=bot_name_val,
                    broker=broker_val,
                    details={"errorCode": clean_err[:200]}
                )
        elif is_short and not is_closing:
            self._short_reject_count += 1
            logger.warning(
                f"⚠️ [Short Risk] Отказ брокера при попытке открыть SHORT ({self._short_reject_count}/3): "
                f"{clean_err or 'REJECTED'}"
            )
            if self._short_reject_count >= 3:
                self._short_disabled = True
                logger.warning(
                    f"⛔ [Circuit Breaker] Получено 3 отказа (REJECTED) при попытке шорта для {self.ticker}. "
                    f"Открытие новых коротких позиций заблокировано. Бот переведен в режим закрытия позиций по SELL."
                )
                emit_trading_event(
                    bot_id=bot_id_val,
                    user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="warn",
                    title=f"⛔ {bot_name_val}: Открытие SHORT заблокировано брокером",
                    message=(
                        f"Получено 3 отказа подряд от брокера {broker_val} при попытке открыть короткую позицию (SHORT) по {self.ticker}: "
                        f"{clean_err or 'REJECTED'}. Открытие новых шортов отключено, робот работает только на закрытие."
                    ),
                    ticker=self.ticker,
                    bot_name=bot_name_val,
                    broker=broker_val,
                    details={"errorCode": (clean_err or 'REJECTED')[:200]}
                )
            elif now_ts - getattr(self, '_last_order_reject_notif', 0.0) > 600.0:
                self._last_order_reject_notif = now_ts
                emit_trading_event(
                    bot_id=bot_id_val,
                    user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="warn",
                    title=f"⚠️ {bot_name_val}: Заявка SHORT отклонена брокером",
                    message=f"Брокер {broker_val} отклонил {order_kind} заявку SHORT ({qty} шт. {self.ticker}): {clean_err or 'REJECTED'}.",
                    ticker=self.ticker,
                    bot_name=bot_name_val,
                    broker=broker_val,
                    details={"errorCode": (clean_err or 'REJECTED')[:200], "quantity": qty, "price": price}
                )
        else:
            logger.warning(
                f"⚠️ [Order Reject] Брокер {broker_val} отклонил {order_kind} заявку ({side.upper()} {qty} шт. {self.ticker}): "
                f"{clean_err or 'REJECTED'}"
            )
            if now_ts - getattr(self, '_last_order_reject_notif', 0.0) > 600.0:
                self._last_order_reject_notif = now_ts
                emit_trading_event(
                    bot_id=bot_id_val,
                    user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="warn",
                    title=f"⚠️ {bot_name_val}: Заявка отклонена брокером",
                    message=f"Брокер {broker_val} отклонил {order_kind} заявку ({side.upper()} {qty} шт. {self.ticker}): {clean_err or 'REJECTED'}.",
                    ticker=self.ticker,
                    bot_name=bot_name_val,
                    broker=broker_val,
                    details={"errorCode": (clean_err or 'REJECTED')[:200], "quantity": qty, "price": price}
                )


    def _finalize_inflight_order(
        self,
        pre_cid: str,
        res_order_id: Optional[str],
        res_client_order_id: Optional[str],
        commission: float = 0.0,
    ) -> str:
        actual_cid = str(res_client_order_id or res_order_id or pre_cid).strip()
        actual_oid = str(res_order_id or '').strip()
        with self._active_order_lock:
            self._orders_in_flight = max(0, int(getattr(self, '_orders_in_flight', 0) or 0) - 1)
            meta = self._active_order_meta.get(pre_cid)
            if isinstance(meta, dict):
                meta.pop('in_flight', None)
                if actual_oid:
                    meta['order_id'] = actual_oid
                meta['client_order_id'] = actual_cid
                if commission and float(commission) > 0:
                    meta['commission'] = float(commission)
            if actual_oid:
                self._placed_order_ids.add(actual_oid)
                if isinstance(meta, dict):
                    self._order_meta_history[actual_oid] = meta
            if actual_cid and actual_cid != pre_cid:
                self._placed_order_ids.add(actual_cid)
                if pre_cid in self.active_orders:
                    idx = self.active_orders.index(pre_cid)
                    self.active_orders[idx] = actual_cid
                self._active_order_meta.pop(pre_cid, None)
                if isinstance(meta, dict):
                    self._active_order_meta[actual_cid] = meta
                    self._order_meta_history[actual_cid] = meta
                ts = self._order_creation_time.pop(pre_cid, time_module.time())
                self._order_creation_time[actual_cid] = ts

            # Если стрим (SubscribeOrders / SubscribeTrades) уже прислал полное исполнение ордера за те 5-10мс,
            # пока шел синхронный ответ от place_order — сразу убираем его из очереди активных
            pos_tracker = getattr(self, '_order_pos_applied_qty', {}) or {}
            target_qty = float((meta or {}).get('quantity') or 0.0)
            already_filled = max(
                float((meta or {}).get('applied_qty') or 0.0),
                float(pos_tracker.get(pre_cid, 0.0) or 0.0),
                float(pos_tracker.get(actual_cid, 0.0) or 0.0),
                float(pos_tracker.get(actual_oid, 0.0) or 0.0),
            )
            if target_qty > 0 and already_filled >= target_qty - 1e-6:
                if isinstance(meta, dict):
                    meta['status'] = OrderStatus.FILLED
                    meta['applied_qty'] = already_filled
                self._remove_active_order(actual_cid)
                if pre_cid != actual_cid:
                    self._remove_active_order(pre_cid)
        return actual_cid

    def _rollback_inflight_order(self, pre_cid: str) -> None:
        with self._active_order_lock:
            self._orders_in_flight = max(0, int(getattr(self, '_orders_in_flight', 0) or 0) - 1)
            self._placed_order_ids.discard(pre_cid)
            if hasattr(self, '_order_meta_history') and isinstance(self._order_meta_history, dict):
                self._order_meta_history.pop(pre_cid, None)
        self._remove_active_order(pre_cid)

    def place_market_order(self, side: str, quantity: int, is_short: bool = False, is_closing: bool = False) -> Optional[str]:
        if hasattr(self, 'adapter') and self.adapter:
            order_side = OrderSide.BUY if side.lower() in ('buy', 'long', '1') else OrderSide.SELL
            qty = self.adjust_quantity_to_lot(quantity)
            # БКС требует строго 36-символьный UUID v4; Finam ограничивает client_order_id до 20 символов
            pre_cid = uuid.uuid4().hex[:16] if getattr(self, 'broker_id', 'bcs') == 'finam' else str(uuid.uuid4())
            with self._active_order_lock:
                self._orders_in_flight = int(getattr(self, '_orders_in_flight', 0) or 0) + 1
                self._register_active_order(
                    pre_cid,
                    meta={
                        'side': side,
                        'quantity': qty,
                        'price': self.cached_price,
                        'is_short': is_short,
                        'is_closing': is_closing,
                        'in_flight': True,
                    },
                )
            try:
                res = self.adapter.place_market_order(self.ticker, order_side, qty, client_order_id=pre_cid)
            except TypeError:
                res = self.adapter.place_market_order(self.ticker, order_side, qty)
            except Exception as e:
                self._rollback_inflight_order(pre_cid)
                raise e
            if res.success:
                final_cid = self._finalize_inflight_order(
                    pre_cid,
                    res.order_id,
                    res.client_order_id,
                    commission=float(getattr(res, 'commission', 0.0) or 0.0),
                )
                if getattr(res, 'status', None) in (OrderStatus.FILLED, OrderStatus.PARTIALLY_FILLED):
                    with self._active_order_lock:
                        if final_cid in self._order_creation_time:
                            self._order_creation_time[final_cid] = time_module.time() - 2.5
                return final_cid
            else:
                self._rollback_inflight_order(pre_cid)
                err_text = str(res.error_message or '')
                self._handle_sync_order_reject(side, qty, self.cached_price, is_short, is_closing, err_text, is_limit=False)
            return None
        return self._send_order_request(side, quantity, "1", is_short=is_short, is_closing=is_closing)

    def place_limit_order(
        self,
        side: str,
        quantity: int,
        price: float,
        is_short: bool = False,
        is_closing: bool = False,
        passive_entry: bool = False,
        aggressive_exit: bool = False,
    ) -> Optional[str]:
        if hasattr(self, 'adapter') and self.adapter:
            order_side = OrderSide.BUY if side.lower() in ('buy', 'long', '1') else OrderSide.SELL
            qty = self.adjust_quantity_to_lot(quantity)
            round_side = ('sell' if order_side == OrderSide.BUY else 'buy') if passive_entry else side
            p = self.adjust_price_to_step(price, round_side)
            # БКС требует строго 36-символьный UUID v4; Finam ограничивает client_order_id до 20 символов
            pre_cid = uuid.uuid4().hex[:16] if getattr(self, 'broker_id', 'bcs') == 'finam' else str(uuid.uuid4())
            with self._active_order_lock:
                self._orders_in_flight = int(getattr(self, '_orders_in_flight', 0) or 0) + 1
                self._register_active_order(
                    pre_cid,
                    meta={
                        'side': side,
                        'quantity': qty,
                        'orig_quantity': qty,
                        'price': p,
                        'is_short': is_short,
                        'is_closing': is_closing,
                        'passive_entry': bool(passive_entry),
                        'aggressive_exit': bool(aggressive_exit) and not bool(passive_entry),
                        'in_flight': True,
                    },
                )
            try:
                res = self.adapter.place_limit_order(self.ticker, order_side, qty, p, client_order_id=pre_cid)
            except TypeError:
                res = self.adapter.place_limit_order(self.ticker, order_side, qty, p)
            except Exception as e:
                self._rollback_inflight_order(pre_cid)
                raise e
            if res.success:
                final_cid = self._finalize_inflight_order(
                    pre_cid,
                    res.order_id,
                    res.client_order_id,
                    commission=float(getattr(res, 'commission', 0.0) or 0.0),
                )
                if getattr(res, 'status', None) in (OrderStatus.FILLED, OrderStatus.PARTIALLY_FILLED):
                    with self._active_order_lock:
                        if final_cid in self._order_creation_time:
                            self._order_creation_time[final_cid] = time_module.time() - 2.5
                return final_cid
            else:
                self._rollback_inflight_order(pre_cid)
                err_text = str(res.error_message or '')
                self._handle_sync_order_reject(side, qty, p, is_short, is_closing, err_text, is_limit=True)
            return None
        return self._send_order_request(
            side,
            quantity,
            "2",
            price,
            is_short=is_short,
            is_closing=is_closing,
            passive_entry=passive_entry,
            aggressive_exit=aggressive_exit,
        )

    def _send_order_request(
        self,
        side: str,
        quantity: int,
        order_type: str,
        price: Optional[float] = None,
        is_short: bool = False,
        is_closing: bool = False,
        passive_entry: bool = False,
        aggressive_exit: bool = False,
    ) -> Optional[str]:
        if not self.ensure_valid_token() or not self.ticker:
            return None
        qty = self.adjust_quantity_to_lot(quantity)
        client_order_id = str(uuid.uuid4())
        payload = {
            "clientOrderId": client_order_id,
            "ticker": self.ticker,
            "side": "1" if side.lower() == 'buy' else "2",
            "orderQuantity": qty,
            "orderType": order_type,
            "timeInForce": "1",
            "classCode": self.class_code or "TQBR",
        }
        if order_type == "2" and price is not None:
            round_side = ('sell' if side.lower() == 'buy' else 'buy') if passive_entry else side
            payload["price"] = self.adjust_price_to_step(price, round_side)

        url = f"{self.base_url}/trade-api-bff-operations/api/v1/orders/sync"
        try:
            resp = self.session.post(url, json=payload, headers={"Authorization": f"Bearer {self.access_token}"}, timeout=15)
            if resp.status_code == 200:
                self._register_active_order(
                    client_order_id,
                    meta={
                        'side': side,
                        'quantity': qty,
                        'orig_quantity': qty,
                        'price': payload.get("price"),
                        'is_short': is_short,
                        'is_closing': is_closing,
                        'passive_entry': bool(passive_entry),
                        'aggressive_exit': bool(aggressive_exit) and not bool(passive_entry),
                    },
                )
                return client_order_id
        except Exception as e:
            logger.error(f"Send order error: {e}")
        return None

    def cancel_order(self, client_order_id: str) -> bool:
        if not client_order_id:
            return False
        with self._active_order_lock:
            meta = self._active_order_meta.get(client_order_id)
            alt_oid = meta.get('order_id') if meta else None
            self._mark_order_cancelled_by_bot(client_order_id, alt_oid, meta=meta)

        # Перед отменой проверяем, не успел ли ордер исполниться (частично или полностью) на бирже
        if hasattr(self, 'adapter') and self.adapter and meta is not None:
            try:
                primary_check_id = (
                    alt_oid
                    if (getattr(self, 'broker_id', 'bcs') in ('tinkoff', 'tbank', 'finam') and alt_oid)
                    else client_order_id
                )
                st = self.adapter.get_order_status(primary_check_id, client_order_id=client_order_id)
                if st and float(st.executed_qty or 0.0) > 0:
                    total_exec = float(st.executed_qty or 0.0)
                    pos_tracker = getattr(self, '_order_pos_applied_qty', {}) or {}
                    already_applied = max(
                        float(meta.get('applied_qty', 0.0) or 0.0),
                        float(pos_tracker.get(client_order_id, 0.0) or 0.0),
                        float(pos_tracker.get(str(alt_oid or ''), 0.0) or 0.0),
                        float(pos_tracker.get(str(st.order_id or ''), 0.0) or 0.0),
                    )
                    delta_qty = max(0.0, total_exec - already_applied)
                    exec_price = self._sanitize_execution_price(st.avg_price, meta=meta, source="REST Cancel Sync")
                    side_code = '1' if str(meta.get('side', '')).lower() in ('buy', 'long', '1') else '2'
                    if total_exec > 0:
                        self._update_realized_pl_from_execution(
                            {
                                'orderId': st.order_id or alt_oid or client_order_id,
                                'clientOrderId': st.client_order_id or client_order_id,
                                'ticker': self.ticker,
                                'side': side_code,
                                'executedQuantity': total_exec,
                                'price': exec_price,
                                'commission': float(getattr(st, 'commission', 0.0) or 0.0),
                            },
                            _already_deduped=True,
                            meta=meta,
                        )
                    if delta_qty > 0:
                        self._apply_local_execution(side_code, delta_qty, exec_price, is_closing=bool(meta.get('is_closing', False)))
                        with self._active_order_lock:
                            meta['applied_qty'] = total_exec
                            if hasattr(self, '_order_pos_applied_qty'):
                                self._order_pos_applied_qty[client_order_id] = total_exec
                                if alt_oid:
                                    self._order_pos_applied_qty[str(alt_oid)] = total_exec
                                if st.order_id:
                                    self._order_pos_applied_qty[str(st.order_id)] = total_exec
                        orig_qty = float(meta.get('quantity', 0.0) or 0.0)
                        if orig_qty > total_exec:
                            with self._active_order_lock:
                                meta['quantity'] = max(0, int(orig_qty - total_exec))
                        logger.info(
                            f"📊 [Cancel Sync] Учтено исполнение ордера {client_order_id} перед отменой: "
                            f"{delta_qty:.0f} шт. (всего исполнено {total_exec:.0f} шт., статус={st.status.value})."
                        )
                    if st.status == OrderStatus.FILLED:
                        self._remove_active_order(client_order_id)
                        return False
            except Exception as e:
                logger.debug(f"Ошибка проверки статуса ордера {client_order_id} перед отменой: {e}")

        if hasattr(self, 'adapter') and self.adapter:
            primary_cancel_id = (
                alt_oid
                if (getattr(self, 'broker_id', 'bcs') in ('tinkoff', 'tbank', 'finam') and alt_oid)
                else client_order_id
            )
            try:
                ok = self.adapter.cancel_order(primary_cancel_id, client_order_id=client_order_id)
            except TypeError:
                ok = self.adapter.cancel_order(primary_cancel_id)
                if not ok and primary_cancel_id != client_order_id:
                    ok = self.adapter.cancel_order(client_order_id)
            if ok:
                self._remove_active_order(client_order_id)
            return ok
        if not self.ensure_valid_token():
            return False
        url = f"{self.base_url}/trade-api-bff-operations/api/v1/orders/cancel/sync"
        cid_str = str(client_order_id).strip()
        id_type = "1" if (len(cid_str) == 36 and cid_str.count("-") == 4) else "2"
        cancel_payload = {
            "orderIdType": id_type,
            "orderId": cid_str,
            "clientOrderId": str(uuid.uuid4()),
        }
        try:
            resp = self.session.post(url, json=cancel_payload, headers={"Authorization": f"Bearer {self.access_token}"}, timeout=10)
            if resp.status_code in (200, 403):
                self._remove_active_order(client_order_id)
                return True
        except Exception:
            pass
        return False

    def cancel_all_orders(self) -> int:
        """Отменяет все активные заявки по текущему инструменту на бирже для предотвращения встречных ордеров."""
        with self._active_order_lock:
            orders = list(self.active_orders)
        cancelled = 0
        for order_id in orders:
            try:
                if self.cancel_order(order_id):
                    cancelled += 1
            except Exception as e:
                logger.debug(f"Ошибка отмены заявки {order_id}: {e}")
        # Также проверяем активные заявки напрямую в брокере (на случай рассинхрона ID)
        if hasattr(self, 'adapter') and self.adapter:
            try:
                remote_active = self.adapter.get_active_orders(self.ticker)
                for ro in remote_active:
                    to_cancel = ro.order_id or ro.client_order_id
                    if to_cancel and to_cancel not in orders:
                        try:
                            ok = self.adapter.cancel_order(to_cancel, client_order_id=ro.client_order_id)
                        except TypeError:
                            ok = self.adapter.cancel_order(to_cancel)
                        if ok:
                            cancelled += 1
            except Exception as e:
                logger.debug(f"Ошибка отмены удаленных заявок: {e}")
        return cancelled

    def cancel_orders_by_side(self, side: str) -> int:
        """Отменяет активные заявки конкретной стороны (buy или sell) для предотвращения встречных ордеров."""
        target_side = str(side or '').lower()
        is_buy_target = target_side in ('buy', 'long', '1')
        to_cancel = []
        with self._active_order_lock:
            for oid in self.active_orders:
                meta = self._active_order_meta.get(oid, {})
                s = str(meta.get('side', '')).lower()
                is_buy = s in ('buy', 'long', '1')
                if (is_buy_target and is_buy) or (not is_buy_target and not is_buy):
                    to_cancel.append(oid)
        cancelled = 0
        for order_id in to_cancel:
            try:
                if self.cancel_order(order_id):
                    cancelled += 1
            except Exception as e:
                logger.debug(f"Ошибка отмены заявки {order_id} ({side}): {e}")
        return cancelled

    def execute_trade(
        self,
        side: str,
        quantity: int,
        is_short: bool = False,
        is_closing: Optional[bool] = None,
        limit_price: Optional[float] = None,
        passive_entry: bool = False,
        force_limit: bool = False,
        aggressive_exit: bool = False,
        aggressive_ticks: int = 0,
    ) -> bool:
        closing = bool(is_closing)
        side_norm = str(side or '').strip().lower()
        is_sell = side_norm in ('sell', 'short', '2')
        is_buy = side_norm in ('buy', 'long', '1')
        trade_mode = str(getattr(self, 'trade_mode', '') or '').strip().lower()

        # 5. Жесткая блокировка продажи сверх остатка LONG при закрытии позиции или в режиме --trade-mode long
        if is_sell and (closing or trade_mode == 'long' or not is_short):
            if not self.position_open or self.current_quantity <= 0:
                logger.warning(
                    f"⛔ [Order Guard] Блокировка отправки SELL ({quantity} шт.) по {self.ticker}: "
                    f"нет открытой позиции LONG (position_open={self.position_open}, qty={self.current_quantity})."
                )
                return False
            pending_sell_qty = 0.0
            with self._active_order_lock:
                for oid in self.active_orders:
                    m = self._active_order_meta.get(oid, {})
                    if str(m.get('side', '')).lower() in ('sell', 'short', '2'):
                        rem_q = max(0.0, float(m.get('quantity', 0) or 0) - float(m.get('applied_qty', 0) or 0))
                        pending_sell_qty += rem_q
            available_to_sell = max(0, int(float(self.current_quantity) - pending_sell_qty))
            if available_to_sell <= 0:
                logger.warning(
                    f"⛔ [Order Guard] Блокировка отправки SELL ({quantity} шт.) по {self.ticker}: "
                    f"весь объем LONG ({self.current_quantity} шт.) уже перекрыт активными заявками ({pending_sell_qty} шт.)."
                )
                return False
            if quantity > available_to_sell:
                logger.info(
                    f"✂️ [Order Guard] Объем заявки SELL скорректирован с {quantity} до {available_to_sell} шт. "
                    f"(по фактическому остатку LONG {self.current_quantity} шт.)."
                )
                quantity = available_to_sell

        # Симметричная защита при закрытии SHORT позиции
        if is_buy and closing:
            if not self.short_position_open or self.short_quantity <= 0:
                logger.warning(
                    f"⛔ [Order Guard] Блокировка отправки закрывающего BUY ({quantity} шт.) по {self.ticker}: "
                    f"нет открытой позиции SHORT (short_position_open={self.short_position_open}, qty={self.short_quantity})."
                )
                return False
            pending_buy_qty = 0.0
            with self._active_order_lock:
                for oid in self.active_orders:
                    m = self._active_order_meta.get(oid, {})
                    if str(m.get('side', '')).lower() in ('buy', 'long', '1'):
                        rem_q = max(0.0, float(m.get('quantity', 0) or 0) - float(m.get('applied_qty', 0) or 0))
                        pending_buy_qty += rem_q
            available_to_cover = max(0, int(float(self.short_quantity) - pending_buy_qty))
            if available_to_cover <= 0:
                logger.warning(
                    f"⛔ [Order Guard] Блокировка отправки закрывающего BUY ({quantity} шт.) по {self.ticker}: "
                    f"весь объем SHORT ({self.short_quantity} шт.) уже перекрыт активными заявками ({pending_buy_qty} шт.)."
                )
                return False
            if quantity > available_to_cover:
                logger.info(
                    f"✂️ [Order Guard] Объем закрывающей заявки BUY скорректирован с {quantity} до {available_to_cover} шт. "
                    f"(по фактическому остатку SHORT {self.short_quantity} шт.)."
                )
                quantity = available_to_cover

        eff_aggressive_exit = bool(aggressive_exit) and not bool(passive_entry)
        if self.order_type == "limit" or force_limit or passive_entry or eff_aggressive_exit:
            eff_ticks = 0
            if eff_aggressive_exit:
                chase_n = int(getattr(self, '_last_chase_count', 0) or 0)
                eff_ticks = max(int(aggressive_ticks or 0), min(2, chase_n) if chase_n > 0 else 0)
            p = self.get_execution_limit_price(
                side,
                explicit_limit_price=limit_price,
                passive=passive_entry,
                aggressive_ticks=eff_ticks,
            )
            if not p or p <= 0:
                return False
            order_id = self.place_limit_order(
                side,
                quantity,
                p,
                is_short=is_short,
                is_closing=closing,
                passive_entry=passive_entry,
                aggressive_exit=eff_aggressive_exit,
            )
        else:
            order_id = self.place_market_order(side, quantity, is_short=is_short, is_closing=closing)
        if not order_id:
            return False
        # Позиция синхронизируется строго после подтверждения исполнения (в WS или reconcile_active_orders),
        # чтобы преждевременный sync_positions() не затирал цену входа до расчёта P&L
        if getattr(self, 'backtest_mode', False):
            self.reconcile_active_orders(force=True)
        elif hasattr(self, 'adapter') and self.adapter:
            self.reconcile_active_orders(force=False)
        if not self.has_pending_orders():
            self.sync_positions()
        self.update_balance()
        return True

    def is_trading_available(self, ticker: Optional[str] = None) -> Tuple[bool, str]:
        t = ticker or getattr(self, 'ticker', None) or 'SBER'
        cls_code = str(getattr(self, 'class_code', 'TQBR') or 'TQBR')
        cfg_type = getattr(self, '_configured_order_type', None) or getattr(self, 'order_type', 'market') or 'market'
        try:
            avail_obj = get_market_availability(
                ticker=t,
                class_code=cls_code,
                adapter=getattr(self, 'adapter', None),
                order_type=cfg_type,
            )
            if getattr(avail_obj, 'sessions', None) is not None:
                now_utc = datetime.now(timezone.utc)
                sessions_list = list(avail_obj.sessions or [])
                is_holiday = ":HOLIDAY" in str(getattr(avail_obj, 'session_key', '') or '')
                if sessions_list or is_holiday:
                    now_msk_date = now_utc.astimezone(MSK_TZ).date().isoformat()
                    cand_cache = {'sessions': sessions_list, 'is_holiday': is_holiday}
                    if getattr(avail_obj, 'limit_available', False):
                        has_now = any(
                            isinstance(s.get('start'), datetime)
                            and isinstance(s.get('end'), datetime)
                            and str(s.get('status') or '').upper() == 'OPEN'
                            and (s['start'] if s['start'].tzinfo is not None else s['start'].replace(tzinfo=timezone.utc))
                            <= now_utc
                            <= (s['end'] if s['end'].tzinfo is not None else s['end'].replace(tzinfo=timezone.utc))
                            for s in sessions_list
                        )
                        if has_now:
                            self._trading_schedule_cache = cand_cache
                            self._trading_schedule_cache_key = (cls_code, str(t), now_msk_date)
                            self._trading_schedule_cache_time = time_module.time()
                        else:
                            self._trading_schedule_cache = None
                            self._trading_schedule_cache_key = None
                            self._trading_schedule_cache_time = 0.0
                    else:
                        self._trading_schedule_cache = cand_cache
                        self._trading_schedule_cache_key = (cls_code, str(t), now_msk_date)
                        self._trading_schedule_cache_time = time_module.time()

            self._sync_session_order_mode(avail_obj)
            if avail_obj.is_otc_blocked:
                return False, avail_obj.reason

            eff_type = self.effective_order_type()
            if eff_type == 'limit':
                return bool(avail_obj.limit_available), avail_obj.reason
            return bool(avail_obj.market_available), avail_obj.reason
        except Exception as e:
            logger.debug(f"[BaseBot] Ошибка get_market_availability: {e}")
            avail = is_market_open(ticker=t, class_code=cls_code, adapter=getattr(self, 'adapter', None), order_type=self.effective_order_type())
            return (avail, "Сессия открыта" if avail else "Сессия закрыта")

    def get_trading_session_status(self) -> Dict[str, Any]:
        return {
            'status': 'OPEN',
            'current_session': 'MAIN',
            'next_change': None,
            'has_order_book': bool(self.last_order_book),
            'order_book_depth': 20
        }

    def close_long(self, aggressive_exit: Optional[bool] = None) -> bool:
        # 1. Защита от дублей: если уже выставлен активный ордер на продажу/закрытие, не отправляем повторный
        with self._active_order_lock:
            for oid in self.active_orders:
                meta = self._active_order_meta.get(oid, {})
                if meta.get('is_closing') or meta.get('side') in ('sell', '2'):
                    logger.debug(f"⏳ Ордер на закрытие LONG уже активен: {oid}. Ожидание исполнения...")
                    return True

        # 2. Отменяем только встречные заявки на покупку (buy), не трогая активные sell-заявки
        self.cancel_orders_by_side('buy')
        if not getattr(self, 'backtest_mode', False):
            time_module.sleep(0.3)
        self.sync_positions()

        if self.position_open and not self.short_position_open and self.current_quantity > 0:
            qty = int(self.current_quantity)
            is_fut_maker = self._is_futures_maker_policy_active()
            is_emergency = (
                bool(aggressive_exit)
                if aggressive_exit is not None
                else self._is_emergency_protective_exit_reason()
            )
            if is_fut_maker:
                use_passive = not is_emergency
                use_aggressive = is_emergency
                use_force_limit = True
            else:
                use_passive = False
                use_aggressive = bool(aggressive_exit) if aggressive_exit is not None else False
                use_force_limit = False
            success = self.execute_trade(
                'sell',
                qty,
                is_short=False,
                is_closing=True,
                passive_entry=use_passive,
                force_limit=use_force_limit,
                aggressive_exit=use_aggressive,
            )
            if success:
                # При работе через адаптер позиция обновляется строго по факту подтвержденного исполнения
                # (FILLED / PARTIALLY_FILLED в reconcile_active_orders или WS), чтобы не затирать остаток при частичном исполнении
                if (
                    self.order_type != "limit"
                    and not use_force_limit
                    and not getattr(self, 'backtest_mode', False)
                    and not (hasattr(self, 'adapter') and self.adapter)
                    and not self.has_pending_orders()
                ):
                    self.current_quantity = 0.0
                    self.position_open = False
                    self.current_invested = 0.0
                return True
            return False
        return False

    def close_short(self, aggressive_exit: Optional[bool] = None) -> bool:
        # 1. Защита от дублей: если уже выставлен активный ордер на покупку/закрытие шорта, не отправляем повторный
        with self._active_order_lock:
            for oid in self.active_orders:
                meta = self._active_order_meta.get(oid, {})
                if meta.get('is_closing') or meta.get('side') in ('buy', '1'):
                    logger.debug(f"⏳ Ордер на закрытие SHORT уже активен: {oid}. Ожидание исполнения...")
                    return True

        # 2. Отменяем только встречные заявки на продажу (sell), не трогая активные buy-заявки
        self.cancel_orders_by_side('sell')
        if not getattr(self, 'backtest_mode', False):
            time_module.sleep(0.3)
        self.sync_positions()

        if self.short_position_open and not self.position_open and self.short_quantity > 0:
            qty = int(self.short_quantity)
            is_fut_maker = self._is_futures_maker_policy_active()
            is_emergency = (
                bool(aggressive_exit)
                if aggressive_exit is not None
                else self._is_emergency_protective_exit_reason()
            )
            if is_fut_maker:
                use_passive = not is_emergency
                use_aggressive = is_emergency
                use_force_limit = True
            else:
                use_passive = False
                use_aggressive = bool(aggressive_exit) if aggressive_exit is not None else False
                use_force_limit = False
            success = self.execute_trade(
                'buy',
                qty,
                is_short=False,
                is_closing=True,
                passive_entry=use_passive,
                force_limit=use_force_limit,
                aggressive_exit=use_aggressive,
            )
            if success:
                if (
                    self.order_type != "limit"
                    and not use_force_limit
                    and not getattr(self, 'backtest_mode', False)
                    and not (hasattr(self, 'adapter') and self.adapter)
                    and not self.has_pending_orders()
                ):
                    self.short_quantity = 0.0
                    self.short_position_open = False
                    self.short_invested = 0.0
                return True
            return False
        return False

    def stop(self):
        self.is_active = False
        if self.ws:
            try: self.ws.close()
            except Exception: pass
        if self.candle_subscriber:
            self.candle_subscriber.stop()


# Псевдоним для архитектуры Unified Connector (Adapter / Facade)
UnifiedBaseBot = BCSBaseBot
