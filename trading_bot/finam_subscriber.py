# -*- coding: utf-8 -*-
"""
Finam Trade API Stream Subscriber
Реализует официальный стриминговый клиент для брокера Финам:
1. Ведущий канал: gRPC Server / Bidirectional Streaming на базе официального SDK finam-sdk (finam_trade_api).
   Поддерживает потоки:
   - котировок (SubscribeQuote),
   - свечей (SubscribeBars),
   - стакана (SubscribeOrderBook),
   - заявок (SubscribeOrders),
   - сделок (SubscribeTrades),
   - комбинированный поток заявок и сделок (SubscribeOrderTrade).
2. Резервный канал: WebSocket клиент по протоколу AsyncAPI 1.0.0 (wss://api.finam.ru/ws) с подпиской
   на QUOTES, BARS, ORDERS, TRADES и автоматическим возвратом (Failback) на ведущий gRPC-канал каждые 60 сек.
"""

import json
import logging
import queue
import ssl
import threading
import time
from datetime import datetime, timezone
from typing import Dict, List, Optional, Any, Callable, Iterator

try:
    import websocket
except ImportError:
    websocket = None

# Официальный gRPC SDK Финам
try:
    import finam_trade_api.orders as finam_orders_mod
    import finam_trade_api.accounts as finam_accounts_mod
    from finam_trade_api.market_data import (
        SubscribeQuoteRequest,
        SubscribeBarsRequest,
        SubscribeOrderBookRequest,
        TimeFrame as GrpcTimeFrame,
    )
    from finam_trade_api.orders import SubscribeOrdersRequest
    from finam_trade_api.accounts import GetAccountRequest
    SubscribeAccountRequest = getattr(finam_accounts_mod, "SubscribeAccountRequest", None) or GetAccountRequest
    SubscribeTradesRequest = getattr(finam_orders_mod, "SubscribeTradesRequest", None)
    OrderTradeRequest = getattr(finam_orders_mod, "OrderTradeRequest", None)
    GrpcOrderStatus = getattr(finam_orders_mod, "OrderStatus", None)
    GrpcSide = getattr(finam_orders_mod, "Side", None)
    GRPC_AVAILABLE = True
except ImportError:
    finam_orders_mod = None
    finam_accounts_mod = None
    SubscribeAccountRequest = None
    SubscribeTradesRequest = None
    OrderTradeRequest = None
    GrpcOrderStatus = None
    GrpcSide = None
    GRPC_AVAILABLE = False

try:
    from .candle_subscriber import Candle
    from .common import logger
except ImportError:
    from candle_subscriber import Candle
    from common import logger


def _parse_finam_decimal(val: Any, default: float = 0.0) -> float:
    """Безопасный парсинг чисел/строк/Protobuf Decimal."""
    if val is None or val == "":
        return default
    if isinstance(val, (int, float)):
        return float(val)
    if hasattr(val, "value") and val.value:
        try:
            return float(val.value)
        except (ValueError, TypeError):
            pass
    if hasattr(val, "units"):
        units = float(val.units or 0)
        nanos = float(val.nanos or 0) / 1e9
        return units + nanos
    if isinstance(val, dict):
        if "value" in val:
            return _parse_finam_decimal(val.get("value"), default)
        units = _parse_finam_decimal(val.get("units", 0), 0.0)
        nanos = _parse_finam_decimal(val.get("nanos", 0), 0.0) / 1e9
        return units + nanos
    try:
        return float(str(val).replace(",", ".").strip())
    except (ValueError, TypeError):
        return default


_FUTURES_HINTS = {"SPBFUT", "RFUD", "FORTS", "FUT", "FUTURES", "RTSX"}


def _is_futures_cc(class_code: Optional[str]) -> bool:
    return bool(class_code and str(class_code).strip().upper() in _FUTURES_HINTS)


def _format_finam_symbol(
    raw_ticker: str,
    class_code: Optional[str] = None,
    adapter: Optional[Any] = None,
) -> str:
    """Нормализует тикер к формату Финам ('SBER@MISX' или 'SiM6@RTSX' для FORTS)."""
    clean = (raw_ticker or "").strip().upper()
    if not clean:
        return ""
    if "@" in clean:
        return clean
    if adapter is not None and hasattr(adapter, "resolve_symbol"):
        try:
            resolved = adapter.resolve_symbol(clean, class_code=class_code)
            if resolved:
                return resolved
        except Exception:
            pass
    if _is_futures_cc(class_code):
        return f"{clean}@RTSX"
    if adapter is not None and hasattr(adapter, "_ticker_class_cache"):
        cached_cc = str(getattr(adapter, "_ticker_class_cache", {}).get(clean) or "").strip().upper()
        if _is_futures_cc(cached_cc):
            return f"{clean}@RTSX"
    return f"{clean}@MISX"


def _enum_to_name(raw_val: Any, enum_cls: Any = None) -> str:
    """Преобразует protobuf enum int/объект в строковое имя."""
    if raw_val is None:
        return ""
    if hasattr(raw_val, "name"):
        return str(raw_val.name).upper()
    if isinstance(raw_val, int) and enum_cls is not None and hasattr(enum_cls, "DESCRIPTOR"):
        try:
            return str(enum_cls.DESCRIPTOR.values_by_number[raw_val].name).upper()
        except Exception:
            return str(raw_val)
    return str(raw_val).upper()


def _extract_string_value(val: Any) -> str:
    """Извлекает строку из google.protobuf.StringValue или обычного поля."""
    if val is None:
        return ""
    if hasattr(val, "value"):
        return str(val.value or "").strip()
    return str(val or "").strip()


class FinamStreamSubscriber:
    """
    Фоновый стриминговый клиент для брокера Финам.
    Приоритетно использует ведущий gRPC Streaming через finam-sdk (SubscribeQuote, SubscribeBars,
    SubscribeOrders, SubscribeTrades / SubscribeOrderTrade), с резервным переключением на WebSocket AsyncAPI
    и автоматическим возвратом (Failback) на ведущий gRPC-канал каждые 60 секунд.
    """

    WS_URL = "wss://api.finam.ru/ws"
    GRPC_FAILBACK_INTERVAL = 60.0
    FAST_GRPC_RETRIES = 2

    TIMEFRAME_MAP = {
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

    TIMEFRAME_MINUTES = {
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

    def __init__(
        self,
        token_provider: Callable[..., Optional[str]],
        account_id: Optional[str] = None,
        adapter: Optional[Any] = None,
        on_candle_update: Optional[Callable[[Candle], None]] = None,
        on_price_update: Optional[Callable[[float], None]] = None,
        on_orderbook_update: Optional[Callable[[Dict[str, Any]], None]] = None,
        on_order_update: Optional[Callable[[Dict[str, Any]], None]] = None,
        on_trade_update: Optional[Callable[[Dict[str, Any]], None]] = None,
        on_account_update: Optional[Callable[[Dict[str, Any]], None]] = None,
    ):
        self.token_provider = token_provider
        self.account_id = (account_id or "").strip()
        self.adapter = adapter
        self.on_candle_update = on_candle_update
        self.on_price_update = on_price_update
        self.on_orderbook_update = on_orderbook_update
        self.on_order_update = on_order_update
        self.on_trade_update = on_trade_update
        self.on_account_update = on_account_update

        self.is_connected = False
        self.orders_stream_connected = False
        self.trades_stream_connected = False
        self.account_stream_connected = False
        self._is_running = False
        self._ws: Optional[Any] = None
        self._thread: Optional[threading.Thread] = None
        self._grpc_threads: List[threading.Thread] = []

        self._subscriptions: List[Dict[str, str]] = []
        self._ticker_class_codes: Dict[str, str] = {}
        self._timeframe_str: str = "M5"
        self._finam_timeframe: str = "TIME_FRAME_M5"
        self._reconnect_delay = 5.0
        self._jwt_connected_time: float = 0.0
        self._last_jwt: Optional[str] = None
        self._last_price: Optional[float] = None
        self._using_grpc_stream = False
        self.transport_mode: str = "grpc"

    def _resolve_ticker_class_code(self, ticker: str, symbol: str = "") -> str:
        if "@RTSX" in str(symbol or "").upper():
            return "SPBFUT"
        clean = (ticker or "").split("@")[0].strip().upper()
        if clean:
            cc = self._ticker_class_codes.get(clean)
            if cc:
                return "SPBFUT" if _is_futures_cc(cc) else cc
            if self.adapter is not None and hasattr(self.adapter, "_ticker_class_cache"):
                acc_cc = str(getattr(self.adapter, "_ticker_class_cache", {}).get(clean) or "").strip().upper()
                if acc_cc:
                    return "SPBFUT" if _is_futures_cc(acc_cc) else acc_cc
        return "TQBR"

    def _get_account_id(self) -> str:
        if self.account_id:
            return self.account_id
        if self.adapter:
            acc = str(getattr(self.adapter, "client_id", "") or getattr(self.adapter, "account_id", "") or "").strip()
            if acc:
                self.account_id = acc
                return acc
        return ""

    def start(self, instruments: List[Dict[str, str]], time_frame: str = "M5"):
        """Запуск фонового стрима котировок, свечей, стакана, заявок и сделок."""
        if self._is_running:
            return

        self._subscriptions = instruments
        self._ticker_class_codes.clear()
        for inst in instruments or []:
            raw_tkr = str(inst.get("ticker") or "").strip().upper()
            clean_tkr = raw_tkr.split("@")[0].strip()
            explicit_cc = str(inst.get("classCode") or "").strip().upper()
            if "@RTSX" in raw_tkr:
                explicit_cc = "SPBFUT"
            if clean_tkr and explicit_cc:
                norm_cc = "SPBFUT" if _is_futures_cc(explicit_cc) else explicit_cc
                self._ticker_class_codes[clean_tkr] = norm_cc
                if self.adapter is not None:
                    if hasattr(self.adapter, "_ticker_class_cache"):
                        self.adapter._ticker_class_cache[clean_tkr] = norm_cc
                    if hasattr(self.adapter, "_ticker_symbol_cache"):
                        self.adapter._ticker_symbol_cache[clean_tkr] = f"{clean_tkr}@{'RTSX' if norm_cc == 'SPBFUT' else 'MISX'}"

        self._timeframe_str = time_frame.upper()
        self._finam_timeframe = self.TIMEFRAME_MAP.get(self._timeframe_str, "TIME_FRAME_M5")
        self._is_running = True

        self._thread = threading.Thread(target=self._master_stream_loop, daemon=True, name="Finam-Stream-Master")
        self._thread.start()
        logger.info(
            f"⚡ [Финам Stream] Фоновый поток запущен для {instruments} "
            f"(Таймфрейм: {self._timeframe_str} -> {self._finam_timeframe})"
        )

    def stop(self):
        """Остановка всех потоков стрима."""
        self._is_running = False
        self.is_connected = False
        self.orders_stream_connected = False
        self.trades_stream_connected = False
        if self._ws:
            try:
                if self._last_jwt:
                    unsub_all = {"action": "UNSUBSCRIBE_ALL", "token": self._last_jwt}
                    self._ws.send(json.dumps(unsub_all))
            except Exception:
                pass
            try:
                self._ws.close()
            except Exception:
                pass
            self._ws = None

        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=2.0)
        logger.info("🛑 [Финам Stream] Стрим остановлен")

    def _get_active_grpc_client(self, force_restore: bool = False) -> Optional[Any]:
        """Возвращает gRPC клиент из адаптера, при необходимости инициируя восстановление (Failback)."""
        if self.adapter:
            if force_restore and hasattr(self.adapter, "probe_or_restore_grpc"):
                try:
                    self.adapter.probe_or_restore_grpc(force=True)
                except Exception:
                    pass
            if hasattr(self.adapter, "get_grpc_client"):
                client = self.adapter.get_grpc_client()
                if client:
                    return client
        return None

    def _probe_grpc_ready(self) -> bool:
        """
        Бесшовная проверка готовности ведущего gRPC-канала во время работы на резервном WebSocket.
        Не разрывает активный WebSocket, пока gRPC реально не ответит.
        """
        if not GRPC_AVAILABLE or not self.adapter:
            return False
        try:
            if hasattr(self.adapter, "probe_or_restore_grpc"):
                return bool(self.adapter.probe_or_restore_grpc(force=True))
            client = self._get_active_grpc_client(force_restore=True)
            return client is not None
        except Exception:
            return False

    def _dispatch_grpc_order_state(self, st: Any):
        """Парсит protobuf OrderState из SubscribeOrders / SubscribeOrderTrade и передает в адаптер и бот."""
        if st is None:
            return
        oid = str(getattr(st, "order_id", "") or "").strip()
        ord_msg = getattr(st, "order", None)
        cid = str(getattr(ord_msg, "client_order_id", "") or "").strip()
        acc_id = str(getattr(ord_msg, "account_id", "") or self._get_account_id()).strip()
        sym = str(getattr(ord_msg, "symbol", "") or "").strip()
        ticker = sym.split("@")[0].strip().upper() if sym else ""

        if self.adapter and hasattr(self.adapter, "record_order_mapping") and oid and cid:
            self.adapter.record_order_mapping(oid, cid)
        elif not cid and oid and self.adapter and hasattr(self.adapter, "_order_to_client_id"):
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
        if self.adapter and hasattr(self.adapter, "get_cached_order_trade_stats") and oid:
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
        if self.on_order_update:
            try:
                self.on_order_update(order_event)
            except Exception as cb_err:
                logger.debug(f"[Финам Stream] Ошибка callback on_order_update: {cb_err}")

    def _dispatch_grpc_trade(self, tr: Any):
        """Парсит protobuf AccountTrade из SubscribeTrades / SubscribeOrderTrade и передает в адаптер и бот."""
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
            "account_id": acc_id,
            "symbol": sym,
            "ticker": ticker,
            "price": price,
            "quantity": size,
            "commission": comm,
            "side": side_str,
        }
        if self.on_trade_update:
            try:
                self.on_trade_update(trade_event)
            except Exception as cb_err:
                logger.debug(f"[Финам Stream] Ошибка callback on_trade_update: {cb_err}")

    _RECONNECT_BACKOFF_STEPS = (5.0, 15.0, 30.0, 60.0)

    def _sleep_interruptible(self, seconds: float) -> None:
        end_ts = time.time() + max(0.0, float(seconds))
        while self._is_running and time.time() < end_ts:
            time.sleep(min(0.5, max(0.05, end_ts - time.time())))

    def _backoff_for_failures(self, fail_count: int) -> float:
        idx = min(max(0, fail_count - 1), len(self._RECONNECT_BACKOFF_STEPS) - 1)
        return self._RECONNECT_BACKOFF_STEPS[idx]

    def _master_stream_loop(self):
        """
        Главный управляющий цикл:
        1. Приоритетно удерживает ведущий gRPC Streaming (с быстрыми повторными попытками при кратковременных сбоях).
        2. При недоступности gRPC переключается на резервный WebSocket.
        3. Каждые GRPC_FAILBACK_INTERVAL (60 сек) проверяет доступность gRPC и автоматически возвращает стрим на ведущий gRPC-канал.
        """
        fail_count = 0
        last_err_log_ts = 0.0
        while self._is_running:
            if GRPC_AVAILABLE:
                grpc_client_available = False
                for grpc_attempt in range(self.FAST_GRPC_RETRIES):
                    if not self._is_running:
                        break
                    client = self._get_active_grpc_client(force_restore=(grpc_attempt > 0 and fail_count == 0))
                    if client is None:
                        break
                    grpc_client_available = True
                    stream_started_at = time.time()
                    try:
                        if fail_count == 0 or grpc_attempt == 0:
                            logger.info(
                                f"🌐 [Финам Stream] Запуск ведущего gRPC Streaming (HTTP/2, попытка {grpc_attempt + 1}/{self.FAST_GRPC_RETRIES})..."
                            )
                        self._using_grpc_stream = True
                        self.transport_mode = "grpc"
                        self._run_grpc_streaming(client)
                    except Exception as grpc_loop_err:
                        now_ts = time.time()
                        if fail_count == 0 or (now_ts - last_err_log_ts >= 300.0):
                            last_err_log_ts = now_ts
                            logger.warning(f"⚠️ [Финам Stream gRPC] Ошибка стрима: {grpc_loop_err}")
                    finally:
                        self._using_grpc_stream = False
                        self.is_connected = False
                        self.orders_stream_connected = False
                        self.trades_stream_connected = False
                        self.account_stream_connected = False

                    if not self._is_running:
                        break
                    # Если gRPC проработал долго (> 30 сек), сбрасываем счетчик и сразу переподключаем gRPC без ухода в WS
                    if time.time() - stream_started_at > 30.0:
                        fail_count = 0
                        self._sleep_interruptible(1.0)
                        break
                    if grpc_attempt + 1 < self.FAST_GRPC_RETRIES:
                        self._sleep_interruptible(1.5 if fail_count == 0 else min(10.0, self._backoff_for_failures(fail_count)))
                else:
                    # Все быстрые попытки gRPC подряд завершились неудачей -> временный переход на резервный WebSocket
                    if grpc_client_available and self._is_running:
                        if fail_count == 0:
                            logger.info("🌐 [Финам Stream] Временное переключение на резервный WebSocket стрим (с авто-возвратом на gRPC)...")
                        ws_ok = False
                        try:
                            self.transport_mode = "ws"
                            ws_ok = bool(self._run_websocket_streaming())
                        except Exception as ws_err:
                            now_ts = time.time()
                            if fail_count == 0 or (now_ts - last_err_log_ts >= 300.0):
                                last_err_log_ts = now_ts
                                logger.warning(f"⚠️ [Финам Stream WS] Ошибка резервного стрима: {ws_err}")
                        if not self._is_running:
                            break
                        if ws_ok:
                            fail_count = 0
                            self._sleep_interruptible(self._reconnect_delay)
                        else:
                            fail_count += 1
                            self._sleep_interruptible(self._backoff_for_failures(fail_count))
                        continue

                # Если gRPC еще не был инициализирован вовсе — пробуем резервный WS с проверкой Failback
                if not grpc_client_available and self._is_running:
                    ws_ok = False
                    try:
                        self.transport_mode = "ws"
                        ws_ok = bool(self._run_websocket_streaming())
                    except Exception as ws_err:
                        now_ts = time.time()
                        if fail_count == 0 or (now_ts - last_err_log_ts >= 300.0):
                            last_err_log_ts = now_ts
                            logger.warning(f"⚠️ [Финам Stream WS] Ошибка стрима: {ws_err}")
                    if not self._is_running:
                        break
                    if ws_ok:
                        fail_count = 0
                        self._sleep_interruptible(self._reconnect_delay)
                    else:
                        fail_count += 1
                        self._sleep_interruptible(self._backoff_for_failures(fail_count))
            else:
                # Резервный WebSocket цикл при отсутствии grpcio
                ws_ok = False
                try:
                    self.transport_mode = "ws"
                    ws_ok = bool(self._run_websocket_streaming())
                except Exception as ws_err:
                    now_ts = time.time()
                    if fail_count == 0 or (now_ts - last_err_log_ts >= 300.0):
                        last_err_log_ts = now_ts
                        logger.warning(f"⚠️ [Финам Stream WS] Ошибка стрима: {ws_err}")
                if not self._is_running:
                    break
                if ws_ok:
                    fail_count = 0
                    self._sleep_interruptible(self._reconnect_delay)
                else:
                    fail_count += 1
                    self._sleep_interruptible(self._backoff_for_failures(fail_count))

    def _dispatch_grpc_account(self, acc_resp: Any) -> None:
        """Обрабатывает событие из gRPC потока SubscribeAccount и передает баланс и позиции в адаптер."""
        if not acc_resp or not self.adapter or not hasattr(self.adapter, "update_account_from_stream"):
            return
        try:
            # В некоторых версиях proto данные лежат напрямую в acc_resp, либо внутри acc_resp.account
            acc_obj = getattr(acc_resp, "account", None) or acc_resp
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
                    parsed_positions.append({
                        "ticker": ticker,
                        "symbol": sym,
                        "quantity": qty,
                        "average_price": avg_p,
                        "current_price": cur_p,
                        "unrealized_pnl": pnl,
                    })

            self.adapter.update_account_from_stream(
                available_rub=rub_val,
                equity_rub=equity,
                positions_data=parsed_positions,
            )
        except Exception as e:
            logger.debug(f"[Финам SubscribeAccount] Ошибка разбора пакета счета: {e}")

    def _run_grpc_streaming(self, client: Any):
        """Запуск подписок gRPC Server / Bidirectional Streaming (Quotes, Bars, SubscribeAccount, SubscribeOrders, SubscribeTrades)."""
        symbols: List[str] = []
        for inst in self._subscriptions:
            raw_ticker = inst.get("ticker") or ""
            sym = _format_finam_symbol(
                raw_ticker,
                class_code=inst.get("classCode") or self._ticker_class_codes.get(str(raw_ticker).split("@")[0].strip().upper()),
                adapter=self.adapter,
            )
            if sym and sym not in symbols:
                symbols.append(sym)

        if not symbols:
            return

        acc_id = self._get_account_id()
        self.is_connected = True
        logger.info(f"✅ [Финам Stream gRPC] Ведущий gRPC-поток активен, подписка на {symbols} (счёт: {acc_id or 'авто'})")

        grpc_tf = getattr(GrpcTimeFrame, self._finam_timeframe, GrpcTimeFrame.TIME_FRAME_M5)
        quote_exit_reason: List[str] = ["закрыт сервером"]

        # 1. Поток котировок (SubscribeQuote)
        def quote_listener():
            try:
                quote_stream = client.market_data.SubscribeQuote(SubscribeQuoteRequest(symbols=symbols))
                for tick in quote_stream:
                    if not self._is_running or not self._using_grpc_stream:
                        break
                    if tick and hasattr(tick, "quote") and tick.quote:
                        raw_quote = tick.quote
                        quotes_iter = raw_quote if hasattr(raw_quote, "__iter__") and not hasattr(raw_quote, "last") else [raw_quote]
                        for q in quotes_iter:
                            if not q:
                                continue
                            last_p = _parse_finam_decimal(getattr(q, "last", None))
                            bid_p = _parse_finam_decimal(getattr(q, "bid", None))
                            ask_p = _parse_finam_decimal(getattr(q, "ask", None))
                            close_p = _parse_finam_decimal(getattr(q, "close", None))
                            price = last_p or close_p
                            if price <= 0 and bid_p > 0 and ask_p > 0 and ask_p >= bid_p:
                                # Используем mid-price стакана только при узком спреде (<= 2%) и наличии эталонной цены
                                if (ask_p - bid_p) / bid_p <= 0.02:
                                    mid_p = (bid_p + ask_p) / 2.0
                                    q_tkr = str(getattr(q, "symbol", "") or (symbols[0] if symbols else "")).split("@")[0].strip().upper()
                                    ad_ref = (
                                        self.adapter.get_cached_stream_price(q_tkr, max_age=3600.0)
                                        if (self.adapter and hasattr(self.adapter, "get_cached_stream_price"))
                                        else (getattr(self.adapter, "_cached_stream_price", None) if self.adapter else None)
                                    )
                                    ref_p = self._last_price or ad_ref
                                    if not ref_p or ref_p <= 0 or abs(mid_p - ref_p) / ref_p <= 0.05:
                                        price = mid_p
                            if price > 0:
                                self._last_price = price
                                if self.on_price_update:
                                    try:
                                        self.on_price_update(price)
                                    except Exception:
                                        pass
                            if (bid_p > 0 or ask_p > 0) and self.on_orderbook_update:
                                try:
                                    q_raw_sym = str(getattr(q, "symbol", "") or symbols[0])
                                    q_sym = q_raw_sym.split("@")[0].strip().upper()
                                    q_cc = self._resolve_ticker_class_code(q_sym, q_raw_sym)
                                    self.on_orderbook_update({
                                        "ticker": q_sym,
                                        "classCode": q_cc,
                                        "depth": 1,
                                        "dateTime": datetime.now(timezone.utc).isoformat(),
                                        "bids": [{"price": bid_p, "quantity": int(_parse_finam_decimal(getattr(q, "bid_size", 1), 1))}] if bid_p > 0 else [],
                                        "asks": [{"price": ask_p, "quantity": int(_parse_finam_decimal(getattr(q, "ask_size", 1), 1))}] if ask_p > 0 else [],
                                        "bidVolume": 1 if bid_p > 0 else 0,
                                        "askVolume": 1 if ask_p > 0 else 0,
                                    })
                                except Exception:
                                    pass
            except Exception as e:
                err_str = str(e).strip()
                if hasattr(e, "code") and callable(getattr(e, "code", None)):
                    try:
                        details = e.details() if hasattr(e, "details") and callable(e.details) else err_str
                        err_str = f"{e.code().name}: {details}"
                    except Exception:
                        pass
                quote_exit_reason[0] = err_str or type(e).__name__
                logger.debug(f"[Финам Stream gRPC Quote] Завершен: {err_str}")

        # 2. Поток свечей (SubscribeBars)
        def bars_listener(sym: str):
            try:
                bars_stream = client.market_data.SubscribeBars(SubscribeBarsRequest(symbol=sym, timeframe=grpc_tf))
                interval_mins = self.TIMEFRAME_MINUTES.get(self._finam_timeframe, 5)
                ticker = sym.split("@")[0]
                bar_cc = self._resolve_ticker_class_code(ticker, sym)
                for resp in bars_stream:
                    if not self._is_running or not self._using_grpc_stream:
                        break
                    bars = getattr(resp, "bars", [])
                    for b in bars:
                        cl = _parse_finam_decimal(b.close)
                        if cl <= 0:
                            continue
                        dt = b.timestamp.ToDatetime().replace(tzinfo=timezone.utc) if b.timestamp else datetime.now(timezone.utc)
                        candle = Candle(
                            ticker=ticker,
                            class_code=bar_cc,
                            interval=interval_mins,
                            open=_parse_finam_decimal(b.open, cl),
                            high=_parse_finam_decimal(b.high, cl),
                            low=_parse_finam_decimal(b.low, cl),
                            close=cl,
                            volume=int(_parse_finam_decimal(b.volume, 0)),
                            timestamp=dt,
                            datetime_start=dt
                        )
                        if self.on_candle_update:
                            try:
                                self.on_candle_update(candle)
                            except Exception:
                                pass
                        if self.on_price_update and cl > 0:
                            try:
                                self.on_price_update(cl)
                            except Exception:
                                pass
            except Exception as e:
                logger.debug(f"[Финам Stream gRPC Bars] Завершен для {sym}: {e}")

        # 2.5. Поток состояния счета и открытых позиций: SubscribeAccount (https://api.finam.ru/docs/grpc/#subscribeaccount)
        def account_listener(target_account: str):
            while self._is_running and self._using_grpc_stream:
                try:
                    accounts_svc = getattr(client, "accounts", None)
                    sub_acc_fn = getattr(accounts_svc, "SubscribeAccount", None) if accounts_svc else None
                    if sub_acc_fn is None or SubscribeAccountRequest is None:
                        return
                    acc_stream = sub_acc_fn(SubscribeAccountRequest(account_id=target_account))
                    self.account_stream_connected = True
                    logger.info(f"📡 [Финам AccountStream] Подписка SubscribeAccount активна (счёт: {target_account})")
                    for resp in acc_stream:
                        if not self._is_running or not self._using_grpc_stream:
                            break
                        self._dispatch_grpc_account(resp)
                except Exception as e:
                    self.account_stream_connected = False
                    err_s = str(e)
                    if "UNIMPLEMENTED" in err_s:
                        logger.debug("[Финам AccountStream] Метод SubscribeAccount не поддерживается текущей версией SDK/сервера")
                        return
                    if ("-2007" in err_s or "Transaq" in err_s) and self.adapter and hasattr(self.adapter, "mark_transaq_disconnected"):
                        self.adapter.mark_transaq_disconnected(err_s)
                    logger.debug(f"[Финам Stream gRPC SubscribeAccount] Переподключение: {e}")
                    if self._is_running and self._using_grpc_stream:
                        time.sleep(5.0)

        # 3. Потоки заявок и сделок: SubscribeOrders + SubscribeTrades (с fallback на SubscribeOrderTrade)
        def orders_listener(target_account: str):
            while self._is_running and self._using_grpc_stream:
                try:
                    if hasattr(client.orders, "SubscribeOrders"):
                        orders_stream = client.orders.SubscribeOrders(SubscribeOrdersRequest(account_id=target_account))
                        self.orders_stream_connected = True
                        logger.info(f"📡 [Финам OrdersStream] Подписка SubscribeOrders активна (счёт: {target_account})")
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
                    logger.debug(f"[Финам Stream gRPC SubscribeOrders] Переподключение: {e}")
                    if self._is_running and self._using_grpc_stream:
                        time.sleep(3.0)

        def trades_listener(target_account: str):
            while self._is_running and self._using_grpc_stream:
                try:
                    if hasattr(client.orders, "SubscribeTrades") and SubscribeTradesRequest is not None:
                        trades_stream = client.orders.SubscribeTrades(SubscribeTradesRequest(account_id=target_account))
                        self.trades_stream_connected = True
                        logger.info(f"📡 [Финам TradesStream] Подписка SubscribeTrades активна (счёт: {target_account})")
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
                    logger.debug(f"[Финам Stream gRPC SubscribeTrades] Переподключение: {e}")
                    if self._is_running and self._using_grpc_stream:
                        time.sleep(3.0)

        def _run_combined_order_trade_stream(target_account: str):
            """Комбинированный двунаправленный стрим SubscribeOrderTrade (fallback для старых/альтернативных схем)."""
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
                self.orders_stream_connected = True
                self.trades_stream_connected = True
                logger.info(f"📡 [Финам OrderTradeStream] Подписка SubscribeOrderTrade активна (счёт: {target_account})")
                for resp in bidi_stream:
                    if not self._is_running or not self._using_grpc_stream:
                        break
                    # Сначала обрабатываем сделки (trades), чтобы агрегировать avg_price и commission в кэше
                    # до вызова обработчика статуса заявки (orders)
                    for tr in getattr(resp, "trades", []):
                        self._dispatch_grpc_trade(tr)
                    for st in getattr(resp, "orders", []):
                        self._dispatch_grpc_order_state(st)
            except Exception as e:
                logger.debug(f"[Финам Stream gRPC SubscribeOrderTrade] Завершен: {e}")
            finally:
                self.orders_stream_connected = False
                self.trades_stream_connected = False

        q_thread = threading.Thread(target=quote_listener, daemon=True, name="Finam-gRPC-Quotes")
        q_thread.start()

        bars_threads = []
        for s in symbols:
            bt = threading.Thread(target=bars_listener, args=(s,), daemon=True, name=f"Finam-gRPC-Bars-{s}")
            bt.start()
            bars_threads.append(bt)

        if acc_id:
            at = threading.Thread(target=account_listener, args=(acc_id,), daemon=True, name="Finam-gRPC-Account")
            at.start()
            ot = threading.Thread(target=orders_listener, args=(acc_id,), daemon=True, name="Finam-gRPC-Orders")
            ot.start()
            tt = threading.Thread(target=trades_listener, args=(acc_id,), daemon=True, name="Finam-gRPC-Trades")
            tt.start()

        # Контроль активности ведущего потока
        while self._is_running and self._using_grpc_stream:
            time.sleep(1.0)
            if not q_thread.is_alive():
                logger.warning(
                    f"⚠️ [Финам Stream gRPC] Поток котировок завершился ({quote_exit_reason[0]}), проверка переподключения..."
                )
                break

    def _run_websocket_streaming(self) -> bool:
        """
        Резервный цикл WebSocket-клиента (QUOTES, BARS, ORDERS, TRADES)
        с периодической проверкой (каждые 60 сек) и автоматическим возвратом (Failback) на ведущий gRPC-канал.
        Возвращает True, если сессия проработала стабильно (>10с), иначе False (для backoff).
        """
        if websocket is None:
            logger.error("❌ [Финам Stream] Модуль websocket-client не установлен")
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
        headers = {
            "Authorization": jwt_token if jwt_token.startswith("Bearer ") else f"Bearer {jwt_token}",
            "User-Agent": "Botik-Trade/1.0"
        }

        try:
            from .tls_utils import get_broker_ws_sslopt
        except ImportError:
            from tls_utils import get_broker_ws_sslopt
        ssl_opts = get_broker_ws_sslopt("finam")
        ws = websocket.WebSocket(sslopt=ssl_opts)
        ws.settimeout(15.0)
        ws.connect(self.WS_URL, header=headers, timeout=10)

        self._ws = ws
        self.is_connected = True
        connected_at = time.time()
        logger.info("✅ [Финам Stream WS] Резервный WebSocket подключен (активен мониторинг возврата на ведущий gRPC)!")

        self._send_ws_subscriptions(ws, jwt_token)

        last_ping_time = time.time()
        last_grpc_failback_probe = time.time()

        while self._is_running:
            now = time.time()
            # 1. Проактивная проверка возврата на ведущий gRPC-канал каждые GRPC_FAILBACK_INTERVAL (60 сек)
            if GRPC_AVAILABLE and (now - last_grpc_failback_probe >= self.GRPC_FAILBACK_INTERVAL):
                last_grpc_failback_probe = now
                if self._probe_grpc_ready():
                    logger.info(
                        "🔄 [Финам Stream Failback] Ведущий gRPC-канал снова доступен! "
                        "Переключение с резервного WebSocket обратно на ведущий gRPC..."
                    )
                    break

            # 2. Плановая ротация JWT до истечения
            if now - self._jwt_connected_time > 720:
                break

            try:
                frame = ws.recv()
                if not frame:
                    break
                self._handle_frame(frame, ws)
            except websocket.WebSocketTimeoutException:
                if time.time() - last_ping_time >= 15:
                    try:
                        ws.ping()
                        last_ping_time = time.time()
                    except Exception:
                        break
                continue
            except Exception:
                break

        self.is_connected = False
        self.orders_stream_connected = False
        self.trades_stream_connected = False
        try:
            ws.close()
        except Exception:
            pass
        self._ws = None
        return (time.time() - connected_at) > 10.0

    def _send_ws_subscriptions(self, ws: Any, token: str):
        """Отправляет WsRequest подписки на QUOTES, BARS, а также ORDERS и TRADES счета."""
        clean_token = token.replace("Bearer ", "").strip()
        symbols: List[str] = []

        for inst in self._subscriptions:
            raw_ticker = inst.get("ticker") or ""
            sym = _format_finam_symbol(
                raw_ticker,
                class_code=inst.get("classCode") or self._ticker_class_codes.get(str(raw_ticker).split("@")[0].strip().upper()),
                adapter=self.adapter,
            )
            if sym and sym not in symbols:
                symbols.append(sym)

        if symbols:
            quotes_req = {
                "action": "SUBSCRIBE",
                "type": "QUOTES",
                "data": {"symbols": symbols},
                "token": clean_token
            }
            try:
                ws.send(json.dumps(quotes_req))
            except Exception:
                pass

            for sym in symbols:
                bars_req = {
                    "action": "SUBSCRIBE",
                    "type": "BARS",
                    "data": {"symbol": sym, "timeframe": self._finam_timeframe},
                    "token": clean_token
                }
                try:
                    ws.send(json.dumps(bars_req))
                except Exception:
                    pass

        acc_id = self._get_account_id()
        if acc_id:
            for stream_type in ("ORDERS", "TRADES"):
                sub_req = {
                    "action": "SUBSCRIBE",
                    "type": stream_type,
                    "data": {"account_id": acc_id},
                    "token": clean_token,
                }
                try:
                    ws.send(json.dumps(sub_req))
                except Exception:
                    pass
            self.orders_stream_connected = True
            self.trades_stream_connected = True

    def _handle_frame(self, frame: str, ws: Any):
        """Парсинг и диспетчеризация конверта WsEnvelope (QUOTES, BARS, ORDERS, TRADES)."""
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
            if isinstance(quotes_list, list):
                for q in quotes_list:
                    if not isinstance(q, dict):
                        continue
                    last_p = _parse_finam_decimal(q.get("last"))
                    bid_p = _parse_finam_decimal(q.get("bid"))
                    ask_p = _parse_finam_decimal(q.get("ask"))
                    close_p = _parse_finam_decimal(q.get("close"))
                    price = last_p or close_p
                    if price <= 0 and bid_p > 0 and ask_p > 0 and ask_p >= bid_p:
                        if (ask_p - bid_p) / bid_p <= 0.02:
                            mid_p = (bid_p + ask_p) / 2.0
                            q_tkr = str(q.get("symbol") or payload.get("symbol") or "").split("@")[0].strip().upper()
                            ad_ref = (
                                self.adapter.get_cached_stream_price(q_tkr, max_age=3600.0)
                                if (self.adapter and hasattr(self.adapter, "get_cached_stream_price"))
                                else (getattr(self.adapter, "_cached_stream_price", None) if self.adapter else None)
                            )
                            ref_p = self._last_price or ad_ref
                            if not ref_p or ref_p <= 0 or abs(mid_p - ref_p) / ref_p <= 0.05:
                                price = mid_p
                    if price > 0:
                        self._last_price = price
                        if self.on_price_update:
                            try:
                                self.on_price_update(price)
                            except Exception:
                                pass

        elif sub_type == "BARS" or "bars" in payload:
            symbol = str(payload.get("symbol", "")).strip()
            ticker = symbol.split("@")[0] if symbol else ""
            bar_cc = self._resolve_ticker_class_code(ticker, symbol)
            bars_list = payload.get("bars", [])
            interval_mins = self.TIMEFRAME_MINUTES.get(self._finam_timeframe, 5)

            if isinstance(bars_list, list):
                for b in bars_list:
                    if not isinstance(b, dict):
                        continue
                    cl = _parse_finam_decimal(b.get("close"))
                    if cl <= 0:
                        continue
                    candle = Candle(
                        ticker=ticker or "FINAM",
                        class_code=bar_cc,
                        interval=interval_mins,
                        open=_parse_finam_decimal(b.get("open"), cl),
                        high=_parse_finam_decimal(b.get("high"), cl),
                        low=_parse_finam_decimal(b.get("low"), cl),
                        close=cl,
                        volume=int(_parse_finam_decimal(b.get("volume"), 0)),
                        timestamp=datetime.now(timezone.utc),
                        datetime_start=datetime.now(timezone.utc)
                    )
                    if self.on_candle_update:
                        try:
                            self.on_candle_update(candle)
                        except Exception:
                            pass
                    if self.on_price_update and cl > 0:
                        try:
                            self.on_price_update(cl)
                        except Exception:
                            pass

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
                    if self.on_trade_update:
                        try:
                            self.on_trade_update(trade_event)
                        except Exception:
                            pass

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
                    if self.on_order_update:
                        try:
                            self.on_order_update(order_event)
                        except Exception:
                            pass

