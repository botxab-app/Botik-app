# -*- coding: utf-8 -*-
"""
alor_hub — мультиплексированный WebSocket-хаб рыночных данных брокера Алор (Alor Open API v2).

Возможности:
  * AlorMarketDataHub — одно WebSocket-соединение wss://api.alor.ru/ws на брокерский счёт клиента.
    Объединяет подписки BarsGetAndSubscribe (по уникальной паре (ticker, timeframe)) и
    QuotesSubscribe (по уникальному ticker) для всех роботов этого счёта в шарде.
  * Динамическая подписка/отписка по guid на лету (через потокобезопасную очередь команд внутри
    единого I/O-потока WebSocket — без гонок SSL и без разрыва соединения остальных роботов).
  * Централизованная ротация JWT каждые 25 минут через общий AlorAdapter.get_jwt_token() с
    автоматическим восстановлением всех активных подписок.
  * При остановке последнего робота клиента WebSocket-соединение автоматически закрывается.
  * AlorHubSubscriberProxy — прозрачная замена trading_bot.alor_subscriber.AlorStreamSubscriber
    внутри потоков роботов шарда; вне контекста шарда возвращает оригинальный подписчик.
"""

from __future__ import annotations

import json
import logging
import queue
import ssl
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

try:
    import websocket
except ImportError:
    websocket = None

try:
    from .candle_subscriber import Candle
    from .tbank_hub import CTX, Dispatcher, norm_tf
    from .adapters.base import is_futures_class_code
except ImportError:
    from candle_subscriber import Candle
    from tbank_hub import CTX, Dispatcher, norm_tf
    try:
        from adapters.base import is_futures_class_code
    except ImportError:
        def is_futures_class_code(class_code: Optional[str]) -> bool:
            return str(class_code or "").strip().upper() in ("SPBFUT", "RFUD", "FORTS", "FUT")

log = logging.getLogger("AlorHub")

ALOR_WS_URL = "wss://api.alor.ru/ws"
ALOR_TIMEFRAME_MAP: Dict[str, Any] = {
    "M1": 60,
    "M5": 300,
    "M15": 900,
    "M30": 1800,
    "H1": 3600,
    "H4": 14400,
    "D": "D",
    "W": "W",
}
ALOR_TF_MINUTES: Dict[str, int] = {
    "M1": 1,
    "M5": 5,
    "M15": 15,
    "M30": 30,
    "H1": 60,
    "H4": 240,
    "D": 1440,
    "W": 10080,
}


@dataclass(frozen=True)
class AlorRegistration:
    proxy: Any
    ticker: str
    timeframe: str
    candles: bool
    price: bool
    orderbook: bool
    class_code: str = "TQBR"


class AlorMarketDataHub:
    """
    Один WebSocket-клиент wss://api.alor.ru/ws на счёт клиента Алор.
    Все операции чтения и отправки фреймов выполняются строго в одном фоновом потоке,
    а команды на динамическую подписку/отписку поступают через потокобезопасную очередь.
    """

    WS_URL = ALOR_WS_URL
    JWT_ROTATE_INTERVAL = 1500.0  # 25 минут (JWT Алор живёт 30 минут)
    PING_INTERVAL = 15.0
    RECONNECT_DELAY = 5.0

    def __init__(
        self,
        client_id: str,
        token_provider: Callable[[], Optional[str]],
        adapter: Optional[Any],
        dispatcher: Dispatcher,
        candle_cls: Any = Candle,
    ):
        self.client_id = client_id
        self.token_provider = token_provider
        self.adapter = adapter
        self.dispatcher = dispatcher
        self.candle_cls = candle_cls

        self._lock = threading.RLock()
        self._bar_subs: Dict[Tuple[str, str], Set[AlorRegistration]] = {}
        self._quote_subs: Dict[str, Set[AlorRegistration]] = {}
        self._proxy_regs: Dict[Any, List[AlorRegistration]] = {}

        # Активные подписки текущего WebSocket-соединения
        self._active_bar_guids: Dict[Tuple[str, str], str] = {}
        self._active_quote_guids: Dict[str, str] = {}
        self._guid_info: Dict[str, Dict[str, Any]] = {}
        self._ticker_class_codes: Dict[str, str] = {}

        # Кэш последних цен и свечей для мгновенного прогрева поздно присоединившихся роботов
        self.last: Dict[str, Tuple[float, float]] = {}
        self._last_candles: Dict[Tuple[str, str], Any] = {}

        self._cmd_queue: "queue.Queue[Tuple[str, Any]]" = queue.Queue()
        self._is_running = False
        self.is_connected = False
        self.transport_mode = "ws"
        self.last_reconnect_ts: float = 0.0
        self._ws: Optional[Any] = None
        self._thread: Optional[threading.Thread] = None
        self._last_jwt: Optional[str] = None
        self._jwt_connected_time: float = 0.0
        self._reconnects: int = 0
        self._frames_received: int = 0

    def _ensure_started(self) -> None:
        if self._is_running and self._thread and self._thread.is_alive():
            return
        self._is_running = True
        self._thread = threading.Thread(
            target=self._stream_loop,
            name=f"AlorHub-{self.client_id[:20]}",
            daemon=True,
        )
        self._thread.start()
        log.info(f"[{self.client_id}] запущен общий WebSocket-хаб Алор ({self.WS_URL})")

    def register(self, reg: AlorRegistration) -> None:
        need_bar_sub = False
        need_quote_sub = False
        cached_candle = None
        cached_price: Optional[float] = None

        with self._lock:
            self._proxy_regs.setdefault(reg.proxy, []).append(reg)
            cc = str(getattr(reg, "class_code", None) or "TQBR").strip().upper() or "TQBR"
            if reg.ticker:
                self._ticker_class_codes[reg.ticker] = cc

            if reg.candles:
                bkey = (reg.ticker, reg.timeframe)
                bset = self._bar_subs.setdefault(bkey, set())
                was_empty = len(bset) == 0
                bset.add(reg)
                if was_empty:
                    need_bar_sub = True
                else:
                    cached_candle = self._last_candles.get(bkey)

            if reg.price or reg.orderbook:
                qset = self._quote_subs.setdefault(reg.ticker, set())
                was_empty = len(qset) == 0
                qset.add(reg)
                if was_empty:
                    need_quote_sub = True
                else:
                    rec = self.last.get(reg.ticker)
                    if rec and (time.time() - rec[1]) <= 60.0:
                        cached_price = rec[0]

            self._ensure_started()

        if need_bar_sub:
            self._cmd_queue.put(("sub_bar", (reg.ticker, reg.timeframe)))
        if need_quote_sub:
            self._cmd_queue.put(("sub_quote", reg.ticker))

        # Прогреваем поздно подключившегося робота последними кэшированными данными
        if cached_candle is not None and reg.proxy.on_candle_update:
            self.dispatcher.submit(
                reg.proxy.key,
                reg.proxy.label,
                reg.proxy.client,
                reg.proxy.on_candle_update,
                (cached_candle,),
                reg.ticker,
                droppable=False,
                bot_id=reg.proxy.bot_id,
                user_id=reg.proxy.user_id,
                bot_log_path=reg.proxy.bot_log_path,
            )
        if cached_price and cached_price > 0 and reg.proxy.on_price_update:
            self.dispatcher.submit(
                reg.proxy.key,
                reg.proxy.label,
                reg.proxy.client,
                reg.proxy.on_price_update,
                (cached_price,),
                reg.ticker,
                droppable=True,
                bot_id=reg.proxy.bot_id,
                user_id=reg.proxy.user_id,
                bot_log_path=reg.proxy.bot_log_path,
            )

    def unregister(self, proxy: Any) -> bool:
        """
        Отписывает прокси робота. Возвращает True, если в хабе не осталось активных роботов.
        """
        unsub_bars: List[Tuple[str, str]] = []
        unsub_quotes: List[str] = []

        with self._lock:
            regs = self._proxy_regs.pop(proxy, [])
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
                if reg.price or reg.orderbook:
                    qset = self._quote_subs.get(reg.ticker)
                    if qset is not None:
                        qset.discard(reg)
                        if not qset:
                            self._quote_subs.pop(reg.ticker, None)
                            unsub_quotes.append(reg.ticker)
            is_empty = len(self._proxy_regs) == 0

        for bkey in unsub_bars:
            self._cmd_queue.put(("unsub_bar", bkey))
        for tkr in unsub_quotes:
            self._cmd_queue.put(("unsub_quote", tkr))

        return is_empty

    def stop(self) -> None:
        self._is_running = False
        self.is_connected = False
        self._cmd_queue.put(("stop", None))
        ws = self._ws
        if ws is not None:
            try:
                ws.close()
            except Exception:
                pass
        if self._thread and self._thread.is_alive() and self._thread is not threading.current_thread():
            self._thread.join(timeout=3.0)
        self._thread = None
        log.info(f"[{self.client_id}] общий WebSocket-хаб Алор остановлен")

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
            "connected": self.is_connected,
            "robots": robots,
            "bar_subscriptions": len(bars),
            "quote_subscriptions": len(quotes),
            "bars": bars,
            "quotes": quotes,
            "reconnects": self._reconnects,
            "frames_received": self._frames_received,
        }

    # ------------------------------------------------------------------
    # Внутренний I/O-цикл WebSocket
    # ------------------------------------------------------------------
    def _get_jwt(self) -> Optional[str]:
        try:
            if callable(self.token_provider):
                return self.token_provider()
        except Exception as e:
            log.warning(f"[{self.client_id}] ошибка получения JWT Алор: {e}")
        return None

    def _resolve_class_code(self, ticker: str) -> str:
        clean = (ticker or "").strip().upper()
        with self._lock:
            cc = self._ticker_class_codes.get(clean)
            if cc:
                return cc
        if self.adapter is not None:
            cache = getattr(self.adapter, "_ticker_class_cache", None)
            if isinstance(cache, dict) and cache.get(clean):
                return str(cache[clean]).strip().upper()
        return "TQBR"

    def _send_bar_subscribe(self, ws: Any, token: str, ticker: str, tf_str: str) -> None:
        bkey = (ticker, tf_str)
        if bkey in self._active_bar_guids:
            return
        tf_val = ALOR_TIMEFRAME_MAP.get(tf_str, 300)
        cc = self._resolve_class_code(ticker)
        guid = str(uuid.uuid4())
        lookback_sec = 21 * 86400 if tf_str == "W" else (7 * 86400 if tf_str == "D" else 86400)
        req: Dict[str, Any] = {
            "opcode": "BarsGetAndSubscribe",
            "code": ticker,
            "tf": tf_val,
            "from": int(time.time()) - lookback_sec,
            "exchange": "MOEX",
            "format": "Simple",
            "guid": guid,
            "token": token,
        }
        if is_futures_class_code(cc):
            req["instrumentGroup"] = "RFUD"
        try:
            ws.send(json.dumps(req))
            self._active_bar_guids[bkey] = guid
            self._guid_info[guid] = {
                "type": "bars",
                "ticker": ticker,
                "class_code": cc,
                "tf_str": tf_str,
                "tf_val": tf_val,
            }
            log.info(f"[{self.client_id}] 📡 BarsGetAndSubscribe {ticker} (tf={tf_str}/{tf_val}, {cc}, guid={guid[:8]})")
        except Exception as e:
            log.warning(f"[{self.client_id}] ошибка подписки Bars {ticker} ({tf_str}): {e}")
            raise

    def _send_quote_subscribe(self, ws: Any, token: str, ticker: str) -> None:
        if ticker in self._active_quote_guids:
            return
        cc = self._resolve_class_code(ticker)
        guid = str(uuid.uuid4())
        req: Dict[str, Any] = {
            "opcode": "QuotesSubscribe",
            "code": ticker,
            "exchange": "MOEX",
            "format": "Simple",
            "guid": guid,
            "token": token,
        }
        if is_futures_class_code(cc):
            req["instrumentGroup"] = "RFUD"
        try:
            ws.send(json.dumps(req))
            self._active_quote_guids[ticker] = guid
            self._guid_info[guid] = {"type": "quotes", "ticker": ticker, "class_code": cc}
            log.info(f"[{self.client_id}] 📡 QuotesSubscribe {ticker} ({cc}, guid={guid[:8]})")
        except Exception as e:
            log.warning(f"[{self.client_id}] ошибка подписки Quotes {ticker}: {e}")
            raise

    def _send_unsubscribe(self, ws: Any, token: str, guid: str, desc: str) -> None:
        req = {
            "opcode": "unsubscribe",
            "guid": guid,
            "token": token,
        }
        try:
            ws.send(json.dumps(req))
            log.info(f"[{self.client_id}] 🔕 unsubscribe {desc} (guid={guid[:8]})")
        except Exception as e:
            log.debug(f"[{self.client_id}] ошибка отправки unsubscribe {desc}: {e}")

    def _subscribe_all_current(self, ws: Any, token: str) -> None:
        self._active_bar_guids.clear()
        self._active_quote_guids.clear()
        self._guid_info.clear()
        with self._lock:
            bar_keys = list(self._bar_subs.keys())
            quote_tickers = list(self._quote_subs.keys())
        for ticker, tf_str in bar_keys:
            self._send_bar_subscribe(ws, token, ticker, tf_str)
        for ticker in quote_tickers:
            self._send_quote_subscribe(ws, token, ticker)

    def _drain_commands(self, ws: Any, token: str) -> bool:
        """Выполняет накопленные команды динамической подписки/отписки. Возвращает False при stop."""
        while True:
            try:
                cmd, payload = self._cmd_queue.get_nowait()
            except queue.Empty:
                return True
            if cmd == "stop":
                return False
            if cmd == "sub_bar":
                ticker, tf_str = payload
                with self._lock:
                    still_needed = bool(self._bar_subs.get((ticker, tf_str)))
                if still_needed:
                    self._send_bar_subscribe(ws, token, ticker, tf_str)
            elif cmd == "sub_quote":
                ticker = payload
                with self._lock:
                    still_needed = bool(self._quote_subs.get(ticker))
                if still_needed:
                    self._send_quote_subscribe(ws, token, ticker)
            elif cmd == "unsub_bar":
                bkey = payload
                with self._lock:
                    still_needed = bool(self._bar_subs.get(bkey))
                if not still_needed:
                    guid = self._active_bar_guids.pop(bkey, None)
                    if guid:
                        self._guid_info.pop(guid, None)
                        self._send_unsubscribe(ws, token, guid, f"bars {bkey[0]}:{bkey[1]}")
            elif cmd == "unsub_quote":
                ticker = payload
                with self._lock:
                    still_needed = bool(self._quote_subs.get(ticker))
                if not still_needed:
                    guid = self._active_quote_guids.pop(ticker, None)
                    if guid:
                        self._guid_info.pop(guid, None)
                        self._send_unsubscribe(ws, token, guid, f"quotes {ticker}")

    _RECONNECT_BACKOFF_STEPS = (5.0, 15.0, 30.0, 60.0)

    def _sleep_interruptible(self, seconds: float) -> None:
        end_ts = time.time() + max(0.0, float(seconds))
        while self._is_running and time.time() < end_ts:
            time.sleep(min(0.5, max(0.05, end_ts - time.time())))

    def _stream_loop(self) -> None:
        if websocket is None:
            log.error(f"[{self.client_id}] модуль websocket-client не установлен — Алор хаб не может подключиться")
            return

        fail_count = 0
        last_err_log_ts = 0.0

        while self._is_running:
            ws = None
            cycle_started = time.time()
            connected_long = False
            try:
                jwt_token = self._get_jwt()
                if not jwt_token:
                    fail_count += 1
                    delay = self._RECONNECT_BACKOFF_STEPS[min(fail_count - 1, len(self._RECONNECT_BACKOFF_STEPS) - 1)]
                    now_t = time.time()
                    if fail_count == 1 or (now_t - last_err_log_ts) >= 300.0:
                        last_err_log_ts = now_t
                        log.warning(f"[{self.client_id}] нет валидного JWT-токена Алор, повтор через {int(delay)}с...")
                    self._sleep_interruptible(delay)
                    continue

                self._last_jwt = jwt_token
                self._jwt_connected_time = time.time()

                try:
                    from .tls_utils import get_broker_ws_sslopt
                except ImportError:
                    from tls_utils import get_broker_ws_sslopt
                ssl_opts = get_broker_ws_sslopt("alor")
                ws = websocket.WebSocket(sslopt=ssl_opts)
                ws.settimeout(0.25)
                ws.connect(self.WS_URL, timeout=10)

                self._ws = ws
                self.is_connected = True
                self.last_reconnect_ts = time.time()
                self._reconnects += 1
                fail_count = 0
                conn_ts = time.time()
                log.info(f"[{self.client_id}] ✅ общий WebSocket Алор подключен")

                # Очищаем устаревшие команды до массовой подписки, затем подписываемся на всё актуальное
                while True:
                    try:
                        cmd, _ = self._cmd_queue.get_nowait()
                        if cmd == "stop":
                            self._is_running = False
                            break
                    except queue.Empty:
                        break
                if not self._is_running:
                    break

                self._subscribe_all_current(ws, jwt_token)
                last_ping_time = time.time()

                while self._is_running:
                    now = time.time()
                    if now - self._jwt_connected_time >= self.JWT_ROTATE_INTERVAL:
                        log.info(f"[{self.client_id}] 🔄 плановая ротация JWT Алор (25 мин)...")
                        connected_long = True
                        break

                    if not self._drain_commands(ws, jwt_token):
                        break

                    if now - last_ping_time >= self.PING_INTERVAL:
                        try:
                            ws.ping()
                            last_ping_time = now
                        except Exception:
                            break

                    try:
                        frame = ws.recv()
                        if not frame:
                            break
                        if self._handle_frame(frame) == "reconnect_auth":
                            log.warning(f"[{self.client_id}] сервер Алор вернул 401 — принудительное обновление JWT")
                            if self.adapter is not None and hasattr(self.adapter, "jwt_expiry"):
                                try:
                                    self.adapter.jwt_expiry = 0.0
                                except Exception:
                                    pass
                            break
                    except websocket.WebSocketTimeoutException:
                        continue
                    except Exception as recv_err:
                        if self._is_running:
                            log.warning(f"[{self.client_id}] разрыв чтения WebSocket Алор: {recv_err}")
                        break

                if (time.time() - conn_ts) > 30.0:
                    connected_long = True

            except Exception as conn_err:
                if self._is_running:
                    now_e = time.time()
                    if fail_count == 0 or (now_e - last_err_log_ts) >= 300.0:
                        last_err_log_ts = now_e
                        log.warning(f"[{self.client_id}] ошибка соединения WebSocket Алор: {conn_err}")
                    else:
                        log.debug(f"[{self.client_id}] повторная ошибка соединения WebSocket Алор: {conn_err}")
            finally:
                self.is_connected = False
                self._active_bar_guids.clear()
                self._active_quote_guids.clear()
                self._guid_info.clear()
                if ws is not None:
                    try:
                        ws.close()
                    except Exception:
                        pass
                self._ws = None

            if not self._is_running:
                break
            if connected_long or (time.time() - cycle_started) > 30.0:
                fail_count = 0
                self._sleep_interruptible(self.RECONNECT_DELAY)
            else:
                fail_count += 1
                delay = self._RECONNECT_BACKOFF_STEPS[min(fail_count - 1, len(self._RECONNECT_BACKOFF_STEPS) - 1)]
                self._sleep_interruptible(delay)

    # ------------------------------------------------------------------
    # Разбор и маршрутизация входящих фреймов
    # ------------------------------------------------------------------
    def _handle_frame(self, frame: str) -> Optional[str]:
        try:
            msg = json.loads(frame)
        except Exception:
            return None

        self._frames_received += 1

        http_code = msg.get("httpCode")
        if http_code is not None:
            req_guid = str(msg.get("requestGuid") or "")
            if http_code == 200:
                info = self._guid_info.get(req_guid)
                if info:
                    log.debug(f"[{self.client_id}] подписка подтверждена (200): {info}")
            elif http_code == 401:
                return "reconnect_auth"
            else:
                log.warning(
                    f"[{self.client_id}] ошибка подписки guid={req_guid[:8]}: HTTP {http_code} ({msg.get('message')})"
                )
            return None

        guid = msg.get("guid") or msg.get("requestGuid")
        sub_info = self._guid_info.get(guid, {}) if guid else {}
        sub_type = sub_info.get("type")
        ticker = sub_info.get("ticker")
        tf_str = sub_info.get("tf_str")
        sub_cc = sub_info.get("class_code")

        payload = msg.get("data") if isinstance(msg.get("data"), dict) else msg

        if sub_type == "bars" or (not sub_type and "close" in payload and "open" in payload):
            self._handle_bar_data(payload, ticker, tf_str, fallback_class_code=sub_cc)
        elif sub_type == "quotes" or (not sub_type and ("last_price" in payload or "lastPrice" in payload)):
            self._handle_quote_data(payload, ticker)
        return None

    def _update_adapter_price(self, ticker: str, price: float) -> None:
        if not ticker or not price or price <= 0:
            return
        self.last[ticker] = (price, time.time())
        if self.adapter is not None and hasattr(self.adapter, "update_cached_stream_price"):
            try:
                self.adapter.update_cached_stream_price(price, ticker=ticker)
            except Exception:
                pass

    def _handle_bar_data(
        self,
        data: Dict[str, Any],
        fallback_ticker: Optional[str],
        fallback_tf: Optional[str],
        fallback_class_code: Optional[str] = None,
    ) -> None:
        try:
            close_p = float(data.get("close") or data.get("c") or 0.0)
            if close_p <= 0:
                return

            open_p = float(data.get("open") or data.get("o") or close_p)
            high_p = float(data.get("high") or data.get("h") or close_p)
            low_p = float(data.get("low") or data.get("l") or close_p)
            vol = int(float(data.get("volume") or data.get("v") or 0))

            t_val = data.get("time") or data.get("t")
            if isinstance(t_val, (int, float)):
                dt = datetime.fromtimestamp(t_val, tz=timezone.utc)
            else:
                dt = datetime.now(timezone.utc)

            ticker = (fallback_ticker or str(data.get("symbol") or data.get("code") or "")).strip().upper()
            if not ticker:
                return
            class_code = fallback_class_code or self._resolve_class_code(ticker)
            tf_str = norm_tf(fallback_tf or "M5")
            interval_mins = ALOR_TF_MINUTES.get(tf_str, 5)

            candle = self.candle_cls(
                ticker=ticker,
                class_code=class_code,
                interval=interval_mins,
                open=open_p,
                high=high_p,
                low=low_p,
                close=close_p,
                volume=vol,
                timestamp=dt,
                datetime_start=dt,
            )

            self._update_adapter_price(ticker, close_p)

            with self._lock:
                self._last_candles[(ticker, tf_str)] = candle
                regs = list(self._bar_subs.get((ticker, tf_str), ()))

            for reg in regs:
                if reg.candles and reg.proxy.on_candle_update:
                    self.dispatcher.submit(
                        reg.proxy.key,
                        reg.proxy.label,
                        reg.proxy.client,
                        reg.proxy.on_candle_update,
                        (candle,),
                        ticker,
                        droppable=False,
                        bot_id=reg.proxy.bot_id,
                        user_id=reg.proxy.user_id,
                        bot_log_path=reg.proxy.bot_log_path,
                    )
                if reg.price and reg.proxy.on_price_update:
                    self.dispatcher.submit(
                        reg.proxy.key,
                        reg.proxy.label,
                        reg.proxy.client,
                        reg.proxy.on_price_update,
                        (close_p,),
                        ticker,
                        droppable=True,
                        bot_id=reg.proxy.bot_id,
                        user_id=reg.proxy.user_id,
                        bot_log_path=reg.proxy.bot_log_path,
                    )
        except Exception as e:
            log.debug(f"[{self.client_id}] ошибка разбора бара Алор: {e}")

    def _handle_quote_data(self, data: Dict[str, Any], fallback_ticker: Optional[str]) -> None:
        try:
            p = float(data.get("last_price") or data.get("lastPrice") or data.get("price") or 0.0)
            if p <= 0:
                return
            ticker = (fallback_ticker or str(data.get("symbol") or data.get("code") or "")).strip().upper()
            if not ticker:
                return

            self._update_adapter_price(ticker, p)

            with self._lock:
                regs = list(self._quote_subs.get(ticker, ()))

            for reg in regs:
                if reg.price and reg.proxy.on_price_update:
                    self.dispatcher.submit(
                        reg.proxy.key,
                        reg.proxy.label,
                        reg.proxy.client,
                        reg.proxy.on_price_update,
                        (p,),
                        ticker,
                        droppable=True,
                        bot_id=reg.proxy.bot_id,
                        user_id=reg.proxy.user_id,
                        bot_log_path=reg.proxy.bot_log_path,
                    )
        except Exception as e:
            log.debug(f"[{self.client_id}] ошибка разбора котировки Алор: {e}")


class AlorHubRegistry:
    """Реестр WebSocket-хабов Алор по брокерским счетам клиентов внутри шарда."""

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
        self.hubs: Dict[str, AlorMarketDataHub] = {}

    def get_or_create_hub(
        self,
        client: Any,
        token_provider: Callable[[], Optional[str]],
        adapter: Optional[Any],
    ) -> AlorMarketDataHub:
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
                hub = AlorMarketDataHub(
                    client_id=cid,
                    token_provider=effective_provider,
                    adapter=effective_adapter,
                    dispatcher=self.dispatcher,
                    candle_cls=self.candle_cls,
                )
                self.hubs[cid] = hub
            return hub

    def get_hub(self, client_id: str) -> Optional[AlorMarketDataHub]:
        with self._lock:
            return self.hubs.get(client_id)

    def release_proxy(self, client_id: str, proxy: Any) -> Optional[AlorMarketDataHub]:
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
            log.info(f"[{client_id}] все роботы Алор клиента остановлены — закрытие общего WebSocket")
            hub_to_stop.stop()
        return remaining_hub

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            hubs = list(self.hubs.values())
        return {
            "clients": len(hubs),
            "connected": sum(1 for h in hubs if h.is_connected),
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


def make_alor_proxy_class(registry: AlorHubRegistry):
    real_cls = registry.real_cls

    class AlorHubSubscriberProxy:
        WS_URL = getattr(real_cls, "WS_URL", ALOR_WS_URL)
        TIMEFRAME_MAP = getattr(real_cls, "TIMEFRAME_MAP", ALOR_TIMEFRAME_MAP)

        def __new__(cls, *args, **kwargs):
            if getattr(CTX, "client", None) is None or not registry.enabled:
                return real_cls(*args, **kwargs)
            return object.__new__(cls)

        def __init__(
            self,
            token_provider: Callable[[], Optional[str]] = None,
            on_candle_update: Optional[Callable] = None,
            on_price_update: Optional[Callable] = None,
            on_orderbook_update: Optional[Callable] = None,
            **_ignored,
        ):
            self.client = CTX.client
            self.label = getattr(CTX, "label", None) or self.client.id
            self.bot_id = getattr(CTX, "bot_id", None)
            self.user_id = getattr(CTX, "user_id", None)
            self.bot_log_path = getattr(CTX, "bot_log_path", None)
            self.key = f"{self.label}#{id(self)}"
            self.token_provider = token_provider
            self.adapter = self.client.shared_adapter() if hasattr(self.client, "shared_adapter") else None
            self.on_candle_update = on_candle_update
            self.on_price_update = on_price_update
            self.on_orderbook_update = on_orderbook_update

            self._tickers: List[str] = []
            self._timeframe = "M5"
            self._hub: Optional[AlorMarketDataHub] = None
            self._is_running = False

            owned = getattr(CTX, "proxies", None)
            if isinstance(owned, list):
                owned.append(self)

        def start(self, instruments: List[Dict[str, str]], time_frame: str = "M5") -> None:
            if self._is_running:
                return
            self._is_running = True
            self._timeframe = norm_tf(time_frame)
            hub = registry.get_or_create_hub(self.client, self.token_provider, self.adapter)
            self._hub = hub

            for inst in instruments or []:
                t = str(inst.get("ticker") or "").strip().upper()
                if not t:
                    continue
                cc = str(inst.get("classCode") or inst.get("class_code") or "TQBR").strip().upper() or "TQBR"
                if self.adapter is not None and hasattr(self.adapter, "_ticker_class_cache"):
                    try:
                        self.adapter._ticker_class_cache[t] = cc
                    except Exception:
                        pass
                if t not in self._tickers:
                    self._tickers.append(t)
                hub.register(
                    AlorRegistration(
                        proxy=self,
                        ticker=t,
                        timeframe=self._timeframe,
                        candles=bool(self.on_candle_update),
                        price=bool(self.on_price_update),
                        orderbook=bool(self.on_orderbook_update),
                        class_code=cc,
                    )
                )

            log.info(
                f"подключён к общему WebSocket Алор: {self._tickers} ТФ {self._timeframe}"
            )

        def stop(self) -> None:
            if not self._is_running:
                return
            self._is_running = False
            prev_hub = self._hub
            remaining_hub = registry.release_proxy(self.client.id, self)
            # Не оставляем на общем адаптере ссылку на остановленный прокси или остановленный хаб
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
        def transport_mode(self) -> str:
            return "ws"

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

    return AlorHubSubscriberProxy
