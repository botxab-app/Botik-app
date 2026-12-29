# -*- coding: utf-8 -*-
"""
finam_hub — мультиплексированный gRPC / WebSocket-хаб брокера Финам (Finam Trade API).

Возможности:
  * FinamAccountHub — один экземпляр на брокерский счёт Финам внутри шарда:
      - Ровно 1 поток SubscribeAccount на счёт (централизованно обновляет баланс и позиции
        в общем FinamAdapter без гонок между роботами).
      - Ровно 1 поток SubscribeOrders и 1 поток SubscribeTrades (либо SubscribeOrderTrade) на счёт
        с обогащением тикером и доставкой событий только подписанным роботам.
      - Единый поток SubscribeQuote на объединённый список тикеров счёта (динамически
        переподписывается при добавлении/удалении тикеров, не затрагивая остальные стримы).
      - По одному потоку SubscribeBars на уникальную пару (ticker, timeframe) с авто-отменой
        при остановке последнего робота этой пары.
      - Резервный WebSocket (wss://api.finam.ru/ws) с динамическими подписками и авто-возвратом
        (Failback) на ведущий gRPC-канал каждые 60 сек.
  * При остановке последнего робота клиента все потоки счёта автоматически закрываются.
  * FinamHubSubscriberProxy — прозрачная замена trading_bot.finam_subscriber.FinamStreamSubscriber
    для MABot (Multik) и LongBot (Antigeil) внутри шарда; вне контекста шарда возвращает оригинал.
"""

from __future__ import annotations

import json
import logging
import queue
import ssl
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Iterator, List, Optional, Set, Tuple

try:
    import websocket
except ImportError:
    websocket = None

try:
    from . import finam_subscriber as _finam_sub
    from .candle_subscriber import Candle
    from .tbank_hub import CTX, Dispatcher, norm_tf
except ImportError:
    import finam_subscriber as _finam_sub
    from candle_subscriber import Candle
    from tbank_hub import CTX, Dispatcher, norm_tf

GRPC_AVAILABLE = bool(getattr(_finam_sub, "GRPC_AVAILABLE", False))
GrpcOrderStatus = getattr(_finam_sub, "GrpcOrderStatus", None)
GrpcSide = getattr(_finam_sub, "GrpcSide", None)
GrpcTimeFrame = getattr(_finam_sub, "GrpcTimeFrame", None)
OrderTradeRequest = getattr(_finam_sub, "OrderTradeRequest", None)
SubscribeAccountRequest = getattr(_finam_sub, "SubscribeAccountRequest", None)
SubscribeBarsRequest = getattr(_finam_sub, "SubscribeBarsRequest", None)
SubscribeOrdersRequest = getattr(_finam_sub, "SubscribeOrdersRequest", None)
SubscribeQuoteRequest = getattr(_finam_sub, "SubscribeQuoteRequest", None)
SubscribeTradesRequest = getattr(_finam_sub, "SubscribeTradesRequest", None)
_enum_to_name = _finam_sub._enum_to_name
_extract_string_value = _finam_sub._extract_string_value
_format_finam_symbol = _finam_sub._format_finam_symbol
_parse_finam_decimal = _finam_sub._parse_finam_decimal

log = logging.getLogger("FinamHub")

FINAM_WS_URL = "wss://api.finam.ru/ws"
FINAM_TIMEFRAME_MAP: Dict[str, str] = {
    "M1": "TIME_FRAME_M1",
    "M5": "TIME_FRAME_M5",
    "M15": "TIME_FRAME_M15",
    "M30": "TIME_FRAME_M30",
    "H1": "TIME_FRAME_H1",
    "H4": "TIME_FRAME_H4",
    "D": "TIME_FRAME_D",
    "D1": "TIME_FRAME_D",
    "W": "TIME_FRAME_W",
    "MN": "TIME_FRAME_MN",
}
FINAM_TIMEFRAME_MINUTES: Dict[str, int] = {
    "TIME_FRAME_M1": 1,
    "TIME_FRAME_M5": 5,
    "TIME_FRAME_M15": 15,
    "TIME_FRAME_M30": 30,
    "TIME_FRAME_H1": 60,
    "TIME_FRAME_H4": 240,
    "TIME_FRAME_D": 1440,
    "TIME_FRAME_W": 10080,
    "TIME_FRAME_MN": 43200,
}
FINAM_TF_FROM_API: Dict[str, str] = {
    "TIME_FRAME_M1": "M1",
    "TIME_FRAME_M5": "M5",
    "TIME_FRAME_M15": "M15",
    "TIME_FRAME_M30": "M30",
    "TIME_FRAME_H1": "H1",
    "TIME_FRAME_H4": "H4",
    "TIME_FRAME_D": "D",
}


def _norm_finam_tf(tf: Any) -> str:
    s = str(tf or "M5").strip().upper()
    if s in FINAM_TF_FROM_API:
        return FINAM_TF_FROM_API[s]
    if s == "D1":
        return "D"
    return norm_tf(s)


@dataclass(frozen=True)
class FinamRegistration:
    proxy: Any
    ticker: str
    timeframe: str
    candles: bool
    price: bool
    orderbook: bool
    orders: bool
    trades: bool
    account: bool
    class_code: str = "TQBR"


class _BarsStreamHandle:
    """Управляет отдельным gRPC-потоком SubscribeBars для уникальной пары (ticker, timeframe)."""

    def __init__(self, ticker: str, timeframe: str):
        self.ticker = ticker
        self.timeframe = timeframe
        self.stop_event = threading.Event()
        self.stream: Optional[Any] = None
        self.thread: Optional[threading.Thread] = None

    def cancel(self) -> None:
        self.stop_event.set()
        st = self.stream
        if st is not None and hasattr(st, "cancel"):
            try:
                st.cancel()
            except Exception:
                pass


class FinamAccountHub:
    """
    Общий стриминговый хаб одного счёта Финам.
    Объединяет gRPC потоки SubscribeAccount, SubscribeOrders, SubscribeTrades, SubscribeQuote
    и по одному SubscribeBars на каждую уникальную пару (ticker, timeframe),
    с резервным WebSocket (wss://api.finam.ru/ws) и авто-возвратом на gRPC.
    """

    WS_URL = FINAM_WS_URL
    GRPC_FAILBACK_INTERVAL = 60.0
    FAST_GRPC_RETRIES = 2
    WS_JWT_ROTATE_INTERVAL = 720.0
    WS_PING_INTERVAL = 15.0
    RECONNECT_DELAY = 5.0

    def __init__(
        self,
        client_id: str,
        token_provider: Callable[..., Optional[str]],
        account_id: Optional[str],
        adapter: Optional[Any],
        dispatcher: Dispatcher,
        candle_cls: Any = Candle,
    ):
        self.client_id = client_id
        self.token_provider = token_provider
        self.account_id = (account_id or "").strip()
        self.adapter = adapter
        self.dispatcher = dispatcher
        self.candle_cls = candle_cls

        self._lock = threading.RLock()
        self._bar_subs: Dict[Tuple[str, str], Set[FinamRegistration]] = {}
        self._quote_subs: Dict[str, Set[FinamRegistration]] = {}
        self._order_proxies: Set[Any] = set()
        self._trade_proxies: Set[Any] = set()
        self._account_proxies: Set[Any] = set()
        self._proxy_regs: Dict[Any, List[FinamRegistration]] = {}
        self._ticker_class_codes: Dict[str, str] = {}

        # Кэш последних цен и свечей (по тикеру / паре)
        self.last: Dict[str, Tuple[float, float]] = {}
        self._last_candles: Dict[Tuple[str, str], Any] = {}

        # Состояние gRPC и WebSocket транспорта
        self._is_running = False
        self._using_grpc_stream = False
        self.is_connected = False
        self.orders_stream_connected = False
        self.trades_stream_connected = False
        self.account_stream_connected = False
        self.transport_mode: str = "grpc"
        self.last_reconnect_ts: float = 0.0

        self._master_thread: Optional[threading.Thread] = None
        self._grpc_client: Optional[Any] = None
        self._quote_stream: Optional[Any] = None
        self._quote_generation: int = 0
        self._bars_handles: Dict[Tuple[str, str], _BarsStreamHandle] = {}
        self._account_stream: Optional[Any] = None
        self._orders_stream: Optional[Any] = None
        self._trades_stream: Optional[Any] = None
        self._bidi_stream: Optional[Any] = None

        self._ws: Optional[Any] = None
        self._ws_cmd_queue: "queue.Queue[Tuple[str, Any]]" = queue.Queue()
        self._ws_active_quotes: Set[str] = set()
        self._ws_active_bars: Set[Tuple[str, str]] = set()
        self._last_jwt: Optional[str] = None
        self._jwt_connected_time: float = 0.0

        self._reconnects: int = 0
        self._events_dispatched: int = 0
        self._consecutive_failures: int = 0
        self._last_ws_err_log_ts: float = 0.0
        self._RECONNECT_BACKOFF_STEPS = (5.0, 15.0, 30.0, 60.0)

    def _sleep_interruptible(self, seconds: float) -> None:
        end_ts = time.time() + max(0.0, float(seconds))
        while self._is_running and time.time() < end_ts:
            time.sleep(min(0.5, max(0.05, end_ts - time.time())))

    def _next_reconnect_delay(self) -> float:
        self._consecutive_failures += 1
        idx = min(self._consecutive_failures - 1, len(self._RECONNECT_BACKOFF_STEPS) - 1)
        return self._RECONNECT_BACKOFF_STEPS[idx]

    def _log_ws_error_throttled(self, msg: str) -> None:
        now = time.time()
        if self._consecutive_failures <= 1 or (now - self._last_ws_err_log_ts) >= 300.0:
            self._last_ws_err_log_ts = now
            log.warning(msg)
        else:
            log.debug(msg)

    def _get_account_id(self) -> str:
        if self.account_id:
            return self.account_id
        if self.adapter is not None:
            acc = str(getattr(self.adapter, "client_id", "") or getattr(self.adapter, "account_id", "") or "").strip()
            if acc:
                self.account_id = acc
                return acc
        return ""

    def _ensure_started(self) -> None:
        if self._is_running and self._master_thread and self._master_thread.is_alive():
            return
        self._is_running = True
        self._master_thread = threading.Thread(
            target=self._master_stream_loop,
            name=f"FinamHub-{self.client_id[:20]}",
            daemon=True,
        )
        self._master_thread.start()
        log.info(f"[{self.client_id}] запущен общий gRPC/WS-хаб Финам (счёт: {self._get_account_id() or 'авто'})")

    def _resolve_ticker_class_code(self, ticker: str, symbol: str = "") -> str:
        if "@RTSX" in str(symbol or "").upper():
            return "SPBFUT"
        clean = (ticker or "").split("@")[0].strip().upper()
        if clean:
            cc = self._ticker_class_codes.get(clean)
            if cc:
                return "SPBFUT" if cc in ("SPBFUT", "RFUD", "FORTS", "RTSX", "FUT", "FUTURES") else cc
            if self.adapter is not None and hasattr(self.adapter, "_ticker_class_cache"):
                acc_cc = str(getattr(self.adapter, "_ticker_class_cache", {}).get(clean) or "").strip().upper()
                if acc_cc:
                    return "SPBFUT" if acc_cc in ("SPBFUT", "RFUD", "FORTS", "RTSX", "FUT", "FUTURES") else acc_cc
        return "TQBR"

    def _resolve_finam_symbol(self, ticker: str) -> str:
        clean = (ticker or "").split("@")[0].strip().upper()
        cc = self._ticker_class_codes.get(clean)
        return _format_finam_symbol(ticker, class_code=cc, adapter=self.adapter)

    def register(self, reg: FinamRegistration) -> None:
        need_bar_start = False
        need_quote_refresh = False
        cached_candle = None
        cached_price: Optional[float] = None

        with self._lock:
            self._proxy_regs.setdefault(reg.proxy, []).append(reg)
            reg_cc = str(getattr(reg, "class_code", "") or "").strip().upper()
            if reg.ticker and reg_cc:
                norm_cc = "SPBFUT" if reg_cc in ("SPBFUT", "RFUD", "FORTS", "RTSX", "FUT", "FUTURES") else reg_cc
                if reg.ticker not in self._ticker_class_codes or norm_cc == "SPBFUT":
                    self._ticker_class_codes[reg.ticker] = norm_cc
                if self.adapter is not None and hasattr(self.adapter, "_ticker_class_cache") and norm_cc == "SPBFUT":
                    self.adapter._ticker_class_cache[reg.ticker] = "SPBFUT"
                    if hasattr(self.adapter, "_ticker_symbol_cache"):
                        self.adapter._ticker_symbol_cache[reg.ticker] = f"{reg.ticker}@RTSX"

            if reg.candles:
                bkey = (reg.ticker, reg.timeframe)
                bset = self._bar_subs.setdefault(bkey, set())
                was_empty = len(bset) == 0
                bset.add(reg)
                if was_empty:
                    need_bar_start = True
                else:
                    cached_candle = self._last_candles.get(bkey)

            if reg.price or reg.orderbook:
                qset = self._quote_subs.setdefault(reg.ticker, set())
                was_empty = len(qset) == 0
                qset.add(reg)
                if was_empty:
                    need_quote_refresh = True
                else:
                    rec = self.last.get(reg.ticker)
                    if rec and (time.time() - rec[1]) <= 60.0:
                        cached_price = rec[0]

            if reg.orders:
                self._order_proxies.add(reg.proxy)
            if reg.trades:
                self._trade_proxies.add(reg.proxy)
            if reg.account:
                self._account_proxies.add(reg.proxy)

            self._ensure_started()

            # Если gRPC уже активен — динамически запускаем недостающий поток SubscribeBars и обновляем SubscribeQuote
            if self._using_grpc_stream and self._grpc_client is not None:
                if need_bar_start:
                    self._start_grpc_bars_worker_locked(self._grpc_client, reg.ticker, reg.timeframe)
                if need_quote_refresh:
                    self._trigger_quote_stream_refresh_locked()

        if need_bar_start:
            self._ws_cmd_queue.put(("sub_bar", (reg.ticker, reg.timeframe)))
        if need_quote_refresh:
            self._ws_cmd_queue.put(("sub_quote", reg.ticker))

        # Прогреваем поздно подключившегося робота кэшированными данными
        if cached_candle is not None and reg.proxy.on_candle_update:
            self._submit_to_proxy(reg.proxy, reg.proxy.on_candle_update, (cached_candle,), reg.ticker, droppable=False)
        if cached_price and cached_price > 0 and reg.proxy.on_price_update:
            self._submit_to_proxy(reg.proxy, reg.proxy.on_price_update, (cached_price,), reg.ticker, droppable=True)

    def unregister(self, proxy: Any) -> bool:
        """Отписывает прокси робота. Возвращает True, если активных роботов на счёте не осталось."""
        unsub_bars: List[Tuple[str, str]] = []
        unsub_quotes: List[str] = []
        handles_to_cancel: List[_BarsStreamHandle] = []

        with self._lock:
            regs = self._proxy_regs.pop(proxy, [])
            self._order_proxies.discard(proxy)
            self._trade_proxies.discard(proxy)
            self._account_proxies.discard(proxy)

            for reg in regs:
                if reg.candles:
                    bkey = (reg.ticker, reg.timeframe)
                    bset = self._bar_subs.get(bkey)
                    if bset is not None:
                        bset.discard(reg)
                        if not bset:
                            self._bar_subs.pop(bkey, None)
                            self._last_candles.pop(bkey, None)
                            unsub_bars.append(bkey)
                            h = self._bars_handles.pop(bkey, None)
                            if h is not None:
                                handles_to_cancel.append(h)

                if reg.price or reg.orderbook:
                    qset = self._quote_subs.get(reg.ticker)
                    if qset is not None:
                        qset.discard(reg)
                        if not qset:
                            self._quote_subs.pop(reg.ticker, None)
                            unsub_quotes.append(reg.ticker)

            if unsub_quotes and self._using_grpc_stream:
                self._trigger_quote_stream_refresh_locked()

            is_empty = len(self._proxy_regs) == 0

        for h in handles_to_cancel:
            h.cancel()
        for bkey in unsub_bars:
            self._ws_cmd_queue.put(("unsub_bar", bkey))
        for tkr in unsub_quotes:
            self._ws_cmd_queue.put(("unsub_quote", tkr))

        return is_empty

    def stop(self) -> None:
        self._is_running = False
        self._using_grpc_stream = False
        self.is_connected = False
        self.orders_stream_connected = False
        self.trades_stream_connected = False
        self.account_stream_connected = False
        self._ws_cmd_queue.put(("stop", None))

        with self._lock:
            bar_handles = list(self._bars_handles.values())
            self._bars_handles.clear()
            streams = (
                self._quote_stream,
                self._account_stream,
                self._orders_stream,
                self._trades_stream,
                self._bidi_stream,
            )
            self._quote_stream = None
            self._account_stream = None
            self._orders_stream = None
            self._trades_stream = None
            self._bidi_stream = None

        for h in bar_handles:
            h.cancel()
        for st in streams:
            if st is not None and hasattr(st, "cancel"):
                try:
                    st.cancel()
                except Exception:
                    pass

        ws = self._ws
        if ws is not None:
            try:
                if self._last_jwt:
                    ws.send(json.dumps({"action": "UNSUBSCRIBE_ALL", "token": self._last_jwt}))
            except Exception:
                pass
            try:
                ws.close()
            except Exception:
                pass
            self._ws = None

        if self._master_thread and self._master_thread.is_alive() and self._master_thread is not threading.current_thread():
            self._master_thread.join(timeout=3.0)
        self._master_thread = None
        log.info(f"[{self.client_id}] общий gRPC/WS-хаб Финам остановлен")

    @property
    def bar_subscription_count(self) -> int:
        with self._lock:
            return len(self._bar_subs)

    @property
    def quote_subscription_count(self) -> int:
        with self._lock:
            return len(self._quote_subs)

    @property
    def registration_count(self) -> int:
        with self._lock:
            return sum(len(v) for v in self._proxy_regs.values())

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            bars = [f"{t}:{tf}" for t, tf in sorted(self._bar_subs.keys())]
            quotes = sorted(self._quote_subs.keys())
            robots = len(self._proxy_regs)
        return {
            "client": self.client_id,
            "account_id": self._get_account_id() or None,
            "transport": self.transport_mode,
            "connected": self.is_connected,
            "account_stream_connected": self.account_stream_connected,
            "orders_stream_connected": self.orders_stream_connected,
            "trades_stream_connected": self.trades_stream_connected,
            "robots": robots,
            "bar_subscriptions": len(bars),
            "quote_subscriptions": len(quotes),
            "bars": bars,
            "quotes": quotes,
            "reconnects": self._reconnects,
            "events_dispatched": self._events_dispatched,
        }

    # ------------------------------------------------------------------
    # Диспетчеризация событий роботам
    # ------------------------------------------------------------------
    def _submit_to_proxy(self, proxy: Any, fn: Callable, args: tuple, ticker: str, droppable: bool) -> None:
        self._events_dispatched += 1
        self.dispatcher.submit(
            proxy.key,
            proxy.label,
            proxy.client,
            fn,
            args,
            ticker,
            droppable=droppable,
            bot_id=proxy.bot_id,
            user_id=proxy.user_id,
            bot_log_path=proxy.bot_log_path,
        )

    def _update_price_cache(self, ticker: str, price: float) -> None:
        if not ticker or not price or price <= 0:
            return
        self.last[ticker] = (float(price), time.time())
        if self.adapter is not None and hasattr(self.adapter, "update_cached_stream_price"):
            try:
                self.adapter.update_cached_stream_price(float(price), ticker=ticker)
            except Exception:
                pass

    def _dispatch_price(self, ticker: str, price: float, orderbook: Optional[Dict[str, Any]] = None) -> None:
        tkr = (ticker or "").split("@")[0].strip().upper()
        if not tkr:
            return
        if price and price > 0:
            self._update_price_cache(tkr, price)
        with self._lock:
            regs = list(self._quote_subs.get(tkr, ()))
        for reg in regs:
            if price and price > 0 and reg.price and reg.proxy.on_price_update:
                self._submit_to_proxy(reg.proxy, reg.proxy.on_price_update, (price,), tkr, droppable=True)
            if orderbook is not None and reg.orderbook and reg.proxy.on_orderbook_update:
                self._submit_to_proxy(reg.proxy, reg.proxy.on_orderbook_update, (orderbook,), tkr, droppable=True)

    def _dispatch_bar(self, ticker: str, tf_str: str, candle: Any) -> None:
        tkr = (ticker or "").split("@")[0].strip().upper()
        if not tkr or candle is None:
            return
        tf_norm = _norm_finam_tf(tf_str)
        if getattr(candle, "close", 0.0) > 0:
            self._update_price_cache(tkr, candle.close)
        with self._lock:
            self._last_candles[(tkr, tf_norm)] = candle
            regs = list(self._bar_subs.get((tkr, tf_norm), ()))
        for reg in regs:
            if reg.candles and reg.proxy.on_candle_update:
                self._submit_to_proxy(reg.proxy, reg.proxy.on_candle_update, (candle,), tkr, droppable=False)
            if getattr(candle, "close", 0.0) > 0 and reg.price and reg.proxy.on_price_update:
                self._submit_to_proxy(reg.proxy, reg.proxy.on_price_update, (candle.close,), tkr, droppable=True)

    def _dispatch_order_event(self, order_event: Dict[str, Any]) -> None:
        ticker = str(order_event.get("ticker") or "").split("@")[0].strip().upper()
        with self._lock:
            proxies = list(self._order_proxies)
        for proxy in proxies:
            if not proxy.on_order_update:
                continue
            if ticker and proxy._tickers and ticker not in proxy._tickers:
                continue
            self._submit_to_proxy(proxy, proxy.on_order_update, (order_event,), ticker, droppable=False)

    def _dispatch_trade_event(self, trade_event: Dict[str, Any]) -> None:
        ticker = str(trade_event.get("ticker") or "").split("@")[0].strip().upper()
        with self._lock:
            proxies = list(self._trade_proxies)
        for proxy in proxies:
            if not proxy.on_trade_update:
                continue
            if ticker and proxy._tickers and ticker not in proxy._tickers:
                continue
            self._submit_to_proxy(proxy, proxy.on_trade_update, (trade_event,), ticker, droppable=False)

    def _dispatch_grpc_account(self, acc_resp: Any) -> None:
        if not acc_resp:
            return
        try:
            acc_obj = getattr(acc_resp, "account", None) or acc_resp
            try:
                from .adapters.finam_adapter import _extract_finam_account_balance
                rub_val, equity, _ = _extract_finam_account_balance(acc_obj)
            except Exception:
                equity = _parse_finam_decimal(getattr(acc_obj, "equity", None), 0.0)
                rub_val = 0.0
                has_margin_blocked = False
                cash_list = getattr(acc_obj, "cash", None)
                if cash_list:
                    for c in cash_list:
                        cur = str(getattr(c, "currency_code", "") or getattr(c, "currency", "") or "").upper()
                        if cur == "RUB" or not cur:
                            rub_val = _parse_finam_decimal(c, 0.0)
                            break

                pforts = getattr(acc_obj, "portfolio_forts", None)
                if pforts is not None:
                    forts_avail = _parse_finam_decimal(getattr(pforts, "available_cash", None), 0.0)
                    forts_res = _parse_finam_decimal(getattr(pforts, "money_reserved", None), 0.0)
                    if forts_res > 0:
                        has_margin_blocked = True
                    if forts_avail > 0 or (rub_val == 0.0 and forts_res > 0):
                        rub_val = forts_avail

                pmc = getattr(acc_obj, "portfolio_mc", None)
                if pmc is not None:
                    mc_avail = _parse_finam_decimal(getattr(pmc, "available_cash", None), 0.0)
                    mc_im = _parse_finam_decimal(getattr(pmc, "initial_margin", None), 0.0)
                    if mc_im > 0:
                        has_margin_blocked = True
                    if rub_val == 0.0 and (mc_avail > 0 or mc_im > 0):
                        rub_val = mc_avail
                    elif rub_val > 0.0 and mc_im > 0 and 0.0 < mc_avail < rub_val:
                        rub_val = mc_avail

                if rub_val == 0.0 and equity > 0 and not has_margin_blocked:
                    rub_val = equity
                if equity == 0.0 and rub_val > 0:
                    equity = rub_val

            raw_positions = getattr(acc_obj, "positions", None)
            parsed_positions: List[Dict[str, Any]] = []
            if raw_positions is not None:
                for pos in raw_positions:
                    sym = str(getattr(pos, "symbol", "") or "").strip().upper()
                    ticker = sym.split("@")[0]
                    if not ticker:
                        continue
                    qty = _parse_finam_decimal(getattr(pos, "quantity", None), 0.0)
                    avg_p = _parse_finam_decimal(getattr(pos, "average_price", None), 0.0)
                    cur_p = _parse_finam_decimal(getattr(pos, "current_price", None), 0.0) or avg_p
                    pnl = _parse_finam_decimal(getattr(pos, "unrealized_pnl", None), 0.0)
                    daily_pnl = _parse_finam_decimal(getattr(pos, "daily_pnl", None), 0.0)
                    maint_margin = _parse_finam_decimal(getattr(pos, "maintenance_margin", None), 0.0)
                    is_forts_pos = ("@RTSX" in sym) or (maint_margin > 0)
                    parsed_positions.append({
                        "ticker": ticker,
                        "symbol": sym,
                        "quantity": qty,
                        "average_price": avg_p,
                        "current_price": cur_p,
                        "unrealized_pnl": pnl,
                        "daily_pnl": daily_pnl,
                        "maintenance_margin": maint_margin,
                        "class_code": "SPBFUT" if is_forts_pos else "",
                        "term": "T0" if is_forts_pos else "T1",
                    })

            if self.adapter is not None and hasattr(self.adapter, "update_account_from_stream"):
                self.adapter.update_account_from_stream(
                    available_rub=rub_val,
                    equity_rub=equity,
                    positions_data=parsed_positions,
                )

            with self._lock:
                acc_proxies = list(self._account_proxies)
            if acc_proxies:
                acc_event = {
                    "account_id": self._get_account_id(),
                    "available_rub": rub_val,
                    "equity_rub": equity,
                    "positions": parsed_positions,
                }
                for proxy in acc_proxies:
                    if proxy.on_account_update:
                        self._submit_to_proxy(proxy, proxy.on_account_update, (acc_event,), "", droppable=True)
        except Exception as e:
            log.debug(f"[{self.client_id}] ошибка разбора SubscribeAccount: {e}")

    def _dispatch_grpc_order_state(self, st: Any) -> None:
        if st is None:
            return
        oid = str(getattr(st, "order_id", "") or "").strip()
        ord_msg = getattr(st, "order", None)
        cid = str(getattr(ord_msg, "client_order_id", "") or "").strip()
        acc_id = str(getattr(ord_msg, "account_id", "") or self._get_account_id()).strip()
        sym = str(getattr(ord_msg, "symbol", "") or "").strip()
        ticker = sym.split("@")[0].strip().upper() if sym else ""

        if self.adapter is not None and hasattr(self.adapter, "record_order_mapping") and oid and cid:
            self.adapter.record_order_mapping(oid, cid)
        elif not cid and oid and self.adapter is not None and hasattr(self.adapter, "_order_to_client_id"):
            cid = str(getattr(self.adapter, "_order_to_client_id", {}).get(oid, "") or "")

        status_str = _enum_to_name(getattr(st, "status", None), GrpcOrderStatus)
        side_str = _enum_to_name(getattr(ord_msg, "side", None), GrpcSide)
        init_qty = _parse_finam_decimal(getattr(st, "initial_quantity", None) or getattr(ord_msg, "quantity", None), 0.0)
        exec_qty = _parse_finam_decimal(getattr(st, "executed_quantity", None), 0.0)
        rem_qty = _parse_finam_decimal(getattr(st, "remaining_quantity", None), 0.0)
        limit_p = _parse_finam_decimal(getattr(ord_msg, "limit_price", None), 0.0)
        err_desc = _extract_string_value(getattr(st, "status_description", None))

        avg_p = limit_p
        comm = 0.0
        is_partial_st = "PARTIAL" in str(status_str or "").upper()
        if self.adapter is not None and hasattr(self.adapter, "get_cached_order_trade_stats") and oid:
            t_qty, t_avg_p, t_comm = self.adapter.get_cached_order_trade_stats(oid)
            if (not is_partial_st or exec_qty <= 0) and t_qty > exec_qty:
                exec_qty = t_qty
            if t_avg_p > 0:
                avg_p = t_avg_p
            comm = t_comm

        order_event = {
            "order_id": oid,
            "client_order_id": cid or oid,
            "account_id": acc_id,
            "symbol": sym,
            "ticker": ticker,
            "status": status_str,
            "side": side_str,
            "initial_quantity": init_qty,
            "executed_quantity": exec_qty,
            "remaining_quantity": rem_qty,
            "limit_price": limit_p,
            "avg_price": avg_p,
            "commission": comm,
            "status_description": err_desc,
        }
        self._dispatch_order_event(order_event)

    def _dispatch_grpc_trade(self, tr: Any) -> None:
        if tr is None:
            return
        trade_id = str(getattr(tr, "trade_id", "") or "").strip()
        oid = str(getattr(tr, "order_id", "") or "").strip()
        acc_id = str(getattr(tr, "account_id", "") or self._get_account_id()).strip()
        sym = str(getattr(tr, "symbol", "") or "").strip()
        ticker = sym.split("@")[0].strip().upper() if sym else ""
        price = _parse_finam_decimal(getattr(tr, "price", None), 0.0)
        size = _parse_finam_decimal(getattr(tr, "size", None) or getattr(tr, "quantity", None), 0.0)
        comm = _parse_finam_decimal(getattr(tr, "commission", None), 0.0)
        side_str = _enum_to_name(getattr(tr, "side", None), GrpcSide)

        if self.adapter is not None and hasattr(self.adapter, "record_trade_execution") and oid and price > 0 and size > 0:
            self.adapter.record_trade_execution(
                order_id=oid,
                trade_id=trade_id,
                price=price,
                qty=size,
                commission=comm,
            )

        cid = ""
        if self.adapter is not None and hasattr(self.adapter, "_order_to_client_id") and oid:
            cid = str(getattr(self.adapter, "_order_to_client_id", {}).get(oid, "") or "")

        trade_event = {
            "trade_id": trade_id,
            "order_id": oid,
            "client_order_id": cid or oid,
            "account_id": acc_id,
            "symbol": sym,
            "ticker": ticker,
            "price": price,
            "quantity": size,
            "commission": comm,
            "side": side_str,
        }
        self._dispatch_trade_event(trade_event)

    # ------------------------------------------------------------------
    # gRPC Streaming (ведущий канал) + Failback
    # ------------------------------------------------------------------
    def _get_active_grpc_client(self, force_restore: bool = False) -> Optional[Any]:
        if self.adapter is not None:
            if force_restore and hasattr(self.adapter, "probe_or_restore_grpc"):
                try:
                    self.adapter.probe_or_restore_grpc(force=True)
                except Exception:
                    pass
            if hasattr(self.adapter, "get_grpc_client"):
                client = self.adapter.get_grpc_client()
                if client is not None:
                    return client
        return None

    def _probe_grpc_ready(self) -> bool:
        if not GRPC_AVAILABLE or self.adapter is None:
            return False
        try:
            if hasattr(self.adapter, "probe_or_restore_grpc"):
                return bool(self.adapter.probe_or_restore_grpc(force=True))
            return self._get_active_grpc_client(force_restore=True) is not None
        except Exception:
            return False

    def _trigger_quote_stream_refresh_locked(self) -> None:
        self._quote_generation += 1
        qs = self._quote_stream
        if qs is not None and hasattr(qs, "cancel"):
            try:
                qs.cancel()
            except Exception:
                pass

    def _start_grpc_bars_worker_locked(self, client: Any, ticker: str, tf_str: str) -> None:
        bkey = (ticker, tf_str)
        existing = self._bars_handles.get(bkey)
        if existing is not None and existing.thread and existing.thread.is_alive() and not existing.stop_event.is_set():
            return

        handle = _BarsStreamHandle(ticker, tf_str)
        self._bars_handles[bkey] = handle
        sym = self._resolve_finam_symbol(ticker)
        bar_cc = self._resolve_ticker_class_code(ticker, sym)
        finam_tf_name = FINAM_TIMEFRAME_MAP.get(tf_str, "TIME_FRAME_M5")
        grpc_tf = getattr(GrpcTimeFrame, finam_tf_name, GrpcTimeFrame.TIME_FRAME_M5) if GrpcTimeFrame is not None else None
        interval_mins = FINAM_TIMEFRAME_MINUTES.get(finam_tf_name, 5)

        def _bars_loop():
            while self._is_running and self._using_grpc_stream and not handle.stop_event.is_set():
                try:
                    stream = client.market_data.SubscribeBars(SubscribeBarsRequest(symbol=sym, timeframe=grpc_tf))
                    handle.stream = stream
                    log.info(f"[{self.client_id}] 📡 gRPC SubscribeBars активен: {sym} ({tf_str})")
                    for resp in stream:
                        if not self._is_running or not self._using_grpc_stream or handle.stop_event.is_set():
                            break
                        for b in getattr(resp, "bars", []):
                            cl = _parse_finam_decimal(b.close)
                            if cl <= 0:
                                continue
                            dt = b.timestamp.ToDatetime().replace(tzinfo=timezone.utc) if b.timestamp else datetime.now(timezone.utc)
                            candle = self.candle_cls(
                                ticker=ticker,
                                class_code=bar_cc,
                                interval=interval_mins,
                                open=_parse_finam_decimal(b.open, cl),
                                high=_parse_finam_decimal(b.high, cl),
                                low=_parse_finam_decimal(b.low, cl),
                                close=cl,
                                volume=int(_parse_finam_decimal(b.volume, 0)),
                                timestamp=dt,
                                datetime_start=dt,
                            )
                            self._dispatch_bar(ticker, tf_str, candle)
                except Exception as e:
                    if handle.stop_event.is_set() or not self._is_running or not self._using_grpc_stream:
                        break
                    log.debug(f"[{self.client_id}] gRPC SubscribeBars {sym} ({tf_str}) переподключение: {e}")
                    handle.stop_event.wait(3.0)
                finally:
                    handle.stream = None

        t = threading.Thread(
            target=_bars_loop,
            daemon=True,
            name=f"FinamHub-Bars-{ticker}-{tf_str}",
        )
        handle.thread = t
        t.start()

    def _master_stream_loop(self) -> None:
        while self._is_running:
            if GRPC_AVAILABLE:
                grpc_had_client = False
                for grpc_attempt in range(self.FAST_GRPC_RETRIES):
                    if not self._is_running:
                        break
                    client = self._get_active_grpc_client(force_restore=(grpc_attempt > 0))
                    if client is None:
                        break
                    grpc_had_client = True
                    stream_started_at = time.time()
                    try:
                        log.info(
                            f"[{self.client_id}] 🌐 запуск ведущего gRPC-хаба Финам "
                            f"(попытка {grpc_attempt + 1}/{self.FAST_GRPC_RETRIES})..."
                        )
                        self._grpc_client = client
                        self._using_grpc_stream = True
                        self.transport_mode = "grpc"
                        self._run_grpc_streaming(client)
                    except Exception as grpc_err:
                        log.warning(f"[{self.client_id}] ошибка gRPC-хаба Финам: {grpc_err}")
                    finally:
                        self._using_grpc_stream = False
                        self._grpc_client = None
                        self.is_connected = False
                        self.orders_stream_connected = False
                        self.trades_stream_connected = False
                        self.account_stream_connected = False
                        with self._lock:
                            handles = list(self._bars_handles.values())
                            self._bars_handles.clear()
                        for h in handles:
                            h.cancel()

                    if not self._is_running:
                        break
                    if time.time() - stream_started_at > 30.0:
                        self._consecutive_failures = 0
                        self._sleep_interruptible(1.0)
                        break
                    if grpc_attempt + 1 < self.FAST_GRPC_RETRIES:
                        self._sleep_interruptible(1.5)
                else:
                    if self._is_running and grpc_had_client:
                        log.info(f"[{self.client_id}] 🌐 переключение хаба Финам на резервный WebSocket (авто-возврат на gRPC через 60с)...")
                        ws_ok = False
                        try:
                            self.transport_mode = "ws"
                            ws_ok = self._run_websocket_streaming()
                        except Exception as ws_err:
                            self._log_ws_error_throttled(f"[{self.client_id}] ошибка резервного WS Финам: {ws_err}")
                        if ws_ok:
                            self._consecutive_failures = 0
                            delay = self.RECONNECT_DELAY
                        else:
                            delay = self._next_reconnect_delay()
                        if not self._is_running:
                            break
                        self._sleep_interruptible(delay)
                        continue

                if self._get_active_grpc_client() is None and self._is_running:
                    ws_ok = False
                    try:
                        self.transport_mode = "ws"
                        ws_ok = self._run_websocket_streaming()
                    except Exception as ws_err:
                        self._log_ws_error_throttled(f"[{self.client_id}] ошибка WS Финам: {ws_err}")
                    if ws_ok:
                        self._consecutive_failures = 0
                        delay = self.RECONNECT_DELAY
                    else:
                        delay = self._next_reconnect_delay()
                    if not self._is_running:
                        break
                    self._sleep_interruptible(delay)
            else:
                ws_ok = False
                try:
                    self.transport_mode = "ws"
                    ws_ok = self._run_websocket_streaming()
                except Exception as ws_err:
                    self._log_ws_error_throttled(f"[{self.client_id}] ошибка WS Финам: {ws_err}")
                if ws_ok:
                    self._consecutive_failures = 0
                    delay = self.RECONNECT_DELAY
                else:
                    delay = self._next_reconnect_delay()
                if not self._is_running:
                    break
                self._sleep_interruptible(delay)

    def _run_grpc_streaming(self, client: Any) -> None:
        acc_id = self._get_account_id()
        self.is_connected = True
        self.last_reconnect_ts = time.time()
        self._reconnects += 1
        quote_fatal_error: List[Optional[str]] = [None]

        # 1. Единый поток котировок SubscribeQuote на все тикеры счёта (с динамическим обновлением списка)
        def quote_listener():
            while self._is_running and self._using_grpc_stream:
                with self._lock:
                    gen = self._quote_generation
                    tickers = sorted(self._quote_subs.keys())
                symbols = [self._resolve_finam_symbol(t) for t in tickers if t]
                if not symbols:
                    time.sleep(0.5)
                    continue
                try:
                    q_stream = client.market_data.SubscribeQuote(SubscribeQuoteRequest(symbols=symbols))
                    with self._lock:
                        self._quote_stream = q_stream
                    log.info(f"[{self.client_id}] ✅ gRPC SubscribeQuote активен для {symbols}")
                    for tick in q_stream:
                        if not self._is_running or not self._using_grpc_stream:
                            break
                        if tick and hasattr(tick, "quote") and tick.quote:
                            raw_quote = tick.quote
                            quotes_iter = (
                                raw_quote
                                if hasattr(raw_quote, "__iter__") and not hasattr(raw_quote, "last")
                                else [raw_quote]
                            )
                            for q in quotes_iter:
                                if not q:
                                    continue
                                q_sym_raw = str(getattr(q, "symbol", "") or (symbols[0] if len(symbols) == 1 else ""))
                                q_tkr = q_sym_raw.split("@")[0].strip().upper()
                                if not q_tkr:
                                    continue
                                last_p = _parse_finam_decimal(getattr(q, "last", None))
                                bid_p = _parse_finam_decimal(getattr(q, "bid", None))
                                ask_p = _parse_finam_decimal(getattr(q, "ask", None))
                                close_p = _parse_finam_decimal(getattr(q, "close", None))
                                price = last_p or close_p
                                if price <= 0 and bid_p > 0 and ask_p > 0 and ask_p >= bid_p:
                                    if (ask_p - bid_p) / bid_p <= 0.02:
                                        mid_p = (bid_p + ask_p) / 2.0
                                        prev_rec = self.last.get(q_tkr)
                                        ad_ref = (
                                            self.adapter.get_cached_stream_price(q_tkr, max_age=3600.0)
                                            if (self.adapter and hasattr(self.adapter, "get_cached_stream_price"))
                                            else None
                                        )
                                        ref_p = (prev_rec[0] if prev_rec else None) or ad_ref
                                        if not ref_p or ref_p <= 0 or abs(mid_p - ref_p) / ref_p <= 0.05:
                                            price = mid_p

                                ob_dict = None
                                if bid_p > 0 or ask_p > 0:
                                    ob_dict = {
                                        "ticker": q_tkr,
                                        "classCode": self._resolve_ticker_class_code(q_tkr, q_sym_raw),
                                        "depth": 1,
                                        "dateTime": datetime.now(timezone.utc).isoformat(),
                                        "bids": [{"price": bid_p, "quantity": int(_parse_finam_decimal(getattr(q, "bid_size", 1), 1))}] if bid_p > 0 else [],
                                        "asks": [{"price": ask_p, "quantity": int(_parse_finam_decimal(getattr(q, "ask_size", 1), 1))}] if ask_p > 0 else [],
                                        "bidVolume": 1 if bid_p > 0 else 0,
                                        "askVolume": 1 if ask_p > 0 else 0,
                                    }
                                if price > 0 or ob_dict is not None:
                                    self._dispatch_price(q_tkr, price, orderbook=ob_dict)
                except Exception as e:
                    with self._lock:
                        gen_changed = self._quote_generation != gen
                    if gen_changed and self._is_running and self._using_grpc_stream:
                        # Плановое переоткрытие SubscribeQuote из-за добавления/удаления тикера
                        continue
                    err_str = str(e).strip()
                    if hasattr(e, "code") and callable(getattr(e, "code", None)):
                        try:
                            details = e.details() if hasattr(e, "details") and callable(e.details) else err_str
                            err_str = f"{e.code().name}: {details}"
                        except Exception:
                            pass
                    quote_fatal_error[0] = err_str or type(e).__name__
                    log.debug(f"[{self.client_id}] gRPC SubscribeQuote завершён: {quote_fatal_error[0]}")
                    return
                finally:
                    with self._lock:
                        self._quote_stream = None

                with self._lock:
                    gen_changed = self._quote_generation != gen
                if not gen_changed:
                    quote_fatal_error[0] = "закрыт сервером"
                    return

        # 2. Единый поток состояния счёта и позиций (SubscribeAccount)
        def account_listener(target_account: str):
            while self._is_running and self._using_grpc_stream:
                try:
                    accounts_svc = getattr(client, "accounts", None)
                    sub_acc_fn = getattr(accounts_svc, "SubscribeAccount", None) if accounts_svc else None
                    if sub_acc_fn is None or SubscribeAccountRequest is None:
                        return
                    acc_stream = sub_acc_fn(SubscribeAccountRequest(account_id=target_account))
                    with self._lock:
                        self._account_stream = acc_stream
                    self.account_stream_connected = True
                    log.info(f"[{self.client_id}] 📡 gRPC SubscribeAccount активен (счёт: {target_account})")
                    for resp in acc_stream:
                        if not self._is_running or not self._using_grpc_stream:
                            break
                        self._dispatch_grpc_account(resp)
                except Exception as e:
                    self.account_stream_connected = False
                    err_s = str(e)
                    if "UNIMPLEMENTED" in err_s:
                        return
                    if ("-2007" in err_s or "Transaq" in err_s) and self.adapter and hasattr(self.adapter, "mark_transaq_disconnected"):
                        self.adapter.mark_transaq_disconnected(err_s)
                    log.debug(f"[{self.client_id}] gRPC SubscribeAccount переподключение: {e}")
                    if self._is_running and self._using_grpc_stream:
                        time.sleep(5.0)
                finally:
                    with self._lock:
                        self._account_stream = None

        # 3. Единые потоки заявок и сделок счёта (SubscribeOrders + SubscribeTrades / SubscribeOrderTrade)
        def _run_combined_order_trade_stream(target_account: str):
            try:
                req_q: "queue.Queue[Optional[Any]]" = queue.Queue()
                sub_req = OrderTradeRequest(
                    action=getattr(OrderTradeRequest, "ACTION_SUBSCRIBE", 0),
                    data_type=getattr(OrderTradeRequest, "DATA_TYPE_ALL", 0),
                    account_id=target_account,
                )
                req_q.put(sub_req)

                def _req_iter() -> Iterator[Any]:
                    while self._is_running and self._using_grpc_stream:
                        try:
                            item = req_q.get(timeout=1.0)
                            if item is None:
                                break
                            yield item
                        except queue.Empty:
                            continue

                bidi_stream = client.orders.SubscribeOrderTrade(_req_iter())
                with self._lock:
                    self._bidi_stream = bidi_stream
                self.orders_stream_connected = True
                self.trades_stream_connected = True
                log.info(f"[{self.client_id}] 📡 gRPC SubscribeOrderTrade активен (счёт: {target_account})")
                for resp in bidi_stream:
                    if not self._is_running or not self._using_grpc_stream:
                        break
                    for tr in getattr(resp, "trades", []):
                        self._dispatch_grpc_trade(tr)
                    for st in getattr(resp, "orders", []):
                        self._dispatch_grpc_order_state(st)
            except Exception as e:
                log.debug(f"[{self.client_id}] gRPC SubscribeOrderTrade завершён: {e}")
            finally:
                with self._lock:
                    self._bidi_stream = None
                self.orders_stream_connected = False
                self.trades_stream_connected = False

        def orders_listener(target_account: str):
            while self._is_running and self._using_grpc_stream:
                try:
                    if hasattr(client.orders, "SubscribeOrders") and SubscribeOrdersRequest is not None:
                        orders_stream = client.orders.SubscribeOrders(SubscribeOrdersRequest(account_id=target_account))
                        with self._lock:
                            self._orders_stream = orders_stream
                        self.orders_stream_connected = True
                        log.info(f"[{self.client_id}] 📡 gRPC SubscribeOrders активен (счёт: {target_account})")
                        for resp in orders_stream:
                            if not self._is_running or not self._using_grpc_stream:
                                break
                            orders_list = getattr(resp, "orders", None)
                            if orders_list is not None:
                                for st in orders_list:
                                    self._dispatch_grpc_order_state(st)
                            elif hasattr(resp, "order_id"):
                                self._dispatch_grpc_order_state(resp)
                    elif hasattr(client.orders, "SubscribeOrderTrade") and OrderTradeRequest is not None:
                        _run_combined_order_trade_stream(target_account)
                        return
                    else:
                        return
                except Exception as e:
                    self.orders_stream_connected = False
                    err_s = str(e)
                    if ("-2007" in err_s or "Transaq" in err_s) and self.adapter and hasattr(self.adapter, "mark_transaq_disconnected"):
                        self.adapter.mark_transaq_disconnected(err_s)
                    if "UNIMPLEMENTED" in err_s and hasattr(client.orders, "SubscribeOrderTrade") and OrderTradeRequest is not None:
                        _run_combined_order_trade_stream(target_account)
                        return
                    log.debug(f"[{self.client_id}] gRPC SubscribeOrders переподключение: {e}")
                    if self._is_running and self._using_grpc_stream:
                        time.sleep(3.0)
                finally:
                    with self._lock:
                        self._orders_stream = None

        def trades_listener(target_account: str):
            while self._is_running and self._using_grpc_stream:
                try:
                    if hasattr(client.orders, "SubscribeTrades") and SubscribeTradesRequest is not None:
                        trades_stream = client.orders.SubscribeTrades(SubscribeTradesRequest(account_id=target_account))
                        with self._lock:
                            self._trades_stream = trades_stream
                        self.trades_stream_connected = True
                        log.info(f"[{self.client_id}] 📡 gRPC SubscribeTrades активен (счёт: {target_account})")
                        for resp in trades_stream:
                            if not self._is_running or not self._using_grpc_stream:
                                break
                            trades_list = getattr(resp, "trades", None)
                            if trades_list is not None:
                                for tr in trades_list:
                                    self._dispatch_grpc_trade(tr)
                            elif hasattr(resp, "trade_id"):
                                self._dispatch_grpc_trade(resp)
                    else:
                        return
                except Exception as e:
                    self.trades_stream_connected = False
                    err_s = str(e)
                    if ("-2007" in err_s or "Transaq" in err_s) and self.adapter and hasattr(self.adapter, "mark_transaq_disconnected"):
                        self.adapter.mark_transaq_disconnected(err_s)
                    log.debug(f"[{self.client_id}] gRPC SubscribeTrades переподключение: {e}")
                    if self._is_running and self._using_grpc_stream:
                        time.sleep(3.0)
                finally:
                    with self._lock:
                        self._trades_stream = None

        q_thread = threading.Thread(target=quote_listener, daemon=True, name=f"FinamHub-Quotes-{self.client_id[:16]}")
        q_thread.start()

        with self._lock:
            bar_keys = list(self._bar_subs.keys())
            for tkr, tf_str in bar_keys:
                self._start_grpc_bars_worker_locked(client, tkr, tf_str)

        if acc_id:
            threading.Thread(target=account_listener, args=(acc_id,), daemon=True, name=f"FinamHub-Acc-{self.client_id[:16]}").start()
            threading.Thread(target=orders_listener, args=(acc_id,), daemon=True, name=f"FinamHub-Ord-{self.client_id[:16]}").start()
            threading.Thread(target=trades_listener, args=(acc_id,), daemon=True, name=f"FinamHub-Trd-{self.client_id[:16]}").start()

        while self._is_running and self._using_grpc_stream:
            time.sleep(1.0)
            if not q_thread.is_alive():
                log.warning(
                    f"[{self.client_id}] ⚠️ поток котировок gRPC Финам завершился "
                    f"({quote_fatal_error[0] or 'stopped'}), переподключение..."
                )
                break

    # ------------------------------------------------------------------
    # Резервный WebSocket (AsyncAPI wss://api.finam.ru/ws) с динамикой
    # ------------------------------------------------------------------
    def _send_ws_all_current(self, ws: Any, token: str) -> None:
        clean_token = token.replace("Bearer ", "").strip()
        self._ws_active_quotes.clear()
        self._ws_active_bars.clear()

        with self._lock:
            q_tickers = sorted(self._quote_subs.keys())
            b_keys = list(self._bar_subs.keys())

        if q_tickers:
            syms = [self._resolve_finam_symbol(t) for t in q_tickers]
            ws.send(json.dumps({
                "action": "SUBSCRIBE",
                "type": "QUOTES",
                "data": {"symbols": syms},
                "token": clean_token,
            }))
            self._ws_active_quotes.update(q_tickers)

        for tkr, tf_str in b_keys:
            finam_tf = FINAM_TIMEFRAME_MAP.get(tf_str, "TIME_FRAME_M5")
            ws.send(json.dumps({
                "action": "SUBSCRIBE",
                "type": "BARS",
                "data": {"symbol": self._resolve_finam_symbol(tkr), "timeframe": finam_tf},
                "token": clean_token,
            }))
            self._ws_active_bars.add((tkr, tf_str))

        acc_id = self._get_account_id()
        if acc_id:
            for stream_type in ("ORDERS", "TRADES"):
                ws.send(json.dumps({
                    "action": "SUBSCRIBE",
                    "type": stream_type,
                    "data": {"account_id": acc_id},
                    "token": clean_token,
                }))
            self.orders_stream_connected = True
            self.trades_stream_connected = True

    def _drain_ws_commands(self, ws: Any, token: str) -> bool:
        clean_token = token.replace("Bearer ", "").strip()
        while True:
            try:
                cmd, payload = self._ws_cmd_queue.get_nowait()
            except queue.Empty:
                return True
            if cmd == "stop":
                return False
            if cmd == "sub_quote":
                tkr = payload
                with self._lock:
                    needed = bool(self._quote_subs.get(tkr))
                if needed and tkr not in self._ws_active_quotes:
                    ws.send(json.dumps({
                        "action": "SUBSCRIBE",
                        "type": "QUOTES",
                        "data": {"symbols": [self._resolve_finam_symbol(tkr)]},
                        "token": clean_token,
                    }))
                    self._ws_active_quotes.add(tkr)
            elif cmd == "unsub_quote":
                tkr = payload
                with self._lock:
                    needed = bool(self._quote_subs.get(tkr))
                if not needed and tkr in self._ws_active_quotes:
                    self._ws_active_quotes.discard(tkr)
                    try:
                        ws.send(json.dumps({
                            "action": "UNSUBSCRIBE",
                            "type": "QUOTES",
                            "data": {"symbols": [self._resolve_finam_symbol(tkr)]},
                            "token": clean_token,
                        }))
                    except Exception:
                        pass
            elif cmd == "sub_bar":
                bkey = payload
                tkr, tf_str = bkey
                with self._lock:
                    needed = bool(self._bar_subs.get(bkey))
                if needed and bkey not in self._ws_active_bars:
                    finam_tf = FINAM_TIMEFRAME_MAP.get(tf_str, "TIME_FRAME_M5")
                    ws.send(json.dumps({
                        "action": "SUBSCRIBE",
                        "type": "BARS",
                        "data": {"symbol": self._resolve_finam_symbol(tkr), "timeframe": finam_tf},
                        "token": clean_token,
                    }))
                    self._ws_active_bars.add(bkey)
            elif cmd == "unsub_bar":
                bkey = payload
                tkr, tf_str = bkey
                with self._lock:
                    needed = bool(self._bar_subs.get(bkey))
                if not needed and bkey in self._ws_active_bars:
                    self._ws_active_bars.discard(bkey)
                    finam_tf = FINAM_TIMEFRAME_MAP.get(tf_str, "TIME_FRAME_M5")
                    try:
                        ws.send(json.dumps({
                            "action": "UNSUBSCRIBE",
                            "type": "BARS",
                            "data": {"symbol": self._resolve_finam_symbol(tkr), "timeframe": finam_tf},
                            "token": clean_token,
                        }))
                    except Exception:
                        pass

    def _run_websocket_streaming(self) -> bool:
        if websocket is None:
            log.error(f"[{self.client_id}] модуль websocket-client не установлен")
            return False

        jwt_token = None
        try:
            jwt_token = self.token_provider() if callable(self.token_provider) else None
        except Exception:
            pass
        if not jwt_token:
            return False

        self._last_jwt = jwt_token
        self._jwt_connected_time = time.time()
        ws_started_at = time.time()
        headers = {
            "Authorization": jwt_token if jwt_token.startswith("Bearer ") else f"Bearer {jwt_token}",
            "User-Agent": "Botik-Trade/1.0",
        }

        try:
            from .tls_utils import get_broker_ws_sslopt
        except ImportError:
            from tls_utils import get_broker_ws_sslopt
        ssl_opts = get_broker_ws_sslopt("finam")
        ws = websocket.WebSocket(sslopt=ssl_opts)
        ws.settimeout(0.25)
        ws.connect(self.WS_URL, header=headers, timeout=10)

        self._ws = ws
        self.is_connected = True
        self.last_reconnect_ts = time.time()
        self._reconnects += 1
        self._consecutive_failures = 0
        log.info(f"[{self.client_id}] ✅ резервный WebSocket-хаб Финам подключен")

        # Очищаем устаревшие команды до полной подписки
        while True:
            try:
                cmd, _ = self._ws_cmd_queue.get_nowait()
                if cmd == "stop":
                    self._is_running = False
                    break
            except queue.Empty:
                break

        if self._is_running:
            self._send_ws_all_current(ws, jwt_token)

        last_ping_time = time.time()
        last_grpc_failback_probe = time.time()

        try:
            while self._is_running:
                now = time.time()
                if GRPC_AVAILABLE and (now - last_grpc_failback_probe >= self.GRPC_FAILBACK_INTERVAL):
                    last_grpc_failback_probe = now
                    if self._probe_grpc_ready():
                        log.info(f"[{self.client_id}] 🔄 Failback: gRPC Финам снова доступен, переключение обратно на gRPC")
                        break

                if now - self._jwt_connected_time >= self.WS_JWT_ROTATE_INTERVAL:
                    break

                if not self._drain_ws_commands(ws, jwt_token):
                    break

                if now - last_ping_time >= self.WS_PING_INTERVAL:
                    try:
                        ws.ping()
                        last_ping_time = now
                    except Exception:
                        break

                try:
                    frame = ws.recv()
                    if not frame:
                        break
                    self._handle_ws_frame(frame)
                except websocket.WebSocketTimeoutException:
                    continue
                except Exception:
                    break
        finally:
            self.is_connected = False
            self.orders_stream_connected = False
            self.trades_stream_connected = False
            self._ws_active_quotes.clear()
            self._ws_active_bars.clear()
            try:
                ws.close()
            except Exception:
                pass
            self._ws = None
        return (time.time() - ws_started_at) > 10.0

    def _handle_ws_frame(self, frame: str) -> None:
        try:
            envelope = json.loads(frame)
        except Exception:
            return

        sub_type = str(envelope.get("subscription_type") or envelope.get("type") or "").upper()
        payload = envelope.get("payload") or envelope.get("data")
        if not payload or not isinstance(payload, dict):
            return

        if sub_type == "QUOTES" or "quote" in payload:
            quotes_list = payload.get("quote", [])
            if isinstance(quotes_list, dict):
                quotes_list = [quotes_list]
            if isinstance(quotes_list, list):
                for q in quotes_list:
                    if not isinstance(q, dict):
                        continue
                    q_tkr = str(q.get("symbol") or payload.get("symbol") or "").split("@")[0].strip().upper()
                    if not q_tkr:
                        continue
                    last_p = _parse_finam_decimal(q.get("last"))
                    bid_p = _parse_finam_decimal(q.get("bid"))
                    ask_p = _parse_finam_decimal(q.get("ask"))
                    close_p = _parse_finam_decimal(q.get("close"))
                    price = last_p or close_p
                    if price <= 0 and bid_p > 0 and ask_p > 0 and ask_p >= bid_p:
                        if (ask_p - bid_p) / bid_p <= 0.02:
                            mid_p = (bid_p + ask_p) / 2.0
                            prev_rec = self.last.get(q_tkr)
                            ad_ref = (
                                self.adapter.get_cached_stream_price(q_tkr, max_age=3600.0)
                                if (self.adapter and hasattr(self.adapter, "get_cached_stream_price"))
                                else None
                            )
                            ref_p = (prev_rec[0] if prev_rec else None) or ad_ref
                            if not ref_p or ref_p <= 0 or abs(mid_p - ref_p) / ref_p <= 0.05:
                                price = mid_p
                    if price > 0:
                        self._dispatch_price(q_tkr, price)

        elif sub_type == "BARS" or "bars" in payload:
            symbol = str(payload.get("symbol", "")).strip()
            ticker = symbol.split("@")[0].strip().upper() if symbol else ""
            if not ticker:
                return
            raw_tf = payload.get("timeframe") or envelope.get("timeframe")
            if raw_tf:
                target_tfs = [_norm_finam_tf(raw_tf)]
            else:
                with self._lock:
                    target_tfs = [tf for (t, tf) in self._bar_subs.keys() if t == ticker]
            bars_list = payload.get("bars", [])
            bar_cc = self._resolve_ticker_class_code(ticker, symbol)
            if isinstance(bars_list, list):
                for tf_str in target_tfs:
                    finam_tf = FINAM_TIMEFRAME_MAP.get(tf_str, "TIME_FRAME_M5")
                    interval_mins = FINAM_TIMEFRAME_MINUTES.get(finam_tf, 5)
                    for b in bars_list:
                        if not isinstance(b, dict):
                            continue
                        cl = _parse_finam_decimal(b.get("close"))
                        if cl <= 0:
                            continue
                        now_dt = datetime.now(timezone.utc)
                        candle = self.candle_cls(
                            ticker=ticker,
                            class_code=bar_cc,
                            interval=interval_mins,
                            open=_parse_finam_decimal(b.get("open"), cl),
                            high=_parse_finam_decimal(b.get("high"), cl),
                            low=_parse_finam_decimal(b.get("low"), cl),
                            close=cl,
                            volume=int(_parse_finam_decimal(b.get("volume"), 0)),
                            timestamp=now_dt,
                            datetime_start=now_dt,
                        )
                        self._dispatch_bar(ticker, tf_str, candle)

        if sub_type == "TRADES" or "trades" in payload:
            trades_list = payload.get("trades", [])
            if isinstance(trades_list, list):
                for tr in trades_list:
                    if not isinstance(tr, dict):
                        continue
                    trade_id = str(tr.get("trade_id") or tr.get("tradeId") or "").strip()
                    oid = str(tr.get("order_id") or tr.get("orderId") or "").strip()
                    sym = str(tr.get("symbol") or "").strip()
                    ticker = sym.split("@")[0].strip().upper() if sym else ""
                    price = _parse_finam_decimal(tr.get("price"), 0.0)
                    size = _parse_finam_decimal(tr.get("size") or tr.get("quantity"), 0.0)
                    comm = _parse_finam_decimal(tr.get("commission"), 0.0)
                    if self.adapter and hasattr(self.adapter, "record_trade_execution") and oid and price > 0 and size > 0:
                        self.adapter.record_trade_execution(
                            order_id=oid,
                            trade_id=trade_id,
                            price=price,
                            qty=size,
                            commission=comm,
                        )
                    cid = ""
                    if self.adapter and hasattr(self.adapter, "_order_to_client_id") and oid:
                        cid = str(getattr(self.adapter, "_order_to_client_id", {}).get(oid, "") or "")
                    trade_event = {
                        "trade_id": trade_id,
                        "order_id": oid,
                        "client_order_id": cid or oid,
                        "account_id": str(tr.get("account_id") or self._get_account_id()),
                        "symbol": sym,
                        "ticker": ticker,
                        "price": price,
                        "quantity": size,
                        "commission": comm,
                        "side": str(tr.get("side") or "").upper(),
                    }
                    self._dispatch_trade_event(trade_event)

        if sub_type == "ORDERS" or "orders" in payload:
            orders_list = payload.get("orders", [])
            if isinstance(orders_list, list):
                for o in orders_list:
                    if not isinstance(o, dict):
                        continue
                    ord_inner = o.get("order") if isinstance(o.get("order"), dict) else {}
                    oid = str(o.get("order_id") or o.get("orderId") or "").strip()
                    cid = str(o.get("client_order_id") or ord_inner.get("client_order_id") or oid).strip()
                    sym = str(o.get("symbol") or ord_inner.get("symbol") or "").strip()
                    ticker = sym.split("@")[0].strip().upper() if sym else ""
                    if self.adapter and hasattr(self.adapter, "record_order_mapping") and oid and cid:
                        self.adapter.record_order_mapping(oid, cid)
                    exec_qty = _parse_finam_decimal(o.get("executed_quantity"), 0.0)
                    limit_p = _parse_finam_decimal(o.get("limit_price") or ord_inner.get("limit_price"), 0.0)
                    avg_p = _parse_finam_decimal(o.get("average_price") or o.get("price"), limit_p)
                    comm = 0.0
                    if self.adapter and hasattr(self.adapter, "get_cached_order_trade_stats") and oid:
                        t_qty, t_avg_p, t_comm = self.adapter.get_cached_order_trade_stats(oid)
                        if t_qty > exec_qty:
                            exec_qty = t_qty
                        if t_avg_p > 0:
                            avg_p = t_avg_p
                        comm = t_comm
                    order_event = {
                        "order_id": oid,
                        "client_order_id": cid,
                        "account_id": str(o.get("account_id") or ord_inner.get("account_id") or self._get_account_id()),
                        "symbol": sym,
                        "ticker": ticker,
                        "status": str(o.get("status") or "").upper(),
                        "side": str(o.get("side") or ord_inner.get("side") or "").upper(),
                        "initial_quantity": _parse_finam_decimal(o.get("initial_quantity") or ord_inner.get("quantity"), 0.0),
                        "executed_quantity": exec_qty,
                        "remaining_quantity": _parse_finam_decimal(o.get("remaining_quantity"), 0.0),
                        "limit_price": limit_p,
                        "avg_price": avg_p,
                        "commission": comm,
                        "status_description": str(o.get("status_description") or o.get("message") or "").strip(),
                    }
                    self._dispatch_order_event(order_event)


class FinamHubRegistry:
    """Реестр gRPC/WS-хабов Финам по брокерским счетам клиентов внутри шарда."""

    def __init__(
        self,
        real_cls: Any,
        dispatcher: Optional[Dispatcher] = None,
        candle_cls: Any = Candle,
        dispatch_workers: int = 4,
        dispatch_max_queue: int = 20000,
    ):
        self.real_cls = real_cls
        self.candle_cls = candle_cls
        self._owns_dispatcher = dispatcher is None
        self.dispatcher = dispatcher if dispatcher is not None else Dispatcher(
            workers=dispatch_workers,
            max_queue=dispatch_max_queue,
        )
        self.enabled = True
        self._lock = threading.RLock()
        self.hubs: Dict[str, FinamAccountHub] = {}

    def get_or_create_hub(
        self,
        client: Any,
        token_provider: Callable[..., Optional[str]],
        account_id: Optional[str],
        adapter: Optional[Any],
    ) -> FinamAccountHub:
        cid = str(client.id)
        with self._lock:
            hub = self.hubs.get(cid)
            if hub is None:
                shared_adapter = client.shared_adapter() if hasattr(client, "shared_adapter") else adapter
                effective_adapter = shared_adapter or adapter
                effective_provider = (
                    getattr(effective_adapter, "get_jwt_token", None)
                    if effective_adapter is not None
                    else None
                ) or token_provider
                effective_acc = (
                    (account_id or "").strip()
                    or (str(getattr(effective_adapter, "client_id", "") or "").strip() if effective_adapter else "")
                    or (str(getattr(client, "account_id", "") or "").strip())
                )
                hub = FinamAccountHub(
                    client_id=cid,
                    token_provider=effective_provider,
                    account_id=effective_acc,
                    adapter=effective_adapter,
                    dispatcher=self.dispatcher,
                    candle_cls=self.candle_cls,
                )
                self.hubs[cid] = hub
            return hub

    def get_hub(self, client_id: str) -> Optional[FinamAccountHub]:
        with self._lock:
            return self.hubs.get(client_id)

    def release_proxy(self, client_id: str, proxy: Any) -> Optional[FinamAccountHub]:
        hub_to_stop = None
        remaining_hub = None
        with self._lock:
            hub = self.hubs.get(client_id)
            if hub is not None:
                if hub.unregister(proxy):
                    hub_to_stop = self.hubs.pop(client_id, None)
                else:
                    remaining_hub = hub
        if hub_to_stop is not None:
            log.info(f"[{client_id}] все роботы Финам клиента остановлены — закрытие общих стримов счёта")
            hub_to_stop.stop()
        return remaining_hub

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            hubs = list(self.hubs.values())
        return {
            "clients": len(hubs),
            "connected": sum(1 for h in hubs if h.is_connected),
            "account_streams_connected": sum(1 for h in hubs if h.account_stream_connected),
            "orders_streams_connected": sum(1 for h in hubs if h.orders_stream_connected),
            "trades_streams_connected": sum(1 for h in hubs if h.trades_stream_connected),
            "bar_subscriptions": sum(h.bar_subscription_count for h in hubs),
            "quote_subscriptions": sum(h.quote_subscription_count for h in hubs),
            "registrations": sum(h.registration_count for h in hubs),
            "hubs": [h.stats() for h in hubs],
        }

    def stop(self) -> None:
        self.enabled = False
        with self._lock:
            hubs = list(self.hubs.values())
            self.hubs.clear()
        for h in hubs:
            h.stop()
        if self._owns_dispatcher:
            self.dispatcher.stop()


def make_finam_proxy_class(registry: FinamHubRegistry):
    real_cls = registry.real_cls

    class FinamHubSubscriberProxy:
        WS_URL = getattr(real_cls, "WS_URL", FINAM_WS_URL)
        TIMEFRAME_MAP = getattr(real_cls, "TIMEFRAME_MAP", FINAM_TIMEFRAME_MAP)
        TIMEFRAME_MINUTES = getattr(real_cls, "TIMEFRAME_MINUTES", FINAM_TIMEFRAME_MINUTES)

        def __new__(cls, *args, **kwargs):
            if getattr(CTX, "client", None) is None or not registry.enabled:
                return real_cls(*args, **kwargs)
            return object.__new__(cls)

        def __init__(
            self,
            token_provider: Callable[..., Optional[str]] = None,
            account_id: Optional[str] = None,
            adapter: Optional[Any] = None,
            on_candle_update: Optional[Callable] = None,
            on_price_update: Optional[Callable] = None,
            on_orderbook_update: Optional[Callable] = None,
            on_order_update: Optional[Callable] = None,
            on_trade_update: Optional[Callable] = None,
            on_account_update: Optional[Callable] = None,
            **_ignored,
        ):
            self.client = CTX.client
            self.label = getattr(CTX, "label", None) or self.client.id
            self.bot_id = getattr(CTX, "bot_id", None)
            self.user_id = getattr(CTX, "user_id", None)
            self.bot_log_path = getattr(CTX, "bot_log_path", None)
            self.key = f"{self.label}#{id(self)}"
            self.token_provider = token_provider
            self.adapter = adapter or (self.client.shared_adapter() if hasattr(self.client, "shared_adapter") else None)
            self.account_id = (account_id or "").strip() or (
                str(getattr(self.adapter, "client_id", "") or "").strip() if self.adapter else ""
            )
            self.on_candle_update = on_candle_update
            self.on_price_update = on_price_update
            self.on_orderbook_update = on_orderbook_update
            self.on_order_update = on_order_update
            self.on_trade_update = on_trade_update
            self.on_account_update = on_account_update

            self._tickers: List[str] = []
            self._timeframe = "M5"
            self._hub: Optional[FinamAccountHub] = None
            self._is_running = False

            owned = getattr(CTX, "proxies", None)
            if isinstance(owned, list):
                owned.append(self)

        def start(self, instruments: List[Dict[str, str]], time_frame: str = "M5") -> None:
            if self._is_running:
                return
            self._is_running = True
            self._timeframe = _norm_finam_tf(time_frame)
            hub = registry.get_or_create_hub(self.client, self.token_provider, self.account_id, self.adapter)
            self._hub = hub

            for inst in instruments or []:
                raw_sym = str(inst.get("ticker") or "").strip().upper()
                t = raw_sym.split("@")[0].strip()
                if not t:
                    continue
                explicit_cc = str(inst.get("classCode") or "").strip().upper()
                if "@RTSX" in raw_sym:
                    explicit_cc = "SPBFUT"
                elif not explicit_cc and self.adapter is not None and hasattr(self.adapter, "_ticker_class_cache"):
                    explicit_cc = str(getattr(self.adapter, "_ticker_class_cache", {}).get(t) or "").strip().upper()
                if explicit_cc in ("SPBFUT", "RFUD", "FORTS", "RTSX", "FUT", "FUTURES"):
                    explicit_cc = "SPBFUT"
                if self.adapter is not None and hasattr(self.adapter, "_ticker_class_cache") and explicit_cc:
                    self.adapter._ticker_class_cache[t] = explicit_cc
                    if hasattr(self.adapter, "_ticker_symbol_cache"):
                        self.adapter._ticker_symbol_cache[t] = f"{t}@{'RTSX' if explicit_cc == 'SPBFUT' else 'MISX'}"
                if t not in self._tickers:
                    self._tickers.append(t)
                hub.register(
                    FinamRegistration(
                        proxy=self,
                        ticker=t,
                        timeframe=self._timeframe,
                        candles=bool(self.on_candle_update),
                        price=bool(self.on_price_update),
                        orderbook=bool(self.on_orderbook_update),
                        orders=bool(self.on_order_update),
                        trades=bool(self.on_trade_update),
                        account=bool(self.on_account_update),
                        class_code=explicit_cc or "TQBR",
                    )
                )

            log.info(
                f"подключён к общим стримам Финам: {self._tickers} ТФ {self._timeframe}"
                f"{', счёт ' + hub._get_account_id() if hub._get_account_id() else ''}"
            )

        def stop(self) -> None:
            if not self._is_running:
                return
            self._is_running = False
            prev_hub = self._hub
            remaining_hub = registry.release_proxy(self.client.id, self)
            # Не оставляем на общем FinamAdapter ссылку на остановленный прокси/хаб
            if self.adapter is not None:
                cur_sub = getattr(self.adapter, "stream_subscriber", None)
                if cur_sub is self or (remaining_hub is None and prev_hub is not None and cur_sub is prev_hub):
                    try:
                        self.adapter.stream_subscriber = remaining_hub
                    except Exception:
                        pass
            self._hub = None

        @property
        def is_connected(self) -> bool:
            hub = self._hub or registry.get_hub(self.client.id)
            return bool(self._is_running and hub is not None and hub.is_connected)

        @property
        def orders_stream_connected(self) -> bool:
            hub = self._hub or registry.get_hub(self.client.id)
            return bool(self._is_running and hub is not None and hub.orders_stream_connected)

        @property
        def trades_stream_connected(self) -> bool:
            hub = self._hub or registry.get_hub(self.client.id)
            return bool(self._is_running and hub is not None and hub.trades_stream_connected)

        @property
        def account_stream_connected(self) -> bool:
            hub = self._hub or registry.get_hub(self.client.id)
            return bool(self._is_running and hub is not None and hub.account_stream_connected)

        @property
        def transport_mode(self) -> str:
            hub = self._hub or registry.get_hub(self.client.id)
            return hub.transport_mode if hub is not None else "grpc"

        @property
        def last_reconnect_ts(self) -> float:
            hub = self._hub or registry.get_hub(self.client.id)
            return float(hub.last_reconnect_ts) if hub is not None else 0.0

        @property
        def last_price(self) -> float:
            hub = self._hub or registry.get_hub(self.client.id)
            if self._tickers and hub is not None:
                rec = hub.last.get(self._tickers[0])
                if rec:
                    return rec[0]
            return 0.0

        @property
        def last_update_time(self) -> float:
            hub = self._hub or registry.get_hub(self.client.id)
            if self._tickers and hub is not None:
                rec = hub.last.get(self._tickers[0])
                if rec:
                    return rec[1]
            return 0.0

    return FinamHubSubscriberProxy
