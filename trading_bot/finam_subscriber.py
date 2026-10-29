# -*- coding: utf-8 -*-
"""
Finam Trade API WebSocket Stream Subscriber
Реализует официальный WebSocket-клиент для брокера Финам на базе AsyncAPI (версия 1.0.0, спецификация 3.0.0).
Документация: https://api.finam.ru/docs/async-api/#sendrequest

Хост: wss://api.finam.ru/ws (или api.finam.ru:443)
Поддерживаемые каналы и команды WsRequest:
- BARS: агрегированные свечи в реальном времени (TIME_FRAME_M1, TIME_FRAME_M5, TIME_FRAME_D и др.)
- QUOTES: потоковые котировки (bid, ask, last, volume, close)
- ORDER_BOOK: биржевой стакан (rows: price, sell_size, buy_size, action)
- INSTRUMENT_TRADES: лента обезличенных тиковых сделок
- ORDERS: push-уведомления об изменении статусов клиентских заявок по счету
- ACCOUNT: push-уведомления об изменении баланса, свободных средств и открытых позиций

Формат входящих сообщений: WsEnvelope (DATA, ERROR, EVENT).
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

try:
    from .candle_subscriber import Candle
    from .common import logger
except ImportError:
    from candle_subscriber import Candle
    from common import logger


def _parse_finam_decimal(val: Any, default: float = 0.0) -> float:
    """Безопасный парсинг чисел/строк из формата Protobuf Google Type Decimal."""
    if val is None or val == "":
        return default
    if isinstance(val, (int, float)):
        return float(val)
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
    """Нормализует тикер к формату Финам (например 'SBER' -> 'SBER@MISX', 'SBERF@RTSX' -> 'SBERF@RTSX')."""
    clean = (raw_ticker or "").strip().upper()
    if not clean:
        return ""
    if "@" in clean:
        return clean
    return f"{clean}@MISX"


class FinamStreamSubscriber:
    """
    Фоновый WebSocket-клиент для Finam Trade API (AsyncAPI v1.0.0).
    Подключается к wss://api.finam.ru/ws, отправляет WsRequest и разбирает WsEnvelope.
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
        on_candle_update: Optional[Callable[[Candle], None]] = None,
        on_price_update: Optional[Callable[[float], None]] = None,
        on_orderbook_update: Optional[Callable[[Dict[str, Any]], None]] = None,
        on_order_update: Optional[Callable[[List[Dict[str, Any]]], None]] = None,
        on_account_update: Optional[Callable[[Dict[str, Any]], None]] = None,
    ):
        self.token_provider = token_provider
        self.account_id = (account_id or "").strip()
        self.on_candle_update = on_candle_update
        self.on_price_update = on_price_update
        self.on_orderbook_update = on_orderbook_update
        self.on_order_update = on_order_update
        self.on_account_update = on_account_update

        self.is_connected = False
        self._is_running = False
        self._ws: Optional[Any] = None
        self._thread: Optional[threading.Thread] = None

        self._subscriptions: List[Dict[str, str]] = []
        self._timeframe_str: str = "M5"
        self._finam_timeframe: str = "TIME_FRAME_M5"
        self._reconnect_delay = 5.0
        self._jwt_connected_time: float = 0.0
        self._last_jwt: Optional[str] = None
        self._last_price: Optional[float] = None

    def start(self, instruments: List[Dict[str, str]], time_frame: str = "M5"):
        """Запуск фонового WebSocket стрима котировок, свечей и стакана в отдельном потоке."""
        if self._is_running:
            return

        self._subscriptions = instruments
        self._timeframe_str = time_frame.upper()
        self._finam_timeframe = self.TIMEFRAME_MAP.get(self._timeframe_str, "TIME_FRAME_M5")
        self._is_running = True

        self._thread = threading.Thread(target=self._stream_loop, daemon=True, name="Finam-Stream")
        self._thread.start()
        logger.info(
            f"⚡ [Финам Stream] Фоновый WebSocket поток запущен для {instruments} "
            f"(ТФ: {self._timeframe_str} -> {self._finam_timeframe})"
        )

    def stop(self):
        """Остановка WebSocket-стрима и закрытие соединения."""
        self._is_running = False
        self.is_connected = False
        if self._ws:
            try:
                # Отправляем цивилизованную отписку перед разрывом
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

    def _stream_loop(self):
        """Основной цикл WebSocket-клиента с поддержанием сессии и переподключением."""
        if websocket is None:
            logger.error("❌ [Финам Stream] Модуль websocket-client не установлен")
            return

        while self._is_running:
            try:
                # 1. Получаем свежий JWT токен
                jwt_token = None
                try:
                    jwt_token = self.token_provider() if callable(self.token_provider) else None
                except Exception as tok_err:
                    logger.debug(f"[Финам Stream] Ошибка вызова token_provider: {tok_err}")

                if not jwt_token:
                    logger.warning("⚠️ [Финам Stream] Нет валидного JWT-токена Финам, повтор через 5с...")
                    time.sleep(5)
                    continue

                self._last_jwt = jwt_token
                self._jwt_connected_time = time.time()
                logger.info(f"🌐 [Финам Stream] Подключение к {self.WS_URL}...")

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
                logger.info("✅ [Финам Stream] Соединение с WebSocket Финам успешно установлено!")

                # 2. Отправка подписок (WsRequest)
                self._send_subscriptions(ws, jwt_token)

                # 3. Цикл обработки фреймов с пингом и контролем жизни JWT (12 минут)
                last_ping_time = time.time()
                while self._is_running:
                    # JWT Финам живет 15 минут — превентивно обновляем сокет через 12 минут (720 сек)
                    if time.time() - self._jwt_connected_time > 720:
                        logger.info("🔄 [Финам Stream] Плановое обновление WebSocket-сессии по истечении 12 минут...")
                        break

                    try:
                        frame = ws.recv()
                        if not frame:
                            break
                        self._handle_frame(frame, ws)
                    except websocket.WebSocketTimeoutException:
                        # Каждые 15 секунд отправляем ping для поддержания сокета Envoy/Finam
                        if time.time() - last_ping_time >= 15:
                            try:
                                ws.ping()
                                last_ping_time = time.time()
                            except Exception:
                                break
                        continue
                    except Exception as recv_err:
                        if self._is_running:
                            logger.warning(f"⚠️ [Финам Stream] Ошибка чтения фрейма: {recv_err}")
                        break

            except Exception as conn_err:
                if self._is_running:
                    logger.warning(f"⚠️ [Финам Stream] Ошибка соединения: {conn_err}")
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

            time.sleep(self._reconnect_delay)

    def _send_subscriptions(self, ws: Any, token: str):
        """Отправляет WsRequest подписки на QUOTES, BARS, ORDER_BOOK, ORDERS, ACCOUNT."""
        clean_token = token.replace("Bearer ", "").strip()
        symbols: List[str] = []

        for inst in self._subscriptions:
            raw_ticker = inst.get("ticker") or ""
            sym = _format_finam_symbol(raw_ticker)
            if sym and sym not in symbols:
                symbols.append(sym)

        if not symbols:
            return

        # 1. Подписка на котировки QUOTES (пакетная)
        quotes_req = {
            "action": "SUBSCRIBE",
            "type": "QUOTES",
            "data": {
                "symbols": symbols
            },
            "token": clean_token
        }
        try:
            ws.send(json.dumps(quotes_req))
            logger.info(f"📡 [Финам Stream] Отправлена подписка QUOTES для {symbols}")
        except Exception as e:
            logger.warning(f"❌ [Финам Stream] Ошибка отправки подписки QUOTES: {e}")

        # 2. Подписка на агрегированные свечи BARS и биржевой стакан ORDER_BOOK по каждому символу
        for sym in symbols:
            # BARS
            bars_req = {
                "action": "SUBSCRIBE",
                "type": "BARS",
                "data": {
                    "symbol": sym,
                    "timeframe": self._finam_timeframe
                },
                "token": clean_token
            }
            try:
                ws.send(json.dumps(bars_req))
                logger.info(f"📡 [Финам Stream] Отправлена подписка BARS для {sym} ({self._finam_timeframe})")
            except Exception as e:
                logger.warning(f"❌ [Финам Stream] Ошибка отправки подписки BARS на {sym}: {e}")

            # ORDER_BOOK
            ob_req = {
                "action": "SUBSCRIBE",
                "type": "ORDER_BOOK",
                "data": {
                    "symbol": sym
                },
                "token": clean_token
            }
            try:
                ws.send(json.dumps(ob_req))
                logger.info(f"📡 [Финам Stream] Отправлена подписка ORDER_BOOK для {sym}")
            except Exception as e:
                logger.warning(f"❌ [Финам Stream] Ошибка отправки подписки ORDER_BOOK на {sym}: {e}")

            # INSTRUMENT_TRADES (лента сделок)
            trades_req = {
                "action": "SUBSCRIBE",
                "type": "INSTRUMENT_TRADES",
                "data": {
                    "symbol": sym
                },
                "token": clean_token
            }
            try:
                ws.send(json.dumps(trades_req))
                logger.info(f"📡 [Финам Stream] Отправлена подписка INSTRUMENT_TRADES для {sym}")
            except Exception as e:
                logger.debug(f"[Финам Stream] Подписка INSTRUMENT_TRADES на {sym}: {e}")

        # 3. Подписка на заявки (ORDERS) и портфель (ACCOUNT), если указан account_id
        if self.account_id:
            orders_req = {
                "action": "SUBSCRIBE",
                "type": "ORDERS",
                "data": {
                    "account_id": self.account_id
                },
                "token": clean_token
            }
            try:
                ws.send(json.dumps(orders_req))
                logger.info(f"📡 [Финам Stream] Отправлена подписка ORDERS для счёта {self.account_id}")
            except Exception as e:
                logger.warning(f"❌ [Финам Stream] Ошибка отправки подписки ORDERS: {e}")

            account_req = {
                "action": "SUBSCRIBE",
                "type": "ACCOUNT",
                "data": {
                    "account_id": self.account_id
                },
                "token": clean_token
            }
            try:
                ws.send(json.dumps(account_req))
                logger.info(f"📡 [Финам Stream] Отправлена подписка ACCOUNT для счёта {self.account_id}")
            except Exception as e:
                logger.warning(f"❌ [Финам Stream] Ошибка отправки подписки ACCOUNT: {e}")

    def _handle_frame(self, frame: str, ws: Any):
        """Парсинг и диспетчеризация конверта WsEnvelope."""
        try:
            envelope = json.loads(frame)
        except Exception:
            return

        env_type = envelope.get("type")
        sub_type = envelope.get("subscription_type")

        # 1. Служебные события (EVENT)
        if env_type == "EVENT":
            ev = envelope.get("event_info") or {}
            event_name = ev.get("event") or "UNKNOWN_EVENT"
            reason = ev.get("reason") or ""
            logger.info(f"ℹ️ [Финам Stream EVENT] {event_name}: {reason}")
            return

        # 2. Ошибки (ERROR)
        if env_type == "ERROR":
            err = envelope.get("error_info") or {}
            err_type = err.get("type") or "ERROR"
            err_msg = err.get("message") or ""
            err_code = err.get("code")
            logger.error(f"❌ [Финам Stream ERROR] Код {err_code} ({err_type}): {err_msg}")
            # Если токен невалиден или истёк — форсируем переподключение
            if "UNAUTHENTICATED" in err_type or "TOKEN" in err_type or err_code == 401:
                logger.warning("🔄 [Финам Stream] Токен отклонён сервером, форсируем обновление сессии...")
                try:
                    if callable(self.token_provider):
                        self.token_provider(force=True)
                except Exception:
                    pass
                try:
                    ws.close()
                except Exception:
                    pass
            return

        # 3. Данные подписок (DATA)
        payload = envelope.get("payload")
        if not payload or not isinstance(payload, dict):
            return

        # А. Котировки QUOTES
        if sub_type == "QUOTES" or "quote" in payload:
            self._handle_quotes_payload(payload)

        # Б. Свечи BARS
        if sub_type == "BARS" or "bars" in payload:
            self._handle_bars_payload(payload)

        # В. Стакан ORDER_BOOK
        if sub_type == "ORDER_BOOK" or "order_book" in payload:
            self._handle_orderbook_payload(payload)

        # Г. Лента сделок INSTRUMENT_TRADES
        if sub_type == "INSTRUMENT_TRADES" or ("trades" in payload and "symbol" in payload):
            self._handle_trades_payload(payload)

        # Д. Заявки ORDERS
        if sub_type == "ORDERS" or "orders" in payload:
            self._handle_orders_payload(payload)

        # Е. Портфель ACCOUNT
        if sub_type == "ACCOUNT" or "portfolio" in payload or "positions" in payload:
            self._handle_account_payload(payload)

    def _handle_quotes_payload(self, payload: Dict[str, Any]):
        """Обработка SubscribeQuoteResponse."""
        quotes_list = payload.get("quote", [])
        if not isinstance(quotes_list, list):
            return
        for q in quotes_list:
            if not isinstance(q, dict):
                continue
            symbol = q.get("symbol", "")
            last_p = _parse_finam_decimal(q.get("last"))
            bid_p = _parse_finam_decimal(q.get("bid"))
            ask_p = _parse_finam_decimal(q.get("ask"))
            close_p = _parse_finam_decimal(q.get("close"))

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
                    except Exception as e:
                        logger.debug(f"[Финам Stream] Ошибка price_update callback: {e}")

    def _handle_bars_payload(self, payload: Dict[str, Any]):
        """Обработка SubscribeBarsResponse."""
        symbol = str(payload.get("symbol", "")).strip()
        ticker = symbol.split("@")[0] if symbol else ""
        bars_list = payload.get("bars", [])
        if not isinstance(bars_list, list):
            return

        interval_mins = self.TIMEFRAME_MINUTES.get(self._finam_timeframe, 5)

        for b in bars_list:
            if not isinstance(b, dict):
                continue
            close_p = _parse_finam_decimal(b.get("close"))
            if close_p <= 0:
                continue
            open_p = _parse_finam_decimal(b.get("open"), close_p)
            high_p = _parse_finam_decimal(b.get("high"), close_p)
            low_p = _parse_finam_decimal(b.get("low"), close_p)
            vol = int(_parse_finam_decimal(b.get("volume"), 0))

            ts_str = b.get("timestamp")
            dt = datetime.now(timezone.utc)
            if ts_str:
                try:
                    dt = datetime.fromisoformat(str(ts_str).replace("Z", "+00:00"))
                except Exception:
                    pass

            candle = Candle(
                ticker=ticker or "FINAM",
                class_code="TQBR",
                interval=interval_mins,
                open=open_p,
                high=high_p,
                low=low_p,
                close=close_p,
                volume=vol,
                timestamp=dt,
                datetime_start=dt
            )

            if self.on_candle_update:
                try:
                    self.on_candle_update(candle)
                except Exception as e:
                    logger.debug(f"[Финам Stream] Ошибка candle_update callback: {e}")

            if self.on_price_update and close_p > 0:
                try:
                    self.on_price_update(close_p)
                except Exception as e:
                    logger.debug(f"[Финам Stream] Ошибка price_update callback: {e}")

    def _handle_orderbook_payload(self, payload: Dict[str, Any]):
        """Обработка SubscribeOrderBookResponse."""
        if self.on_orderbook_update:
            try:
                self.on_orderbook_update(payload)
            except Exception as e:
                logger.debug(f"[Финам Stream] Ошибка orderbook_update callback: {e}")

        # Если в стакане есть котировки, можно также обновить среднюю цену
        order_books = payload.get("order_book", [])
        if isinstance(order_books, list) and order_books:
            for ob in order_books:
                rows = ob.get("rows", [])
                if isinstance(rows, list) and rows:
                    best_bid = 0.0
                    best_ask = 0.0
                    for r in rows:
                        p = _parse_finam_decimal(r.get("price"))
                        bs = _parse_finam_decimal(r.get("buy_size"))
                        ss = _parse_finam_decimal(r.get("sell_size"))
                        if bs > 0 and (best_bid == 0.0 or p > best_bid):
                            best_bid = p
                        if ss > 0 and (best_ask == 0.0 or p < best_ask):
                            best_ask = p
                    if best_bid > 0 and best_ask > 0 and self.on_price_update:
                        mid = (best_bid + best_ask) / 2.0
                        self.on_price_update(mid)

    def _handle_trades_payload(self, payload: Dict[str, Any]):
        """Обработка ленты всех тиковых сделок инструмента SubscribeLatestTradesResponse."""
        trades_list = payload.get("trades", [])
        if not isinstance(trades_list, list):
            return
        for t in trades_list:
            if not isinstance(t, dict):
                continue
            p = _parse_finam_decimal(t.get("price"))
            if p > 0:
                self._last_price = p
                if self.on_price_update:
                    try:
                        self.on_price_update(p)
                    except Exception as e:
                        logger.debug(f"[Финам Stream] Ошибка price_update callback (trades): {e}")

    def _handle_orders_payload(self, payload: Dict[str, Any]):
        """Обработка push-уведомлений по заявкам SubscribeOrdersResponse."""
        orders_list = payload.get("orders", [])
        if self.on_order_update and isinstance(orders_list, list):
            try:
                self.on_order_update(orders_list)
            except Exception as e:
                logger.debug(f"[Финам Stream] Ошибка order_update callback: {e}")

    def _handle_account_payload(self, payload: Dict[str, Any]):
        """Обработка push-уведомлений по портфелю SubscribeAccountResponse."""
        if self.on_account_update:
            try:
                self.on_account_update(payload)
            except Exception as e:
                logger.debug(f"[Финам Stream] Ошибка account_update callback: {e}")
