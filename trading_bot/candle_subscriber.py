# trading_bot/candle_subscriber.py
# Live-candle WebSocket BCS. Основа — рабочий standalone-шаблон.

import asyncio
import json
try:
    import aiohttp
except ImportError:
    aiohttp = None

try:
    import websockets
except ImportError:
    websockets = None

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
    """Подписка на live-свечи BCS через отдельный поток/event loop."""

    def __init__(self, refresh_token: str, on_candle_update: Optional[Callable] = None):
        self.refresh_token = refresh_token
        self.on_candle_update = on_candle_update

        self.access_token: Optional[str] = None
        self.token_expiry: float = 0.0

        self.websocket = None
        self.last_candles: Dict[str, Candle] = {}
        self._is_running = False
        self.reconnect_attempts = 0
        self.reconnect_delay = 5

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

    async def _get_access_token(self, force_refresh: bool = False) -> Optional[str]:
        now = time.time()
        if (
            not force_refresh
            and self.access_token is not None
            and now < self.token_expiry - 300
        ):
            return self.access_token

        if not aiohttp or not websockets:
            logger.debug('[CANDLE] Библиотеки aiohttp/websockets не установлены, подписка на свечи WebSocket отключена.')
            return None

        logger.info('[CANDLE][AUTH] Запрашиваем access-токен для свечей...')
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
                        text = await response.text()
                        logger.error(f'[CANDLE][AUTH][ERROR] HTTP {response.status}: {text}')
                        return None
                    token_data = await response.json()
        except Exception as exc:
            logger.error(f'[CANDLE][AUTH][ERROR] {exc}')
            return None

        self.access_token = token_data.get('access_token')
        self.refresh_token = token_data.get('refresh_token', self.refresh_token)
        expires_in = int(token_data.get('expires_in', 86400))
        self.token_expiry = time.time() + expires_in
        if not self.access_token:
            logger.error('[CANDLE][AUTH][ERROR] В ответе отсутствует access_token')
            return None

        logger.info(f'[CANDLE][AUTH] Access-токен получен, expires_in={expires_in}s')
        return self.access_token

    async def _subscribe(self, instruments: List[Dict[str, str]], time_frame: str = 'M1'):
        self._timeframe = time_frame
        self._subscriptions = list(instruments)

        while self._is_running:
            access_token = await self._get_access_token()
            if not access_token:
                if not aiohttp or not websockets:
                    break
                await asyncio.sleep(self.reconnect_delay)
                continue

            headers = {'Authorization': f'Bearer {access_token}'}
            try:
                attempt = self.reconnect_attempts + 1
                logger.info(
                    f'[CANDLE][WS] Подключение (попытка={attempt}) | '
                    f'instruments={instruments} | timeFrame={time_frame}'
                )

                async with websockets.connect(
                    self.ws_url,
                    additional_headers=headers,
                    ping_interval=30,
                    ping_timeout=10,
                ) as websocket:
                    self.websocket = websocket
                    self.reconnect_attempts = 0
                    logger.info('[CANDLE][WS] Соединение установлено')

                    subscribe_message = {
                        'subscribeType': 0,
                        'dataType': 1,
                        'timeFrame': time_frame,
                        'instruments': instruments,
                    }
                    logger.info(
                        f'[CANDLE][WS] SUBSCRIBE {json.dumps(subscribe_message, ensure_ascii=False)}'
                    )
                    await websocket.send(json.dumps(subscribe_message))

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

            if response_type == 'CandleStick':
                candle = self._parse_candle(data)
                if candle is None:
                    logger.warning('[CANDLE][DROP] Не удалось распарсить CandleStick')
                    return

                key = f'{candle.ticker}_{candle.class_code}'
                previous = self.last_candles.get(key)
                changed = previous is None or self._has_changed(previous, candle)
                self.last_candles[key] = candle

                if changed:
                    logger.info(
                        f'[CANDLE][RECV] ticker={candle.ticker} '
                        f'classCode={candle.class_code} tf={self._timeframe} '
                        f'time={candle.datetime_start.isoformat()} '
                        f'O={candle.open:.4f} H={candle.high:.4f} '
                        f'L={candle.low:.4f} C={candle.close:.4f} V={candle.volume}'
                    )
                    if self.on_candle_update:
                        try:
                            self.on_candle_update(candle)
                        except Exception as exc:
                            logger.exception(f'[CANDLE][CALLBACK][ERROR] {exc}')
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

        self._thread = threading.Thread(
            target=self._run_async,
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
