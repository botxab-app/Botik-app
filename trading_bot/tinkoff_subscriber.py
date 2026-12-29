# -*- coding: utf-8 -*-
"""
T-Bank (T-Invest API v1 / v2) Hybrid Bidirectional Stream Subscriber
Спецификация протокола: https://developer.tbank.ru/invest/intro/developer/protocols/grpc

Реализует официальный двунаправленный стриминг котировок, свечей и стакана в едином потоке
(MarketDataStreamService/MarketDataStream) по двум транспортам:
1. Приоритетный транспорт: Нативный бинарный gRPC HTTP/2 поток (invest-public-api.tbank.ru:443)
   через TinkoffGrpcClient (Protobuf v3).
2. Резервный транспорт (Fallback): Официальный WebSocket-шлюз Т-Инвестиций
   (wss://invest-public-api.tbank.ru/ws/tinkoff.public.invest.api.contract.v1.MarketDataStreamService/MarketDataStream)
   с поддержкой как пакета websocket-client, так и встроенного автономного RFC 6455 SSL-клиента
   (для работы в минимальных окружениях без pip-пакетов).
"""

import base64
import json
import logging
import os
import queue
import socket
import ssl
import struct
import threading
import time
from datetime import datetime, timezone
from typing import Dict, List, Optional, Any, Callable, Iterator, Tuple
from urllib.parse import urlparse

try:
    import websocket
except ImportError:
    websocket = None

try:
    from .candle_subscriber import Candle
    from .common import logger
    from .http_client import requests, get_shared_ssl_context
    from .tinkoff_grpc import (
        GRPC_AVAILABLE,
        TinkoffGrpcClient,
        quotation_to_float,
    )
except ImportError:
    from candle_subscriber import Candle
    from common import logger
    from http_client import requests, get_shared_ssl_context
    from tinkoff_grpc import (
        GRPC_AVAILABLE,
        TinkoffGrpcClient,
        quotation_to_float,
    )


def create_tbank_ssl_context(verify: bool = True) -> ssl.SSLContext:
    """
    Создает защищенный TLS-контекст (TLS 1.2+) для подключения к серверам tbank.ru
    с обязательной проверкой сертификата (включая поддержку бандла НУЦ Минцифры через BROKER_CA_BUNDLE).
    """
    try:
        from .tls_utils import create_broker_ssl_context
    except ImportError:
        from tls_utils import create_broker_ssl_context
    return create_broker_ssl_context("tbank")


class _PurePythonWebSocket:
    """
    Автономный легковесный клиент WebSocket (RFC 6455 поверх TLS/SSL) на стандартной библиотеке Python.
    Используется автоматически, если внешний пакет websocket-client не установлен в системе.
    """

    def __init__(self):
        self._sock: Optional[ssl.SSLSocket] = None

    def connect(
        self,
        url: str,
        headers: Optional[Dict[str, str]] = None,
        subprotocols: Optional[List[str]] = None,
        timeout: float = 10.0,
        verify_ssl: bool = True,
    ):
        parsed = urlparse(url)
        host = parsed.hostname or "invest-public-api.tbank.ru"
        port = parsed.port or (443 if parsed.scheme == "wss" else 80)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        raw_sock = socket.create_connection((host, port), timeout=timeout)
        ctx = create_tbank_ssl_context(verify=verify_ssl)
        ssl_sock = ctx.wrap_socket(raw_sock, server_hostname=host)
        ssl_sock.settimeout(timeout)

        ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
        req_lines = [
            f"GET {path} HTTP/1.1",
            f"Host: {host}:{port}" if port != 443 else f"Host: {host}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {ws_key}",
            "Sec-WebSocket-Version: 13",
        ]
        if subprotocols:
            req_lines.append(f"Sec-WebSocket-Protocol: {', '.join(subprotocols)}")
        if headers:
            for k, v in headers.items():
                req_lines.append(f"{k}: {v}")
        req_lines.append("\r\n")
        ssl_sock.sendall("\r\n".join(req_lines).encode("utf-8"))

        # Читаем HTTP 101 Switching Protocols заголовок
        resp_buf = bytearray()
        while b"\r\n\r\n" not in resp_buf:
            chunk = ssl_sock.recv(1024)
            if not chunk:
                ssl_sock.close()
                raise ConnectionError("Сервер закрыл соединение во время WebSocket handshake")
            resp_buf.extend(chunk)
        header_text = resp_buf.split(b"\r\n\r\n", 1)[0].decode("utf-8", errors="replace")
        status_line = header_text.splitlines()[0] if header_text else ""
        if "101" not in status_line:
            ssl_sock.close()
            raise ConnectionError(f"WebSocket handshake отклонен: {status_line}")

        self._sock = ssl_sock

    @staticmethod
    def _encode_frame(payload: bytes, opcode: int = 0x1) -> bytes:
        b0 = 0x80 | (opcode & 0x0F)
        length = len(payload)
        mask = os.urandom(4)
        if length <= 125:
            hdr = bytes([b0, 0x80 | length]) + mask
        elif length <= 65535:
            hdr = bytes([b0, 0x80 | 126]) + struct.pack("!H", length) + mask
        else:
            hdr = bytes([b0, 0x80 | 127]) + struct.pack("!Q", length) + mask
        masked = bytes(payload[i] ^ mask[i % 4] for i in range(length))
        return hdr + masked

    def _read_exact(self, n: int) -> bytes:
        if not self._sock:
            raise ConnectionError("WebSocket закрыт")
        buf = bytearray()
        while len(buf) < n:
            chunk = self._sock.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("Удаленный хост закрыл WebSocket")
            buf.extend(chunk)
        return bytes(buf)

    def send(self, data: str):
        if not self._sock:
            raise ConnectionError("WebSocket не подключен")
        frame = self._encode_frame(data.encode("utf-8"), opcode=0x1)
        self._sock.sendall(frame)

    def recv(self) -> str:
        while True:
            b0_b1 = self._read_exact(2)
            opcode = b0_b1[0] & 0x0F
            is_masked = bool(b0_b1[1] & 0x80)
            length = b0_b1[1] & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read_exact(8))[0]
            mask = self._read_exact(4) if is_masked else None
            payload = self._read_exact(length) if length > 0 else b""
            if is_masked and mask:
                payload = bytes(payload[i] ^ mask[i % 4] for i in range(length))

            if opcode == 0x8:  # Close
                raise ConnectionError("WebSocket закрыт сервером (opcode 8)")
            if opcode == 0x9:  # Ping -> отправляем Pong
                if self._sock:
                    self._sock.sendall(self._encode_frame(payload, opcode=0xA))
                continue
            if opcode in (0x1, 0x2):
                return payload.decode("utf-8", errors="replace")

    def close(self):
        if self._sock:
            try:
                self._sock.close()
            except Exception:
                pass
            self._sock = None


class TinkoffStreamSubscriber:
    """
    Двунаправленный стрим рыночных данных Т-Банка в едином потоке (MarketDataStream):
    - Приоритетно запускает нативный gRPC HTTP/2 поток через TinkoffGrpcClient (invest-public-api.tbank.ru:443).
    - Автоматически переключается на WebSocket-шлюз при недоступности gRPC.
    Подписывается на:
    1. subscribeCandlesRequest (формирующиеся и закрытые свечи с заданным интервалом)
    2. subscribeLastPriceRequest (каждая реальная сделка / тик котировки)
    3. subscribeOrderBookRequest (стакан лучших цен / глубина 20)
    """

    PRIMARY_WS_URL = "wss://invest-public-api.tbank.ru/ws/tinkoff.public.invest.api.contract.v1.MarketDataStreamService/MarketDataStream"
    BACKUP_WS_URL = "wss://invest-public-api.tinkoff.ru/ws/tinkoff.public.invest.api.contract.v1.MarketDataStreamService/MarketDataStream"
    ORDER_STATE_WS_URL = "wss://invest-public-api.tbank.ru/ws/tinkoff.public.invest.api.contract.v1.OrdersStreamService/OrderStateStream"
    TRADES_WS_URL = "wss://invest-public-api.tbank.ru/ws/tinkoff.public.invest.api.contract.v1.OrdersStreamService/TradesStream"
    PRIMARY_REST_URL = "https://invest-public-api.tbank.ru/rest"
    BACKUP_REST_URL = "https://invest-public-api.tinkoff.ru/rest"

    GRPC_FAILBACK_INTERVAL = 60.0
    FAST_GRPC_RETRIES = 2

    INTERVAL_MAP = {
        "M1": "SUBSCRIPTION_INTERVAL_ONE_MINUTE",
        "M5": "SUBSCRIPTION_INTERVAL_FIVE_MINUTES",
        "M15": "SUBSCRIPTION_INTERVAL_FIFTEEN_MINUTES",
        "M30": "SUBSCRIPTION_INTERVAL_30_MIN",
        "H1": "SUBSCRIPTION_INTERVAL_ONE_HOUR",
        "H4": "SUBSCRIPTION_INTERVAL_4_HOUR",
        "D": "SUBSCRIPTION_INTERVAL_ONE_DAY",
        "W": "SUBSCRIPTION_INTERVAL_WEEK",
    }

    TF_TO_MINUTES = {
        "M1": 1,
        "M5": 5,
        "M15": 15,
        "M30": 30,
        "H1": 60,
        "H4": 240,
        "D": 1440,
        "W": 10080,
    }

    def __init__(
        self,
        token: str,
        on_candle_update: Optional[Callable] = None,
        on_price_update: Optional[Callable] = None,
        on_orderbook_update: Optional[Callable] = None,
        adapter: Optional[Any] = None,
        account_id: Optional[str] = None,
        on_order_state_update: Optional[Callable] = None,
        on_trades_update: Optional[Callable] = None,
    ):
        self.token = (token or "").strip()
        self.adapter = adapter
        self.account_id = (
            (account_id or "").strip()
            or (getattr(adapter, "account_id", "") if adapter else "")
            or None
        )
        self.on_candle_update = on_candle_update
        self.on_price_update = on_price_update
        self.on_orderbook_update = on_orderbook_update
        self.on_order_state_update = on_order_state_update
        self.on_trades_update = on_trades_update

        self._is_running = False
        self._thread: Optional[threading.Thread] = None
        self._order_state_thread: Optional[threading.Thread] = None
        self._trades_thread: Optional[threading.Thread] = None
        self._ws: Optional[Any] = None
        self._grpc_stream: Optional[Any] = None
        self._order_state_stream: Optional[Any] = None
        self._trades_stream: Optional[Any] = None

        self._use_grpc: bool = bool(GRPC_AVAILABLE and self.token)
        self._grpc_client: Optional[TinkoffGrpcClient] = (
            adapter.get_grpc_client()
            if (adapter and hasattr(adapter, "get_grpc_client") and adapter.get_grpc_client())
            else (TinkoffGrpcClient(api_token=self.token) if self._use_grpc else None)
        )

        self._instrument_id_cache: Dict[str, str] = {}
        self._id_to_ticker: Dict[str, str] = {}
        self._subscriptions: List[Dict[str, str]] = []
        self._timeframe = "M5"
        self._last_candles: Dict[str, Candle] = {}
        self._reconnect_delay = 3.0
        self.is_connected = False
        self.orders_stream_connected = False
        self.trades_stream_connected = False
        self.last_price: float = 0.0
        self.last_update_time: float = 0.0
        self.last_reconnect_ts: float = 0.0
        self.transport_mode: str = "grpc" if self._use_grpc else "ws"

    def _probe_grpc_ready(self) -> bool:
        """
        Бесшовная проверка доступности ведущего gRPC-канала Т-Банка во время работы на резервном WebSocket.
        Не сбрасывает активный gRPC-канал, если основной поток MarketDataStream уже работает по gRPC,
        чтобы не вызывать обрыв 'Stream removed (Channel closed!)' у соседних потоков.
        """
        if not GRPC_AVAILABLE or not self.token:
            return False
        try:
            # Если ведущий поток MarketDataStream уже активно работает по gRPC — канал жив,
            # ни в коем случае не вызываем reset_channel!
            if self.is_connected and self.transport_mode == "grpc" and self._grpc_client is not None:
                self._use_grpc = True
                return True

            if self._grpc_client is None:
                self._grpc_client = (
                    self.adapter.get_grpc_client()
                    if (self.adapter and hasattr(self.adapter, "get_grpc_client") and self.adapter.get_grpc_client())
                    else TinkoffGrpcClient(api_token=self.token)
                )

            # Сначала пробуем легкий унарный вызов на текущем канале без принудительного закрытия
            try:
                data = self._grpc_client.get_accounts(timeout=5.0)
                if isinstance(data, dict) and "accounts" in data:
                    self._use_grpc = True
                    if self.adapter and hasattr(self.adapter, "_use_grpc"):
                        self.adapter._use_grpc = True
                    return True
            except Exception:
                pass

            # Пересоздаем канал только если ни один gRPC-стрим сейчас не активен
            if not self.is_connected and not self.orders_stream_connected and not self.trades_stream_connected:
                self._grpc_client.reset_channel(switch_target=True)
                data = self._grpc_client.get_accounts(timeout=5.0)
                if isinstance(data, dict) and "accounts" in data:
                    self._use_grpc = True
                    if self.adapter and hasattr(self.adapter, "_use_grpc"):
                        self.adapter._use_grpc = True
                    return True
        except Exception as e:
            logger.debug(f"[T-Bank gRPC Probe] Ведущий gRPC пока недоступен: {e}")
        return False

    def _resolve_instrument_id(self, ticker: str) -> Optional[str]:
        clean = (ticker or "").strip().upper()
        if not clean:
            return None
        if clean in self._instrument_id_cache:
            return self._instrument_id_cache[clean]

        # 1. Используем кэш и резолвер адаптера, если он передан
        if self.adapter and hasattr(self.adapter, "resolve_instrument_id"):
            try:
                iid = self.adapter.resolve_instrument_id(clean)
                if iid:
                    self._instrument_id_cache[clean] = iid
                    self._id_to_ticker[iid] = clean
                    figi = getattr(self.adapter, "_figi_cache", {}).get(clean)
                    if figi:
                        self._id_to_ticker[figi] = clean
                    return iid
            except Exception:
                pass

        # 2. Резолв через gRPC клиент
        if self._use_grpc and self._grpc_client:
            try:
                data = self._grpc_client.find_instrument(clean, timeout=8.0)
                for inst in data.get("instruments", []):
                    if inst.get("ticker") == clean and inst.get("classCode") in ("TQBR", "TQTF", "SPBFUT", ""):
                        uid = inst.get("uid") or inst.get("figi")
                        figi = inst.get("figi")
                        if uid:
                            self._instrument_id_cache[clean] = uid
                            self._id_to_ticker[uid] = clean
                            if figi:
                                self._id_to_ticker[figi] = clean
                            return uid
            except Exception:
                pass

        # 3. Резолв через REST-шлюз
        for rest_base in (self.PRIMARY_REST_URL, self.BACKUP_REST_URL):
            try:
                url = f"{rest_base}/tinkoff.public.invest.api.contract.v1.InstrumentsService/FindInstrument"
                headers = {
                    "Authorization": f"Bearer {self.token}",
                    "Content-Type": "application/json",
                    "x-app-name": "botik.martingale",
                }
                resp = requests.post(url, json={"query": clean}, headers=headers, timeout=8)
                if resp.status_code == 200:
                    instruments = resp.json().get("instruments", [])
                    for inst in instruments:
                        if inst.get("ticker") == clean and inst.get("classCode") in ("TQBR", "TQTF", "SPBFUT", ""):
                            uid = inst.get("uid") or inst.get("figi")
                            figi = inst.get("figi")
                            if uid:
                                self._instrument_id_cache[clean] = uid
                                self._id_to_ticker[uid] = clean
                                if figi:
                                    self._id_to_ticker[figi] = clean
                                return uid
            except Exception as e:
                logger.debug(f"[T-Bank Stream] Ошибка резолва {clean} через {rest_base}: {e}")
        return None

    def start(self, instruments: List[Dict[str, str]], time_frame: str = "M5"):
        """Запуск фонового двунаправленного стрима котировок, свечей, стакана и ордеров Т-Банка."""
        if self._is_running:
            return

        self._subscriptions = instruments
        self._timeframe = time_frame.upper()
        self._is_running = True

        # Запускаем стримы отслеживания заявок и сделок (OrdersStreamService: OrderStateStream)
        if self.adapter:
            try:
                if hasattr(self.adapter, "authenticate"):
                    self.adapter.authenticate()
                resolved_acc = getattr(self.adapter, "account_id", None)
                if resolved_acc:
                    self.account_id = resolved_acc
            except Exception:
                pass

        prev_stack = 0
        try:
            prev_stack = threading.stack_size(512 * 1024)
        except Exception:
            prev_stack = 0

        try:
            self._thread = threading.Thread(target=self._stream_loop, daemon=True, name="TBank-Stream")
            self._thread.start()

            if self.account_id:
                if self.on_order_state_update is not None:
                    self._order_state_thread = threading.Thread(
                        target=self._order_state_stream_loop,
                        daemon=True,
                        name="TBank-OrderStateStream",
                    )
                    self._order_state_thread.start()
                    self.trades_stream_connected = True
                elif self.on_trades_update is not None:
                    self._trades_thread = threading.Thread(
                        target=self._trades_stream_loop,
                        daemon=True,
                        name="TBank-TradesStream",
                    )
                    self._trades_thread.start()
        finally:
            if prev_stack is not None:
                try:
                    threading.stack_size(prev_stack)
                except Exception:
                    pass

        proto_label = "gRPC HTTP/2" if self._use_grpc else "WebSocket"
        if instruments:
            logger.info(
                f"⚡ [T-Bank Stream] Фоновый двунаправленный поток ({proto_label}) запущен для {instruments} (ТФ: {self._timeframe})"
            )
        else:
            logger.debug(
                f"⚡ [T-Bank Stream] Фоновый поток ({proto_label}) инициализирован (без начальных подписок)"
            )

    def stop(self):
        """Остановка фонового стрима."""
        self._is_running = False
        self.is_connected = False
        self.orders_stream_connected = False
        self.trades_stream_connected = False
        for stream_attr in ("_grpc_stream", "_order_state_stream", "_trades_stream"):
            st_obj = getattr(self, stream_attr, None)
            if st_obj is not None:
                try:
                    st_obj.cancel()
                except Exception:
                    pass
                setattr(self, stream_attr, None)
        if self._ws is not None:
            try:
                self._ws.close()
            except Exception:
                pass
            self._ws = None
        for th_attr in ("_thread", "_order_state_thread", "_trades_thread"):
            th = getattr(self, th_attr, None)
            if th and th.is_alive():
                th.join(timeout=1.5)
        logger.info("🛑 [T-Bank Stream] Стрим остановлен")

    def _run_ws_orders_fallback(self, ws_url: str, sub_payload: Dict[str, Any], event_key: str, callback: Callable, stream_label: str):
        """
        Резервный WebSocket-клиент для OrderStateStream / TradesStream при временной недоступности gRPC
        с автоматическим возвратом (Failback) на ведущий gRPC каждые 60 секунд.
        """
        ws_obj = None
        try:
            headers = {
                "Authorization": f"Bearer {self.token}",
                "x-app-name": "botik.martingale",
            }
            try:
                from .tls_utils import get_broker_ws_sslopt
            except ImportError:
                from tls_utils import get_broker_ws_sslopt
            if websocket is not None:
                ws_obj = websocket.WebSocket(sslopt=get_broker_ws_sslopt("tbank"))
                ws_obj.settimeout(15.0)
                ws_obj.connect(ws_url, header=headers, subprotocols=["json", self.token], timeout=10)
            else:
                ws_obj = _PurePythonWebSocket()
                ws_obj.connect(ws_url, headers=headers, subprotocols=["json", self.token], timeout=15.0, verify_ssl=True)

            ws_obj.send(json.dumps(sub_payload))
            logger.info(f"✅ [T-Bank {stream_label} WS] Резервный WebSocket подключен (активен мониторинг возврата на gRPC)")

            last_probe = time.time()
            while self._is_running:
                if GRPC_AVAILABLE and (time.time() - last_probe >= self.GRPC_FAILBACK_INTERVAL):
                    last_probe = time.time()
                    if self._probe_grpc_ready():
                        logger.info(f"🔄 [T-Bank {stream_label} Failback] Возврат с резервного WS на ведущий gRPC!")
                        break
                try:
                    frame = ws_obj.recv()
                    if not frame:
                        break
                    ev = json.loads(frame)
                    if isinstance(ev, dict) and event_key in ev and callback:
                        callback(ev[event_key])
                except socket.timeout:
                    continue
                except Exception as r_err:
                    if websocket is not None and isinstance(r_err, getattr(websocket, "WebSocketTimeoutException", ())):
                        continue
                    break
        except Exception as e:
            logger.debug(f"[T-Bank {stream_label} WS] Ошибка резервного потока: {e}")
        finally:
            if ws_obj:
                try:
                    ws_obj.close()
                except Exception:
                    pass

    def _order_state_stream_loop(self):
        """
        Фоновый поток подписки на статусы поручений Т-Банка (OrdersStreamService/OrderStateStream).
        Приоритет — ведущий gRPC-канал (с быстрым реконнектом); резерв — WebSocket с Failback на gRPC каждые 60 сек.
        """
        fail_count = 0
        while self._is_running and self.account_id:
            cycle_started = time.time()
            if GRPC_AVAILABLE and self._grpc_client:
                for attempt in range(self.FAST_GRPC_RETRIES):
                    if not self._is_running:
                        break
                    attempt_started = time.time()
                    try:
                        if fail_count == 0 or attempt == 0:
                            logger.info(
                                f"📡 [T-Bank OrdersStream] Подключение к ведущему gRPC OrderStateStream (счёт: {self.account_id})..."
                            )
                        stream = self._grpc_client.order_state_stream(
                            accounts=[str(self.account_id)],
                            ping_delay_millis=60000,
                        )
                        self._order_state_stream = stream
                        self.orders_stream_connected = True
                        self.trades_stream_connected = True
                        for event in stream:
                            if not self._is_running:
                                break
                            if not isinstance(event, dict):
                                continue
                            if "subscription" in event:
                                fail_count = 0
                                logger.info(
                                    f"✅ [T-Bank OrdersStream] Подписка gRPC OrderStateStream активна (stream_id={event['subscription'].get('streamId')})"
                                )
                                continue
                            if "orderState" in event:
                                os_payload = event["orderState"]
                                if self.on_order_state_update:
                                    try:
                                        self.on_order_state_update(os_payload)
                                    except Exception as cb_err:
                                        logger.debug(f"[T-Bank OrdersStream] Ошибка callback OrderStateStream: {cb_err}")
                                # OrderState уже включает список сделок trades — передаем их в on_trades_update без запуска дублирующего потока
                                if self.on_trades_update and isinstance(os_payload, dict) and os_payload.get("trades"):
                                    try:
                                        self.on_trades_update({
                                            "orderId": os_payload.get("orderId", ""),
                                            "createdAt": os_payload.get("createdAt", ""),
                                            "direction": os_payload.get("direction", ""),
                                            "figi": os_payload.get("figi", ""),
                                            "trades": os_payload.get("trades", []),
                                            "accountId": os_payload.get("accountId", ""),
                                            "instrumentUid": os_payload.get("instrumentUid", ""),
                                        })
                                    except Exception as tr_err:
                                        logger.debug(f"[T-Bank OrdersStream] Ошибка проброса сделок в on_trades_update: {tr_err}")
                    except Exception as err:
                        if self._is_running:
                            logger.debug(f"[T-Bank OrdersStream] Сбой gRPC OrderStateStream (попытка {attempt + 1}): {err}")
                            if self._grpc_client and hasattr(self._grpc_client, "reset_stream_channel"):
                                self._grpc_client.reset_stream_channel("order_state")
                    finally:
                        self.orders_stream_connected = False
                        self.trades_stream_connected = False
                        self._order_state_stream = None
                    if (time.time() - attempt_started) > 30.0:
                        fail_count = 0
                    if self._is_running and attempt + 1 < self.FAST_GRPC_RETRIES:
                        self._sleep_interruptible(1.5 if fail_count == 0 else min(10.0, self._backoff_for_failures(fail_count)))

            if not self._is_running:
                break

            # Резервный WebSocket OrderStateStream с автоматическим Failback на gRPC
            if self.on_order_state_update:
                self._run_ws_orders_fallback(
                    ws_url=self.ORDER_STATE_WS_URL,
                    sub_payload={"accounts": [str(self.account_id)], "pingDelayMillis": 60000},
                    event_key="orderState",
                    callback=self.on_order_state_update,
                    stream_label="OrdersStream",
                )
            if (time.time() - cycle_started) > 30.0:
                fail_count = 0
            else:
                fail_count += 1
            if self._is_running:
                self._sleep_interruptible(self._backoff_for_failures(fail_count))

    _RECONNECT_BACKOFF_STEPS = (3.0, 10.0, 20.0, 30.0, 60.0)

    def _sleep_interruptible(self, seconds: float) -> None:
        end_ts = time.time() + max(0.0, float(seconds))
        while self._is_running and time.time() < end_ts:
            time.sleep(min(0.5, max(0.05, end_ts - time.time())))

    def _backoff_for_failures(self, fail_count: int) -> float:
        idx = min(max(0, fail_count - 1), len(self._RECONNECT_BACKOFF_STEPS) - 1)
        return self._RECONNECT_BACKOFF_STEPS[idx]

    def _trades_stream_loop(self):
        """
        Фоновый поток подписки на сделки по поручениям Т-Банка (OrdersStreamService/TradesStream).
        Приоритет — ведущий gRPC-канал (с быстрым реконнектом); резерв — WebSocket с Failback на gRPC каждые 60 сек.
        """
        fail_count = 0
        while self._is_running and self.account_id:
            cycle_started = time.time()
            if GRPC_AVAILABLE and self._grpc_client:
                for attempt in range(self.FAST_GRPC_RETRIES):
                    if not self._is_running:
                        break
                    attempt_started = time.time()
                    try:
                        if fail_count == 0 or attempt == 0:
                            logger.info(
                                f"📡 [T-Bank TradesStream] Подключение к ведущему gRPC TradesStream (счёт: {self.account_id})..."
                            )
                        stream = self._grpc_client.trades_stream(
                            accounts=[str(self.account_id)],
                            ping_delay_ms=60000,
                        )
                        self._trades_stream = stream
                        self.trades_stream_connected = True
                        for event in stream:
                            if not self._is_running:
                                break
                            if not isinstance(event, dict):
                                continue
                            if "subscription" in event:
                                fail_count = 0
                                logger.info(
                                    f"✅ [T-Bank TradesStream] Подписка gRPC TradesStream активна (stream_id={event['subscription'].get('streamId')})"
                                )
                                continue
                            if "orderTrades" in event and self.on_trades_update:
                                try:
                                    self.on_trades_update(event["orderTrades"])
                                except Exception as cb_err:
                                    logger.debug(f"[T-Bank TradesStream] Ошибка callback TradesStream: {cb_err}")
                    except Exception as err:
                        if self._is_running:
                            logger.debug(f"[T-Bank TradesStream] Сбой gRPC TradesStream (попытка {attempt + 1}): {err}")
                            if self._grpc_client and hasattr(self._grpc_client, "reset_stream_channel"):
                                self._grpc_client.reset_stream_channel("trades")
                    finally:
                        self.trades_stream_connected = False
                        self._trades_stream = None
                    if (time.time() - attempt_started) > 30.0:
                        fail_count = 0
                    if self._is_running and attempt + 1 < self.FAST_GRPC_RETRIES:
                        self._sleep_interruptible(1.5 if fail_count == 0 else min(10.0, self._backoff_for_failures(fail_count)))

            if not self._is_running:
                break

            # Резервный WebSocket TradesStream с автоматическим Failback на gRPC
            if self.on_trades_update:
                self._run_ws_orders_fallback(
                    ws_url=self.TRADES_WS_URL,
                    sub_payload={"accounts": [str(self.account_id)], "pingDelayMs": 60000},
                    event_key="orderTrades",
                    callback=self.on_trades_update,
                    stream_label="TradesStream",
                )
            if (time.time() - cycle_started) > 30.0:
                fail_count = 0
            else:
                fail_count += 1
            if self._is_running:
                self._sleep_interruptible(self._backoff_for_failures(fail_count))

    def _build_subscription_messages(self) -> List[Dict[str, Any]]:
        """Формирует список запросов подписки (свечи, тики, стакан) для отправки в поток."""
        interval_code = self.INTERVAL_MAP.get(self._timeframe, "SUBSCRIPTION_INTERVAL_FIVE_MINUTES")
        instrument_ids: List[str] = []

        for inst in self._subscriptions:
            iid = inst.get("instrumentId") or inst.get("uid") or inst.get("figi")
            ticker = (inst.get("ticker") or "").strip().upper()
            if not iid and ticker:
                iid = self._resolve_instrument_id(ticker)
            if iid:
                instrument_ids.append(iid)
                if ticker:
                    self._id_to_ticker[iid] = ticker

        if not instrument_ids:
            return []

        return [
            {
                "subscribeCandlesRequest": {
                    "subscriptionAction": "SUBSCRIPTION_ACTION_SUBSCRIBE",
                    "instruments": [{"instrumentId": iid, "interval": interval_code} for iid in instrument_ids],
                    "waitingClose": False,
                }
            },
            {
                "subscribeLastPriceRequest": {
                    "subscriptionAction": "SUBSCRIPTION_ACTION_SUBSCRIBE",
                    "instruments": [{"instrumentId": iid} for iid in instrument_ids],
                }
            },
            {
                "subscribeOrderBookRequest": {
                    "subscriptionAction": "SUBSCRIPTION_ACTION_SUBSCRIBE",
                    "instruments": [{"instrumentId": iid, "depth": 20} for iid in instrument_ids],
                }
            },
        ]

    def _run_grpc_stream(self) -> bool:
        """
        Выполняет подключение и чтение нативного двунаправленного gRPC стрима
        MarketDataStreamService/MarketDataStream по HTTP/2.
        Возвращает False, если требуется переключение на резервный WebSocket.
        """
        if not self._use_grpc or not self._grpc_client:
            return False

        sub_messages = self._build_subscription_messages()
        if not sub_messages:
            logger.warning("⚠️ [T-Bank gRPC Stream] Нет валидных instrument_id для подписки")
            return False

        req_queue: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()
        for msg in sub_messages:
            req_queue.put(msg)

        def _request_iterator() -> Iterator[Dict[str, Any]]:
            while self._is_running:
                try:
                    item = req_queue.get(timeout=1.0)
                    if item is None:
                        break
                    yield item
                except queue.Empty:
                    continue

        try:
            logger.info(
                f"🌐 [T-Bank gRPC Stream] Подключение к ведущему MarketDataStream ({self._grpc_client.current_target})..."
            )
            response_stream = self._grpc_client.market_data_stream(_request_iterator())
            self._grpc_stream = response_stream
            self.is_connected = True
            self.transport_mode = "grpc"
            self.last_reconnect_ts = time.time()
            logger.info("✅ [T-Bank gRPC Stream] Успешное подключение к ведущему gRPC MarketDataStream Т-Банка!")

            for event_dict in response_stream:
                if not self._is_running:
                    break
                if event_dict:
                    self._handle_parsed_event(event_dict)
            return True
        except Exception as grpc_err:
            if self._is_running:
                logger.warning(f"⚠️ [T-Bank gRPC Stream] Разрыв или ошибка gRPC потока ({grpc_err}), переподключение...")
                # Сбрасываем только изолированный канал MarketDataStream, не затрагивая OrderStateStream и TradesStream
                if self._grpc_client and hasattr(self._grpc_client, "reset_stream_channel"):
                    self._grpc_client.reset_stream_channel("market_data", switch_target=True)
            return False
        finally:
            self.is_connected = False
            self._grpc_stream = None

    def _stream_loop(self):
        """
        Основной цикл двунаправленного потока:
        1. Приоритет — ведущий бинарный gRPC HTTP/2 поток (с быстрыми попытками реконнекта).
        2. Резерв — WebSocket-шлюз Т-Банка.
        3. Каждые GRPC_FAILBACK_INTERVAL (60 сек) в режиме WebSocket проверяется готовность gRPC
           и выполняется автоматический возврат (Failback) на ведущий gRPC-канал.
        """
        ws_url_list = [self.PRIMARY_WS_URL, self.BACKUP_WS_URL]
        url_idx = 0
        verify_ssl = True
        fail_count = 0
        last_err_log_ts = 0.0

        while self._is_running:
            cycle_started = time.time()
            # 1. Пробуем ведущий нативный gRPC HTTP/2 стрим (до FAST_GRPC_RETRIES быстрых попыток)
            if GRPC_AVAILABLE and self._grpc_client:
                self._use_grpc = True
                grpc_recovered = False
                for grpc_attempt in range(self.FAST_GRPC_RETRIES):
                    if not self._is_running:
                        break
                    started_at = time.time()
                    ok = self._run_grpc_stream()
                    if not self._is_running:
                        break
                    if ok or (time.time() - started_at > 30.0):
                        grpc_recovered = True
                        fail_count = 0
                        break
                    if grpc_attempt + 1 < self.FAST_GRPC_RETRIES:
                        self._sleep_interruptible(1.5 if fail_count == 0 else min(10.0, self._backoff_for_failures(fail_count)))
                if not self._is_running:
                    break
                if grpc_recovered:
                    self._sleep_interruptible(1.0)
                    continue

            # 2. Временный резервный WebSocket стрим с периодической проверкой Failback на gRPC
            url = ws_url_list[url_idx % len(ws_url_list)]
            ws_connected_long = False
            try:
                sub_messages = self._build_subscription_messages()
                if not sub_messages:
                    fail_count += 1
                    now_m = time.time()
                    if fail_count == 1 or (now_m - last_err_log_ts) >= 300.0:
                        last_err_log_ts = now_m
                        logger.warning("⚠️ [T-Bank Stream] Ожидание резолва instrument_id для подписки...")
                    self._sleep_interruptible(self._backoff_for_failures(fail_count))
                    continue

                if fail_count == 0 or (time.time() - last_err_log_ts) >= 300.0:
                    logger.info(f"🌐 [T-Bank Stream WS] Временное подключение к резервному MarketDataStream ({url.split('/')[2]})...")
                headers = {
                    "Authorization": f"Bearer {self.token}",
                    "x-app-name": "botik.martingale",
                }

                try:
                    from .tls_utils import get_broker_ws_sslopt
                except ImportError:
                    from tls_utils import get_broker_ws_sslopt
                if websocket is not None:
                    ssl_opts = get_broker_ws_sslopt("tbank")
                    ws = websocket.WebSocket(sslopt=ssl_opts)
                    ws.settimeout(15.0)
                    ws.connect(
                        url,
                        header=headers,
                        subprotocols=["json", self.token],
                        timeout=10,
                    )
                else:
                    ws = _PurePythonWebSocket()
                    ws.connect(
                        url,
                        headers=headers,
                        subprotocols=["json", self.token],
                        timeout=15.0,
                        verify_ssl=True,
                    )

                self._ws = ws
                self.is_connected = True
                self.transport_mode = "ws"
                self.last_reconnect_ts = time.time()
                fail_count = 0
                ws_conn_ts = time.time()
                logger.info("✅ [T-Bank Stream WS] Резервный WebSocket подключен (активен мониторинг возврата на ведущий gRPC)!")

                for msg in sub_messages:
                    ws.send(json.dumps(msg))

                last_grpc_failback_probe = time.time()
                while self._is_running:
                    # Проактивная проверка возврата на ведущий gRPC каждые 60 сек
                    if GRPC_AVAILABLE and (time.time() - last_grpc_failback_probe >= self.GRPC_FAILBACK_INTERVAL):
                        last_grpc_failback_probe = time.time()
                        if self._probe_grpc_ready():
                            logger.info(
                                "🔄 [T-Bank Stream Failback] Ведущий gRPC-канал снова доступен! "
                                "Переключение с резервного WebSocket обратно на ведущий gRPC..."
                            )
                            ws_connected_long = True
                            break

                    try:
                        frame = ws.recv()
                        if not frame:
                            break
                        self._handle_frame(frame)
                    except socket.timeout:
                        continue
                    except Exception as recv_err:
                        if websocket is not None and isinstance(recv_err, getattr(websocket, "WebSocketTimeoutException", ())) :
                            continue
                        if self._is_running:
                            logger.warning(f"⚠️ [T-Bank Stream] Ошибка чтения фрейма: {recv_err}")
                        break

                if (time.time() - ws_conn_ts) > 30.0:
                    ws_connected_long = True

            except ssl.SSLCertVerificationError as ssl_err:
                logger.error(
                    f"❌ [T-Bank Stream] Ошибка проверки TLS-сертификата ({ssl_err}). "
                    f"Установите корневой сертификат НУЦ Минцифры и укажите BROKER_CA_BUNDLE (откат на CERT_NONE запрещён)."
                )
                fail_count += 1
                url_idx += 1
            except Exception as conn_err:
                if self._is_running:
                    now_e = time.time()
                    if fail_count == 0 or (now_e - last_err_log_ts) >= 300.0:
                        last_err_log_ts = now_e
                        logger.warning(f"⚠️ [T-Bank Stream] Ошибка соединения: {conn_err}")
                    else:
                        logger.debug(f"[T-Bank Stream] Повторная ошибка соединения: {conn_err}")
                    url_idx += 1
            finally:
                self.is_connected = False
                if self._ws:
                    try:
                        self._ws.close()
                    except Exception:
                        pass
                    self._ws = None

            if not self._is_running:
                break

            if ws_connected_long or (time.time() - cycle_started) > 30.0:
                fail_count = 0
                self._sleep_interruptible(self._reconnect_delay)
            else:
                fail_count += 1
                self._sleep_interruptible(max(self._reconnect_delay, self._backoff_for_failures(fail_count)))

    def _handle_frame(self, frame: str):
        """Парсинг JSON сообщений из WebSocket."""
        try:
            data = json.loads(frame)
        except Exception:
            return
        if isinstance(data, dict):
            self._handle_parsed_event(data)

    def _handle_parsed_event(self, data: Dict[str, Any]):
        """Единый обработчик событий MarketDataResponse (из бинарного gRPC и из WebSocket)."""
        # 1. Свеча (Candle)
        if "candle" in data:
            c_data = data["candle"]
            uid = str(c_data.get("instrumentUid") or "")
            figi = str(c_data.get("figi") or "")
            raw_ticker = str(c_data.get("ticker") or "").strip().upper()
            ticker = (
                raw_ticker
                or self._id_to_ticker.get(uid)
                or self._id_to_ticker.get(figi)
                or figi
                or uid
            )
            o = quotation_to_float(c_data.get("open"))
            h = quotation_to_float(c_data.get("high"))
            l = quotation_to_float(c_data.get("low"))
            c = quotation_to_float(c_data.get("close"))
            vol = int(c_data.get("volume", 0) or 0)
            time_str = c_data.get("time") or datetime.now(timezone.utc).isoformat()
            try:
                dt = datetime.fromisoformat(time_str.replace("Z", "+00:00"))
            except Exception:
                dt = datetime.now(timezone.utc)

            sub_cls = ""
            for s in self._subscriptions:
                if str(s.get("ticker") or "").strip().upper() == ticker and s.get("classCode"):
                    sub_cls = str(s["classCode"]).strip().upper()
                    break
            if not sub_cls and self.adapter is not None and hasattr(self.adapter, "_ticker_class_cache"):
                sub_cls = str(getattr(self.adapter, "_ticker_class_cache", {}).get(ticker) or "").strip().upper()

            candle = Candle(
                ticker=ticker,
                class_code=str(c_data.get("classCode") or sub_cls or "TQBR"),
                interval=self.TF_TO_MINUTES.get(self._timeframe, 5),
                open=o,
                high=h,
                low=l,
                close=c,
                volume=vol,
                timestamp=dt,
                datetime_start=dt,
            )

            if c > 0:
                self.last_price = c
                self.last_update_time = time.time()
                if self.adapter and hasattr(self.adapter, "update_cached_stream_price"):
                    self.adapter.update_cached_stream_price(c, ticker=ticker)

            if self.on_candle_update:
                try:
                    self.on_candle_update(candle)
                except Exception as e:
                    logger.debug(f"[T-Bank Stream] Ошибка candle callback: {e}")
            elif self.on_price_update and c > 0:
                try:
                    self.on_price_update(c)
                except Exception as e:
                    logger.debug(f"[T-Bank Stream] Ошибка price callback: {e}")
            return

        # 2. Последняя цена сделки (LastPrice)
        if "lastPrice" in data:
            lp = data["lastPrice"]
            p = quotation_to_float(lp.get("price"))
            if p > 0:
                lp_uid = str(lp.get("instrumentUid") or "")
                lp_figi = str(lp.get("figi") or "")
                lp_ticker = (
                    str(lp.get("ticker") or "").strip().upper()
                    or self._id_to_ticker.get(lp_uid)
                    or self._id_to_ticker.get(lp_figi)
                    or (self._subscriptions[0].get("ticker") if self._subscriptions else "")
                )
                self.last_price = p
                self.last_update_time = time.time()
                if self.adapter and hasattr(self.adapter, "update_cached_stream_price"):
                    self.adapter.update_cached_stream_price(p, ticker=lp_ticker)
                if self.on_price_update:
                    try:
                        self.on_price_update(p)
                    except Exception as e:
                        logger.debug(f"[T-Bank Stream] Ошибка lastPrice callback: {e}")
            return

        # 3. Стакан котировок (OrderBook)
        if "orderbook" in data:
            ob = data["orderbook"]
            if isinstance(ob, dict):
                ob = dict(ob)
                if not ob.get("ticker"):
                    uid = str(ob.get("instrumentUid") or "")
                    figi = str(ob.get("figi") or "")
                    resolved = (
                        self._id_to_ticker.get(uid)
                        or self._id_to_ticker.get(figi)
                        or (self._subscriptions[0].get("ticker") if self._subscriptions else "")
                    )
                    if resolved:
                        ob["ticker"] = resolved
                if not ob.get("classCode"):
                    sub_cls = self._subscriptions[0].get("classCode") if self._subscriptions else ""
                    ob["classCode"] = sub_cls or "TQBR"
            if self.on_orderbook_update:
                try:
                    self.on_orderbook_update(ob)
                except Exception as e:
                    logger.debug(f"[T-Bank Stream] Ошибка orderbook callback: {e}")
            return

        # 4. Пинг от сервера
        if "ping" in data:
            return
