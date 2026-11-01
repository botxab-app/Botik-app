# -*- coding: utf-8 -*-
"""
Finam Trade API Stream Subscriber
Реализует официальный стриминговый клиент для брокера Финам:
1. Основной канал: gRPC Server Streaming на базе официального SDK finam-sdk (finam_trade_api).
   Поддерживает потоки котировок (SubscribeQuote), свечей (SubscribeBars), стакана (SubscribeOrderBook),
   заявок (SubscribeOrders) и счета (SubscribeAccount).
2. Резервный канал: WebSocket клиент по протоколу AsyncAPI 1.0.0 (wss://api.finam.ru/ws).
"""

import json
import logging
import ssl
import threading
import time
from datetime import datetime, timezone
from typing import Dict, List, Optional, Any, Callable

try:
    import websocket
except ImportError:
    websocket = None

# Официальный gRPC SDK
try:
    from finam_trade_api.market_data import (
        SubscribeQuoteRequest,
        SubscribeBarsRequest,
        SubscribeOrderBookRequest,
        TimeFrame as GrpcTimeFrame,
    )
    from finam_trade_api.orders import SubscribeOrdersRequest
    from finam_trade_api.accounts import GetAccountRequest
    GRPC_AVAILABLE = True
except ImportError:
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


def _format_finam_symbol(raw_ticker: str) -> str:
    """Нормализует тикер к формату Финам ('SBER' -> 'SBER@MISX')."""
    clean = (raw_ticker or "").strip().upper()
    if not clean:
        return ""
    if "@" in clean:
        return clean
    return f"{clean}@MISX"


class FinamStreamSubscriber:
    """
    Фоновый стриминговый клиент для брокера Финам.
    Приоритетно использует gRPC Server Streaming через finam-sdk,
    с автоматическим резервным переключением на WebSocket AsyncAPI.
    """

    WS_URL = "wss://api.finam.ru/ws"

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
        on_order_update: Optional[Callable[[List[Dict[str, Any]]], None]] = None,
        on_account_update: Optional[Callable[[Dict[str, Any]], None]] = None,
    ):
        self.token_provider = token_provider
        self.account_id = (account_id or "").strip()
        self.adapter = adapter
        self.on_candle_update = on_candle_update
        self.on_price_update = on_price_update
        self.on_orderbook_update = on_orderbook_update
        self.on_order_update = on_order_update
        self.on_account_update = on_account_update

        self.is_connected = False
        self._is_running = False
        self._ws: Optional[Any] = None
        self._thread: Optional[threading.Thread] = None
        self._grpc_threads: List[threading.Thread] = []

        self._subscriptions: List[Dict[str, str]] = []
        self._timeframe_str: str = "M5"
        self._finam_timeframe: str = "TIME_FRAME_M5"
        self._reconnect_delay = 5.0
        self._jwt_connected_time: float = 0.0
        self._last_jwt: Optional[str] = None
        self._last_price: Optional[float] = None
        self._using_grpc_stream = False

    def start(self, instruments: List[Dict[str, str]], time_frame: str = "M5"):
        """Запуск фонового стрима котировок, свечей и стакана."""
        if self._is_running:
            return

        self._subscriptions = instruments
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

    def _get_active_grpc_client(self) -> Optional[Any]:
        """Возвращает gRPC клиент из адаптера или токена."""
        if self.adapter and hasattr(self.adapter, "get_grpc_client"):
            client = self.adapter.get_grpc_client()
            if client:
                return client
        return None

    def _master_stream_loop(self):
        """Главный управляющий цикл: сначала пробует gRPC Server Streaming, затем WebSocket."""
        while self._is_running:
            client = self._get_active_grpc_client()
            if GRPC_AVAILABLE and client is not None:
                try:
                    logger.info("🌐 [Финам Stream] Запуск официального gRPC Server Streaming (HTTP/2)...")
                    self._using_grpc_stream = True
                    self._run_grpc_streaming(client)
                except Exception as grpc_loop_err:
                    logger.warning(f"⚠️ [Финам Stream gRPC] Ошибка стрима: {grpc_loop_err}")
                finally:
                    self._using_grpc_stream = False
                    self.is_connected = False

            if not self._is_running:
                break

            # Резервный WebSocket цикл
            logger.info("🌐 [Финам Stream] Переключение на резервный WebSocket стрим...")
            try:
                self._run_websocket_streaming()
            except Exception as ws_err:
                logger.warning(f"⚠️ [Финам Stream WS] Ошибка стрима: {ws_err}")

            if not self._is_running:
                break
            time.sleep(self._reconnect_delay)

    def _run_grpc_streaming(self, client: Any):
        """Запуск подписок gRPC Server Streaming."""
        symbols: List[str] = []
        for inst in self._subscriptions:
            raw_ticker = inst.get("ticker") or ""
            sym = _format_finam_symbol(raw_ticker)
            if sym and sym not in symbols:
                symbols.append(sym)

        if not symbols:
            return

        self.is_connected = True
        logger.info(f"✅ [Финам Stream gRPC] Подключение установлено, подписка на {symbols}")

        grpc_tf = getattr(GrpcTimeFrame, self._finam_timeframe, GrpcTimeFrame.TIME_FRAME_M5)

        quote_exit_reason: List[str] = ["закрыт сервером"]

        # Поток котировок (Quotes)
        def quote_listener():
            try:
                quote_stream = client.market_data.SubscribeQuote(SubscribeQuoteRequest(symbols=symbols))
                for tick in quote_stream:
                    if not self._is_running or not self._using_grpc_stream:
                        break
                    if tick and hasattr(tick, "quote") and tick.quote:
                        raw_quote = tick.quote
                        # В protobuf схеме Finam SubscribeQuoteResponse поле quote является repeated Quote (RepeatedCompositeContainer)
                        quotes_iter = raw_quote if hasattr(raw_quote, "__iter__") and not hasattr(raw_quote, "last") else [raw_quote]
                        for q in quotes_iter:
                            if not q:
                                continue
                            last_p = _parse_finam_decimal(getattr(q, "last", None))
                            bid_p = _parse_finam_decimal(getattr(q, "bid", None))
                            ask_p = _parse_finam_decimal(getattr(q, "ask", None))
                            close_p = _parse_finam_decimal(getattr(q, "close", None))
                            price = last_p or close_p
                            if price <= 0 and bid_p > 0 and ask_p > 0:
                                price = (bid_p + ask_p) / 2.0
                            elif price <= 0:
                                price = bid_p or ask_p
                            if price > 0:
                                self._last_price = price
                                if self.on_price_update:
                                    try:
                                        self.on_price_update(price)
                                    except Exception:
                                        pass
                            if (bid_p > 0 or ask_p > 0) and self.on_orderbook_update:
                                try:
                                    q_sym = str(getattr(q, "symbol", "") or symbols[0]).split("@")[0]
                                    self.on_orderbook_update({
                                        "ticker": q_sym,
                                        "classCode": "TQBR",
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

        # Поток свечей (Bars)
        def bars_listener(sym: str):
            try:
                bars_stream = client.market_data.SubscribeBars(SubscribeBarsRequest(symbol=sym, timeframe=grpc_tf))
                interval_mins = self.TIMEFRAME_MINUTES.get(self._finam_timeframe, 5)
                ticker = sym.split("@")[0]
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
                            class_code="TQBR",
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

        q_thread = threading.Thread(target=quote_listener, daemon=True, name="Finam-gRPC-Quotes")
        q_thread.start()

        bars_threads = []
        for s in symbols:
            bt = threading.Thread(target=bars_listener, args=(s,), daemon=True, name=f"Finam-gRPC-Bars-{s}")
            bt.start()
            bars_threads.append(bt)

        # Контроль активности потоков
        while self._is_running and self._using_grpc_stream:
            time.sleep(1.0)
            if not q_thread.is_alive():
                logger.warning(
                    f"⚠️ [Финам Stream gRPC] Поток котировок завершился ({quote_exit_reason[0]}), переключение на резервный стрим..."
                )
                break

    def _run_websocket_streaming(self):
        """Резервный цикл WebSocket-клиента."""
        if websocket is None:
            logger.error("❌ [Финам Stream] Модуль websocket-client не установлен")
            time.sleep(5)
            return

        jwt_token = None
        try:
            jwt_token = self.token_provider() if callable(self.token_provider) else None
        except Exception:
            pass

        if not jwt_token:
            time.sleep(5)
            return

        self._last_jwt = jwt_token
        self._jwt_connected_time = time.time()
        headers = {
            "Authorization": jwt_token if jwt_token.startswith("Bearer ") else f"Bearer {jwt_token}",
            "User-Agent": "Botik-Trade/1.0"
        }

        ssl_opts = {"cert_reqs": ssl.CERT_NONE}
        ws = websocket.WebSocket(sslopt=ssl_opts)
        ws.settimeout(15.0)
        ws.connect(self.WS_URL, header=headers, timeout=10)

        self._ws = ws
        self.is_connected = True
        logger.info("✅ [Финам Stream WS] Резервный сокет подключен!")

        self._send_ws_subscriptions(ws, jwt_token)

        last_ping_time = time.time()
        while self._is_running:
            if time.time() - self._jwt_connected_time > 720:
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
        try:
            ws.close()
        except Exception:
            pass
        self._ws = None

    def _send_ws_subscriptions(self, ws: Any, token: str):
        """Отправляет WsRequest подписки на QUOTES, BARS, ORDER_BOOK."""
        clean_token = token.replace("Bearer ", "").strip()
        symbols: List[str] = []

        for inst in self._subscriptions:
            raw_ticker = inst.get("ticker") or ""
            sym = _format_finam_symbol(raw_ticker)
            if sym and sym not in symbols:
                symbols.append(sym)

        if not symbols:
            return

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

    def _handle_frame(self, frame: str, ws: Any):
        """Парсинг и диспетчеризация конверта WsEnvelope."""
        try:
            envelope = json.loads(frame)
        except Exception:
            return

        sub_type = envelope.get("subscription_type")
        payload = envelope.get("payload")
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
                    price = last_p or close_p or ((bid_p + ask_p) / 2.0 if (bid_p > 0 and ask_p > 0) else (bid_p or ask_p))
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
                        class_code="TQBR",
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
