# -*- coding: utf-8 -*-
"""
T-Bank (Tinkoff Invest API v2) Bidirectional Stream Subscriber
Реализует официальный стриминг котировок, свечей и стакана в едином потоке
через WebSocket-прокси gRPC сервиса MarketDataStreamService:
wss://invest-public-api.tbank.ru/ws/tinkoff.public.invest.api.contract.v1.MarketDataStreamService/MarketDataStream

Обеспечивает синхронизацию цены и индикаторов со стаканом и графиком Т-Банка в реальном времени.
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
    from .http_client import requests
except ImportError:
    from candle_subscriber import Candle
    from common import logger
    from http_client import requests


def quotation_to_float(q: Optional[Dict[str, Any]]) -> float:
    if not q:
        return 0.0
    units = int(q.get("units", 0))
    nano = int(q.get("nano", 0))
    return units + (nano / 1e9)


class TinkoffStreamSubscriber:
    """
    Двунаправленный стрим рыночных данных Т-Банка в едином потоке (MarketDataStream).
    Подписывается на:
    1. subscribeCandlesRequest (формирующиеся и закрытые свечи с заданным интервалом)
    2. subscribeLastPriceRequest (каждая реальная сделка / тик котировки)
    3. subscribeOrderBookRequest (стакан лучших цен / глубина 20)
    """

    PRIMARY_URL = "wss://invest-public-api.tbank.ru/ws/tinkoff.public.invest.api.contract.v1.MarketDataStreamService/MarketDataStream"
    BACKUP_URL = "wss://invest-public-api.tinkoff.ru/ws/tinkoff.public.invest.api.contract.v1.MarketDataStreamService/MarketDataStream"
    REST_URL = "https://invest-public-api.tinkoff.ru/rest"

    INTERVAL_MAP = {
        "M1": "SUBSCRIPTION_INTERVAL_ONE_MINUTE",
        "M5": "SUBSCRIPTION_INTERVAL_FIVE_MINUTES",
        "M15": "SUBSCRIPTION_INTERVAL_FIFTEEN_MINUTES",
        "H1": "SUBSCRIPTION_INTERVAL_ONE_HOUR",
        "H4": "SUBSCRIPTION_INTERVAL_ONE_HOUR",
        "D": "SUBSCRIPTION_INTERVAL_ONE_DAY",
    }

    TF_TO_MINUTES = {
        "M1": 1,
        "M5": 5,
        "M15": 15,
        "M30": 30,
        "H1": 60,
        "H4": 240,
        "D": 1440,
    }

    def __init__(
        self,
        token: str,
        on_candle_update: Optional[Callable] = None,
        on_price_update: Optional[Callable] = None,
        on_orderbook_update: Optional[Callable] = None
    ):
        self.token = (token or "").strip()
        self.on_candle_update = on_candle_update
        self.on_price_update = on_price_update
        self.on_orderbook_update = on_orderbook_update

        self._is_running = False
        self._thread: Optional[threading.Thread] = None
        self._ws: Optional[Any] = None

        self._figi_cache: Dict[str, str] = {}
        self._figi_to_ticker: Dict[str, str] = {}
        self._subscriptions: List[Dict[str, str]] = []
        self._timeframe = "M5"
        self._last_candles: Dict[str, Candle] = {}
        self._reconnect_delay = 3
        self.is_connected = False

    def _resolve_figi(self, ticker: str) -> Optional[str]:
        clean = ticker.strip().upper()
        if clean in self._figi_cache:
            return self._figi_cache[clean]

        try:
            url = f"{self.REST_URL}/tinkoff.public.invest.api.contract.v1.InstrumentsService/FindInstrument"
            headers = {
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json"
            }
            resp = requests.post(url, json={"query": clean}, headers=headers, timeout=10)
            if resp.status_code == 200:
                instruments = resp.json().get("instruments", [])
                for inst in instruments:
                    if inst.get("ticker") == clean and inst.get("classCode") in ("TQBR", "TQTF", "SPBFUT", ""):
                        figi = inst.get("figi")
                        if figi:
                            self._figi_cache[clean] = figi
                            self._figi_to_ticker[figi] = clean
                            return figi
        except Exception as e:
            logger.debug(f"[T-Bank Stream] Ошибка резолва FIGI для {clean}: {e}")
        return None

    def start(self, instruments: List[Dict[str, str]], time_frame: str = "M5"):
        """Запуск фонового стрима котировок и свечей в отдельном потоке."""
        if self._is_running:
            return

        self._subscriptions = instruments
        self._timeframe = time_frame.upper()
        self._is_running = True

        self._thread = threading.Thread(target=self._stream_loop, daemon=True, name="TBank-Stream")
        self._thread.start()
        logger.info(f"⚡ [T-Bank Stream] Фоновый двунаправленный поток запущен для {instruments} (ТФ: {self._timeframe})")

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
        logger.info("🛑 [T-Bank Stream] Стрим остановлен")

    def _stream_loop(self):
        """Основной цикл соединения с авто-переподключением."""
        if websocket is None:
            logger.error("❌ [T-Bank Stream] Модуль websocket-client не установлен")
            return

        url_list = [self.PRIMARY_URL, self.BACKUP_URL]
        url_idx = 0

        while self._is_running:
            url = url_list[url_idx % len(url_list)]
            try:
                logger.info(f"🌐 [T-Bank Stream] Подключение к MarketDataStream ({url.split('/')[-1]})...")
                headers = {
                    "Authorization": f"Bearer {self.token}",
                }
                ssl_opts = {"cert_reqs": ssl.CERT_NONE}

                ws = websocket.WebSocket(sslopt=ssl_opts)
                # Подключение с протоколами json и Bearer токеном
                ws.connect(
                    url,
                    header=headers,
                    subprotocols=["json", self.token],
                    timeout=10
                )
                self._ws = ws
                self.is_connected = True
                logger.info("✅ [T-Bank Stream] Успешное подключение к Bidirectional MarketDataStream Т-Банка!")

                # Отправка подписок в едином потоке: свечи + последние котировки + стакан
                self._send_subscriptions(ws)

                # Цикл чтения сообщений
                while self._is_running:
                    try:
                        frame = ws.recv()
                        if not frame:
                            break
                        self._handle_frame(frame)
                    except websocket.WebSocketTimeoutException:
                        continue
                    except Exception as recv_err:
                        if self._is_running:
                            logger.warning(f"⚠️ [T-Bank Stream] Ошибка чтения фрейма: {recv_err}")
                        break

            except Exception as conn_err:
                if self._is_running:
                    logger.warning(f"⚠️ [T-Bank Stream] Ошибка соединения: {conn_err}")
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

            time.sleep(self._reconnect_delay)

    def _send_subscriptions(self, ws: Any):
        """Отправка подписок на свечи, тики и стакан в открытый сокет."""
        interval_code = self.INTERVAL_MAP.get(self._timeframe, "SUBSCRIPTION_INTERVAL_FIVE_MINUTES")
        figi_list = []

        for inst in self._subscriptions:
            figi = inst.get("figi")
            ticker = inst.get("ticker", "")
            if not figi and ticker:
                figi = self._resolve_figi(ticker)
            if figi:
                figi_list.append(figi)
                if ticker:
                    self._figi_to_ticker[figi] = ticker.strip().upper()

        if not figi_list:
            logger.warning("⚠️ [T-Bank Stream] Нет валидных FIGI для подписки")
            return

        # 1. Подписка на формирующиеся и закрытые свечи (waitingClose=False для live-обновлений)
        sub_candles = {
            "subscribeCandlesRequest": {
                "subscriptionAction": "SUBSCRIPTION_ACTION_SUBSCRIBE",
                "instruments": [{"instrumentId": f, "interval": interval_code} for f in figi_list],
                "waitingClose": False
            }
        }
        ws.send(json.dumps(sub_candles))
        logger.info(f"📊 [T-Bank Stream] Подписка на свечи ({self._timeframe}) отправлена для {figi_list}")

        # 2. Подписка на каждую последнюю цену сделки (тиковый поток)
        sub_last_price = {
            "subscribeLastPriceRequest": {
                "subscriptionAction": "SUBSCRIPTION_ACTION_SUBSCRIBE",
                "instruments": [{"instrumentId": f} for f in figi_list]
            }
        }
        ws.send(json.dumps(sub_last_price))
        logger.info(f"📈 [T-Bank Stream] Подписка на LastPrice (тики) отправлена для {figi_list}")

        # 3. Подписка на стакан (OrderBook глубина 20)
        sub_orderbook = {
            "subscribeOrderBookRequest": {
                "subscriptionAction": "SUBSCRIPTION_ACTION_SUBSCRIBE",
                "instruments": [{"instrumentId": f, "depth": 20} for f in figi_list]
            }
        }
        ws.send(json.dumps(sub_orderbook))
        logger.info(f"📖 [T-Bank Stream] Подписка на стакан (глубина 20) отправлена для {figi_list}")

    def _handle_frame(self, frame: str):
        """Парсинг JSON сообщений из WebSocket."""
        try:
            data = json.loads(frame)
        except Exception:
            return

        # 1. Свеча (Candle)
        if "candle" in data:
            c_data = data["candle"]
            figi = c_data.get("figi") or c_data.get("instrumentUid", "")
            ticker = self._figi_to_ticker.get(figi, figi)
            o = quotation_to_float(c_data.get("open"))
            h = quotation_to_float(c_data.get("high"))
            l = quotation_to_float(c_data.get("low"))
            c = quotation_to_float(c_data.get("close"))
            vol = int(c_data.get("volume", 0))
            time_str = c_data.get("time") or datetime.now(timezone.utc).isoformat()
            try:
                dt = datetime.fromisoformat(time_str.replace("Z", "+00:00"))
            except Exception:
                dt = datetime.now(timezone.utc)

            candle = Candle(
                ticker=ticker,
                class_code="TQBR",
                interval=self.TF_TO_MINUTES.get(self._timeframe, 5),
                open=o,
                high=h,
                low=l,
                close=c,
                volume=vol,
                timestamp=dt,
                datetime_start=dt
            )

            # Оповещаем callback свечи
            if self.on_candle_update:
                try:
                    self.on_candle_update(candle)
                except Exception as e:
                    logger.debug(f"[T-Bank Stream] Ошибка candle callback: {e}")

            # Оповещаем цену
            if self.on_price_update and c > 0:
                try:
                    self.on_price_update(c)
                except Exception as e:
                    logger.debug(f"[T-Bank Stream] Ошибка price callback: {e}")
            return

        # 2. Последняя цена сделки (LastPrice)
        if "lastPrice" in data:
            lp = data["lastPrice"]
            p = quotation_to_float(lp.get("price"))
            if p > 0 and self.on_price_update:
                try:
                    self.on_price_update(p)
                except Exception as e:
                    logger.debug(f"[T-Bank Stream] Ошибка lastPrice callback: {e}")
            return

        # 3. Стакан котировок (OrderBook)
        if "orderbook" in data:
            ob = data["orderbook"]
            if self.on_orderbook_update:
                try:
                    self.on_orderbook_update(ob)
                except Exception as e:
                    logger.debug(f"[T-Bank Stream] Ошибка orderbook callback: {e}")
            return

        # 4. Пинг от сервера
        if "ping" in data:
            return
