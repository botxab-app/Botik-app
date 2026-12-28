# trading_bot/candle_subscriber.py
# Live-candle WebSocket BCS. Основа — рабочий standalone-шаблон.

import asyncio
import json

try:
    import websockets
except ImportError:
    websockets = None

try:
    import websocket
except ImportError:
    websocket = None

import threading
import time
from datetime import datetime
from typing import Dict, List, Optional, Any, Callable
from dataclasses import dataclass

try:
    from .common import logger
except ImportError:
    from common import logger


@dataclass
class Candle:
    """Модель свечи BCS."""
    ticker: str
    class_code: str
    interval: int
    open: float
    high: float
    low: float
    close: float
    volume: int
    timestamp: datetime
    datetime_start: datetime

    def get_change_percent(self) -> float:
        if self.open > 0:
            return ((self.close - self.open) / self.open) * 100
        return 0.0

    def get_body_size(self) -> float:
        return abs(self.close - self.open)

    def get_shadow_top(self) -> float:
        return self.high - max(self.open, self.close)

    def get_shadow_bottom(self) -> float:
        return min(self.open, self.close) - self.low

    def is_bullish(self) -> bool:
        return self.close > self.open

    def is_bearish(self) -> bool:
        return self.close < self.open

    def to_dict(self) -> Dict[str, Any]:
        return {
            'ticker': self.ticker,
            'class_code': self.class_code,
            'interval': self.interval,
            'open': self.open,
            'high': self.high,
            'low': self.low,
            'close': self.close,
            'volume': self.volume,
            'timestamp': self.timestamp.isoformat() if self.timestamp else None,
            'datetime_start': self.datetime_start.isoformat() if self.datetime_start else None,
            'time': self.datetime_start.isoformat() if self.datetime_start else None,
            'change_percent': self.get_change_percent(),
            'body_size': self.get_body_size(),
            'is_bullish': self.is_bullish(),
            'is_bearish': self.is_bearish(),
        }


class LastCandleSubscriber:
    """Подписка на live-свечи и стакан BCS через отдельный поток/event loop."""

    def __init__(
        self,
        refresh_token: str,
        on_candle_update: Optional[Callable] = None,
        on_price_update: Optional[Callable] = None,
        on_orderbook_update: Optional[Callable] = None,
        on_quotes_update: Optional[Callable] = None,
    ):
        self.refresh_token = refresh_token
        self.on_candle_update = on_candle_update
        self.on_price_update = on_price_update
        self.on_orderbook_update = on_orderbook_update
        self.on_quotes_update = on_quotes_update

        self.access_token: Optional[str] = None
        self.token_expiry: float = 0.0

        self.websocket = None
        self.last_candles: Dict[str, Candle] = {}
        self._is_running = False
        self.reconnect_attempts = 0
        self.reconnect_delay = 5
        self.last_reconnect_ts: float = 0.0

        self._thread: Optional[threading.Thread] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None

        self.auth_url = (
            'https://be.broker.ru/trade-api-keycloak/realms/tradeapi/'
            'protocol/openid-connect/token'
        )
        self.ws_url = 'wss://ws.broker.ru/trade-api-market-data-connector/api/v1/market-data/ws'

        self._subscriptions: List[Dict[str, str]] = []
        self._timeframe = 'M1'

    def _timeframe_to_minutes(self, time_frame: str) -> int:
        mapping = {
            'M1': 1, 'M5': 5, 'M15': 15, 'M30': 30,
            'H1': 60, 'H4': 240, 'D': 1440, 'W': 10080, 'MN': 43200,
        }
        return mapping.get(time_frame, 1)

    def _fetch_access_token_sync(self) -> Optional[str]:
        data = {
            'client_id': 'trade-api-write',
            'refresh_token': self.refresh_token,
            'grant_type': 'refresh_token',
        }
        headers = {
            'Accept': 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
        }
        try:
            import requests
            resp = requests.post(self.auth_url, data=data, headers=headers, timeout=10)
            if resp.status_code == 200:
                token_data = resp.json()
                self.access_token = token_data.get('access_token')
                self.refresh_token = token_data.get('refresh_token', self.refresh_token)
                expires_in = int(token_data.get('expires_in', 86400))
                self.token_expiry = time.time() + expires_in
                return self.access_token
        except Exception:
            pass
        return None

    async def _get_access_token(self, force_refresh: bool = False) -> Optional[str]:
        now = time.time()
        if (
            not force_refresh
            and self.access_token is not None
            and now < self.token_expiry - 300
        ):
            return self.access_token

        # Сначала пробуем надежный синхронный requests
        sync_token = self._fetch_access_token_sync()
        if sync_token:
            return sync_token

        try:
            import aiohttp
        except ImportError:
            return None

        data = {
            'client_id': 'trade-api-write',
            'refresh_token': self.refresh_token,
            'grant_type': 'refresh_token',
        }
        headers = {
            'Accept': 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
        }

        try:
            async with aiohttp.ClientSession() as session:
                async with session.post(self.auth_url, data=data, headers=headers) as response:
                    if response.status != 200:
                        return None
                    token_data = await response.json()
        except Exception:
            return None

        self.access_token = token_data.get('access_token')
        self.refresh_token = token_data.get('refresh_token', self.refresh_token)
        expires_in = int(token_data.get('expires_in', 86400))
        self.token_expiry = time.time() + expires_in
        return self.access_token

        logger.info(f'[CANDLE][AUTH] Access-токен получен, expires_in={expires_in}s')
        return self.access_token

    def _get_connect_kwargs(self, headers: Dict[str, str]) -> Dict[str, Any]:
        """Определяет корректный аргумент заголовков (websockets < 14 vs >= 14)."""
        connect_kwargs: Dict[str, Any] = {
            'ping_interval': 30,
            'ping_timeout': 10,
        }
        if websockets is not None:
            try:
                import inspect
                sig = inspect.signature(websockets.connect)
                if 'additional_headers' in sig.parameters:
                    connect_kwargs['additional_headers'] = headers
                else:
                    connect_kwargs['extra_headers'] = headers
            except Exception:
                connect_kwargs['extra_headers'] = headers
        return connect_kwargs

    async def _subscribe(self, instruments: List[Dict[str, str]], time_frame: str = 'M1'):
        self._timeframe = time_frame
        self._subscriptions = list(instruments)

        while self._is_running:
            access_token = await self._get_access_token()
            if not access_token:
                await asyncio.sleep(self.reconnect_delay)
                continue

            headers = {'Authorization': f'Bearer {access_token}'}
            try:
                attempt = self.reconnect_attempts + 1
                logger.info(
                    f'[CANDLE][WS] Подключение к {self.ws_url} (попытка={attempt}) | '
                    f'instruments={instruments} | timeFrame={time_frame}'
                )

                connect_kwargs = self._get_connect_kwargs(headers)
                async with websockets.connect(self.ws_url, **connect_kwargs) as websocket:
                    self.websocket = websocket
                    self.reconnect_attempts = 0
                    self.last_reconnect_ts = time.time()
                    logger.info('[CANDLE][WS] Соединение с Market Data WS успешно установлено')

                    # 1. Подписка на формирующиеся свечи в реальном времени
                    sub_candles = {
                        'subscribeType': 0,
                        'dataType': 1,
                        'timeFrame': time_frame,
                        'instruments': instruments,
                    }
                    await websocket.send(json.dumps(sub_candles))
                    logger.info(f'[CANDLE][WS] Подписка на свечи отправлена ({time_frame})')

                    # 1b. Для старших таймфреймов (M5..D) дополнительно подписываемся на M1,
                    # чтобы получать реальную цену каждой биржевой сделки в реальном времени
                    if str(time_frame).strip().upper() != 'M1':
                        sub_m1 = {
                            'subscribeType': 0,
                            'dataType': 1,
                            'timeFrame': 'M1',
                            'instruments': instruments,
                        }
                        await websocket.send(json.dumps(sub_m1))

                    # 2. Подписка на стакан (OrderBook Level 1/20) для мгновенной фиксации котировок без задержки
                    sub_orderbook = {
                        'subscribeType': 0,
                        'dataType': 0,
                        'depth': 20,
                        'instruments': instruments,
                    }
                    await websocket.send(json.dumps(sub_orderbook))
                    logger.info('[CANDLE][WS] Подписка на стакан (depth=20) отправлена')

                    # 3. Подписка на котировки (Quotes, dataType=3) для получения актуального ГО (buyDepo/sellDepo) по фьючерсам
                    fut_insts = [
                        i for i in instruments
                        if str(i.get('classCode') or '').strip().upper() in ('SPBFUT', 'RFUD', 'SPBF', 'FUT', 'FORTS')
                    ]
                    quotes_insts = fut_insts if fut_insts else (instruments if self.on_quotes_update else [])
                    if quotes_insts:
                        sub_quotes = {
                            'subscribeType': 0,
                            'dataType': 3,
                            'instruments': quotes_insts,
                        }
                        await websocket.send(json.dumps(sub_quotes))
                        logger.info(f'[CANDLE][WS] Подписка на Quotes (dataType=3, ГО/котировки) отправлена: {quotes_insts}')

                    async for message in websocket:
                        if not self._is_running:
                            break
                        if isinstance(message, bytes):
                            message = message.decode('utf-8')
                        await self._handle_message(message)

            except websockets.exceptions.InvalidStatus as exc:
                logger.error(f'[CANDLE][WS][INVALID_STATUS] {exc}')
                self.access_token = None
                self.token_expiry = 0.0
            except websockets.exceptions.ConnectionClosed as exc:
                logger.warning(f'[CANDLE][WS][CLOSED] {exc}')
            except Exception as exc:
                logger.error(f'[CANDLE][WS][ERROR] {exc}')
            finally:
                self.websocket = None

            if not self._is_running:
                break

            self.reconnect_attempts += 1
            delay = min(self.reconnect_delay * max(1, min(self.reconnect_attempts, 6)), 60)
            logger.info(f'[CANDLE][WS] Переподключение через {delay}s')
            await asyncio.sleep(delay)

    async def _handle_message(self, message: str):
        try:
            data = json.loads(message)
        except json.JSONDecodeError:
            logger.error(f'[CANDLE][WS][JSON] Невалидный JSON: {message}')
            return

        try:
            response_type = data.get('responseType')

            if response_type == 'CandleStickSuccess':
                logger.info(
                    f'[CANDLE][SUBSCRIBED] ticker={data.get("ticker", "")} '
                    f'classCode={data.get("classCode", "")} '
                    f'timeFrame={data.get("timeFrame", self._timeframe)}'
                )
                return

            if response_type == 'OrderBookSuccess':
                logger.info(f'[CANDLE][ORDERBOOK_SUBSCRIBED] ticker={data.get("ticker", "")}')
                return

            if response_type == 'QuotesSuccess':
                logger.info(f'[CANDLE][QUOTES_SUBSCRIBED] ticker={data.get("ticker", "")}')
                return

            if response_type == 'Quotes':
                if self.on_quotes_update:
                    try:
                        self.on_quotes_update(data)
                    except Exception as e:
                        logger.debug(f"[CANDLE][QUOTES_UPDATE][ERROR] {e}")
                return

            # Обновление стакана в реальном времени (передаем в on_orderbook_update, не искажая цену сделок)
            if response_type == 'OrderBook':
                if self.on_orderbook_update:
                    try:
                        self.on_orderbook_update(data)
                    except Exception as e:
                        logger.debug(f"[CANDLE][ORDERBOOK_UPDATE][ERROR] {e}")
                return

            if response_type == 'CandleStick':
                candle = self._parse_candle(data)
                if candle is None:
                    logger.warning('[CANDLE][DROP] Не удалось распарсить CandleStick')
                    return

                msg_tf = str(data.get('timeFrame') or self._timeframe).strip().upper()
                target_tf = str(self._timeframe).strip().upper()
                key = f'{candle.ticker}_{candle.class_code}_{msg_tf}'
                previous = self.last_candles.get(key)
                changed = previous is None or self._has_changed(previous, candle)
                self.last_candles[key] = candle

                if changed:
                    if msg_tf == target_tf:
                        logger.info(
                            f'[CANDLE][RECV] ticker={candle.ticker} '
                            f'classCode={candle.class_code} tf={msg_tf} '
                            f'time={candle.datetime_start.isoformat()} '
                            f'O={candle.open:.4f} H={candle.high:.4f} '
                            f'L={candle.low:.4f} C={candle.close:.4f} V={candle.volume}'
                        )
                        if self.on_candle_update:
                            try:
                                self.on_candle_update(candle)
                            except Exception as exc:
                                logger.exception(f'[CANDLE][CALLBACK][ERROR] {exc}')
                    if self.on_price_update and candle.close > 0:
                        try:
                            self.on_price_update(candle.close)
                        except Exception as exc:
                            logger.debug(f'[CANDLE][PRICE_CALLBACK][ERROR] {exc}')
                return

            if 'errors' in data:
                for error in data.get('errors', []):
                    logger.error(
                        f'[CANDLE][SERVER_ERROR] {error.get("message", "")} '
                        f'code={error.get("code", "")}'
                    )
                return

            logger.debug(f'[CANDLE][WS][MESSAGE] {data}')

        except Exception as exc:
            logger.exception(f'[CANDLE][HANDLE][ERROR] {exc}')

    def _parse_candle(self, data: Dict[str, Any]) -> Optional[Candle]:
        try:
            timestamp_str = data.get('dateTime')
            if not timestamp_str:
                timestamp_str = data.get('dateTimeUtc') or data.get('time')
            if not timestamp_str:
                logger.warning('[CANDLE][PARSE][DROP] отсутствует dateTime/dateTimeUtc/time')
                return None

            timestamp = datetime.fromisoformat(str(timestamp_str).replace('Z', '+00:00'))

            ticker = data.get('ticker', '')
            class_code = data.get('classCode', '')
            if not ticker or not class_code:
                logger.warning(
                    f'[CANDLE][PARSE][DROP] нет ticker/classCode: '
                    f'ticker={ticker!r}, classCode={class_code!r}'
                )
                return None

            return Candle(
                ticker=ticker,
                class_code=class_code,
                interval=self._timeframe_to_minutes(data.get('timeFrame', self._timeframe)),
                open=float(data.get('open', 0)),
                high=float(data.get('high', 0)),
                low=float(data.get('low', 0)),
                close=float(data.get('close', 0)),
                volume=int(data.get('volume', 0)),
                timestamp=timestamp,
                datetime_start=timestamp,
            )
        except Exception as exc:
            logger.error(f'[CANDLE][PARSE][ERROR] {exc}; data={data}')
            return None

    @staticmethod
    def _has_changed(old: Optional[Candle], new: Candle) -> bool:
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

    def _run_sync_websocketApp(self, instruments: List[Dict[str, str]], time_frame: str):
        while self._is_running:
            token = self._fetch_access_token_sync()
            if not token:
                time.sleep(self.reconnect_delay)
                continue

            headers = {'Authorization': f'Bearer {token}'}

            def on_open(ws):
                self.last_reconnect_ts = time.time()
                logger.info('[CANDLE][WS] Соединение с Market Data WS установлено (WebSocketApp)')
                sub_c = {'subscribeType': 0, 'dataType': 1, 'timeFrame': time_frame, 'instruments': instruments}
                ws.send(json.dumps(sub_c))
                if str(time_frame).strip().upper() != 'M1':
                    sub_m1 = {'subscribeType': 0, 'dataType': 1, 'timeFrame': 'M1', 'instruments': instruments}
                    ws.send(json.dumps(sub_m1))
                sub_ob = {'subscribeType': 0, 'dataType': 0, 'depth': 20, 'instruments': instruments}
                ws.send(json.dumps(sub_ob))
                fut_insts = [
                    i for i in instruments
                    if str(i.get('classCode') or '').strip().upper() in ('SPBFUT', 'RFUD', 'SPBF', 'FUT', 'FORTS')
                ]
                quotes_insts = fut_insts if fut_insts else (instruments if self.on_quotes_update else [])
                if quotes_insts:
                    sub_q = {'subscribeType': 0, 'dataType': 3, 'instruments': quotes_insts}
                    ws.send(json.dumps(sub_q))
                logger.info('[CANDLE][WS] Подписка на стакан (depth=20), свечи и Quotes (dataType=3) отправлена')

            def on_msg(ws, message):
                if isinstance(message, bytes):
                    message = message.decode('utf-8')
                try:
                    data = json.loads(message)
                    resp_type = data.get('responseType')
                    if resp_type == 'Quotes':
                        if self.on_quotes_update:
                            try:
                                self.on_quotes_update(data)
                            except Exception as exc:
                                logger.debug(f"[CANDLE][QUOTES_UPDATE][ERROR] {exc}")
                    elif resp_type == 'OrderBook':
                        if self.on_orderbook_update:
                            try:
                                self.on_orderbook_update(data)
                            except Exception as exc:
                                logger.debug(f"[CANDLE][ORDERBOOK_UPDATE][ERROR] {exc}")
                    elif resp_type == 'CandleStick':
                        candle = self._parse_candle(data)
                        if candle:
                            msg_tf = str(data.get('timeFrame') or time_frame).strip().upper()
                            target_tf = str(time_frame).strip().upper()
                            key = f'{candle.ticker}_{candle.class_code}_{msg_tf}'
                            prev = self.last_candles.get(key)
                            changed = prev is None or self._has_changed(prev, candle)
                            self.last_candles[key] = candle
                            if changed:
                                if msg_tf == target_tf and self.on_candle_update:
                                    try:
                                        self.on_candle_update(candle)
                                    except Exception as exc:
                                        logger.debug(f"[CANDLE][CALLBACK][ERROR] {exc}")
                                if self.on_price_update and candle.close > 0:
                                    try:
                                        self.on_price_update(candle.close)
                                    except Exception as exc:
                                        logger.debug(f"[CANDLE][PRICE_CALLBACK][ERROR] {exc}")
                except Exception as exc:
                    logger.debug(f"[CANDLE][WS][ERROR] {exc}")

            def on_err(ws, error):
                logger.error(f'[CANDLE][WS][ERROR] {error}')

            def on_cls(ws, close_status_code, close_msg):
                logger.warning(f'[CANDLE][WS][CLOSED] code={close_status_code}')

            try:
                if websocket is not None:
                    ws_app = websocket.WebSocketApp(
                        self.ws_url,
                        header=headers,
                        on_open=on_open,
                        on_message=on_msg,
                        on_error=on_err,
                        on_close=on_cls,
                    )
                    self.websocket = ws_app
                    ws_app.run_forever(ping_interval=30, ping_timeout=10)
            except Exception as e:
                logger.error(f'[CANDLE][WS] Ошибка WebSocketApp: {e}')

            if not self._is_running:
                break
            time.sleep(self.reconnect_delay)

    def _run_async(self, instruments: List[Dict[str, str]], time_frame: str):
        try:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            self._loop = loop
            loop.run_until_complete(self._subscribe(instruments, time_frame))
        except Exception as exc:
            logger.exception(f'[CANDLE][THREAD][ERROR] {exc}')
        finally:
            if self._loop and not self._loop.is_closed():
                self._loop.close()
            self._loop = None

    def start(self, instruments: List[Dict[str, str]], time_frame: str = 'M1'):
        if self._thread and self._thread.is_alive():
            logger.warning('[CANDLE][START] Подписка уже запущена')
            return

        self._is_running = True
        self.reconnect_attempts = 0
        self._subscriptions = list(instruments)
        self._timeframe = time_frame

        target_fn = self._run_async if websockets is not None else self._run_sync_websocketApp

        self._thread = threading.Thread(
            target=target_fn,
            args=(instruments, time_frame),
            daemon=True,
            name='BCS-CandleSubscriber',
        )
        self._thread.start()
        logger.info(
            f'[CANDLE][START] Запущена подписка: instruments={instruments}, timeFrame={time_frame}'
        )

    def stop(self):
        self._is_running = False
        if self._loop and not self._loop.is_closed():
            try:
                future = asyncio.run_coroutine_threadsafe(self._close_websocket(), self._loop)
                future.result(timeout=3)
            except Exception:
                pass

        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=3)

        self._thread = None
        logger.info('[CANDLE][STOP] Подписка остановлена')

    async def _close_websocket(self):
        if self.websocket:
            try:
                await self.websocket.close()
            except Exception:
                pass
            finally:
                self.websocket = None

    def get_candle(self, ticker: str, class_code: str = 'TQBR') -> Optional[Candle]:
        return self.last_candles.get(f'{ticker}_{class_code}')

    def get_candle_as_dict(self, ticker: str, class_code: str = 'TQBR') -> Optional[Dict[str, Any]]:
        candle = self.get_candle(ticker, class_code)
        return candle.to_dict() if candle else None

    def get_all_candles(self) -> Dict[str, Candle]:
        return self.last_candles.copy()

    def is_running(self) -> bool:
        return bool(self._is_running and self._thread and self._thread.is_alive())
