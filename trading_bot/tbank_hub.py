# -*- coding: utf-8 -*-
"""
tbank_hub — общие стримы Т-Банка (T-Invest API) для всех роботов шарда.

Возможности:
  * MarketDataHub — общий MarketDataStream на шард (автоматически открывает дополнительный
    стрим при достижении max_subscriptions_per_stream или ответе LIMIT_IS_EXCEEDED).
    Подписки добавляются и снимаются на лету без переподключения остальных роботов.
  * OrdersHub — один OrderStateStream на брокерский счёт клиента с раздачей событий всем
    роботам этого счёта и авто-закрытием при остановке последнего робота клиента.
  * Dispatcher — пул воркеров с привязкой робота к фиксированному потоку (сохраняет порядок
    событий, устанавливает thread-local контекст для логирования и уведомлений BOT_EVENT_CTX).
  * HubSubscriberProxy — прозрачная замена trading_bot.tinkoff_subscriber.TinkoffStreamSubscriber
    внутри потоков роботов шарда; вне контекста шарда возвращает оригинальный подписчик.
"""

from __future__ import annotations

import hashlib
import logging
import queue
import threading
import time
import zlib
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Iterator, List, Optional, Set, Tuple

try:
    from .common import BOT_EVENT_CTX
except ImportError:
    try:
        from common import BOT_EVENT_CTX
    except ImportError:
        BOT_EVENT_CTX = threading.local()

log = logging.getLogger("TBankHub")

# Потоковый контекст: текущий клиент, робот, bot_id, user_id, путь к bot.log и тикер события
CTX = threading.local()

TF_MINUTES = {"M1": 1, "M5": 5, "M15": 15, "M30": 30, "H1": 60, "H4": 240, "D": 1440, "W": 10080}
MIN_TF = {v: k for k, v in TF_MINUTES.items()}

_INTERVAL_NAME_MIN = {
    "SUBSCRIPTION_INTERVAL_ONE_MINUTE": 1,
    "SUBSCRIPTION_INTERVAL_2_MIN": 2,
    "SUBSCRIPTION_INTERVAL_3_MIN": 3,
    "SUBSCRIPTION_INTERVAL_FIVE_MINUTES": 5,
    "SUBSCRIPTION_INTERVAL_10_MIN": 10,
    "SUBSCRIPTION_INTERVAL_FIFTEEN_MINUTES": 15,
    "SUBSCRIPTION_INTERVAL_30_MIN": 30,
    "SUBSCRIPTION_INTERVAL_ONE_HOUR": 60,
    "SUBSCRIPTION_INTERVAL_2_HOUR": 120,
    "SUBSCRIPTION_INTERVAL_4_HOUR": 240,
    "SUBSCRIPTION_INTERVAL_ONE_DAY": 1440,
    "SUBSCRIPTION_INTERVAL_WEEK": 10080,
}
_INTERVAL_NUM_MIN = {1: 1, 2: 5, 3: 15, 4: 60, 5: 1440, 6: 2, 7: 3, 8: 10, 9: 30, 10: 120, 11: 240, 12: 10080}

SUBSCRIPTION_STATUS = {
    0: "SUBSCRIPTION_STATUS_UNSPECIFIED",
    1: "SUBSCRIPTION_STATUS_SUCCESS",
    2: "SUBSCRIPTION_STATUS_INSTRUMENT_NOT_FOUND",
    3: "SUBSCRIPTION_STATUS_SUBSCRIPTION_ACTION_IS_INVALID",
    4: "SUBSCRIPTION_STATUS_DEPTH_IS_INVALID",
    5: "SUBSCRIPTION_STATUS_INTERVAL_IS_INVALID",
    6: "SUBSCRIPTION_STATUS_LIMIT_IS_EXCEEDED",
    7: "SUBSCRIPTION_STATUS_INTERNAL_ERROR",
    8: "SUBSCRIPTION_STATUS_TOO_MANY_REQUESTS",
    9: "SUBSCRIPTION_STATUS_SUBSCRIPTION_NOT_FOUND",
    10: "SUBSCRIPTION_STATUS_SOURCE_IS_INVALID",
}
ST_SUCCESS = "SUBSCRIPTION_STATUS_SUCCESS"
ST_LIMIT = "SUBSCRIPTION_STATUS_LIMIT_IS_EXCEEDED"
ST_RETRY = {"SUBSCRIPTION_STATUS_TOO_MANY_REQUESTS", "SUBSCRIPTION_STATUS_INTERNAL_ERROR"}


def interval_to_minutes(raw: Any) -> Optional[int]:
    if raw is None or raw == "":
        return None
    if isinstance(raw, int):
        return _INTERVAL_NUM_MIN.get(raw)
    s = str(raw).strip().upper()
    if s.isdigit():
        return _INTERVAL_NUM_MIN.get(int(s))
    return _INTERVAL_NAME_MIN.get(s)


def norm_tf(tf: Any) -> str:
    s = str(tf or "M5").strip().upper()
    return s if s in TF_MINUTES else "M5"


def install_subscription_status_decoding(gmod: Any) -> bool:
    """
    Гарантирует разбор статусов подписок (поля 1, 2, 10) в tinkoff_grpc.
    Если модуль уже имеет нативную поддержку (_host_sub_status == True), возвращает True без патчинга.
    """
    if getattr(gmod, "_host_sub_status", False):
        return True
    needed = ("decode_market_data_stream_resp", "_parse_proto_fields", "_get_bytes", "_get_bytes_list", "_get_str", "_get_int32")
    if not all(hasattr(gmod, n) for n in needed):
        log.warning("tinkoff_grpc: нет ожидаемых функций кодека — статусы подписки разбираться не будут")
        return False

    orig = gmod.decode_market_data_stream_resp
    P, B, BL, S, I = gmod._parse_proto_fields, gmod._get_bytes, gmod._get_bytes_list, gmod._get_str, gmod._get_int32

    def st(x, n):
        return SUBSCRIPTION_STATUS.get(I(x, n, 0), f"SUBSCRIPTION_STATUS_{I(x, n, 0)}")

    def decode(buf: bytes) -> Dict[str, Any]:
        out = orig(buf)
        try:
            f = P(buf)
            b = B(f, 1)
            if b is not None and "subscribeCandlesResponse" not in out:
                sf = P(b)
                out["subscribeCandlesResponse"] = {
                    "trackingId": S(sf, 1),
                    "candlesSubscriptions": [
                        {
                            "figi": S(x, 1),
                            "interval": I(x, 2, 0),
                            "subscriptionStatus": st(x, 3),
                            "instrumentUid": S(x, 4),
                            "streamId": S(x, 6),
                            "subscriptionId": S(x, 7),
                            "ticker": S(x, 10),
                            "classCode": S(x, 11),
                        }
                        for x in map(P, BL(sf, 2))
                    ],
                }
            b = B(f, 2)
            if b is not None and "subscribeOrderBookResponse" not in out:
                sf = P(b)
                out["subscribeOrderBookResponse"] = {
                    "trackingId": S(sf, 1),
                    "orderBookSubscriptions": [
                        {
                            "figi": S(x, 1),
                            "depth": I(x, 2, 0),
                            "subscriptionStatus": st(x, 3),
                            "instrumentUid": S(x, 4),
                            "streamId": S(x, 5),
                            "subscriptionId": S(x, 6),
                            "ticker": S(x, 9),
                            "classCode": S(x, 10),
                        }
                        for x in map(P, BL(sf, 2))
                    ],
                }
            b = B(f, 10)
            if b is not None and "subscribeLastPriceResponse" not in out:
                sf = P(b)
                out["subscribeLastPriceResponse"] = {
                    "trackingId": S(sf, 1),
                    "lastPriceSubscriptions": [
                        {
                            "figi": S(x, 1),
                            "subscriptionStatus": st(x, 2),
                            "instrumentUid": S(x, 3),
                            "streamId": S(x, 4),
                            "subscriptionId": S(x, 5),
                            "ticker": S(x, 7),
                            "classCode": S(x, 8),
                        }
                        for x in map(P, BL(sf, 2))
                    ],
                }
        except Exception as e:
            log.debug(f"не удалось разобрать ответ на подписку: {e!r}")
        return out

    gmod.decode_market_data_stream_resp = decode
    gmod._host_sub_status = True
    return True


def install_per_ticker_price_cache(adapter: Any) -> None:
    """
    Гарантирует изоляцию кэша потоковой цены по тикеру для общего адаптера клиента.
    Если адаптер уже имеет нативный словарь _cached_stream_prices_by_ticker, просто
    активирует безопасный режим без monkey-patching.
    """
    if adapter is None:
        return
    if hasattr(adapter, "_cached_stream_prices_by_ticker") and hasattr(adapter, "get_cached_stream_price"):
        adapter._host_per_ticker_cache = True
        return
    if getattr(adapter, "_host_per_ticker_cache", False):
        return

    orig_get = adapter.get_ticker_price
    prices: Dict[str, Tuple[float, float]] = {}

    def update_cached_stream_price(price, ticker=None):
        t = (ticker or getattr(CTX, "ticker", None) or "").strip().upper()
        if not t or not price or price <= 0:
            return
        now = time.time()
        prices[t] = (float(price), now)
        adapter._cached_stream_price_time = now

    def get_ticker_price(ticker):
        rec = prices.get((ticker or "").strip().upper())
        if rec and time.time() - rec[1] <= 15.0:
            return rec[0]
        adapter._cached_stream_price = None
        return orig_get(ticker)

    adapter._cached_stream_price = None
    adapter.update_cached_stream_price = update_cached_stream_price
    adapter.get_ticker_price = get_ticker_price
    adapter._host_per_ticker_cache = True
    adapter._host_ticker_prices = prices


# ============================================================================
# Пул исполнителей колбэков (с сохранением порядка на робота и контекста логов)
# ============================================================================
class Dispatcher:
    def __init__(self, workers: int = 8, max_queue: int = 20000):
        self.max_queue = max(1000, int(max_queue))
        self.queues: List["queue.Queue[Optional[Tuple]]"] = [queue.Queue() for _ in range(max(1, int(workers)))]
        self.dropped = 0
        self.errors = 0
        self._threads: List[threading.Thread] = []
        for i, q in enumerate(self.queues):
            t = threading.Thread(target=self._worker, args=(q,), name=f"hub-dispatch-{i}", daemon=True)
            t.start()
            self._threads.append(t)

    def submit(
        self,
        key: str,
        label: str,
        client: Any,
        fn: Callable,
        args: tuple,
        ticker: str,
        droppable: bool,
        bot_id: Optional[str] = None,
        user_id: Optional[str] = None,
        bot_log_path: Optional[str] = None,
    ):
        q = self.queues[zlib.crc32(key.encode("utf-8")) % len(self.queues)]
        if droppable and q.qsize() > self.max_queue // 2:
            self.dropped += 1
            return
        q.put((fn, args, ticker, label, client, bot_id, user_id, bot_log_path))

    def _worker(self, q: "queue.Queue[Optional[Tuple]]"):
        while True:
            item = q.get()
            if item is None:
                return
            fn, args, ticker, label, client, bot_id, user_id, bot_log_path = item
            CTX.ticker = ticker
            CTX.label = label
            CTX.client = client
            CTX.bot_id = bot_id
            CTX.user_id = user_id
            CTX.bot_log_path = bot_log_path
            BOT_EVENT_CTX.bot_id = bot_id
            BOT_EVENT_CTX.user_id = user_id
            try:
                fn(*args)
            except Exception as e:
                self.errors += 1
                log.debug(f"[{label}] ошибка колбэка: {e!r}")
            finally:
                CTX.ticker = None
                CTX.label = None
                CTX.client = None
                CTX.bot_id = None
                CTX.user_id = None
                CTX.bot_log_path = None
                BOT_EVENT_CTX.bot_id = None
                BOT_EVENT_CTX.user_id = None

    def queue_sizes(self) -> List[int]:
        return [q.qsize() for q in self.queues]

    def stop(self):
        for q in self.queues:
            q.put(None)


# ============================================================================
# Регистрация робота в хабах
# ============================================================================
class Registration:
    __slots__ = ("proxy", "ticker", "tf", "tf_min", "candles", "price", "orderbook")

    def __init__(self, proxy, ticker: str, tf: str, candles: bool, price: bool, orderbook: bool):
        self.proxy = proxy
        self.ticker = ticker
        self.tf = tf
        self.tf_min = TF_MINUTES[tf]
        self.candles = candles
        self.price = price
        self.orderbook = orderbook

    def keys(self) -> List[Tuple]:
        ks: List[Tuple] = [("last", self.ticker)]
        if self.candles:
            ks.append(("candle", self.ticker, self.tf))
        if self.orderbook:
            ks.append(("ob", self.ticker))
        return ks


def build_stream_classes(real_cls: type, candle_cls: type):
    """Создаёт подклассы TinkoffStreamSubscriber для мультиплексирования gRPC/WS."""

    class HubMarketStream(real_cls):
        """MarketDataStream на много инструментов и таймфреймов с подпиской/отпиской на лету."""

        def __init__(self, hub: "MarketDataHub", idx: int, token: str, adapter: Any):
            super().__init__(token=token, adapter=None)
            self.adapter = adapter
            self.hub = hub
            self.idx = idx
            self._keys: Set[Tuple] = set()
            self._keys_lock = threading.Lock()
            self._req_queue: Optional["queue.Queue"] = None
            self.started = False
            self.full = False

        def add_keys(self, keys: List[Tuple]) -> None:
            with self._keys_lock:
                new = [k for k in keys if k not in self._keys]
                self._keys.update(new)
            if not new:
                return
            if not self.started:
                self.started = True
                self.start([], "M5")
                return
            self.send_keys(new, unsubscribe=False)

        def remove_keys(self, keys: List[Tuple], send_unsubscribe: bool = False) -> None:
            with self._keys_lock:
                removed = [k for k in keys if k in self._keys]
                for k in removed:
                    self._keys.discard(k)
                req_q = self._req_queue
            if send_unsubscribe and removed:
                msgs = self._messages_for(removed, action="SUBSCRIPTION_ACTION_UNSUBSCRIBE")
                self._enqueue_messages(msgs, req_q)

        def send_keys(self, keys: List[Tuple], unsubscribe: bool = False) -> None:
            with self._keys_lock:
                if not unsubscribe:
                    keys = [k for k in keys if k in self._keys]
                req_q = self._req_queue
            action = "SUBSCRIPTION_ACTION_UNSUBSCRIBE" if unsubscribe else "SUBSCRIPTION_ACTION_SUBSCRIBE"
            msgs = self._messages_for(keys, action=action) if keys else []
            self._enqueue_messages(msgs, req_q)

        def _enqueue_messages(self, msgs: List[Dict[str, Any]], req_q: Optional["queue.Queue"]) -> None:
            if not msgs:
                return
            try:
                if req_q is not None:
                    for m in msgs:
                        req_q.put(m)
                elif self._ws is not None and self.is_connected:
                    import json as _json
                    for m in msgs:
                        self._ws.send(_json.dumps(m))
            except Exception as e:
                log.warning(f"[md#{self.idx}] не удалось отправить подписки/отписки на лету ({e})")

        def subscription_count(self) -> int:
            with self._keys_lock:
                return len(self._keys)

        def _iid(self, ticker: str) -> Optional[str]:
            return self._resolve_instrument_id(ticker)

        def _messages_for(
            self,
            keys: List[Tuple],
            action: str = "SUBSCRIPTION_ACTION_SUBSCRIBE",
        ) -> List[Dict[str, Any]]:
            candles, last, ob = [], [], []
            for k in keys:
                iid = self._iid(k[1])
                if not iid:
                    if action == "SUBSCRIPTION_ACTION_SUBSCRIBE":
                        log.warning(f"[md#{self.idx}] не найден instrument_id для {k[1]}")
                    continue
                self.hub.remember_ids(k[1], iid, self)
                if k[0] == "candle":
                    candles.append({
                        "instrumentId": iid,
                        "interval": self.INTERVAL_MAP.get(k[2], "SUBSCRIPTION_INTERVAL_FIVE_MINUTES"),
                    })
                elif k[0] == "last":
                    last.append({"instrumentId": iid})
                elif k[0] == "ob":
                    ob.append({"instrumentId": iid, "depth": 20})
            msgs = []
            if candles:
                msgs.append({
                    "subscribeCandlesRequest": {
                        "subscriptionAction": action,
                        "instruments": candles,
                        "waitingClose": False,
                    }
                })
            if last:
                msgs.append({
                    "subscribeLastPriceRequest": {
                        "subscriptionAction": action,
                        "instruments": last,
                    }
                })
            if ob:
                msgs.append({
                    "subscribeOrderBookRequest": {
                        "subscriptionAction": action,
                        "instruments": ob,
                    }
                })
            return msgs

        def _build_subscription_messages(self) -> List[Dict[str, Any]]:
            with self._keys_lock:
                keys = list(self._keys)
            return self._messages_for(keys, action="SUBSCRIPTION_ACTION_SUBSCRIBE")

        def _run_grpc_stream(self) -> bool:
            if not self._use_grpc or not self._grpc_client:
                return False
            req_queue: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()
            with self._keys_lock:
                keys = list(self._keys)
                self._req_queue = req_queue
            sub_messages = self._messages_for(keys)
            if not sub_messages:
                self._req_queue = None
                return False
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
                response_stream = self._grpc_client.market_data_stream(_request_iterator())
                self._grpc_stream = response_stream
                self.is_connected = True
                self.transport_mode = "grpc"
                self.last_reconnect_ts = time.time()
                log.info(f"[md#{self.idx}] общий MarketDataStream подключён по gRPC, подписок: {self.subscription_count()}")
                for event_dict in response_stream:
                    if not self._is_running:
                        break
                    if event_dict:
                        self._handle_parsed_event(event_dict)
                return True
            except Exception as grpc_err:
                if self._is_running:
                    log.warning(f"[md#{self.idx}] разрыв gRPC MarketDataStream ({grpc_err}), переподключение...")
                    if self._grpc_client and hasattr(self._grpc_client, "reset_stream_channel"):
                        self._grpc_client.reset_stream_channel("market_data", switch_target=True)
                return False
            finally:
                self.is_connected = False
                self._grpc_stream = None
                self._req_queue = None

        def _ticker_of(self, d: Dict[str, Any]) -> str:
            raw = str(d.get("ticker") or "").strip().upper()
            if raw:
                return raw
            uid = str(d.get("instrumentUid") or "")
            figi = str(d.get("figi") or "")
            return (
                self._id_to_ticker.get(uid)
                or self._id_to_ticker.get(figi)
                or self.hub.id_to_ticker.get(uid)
                or self.hub.id_to_ticker.get(figi)
                or ""
            )

        def _handle_parsed_event(self, data: Dict[str, Any]):
            for resp_key, list_key, kind in (
                ("subscribeCandlesResponse", "candlesSubscriptions", "candle"),
                ("subscribeOrderBookResponse", "orderBookSubscriptions", "ob"),
                ("subscribeLastPriceResponse", "lastPriceSubscriptions", "last"),
            ):
                if resp_key in data:
                    subs = (data.get(resp_key) or {}).get(list_key) or []
                    self.hub.on_subscription_response(self, kind, subs)
                    return

            if "candle" in data:
                c = data["candle"] or {}
                ticker = self._ticker_of(c)
                if not ticker:
                    self.hub.unmatched += 1
                    return
                qf = self.hub.quotation_to_float
                o, h, l, cl = qf(c.get("open")), qf(c.get("high")), qf(c.get("low")), qf(c.get("close"))
                ts = c.get("time") or datetime.now(timezone.utc).isoformat()
                try:
                    dt = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
                except Exception:
                    dt = datetime.now(timezone.utc)
                minutes = interval_to_minutes(c.get("interval"))
                if cl > 0:
                    self.last_price = cl
                    self.last_update_time = time.time()
                ad_cls = ""
                if self.hub.adapter is not None and hasattr(self.hub.adapter, "_ticker_class_cache"):
                    ad_cls = str(getattr(self.hub.adapter, "_ticker_class_cache", {}).get(ticker) or "").strip().upper()
                self.hub.on_candle(
                    ticker,
                    minutes,
                    dict(
                        ticker=ticker,
                        class_code=str(c.get("classCode") or ad_cls or "TQBR"),
                        open=o,
                        high=h,
                        low=l,
                        close=cl,
                        volume=int(c.get("volume", 0) or 0),
                        timestamp=dt,
                        datetime_start=dt,
                    ),
                )
                return

            if "lastPrice" in data:
                lp = data["lastPrice"] or {}
                p = self.hub.quotation_to_float(lp.get("price"))
                ticker = self._ticker_of(lp)
                if p > 0 and ticker:
                    self.last_price = p
                    self.last_update_time = time.time()
                    self.hub.on_last(ticker, p)
                elif p > 0:
                    self.hub.unmatched += 1
                return

            if "orderbook" in data:
                ob = data["orderbook"]
                if isinstance(ob, dict):
                    ticker = self._ticker_of(ob)
                    if not ticker:
                        self.hub.unmatched += 1
                        return
                    ob = dict(ob)
                    ob["ticker"] = ticker
                    ad_cls = ""
                    if self.hub.adapter is not None and hasattr(self.hub.adapter, "_ticker_class_cache"):
                        ad_cls = str(getattr(self.hub.adapter, "_ticker_class_cache", {}).get(ticker) or "").strip().upper()
                    ob.setdefault("classCode", ad_cls or "TQBR")
                    self.hub.on_orderbook(ticker, ob)
                return

    class OrdersOnlyStream(real_cls):
        """Только OrderStateStream счёта (без MarketDataStream)."""

        def _stream_loop(self):
            while self._is_running:
                time.sleep(1.0)

    return HubMarketStream, OrdersOnlyStream


# ============================================================================
# Хаб рыночных данных (один на шард)
# ============================================================================
class MarketDataHub:
    def __init__(
        self,
        token: str,
        adapter: Any,
        real_cls: type,
        candle_cls: type,
        quotation_to_float: Callable,
        dispatcher: Dispatcher,
        max_subscriptions_per_stream: int = 250,
    ):
        self.token = token
        self.adapter = adapter
        self.candle_cls = candle_cls
        self.quotation_to_float = quotation_to_float
        self.dispatcher = dispatcher
        self.max_subs = max(10, int(max_subscriptions_per_stream))
        self.HubMarketStream, _ = build_stream_classes(real_cls, candle_cls)
        self._lock = threading.RLock()
        self.streams: List[Any] = []
        self.key_stream: Dict[Tuple, Any] = {}
        self.regs: Dict[str, List[Registration]] = {}
        self.ticker_stream: Dict[str, Any] = {}
        self.id_to_ticker: Dict[str, str] = {}
        self.last: Dict[str, Tuple[float, float]] = {}
        self.unmatched = 0
        self.sub_status: Dict[Tuple, str] = {}
        self.status_counts: Dict[str, int] = {}
        self.failed: Dict[Tuple, str] = {}
        self.retry_count: Dict[Tuple, int] = {}
        self.moved = 0
        self.max_retries = 5

    def remember_ids(self, ticker: str, iid: str, stream: Any):
        self.id_to_ticker[iid] = ticker
        figi = getattr(self.adapter, "_figi_cache", {}).get(ticker) if self.adapter else None
        if figi:
            self.id_to_ticker[figi] = ticker
            stream._id_to_ticker[figi] = ticker
        stream._id_to_ticker[iid] = ticker

    def register(self, reg: Registration) -> None:
        keys = reg.keys()
        per_stream: Dict[Any, List[Tuple]] = {}
        with self._lock:
            self.regs.setdefault(reg.ticker, []).append(reg)
            for k in keys:
                if k in self.key_stream:
                    continue
                st = self.ticker_stream.get(reg.ticker)
                if st is None or st.full or st.subscription_count() + len(per_stream.get(st, [])) >= self.max_subs:
                    st = self._stream_with_capacity(per_stream)
                    self.ticker_stream.setdefault(reg.ticker, st)
                self.key_stream[k] = st
                per_stream.setdefault(st, []).append(k)
        for st, ks in per_stream.items():
            st.add_keys(ks)

    def _stream_with_capacity(self, pending: Dict[Any, List[Tuple]]):
        for st in self.streams:
            if not st.full and st.subscription_count() + len(pending.get(st, [])) < self.max_subs:
                return st
        st = self.HubMarketStream(self, len(self.streams), self.token, self.adapter)
        self.streams.append(st)
        log.info(f"открыт общий MarketDataStream #{st.idx}")
        return st

    def _key_of(self, stream: Any, kind: str, s: Dict[str, Any]) -> Optional[Tuple]:
        ticker = str(s.get("ticker") or "").strip().upper()
        if not ticker:
            uid, figi = str(s.get("instrumentUid") or ""), str(s.get("figi") or "")
            ticker = (
                stream._id_to_ticker.get(uid)
                or stream._id_to_ticker.get(figi)
                or self.id_to_ticker.get(uid)
                or self.id_to_ticker.get(figi)
                or ""
            )
        if not ticker:
            return None
        if kind == "candle":
            tf = MIN_TF.get(interval_to_minutes(s.get("interval")) or -1)
            return ("candle", ticker, tf) if tf else None
        return (kind, ticker)

    def on_subscription_response(self, stream: Any, kind: str, subs: List[Dict[str, Any]]) -> None:
        to_move: List[Tuple] = []
        to_retry: List[Tuple] = []
        to_drop: List[Tuple] = []
        for s in subs:
            status = str(s.get("subscriptionStatus") or "")
            if status.isdigit():
                status = SUBSCRIPTION_STATUS.get(int(status), status)
            key = self._key_of(stream, kind, s)
            with self._lock:
                self.status_counts[status] = self.status_counts.get(status, 0) + 1
                if key is None:
                    continue
                self.sub_status[key] = status
                if status == ST_SUCCESS:
                    self.failed.pop(key, None)
                    self.retry_count.pop(key, None)
                    continue
            if status == ST_LIMIT:
                to_move.append(key)
            elif status in ST_RETRY:
                to_retry.append(key)
            else:
                with self._lock:
                    first = key not in self.failed
                    self.failed[key] = status
                to_drop.append(key)
                if first:
                    log.error(
                        f"[md#{stream.idx}] биржа отклонила подписку {':'.join(k for k in key if k)}: {status} — "
                        f"робот по этому тикеру будет брать цену через REST"
                    )
        if to_drop:
            stream.remove_keys(to_drop)
        if to_move:
            if not stream.full:
                stream.full = True
                log.warning(
                    f"[md#{stream.idx}] биржа ответила LIMIT_IS_EXCEEDED, принято подписок: "
                    f"{stream.subscription_count() - len(to_move)}. Новые подписки идут в следующий стрим."
                )
            self._move_keys(stream, to_move)
        for key in to_retry:
            self._schedule_retry(stream, key)

    def _move_keys(self, stream: Any, keys: List[Tuple]) -> None:
        stream.remove_keys(keys)
        per_stream: Dict[Any, List[Tuple]] = {}
        with self._lock:
            for k in keys:
                self.key_stream.pop(k, None)
                st = self._stream_with_capacity(per_stream)
                self.key_stream[k] = st
                per_stream.setdefault(st, []).append(k)
                if k[0] == "last" or self.ticker_stream.get(k[1]) is stream:
                    self.ticker_stream[k[1]] = st
                self.moved += 1
        for st, ks in per_stream.items():
            st.add_keys(ks)

    def _schedule_retry(self, stream: Any, key: Tuple) -> None:
        with self._lock:
            n = self.retry_count.get(key, 0) + 1
            self.retry_count[key] = n
        if n > self.max_retries:
            with self._lock:
                self.failed[key] = self.sub_status.get(key, "RETRIES_EXHAUSTED")
            stream.remove_keys([key])
            log.error(f"[md#{stream.idx}] подписка {':'.join(k for k in key if k)} не принята после {self.max_retries} попыток")
            return
        delay = min(5.0 * (2 ** (n - 1)), 120.0)
        t = threading.Timer(delay, lambda: stream.send_keys([key]))
        t.daemon = True
        t.start()

    def unregister(self, proxy: Any, unsubscribe_unused: bool = True) -> None:
        to_unsub: Dict[Any, List[Tuple]] = {}
        with self._lock:
            touched_tickers: Set[str] = set()
            for t, lst in list(self.regs.items()):
                before = len(lst)
                remaining = [r for r in lst if r.proxy is not proxy]
                if len(remaining) != before:
                    touched_tickers.add(t)
                    if remaining:
                        self.regs[t] = remaining
                    else:
                        self.regs.pop(t, None)

            if unsubscribe_unused and touched_tickers:
                # Вычисляем оставшиеся активные ключи подписок для затронутых тикеров
                still_needed: Set[Tuple] = set()
                for t in touched_tickers:
                    for r in self.regs.get(t, ()):
                        still_needed.update(r.keys())

                for k in list(self.key_stream.keys()):
                    if k[1] in touched_tickers and k not in still_needed:
                        st = self.key_stream.pop(k, None)
                        if st is not None:
                            to_unsub.setdefault(st, []).append(k)
                            if st.full and st.subscription_count() < self.max_subs:
                                st.full = False

                for t in touched_tickers:
                    if t not in self.regs:
                        self.ticker_stream.pop(t, None)

        for st, ks in to_unsub.items():
            try:
                st.remove_keys(ks, send_unsubscribe=True)
            except Exception:
                pass

    def _regs(self, ticker: str) -> List[Registration]:
        with self._lock:
            return list(self.regs.get(ticker, ()))

    def on_candle(self, ticker: str, minutes: Optional[int], fields: Dict[str, Any]):
        regs = self._regs(ticker)
        if minutes is None:
            tfs = {r.tf_min for r in regs if r.candles}
            minutes = next(iter(tfs)) if len(tfs) == 1 else None
        close = fields.get("close") or 0.0
        if close > 0:
            self.last[ticker] = (close, time.time())
        for r in regs:
            p = r.proxy
            if r.candles and minutes is not None and r.tf_min == minutes and p.on_candle_update:
                candle = self.candle_cls(interval=minutes, **fields)
                self.dispatcher.submit(
                    p.key,
                    p.label,
                    p.client,
                    p.on_candle_update,
                    (candle,),
                    ticker,
                    droppable=False,
                    bot_id=p.bot_id,
                    user_id=p.user_id,
                    bot_log_path=p.bot_log_path,
                )

    def on_last(self, ticker: str, price: float):
        self.last[ticker] = (price, time.time())
        for r in self._regs(ticker):
            p = r.proxy
            for ad in p.adapters_for_price():
                try:
                    ad.update_cached_stream_price(price, ticker)
                except TypeError:
                    pass
            if r.price and p.on_price_update:
                self.dispatcher.submit(
                    p.key,
                    p.label,
                    p.client,
                    p.on_price_update,
                    (price,),
                    ticker,
                    droppable=True,
                    bot_id=p.bot_id,
                    user_id=p.user_id,
                    bot_log_path=p.bot_log_path,
                )

    def on_orderbook(self, ticker: str, ob: Dict[str, Any]):
        for r in self._regs(ticker):
            p = r.proxy
            if r.orderbook and p.on_orderbook_update:
                self.dispatcher.submit(
                    p.key,
                    p.label,
                    p.client,
                    p.on_orderbook_update,
                    (dict(ob),),
                    ticker,
                    droppable=True,
                    bot_id=p.bot_id,
                    user_id=p.user_id,
                    bot_log_path=p.bot_log_path,
                )

    def is_connected(self, ticker: str) -> bool:
        if ("last", ticker) in self.failed:
            return False
        st = self.ticker_stream.get(ticker)
        return bool(st and st.is_connected)

    def stream_of(self, ticker: str):
        return self.ticker_stream.get(ticker)

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "streams": len(self.streams),
                "connected": sum(1 for s in self.streams if s.is_connected),
                "transport": [s.transport_mode for s in self.streams],
                "subscriptions": [s.subscription_count() for s in self.streams],
                "tickers": len(self.regs),
                "registrations": sum(len(v) for v in self.regs.values()),
                "unmatched_events": self.unmatched,
                "full_streams": sum(1 for s in self.streams if s.full),
                "subscription_statuses": dict(self.status_counts),
                "subscriptions_failed": {":".join(k for k in key if k): st for key, st in list(self.failed.items())[:50]},
                "subscriptions_moved": self.moved,
                "subscriptions_retrying": sum(1 for k in self.retry_count if k not in self.failed),
            }

    def stop(self):
        for s in list(self.streams):
            try:
                s.stop()
            except Exception:
                pass


# ============================================================================
# Хаб заявок (один на брокерский счёт клиента)
# ============================================================================
class OrdersHub:
    def __init__(
        self,
        client: Any,
        token: str,
        account_id: Optional[str],
        adapter: Any,
        real_cls: type,
        md_hub_getter: Callable[[], Optional[MarketDataHub]],
        dispatcher: Dispatcher,
    ):
        _, OrdersOnlyStream = build_stream_classes(real_cls, object)
        self.client = client
        self.token = (token or "").strip()
        self.account_id = (account_id or "").strip()
        self.token_fp = hashlib.sha256(self.token.encode("utf-8")).hexdigest()[:12] if self.token else "none"
        self.hub_key = f"{client.id}:{self.account_id}:{self.token_fp}"
        self.dispatcher = dispatcher
        self._md_hub_getter = md_hub_getter
        self.proxies: List[Any] = []
        self._lock = threading.Lock()
        self.stream = OrdersOnlyStream(
            token=self.token,
            adapter=adapter,
            account_id=self.account_id or None,
            on_order_state_update=self._fan_state,
            on_trades_update=self._fan_trades,
        )
        self.started = False

    def register(self, proxy: Any):
        with self._lock:
            if proxy not in self.proxies:
                self.proxies.append(proxy)
            start = not self.started
            self.started = True
        if start:
            self.stream.start([], "M1")
            log.info(f"[{self.client.id}] открыт общий OrderStateStream клиента (счёт {self.stream.account_id})")

    def unregister(self, proxy: Any) -> bool:
        """Удаляет прокси робота. Возвращает True, если у клиента не осталось активных роботов."""
        with self._lock:
            self.proxies = [p for p in self.proxies if p is not proxy]
            is_empty = len(self.proxies) == 0
        return is_empty

    def _ticker_of(self, ev: Dict[str, Any]) -> str:
        t = str(ev.get("ticker") or "").strip().upper()
        md_hub = self._md_hub_getter()
        if t or not md_hub:
            return t
        return (
            md_hub.id_to_ticker.get(str(ev.get("instrumentUid") or ""))
            or md_hub.id_to_ticker.get(str(ev.get("figi") or ""))
            or ""
        )

    def _prepare(self, ev: Dict[str, Any], proxy: Any) -> str:
        ticker = self._ticker_of(ev)
        if ticker and proxy.adapter is not None:
            idmap = getattr(proxy.adapter, "_id_to_ticker", None)
            if isinstance(idmap, dict):
                for k in (str(ev.get("instrumentUid") or ""), str(ev.get("figi") or "")):
                    if k and k not in idmap:
                        idmap[k] = ticker
        return ticker

    def _fan_state(self, payload: Dict[str, Any]):
        if not isinstance(payload, dict):
            return
        with self._lock:
            proxies = list(self.proxies)
        for p in proxies:
            if not p.on_order_state_update:
                continue
            ev = dict(payload)
            ticker = self._prepare(ev, p)
            if ticker and not ev.get("ticker"):
                ev["ticker"] = ticker
            self.dispatcher.submit(
                p.key,
                p.label,
                p.client,
                p.on_order_state_update,
                (ev,),
                ticker,
                droppable=False,
                bot_id=p.bot_id,
                user_id=p.user_id,
                bot_log_path=p.bot_log_path,
            )

    def _fan_trades(self, payload: Dict[str, Any]):
        if not isinstance(payload, dict):
            return
        with self._lock:
            proxies = list(self.proxies)
        for p in proxies:
            if not p.on_trades_update:
                continue
            ev = dict(payload)
            ticker = self._prepare(ev, p)
            self.dispatcher.submit(
                p.key,
                p.label,
                p.client,
                p.on_trades_update,
                (ev,),
                ticker,
                droppable=False,
                bot_id=p.bot_id,
                user_id=p.user_id,
                bot_log_path=p.bot_log_path,
            )

    def stop(self):
        try:
            self.stream.stop()
        except Exception:
            pass


# ============================================================================
# Реестр хабов шарда (поддерживает ленивый старт MarketDataHub) и прокси
# ============================================================================
class HubRegistry:
    def __init__(
        self,
        real_cls: type,
        md_hub: Optional[MarketDataHub],
        dispatcher: Dispatcher,
        candle_cls: Optional[type] = None,
        quotation_to_float: Optional[Callable] = None,
        max_subscriptions_per_stream: int = 250,
        md_token_override: str = "",
        md_adapter_factory: Optional[Callable[[str], Any]] = None,
    ):
        self.real_cls = real_cls
        self.md_hub = md_hub
        self.dispatcher = dispatcher
        self._candle_cls = candle_cls
        self._quotation_to_float = quotation_to_float
        self._max_subs = max(10, int(max_subscriptions_per_stream))
        self._md_token_override = (md_token_override or "").strip()
        self._md_adapter_factory = md_adapter_factory
        self.orders_hubs: Dict[str, OrdersHub] = {}
        self._lock = threading.RLock()
        self.enabled = True

    def ensure_md_hub(self, fallback_token: str = "", fallback_adapter: Any = None) -> Optional[MarketDataHub]:
        """Лениво инициализирует общий MarketDataHub при запуске первого Т-Банк робота на шарде.
        Если TBANK_MD_TOKEN не задан и существующий хаб простаивает без активных подписок/коннекта
        со старым токеном, пересоздаёт хаб на новом токене."""
        stale_hub_to_stop: Optional[MarketDataHub] = None
        with self._lock:
            tok = self._md_token_override or (fallback_token or "").strip()
            if self.md_hub is not None:
                if (
                    not self._md_token_override
                    and tok
                    and tok != (getattr(self.md_hub, "token", "") or "").strip()
                ):
                    with self.md_hub._lock:
                        has_active_proxies = len(self.md_hub.by_proxy) > 0
                        any_connected = any(st.is_connected for st in self.md_hub.streams)
                    if not has_active_proxies and not any_connected:
                        stale_hub_to_stop = self.md_hub
                        self.md_hub = None
                if self.md_hub is not None:
                    return self.md_hub

            if not tok or not self._candle_cls or not self._quotation_to_float:
                result = None
            else:
                md_adapter = None
                if self._md_adapter_factory is not None:
                    try:
                        md_adapter = self._md_adapter_factory(tok)
                    except Exception as e:
                        log.warning(f"tbank_hub: не удалось создать md_adapter ({e}), используется fallback_adapter")
                if md_adapter is None:
                    md_adapter = fallback_adapter
                self.md_hub = MarketDataHub(
                    token=tok,
                    adapter=md_adapter,
                    real_cls=self.real_cls,
                    candle_cls=self._candle_cls,
                    quotation_to_float=self._quotation_to_float,
                    dispatcher=self.dispatcher,
                    max_subscriptions_per_stream=self._max_subs,
                )
                log.info(f"tbank_hub: инициализирован общий MarketDataHub (до {self._max_subs} подписок/стрим)")
                result = self.md_hub

        if stale_hub_to_stop is not None:
            try:
                stale_hub_to_stop.stop()
            except Exception:
                pass
        return result

    @staticmethod
    def _make_orders_hub_key(client_id: str, account_id: Optional[str], token: str) -> str:
        clean_tok = (token or "").strip()
        clean_acc = (account_id or "").strip()
        tok_fp = hashlib.sha256(clean_tok.encode("utf-8")).hexdigest()[:12] if clean_tok else "none"
        return f"{client_id}:{clean_acc}:{tok_fp}"

    def orders_hub(self, client: Any, token: str, account_id: Optional[str], adapter: Any) -> OrdersHub:
        clean_tok = (token or "").strip()
        clean_acc = (account_id or "").strip()
        hub_key = self._make_orders_hub_key(client.id, clean_acc, clean_tok)
        with self._lock:
            hub = self.orders_hubs.get(hub_key)
            if hub is None:
                hub = OrdersHub(
                    client=client,
                    token=clean_tok,
                    account_id=clean_acc or None,
                    adapter=adapter or client.shared_adapter(),
                    real_cls=self.real_cls,
                    md_hub_getter=lambda: self.md_hub,
                    dispatcher=self.dispatcher,
                )
                self.orders_hubs[hub_key] = hub
            return hub

    def release_orders_proxy(self, hub_key: str, proxy: Any) -> None:
        hub_to_stop = None
        with self._lock:
            hub = self.orders_hubs.get(hub_key)
            if hub is not None:
                if hub.unregister(proxy):
                    hub_to_stop = self.orders_hubs.pop(hub_key, None)
        if hub_to_stop is not None:
            log.info(f"[{hub_to_stop.client.id}] все роботы клиента остановлены — закрытие OrderStateStream")
            hub_to_stop.stop()

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            orders_list = list(self.orders_hubs.values())
        return {
            "market_data": self.md_hub.stats() if self.md_hub else None,
            "orders_streams": len(orders_list),
            "orders_connected": sum(1 for h in orders_list if h.stream.orders_stream_connected),
            "dispatch_queues": self.dispatcher.queue_sizes(),
            "dispatch_dropped": self.dispatcher.dropped,
            "dispatch_errors": self.dispatcher.errors,
        }

    def stop(self):
        with self._lock:
            hubs = list(self.orders_hubs.values())
            self.orders_hubs.clear()
        for h in hubs:
            h.stop()
        if self.md_hub:
            self.md_hub.stop()
        self.dispatcher.stop()


def make_proxy_class(registry: HubRegistry):
    real_cls = registry.real_cls

    class HubSubscriberProxy:
        INTERVAL_MAP = getattr(real_cls, "INTERVAL_MAP", {})
        TF_TO_MINUTES = getattr(real_cls, "TF_TO_MINUTES", {})

        def __new__(cls, *args, **kwargs):
            if getattr(CTX, "client", None) is None or not registry.enabled:
                return real_cls(*args, **kwargs)
            return object.__new__(cls)

        def __init__(
            self,
            token: str = "",
            on_candle_update=None,
            on_price_update=None,
            on_orderbook_update=None,
            adapter=None,
            account_id=None,
            on_order_state_update=None,
            on_trades_update=None,
            **_ignored,
        ):
            self.client = CTX.client
            self.label = getattr(CTX, "label", None) or self.client.id
            self.bot_id = getattr(CTX, "bot_id", None)
            self.user_id = getattr(CTX, "user_id", None)
            self.bot_log_path = getattr(CTX, "bot_log_path", None)
            self.key = f"{self.label}#{id(self)}"
            self.token = (token or "").strip()
            self.adapter = adapter
            self.account_id = (account_id or "").strip() or (getattr(adapter, "account_id", None) if adapter else None)
            self.on_candle_update = on_candle_update
            self.on_price_update = on_price_update
            self.on_orderbook_update = on_orderbook_update
            self.on_order_state_update = on_order_state_update
            self.on_trades_update = on_trades_update
            self._tickers: List[str] = []
            self._timeframe = "M5"
            self._orders_hub: Optional[OrdersHub] = None
            self._is_running = False
            owned = getattr(CTX, "proxies", None)
            if isinstance(owned, list):
                owned.append(self)

        def adapters_for_price(self):
            if self.adapter is not None and (
                hasattr(self.adapter, "_cached_stream_prices_by_ticker")
                or getattr(self.adapter, "_host_per_ticker_cache", False)
            ):
                return [self.adapter]
            return []

        def start(self, instruments: List[Dict[str, str]], time_frame: str = "M5"):
            if self._is_running:
                return
            self._is_running = True
            self._timeframe = norm_tf(time_frame)
            md = registry.ensure_md_hub(fallback_token=self.token, fallback_adapter=self.adapter)
            if md is not None:
                for inst in instruments or []:
                    t = str(inst.get("ticker") or "").strip().upper()
                    cc = str(inst.get("classCode") or "").strip().upper()
                    if not t:
                        continue
                    if cc:
                        for ad_ref in (self.adapter, getattr(md, "adapter", None)):
                            if ad_ref is not None and hasattr(ad_ref, "_ticker_class_cache"):
                                ad_ref._ticker_class_cache.setdefault(t, cc)
                    self._tickers.append(t)
                    md.register(
                        Registration(
                            self,
                            t,
                            self._timeframe,
                            candles=bool(self.on_candle_update),
                            price=bool(self.on_price_update),
                            orderbook=bool(self.on_orderbook_update),
                        )
                    )
            if self.on_order_state_update or self.on_trades_update:
                account_mismatch = False
                if self.adapter is not None:
                    try:
                        self.adapter.authenticate()
                        account_mismatch = bool(getattr(self.adapter, "_account_mismatch", False))
                        resolved_acc = getattr(self.adapter, "account_id", None)
                        if resolved_acc:
                            self.account_id = resolved_acc
                    except Exception:
                        pass
                if account_mismatch:
                    log.warning(
                        f"⛔ [TBankHub] Счёт {self.account_id} не найден у токена — подписка на OrderStateStream пропущена."
                    )
                elif self.account_id:
                    self._orders_hub = registry.orders_hub(self.client, self.token, self.account_id, self.adapter)
                    self._orders_hub.register(self)
            log.info(
                f"подключён к общим стримам: {self._tickers} ТФ {self._timeframe}"
                f"{', заявки по счёту ' + str(self.account_id) if self._orders_hub else ''}"
            )

        def stop(self):
            if not self._is_running:
                return
            self._is_running = False
            if registry.md_hub:
                registry.md_hub.unregister(self, unsubscribe_unused=True)
            if self._orders_hub:
                registry.release_orders_proxy(self._orders_hub.hub_key, self)
                self._orders_hub = None

        def _st(self):
            return registry.md_hub.stream_of(self._tickers[0]) if (self._tickers and registry.md_hub) else None

        @property
        def is_connected(self) -> bool:
            return bool(self._tickers and registry.md_hub and registry.md_hub.is_connected(self._tickers[0]))

        @property
        def transport_mode(self) -> str:
            st = self._st()
            return getattr(st, "transport_mode", "grpc") if st else "grpc"

        @property
        def last_reconnect_ts(self) -> float:
            st = self._st()
            return float(getattr(st, "last_reconnect_ts", 0.0) or 0.0) if st else 0.0

        @property
        def orders_stream_connected(self) -> bool:
            return bool(self._orders_hub and self._orders_hub.stream.orders_stream_connected)

        @property
        def trades_stream_connected(self) -> bool:
            return bool(self._orders_hub and self._orders_hub.stream.trades_stream_connected)

        @property
        def last_price(self) -> float:
            rec = registry.md_hub.last.get(self._tickers[0]) if (self._tickers and registry.md_hub) else None
            return rec[0] if rec else 0.0

        @property
        def last_update_time(self) -> float:
            rec = registry.md_hub.last.get(self._tickers[0]) if (self._tickers and registry.md_hub) else None
            return rec[1] if rec else 0.0

    return HubSubscriberProxy
