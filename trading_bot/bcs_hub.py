# -*- coding: utf-8 -*-
"""
bcs_hub — мультиплексированный WebSocket-хаб брокера БКС (Мир Инвестиций) внутри шарда.

Возможности:
  * Единая OAuth-авторизация через общий BcsAdapter.get_valid_token() (под единым Lock),
    исключающая параллельные запросы refresh_token в Keycloak БКС от разных роботов счёта.
  * BcsMarketDataHub — одно WebSocket-соединение wss://ws.broker.ru/.../market-data/ws на счёт:
      - Объединяет подписки на свечи (CandleStick по (ticker, classCode, timeFrame)) и
        стакан (OrderBook по (ticker, classCode)) для всех MABot (LastCandleSubscriber + OrderBook)
        и LongBot (BcsMarketDataWsClient) данного счёта.
      - Поддерживает динамические subscribeType=0 / subscribeType=1 через потокобезопасную
        очередь команд внутри единого I/O-потока WebSocket.
      - Прогревает поздно подключившихся роботов последними кэшированными свечами, ценой и стаканом.
  * BcsTradingStreamsHub — по одному общему WebSocket-соединению на счёт клиента:
      - Portfolio WS (wss://ws.broker.ru/trade-api-bff-portfolio/api/v1/portfolio/ws)
        с кэшированием последнего снимка портфеля для мгновенного прогрева новых роботов;
      - Orders Transaction WS (wss://ws.broker.ru/trade-api-bff-operations/api/v1/orders/transaction/ws
        с авто-фоллбэком на .../transaction-status);
      - Execution WS (wss://ws.broker.ru/trade-api-bff-operations/api/v1/orders/execution/ws).
  * При остановке последнего робота клиента все WebSocket-соединения счёта автоматически закрываются.
  * Прозрачные прокси:
      - BcsLastCandleProxy (замена LastCandleSubscriber)
      - BcsLongBotWsProxy (замена BcsMarketDataWsClient)
      - BcsTradingBotProxy (замена персональных Portfolio/Orders/Execution/OrderBook WS в HostedMABot)
"""

from __future__ import annotations

import json
import logging
import queue
import ssl
import threading
import time
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

try:
    import websocket
except ImportError:
    websocket = None

try:
    from .candle_subscriber import Candle
    from .tbank_hub import CTX, Dispatcher
except ImportError:
    from candle_subscriber import Candle
    from tbank_hub import CTX, Dispatcher

log = logging.getLogger("BcsHub")

BCS_MARKET_DATA_WS_URL = "wss://ws.broker.ru/trade-api-market-data-connector/api/v1/market-data/ws"
BCS_PORTFOLIO_WS_URL = "wss://ws.broker.ru/trade-api-bff-portfolio/api/v1/portfolio/ws"
BCS_ORDERS_WS_URLS = (
    "wss://ws.broker.ru/trade-api-bff-operations/api/v1/orders/transaction/ws",
    "wss://ws.broker.ru/trade-api-bff-operations/api/v1/orders/transaction-status",
)
BCS_EXECUTION_WS_URL = "wss://ws.broker.ru/trade-api-bff-operations/api/v1/orders/execution/ws"
BCS_MARGINAL_INDICATORS_WS_URL = "wss://ws.broker.ru/trade-api-bff-marginal-indicators/api/v1/marginal-indicators/ws"
BCS_LIMITS_WS_URL = "wss://ws.broker.ru/trade-api-bff-limit/api/v1/limits/ws"
_BCS_FUTURES_CLASSES = frozenset({"SPBFUT", "RFUD", "SPBF", "FUT", "FORTS"})


def _is_futures_cc(class_code: Any) -> bool:
    return str(class_code or "").strip().upper() in _BCS_FUTURES_CLASSES

BCS_TF_MINUTES: Dict[str, int] = {
    "M1": 1,
    "M5": 5,
    "M15": 15,
    "M30": 30,
    "H1": 60,
    "H4": 240,
    "D": 1440,
    "W": 10080,
    "MN": 43200,
}


def _norm_bcs_tf(tf: Any) -> str:
    s = str(tf or "M1").strip().upper()
    return s if s in BCS_TF_MINUTES else "M1"


def _candle_changed(old: Optional[Any], new: Any) -> bool:
    if old is None:
        return True
    return (
        old.open != new.open
        or old.high != new.high
        or old.low != new.low
        or old.close != new.close
        or old.volume != new.volume
        or old.datetime_start != new.datetime_start
    )


@dataclass(frozen=True)
class BcsMdRegistration:
    proxy: Any
    ticker: str
    class_code: str
    timeframe: str
    candles: bool
    price: bool
    orderbook: bool
    orderbook_depth: int = 20
    extra_m1_price: bool = False
    quotes: bool = False


class BcsMarketDataHub:
    """
    Один общий Market Data WebSocket БКС на счёт клиента.
    Обслуживает и MABot (свечи ТФ + M1 + стакан), и LongBot (M1 свечи).
    """

    WS_URL = BCS_MARKET_DATA_WS_URL
    PING_INTERVAL = 25.0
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
        # (ticker, class_code, tf) -> set of registrations needing that candle stream
        self._candle_subs: Dict[Tuple[str, str, str], Set[BcsMdRegistration]] = {}
        # (ticker, class_code) -> set of registrations needing orderbook
        self._ob_subs: Dict[Tuple[str, str], Set[BcsMdRegistration]] = {}
        # (ticker, class_code) -> set of registrations needing Quotes (dataType=3: buyDepo/sellDepo)
        self._quotes_subs: Dict[Tuple[str, str], Set[BcsMdRegistration]] = {}
        self._proxy_regs: Dict[Any, List[BcsMdRegistration]] = {}

        # Кэш последних свечей, цен, стаканов и котировок (Quotes / ГО)
        self.last_candles: Dict[Tuple[str, str, str], Any] = {}
        self.last: Dict[str, Tuple[float, float]] = {}
        self._last_orderbooks: Dict[Tuple[str, str], Dict[str, Any]] = {}
        self._last_quotes: Dict[Tuple[str, str], Dict[str, Any]] = {}

        # Активные подписки текущего WS-соединения
        self._active_candles: Set[Tuple[str, str, str]] = set()
        self._active_obs: Dict[Tuple[str, str], int] = {}
        self._active_quotes: Set[Tuple[str, str]] = set()

        self._cmd_queue: "queue.Queue[Tuple[str, Any]]" = queue.Queue()
        self._is_running = False
        self.is_connected = False
        self.last_reconnect_ts: float = 0.0
        self._ws: Optional[Any] = None
        self._thread: Optional[threading.Thread] = None
        self._reconnects: int = 0
        self._frames_received: int = 0
        self._quotes_diag_logged: Dict[str, float] = {}
        self._quotes_margin_logged: Set[str] = set()
        self._quotes_success_logged: bool = False

    def _ensure_started(self) -> None:
        if self._is_running and self._thread and self._thread.is_alive():
            return
        self._is_running = True
        self._thread = threading.Thread(
            target=self._stream_loop,
            name=f"BcsMdHub-{self.client_id[:20]}",
            daemon=True,
        )
        self._thread.start()
        log.info(f"[{self.client_id}] запущен общий Market Data WebSocket БКС ({self.WS_URL})")

    def _bot_log_paths(self) -> List[str]:
        with self._lock:
            proxies = list(self._proxy_regs.keys())
        out: List[str] = []
        for p in proxies:
            lp = getattr(p, "bot_log_path", None)
            if lp and str(lp) not in out:
                out.append(str(lp))
        return out

    def _get_token(self) -> Optional[str]:
        try:
            if self.adapter is not None and hasattr(self.adapter, "get_valid_token"):
                return self.adapter.get_valid_token()
            if callable(self.token_provider):
                return self.token_provider()
        except Exception as e:
            log.warning(
                f"[{self.client_id}] ошибка получения access_token БКС: {e}",
                extra={"bot_log_paths": self._bot_log_paths()},
            )
        return None

    def register(self, reg: BcsMdRegistration) -> None:
        new_candle_keys: List[Tuple[str, str, str]] = []
        new_ob_key: Optional[Tuple[str, str, int]] = None
        new_quotes_key: Optional[Tuple[str, str]] = None
        cached_candle = None
        cached_price: Optional[float] = None
        cached_ob: Optional[Dict[str, Any]] = None
        cached_quote: Optional[Dict[str, Any]] = None
        need_quotes = bool(reg.quotes or _is_futures_cc(reg.class_code))

        with self._lock:
            self._proxy_regs.setdefault(reg.proxy, []).append(reg)

            if reg.candles or reg.price:
                ckey = (reg.ticker, reg.class_code, reg.timeframe)
                cset = self._candle_subs.setdefault(ckey, set())
                was_empty = len(cset) == 0
                cset.add(reg)
                if was_empty:
                    new_candle_keys.append(ckey)
                else:
                    cached_candle = self.last_candles.get(ckey)

                # Для старших ТФ дополнительно подписываемся на M1 для тиковых цен сделок
                if reg.extra_m1_price and reg.timeframe != "M1":
                    m1_key = (reg.ticker, reg.class_code, "M1")
                    m1_set = self._candle_subs.setdefault(m1_key, set())
                    m1_empty = len(m1_set) == 0
                    m1_set.add(reg)
                    if m1_empty:
                        new_candle_keys.append(m1_key)

                rec = self.last.get(reg.ticker)
                if rec and (time.time() - rec[1]) <= 60.0:
                    cached_price = rec[0]

            if reg.orderbook:
                okey = (reg.ticker, reg.class_code)
                oset = self._ob_subs.setdefault(okey, set())
                was_empty = len(oset) == 0
                oset.add(reg)
                max_depth = max(r.orderbook_depth for r in oset)
                if was_empty or max_depth > self._active_obs.get(okey, 0):
                    new_ob_key = (reg.ticker, reg.class_code, max_depth)
                else:
                    cached_ob = self._last_orderbooks.get(okey)

            if need_quotes:
                qkey = (reg.ticker, reg.class_code)
                qset = self._quotes_subs.setdefault(qkey, set())
                q_empty = len(qset) == 0
                qset.add(reg)
                if q_empty:
                    new_quotes_key = qkey
                else:
                    cached_quote = self._last_quotes.get(qkey)

            self._ensure_started()

        for ckey in new_candle_keys:
            self._cmd_queue.put(("sub_candle", ckey))
        if new_ob_key is not None:
            self._cmd_queue.put(("sub_ob", new_ob_key))
        if new_quotes_key is not None:
            self._cmd_queue.put(("sub_quotes", new_quotes_key))

        # Мгновенный прогрев поздно присоединившегося робота
        if cached_candle is not None and reg.candles and reg.proxy.on_candle_update:
            self._submit(reg.proxy, reg.proxy.on_candle_update, (cached_candle,), reg.ticker, droppable=False)
        if cached_price and cached_price > 0 and reg.price and reg.proxy.on_price_update:
            self._submit(reg.proxy, reg.proxy.on_price_update, (cached_price,), reg.ticker, droppable=True)
        if cached_ob is not None and reg.orderbook and reg.proxy.on_orderbook_update:
            self._submit(reg.proxy, reg.proxy.on_orderbook_update, (cached_ob,), reg.ticker, droppable=True)
        if cached_quote is not None and need_quotes:
            q_cb = getattr(reg.proxy, "on_quotes_update", None)
            if callable(q_cb):
                self._submit(reg.proxy, q_cb, (cached_quote,), reg.ticker, droppable=True)

    def unregister(self, proxy: Any) -> bool:
        """Отписывает прокси робота. Возвращает True, если в MarketDataHub не осталось роботов."""
        unsub_candles: List[Tuple[str, str, str]] = []
        unsub_obs: List[Tuple[str, str]] = []
        unsub_quotes: List[Tuple[str, str]] = []

        with self._lock:
            regs = self._proxy_regs.pop(proxy, [])
            for reg in regs:
                if reg.candles or reg.price:
                    keys_to_clean = [(reg.ticker, reg.class_code, reg.timeframe)]
                    if reg.extra_m1_price and reg.timeframe != "M1":
                        keys_to_clean.append((reg.ticker, reg.class_code, "M1"))
                    for ckey in keys_to_clean:
                        cset = self._candle_subs.get(ckey)
                        if cset is not None:
                            cset.discard(reg)
                            if not cset:
                                self._candle_subs.pop(ckey, None)
                                self.last_candles.pop(ckey, None)
                                unsub_candles.append(ckey)
                if reg.orderbook:
                    okey = (reg.ticker, reg.class_code)
                    oset = self._ob_subs.get(okey)
                    if oset is not None:
                        oset.discard(reg)
                        if not oset:
                            self._ob_subs.pop(okey, None)
                            self._last_orderbooks.pop(okey, None)
                            unsub_obs.append(okey)
                if reg.quotes or _is_futures_cc(reg.class_code):
                    qkey = (reg.ticker, reg.class_code)
                    qset = self._quotes_subs.get(qkey)
                    if qset is not None:
                        qset.discard(reg)
                        if not qset:
                            self._quotes_subs.pop(qkey, None)
                            self._last_quotes.pop(qkey, None)
                            unsub_quotes.append(qkey)
            is_empty = len(self._proxy_regs) == 0

        for ckey in unsub_candles:
            self._cmd_queue.put(("unsub_candle", ckey))
        for okey in unsub_obs:
            self._cmd_queue.put(("unsub_ob", okey))
        for qkey in unsub_quotes:
            self._cmd_queue.put(("unsub_quotes", qkey))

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
        log.info(f"[{self.client_id}] общий Market Data WebSocket БКС остановлен")

    @property
    def candle_subscription_count(self) -> int:
        with self._lock:
            return len(self._candle_subs)

    @property
    def orderbook_subscription_count(self) -> int:
        with self._lock:
            return len(self._ob_subs)

    @property
    def registration_count(self) -> int:
        with self._lock:
            return sum(len(v) for v in self._proxy_regs.values())

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            candles = [f"{t}:{cc}:{tf}" for t, cc, tf in sorted(self._candle_subs.keys())]
            obs = [f"{t}:{cc}" for t, cc in sorted(self._ob_subs.keys())]
            robots = len(self._proxy_regs)
        return {
            "client": self.client_id,
            "connected": self.is_connected,
            "robots": robots,
            "candle_subscriptions": len(candles),
            "orderbook_subscriptions": len(obs),
            "candles": candles,
            "orderbooks": obs,
            "reconnects": self._reconnects,
            "frames_received": self._frames_received,
        }

    # ------------------------------------------------------------------
    # Внутренний I/O-цикл WebSocket
    # ------------------------------------------------------------------
    def _submit(self, proxy: Any, fn: Callable, args: tuple, ticker: str, droppable: bool) -> None:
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

    def _send_candle_sub(self, ws: Any, ckey: Tuple[str, str, str], subscribe: bool) -> None:
        ticker, class_code, tf = ckey
        msg = {
            "subscribeType": 0 if subscribe else 1,
            "dataType": 1,
            "timeFrame": tf,
            "instruments": [{"ticker": ticker, "classCode": class_code}],
        }
        ws.send(json.dumps(msg))
        if subscribe:
            self._active_candles.add(ckey)
            log.info(f"[{self.client_id}] 📡 БКС CandleStick subscribe: {ticker} ({class_code}, {tf})")
        else:
            self._active_candles.discard(ckey)
            log.info(f"[{self.client_id}] 🔕 БКС CandleStick unsubscribe: {ticker} ({class_code}, {tf})")

    def _send_ob_sub(self, ws: Any, ticker: str, class_code: str, depth: int, subscribe: bool) -> None:
        okey = (ticker, class_code)
        msg = {
            "subscribeType": 0 if subscribe else 1,
            "dataType": 0,
            "depth": depth,
            "instruments": [{"ticker": ticker, "classCode": class_code}],
        }
        ws.send(json.dumps(msg))
        if subscribe:
            self._active_obs[okey] = depth
            log.info(f"[{self.client_id}] 📡 БКС OrderBook subscribe: {ticker} ({class_code}, depth={depth})")
        else:
            self._active_obs.pop(okey, None)
            log.info(f"[{self.client_id}] 🔕 БКС OrderBook unsubscribe: {ticker} ({class_code})")

    def _send_quotes_sub(self, ws: Any, ticker: str, class_code: str, subscribe: bool) -> None:
        qkey = (ticker, class_code)
        msg = {
            "subscribeType": 0 if subscribe else 1,
            "dataType": 3,
            "instruments": [{"ticker": ticker, "classCode": class_code}],
        }
        ws.send(json.dumps(msg))
        bot_paths = self._bot_log_paths()
        if subscribe:
            self._active_quotes.add(qkey)
            log.info(
                f"[{self.client_id}] 📡 БКС Quotes subscribe (ГО/котировки, dataType=3): {ticker} ({class_code})",
                extra={"bot_log_paths": bot_paths},
            )
        else:
            self._active_quotes.discard(qkey)
            log.info(
                f"[{self.client_id}] 🔕 БКС Quotes unsubscribe: {ticker} ({class_code})",
                extra={"bot_log_paths": bot_paths},
            )

    def _subscribe_all_current(self, ws: Any) -> None:
        self._active_candles.clear()
        self._active_obs.clear()
        self._active_quotes.clear()
        with self._lock:
            candle_keys = list(self._candle_subs.keys())
            ob_items = [
                (t, cc, max((r.orderbook_depth for r in rset), default=20))
                for (t, cc), rset in self._ob_subs.items()
                if rset
            ]
            quote_keys = [qkey for qkey, rset in self._quotes_subs.items() if rset]

        # Группируем свечи по таймфрейму для компактных батч-подписок
        by_tf: Dict[str, List[Tuple[str, str]]] = {}
        for t, cc, tf in candle_keys:
            by_tf.setdefault(tf, []).append((t, cc))
        for tf, insts in by_tf.items():
            ws.send(json.dumps({
                "subscribeType": 0,
                "dataType": 1,
                "timeFrame": tf,
                "instruments": [{"ticker": t, "classCode": cc} for t, cc in insts],
            }))
            for t, cc in insts:
                self._active_candles.add((t, cc, tf))

        # Группируем стаканы по глубине
        by_depth: Dict[int, List[Tuple[str, str]]] = {}
        for t, cc, depth in ob_items:
            by_depth.setdefault(depth, []).append((t, cc))
        for depth, insts in by_depth.items():
            ws.send(json.dumps({
                "subscribeType": 0,
                "dataType": 0,
                "depth": depth,
                "instruments": [{"ticker": t, "classCode": cc} for t, cc in insts],
            }))
            for t, cc in insts:
                self._active_obs[(t, cc)] = depth

        # Батч-подписка на Quotes (dataType=3: buyDepo / sellDepo)
        if quote_keys:
            ws.send(json.dumps({
                "subscribeType": 0,
                "dataType": 3,
                "instruments": [{"ticker": t, "classCode": cc} for t, cc in quote_keys],
            }))
            for t, cc in quote_keys:
                self._active_quotes.add((t, cc))
            pairs_str = ", ".join(f"{t}({cc})" for t, cc in quote_keys)
            log.info(
                f"[{self.client_id}] 📡 БКС Quotes batch subscribe (ГО/котировки, dataType=3): {pairs_str}",
                extra={"bot_log_paths": self._bot_log_paths()},
            )

    def _drain_commands(self, ws: Any) -> bool:
        while True:
            try:
                cmd, payload = self._cmd_queue.get_nowait()
            except queue.Empty:
                return True
            if cmd == "stop":
                return False
            if cmd == "sub_candle":
                ckey = payload
                with self._lock:
                    needed = bool(self._candle_subs.get(ckey))
                if needed and ckey not in self._active_candles:
                    self._send_candle_sub(ws, ckey, True)
            elif cmd == "unsub_candle":
                ckey = payload
                with self._lock:
                    needed = bool(self._candle_subs.get(ckey))
                if not needed and ckey in self._active_candles:
                    try:
                        self._send_candle_sub(ws, ckey, False)
                    except Exception:
                        pass
            elif cmd == "sub_ob":
                ticker, class_code, depth = payload
                okey = (ticker, class_code)
                with self._lock:
                    oset = self._ob_subs.get(okey)
                    needed = bool(oset)
                    eff_depth = max((r.orderbook_depth for r in oset), default=depth) if oset else depth
                if needed and eff_depth > self._active_obs.get(okey, 0):
                    self._send_ob_sub(ws, ticker, class_code, eff_depth, True)
            elif cmd == "unsub_ob":
                okey = payload
                with self._lock:
                    needed = bool(self._ob_subs.get(okey))
                if not needed and okey in self._active_obs:
                    prev_depth = self._active_obs.get(okey, 20)
                    try:
                        self._send_ob_sub(ws, okey[0], okey[1], prev_depth, False)
                    except Exception:
                        pass
            elif cmd == "sub_quotes":
                qkey = payload
                with self._lock:
                    needed = bool(self._quotes_subs.get(qkey))
                if needed and qkey not in self._active_quotes:
                    self._send_quotes_sub(ws, qkey[0], qkey[1], True)
            elif cmd == "unsub_quotes":
                qkey = payload
                with self._lock:
                    needed = bool(self._quotes_subs.get(qkey))
                if not needed and qkey in self._active_quotes:
                    try:
                        self._send_quotes_sub(ws, qkey[0], qkey[1], False)
                    except Exception:
                        pass

    def _stream_loop(self) -> None:
        if websocket is None:
            log.error(f"[{self.client_id}] модуль websocket-client не установлен — BcsMarketDataHub недоступен")
            return

        reconnect_attempts = 0
        while self._is_running:
            ws = None
            try:
                token = self._get_token()
                if not token:
                    time.sleep(self.RECONNECT_DELAY)
                    continue

                headers = {"Authorization": f"Bearer {token}"}
                try:
                    from .tls_utils import get_broker_ws_sslopt
                except ImportError:
                    from tls_utils import get_broker_ws_sslopt
                ssl_opts = get_broker_ws_sslopt("bcs")
                ws = websocket.WebSocket(sslopt=ssl_opts)
                ws.settimeout(0.25)
                ws.connect(self.WS_URL, header=headers, timeout=10)

                self._ws = ws
                self.is_connected = True
                self.last_reconnect_ts = time.time()
                self._reconnects += 1
                reconnect_attempts = 0
                recon_suffix = f" (переподключение #{self._reconnects - 1})" if self._reconnects > 1 else ""
                log.info(
                    f"[{self.client_id}] ✅ общий Market Data WebSocket БКС подключен{recon_suffix}",
                    extra={"bot_log_paths": self._bot_log_paths()},
                )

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

                self._subscribe_all_current(ws)
                last_ping = time.time()

                while self._is_running:
                    now = time.time()
                    if not self._drain_commands(ws):
                        break
                    if now - last_ping >= self.PING_INTERVAL:
                        try:
                            ws.ping()
                            last_ping = now
                        except Exception as ping_err:
                            if self._is_running:
                                log.warning(
                                    f"[{self.client_id}] разрыв Market Data WS БКС (ping): {ping_err}",
                                    extra={"bot_log_paths": self._bot_log_paths()},
                                )
                            break
                    try:
                        frame = ws.recv()
                        if not frame:
                            if self._is_running:
                                log.warning(
                                    f"[{self.client_id}] Market Data WS БКС закрыт сервером, переподключение...",
                                    extra={"bot_log_paths": self._bot_log_paths()},
                                )
                            break
                        if isinstance(frame, bytes):
                            frame = frame.decode("utf-8", errors="ignore")
                        self._handle_frame(frame)
                    except websocket.WebSocketTimeoutException:
                        continue
                    except Exception as recv_err:
                        if self._is_running:
                            log.warning(
                                f"[{self.client_id}] разрыв Market Data WS БКС: {recv_err}",
                                extra={"bot_log_paths": self._bot_log_paths()},
                            )
                        break

            except Exception as conn_err:
                if self._is_running:
                    log.warning(
                        f"[{self.client_id}] ошибка соединения Market Data WS БКС: {conn_err}",
                        extra={"bot_log_paths": self._bot_log_paths()},
                    )
            finally:
                self.is_connected = False
                self._active_candles.clear()
                self._active_obs.clear()
                self._active_quotes.clear()
                if ws is not None:
                    try:
                        ws.close()
                    except Exception:
                        pass
                self._ws = None

            if not self._is_running:
                break
            reconnect_attempts += 1
            delay = min(self.RECONNECT_DELAY * max(1, min(reconnect_attempts, 6)), 60.0)
            time.sleep(delay)

    def _parse_candle(self, data: Dict[str, Any]) -> Tuple[Optional[Any], str]:
        try:
            ts_str = data.get("dateTime") or data.get("dateTimeUtc") or data.get("time")
            if not ts_str:
                return None, ""
            ts = datetime.fromisoformat(str(ts_str).replace("Z", "+00:00"))
            ticker = str(data.get("ticker") or "").strip().upper()
            raw_cc = str(data.get("classCode") or "").strip().upper()
            if not raw_cc and ticker and self.adapter is not None and hasattr(self.adapter, "_ticker_class_cache"):
                raw_cc = str(self.adapter._ticker_class_cache.get(ticker) or "").strip().upper()
            class_code = raw_cc or "TQBR"
            if not ticker:
                return None, ""
            tf_str = _norm_bcs_tf(data.get("timeFrame") or "M1")
            candle = self.candle_cls(
                ticker=ticker,
                class_code=class_code,
                interval=BCS_TF_MINUTES.get(tf_str, 1),
                open=float(data.get("open", 0) or 0),
                high=float(data.get("high", 0) or 0),
                low=float(data.get("low", 0) or 0),
                close=float(data.get("close", 0) or 0),
                volume=int(float(data.get("volume", 0) or 0)),
                timestamp=ts,
                datetime_start=ts,
            )
            return candle, tf_str
        except Exception as e:
            log.debug(f"[{self.client_id}] ошибка разбора CandleStick БКС: {e}")
            return None, ""

    @staticmethod
    def _extract_quote_margin(data: Dict[str, Any]) -> Tuple[float, float]:
        """Извлекает buyDepo/sellDepo (или альтернативные поля ГО) из верхнего уровня и вложенного data/quote."""
        sources: List[Dict[str, Any]] = [data]
        for nested_key in ("data", "quote", "payload"):
            nested = data.get(nested_key)
            if isinstance(nested, dict):
                sources.append(nested)

        def _pick(keys: Tuple[str, ...]) -> float:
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

        buy_depo = _pick(("buyDepo", "buy_depo", "initialMarginOnBuy", "initial_margin_buy", "buyMargin", "initialMargin", "depo"))
        sell_depo = _pick(("sellDepo", "sell_depo", "initialMarginOnSell", "initial_margin_sell", "sellMargin", "initialMargin", "depo"))
        return buy_depo, sell_depo

    def _handle_frame(self, frame: str) -> None:
        try:
            data = json.loads(frame)
        except Exception:
            return
        if not isinstance(data, dict):
            return
        self._frames_received += 1
        resp_type = data.get("responseType")

        # Ошибки подписки/протокола логируем ДО ветвления по responseType,
        # иначе ошибки в Quotes/OrderBook/CandleStick терялись молча.
        if data.get("errors"):
            bot_paths = self._bot_log_paths()
            for err in data.get("errors", []) or []:
                log.warning(
                    f"[{self.client_id}] БКС MarketData WS ошибка (responseType={resp_type}): {err}",
                    extra={"bot_log_paths": bot_paths},
                )

        if resp_type == "QuotesSuccess":
            if not self._quotes_success_logged:
                self._quotes_success_logged = True
                log.info(
                    f"[{self.client_id}] ✅ БКС подтвердил подписку Quotes (dataType=3): {data.get('instruments') or data.get('ticker') or 'OK'}",
                    extra={"bot_log_paths": self._bot_log_paths()},
                )
            return

        if resp_type == "Quotes":
            nested_data = data.get("data") if isinstance(data.get("data"), dict) else {}
            ticker = str(data.get("ticker") or nested_data.get("ticker") or "").strip().upper()
            raw_cc = str(data.get("classCode") or nested_data.get("classCode") or "").strip().upper()
            if not raw_cc and ticker and self.adapter is not None and hasattr(self.adapter, "_ticker_class_cache"):
                raw_cc = str(self.adapter._ticker_class_cache.get(ticker) or "").strip().upper()
            class_code = raw_cc or "SPBFUT"
            if not ticker:
                return
            qkey = (ticker, class_code)
            buy_depo, sell_depo = self._extract_quote_margin(data)
            if buy_depo > 0 or sell_depo > 0:
                if self.adapter is not None and hasattr(self.adapter, "update_broker_margin"):
                    try:
                        self.adapter.update_broker_margin(
                            ticker,
                            buy_depo=buy_depo if buy_depo > 0 else None,
                            sell_depo=sell_depo if sell_depo > 0 else None,
                            source="bcs_quotes_ws",
                        )
                    except Exception:
                        pass
                if ticker not in self._quotes_margin_logged:
                    self._quotes_margin_logged.add(ticker)
                    log.info(
                        f"🛡️ [{self.client_id}] БКС Quotes WS (dataType=3) получил ГО для {ticker} ({class_code}): "
                        f"buyDepo={buy_depo:,.2f} ₽, sellDepo={sell_depo:,.2f} ₽",
                        extra={"bot_log_paths": self._bot_log_paths()},
                    )
            elif _is_futures_cc(class_code):
                now_ts = time.time()
                last_diag = self._quotes_diag_logged.get(ticker, 0.0)
                if now_ts - last_diag >= 300.0:
                    self._quotes_diag_logged[ticker] = now_ts
                    keys_list = sorted(str(k) for k in data.keys())
                    log.warning(
                        f"⚠️ [{self.client_id}] БКС Quotes WS для {ticker} ({class_code}) пришёл без buyDepo/sellDepo "
                        f"(keys={keys_list}, buyDepo={data.get('buyDepo')!r}, sellDepo={data.get('sellDepo')!r})",
                        extra={"bot_log_paths": self._bot_log_paths()},
                    )
            with self._lock:
                self._last_quotes[qkey] = data
                regs = list(self._quotes_subs.get(qkey, ()))
                if not regs:
                    # Если биржа прислала RFUD вместо SPBFUT (или наоборот), найдём подписчиков по тикеру
                    for (rt, _rcc), rset in self._quotes_subs.items():
                        if rt == ticker:
                            regs.extend(rset)
            for reg in regs:
                q_cb = getattr(reg.proxy, "on_quotes_update", None)
                if callable(q_cb):
                    self._submit(reg.proxy, q_cb, (data,), ticker, droppable=True)
            return

        if resp_type == "OrderBook":
            ticker = str(data.get("ticker") or "").strip().upper()
            raw_cc = str(data.get("classCode") or "").strip().upper()
            if not raw_cc and ticker and self.adapter is not None and hasattr(self.adapter, "_ticker_class_cache"):
                raw_cc = str(self.adapter._ticker_class_cache.get(ticker) or "").strip().upper()
            class_code = raw_cc or "TQBR"
            if not ticker:
                return
            okey = (ticker, class_code)
            with self._lock:
                self._last_orderbooks[okey] = data
                regs = list(self._ob_subs.get(okey, ()))
            for reg in regs:
                if reg.orderbook and reg.proxy.on_orderbook_update:
                    self._submit(reg.proxy, reg.proxy.on_orderbook_update, (data,), ticker, droppable=True)
            return

        if resp_type == "CandleStick":
            candle, msg_tf = self._parse_candle(data)
            if candle is None:
                return
            ckey = (candle.ticker, candle.class_code, msg_tf)
            with self._lock:
                prev = self.last_candles.get(ckey)
                changed = _candle_changed(prev, candle)
                self.last_candles[ckey] = candle
                regs = list(self._candle_subs.get(ckey, ()))
            if not changed:
                return

            if candle.close > 0:
                self.last[candle.ticker] = (candle.close, time.time())
                if self.adapter is not None and hasattr(self.adapter, "update_cached_stream_price"):
                    try:
                        self.adapter.update_cached_stream_price(candle.close, ticker=candle.ticker)
                    except Exception:
                        pass

            for reg in regs:
                if reg.candles and msg_tf == reg.timeframe and reg.proxy.on_candle_update:
                    self._submit(reg.proxy, reg.proxy.on_candle_update, (candle,), candle.ticker, droppable=False)
                if reg.price and candle.close > 0 and reg.proxy.on_price_update:
                    self._submit(reg.proxy, reg.proxy.on_price_update, (candle.close,), candle.ticker, droppable=True)
            return


class BcsTradingStreamsHub:
    """
    Общие торговые WebSocket-потоки одного счёта БКС (Portfolio, Orders, Execution).
    Вместо 3 * N соединений при N роботах MABot держит ровно 3 соединения на брокерский счёт
    и рассылает входящие JSON-фреймы всем активным роботам этого счёта через Dispatcher.
    """

    RECONNECT_DELAY = 5.0

    def __init__(
        self,
        client_id: str,
        token_provider: Callable[[], Optional[str]],
        adapter: Optional[Any],
        dispatcher: Dispatcher,
    ):
        self.client_id = client_id
        self.token_provider = token_provider
        self.adapter = adapter
        self.dispatcher = dispatcher

        self._lock = threading.RLock()
        self._proxies: Set[Any] = set()

        self._is_running = False
        self.portfolio_connected = False
        self.orders_connected = False
        self.execution_connected = False
        self.marginal_connected = False
        self.limits_connected = False
        self._last_portfolio_message: Optional[str] = None
        self._last_portfolio_ts: float = 0.0

        self._portfolio_ws: Optional[Any] = None
        self._orders_ws: Optional[Any] = None
        self._execution_ws: Optional[Any] = None
        self._marginal_ws: Optional[Any] = None
        self._limits_ws: Optional[Any] = None
        self._futures_streams_started = False
        self._marginal_diag_logged: float = 0.0
        self._threads: List[threading.Thread] = []

    def _bot_log_paths(self) -> List[str]:
        with self._lock:
            proxies = list(self._proxies)
        out: List[str] = []
        for p in proxies:
            lp = getattr(p, "bot_log_path", None)
            if lp and str(lp) not in out:
                out.append(str(lp))
        return out

    def _get_token(self) -> Optional[str]:
        try:
            if self.adapter is not None and hasattr(self.adapter, "get_valid_token"):
                return self.adapter.get_valid_token()
            if callable(self.token_provider):
                return self.token_provider()
        except Exception as e:
            log.warning(
                f"[{self.client_id}] ошибка получения access_token для торговых WS БКС: {e}",
                extra={"bot_log_paths": self._bot_log_paths()},
            )
        return None

    def _ensure_started(self) -> None:
        if self._is_running:
            return
        self._is_running = True
        specs = (
            ("Portfolio", self._portfolio_loop),
            ("Orders", self._orders_loop),
            ("Execution", self._execution_loop),
        )
        self._threads = []
        for label, fn in specs:
            t = threading.Thread(
                target=fn,
                name=f"BcsHub-{label}-{self.client_id[:16]}",
                daemon=True,
            )
            t.start()
            self._threads.append(t)
        log.info(f"[{self.client_id}] запущены общие торговые WebSocket БКС (Portfolio, Orders, Execution)")

    def _ensure_futures_streams_started(self) -> None:
        if self._futures_streams_started or not self._is_running:
            return
        self._futures_streams_started = True
        for label, fn in (
            ("Marginal", self._marginal_loop),
            ("Limits", self._limits_loop),
        ):
            t = threading.Thread(
                target=fn,
                name=f"BcsHub-{label}-{self.client_id[:16]}",
                daemon=True,
            )
            t.start()
            self._threads.append(t)
        log.info(f"[{self.client_id}] запущены общие срочные WebSocket БКС (MarginalIndicators, Limits)")

    def register(self, proxy: Any) -> None:
        cached_msg: Optional[str] = None
        bot_cc = getattr(getattr(proxy, "bot", None), "class_code", "")
        is_fut_bot = _is_futures_cc(bot_cc) or str(getattr(getattr(proxy, "bot", None), "bot_type", "")).lower() == "futures"
        with self._lock:
            self._proxies.add(proxy)
            p_conn = self.portfolio_connected
            o_conn = self.orders_connected
            e_conn = self.execution_connected
            if p_conn and self._last_portfolio_message and (time.time() - self._last_portfolio_ts) <= 300.0:
                cached_msg = self._last_portfolio_message
            self._ensure_started()
            if is_fut_bot:
                self._ensure_futures_streams_started()

        # Синхронизируем статусы и сразу прогреваем нового робота последним снимком портфеля
        bot = proxy.bot
        bot.orders_stream_connected = o_conn
        bot.execution_stream_connected = e_conn
        if p_conn:
            self._submit(proxy, bot._on_ws_open, (None,), droppable=False)
            if cached_msg:
                self._submit(proxy, bot._on_ws_message, (None, cached_msg), droppable=False)

    def unregister(self, proxy: Any) -> bool:
        with self._lock:
            self._proxies.discard(proxy)
            return len(self._proxies) == 0

    def stop(self) -> None:
        self._is_running = False
        self._futures_streams_started = False
        self.portfolio_connected = False
        self.orders_connected = False
        self.execution_connected = False
        self.marginal_connected = False
        self.limits_connected = False
        for ws in (self._portfolio_ws, self._orders_ws, self._execution_ws, self._marginal_ws, self._limits_ws):
            if ws is not None:
                try:
                    ws.close()
                except Exception:
                    pass
        self._portfolio_ws = None
        self._orders_ws = None
        self._execution_ws = None
        self._marginal_ws = None
        self._limits_ws = None
        for t in list(self._threads):
            if t.is_alive() and t is not threading.current_thread():
                t.join(timeout=2.0)
        self._threads.clear()
        log.info(f"[{self.client_id}] общие торговые WebSocket БКС остановлены")

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            robots = len(self._proxies)
        return {
            "client": self.client_id,
            "robots": robots,
            "portfolio_connected": self.portfolio_connected,
            "orders_connected": self.orders_connected,
            "execution_connected": self.execution_connected,
        }

    def _submit(self, proxy: Any, fn: Callable, args: tuple, droppable: bool) -> None:
        self.dispatcher.submit(
            proxy.key,
            proxy.label,
            proxy.client,
            fn,
            args,
            proxy.ticker,
            droppable=droppable,
            bot_id=proxy.bot_id,
            user_id=proxy.user_id,
            bot_log_path=proxy.bot_log_path,
        )

    def _broadcast_portfolio_open(self) -> None:
        with self._lock:
            proxies = list(self._proxies)
        for p in proxies:
            self._submit(p, p.bot._on_ws_open, (None,), droppable=False)

    def _broadcast_portfolio_close(self, code: Any, msg: Any) -> None:
        with self._lock:
            proxies = list(self._proxies)
        for p in proxies:
            self._submit(p, p.bot._on_ws_close, (None, code, msg), droppable=False)

    def _broadcast_portfolio_message(self, message: str) -> None:
        with self._lock:
            self._last_portfolio_message = message
            self._last_portfolio_ts = time.time()
            proxies = list(self._proxies)
        for p in proxies:
            self._submit(p, p.bot._on_ws_message, (None, message), droppable=True)

    def _broadcast_orders_status(self, connected: bool) -> None:
        self.orders_connected = connected
        with self._lock:
            proxies = list(self._proxies)
        for p in proxies:
            try:
                p.bot.orders_stream_connected = connected
            except Exception:
                pass

    def _broadcast_orders_message(self, message: str) -> None:
        with self._lock:
            proxies = list(self._proxies)
        for p in proxies:
            self._submit(p, p.bot._on_orders_message, (None, message), droppable=False)

    def _broadcast_execution_status(self, connected: bool) -> None:
        self.execution_connected = connected
        with self._lock:
            proxies = list(self._proxies)
        for p in proxies:
            try:
                p.bot.execution_stream_connected = connected
            except Exception:
                pass

    def _broadcast_execution_message(self, message: str) -> None:
        with self._lock:
            proxies = list(self._proxies)
        for p in proxies:
            self._submit(p, p.bot._on_execution_message, (None, message), droppable=False)

    def _portfolio_loop(self) -> None:
        if websocket is None:
            return
        while self._is_running:
            try:
                tok = self._get_token()
                if not tok:
                    time.sleep(self.RECONNECT_DELAY)
                    continue
                headers = {"Authorization": f"Bearer {tok}"}

                def _on_open(_w):
                    self.portfolio_connected = True
                    log.info(
                        f"[{self.client_id}] ✅ общий Portfolio WS БКС подключен",
                        extra={"bot_log_paths": self._bot_log_paths()},
                    )
                    self._broadcast_portfolio_open()

                def _on_msg(_w, message):
                    if isinstance(message, bytes):
                        message = message.decode("utf-8", errors="ignore")
                    self._broadcast_portfolio_message(message)

                def _on_err(_w, err):
                    self.portfolio_connected = False
                    log.debug(f"[{self.client_id}] Portfolio WS БКС ошибка: {err}")

                def _on_close(_w, code, msg):
                    self.portfolio_connected = False
                    self._broadcast_portfolio_close(code, msg)

                ws = websocket.WebSocketApp(
                    BCS_PORTFOLIO_WS_URL,
                    on_open=_on_open,
                    on_message=_on_msg,
                    on_error=_on_err,
                    on_close=_on_close,
                    header=headers,
                )
                self._portfolio_ws = ws
                ws.run_forever(ping_interval=30, ping_timeout=10)
            except Exception as e:
                log.warning(
                    f"[{self.client_id}] Portfolio WS БКС исключение: {e}",
                    extra={"bot_log_paths": self._bot_log_paths()},
                )
            finally:
                self.portfolio_connected = False
                self._portfolio_ws = None
            if self._is_running:
                time.sleep(self.RECONNECT_DELAY)

    def _orders_loop(self) -> None:
        if websocket is None:
            return
        url_idx = 0
        last_err_log = 0.0
        while self._is_running:
            opened_ok = False
            try:
                tok = self._get_token()
                if not tok:
                    time.sleep(self.RECONNECT_DELAY)
                    continue
                ws_url = BCS_ORDERS_WS_URLS[url_idx % len(BCS_ORDERS_WS_URLS)]
                headers = {"Authorization": f"Bearer {tok}"}

                def _on_open(_w):
                    nonlocal opened_ok
                    opened_ok = True
                    self._broadcast_orders_status(True)
                    log.info(
                        f"[{self.client_id}] ✅ общий Orders WS БКС подключен ({ws_url})",
                        extra={"bot_log_paths": self._bot_log_paths()},
                    )

                def _on_msg(_w, message):
                    if isinstance(message, bytes):
                        message = message.decode("utf-8", errors="ignore")
                    self._broadcast_orders_message(message)

                def _on_err(_w, err):
                    nonlocal last_err_log
                    self._broadcast_orders_status(False)
                    now = time.time()
                    if now - last_err_log >= 60.0:
                        last_err_log = now
                        log.warning(
                            f"[{self.client_id}] Orders WS БКС ошибка ({ws_url}): {err}",
                            extra={"bot_log_paths": self._bot_log_paths()},
                        )

                def _on_close(_w, _c, _m):
                    self._broadcast_orders_status(False)

                ws = websocket.WebSocketApp(
                    ws_url,
                    on_open=_on_open,
                    on_message=_on_msg,
                    on_error=_on_err,
                    on_close=_on_close,
                    header=headers,
                )
                self._orders_ws = ws
                ws.run_forever(ping_interval=30, ping_timeout=10)
            except Exception as e:
                now = time.time()
                if now - last_err_log >= 60.0:
                    last_err_log = now
                    log.warning(
                        f"[{self.client_id}] Orders WS БКС исключение: {e}",
                        extra={"bot_log_paths": self._bot_log_paths()},
                    )
            finally:
                self._broadcast_orders_status(False)
                self._orders_ws = None
            if not opened_ok:
                url_idx += 1
            if self._is_running:
                time.sleep(self.RECONNECT_DELAY)

    def _execution_loop(self) -> None:
        if websocket is None:
            return
        last_err_log = 0.0
        while self._is_running:
            try:
                tok = self._get_token()
                if not tok:
                    time.sleep(self.RECONNECT_DELAY)
                    continue
                headers = {"Authorization": f"Bearer {tok}"}

                def _on_open(_w):
                    self._broadcast_execution_status(True)
                    log.info(
                        f"[{self.client_id}] ✅ общий Execution WS БКС подключен",
                        extra={"bot_log_paths": self._bot_log_paths()},
                    )

                def _on_msg(_w, message):
                    if isinstance(message, bytes):
                        message = message.decode("utf-8", errors="ignore")
                    self._broadcast_execution_message(message)

                def _on_err(_w, err):
                    nonlocal last_err_log
                    self._broadcast_execution_status(False)
                    now = time.time()
                    if now - last_err_log >= 60.0:
                        last_err_log = now
                        log.warning(
                            f"[{self.client_id}] Execution WS БКС ошибка: {err}",
                            extra={"bot_log_paths": self._bot_log_paths()},
                        )

                def _on_close(_w, _c, _m):
                    self._broadcast_execution_status(False)

                ws = websocket.WebSocketApp(
                    BCS_EXECUTION_WS_URL,
                    on_open=_on_open,
                    on_message=_on_msg,
                    on_error=_on_err,
                    on_close=_on_close,
                    header=headers,
                )
                self._execution_ws = ws
                ws.run_forever(ping_interval=30, ping_timeout=10)
            except Exception as e:
                now = time.time()
                if now - last_err_log >= 60.0:
                    last_err_log = now
                    log.warning(
                        f"[{self.client_id}] Execution WS БКС исключение: {e}",
                        extra={"bot_log_paths": self._bot_log_paths()},
                    )
            finally:
                self._broadcast_execution_status(False)
                self._execution_ws = None
            if self._is_running:
                time.sleep(self.RECONNECT_DELAY)

    def _handle_marginal_indicators_message(self, message: str) -> None:
        """
        Разбирает WS-фрейм marginal-indicators БКС:
        извлекает `futuresParameters.futuresPortfolio[].futuresCollateral` и калибрует
        фактическое брокерское ГО на 1 контракт при открытой позиции.
        """
        try:
            data = json.loads(message)
        except Exception:
            return
        if not isinstance(data, dict):
            return
        fp = data.get("futuresParameters") or {}
        if not isinstance(fp, dict):
            return
        items = fp.get("futuresPortfolio") or []
        if not items:
            now_ts = time.time()
            if now_ts - float(getattr(self, "_marginal_diag_logged", 0.0) or 0.0) >= 300.0:
                self._marginal_diag_logged = now_ts
                log.info(
                    f"[{self.client_id}] ℹ️ MarginalIndicators WS БКС: получен фрейм "
                    f"(keys={sorted(str(k) for k in data.keys())}, futuresPortfolio=0)",
                    extra={"bot_log_paths": self._bot_log_paths()},
                )
            return
        with self._lock:
            proxies = list(self._proxies)
        for item in items:
            if not isinstance(item, dict):
                continue
            ticker = str(item.get("ticker") or item.get("symbol") or "").strip().upper()
            if not ticker:
                continue
            try:
                collateral = float(item.get("futuresCollateral") or 0.0)
            except (TypeError, ValueError):
                collateral = 0.0
            if collateral <= 0:
                continue
            qty = 0.0
            try:
                qty = abs(float(item.get("quantity") or item.get("balance") or 0.0))
            except (TypeError, ValueError):
                qty = 0.0
            if qty <= 0:
                for p in proxies:
                    if str(getattr(p, "ticker", "")).upper() == ticker:
                        b = getattr(p, "bot", None)
                        if b is not None:
                            q_cand = abs(float(getattr(b, "current_quantity", 0.0) or 0.0)) or abs(float(getattr(b, "short_quantity", 0.0) or 0.0))
                            if q_cand > 0:
                                qty = q_cand
                                break
            if qty <= 0:
                continue
            per_contract = round(collateral / qty, 2)
            if per_contract <= 0:
                continue
            if self.adapter is not None and hasattr(self.adapter, "update_broker_margin"):
                try:
                    self.adapter.update_broker_margin(
                        ticker,
                        buy_depo=per_contract,
                        sell_depo=per_contract,
                        source="bcs_marginal_ws",
                    )
                except Exception:
                    pass
            for p in proxies:
                if str(getattr(p, "ticker", "")).upper() == ticker:
                    cb = getattr(getattr(p, "bot", None), "_on_quotes_margin_update", None)
                    if callable(cb):
                        self._submit(p, cb, (per_contract, per_contract, "bcs_marginal_ws"), droppable=True)

    def _marginal_loop(self) -> None:
        if websocket is None:
            return
        last_err_log = 0.0
        while self._is_running:
            try:
                tok = self._get_token()
                if not tok:
                    time.sleep(self.RECONNECT_DELAY)
                    continue
                headers = {"Authorization": f"Bearer {tok}"}

                def _on_open(_w):
                    self.marginal_connected = True
                    log.info(
                        f"[{self.client_id}] ✅ общий MarginalIndicators WS БКС подключен",
                        extra={"bot_log_paths": self._bot_log_paths()},
                    )

                def _on_msg(_w, message):
                    if isinstance(message, bytes):
                        message = message.decode("utf-8", errors="ignore")
                    self._handle_marginal_indicators_message(message)

                def _on_err(_w, err):
                    nonlocal last_err_log
                    self.marginal_connected = False
                    now = time.time()
                    if now - last_err_log >= 120.0:
                        last_err_log = now
                        log.warning(
                            f"[{self.client_id}] MarginalIndicators WS БКС ошибка: {err}",
                            extra={"bot_log_paths": self._bot_log_paths()},
                        )

                def _on_close(_w, _c, _m):
                    self.marginal_connected = False

                ws = websocket.WebSocketApp(
                    BCS_MARGINAL_INDICATORS_WS_URL,
                    on_open=_on_open,
                    on_message=_on_msg,
                    on_error=_on_err,
                    on_close=_on_close,
                    header=headers,
                )
                self._marginal_ws = ws
                ws.run_forever(ping_interval=30, ping_timeout=10)
            except Exception as e:
                now = time.time()
                if now - last_err_log >= 120.0:
                    last_err_log = now
                    log.warning(
                        f"[{self.client_id}] MarginalIndicators WS БКС исключение: {e}",
                        extra={"bot_log_paths": self._bot_log_paths()},
                    )
            finally:
                self.marginal_connected = False
                self._marginal_ws = None
            if self._is_running:
                time.sleep(self.RECONNECT_DELAY)

    def _limits_loop(self) -> None:
        if websocket is None:
            return
        last_err_log = 0.0
        while self._is_running:
            try:
                tok = self._get_token()
                if not tok:
                    time.sleep(self.RECONNECT_DELAY)
                    continue
                headers = {"Authorization": f"Bearer {tok}"}

                def _on_open(_w):
                    self.limits_connected = True
                    log.info(
                        f"[{self.client_id}] ✅ общий Limits WS БКС подключен",
                        extra={"bot_log_paths": self._bot_log_paths()},
                    )

                def _on_msg(_w, message):
                    if isinstance(message, bytes):
                        message = message.decode("utf-8", errors="ignore")
                    try:
                        data = json.loads(message)
                        if self.adapter is not None and hasattr(self.adapter, "update_futures_limits"):
                            self.adapter.update_futures_limits(data)
                    except Exception:
                        pass

                def _on_err(_w, err):
                    nonlocal last_err_log
                    self.limits_connected = False
                    now = time.time()
                    if now - last_err_log >= 120.0:
                        last_err_log = now
                        log.warning(
                            f"[{self.client_id}] Limits WS БКС ошибка: {err}",
                            extra={"bot_log_paths": self._bot_log_paths()},
                        )

                def _on_close(_w, _c, _m):
                    self.limits_connected = False

                ws = websocket.WebSocketApp(
                    BCS_LIMITS_WS_URL,
                    on_open=_on_open,
                    on_message=_on_msg,
                    on_error=_on_err,
                    on_close=_on_close,
                    header=headers,
                )
                self._limits_ws = ws
                ws.run_forever(ping_interval=30, ping_timeout=10)
            except Exception as e:
                now = time.time()
                if now - last_err_log >= 120.0:
                    last_err_log = now
                    log.warning(
                        f"[{self.client_id}] Limits WS БКС исключение: {e}",
                        extra={"bot_log_paths": self._bot_log_paths()},
                    )
            finally:
                self.limits_connected = False
                self._limits_ws = None
            if self._is_running:
                time.sleep(self.RECONNECT_DELAY)


class BcsTradingBotProxy:
    """Прокси-регистрация экземпляра HostedMABot в общих торговых WS и OrderBook БКС."""

    def __init__(self, registry: "BcsHubRegistry", client: Any, bot: Any):
        self.registry = registry
        self.client = client
        self.bot = bot
        self.label = getattr(CTX, "label", None) or str(client.id)
        self.bot_id = getattr(CTX, "bot_id", None) or getattr(bot, "bot_id", None)
        self.user_id = getattr(CTX, "user_id", None) or getattr(bot, "user_id", None)
        self.bot_log_path = getattr(CTX, "bot_log_path", None)
        self.ticker = str(getattr(bot, "ticker", "") or "").strip().upper()
        self.key = f"{self.label}#bcs-trd-{id(self)}"
        self._trading_attached = False
        self._ob_attached = False
        self._md_hub: Optional[BcsMarketDataHub] = None

        # Совместимость с интерфейсом BcsMarketDataHub для orderbook и quotes (ГО)
        self.on_candle_update = None
        self.on_price_update = None
        self.on_orderbook_update = self._on_orderbook
        self.on_quotes_update = self._on_quotes

        owned = getattr(CTX, "proxies", None)
        if isinstance(owned, list):
            owned.append(self)

    def _on_orderbook(self, data: Dict[str, Any]) -> None:
        self.bot.orderbook_ws_connected = True
        self.bot.order_book_subscribed = True
        self.bot._process_orderbook_data(data)

    def _on_quotes(self, data: Dict[str, Any]) -> None:
        cb = getattr(self.bot, "_on_quotes_update", None)
        if callable(cb):
            cb(data)

    def attach_trading(self) -> None:
        if self._trading_attached:
            return
        self._trading_attached = True
        hub = self.registry.get_or_create_trading_hub(self.client, getattr(self.bot, "adapter", None))
        hub.register(self)

    def attach_orderbook(self) -> None:
        if self._ob_attached:
            return
        ticker = str(getattr(self.bot, "ticker", "") or "").strip().upper()
        if not ticker:
            # В BCSBaseBot.__init__ тикер ещё None — не фиксируем _ob_attached=True,
            # чтобы повторный вызов из MABot.__init__ (после назначения self.ticker) успешно подключил стакан и Quotes (ГО).
            return
        class_code = str(getattr(self.bot, "class_code", "TQBR") or "TQBR").strip().upper()
        depth = int(getattr(self.bot, "order_book_depth", 20) or 20)
        self.ticker = ticker
        self._ob_attached = True
        md_hub = self.registry.get_or_create_md_hub(self.client, getattr(self.bot, "adapter", None))
        self._md_hub = md_hub
        if md_hub.adapter is not None and hasattr(md_hub.adapter, "_ticker_class_cache") and class_code:
            md_hub.adapter._ticker_class_cache[ticker] = class_code
        md_hub.register(
            BcsMdRegistration(
                proxy=self,
                ticker=ticker,
                class_code=class_code,
                timeframe="M1",
                candles=False,
                price=False,
                orderbook=True,
                orderbook_depth=depth,
                quotes=_is_futures_cc(class_code),
            )
        )
        self.bot.orderbook_ws_connected = md_hub.is_connected or True
        self.bot.order_book_subscribed = True

    def stop(self) -> None:
        if self._trading_attached:
            self._trading_attached = False
            self.registry.release_trading_proxy(str(self.client.id), self)
        if self._ob_attached:
            self._ob_attached = False
            self.registry.release_md_proxy(str(self.client.id), self)
            self._md_hub = None


class BcsHubRegistry:
    """Реестр общих MarketData и Trading WebSocket-хабов БКС по счетам клиентов внутри шарда."""

    def __init__(
        self,
        real_candle_cls: Any,
        real_longbot_ws_cls: Optional[Any] = None,
        dispatcher: Optional[Dispatcher] = None,
        candle_cls: Any = Candle,
        dispatch_workers: int = 4,
        dispatch_max_queue: int = 20000,
    ):
        self.real_candle_cls = real_candle_cls
        self.real_longbot_ws_cls = real_longbot_ws_cls
        self.candle_cls = candle_cls
        self._owns_dispatcher = dispatcher is None
        self.dispatcher = dispatcher if dispatcher is not None else Dispatcher(
            workers=dispatch_workers,
            max_queue=dispatch_max_queue,
        )
        self.enabled = True
        self._lock = threading.RLock()
        self.md_hubs: Dict[str, BcsMarketDataHub] = {}
        self.trading_hubs: Dict[str, BcsTradingStreamsHub] = {}

    def _resolve_adapter_and_provider(self, client: Any, adapter: Optional[Any]) -> Tuple[Optional[Any], Callable[[], Optional[str]]]:
        shared = client.shared_adapter() if hasattr(client, "shared_adapter") else adapter
        eff_adapter = shared or adapter
        provider = getattr(eff_adapter, "get_valid_token", None) if eff_adapter is not None else None
        if not callable(provider):
            provider = lambda: None
        return eff_adapter, provider

    def get_or_create_md_hub(self, client: Any, adapter: Optional[Any] = None) -> BcsMarketDataHub:
        cid = str(client.id)
        with self._lock:
            hub = self.md_hubs.get(cid)
            if hub is None:
                eff_adapter, provider = self._resolve_adapter_and_provider(client, adapter)
                hub = BcsMarketDataHub(
                    client_id=cid,
                    token_provider=provider,
                    adapter=eff_adapter,
                    dispatcher=self.dispatcher,
                    candle_cls=self.candle_cls,
                )
                self.md_hubs[cid] = hub
            return hub

    def get_md_hub(self, client_id: str) -> Optional[BcsMarketDataHub]:
        with self._lock:
            return self.md_hubs.get(client_id)

    def release_md_proxy(self, client_id: str, proxy: Any) -> Optional[BcsMarketDataHub]:
        hub_to_stop = None
        remaining_hub = None
        with self._lock:
            hub = self.md_hubs.get(client_id)
            if hub is not None:
                if hub.unregister(proxy):
                    hub_to_stop = self.md_hubs.pop(client_id, None)
                else:
                    remaining_hub = hub
        if hub_to_stop is not None:
            log.info(f"[{client_id}] все подписки котировок БКС клиента остановлены — закрытие Market Data WS")
            hub_to_stop.stop()
        return remaining_hub

    def get_or_create_trading_hub(self, client: Any, adapter: Optional[Any] = None) -> BcsTradingStreamsHub:
        cid = str(client.id)
        with self._lock:
            hub = self.trading_hubs.get(cid)
            if hub is None:
                eff_adapter, provider = self._resolve_adapter_and_provider(client, adapter)
                hub = BcsTradingStreamsHub(
                    client_id=cid,
                    token_provider=provider,
                    adapter=eff_adapter,
                    dispatcher=self.dispatcher,
                )
                self.trading_hubs[cid] = hub
            return hub

    def get_trading_hub(self, client_id: str) -> Optional[BcsTradingStreamsHub]:
        with self._lock:
            return self.trading_hubs.get(client_id)

    def release_trading_proxy(self, client_id: str, proxy: Any) -> None:
        hub_to_stop = None
        with self._lock:
            hub = self.trading_hubs.get(client_id)
            if hub is not None and hub.unregister(proxy):
                hub_to_stop = self.trading_hubs.pop(client_id, None)
        if hub_to_stop is not None:
            log.info(f"[{client_id}] все торговые роботы БКС клиента остановлены — закрытие Portfolio/Orders/Execution WS")
            hub_to_stop.stop()

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            mds = list(self.md_hubs.values())
            trds = list(self.trading_hubs.values())
        return {
            "market_data_clients": len(mds),
            "market_data_connected": sum(1 for h in mds if h.is_connected),
            "candle_subscriptions": sum(h.candle_subscription_count for h in mds),
            "orderbook_subscriptions": sum(h.orderbook_subscription_count for h in mds),
            "trading_clients": len(trds),
            "portfolio_connected": sum(1 for h in trds if h.portfolio_connected),
            "orders_connected": sum(1 for h in trds if h.orders_connected),
            "execution_connected": sum(1 for h in trds if h.execution_connected),
            "market_data_hubs": [h.stats() for h in mds],
            "trading_hubs": [h.stats() for h in trds],
        }

    def stop(self) -> None:
        self.enabled = False
        with self._lock:
            mds = list(self.md_hubs.values())
            trds = list(self.trading_hubs.values())
            self.md_hubs.clear()
            self.trading_hubs.clear()
        for h in mds:
            h.stop()
        for h in trds:
            h.stop()
        if self._owns_dispatcher:
            self.dispatcher.stop()


def make_bcs_candle_proxy_class(registry: BcsHubRegistry):
    real_cls = registry.real_candle_cls

    class BcsLastCandleProxy:
        """Прозрачная замена trading_bot.candle_subscriber.LastCandleSubscriber внутри шарда."""

        def __new__(cls, *args, **kwargs):
            if getattr(CTX, "client", None) is None or not registry.enabled:
                return real_cls(*args, **kwargs)
            return object.__new__(cls)

        def __init__(
            self,
            refresh_token: str = "",
            on_candle_update: Optional[Callable] = None,
            on_price_update: Optional[Callable] = None,
            on_orderbook_update: Optional[Callable] = None,
            on_quotes_update: Optional[Callable] = None,
            **_ignored,
        ):
            self.client = CTX.client
            self.label = getattr(CTX, "label", None) or self.client.id
            self.bot_id = getattr(CTX, "bot_id", None)
            self.user_id = getattr(CTX, "user_id", None)
            self.bot_log_path = getattr(CTX, "bot_log_path", None)
            self.key = f"{self.label}#{id(self)}"
            self.refresh_token = refresh_token
            self.on_candle_update = on_candle_update
            self.on_price_update = on_price_update
            self.on_orderbook_update = on_orderbook_update
            self.on_quotes_update = on_quotes_update
            self._subscriptions: List[Dict[str, str]] = []
            self._timeframe = "M1"
            self._is_running = False
            self._hub: Optional[BcsMarketDataHub] = None

            owned = getattr(CTX, "proxies", None)
            if isinstance(owned, list):
                owned.append(self)

        def start(self, instruments: List[Dict[str, str]], time_frame: str = "M1") -> None:
            if self._is_running:
                return
            self._is_running = True
            self._subscriptions = list(instruments or [])
            self._timeframe = _norm_bcs_tf(time_frame)
            hub = registry.get_or_create_md_hub(self.client)
            self._hub = hub
            for inst in self._subscriptions:
                ticker = str(inst.get("ticker") or "").strip().upper()
                explicit_cc = str(inst.get("classCode") or "").strip().upper()
                if not explicit_cc and ticker and hub.adapter is not None and hasattr(hub.adapter, "_ticker_class_cache"):
                    explicit_cc = str(hub.adapter._ticker_class_cache.get(ticker) or "").strip().upper()
                class_code = explicit_cc or "TQBR"
                if explicit_cc and ticker and hub.adapter is not None and hasattr(hub.adapter, "_ticker_class_cache"):
                    hub.adapter._ticker_class_cache[ticker] = explicit_cc
                if not ticker:
                    continue
                hub.register(
                    BcsMdRegistration(
                        proxy=self,
                        ticker=ticker,
                        class_code=class_code,
                        timeframe=self._timeframe,
                        candles=bool(self.on_candle_update),
                        price=bool(self.on_price_update),
                        orderbook=bool(self.on_orderbook_update),
                        orderbook_depth=20,
                        extra_m1_price=(self._timeframe != "M1" and bool(self.on_price_update)),
                        quotes=bool(self.on_quotes_update) or _is_futures_cc(class_code),
                    )
                )
            log.info(f"подключён к общему Market Data WS БКС: {self._subscriptions} (ТФ: {self._timeframe})")

        def stop(self) -> None:
            if not self._is_running:
                return
            self._is_running = False
            registry.release_md_proxy(self.client.id, self)
            self._hub = None

        @property
        def is_connected(self) -> bool:
            hub = self._hub or registry.get_md_hub(self.client.id)
            return bool(self._is_running and hub is not None and hub.is_connected)

        @property
        def last_reconnect_ts(self) -> float:
            hub = self._hub or registry.get_md_hub(self.client.id)
            return float(hub.last_reconnect_ts) if hub is not None else 0.0

        @property
        def last_candles(self) -> Dict[str, Any]:
            hub = self._hub or registry.get_md_hub(self.client.id)
            if hub is None:
                return {}
            out: Dict[str, Any] = {}
            with hub._lock:
                for (t, cc, tf), c in hub.last_candles.items():
                    out[f"{t}_{cc}_{tf}"] = c
            return out

        def get_candle(self, ticker: str, class_code: str = "TQBR") -> Optional[Any]:
            hub = self._hub or registry.get_md_hub(self.client.id)
            if hub is None:
                return None
            return hub.last_candles.get((ticker.strip().upper(), class_code.strip().upper(), self._timeframe))

        def get_candle_as_dict(self, ticker: str, class_code: str = "TQBR") -> Optional[Dict[str, Any]]:
            c = self.get_candle(ticker, class_code)
            return c.to_dict() if c is not None else None

        def get_all_candles(self) -> Dict[str, Any]:
            return self.last_candles

        def is_running(self) -> bool:
            return bool(self._is_running)

    return BcsLastCandleProxy


def make_bcs_longbot_ws_proxy_class(registry: BcsHubRegistry):
    real_cls = registry.real_longbot_ws_cls

    class BcsLongBotWsProxy:
        """Прозрачная замена martingale_v3.BcsMarketDataWsClient внутри шарда."""

        def __new__(cls, *args, **kwargs):
            if getattr(CTX, "client", None) is None or not registry.enabled or real_cls is None:
                if real_cls is not None:
                    return real_cls(*args, **kwargs)
            return object.__new__(cls)

        def __init__(
            self,
            token_provider: Any = None,
            ticker: str = "",
            class_code: str = "TQBR",
            on_price_update: Optional[Callable[[float], None]] = None,
            **_ignored,
        ):
            self.client = CTX.client
            self.label = getattr(CTX, "label", None) or self.client.id
            self.bot_id = getattr(CTX, "bot_id", None)
            self.user_id = getattr(CTX, "user_id", None)
            self.bot_log_path = getattr(CTX, "bot_log_path", None)
            self.key = f"{self.label}#{id(self)}"
            self.token_provider = token_provider
            self.ticker = (ticker or "").strip().upper()
            self.class_code = (class_code or "TQBR").strip().upper()
            self.on_price_update = on_price_update
            self.on_candle_update = None
            self.on_orderbook_update = None
            self.is_running = False
            self._hub: Optional[BcsMarketDataHub] = None

            owned = getattr(CTX, "proxies", None)
            if isinstance(owned, list):
                owned.append(self)

        def start(self) -> None:
            if self.is_running or not self.ticker:
                return
            self.is_running = True
            hub = registry.get_or_create_md_hub(self.client, adapter=self.token_provider)
            self._hub = hub
            if hub.adapter is not None and hasattr(hub.adapter, "_ticker_class_cache") and self.class_code:
                hub.adapter._ticker_class_cache[self.ticker] = self.class_code
            hub.register(
                BcsMdRegistration(
                    proxy=self,
                    ticker=self.ticker,
                    class_code=self.class_code,
                    timeframe="M1",
                    candles=False,
                    price=True,
                    orderbook=False,
                )
            )
            log.info(f"подключён к общему Market Data WS БКС (M1): {self.ticker} ({self.class_code})")

        def stop(self) -> None:
            if not self.is_running:
                return
            self.is_running = False
            registry.release_md_proxy(self.client.id, self)
            self._hub = None

        @property
        def is_connected(self) -> bool:
            hub = self._hub or registry.get_md_hub(self.client.id)
            return bool(self.is_running and hub is not None and hub.is_connected)

        @property
        def last_price(self) -> float:
            hub = self._hub or registry.get_md_hub(self.client.id)
            if hub is not None and self.ticker:
                rec = hub.last.get(self.ticker)
                if rec:
                    return rec[0]
            return 0.0

        @property
        def last_update_time(self) -> float:
            hub = self._hub or registry.get_md_hub(self.client.id)
            if hub is not None and self.ticker:
                rec = hub.last.get(self.ticker)
                if rec:
                    return rec[1]
            return 0.0

    return BcsLongBotWsProxy
