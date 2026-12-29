# -*- coding: utf-8 -*-
"""
Alor Open API v2 WebSocket Stream Subscriber
Реализует потоковое получение рыночных данных брокера Алор (Alor Open API v2):
wss://api.alor.ru/ws

Поддерживаемые операции:
1. BarsGetAndSubscribe - подписка на текущие формирующиеся и закрытые свечи заданного таймфрейма (tf: 60, 300, 900, 3600 и т.д.)
2. QuotesSubscribe - мгновенные тиковые котировки по инструменту (last_price, bid, ask)

Обеспечивает точную синхронизацию цены и индикаторов с терминалом и графиком Алора в реальном времени.
"""

import json
import logging
import ssl
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Dict, List, Optional, Any, Callable

try:
    import websocket
except ImportError:
    websocket = None

try:
    from .candle_subscriber import Candle
    from .common import logger
    from .adapters.base import is_futures_class_code
except ImportError:
    from candle_subscriber import Candle
    from common import logger
    try:
        from adapters.base import is_futures_class_code
    except ImportError:
        def is_futures_class_code(class_code: Optional[str]) -> bool:
            return str(class_code or "").strip().upper() in ("SPBFUT", "RFUD", "FORTS", "FUT")


class AlorStreamSubscriber:
    """
    Фоновый клиент WebSocket API Алор для потоковых котировок и live-свечей.
    Подключается к wss://api.alor.ru/ws, авторизуется с помощью JWT-токена и обновляет свечи/цену.
    """

    WS_URL = "wss://api.alor.ru/ws"

    TIMEFRAME_MAP = {
        "M1": 60,
        "M5": 300,
        "M15": 900,
        "M30": 1800,
        "H1": 3600,
        "H4": 14400,
        "D": "D",
        "W": "W",
    }

    def __init__(
        self,
        token_provider: Callable[[], Optional[str]],
        on_candle_update: Optional[Callable] = None,
        on_price_update: Optional[Callable] = None,
        on_orderbook_update: Optional[Callable] = None,
    ):
        self.token_provider = token_provider
        self.on_candle_update = on_candle_update
        self.on_price_update = on_price_update
        self.on_orderbook_update = on_orderbook_update

        self.is_connected = False
        self._is_running = False
        self._ws: Optional[Any] = None
        self._thread: Optional[threading.Thread] = None
        self._subscriptions: List[Dict[str, str]] = []
        self._timeframe: str = "M5"
        self._reconnect_delay = 5.0
        self._subscription_guids: Dict[str, Dict[str, Any]] = {}
        self._ticker_class_codes: Dict[str, str] = {}
        self._last_jwt: Optional[str] = None
        self._jwt_connected_time: float = 0.0

    def _resolve_class_code(self, ticker: Optional[str]) -> str:
        clean = (ticker or "").strip().upper()
        if clean and clean in self._ticker_class_codes:
            return self._ticker_class_codes[clean]
        return "TQBR"

    def start(self, instruments: List[Dict[str, str]], time_frame: str = "M5"):
        """Запуск фонового стрима котировок и свечей в отдельном потоке."""
        if self._is_running:
            return

        self._subscriptions = instruments
        for inst in (instruments or []):
            t = (inst.get("ticker") or "").strip().upper()
            cc = str(inst.get("classCode") or inst.get("class_code") or "TQBR").strip().upper() or "TQBR"
            if t:
                self._ticker_class_codes[t] = cc
        self._timeframe = time_frame.upper()
        self._is_running = True

        self._thread = threading.Thread(target=self._stream_loop, daemon=True, name="Alor-Stream")
        self._thread.start()
        logger.info(f"⚡ [Алор Stream] Фоновый WebSocket поток запущен для {instruments} (ТФ: {self._timeframe})")

    def stop(self):
        """Остановка фонового стрима."""
        self._is_running = False
        self.is_connected = False
        if self._ws:
            try:
                self._ws.close()
            except Exception:
                pass
            self._ws = None
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=2.0)
        logger.info("🛑 [Алор Stream] Стрим остановлен")

    _RECONNECT_BACKOFF_STEPS = (5.0, 15.0, 30.0, 60.0)

    def _sleep_interruptible(self, seconds: float) -> None:
        end_ts = time.time() + max(0.0, float(seconds))
        while self._is_running and time.time() < end_ts:
            time.sleep(min(0.5, max(0.05, end_ts - time.time())))

    def _backoff_for_failures(self, fail_count: int) -> float:
        idx = min(max(0, fail_count - 1), len(self._RECONNECT_BACKOFF_STEPS) - 1)
        return self._RECONNECT_BACKOFF_STEPS[idx]

    def _stream_loop(self):
        """Основной цикл соединения с авто-переподключением и поддержанием сессии."""
        if websocket is None:
            logger.error("❌ [Алор Stream] Модуль websocket-client не установлен")
            return

        fail_count = 0
        last_err_log_ts = 0.0
        while self._is_running:
            connected_at = 0.0
            try:
                jwt_token = self.token_provider() if callable(self.token_provider) else None
                if not jwt_token:
                    fail_count += 1
                    delay = self._backoff_for_failures(fail_count)
                    now_ts = time.time()
                    if fail_count == 1 or (now_ts - last_err_log_ts >= 300.0):
                        last_err_log_ts = now_ts
                        logger.warning(f"⚠️ [Алор Stream] Нет валидного JWT-токена, повтор через {delay:.0f}с...")
                    self._sleep_interruptible(delay)
                    continue

                self._last_jwt = jwt_token
                self._jwt_connected_time = time.time()
                logger.info(f"🌐 [Алор Stream] Подключение к {self.WS_URL}...")

                try:
                    from .tls_utils import get_broker_ws_sslopt
                except ImportError:
                    from tls_utils import get_broker_ws_sslopt
                ssl_opts = get_broker_ws_sslopt("alor")
                ws = websocket.WebSocket(sslopt=ssl_opts)
                ws.settimeout(15.0)
                ws.connect(self.WS_URL, timeout=10)

                self._ws = ws
                self.is_connected = True
                connected_at = time.time()
                fail_count = 0
                logger.info("✅ [Алор Stream] Соединение с WebSocket Алор успешно установлено!")

                # Отправка подписок
                self._send_subscriptions(ws, jwt_token)

                # Цикл чтения сообщений с проверкой срока жизни JWT (30 минут, реконнект через 25 минут)
                while self._is_running:
                    # Если прошло больше 25 минут, мягко переподключаемся со свежим JWT
                    if time.time() - self._jwt_connected_time > 1500:
                        logger.info("🔄 [Алор Stream] Обновление сессии WebSocket по истечении 25 минут...")
                        break

                    try:
                        frame = ws.recv()
                        if not frame:
                            break
                        self._handle_frame(frame)
                    except websocket.WebSocketTimeoutException:
                        # Отправка ping для поддержания соединения
                        try:
                            ws.ping()
                        except Exception:
                            break
                        continue
                    except Exception as recv_err:
                        if self._is_running:
                            logger.warning(f"⚠️ [Алор Stream] Ошибка чтения фрейма: {recv_err}")
                        break

            except Exception as conn_err:
                if self._is_running:
                    fail_count += 1
                    now_ts = time.time()
                    if fail_count == 1 or (now_ts - last_err_log_ts >= 300.0):
                        last_err_log_ts = now_ts
                        logger.warning(f"⚠️ [Алор Stream] Ошибка соединения: {conn_err}")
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

            if connected_at and (time.time() - connected_at) > 30.0:
                fail_count = 0
                delay = self._reconnect_delay
            else:
                fail_count = max(1, fail_count)
                delay = self._backoff_for_failures(fail_count)
            self._sleep_interruptible(delay)

    def _send_subscriptions(self, ws: Any, token: str):
        """Отправка подписок BarsGetAndSubscribe и QuotesSubscribe для инструментов."""
        tf_val = self.TIMEFRAME_MAP.get(self._timeframe, 300)
        now_ts = int(time.time())
        # Для W/D берём достаточный запас, чтобы гарантированно получить текущую формирующуюся свечу
        lookback_sec = 21 * 86400 if self._timeframe == "W" else (7 * 86400 if self._timeframe == "D" else 86400)
        from_ts = now_ts - lookback_sec

        self._subscription_guids.clear()

        for inst in self._subscriptions:
            ticker = (inst.get("ticker") or "").strip().upper()
            if not ticker:
                continue
            cc = str(inst.get("classCode") or inst.get("class_code") or self._resolve_class_code(ticker) or "TQBR").strip().upper() or "TQBR"
            self._ticker_class_codes[ticker] = cc
            is_fut = is_futures_class_code(cc)

            # 1. Подписка на live-свечи (BarsGetAndSubscribe)
            bars_guid = str(uuid.uuid4())
            bars_req: Dict[str, Any] = {
                "opcode": "BarsGetAndSubscribe",
                "code": ticker,
                "tf": tf_val,
                "from": from_ts,
                "exchange": "MOEX",
                "format": "Simple",
                "guid": bars_guid,
                "token": token,
            }
            if is_fut:
                bars_req["instrumentGroup"] = "RFUD"
            try:
                ws.send(json.dumps(bars_req))
                self._subscription_guids[bars_guid] = {
                    "type": "bars",
                    "ticker": ticker,
                    "class_code": cc,
                    "tf": tf_val,
                }
                logger.info(f"📡 [Алор Stream] Подписка BarsGetAndSubscribe отправлена для {ticker} (tf={tf_val}, {cc})")
            except Exception as e:
                logger.warning(f"❌ [Алор Stream] Не удалось отправить подписку Bars на {ticker}: {e}")

            # 2. Подписка на тиковые котировки (QuotesSubscribe)
            quotes_guid = str(uuid.uuid4())
            quotes_req: Dict[str, Any] = {
                "opcode": "QuotesSubscribe",
                "code": ticker,
                "exchange": "MOEX",
                "format": "Simple",
                "guid": quotes_guid,
                "token": token,
            }
            if is_fut:
                quotes_req["instrumentGroup"] = "RFUD"
            try:
                ws.send(json.dumps(quotes_req))
                self._subscription_guids[quotes_guid] = {
                    "type": "quotes",
                    "ticker": ticker,
                    "class_code": cc,
                }
                logger.info(f"📡 [Алор Stream] Подписка QuotesSubscribe отправлена для {ticker} ({cc})")
            except Exception as e:
                logger.warning(f"❌ [Алор Stream] Не удалось отправить подписку Quotes на {ticker}: {e}")

    def _handle_frame(self, frame: str):
        """Парсинг и обработка входящего JSON-сообщения от Алор WS."""
        try:
            msg = json.loads(frame)
        except Exception:
            return

        # Ответ на подписку
        http_code = msg.get("httpCode")
        if http_code is not None:
            req_guid = msg.get("requestGuid")
            if http_code == 200:
                logger.info(f"✅ [Алор Stream] Подписка {req_guid} подтверждена сервером Алор (код 200)")
            else:
                logger.warning(f"⚠️ [Алор Stream] Ошибка подписки {req_guid}: HTTP {http_code} ({msg.get('message')})")
            return

        guid = msg.get("guid") or msg.get("requestGuid")
        sub_info = self._subscription_guids.get(guid, {})
        sub_type = sub_info.get("type")
        ticker = sub_info.get("ticker")
        sub_cc = sub_info.get("class_code")

        # Данные могут приходить в поле "data" либо прямо в корне
        payload = msg.get("data") if isinstance(msg.get("data"), dict) else msg

        # Обработка свечей
        if sub_type == "bars" or ("close" in payload and "open" in payload):
            self._handle_bar_data(payload, ticker, sub_cc)
        # Обработка котировок (тиков)
        elif sub_type == "quotes" or "last_price" in payload or "lastPrice" in payload:
            self._handle_quote_data(payload, ticker)

    def _handle_bar_data(
        self,
        data: Dict[str, Any],
        fallback_ticker: Optional[str] = None,
        fallback_class_code: Optional[str] = None,
    ):
        """Преобразование входящего бара Алор в модель Candle и оповещение слушателей."""
        try:
            close_p = float(data.get("close") or data.get("c") or 0.0)
            if close_p <= 0:
                return

            open_p = float(data.get("open") or data.get("o") or close_p)
            high_p = float(data.get("high") or data.get("h") or close_p)
            low_p = float(data.get("low") or data.get("l") or close_p)
            vol = int(data.get("volume") or data.get("v") or 0)

            t_val = data.get("time") or data.get("t")
            if isinstance(t_val, (int, float)):
                dt = datetime.fromtimestamp(t_val, tz=timezone.utc)
            else:
                dt = datetime.now(timezone.utc)

            ticker = fallback_ticker or str(data.get("symbol") or data.get("code") or "LKOH")
            class_code = fallback_class_code or self._resolve_class_code(ticker)
            interval_mins = 5
            tf_num = self.TIMEFRAME_MAP.get(self._timeframe, 300)
            if isinstance(tf_num, int):
                interval_mins = max(1, tf_num // 60)
            elif tf_num == "D":
                interval_mins = 1440
            elif tf_num == "W":
                interval_mins = 10080

            candle = Candle(
                ticker=ticker,
                class_code=class_code,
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
                self.on_candle_update(candle)

            if self.on_price_update:
                self.on_price_update(close_p)

        except Exception as e:
            logger.debug(f"[Алор Stream] Ошибка обработки свечи: {e}")

    def _handle_quote_data(self, data: Dict[str, Any], fallback_ticker: Optional[str] = None):
        """Обработка тика цены из QuotesSubscribe."""
        try:
            p = float(data.get("last_price") or data.get("lastPrice") or data.get("price") or 0.0)
            if p and p > 0:
                if self.on_price_update:
                    self.on_price_update(p)
        except Exception as e:
            logger.debug(f"[Алор Stream] Ошибка обработки котировки: {e}")
