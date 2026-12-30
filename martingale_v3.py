# -*- coding: utf-8 -*-
"""
Оригинальный скрипт торгового робота: Martingale v3 (BCS Trade API & MOEX TQBR)
Поддерживает запуск напрямую из консоли, параллельный менеджер процессов и работу внутри Docker/Web-контейнера.
Автономный fallback на стандартную библиотеку Python при отсутствии requests/websocket-client.
"""
import json
import sys
import io
import os

_script_dir = os.path.dirname(os.path.abspath(__file__))
if _script_dir and _script_dir not in sys.path:
    sys.path.insert(0, _script_dir)
_parent_dir = os.path.dirname(_script_dir)
if _parent_dir and _parent_dir not in sys.path:
    sys.path.insert(0, _parent_dir)

import argparse
import re
from datetime import datetime, timedelta, time, timezone
import time as time_module
from typing import Dict, Optional, List, Tuple, Literal, Any
import uuid
import ssl
import urllib.request
import urllib.parse
import urllib.error
import logging
from logging.handlers import RotatingFileHandler
import threading
import traceback
import signal
import atexit
import struct
import socket
import base64

# ====================== БРОКЕРСКИЕ АДАПТЕРЫ (UNIFIED BROKER CONNECTOR) ======================
try:
    from trading_bot.adapters import (
        ExchangeAdapterFactory,
        BaseExchangeAdapter,
        MSK_TZ,
        OrderSide,
        OrderType,
        OrderStatus,
        OrderResult,
        TradingSessionAvailability,
        adjust_price_to_step_decimal,
        adjust_quantity_to_lot,
        classify_moex_msk_window,
    )
    from trading_bot.utils import get_market_availability, is_market_open
    HAS_EXCHANGE_ADAPTER = True
except Exception:
    try:
        from adapters import (
            ExchangeAdapterFactory,
            BaseExchangeAdapter,
            MSK_TZ,
            OrderSide,
            OrderType,
            OrderStatus,
            OrderResult,
            TradingSessionAvailability,
            adjust_price_to_step_decimal,
            adjust_quantity_to_lot,
            classify_moex_msk_window,
        )
        from utils import get_market_availability, is_market_open
        HAS_EXCHANGE_ADAPTER = True
    except Exception:
        HAS_EXCHANGE_ADAPTER = False
        MSK_TZ = timezone(timedelta(hours=3))
        def adjust_price_to_step_decimal(price: float, price_step: float = 0.01, scale: Optional[int] = None) -> float:
            step = float(price_step or 0.01)
            return round(round(float(price or 0.0) / step) * step, int(scale if scale is not None else 2))
        def adjust_quantity_to_lot(quantity: int, lot_size: int = 1) -> int:
            lot = max(1, int(lot_size or 1))
            q = max(0, int(quantity or 0))
            return max(1, q // lot) * lot if q > 0 else 0
        def classify_moex_msk_window(now_utc: Optional[datetime] = None):
            return "MSK:UNKNOWN", True, True, "MOEX TQBR"
        TradingSessionAvailability = None
        get_market_availability = None
        is_market_open = None

# ====================== ДИСПЕТЧЕР УВЕДОМЛЕНИЙ ======================
try:
    from trading_bot.common import emit_trading_event, release_unused_memory
except Exception:
    try:
        from common import emit_trading_event, release_unused_memory
    except Exception as _notif_err:
        def emit_trading_event(*args, **kwargs):
            logging.getLogger("martingale").warning(f"⚠️ [NotificationDispatcher] emit_trading_event недоступен: {_notif_err}")
        def release_unused_memory():
            import gc
            gc.collect()

# ====================== ОБЩИЙ SSL КОНТЕКСТ ======================
# Предотвращает фрагментацию кучи и рост RAM при повторной инициализации контекстов OpenSSL
_SHARED_SSL_CONTEXT = None

def get_shared_ssl_context():
    global _SHARED_SSL_CONTEXT
    if _SHARED_SSL_CONTEXT is None:
        _SHARED_SSL_CONTEXT = ssl.create_default_context()
    return _SHARED_SSL_CONTEXT

# ====================== ИСПРАВЛЕНИЕ КОДИРОВКИ ======================
if sys.platform == 'win32':
    try:
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
        sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')
    except Exception:
        pass

# ====================== HTTP / WEBSOCKET COMPATIBILITY LAYER ======================
try:
    import requests
    from requests.adapters import HTTPAdapter
    from urllib3.poolmanager import PoolManager
    HAS_REQUESTS = True
except ImportError:
    HAS_REQUESTS = False

    class MockResponse:
        def __init__(self, status_code, content):
            self.status_code = status_code
            self._content = content

        def json(self):
            return json.loads(self._content.decode('utf-8'))

        @property
        def text(self):
            return self._content.decode('utf-8', errors='replace')

    class UrllibRequestsShim:
        """Легковесный shim для requests на стандартной библиотеке Python"""
        def get(self, url, params=None, headers=None, timeout=10):
            if params:
                query_string = urllib.parse.urlencode(params)
                url = f"{url}?{query_string}" if "?" not in url else f"{url}&{query_string}"
            req = urllib.request.Request(url, headers=headers or {'User-Agent': 'Mozilla/5.0 (Botik-Martingale/3.0)'})
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    return MockResponse(resp.status, resp.read())
            except urllib.error.HTTPError as e:
                return MockResponse(e.code, e.read())
            except Exception as e:
                return MockResponse(500, str(e).encode('utf-8'))

        def post(self, url, json_data=None, data=None, headers=None, timeout=10):
            headers = headers or {'User-Agent': 'Mozilla/5.0 (Botik-Martingale/3.0)'}
            body = None
            if json_data is not None:
                body = json.dumps(json_data).encode('utf-8')
                headers['Content-Type'] = 'application/json'
            elif data is not None:
                if isinstance(data, dict):
                    body = urllib.parse.urlencode(data).encode('utf-8')
                    headers['Content-Type'] = 'application/x-www-form-urlencoded'
                else:
                    body = data
            req = urllib.request.Request(url, data=body, headers=headers, method='POST')
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    return MockResponse(resp.status, resp.read())
            except urllib.error.HTTPError as e:
                return MockResponse(e.code, e.read())
            except Exception as e:
                return MockResponse(500, str(e).encode('utf-8'))

        def delete(self, url, headers=None, timeout=10):
            req = urllib.request.Request(url, headers=headers or {}, method='DELETE')
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    return MockResponse(resp.status, resp.read())
            except urllib.error.HTTPError as e:
                return MockResponse(e.code, e.read())
            except Exception as e:
                return MockResponse(500, str(e).encode('utf-8'))

    requests = UrllibRequestsShim()

try:
    import websocket
    HAS_WEBSOCKET = True
except ImportError:
    HAS_WEBSOCKET = False
    websocket = None

# ====================== ДЕДУПЛИКАЦИЯ И МАСКИРОВАНИЕ ЛОГОВ ======================
class TokenMaskingFilter(logging.Filter):
    """Автоматически маскирует любые секретные токены, ключи и Bearer в записях лога"""
    JWT_PATTERN = re.compile(r'eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]*')
    BEARER_PATTERN = re.compile(r'Bearer\s+[a-zA-Z0-9._-]+', re.IGNORECASE)
    JSON_TOKEN_PATTERN = re.compile(r'"(refresh_token|token|access_token|secret|api_token)":\s*"[^"]+"', re.IGNORECASE)

    def filter(self, record):
        try:
            if isinstance(record.msg, str):
                record.msg = self.mask_secrets(record.msg)
            if record.args:
                if isinstance(record.args, dict):
                    record.args = {k: (self.mask_secrets(v) if isinstance(v, str) else v) for k, v in record.args.items()}
                elif isinstance(record.args, tuple):
                    record.args = tuple(self.mask_secrets(a) if isinstance(a, str) else a for a in record.args)
        except Exception:
            pass
        return True

    @classmethod
    def mask_secrets(cls, text: str) -> str:
        if not isinstance(text, str) or len(text) < 10:
            return text
        text = cls.JWT_PATTERN.sub(lambda m: f"{m.group(0)[:4]}***{m.group(0)[-4:]}" if len(m.group(0)) > 10 else "***", text)
        text = cls.BEARER_PATTERN.sub('Bearer ***MASKED***', text)
        text = cls.JSON_TOKEN_PATTERN.sub(r'"\1": "***"', text)
        return text

class DedupFilter(logging.Filter):
    """Фильтр для удаления дублирующихся логов (защищен от взаимных блокировок и рекурсии)"""
    def __init__(self, flush_interval: int = 10, max_cache: int = 200):
        super().__init__()
        self.last_messages = {}
        self.flush_interval = flush_interval
        self.max_cache = max_cache
        self.last_flush = time_module.time()
        self._lock = threading.RLock()
        self._is_flushing = False
    
    def _normalize_message(self, msg: str) -> str:
        import re
        normalized = re.sub(r'\d{2}:\d{2}:\d{2}', 'XX:XX:XX', msg)
        normalized = re.sub(r'\d+\.\d+', 'X.XX', normalized)
        normalized = re.sub(r'\d+', 'X', normalized)
        return normalized
    
    def _should_dedup(self, msg: str) -> bool:
        # Никогда не фильтровать сводки самого DedupFilter
        if msg.startswith('[DEDUP]') or '[dedup]' in msg.lower():
            return False

        important_patterns = [
            'ошибка', 'error', 'critical', 'критическая',
            'заявка', 'order', 'сделка', 'trade',
            'остановлен', 'stopped', 'запущен', 'started',
            'токен', 'token', 'баланс', 'balance', 'тейк', 'усреднение'
        ]
        msg_lower = msg.lower()
        for pattern in important_patterns:
            if pattern in msg_lower:
                return False
        return True
    
    def filter(self, record):
        try:
            msg = record.getMessage()
            with self._lock:
                if self._is_flushing:
                    return True

            if not self._should_dedup(msg):
                self._flush_if_needed()
                return True
            
            key = self._normalize_message(msg)
            flush_needed = False
            ret = True

            with self._lock:
                if self._is_flushing:
                    return True
                now = time_module.time()
                if key in self.last_messages:
                    entry = self.last_messages[key]
                    entry['count'] += 1
                    entry['last_msg'] = msg
                    entry['last_time'] = now
                    if len(self.last_messages) > self.max_cache or now - self.last_flush > self.flush_interval:
                        flush_needed = True
                    ret = False
                else:
                    self.last_messages[key] = {
                        'count': 1,
                        'first_msg': msg,
                        'last_msg': msg,
                        'first_time': now,
                        'last_time': now,
                        'level': record.levelname
                    }
                    if len(self.last_messages) > self.max_cache:
                        flush_needed = True
                    ret = True

            if flush_needed:
                self._flush()

            return ret
        except Exception:
            return True
    
    def _flush_if_needed(self):
        flush_needed = False
        with self._lock:
            if not self._is_flushing and time_module.time() - self.last_flush > self.flush_interval:
                flush_needed = True
        if flush_needed:
            self._flush()
    
    def _flush(self):
        to_emit = []
        with self._lock:
            if self._is_flushing or not self.last_messages:
                return
            self._is_flushing = True
            try:
                sorted_items = sorted(self.last_messages.items(), key=lambda x: x[1]['first_time'])
                for key, entry in sorted_items:
                    count = entry['count']
                    if count <= 1:
                        continue
                    first_msg = entry['first_msg']
                    level = entry['level'].lower()
                    summary = f"[DEDUP] {first_msg} (повторено {count-1} раз)"
                    to_emit.append((level, summary))
                self.last_messages.clear()
                self.last_flush = time_module.time()
            except Exception:
                self.last_messages.clear()
                self._is_flushing = False
                return

        # Логирование выполняется ВНЕ блокировки, исключая дедлоки
        try:
            root_logger = logging.getLogger("LongBot")
            for level, summary in to_emit:
                getattr(root_logger, level, root_logger.info)(summary)
        finally:
            with self._lock:
                self._is_flushing = False

# ====================== ЛОГИРОВАНИЕ ======================
token_masking_filter = TokenMaskingFilter()

logger = logging.getLogger("LongBot")
logger.setLevel(logging.INFO)
console_handler = logging.StreamHandler(sys.stdout)
console_handler.setLevel(logging.INFO)
console_formatter = logging.Formatter('%(asctime)s UTC [%(levelname)s] %(message)s', datefmt='%Y-%m-%d %H:%M:%S')
console_formatter.converter = time_module.gmtime
console_handler.setFormatter(console_formatter)
console_handler.addFilter(token_masking_filter)
logger.addHandler(console_handler)
logger.propagate = False

# Единый форматтер для корневого логгера
root_logger = logging.getLogger()
if not root_logger.handlers:
    root_logger.addHandler(console_handler)
    root_logger.setLevel(logging.INFO)

file_handler = None
try:
    os.makedirs('logs', mode=0o700, exist_ok=True)
    os.makedirs('state', mode=0o700, exist_ok=True)
    try:
        os.chmod('logs', 0o700)
        os.chmod('state', 0o700)
    except Exception:
        pass

    log_path = 'logs/long_bot.log'
    try:
        file_handler = RotatingFileHandler(log_path, maxBytes=5*1024*1024, backupCount=3, encoding='utf-8')
    except (PermissionError, OSError):
        log_path = f'logs/long_bot_{os.getpid()}.log'
        file_handler = RotatingFileHandler(log_path, maxBytes=5*1024*1024, backupCount=2, encoding='utf-8')
    
    try:
        if os.path.exists(log_path):
            os.chmod(log_path, 0o600)
    except Exception:
        pass

    file_handler.setLevel(logging.INFO)
    file_fmt = logging.Formatter('%(asctime)s UTC - %(name)s - %(levelname)s - %(message)s', datefmt='%Y-%m-%d %H:%M:%S')
    file_fmt.converter = time_module.gmtime
    file_handler.setFormatter(file_fmt)
    file_handler.addFilter(token_masking_filter)
    logger.addHandler(file_handler)
except Exception as log_err:
    logger.warning(f"⚠️ Не удалось подключить запись в файл logs/long_bot.log ({log_err}). Логирование продолжается в консоль.")

EXTERNAL_LOGGERS = (
    "BCSAdapter",
    "TinkoffAdapter",
    "FinamAdapter",
    "AlorAdapter",
    "PaperAdapter",
    "AdapterFactory",
    "ExchangeAdapterFactory",
    "TinkoffGrpc",
    "TradingBot",
)

def configure_external_loggers():
    """
    Перенаправляет INFO+ логи брокерских адаптеров и потоковых подписчиков (TradingBot)
    в stdout (console_handler) и logs/long_bot.log без дублирования и потери сообщений < WARNING.
    """
    for ext_name in EXTERNAL_LOGGERS:
        ext_log = logging.getLogger(ext_name)
        ext_log.setLevel(logging.INFO)
        for h in list(ext_log.handlers):
            is_console = isinstance(h, logging.StreamHandler) and not isinstance(h, RotatingFileHandler)
            is_default_tb_file = isinstance(h, RotatingFileHandler) and os.path.basename(getattr(h, "baseFilename", "")) == "trading_bot.log"
            if is_console or is_default_tb_file:
                try:
                    h.close()
                except Exception:
                    pass
                ext_log.removeHandler(h)
        if console_handler not in ext_log.handlers:
            ext_log.addHandler(console_handler)
        if file_handler is not None and file_handler not in ext_log.handlers:
            ext_log.addHandler(file_handler)
        ext_log.propagate = False

configure_external_loggers()

dedup_filter = DedupFilter(flush_interval=60)
logger.addFilter(dedup_filter)


# ====================== WEBSOCKET КЛИЕНТ КОТИРОВОК БКС (M1 СВЕЧИ) ======================
class BcsMarketDataWsClient:
    """
    Автономный WebSocket-клиент котировок БКС (trade-api-market-data-connector).
    Подключается по wss://ws.broker.ru/trade-api-market-data-connector/api/v1/market-data/ws
    Подписывается на минутные свечи (M1) для мгновенного отслеживания цены закрытия (close).
    НЕ логирует свечи в файл или консоль, чтобы исключить замусоривание логов системы.
    Вся работа выполняется в фоновом демоническом потоке (daemon thread).
    """
    WS_HOST = "ws.broker.ru"
    WS_PORT = 443
    WS_PATH = "/trade-api-market-data-connector/api/v1/market-data/ws"

    def __init__(self, token_provider, ticker: str, class_code: str = "TQBR", on_price_update=None):
        self.token_provider = token_provider
        self.ticker = ticker.strip().upper()
        self.class_code = class_code.strip().upper() or "TQBR"
        self.on_price_update = on_price_update
        self.is_running = False
        self.is_connected = False
        self.last_price: float = 0.0
        self.last_update_time: float = 0.0
        self.thread: Optional[threading.Thread] = None
        self._sock = None

    def start(self):
        if self.is_running:
            return
        self.is_running = True
        self.thread = threading.Thread(target=self._run_loop, name=f"BcsWs-{self.ticker}", daemon=True)
        self.thread.start()

    def stop(self):
        self.is_running = False
        self.is_connected = False
        if self._sock:
            try:
                self._sock.close()
            except Exception:
                pass

    @staticmethod
    def _encode_frame(payload: bytes, opcode: int = 0x1) -> bytes:
        b0 = 0x80 | (opcode & 0x0F)
        length = len(payload)
        mask = os.urandom(4)
        if length <= 125:
            hdr = bytes([b0, 0x80 | length]) + mask
        elif length <= 65535:
            hdr = bytes([b0, 0x80 | 126]) + struct.pack('!H', length) + mask
        else:
            hdr = bytes([b0, 0x80 | 127]) + struct.pack('!Q', length) + mask
        masked = bytearray(length)
        for i in range(length):
            masked[i] = payload[i] ^ mask[i % 4]
        return hdr + bytes(masked)

    def _read_bytes(self, sock, n: int) -> bytes:
        buf = bytearray()
        while len(buf) < n:
            if not self.is_running:
                raise ConnectionResetError("Остановлен клиентом")
            try:
                chunk = sock.recv(n - len(buf))
                if not chunk:
                    raise ConnectionResetError("Удаленный сервер закрыл сокет")
                buf.extend(chunk)
            except socket.timeout:
                continue
        return bytes(buf)

    def _read_frame(self, sock) -> Tuple[int, bytes]:
        b0_b1 = self._read_bytes(sock, 2)
        b0, b1 = b0_b1[0], b0_b1[1]
        opcode = b0 & 0x0F
        is_masked = bool(b1 & 0x80)
        length = b1 & 0x7F
        if length == 126:
            len_bytes = self._read_bytes(sock, 2)
            length = struct.unpack('!H', len_bytes)[0]
        elif length == 127:
            len_bytes = self._read_bytes(sock, 8)
            length = struct.unpack('!Q', len_bytes)[0]

        mask = None
        if is_masked:
            mask = self._read_bytes(sock, 4)

        payload = self._read_bytes(sock, length) if length > 0 else b''
        if is_masked and mask:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        return opcode, payload

    def _run_loop(self):
        reconnect_delay = 3.0
        while self.is_running:
            token = self.token_provider.get_valid_token() if hasattr(self.token_provider, 'get_valid_token') else None
            if not token:
                time_module.sleep(reconnect_delay)
                continue

            sock = None
            try:
                raw_sock = socket.create_connection((self.WS_HOST, self.WS_PORT), timeout=8.0)
                raw_sock.settimeout(2.0)
                ctx = get_shared_ssl_context()
                sock = ctx.wrap_socket(raw_sock, server_hostname=self.WS_HOST)
                self._sock = sock

                key = base64.b64encode(os.urandom(16)).decode('ascii')
                handshake_req = (
                    f"GET {self.WS_PATH} HTTP/1.1\r\n"
                    f"Host: {self.WS_HOST}\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Key: {key}\r\n"
                    "Sec-WebSocket-Version: 13\r\n"
                    f"Authorization: Bearer {token}\r\n"
                    "User-Agent: Botik-Martingale/3.0\r\n\r\n"
                )
                sock.sendall(handshake_req.encode('utf-8'))

                # Чтение ответа HTTP 101
                resp_buf = bytearray()
                while b'\r\n\r\n' not in resp_buf:
                    if not self.is_running:
                        break
                    try:
                        chunk = sock.recv(512)
                        if not chunk:
                            break
                        resp_buf.extend(chunk)
                    except socket.timeout:
                        continue

                if b' 101 ' not in resp_buf:
                    status_line = resp_buf.split(b'\r\n')[0].decode('utf-8', errors='ignore') if resp_buf else 'нет ответа'
                    time_module.sleep(reconnect_delay)
                    reconnect_delay = min(15.0, reconnect_delay * 1.5)
                    continue

                self.is_connected = True
                reconnect_delay = 3.0

                # Отправка подписки на свечи M1
                sub_msg = json.dumps({
                    "subscribeType": 0,
                    "dataType": 1,
                    "timeFrame": "M1",
                    "instruments": [{"ticker": self.ticker, "classCode": self.class_code}]
                }).encode('utf-8')
                sock.sendall(self._encode_frame(sub_msg, opcode=0x1))

                last_ping = time_module.time()

                # Цикл чтения входящих сообщений
                while self.is_running:
                    now = time_module.time()
                    # Keepalive ping каждые 25 сек
                    if now - last_ping > 25.0:
                        try:
                            sock.sendall(self._encode_frame(b'', opcode=0x9))
                            last_ping = now
                        except Exception:
                            break

                    try:
                        opcode, payload = self._read_frame(sock)
                    except socket.timeout:
                        continue
                    except Exception:
                        break

                    if opcode == 0x8:  # Close
                        break
                    elif opcode == 0x9:  # Server Ping -> Pong
                        try:
                            sock.sendall(self._encode_frame(payload, opcode=0xA))
                        except Exception:
                            break
                    elif opcode == 0xA:  # Pong
                        continue
                    elif opcode == 0x1:  # Text JSON
                        try:
                            data = json.loads(payload.decode('utf-8', errors='ignore'))
                            r_type = data.get('responseType')
                            if r_type == 'CandleStick':
                                # ЧИСТЫЕ ЛОГИ: свечи НЕ логируются в файл или консоль
                                close_val = data.get('close')
                                if close_val is not None and float(close_val) > 0:
                                    p = float(close_val)
                                    self.last_price = p
                                    self.last_update_time = time_module.time()
                                    if self.on_price_update:
                                        self.on_price_update(p)
                            elif r_type == 'CandleStickSuccess':
                                logger.info(f"🟢 [{self.ticker}] WebSocket котировок БКС успешно подключен (M1 свечи {self.class_code}).")
                            elif 'errors' in data:
                                err_info = data.get('errors')
                                logger.warning(f"⚠️ [{self.ticker}] Сообщение от WebSocket БКС: {err_info}")
                        except Exception:
                            pass

            except Exception as conn_err:
                if self.is_connected:
                    self.is_connected = False
                    logger.warning(f"⚠️ [{self.ticker}] Разрыв WebSocket БКС ({conn_err}). Активирован резервный поток MOEX ISS...")
            finally:
                self.is_connected = False
                if sock:
                    try:
                        sock.close()
                    except Exception:
                        pass
                self._sock = None

            if self.is_running:
                time_module.sleep(reconnect_delay)
                reconnect_delay = min(15.0, reconnect_delay * 1.5)


# # Legacy BcsPortfolioWsClient удалён: портфель синхронизируется через BcsAdapter.


# ====================== ТОРГОВЫЙ КЛАСС РОБОТА ======================
class LongBot:
    def __init__(
        self,
        config: Dict,
        token: Optional[str] = None,
        bot_id: Optional[str] = None,
        workdir: Optional[str] = None,
        user_id: Optional[str] = None,
        adapter: Optional[Any] = None,
        backtest_mode: bool = False,
    ):
        self.bot_id = bot_id or config.get('id', str(uuid.uuid4())[:8])
        self.user_id: Optional[str] = (
            str(user_id or config.get('userId') or config.get('user_id') or '').strip()
            or os.environ.get('USER_ID', '').strip()
            or None
        )
        self.name = config.get('name', f"Робот {config.get('ticker', 'TQBR')}")
        self.ticker = config.get('ticker', 'SBER')
        # ВСЕГДА используем TQBR (primaryBoard игнорируется согласно требованиям):
        self.class_code = 'TQBR'
        self.E = float(config.get('E', 50000))
        self.P = float(config.get('P', 1.0))
        self.C = float(config.get('C', 0.8))
        self.Z = float(config.get('Z', 0.8))
        raw_risk_mode = str(config.get('riskMode') or config.get('risk_mode') or 'low').strip().lower()
        self.risk_mode: str = 'high' if raw_risk_mode == 'high' else 'low'
        self.max_steps: int = 4 if self.risk_mode == 'high' else 0
        if self.risk_mode == 'high':
            # Высокий риск: фиксированный множитель C=1.0 (5 равных долей по 20%), P в [5..20%], Z в [5..30%]
            self.C = 1.0
            self.P = min(20.0, max(5.0, self.P))
            self.Z = min(30.0, max(5.0, self.Z))
        raw_ot = str(config.get('orderType', 'market') or 'market').strip().lower()
        self._configured_order_type: str = raw_ot if raw_ot in ('market', 'limit') else 'market'
        self._session_limit_override: bool = False
        self._market_reject_count: int = 0
        self._last_session_key: Optional[str] = None
        self.order_type: str = self._configured_order_type
        self.refresh_token = (token or config.get('token', '')).strip()
        self.backtest_mode: bool = bool(
            backtest_mode
            or config.get('backtest_mode')
            or str(config.get('broker', '')).strip().lower() == 'backtest'
            or (adapter is not None and getattr(adapter, 'broker_id', '') == 'backtest')
        )
        self._backtest_trades: List[Dict[str, Any]] = []

        # Изолированный рабочий каталог робота (Идея №4: workdir sandbox)
        self.workdir = (workdir or config.get('workdir', '')).strip()
        if not self.workdir:
            self.workdir = os.path.join(os.getcwd(), 'bot_data', self.bot_id)
        if not self.backtest_mode:
            try:
                os.makedirs(self.workdir, mode=0o700, exist_ok=True)
                try:
                    os.chmod(self.workdir, 0o700)
                except Exception:
                    pass
            except Exception as e:
                logger.warning(f"⚠️ [{self.name}] Ошибка создания каталога workdir {self.workdir}: {e}")

            # Гарантия взаимного исключения: захват bot.pid с проверкой живого процесса в ОС
            self._acquire_pid_lock()
            atexit.register(self._release_pid_lock)

        self.lot_size = 1
        self.price_step = 0.01
        self.scale = 2
        self.current_step = 0
        self.current_quantity = 0
        self.average_price = 0.0
        self.current_invested = 0.0
        self.last_trade_price = 0.0
        self.last_trade_quantity = 0
        self.position_open = False
        self.total_realized_profit = 0.0
        self.cycles_completed = 0
        self.last_order_id = ""
        self.next_order_retry_time = 0.0
        self._last_low_balance_warn = 0.0
        self.pending_averaging_client_order_id: Optional[str] = None
        self.pending_start_client_order_id: Optional[str] = None
        self.pending_averaging_order: Optional[Dict[str, Any]] = None
        self.pending_tp_order: Optional[Dict[str, Any]] = None
        self.network_error_count: int = 0

        # Стартовая сумма M и количество лотов из мастера/конфигурации:
        self.start_amount: float = float(
            config.get('startAmountM', 0.0)
            or config.get('startAmount', 0.0)
            or config.get('start_amount', 0.0)
            or 0.0
        )
        self.start_lots: int = int(config.get('startLots', 0) or config.get('start_lots', 0) or 0)

        # Защита от проскальзывания при открытии первой позиции (Шаг 0)
        self.max_start_price_deviation: float = float(config.get('maxStartPriceDeviation', 0.005))
        self.start_order_timeout: float = float(config.get('startOrderTimeout', 30.0))

        self.is_running = True
        self.cached_price = 0.0
        self.price_source = "moex_iss"
        self._stream_price_update_time: float = 0.0
        self.bcs_ws_client: Optional[BcsMarketDataWsClient] = None
        self.bcs_ws_started: bool = False
        self.paper_mode = not bool(self.refresh_token and len(self.refresh_token) > 20)
        self.free_cash = None

        self._last_schedule_log_time = 0.0
        self._last_logged_schedule_reason = None
        self._last_saved_market_status = None
        self._last_offhours_save_time = 0.0
        self._trading_schedule_cache: Optional[Dict[str, Any]] = None
        self._trading_schedule_cache_key: Optional[Tuple[str, str, str]] = None
        self._trading_schedule_cache_time: float = 0.0
        self._trading_schedule_closed_reason: Optional[str] = None
        self._avail_cache: Optional[Tuple[bool, str]] = None
        self._avail_cache_key: Optional[str] = None
        self._avail_cache_time: float = 0.0
        self._rest_rate_limited_until: float = 0.0
        self._rest_night_block_start_hour: float = 21.0
        self._rest_night_block_end_hour: float = 3.0
        self._last_schedule_reason = ""

        # 1. Восстанавливаем сохраненное локальное состояние (накопленный профит, история шагов)
        if not self.backtest_mode:
            self._restore_saved_state()

        # 2. Инициализация брокерской обертки (ExchangeAdapterFactory)
        self.broker = str(config.get('broker', 'bcs')).strip().lower()
        self.account_id = str(config.get('accountId') or config.get('brokerAccountId') or '').strip()
        self.adapter = adapter

        if self.adapter is None and HAS_EXCHANGE_ADAPTER:
            try:
                self.adapter = ExchangeAdapterFactory.create(
                    broker=self.broker,
                    token=self.refresh_token,
                    account_id=self.account_id,
                    workdir=self.workdir
                )
                logger.info(f"[{self.name}] 🔌 Подключена брокерская обертка: {self.adapter.broker_name} (ID: {self.adapter.broker_id})")
            except Exception as e:
                logger.warning(f"⚠️ [{self.name}] Ошибка создания адаптера {self.broker}: {e}")

        # Авторизация через брокерскую обертку
        if self.adapter:
            auth_ok = self.adapter.authenticate()
            if auth_ok:
                is_paper_adapter = getattr(self.adapter, "broker_id", "") == "paper"
                mode_tag = "PAPER" if is_paper_adapter else "LIVE"
                logger.info(f"🟢 [{self.name}] БРОКЕРСКАЯ ОБЕРТКА '{self.adapter.broker_name}' АВТОРИЗОВАНА ({mode_tag})")
                bal = self.adapter.get_balance(force_refresh=True)
                if bal is not None:
                    self.free_cash = bal.available
                    logger.info(f"💰 [{self.name}] Баланс {self.adapter.broker_name}: {self.free_cash:,.2f} ₽")
                self.paper_mode = False
            else:
                if self.broker not in ('paper', 'simulation', 'demo'):
                    logger.warning(f"⚠️ [{self.name}] Не удалось авторизоваться в {self.adapter.broker_name}. Робот переведен в локальный симулятор.")
                self.paper_mode = True

        # Запуск WebSocket котировок БКС (M1) через единый BcsAdapter, если активна позиция
        if self.broker == "bcs" and not self.paper_mode and self.adapter and self.position_open:
            self.start_bcs_websocket()

        # Если брокер Финам и есть авторизованный адаптер, запускаем официальный Finam gRPC / WebSocket стрим
        if self.broker == "finam" and not self.paper_mode and self.adapter:
            try:
                try:
                    from trading_bot.finam_subscriber import FinamStreamSubscriber
                except ImportError:
                    from finam_subscriber import FinamStreamSubscriber
                if FinamStreamSubscriber:
                    token_provider = getattr(self.adapter, "get_jwt_token", None) or (lambda: getattr(self.adapter, "jwt_token", "") or self.refresh_token)
                    acc_id = getattr(self.adapter, "client_id", None) or self.account_id
                    def _on_finam_price(p: float):
                        if p and p > 0:
                            self.cached_price = p
                            self.price_source = "finam_ws"
                            self._stream_price_update_time = time_module.time()
                            if hasattr(self.adapter, "update_cached_stream_price"):
                                self.adapter.update_cached_stream_price(p, ticker=self.ticker)

                    self.finam_ws_client = FinamStreamSubscriber(
                        token_provider=token_provider,
                        account_id=acc_id,
                        on_price_update=_on_finam_price,
                        adapter=self.adapter
                    )
                    self.finam_ws_client.start([{"ticker": self.ticker}], time_frame="M1")
                    self.adapter.stream_subscriber = self.finam_ws_client
                    logger.info(f"⚡ [{self.name}] Запущен официальный gRPC / WebSocket стрим Финам для {self.ticker}")
            except Exception as e:
                logger.warning(f"⚠️ [{self.name}] Не удалось инициализировать стрим Финам: {e}")

        # Если брокер Т-Банк (Т-Инвестиции) и есть авторизованный адаптер, запускаем двунаправленный gRPC / WebSocket поток
        if self.broker in ("tinkoff", "tbank") and not self.paper_mode and self.adapter:
            try:
                try:
                    from trading_bot.tinkoff_subscriber import TinkoffStreamSubscriber
                except ImportError:
                    from tinkoff_subscriber import TinkoffStreamSubscriber
                if TinkoffStreamSubscriber:
                    token = getattr(self.adapter, "api_token", "") or self.refresh_token
                    def _on_tbank_price(p: float):
                        if p and p > 0:
                            self.cached_price = p
                            self.price_source = "tbank_ws"
                            self._stream_price_update_time = time_module.time()
                            if hasattr(self.adapter, "update_cached_stream_price"):
                                self.adapter.update_cached_stream_price(p, ticker=self.ticker)

                    self.tinkoff_ws_client = TinkoffStreamSubscriber(
                        token=token,
                        on_price_update=_on_tbank_price,
                        adapter=self.adapter
                    )
                    self.tinkoff_ws_client.start([{"ticker": self.ticker}], time_frame="M1")
                    self.adapter.stream_subscriber = self.tinkoff_ws_client
                    logger.info(f"⚡ [{self.name}] Запущен двунаправленный gRPC / WebSocket стрим Т-Инвестиций для {self.ticker}")
            except Exception as e:
                logger.warning(f"⚠️ [{self.name}] Не удалось инициализировать стрим Т-Инвестиций: {e}")

        # 3. Загрузка характеристик акции и первичной котировки (чтобы даже в нерабочее время last_price не сбрасывался в 0.0)
        self._load_instrument_info()
        if self.cached_price <= 0:
            try:
                init_p = self.get_current_price()
                if (not init_p or init_p <= 0) and self.average_price > 0:
                    self.cached_price = self.average_price
            except Exception:
                if self.average_price > 0:
                    self.cached_price = self.average_price

        # 4. Preflight Check: проверка реального счета у брокера
        self.preflight_passed = False
        if self.adapter and not self.paper_mode:
            self.run_preflight(max_retries=5, retry_delay=1.5)
        else:
            self.preflight_passed = True

        broker_title = self.adapter.broker_name if self.adapter else "СЕРВЕРНЫЙ СИМУЛЯТОР"
        is_paper_adapter = bool(self.adapter and getattr(self.adapter, "broker_id", "") == "paper")
        mode_desc = (
            "СИМУЛЯТОР (PaperAdapter / MOEX ISS)"
            if is_paper_adapter
            else ("LIVE (" + broker_title + ")" if not self.paper_mode else "СЕРВЕРНЫЙ СИМУЛЯТОР")
        )
        logger.info(f"[{self.name}] Инициализирован в {self.workdir}: Тикер={self.ticker}, Бюджет={self.E:,.0f} ₽, Шаг P=-{self.P}%, Профит Z=+{self.Z}%, Режим={mode_desc}")
        self._last_memory_trim_time = time_module.time()
        if not self.backtest_mode:
            release_unused_memory()

    def _is_pid_alive(self, pid: int) -> bool:
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False

    def _acquire_pid_lock(self):
        """Гарантирует, что в данном workdir работает только один процесс (Mutual Exclusion)"""
        pid_file = os.path.join(self.workdir, "bot.pid")
        my_pid = os.getpid()
        if os.path.exists(pid_file):
            try:
                with open(pid_file, 'r', encoding='utf-8') as pf:
                    old_pid_str = pf.read().strip()
                if old_pid_str.isdigit():
                    old_pid = int(old_pid_str)
                    if old_pid != my_pid and self._is_pid_alive(old_pid):
                        logger.error(
                            f"❌ [{self.name}] [PID LOCK] Процесс робота с PID {old_pid} уже активен в каталоге {self.workdir}! "
                            f"Запуск дублирующего процесса отменен во избежание задвоения сделок на бирже."
                        )
                        sys.exit(1)
            except Exception as e:
                logger.warning(f"⚠️ [{self.name}] Проверка bot.pid: {e}")

        try:
            with open(pid_file, 'w', encoding='utf-8') as pf:
                pf.write(str(my_pid))
            try:
                os.chmod(pid_file, 0o600)
            except Exception:
                pass
        except Exception as e:
            logger.warning(f"⚠️ [{self.name}] Не удалось сохранить bot.pid: {e}")

    def _release_pid_lock(self):
        """Очистка bot.pid при завершении работы процесса"""
        pid_file = os.path.join(self.workdir, "bot.pid")
        try:
            if os.path.exists(pid_file):
                with open(pid_file, 'r', encoding='utf-8') as pf:
                    stored_pid = pf.read().strip()
                if stored_pid == str(os.getpid()):
                    os.remove(pid_file)
        except Exception:
            pass

    def _restore_saved_state(self):
        """Восстанавливает состояние сетки и позиции при перезапуске процесса бота"""
        workdir_state = os.path.join(self.workdir, "state.json")
        legacy_state = f"state/bot_{self.bot_id}_state.json"

        state_file = None
        saved = None
        if os.path.exists(workdir_state):
            state_file = workdir_state
        elif os.path.exists(legacy_state):
            state_file = legacy_state

        if state_file:
            try:
                with open(state_file, 'r', encoding='utf-8') as f:
                    saved = json.load(f)
            except Exception:
                saved = None

        if not saved:
            # Попытка восстановить состояние из PostgreSQL через локальный API
            try:
                import urllib.request
                req_url = f"http://127.0.0.1:{self._get_internal_api_port()}/api/internal/bots/{self.bot_id}/state"
                req = urllib.request.Request(req_url, headers={'User-Agent': 'Botik-Process/1.0', 'X-Internal-Secret': os.environ.get('INTERNAL_API_SECRET', '')})
                with urllib.request.urlopen(req, timeout=1.5) as resp:
                    if resp.status == 200:
                        data = json.loads(resp.read().decode('utf-8'))
                        if data.get('success') and data.get('state'):
                            saved = data.get('state')
                            state_file = "PostgreSQL (База данных)"
            except Exception:
                pass

        if not saved:
            return

        try:
            self.pnl_bug_20261102_fixed = bool(saved.get('pnl_bug_20261102_fixed', False))
            saved_last_p = float(saved.get('last_price', 0.0) or 0.0)
            if saved_last_p > 0:
                self.cached_price = saved_last_p

            if saved.get('ticker') == self.ticker and saved.get('position_open'):
                self.position_open = True
                self.current_step = int(saved.get('current_step', self.current_step))
                self.current_quantity = int(saved.get('current_quantity', self.current_quantity))
                self.average_price = float(saved.get('average_price', self.average_price))
                self.current_invested = float(saved.get('current_invested', self.current_invested))
                self.last_trade_price = float(saved.get('last_trade_price', self.last_trade_price))
                saved_last_qty = int(saved.get('last_trade_quantity', 0) or 0)
                self.last_trade_quantity = saved_last_qty if (0 < saved_last_qty <= self.current_quantity) else int(saved.get('current_quantity', self.current_quantity))
                self.total_realized_profit = float(saved.get('total_realized_profit', self.total_realized_profit))
                self.cycles_completed = int(saved.get('cycles_completed', self.cycles_completed))
                self.last_order_id = str(saved.get('last_order_id', self.last_order_id))
                if saved.get('last_trade_at'):
                    self.last_trade_at = str(saved.get('last_trade_at'))
                self.pending_averaging_client_order_id = saved.get('pending_averaging_client_order_id')
                p_avg = saved.get('pending_averaging_order')
                self.pending_averaging_order = dict(p_avg) if isinstance(p_avg, dict) else None
                p_tp = saved.get('pending_tp_order')
                self.pending_tp_order = dict(p_tp) if isinstance(p_tp, dict) else None

                # Автоматическая коррекция искаженной средней цены (если была поделена на кол-во акций)
                if self.current_quantity > 1 and self.average_price > 0:
                    last_p = float(saved.get('last_price', 0.0) or 0.0)
                    if last_p > 0 and abs(self.average_price - last_p) / last_p > 0.25:
                        if abs((self.average_price * self.current_quantity) - last_p) / last_p <= 0.15:
                            self.average_price = round(self.average_price * self.current_quantity, 4)
                            self.last_trade_price = self.average_price
                            self.current_invested = round(self.current_quantity * self.average_price, 2)

                if self.cached_price <= 0 and self.average_price > 0:
                    self.cached_price = self.average_price

                logger.info(f"🔄 [{self.name}] Восстановлено локальное состояние: шаг {self.current_step}, объем {self.current_quantity} шт., средняя {self._fmt_price(self.average_price)} ₽ (из {state_file})")
            elif 'total_realized_profit' in saved:
                self.total_realized_profit = float(saved.get('total_realized_profit', 0.0))
                self.cycles_completed = int(saved.get('cycles_completed', 0))
        except Exception as e:
            logger.warning(f"⚠️ [{self.name}] Ошибка чтения файла сохраненного состояния {state_file}: {e}")

    def adjust_price_to_step(self, price: float) -> float:
        """Выравнивает цену строго по шагу price_step инструмента через Decimal."""
        return adjust_price_to_step_decimal(
            price,
            price_step=float(getattr(self, 'price_step', 0.01) or 0.01),
            scale=getattr(self, 'scale', None),
        )

    def _fmt_price(self, price: float) -> str:
        val = float(price or 0.0)
        prec = max(2, int(getattr(self, 'scale', 2) or 2))
        if prec == 2 and val > 0 and abs(val - round(val, 2)) > 1e-5:
            prec = 4
        return f"{val:.{prec}f}"

    def adjust_quantity_to_lot(self, quantity: int) -> int:
        """Выравнивает количество акций до кратности лоту инструмента."""
        return adjust_quantity_to_lot(quantity, lot_size=int(getattr(self, 'lot_size', 1) or 1))

    def _broker_get_position(self, force_refresh: bool = False) -> Tuple[Optional[float], Optional[float]]:
        """Возвращает (quantity, average_price) из брокерского адаптера"""
        if self.adapter and not self.paper_mode:
            if not force_refresh and not self._rest_request_allowed():
                return (float(self.current_quantity), float(self.average_price)) if self.position_open else (0.0, 0.0)
            try:
                qty, avg = self.adapter.get_position(self.ticker, force_refresh=force_refresh)
                return qty, avg
            except Exception as e:
                logger.debug(f"[{self.name}] Ошибка получения позиции через адаптер: {e}")
                return None, None
        return (float(self.current_quantity), float(self.average_price)) if self.position_open else (0.0, 0.0)

    def _broker_get_balance(self, force_refresh: bool = False) -> Optional[float]:
        """Возвращает доступный рублевый баланс из брокерского адаптера"""
        if self.adapter and not self.paper_mode:
            if not force_refresh and not self._rest_request_allowed():
                return self.free_cash
            try:
                bal = self.adapter.get_balance(force_refresh=force_refresh)
                if bal is not None:
                    return bal.available
            except Exception as e:
                logger.debug(f"[{self.name}] Ошибка получения баланса через адаптер: {e}")
        return None

    def _broker_send_order(self, side: str, qty: int, price: float, cid: Optional[str] = None) -> Tuple[bool, str, Optional[str], Dict[str, Any]]:
        """Отправляет ордер через брокерский адаптер"""
        order_side_str = side.upper()
        adj_qty = self.adjust_quantity_to_lot(qty)
        adj_price = self.adjust_price_to_step(price)
        eff_type = self.effective_order_type()
        self.cached_price = 0.0
        if self.adapter and hasattr(self.adapter, "invalidate_price_cache"):
            try:
                self.adapter.invalidate_price_cache()
            except Exception:
                pass
        if self.adapter and not self.paper_mode:
            order_side = OrderSide.BUY if order_side_str == "BUY" else OrderSide.SELL
            if eff_type == "market":
                res = self.adapter.place_market_order(self.ticker, order_side, adj_qty, client_order_id=cid)
            else:
                res = self.adapter.place_limit_order(self.ticker, order_side, adj_qty, adj_price, client_order_id=cid)
            status_code = 0
            if res.status and res.status.is_filled():
                status_code = 2
            elif res.status == OrderStatus.PARTIALLY_FILLED:
                status_code = 1
            elif res.status == OrderStatus.CANCELLED:
                status_code = 4
            elif res.status == OrderStatus.REJECTED:
                status_code = 8
            exec_info = {
                "status_code": status_code,
                "executedQuantity": float(res.executed_qty or 0.0) if status_code != 2 else float(res.executed_qty or adj_qty),
                "averagePrice": float(res.avg_price or adj_price),
                "orderId": res.order_id,
            }
            return res.success, res.order_id or cid or "", res.error_message, exec_info
        else:
            oid = f"sim_{uuid.uuid4().hex[:8]}"
            sim_price = adj_price if eff_type == "limit" else float(price)
            return True, oid, None, {"status_code": 2, "executedQuantity": float(adj_qty), "averagePrice": sim_price, "orderId": oid}

    def _broker_get_order_status(self, cid_or_oid: str) -> Optional[Dict[str, Any]]:
        """Запрашивает статус ордера из брокерского адаптера"""
        if self.adapter and not self.paper_mode:
            res = self.adapter.get_order_status(cid_or_oid, client_order_id=cid_or_oid)
            if res:
                code = 0
                if res.status and res.status.is_filled():
                    code = 2
                elif res.status == OrderStatus.PARTIALLY_FILLED:
                    code = 1
                elif res.status == OrderStatus.CANCELLED:
                    code = 4
                elif res.status == OrderStatus.REJECTED:
                    code = 8
                return {
                    "status_code": code,
                    "executedQuantity": res.executed_qty,
                    "averagePrice": res.avg_price,
                    "orderId": res.order_id
                }
            return None
        return None

    def _broker_cancel_order(self, order_id_or_cid: str) -> bool:
        """Отменяет активный ордер через адаптер брокера"""
        if not order_id_or_cid:
            return False
        if self.adapter and not self.paper_mode:
            try:
                return bool(self.adapter.cancel_order(order_id_or_cid))
            except Exception as e:
                logger.debug(f"[{self.name}] Ошибка отмены заявки через адаптер: {e}")
                return False
        return True

    def _broker_get_active_orders(self, ticker: Optional[str] = None, force_refresh: bool = False) -> List[Dict[str, Any]]:
        """
        Запрашивает список активных неисполненных заявок по тикеру от текущего брокера.
        Возвращает стандартизированный список словарей:
        [{"order_id": str, "client_order_id": str, "ticker": str, "quantity": int, "price": float}]
        """
        clean = (ticker or self.ticker or "").strip().upper()
        res = []
        if self.adapter and not self.paper_mode:
            if not force_refresh and not self._rest_request_allowed():
                return []
            try:
                ad_orders = self.adapter.get_active_orders(clean)
                for ord_res in ad_orders:
                    res.append({
                        "order_id": ord_res.order_id,
                        "client_order_id": ord_res.client_order_id,
                        "ticker": clean,
                        "quantity": int(ord_res.executed_qty) or 0,
                        "price": ord_res.avg_price or 0.0,
                    })
            except Exception as e:
                logger.debug(f"[{self.name}] Ошибка get_active_orders в адаптере: {e}")
        return res


    def wait_for_limit_order_with_price_check(
        self,
        order_id: str,
        client_order_id: str,
        initial_price: float,
        quantity: int,
        max_price_deviation: float = 0.005,
        timeout: float = 15.0,
        poll_interval: float = 0.5,
    ) -> Tuple[bool, int, float, str]:
        """
        Защита от проскальзывания при открытии первой позиции (Шаг 0):
        Ожидает исполнения лимитной заявки в стакане брокера.
        Если цена инструмента уходит выше initial_price * (1 + max_price_deviation) [по умолчанию +0.5%],
        или истекает таймаут ожидания, ордер немедленно отменяется для защиты от покупки на локальном пике.

        Возвращает: (успех_исполнения: bool, факт_количество: int, факт_цена: float, причина: str)
        """
        deadline = time_module.time() + timeout
        executed_qty = 0
        executed_avg = initial_price
        target_id = order_id or client_order_id
        broker_name = self.adapter.broker_name if self.adapter else "БКС"

        if getattr(self, 'backtest_mode', False):
            st_now = self._broker_get_order_status(target_id)
            if st_now:
                code = int(st_now.get("status_code", 0) or 0)
                eqty = int(float(st_now.get("executedQuantity", 0.0) or 0.0))
                eavg = float(st_now.get("averagePrice", 0.0) or 0.0) or initial_price
                if code == 2 or (eqty > 0 and eqty >= quantity):
                    return True, (eqty or quantity), eavg, "filled"
                if eqty > 0:
                    self._broker_cancel_order(target_id)
                    return True, eqty, eavg, "partially_filled"
            self._broker_cancel_order(target_id)
            return False, 0, initial_price, "backtest_limit_not_filled"

        while time_module.time() < deadline:
            time_module.sleep(poll_interval)

            # 1. Проверяем биржевой статус ордера у брокера
            status_info = self._broker_get_order_status(target_id)
            if status_info:
                code = status_info.get("status_code", 0)
                eqty = float(status_info.get("executedQuantity", 0.0) or 0.0)
                eavg = float(status_info.get("averagePrice", 0.0) or 0.0)
                if eqty > 0:
                    executed_qty = int(eqty)
                if eavg > 0:
                    executed_avg = eavg

                # 2 = FILLED
                if code == 2 or (executed_qty > 0 and executed_qty >= quantity):
                    return True, executed_qty or quantity, executed_avg or initial_price, "filled"

                # 4 = CANCELLED, 8 = REJECTED
                if code in (4, 8):
                    return False, executed_qty, executed_avg, f"ордер отменен/отклонен брокером (код {code})"

            # 2. Проверяем девиацию цены (защита от проскальзывания вверх для лимитных заявок)
            if self.effective_order_type() != "market":
                curr_price = self.get_current_price()
                if curr_price and curr_price > 0 and initial_price > 0:
                    deviation = (curr_price - initial_price) / initial_price
                    if deviation > max_price_deviation:
                        logger.warning(
                            f"🛡️ [{self.name}] [SLIPPAGE PROTECTION] Цена ушла выше допустимого порога "
                            f"(рыночная {curr_price:.2f} ₽ против цены заявки {initial_price:.2f} ₽, "
                            f"отклонение +{deviation * 100:.2f}% > {max_price_deviation * 100:.1f}%). "
                            f"Снимаем лимитную заявку #{target_id} для защиты от входа на пике..."
                        )
                        self._broker_cancel_order(target_id)
                        time_module.sleep(0.5)

                        # Контрольная проверка: не свелась ли сделка прямо перед отменой
                        final_check = self._broker_get_order_status(target_id)
                        if final_check and final_check.get("status_code") == 2:
                            final_qty = int(final_check.get("executedQuantity", 0) or quantity)
                            final_avg = float(final_check.get("averagePrice", 0) or initial_price)
                            return True, final_qty, final_avg, "filled_before_cancel"

                        return False, executed_qty, executed_avg, f"превышена девиация цены (+{deviation * 100:.2f}%)"

        # Таймаут ожидания исполнения истек
        order_kind = "рыночная" if self.effective_order_type() == "market" else "лимитная"
        logger.warning(
            f"⏱️ [{self.name}] [TIMEOUT] Стартовая {order_kind} заявка #{target_id} не подтверждена стаканом {broker_name} "
            f"за {timeout:.0f} сек. Запрашиваем отмену и сверку с портфелем..."
        )
        self._broker_cancel_order(target_id)
        time_module.sleep(1.0)

        # Контрольная проверка после таймаута:
        # 1. По статусу самого ордера
        final_check = self._broker_get_order_status(target_id)
        if final_check and (final_check.get("status_code") == 2 or (float(final_check.get("executedQuantity", 0.0) or 0.0) >= quantity)):
            final_qty = int(final_check.get("executedQuantity", 0) or quantity)
            final_avg = float(final_check.get("averagePrice", 0) or initial_price)
            return True, final_qty, final_avg, "filled_before_cancel"

        # 2. По реальному портфелю брокера (сделка могла пройти на бирже перед отменой)
        if self.adapter and not self.paper_mode:
            port_qty, port_avg = self._broker_get_position(force_refresh=True)
            if port_qty is not None and port_qty > 0:
                final_qty = int(port_qty)
                final_avg = float(port_avg) if port_avg and port_avg > 0 else initial_price
                logger.info(
                    f"✅ [{self.name}] [RECOVERY AFTER TIMEOUT] Позиция {final_qty} шт. подтверждена в реальном портфеле {broker_name}! "
                    f"Заявка #{target_id} фактически исполнена."
                )
                return True, final_qty, final_avg, "filled_confirmed_by_portfolio"

        if executed_qty > 0:
            return True, executed_qty, executed_avg, "partially_filled"

        return False, 0, initial_price, "таймаут ожидания исполнения"

    def run_preflight(self, max_retries: int = 8, retry_delay: float = 1.5) -> bool:
        """
        Preflight-проверка перед началом торгов (по концепции bot_recovery_supervisor.py).
        Бот НЕ имеет права начинать цикл или совершать сделки, пока реальный портфель 
        и позиция не будут гарантированно подтверждены брокером.
        """
        if getattr(self, 'backtest_mode', False) or self.paper_mode or not self.adapter:
            self.preflight_passed = True
            return True

        broker_name = self.adapter.broker_name
        logger.info(f"🔍 [{self.name}] [PREFLIGHT] Запуск проверки реального состояния счета у брокера {broker_name}...")
        for attempt in range(1, max_retries + 1):
            try:
                # 1. Проверяем валидность авторизации
                if not self.adapter.authenticate():
                    logger.warning(f"⏳ [{self.name}] [PREFLIGHT #{attempt}] Ожидание авторизации в {broker_name}...")
                    time_module.sleep(retry_delay)
                    continue

                # 2. Запрашиваем подтверждённую позицию из портфеля брокера
                real_qty, real_avg = self._broker_get_position(force_refresh=True)
                if real_qty is None:
                    logger.warning(f"⏳ [{self.name}] [PREFLIGHT #{attempt}] Портфель {broker_name} пока не ответил, повтор...")
                    time_module.sleep(retry_delay)
                    continue

                # 3. Синхронизируем локальное состояние строго с брокером
                if real_qty > 0:
                    target_qty = int(real_qty)
                    had_matching_state = (
                        self.position_open
                        and self.current_quantity == target_qty
                        and self.average_price > 0
                        and (not real_avg or real_avg <= 0 or abs(self.average_price - real_avg) / real_avg <= 0.15)
                    )
                    if had_matching_state:
                        target_avg = self.average_price
                    else:
                        target_avg = real_avg if real_avg and real_avg > 0 else (self.average_price if self.average_price > 0 else 0.0)

                    preserved_last_price = (
                        self.last_trade_price
                        if (had_matching_state and self.last_trade_price > 0 and abs(self.last_trade_price - target_avg) / target_avg <= 0.50)
                        else target_avg
                    )
                    preserved_last_qty = (
                        self.last_trade_quantity
                        if (had_matching_state and 0 < self.last_trade_quantity <= target_qty)
                        else target_qty
                    )

                    self.position_open = True
                    self.current_quantity = target_qty
                    self.average_price = target_avg
                    self.current_invested = self.current_quantity * self.average_price
                    self.last_trade_price = preserved_last_price
                    self.last_trade_quantity = preserved_last_qty
                    logger.info(
                        f"✅ [{self.name}] [PREFLIGHT SUCCESS] Брокер {broker_name} подтвердил позицию: {self.current_quantity} шт. "
                        f"по средней {self._fmt_price(self.average_price)} ₽. Сетка мартингейла активна."
                    )
                else:
                    saved_qty = self.current_quantity if self.position_open else 0
                    if saved_qty > 0:
                        logger.warning(
                            f"🔄 [{self.name}] [PREFLIGHT CORRECTION] В локальном файле числилось {saved_qty} шт., "
                            f"но в реальном портфеле {broker_name} 0 шт. (акции проданы). Позиция сброшена в 0, бот готов к новому циклу."
                        )
                    else:
                        logger.info(f"✅ [{self.name}] [PREFLIGHT SUCCESS] Брокер подтвердил: на счете 0 акций {self.ticker}. Ожидание стартовой точки входа.")
                    self.position_open = False
                    self.current_step = 0
                    self.current_quantity = 0
                    self.average_price = 0.0
                    self.current_invested = 0.0
                    self.last_trade_price = 0.0
                    self.last_trade_quantity = 0

                # 4. Очистка осиротевших активных заявок от предыдущей сессии бота (Clean Start)
                active_orders = self._broker_get_active_orders(self.ticker, force_refresh=True)
                if active_orders:
                    logger.warning(
                        f"🧹 [{self.name}] [PREFLIGHT SANITY CHECK] Обнаружено {len(active_orders)} активных неснятых заявок "
                        f"по {self.ticker} от предыдущей сессии. Выполняем безопасную отмену..."
                    )
                    for ao in active_orders:
                        target_oid = ao.get("order_id") or ao.get("client_order_id")
                        if target_oid:
                            if self._broker_cancel_order(target_oid):
                                logger.info(f"   🗑️ Успешно снята зависшая заявка #{target_oid}")
                            else:
                                logger.warning(f"   ⚠️ Не удалось снять заявку #{target_oid}")
                    time_module.sleep(0.5)
                    post_cancel_qty, post_cancel_avg = self._broker_get_position(force_refresh=True)
                    if post_cancel_qty is not None:
                        if post_cancel_qty > 0:
                            self.position_open = True
                            self.current_quantity = int(post_cancel_qty)
                            if post_cancel_avg and post_cancel_avg > 0 and self.average_price <= 0:
                                self.average_price = float(post_cancel_avg)
                            self.current_invested = self.current_quantity * self.average_price
                        else:
                            self.position_open = False
                            self.current_step = 0
                            self.current_quantity = 0
                            self.average_price = 0.0
                            self.current_invested = 0.0
                            self.last_trade_price = 0.0
                            self.last_trade_quantity = 0

                # Сбрасываем незавершенные идентификаторы заявок (Clean Start)
                self.pending_start_client_order_id = None
                self.pending_averaging_client_order_id = None
                self.pending_averaging_order = None
                self.pending_tp_order = None

                # 5. Обновляем баланс свободных рублей
                self.free_cash = self._broker_get_balance(force_refresh=True)
                self.save_state()
                self.preflight_passed = True
                if self.position_open and self.broker == "bcs" and self.adapter and not self.paper_mode:
                    self.start_bcs_websocket()
                return True

            except Exception as exc:
                logger.warning(f"⚠️ [{self.name}] [PREFLIGHT #{attempt}] Ошибка проверки портфеля: {exc}")
                time_module.sleep(retry_delay)

        logger.error(
            f"❌ [{self.name}] [PREFLIGHT FAILED] Не удалось подтвердить реальную позицию у брокера за {max_retries} попыток! "
            f"Торговые операции временно заблокированы для защиты счета."
        )
        self.preflight_passed = False
        return False

    def effective_order_type(self) -> str:
        if getattr(self, '_configured_order_type', 'market') == 'limit' or getattr(self, '_session_limit_override', False):
            return 'limit'
        return getattr(self, '_configured_order_type', 'market') or 'market'

    def _cached_schedule_has_open_session(self, now: Optional[datetime] = None) -> Optional[bool]:
        schedule = getattr(self, '_trading_schedule_cache', None)
        cache_key = getattr(self, '_trading_schedule_cache_key', None)
        now = now or datetime.now(timezone.utc)
        if not schedule or not isinstance(now, datetime):
            return None

        now_utc = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
        now_msk_date = now_utc.astimezone(MSK_TZ).date().isoformat()
        now_utc_date = now_utc.date().isoformat()
        cls_code = str(getattr(self, 'class_code', 'TQBR') or 'TQBR')
        tkr = str(getattr(self, 'ticker', 'SBER') or 'SBER')
        if cache_key not in ((cls_code, tkr, now_msk_date), (cls_code, tkr, now_utc_date)):
            return None

        sessions = schedule.get('sessions')
        if not isinstance(sessions, list):
            return None
        if not sessions and not schedule.get('is_holiday', False):
            return None
        for session in sessions:
            start = session.get('start')
            end = session.get('end')
            status = str(session.get('status') or '').upper()
            if not isinstance(start, datetime) or not isinstance(end, datetime):
                continue
            if start.tzinfo is None:
                start = start.replace(tzinfo=timezone.utc)
            if end.tzinfo is None:
                end = end.replace(tzinfo=timezone.utc)
            if end < start:
                end = end + timedelta(days=1)
            if status == 'OPEN' and start <= now_utc <= end:
                return True
        return False

    def _is_rest_night_blocked(self, now: Optional[datetime] = None) -> bool:
        now = now or datetime.now(timezone.utc)
        if now.tzinfo is None:
            now = now.replace(tzinfo=timezone.utc)
        hour = now.hour + now.minute / 60.0 + now.second / 3600.0
        # 21:00 - 03:00 UTC соответствует ночному технологическому окну 00:00 - 06:00 МСК
        return hour >= self._rest_night_block_start_hour or hour < self._rest_night_block_end_hour

    def _rest_request_allowed(self, now: Optional[datetime] = None) -> bool:
        now = now or datetime.now(timezone.utc)
        if time_module.time() < getattr(self, '_rest_rate_limited_until', 0.0):
            return False
        cached_open = self._cached_schedule_has_open_session(now)
        if cached_open is False:
            return False
        if cached_open is None and self._is_rest_night_blocked(now):
            return False
        return True

    def _sync_session_order_mode(self, avail: Any) -> None:
        new_key = str(getattr(avail, 'session_key', '') or '').strip()
        prev_key = getattr(self, '_last_session_key', None)
        if new_key and new_key != prev_key:
            self._last_session_key = new_key
            if prev_key is not None:
                if getattr(self, '_market_reject_count', 0) > 0:
                    logger.info(
                        f"🔄 [{self.name}] [Order Mode] Смена торговой сессии ({prev_key} -> {new_key}): "
                        f"сброс счётчика реджектов market-заявок."
                    )
                self._market_reject_count = 0
                if (
                    getattr(self, '_session_limit_override', False)
                    and getattr(avail, 'market_available', False)
                    and getattr(self, '_configured_order_type', 'market') == 'market'
                ):
                    self._session_limit_override = False
                    logger.info(
                        f"🔄 [{self.name}] [Order Mode] Новая сессия {new_key} разрешает рыночные заявки: "
                        f"возврат order_type -> 'market'."
                    )

        if (
            getattr(self, '_configured_order_type', 'market') == 'market'
            and getattr(avail, 'limit_only', False)
            and not getattr(avail, 'is_otc_blocked', False)
            and not getattr(self, '_session_limit_override', False)
        ):
            self._session_limit_override = True
            logger.info(
                f"ℹ️ [{self.name}] [Order Mode] Сессия допускает только лимитные заявки ({avail.reason}). "
                f"Автопереключение order_type -> 'limit' на текущую сессию."
            )
        self.order_type = self.effective_order_type()

    @staticmethod
    def _is_market_order_mode_reject(err_text: Optional[str]) -> bool:
        if not err_text:
            return False
        lower = str(err_text).lower()
        excluded = (
            'недостаточно средств', 'insufficient', 'превышен лимит', 'limit exceeded', '[12]', '{12}', 'код 12', 'code 12',
            'квалификац', 'qualification', 'тестирован', '30079', '30081', '[257]', 'нет прав', 'код 10', 'code 10',
            'лот', 'lot', 'шаг цены', 'price step', 'минимальн', 'кратн',
            'timeout', 'deadline', 'unavailable', 'connection', 'сетевая ошибка', 'network',
            'биржа закрыта', 'рынок закрыт', 'сессия закрыта', 'выходной', 'market closed', 'trading session closed',
        )
        if any(ex in lower for ex in excluded):
            return False
        mode_markers = (
            'рыночн', 'market order', 'order_type', 'order type', 'тип заявк', 'типа заявк',
            'только лимит', 'only limit', 'ordrejreason=11', 'ordrejreason: 11', 'rejreason=11',
            'аукцион', 'auction', 'секци', 'режим торг', 'режима торг', 'приостановлен',
            'недоступны рыночные', 'запрещена подача рыночных', 'market orders are not',
            'order_type_market', 'transaction not available',
        )
        return any(m in lower for m in mode_markers)

    def _record_market_order_reject_if_applicable(self, err_text: Optional[str]) -> bool:
        if (
            self.effective_order_type() == 'market'
            and getattr(self, '_configured_order_type', 'market') == 'market'
            and not getattr(self, '_session_limit_override', False)
            and self._is_market_order_mode_reject(err_text)
        ):
            self._market_reject_count = int(getattr(self, '_market_reject_count', 0) or 0) + 1
            logger.warning(
                f"⚠️ [{self.name}] [Order Mode] Отказ market-заявки по режиму торгов ({self._market_reject_count}/3): {err_text}"
            )
            if self._market_reject_count >= 3:
                self._session_limit_override = True
                self.order_type = self.effective_order_type()
                self._avail_cache = None
                self.next_order_retry_time = 0.0
                logger.warning(
                    f"🔄 [{self.name}] [Order Mode] Получено 3 отказа по режиму торгов для market-заявок. "
                    f"Переключаем order_type -> 'limit' до конца текущей торговой сессии!"
                )
                emit_trading_event(
                    bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="warn",
                    title=f"🔄 {self.name}: Переключение на лимитные заявки",
                    message=f"Получено 3 отказа биржи/брокера на market-заявки по {self.ticker}. Робот переключён на 'limit' до смены сессии.",
                    ticker=self.ticker,
                    bot_name=self.name,
                    broker=getattr(self.adapter, 'broker_name', 'БКС') if self.adapter else 'БКС',
                )
                return True
        return False

    def _reset_market_reject_counter_on_fill(self) -> None:
        if getattr(self, '_market_reject_count', 0) > 0:
            self._market_reject_count = 0

    def check_schedule(self) -> Tuple[bool, str]:
        """
        Единая проверка доступности торговой сессии через get_market_availability():
        - Никаких --ignore-schedule обходов.
        - В ночное окно 21:00–03:00 UTC или при закрытом кэше расписания REST не вызывается.
        - Автоматически синхронизирует режим market/limit на текущую сессию.
        """
        now_ts = time_module.time()
        now_utc = datetime.now(timezone.utc)
        cfg_type = getattr(self, '_configured_order_type', 'market') or 'market'
        cls_code = str(getattr(self, 'class_code', 'TQBR') or 'TQBR')

        if getattr(self, 'backtest_mode', False) and self.adapter is not None and hasattr(self.adapter, 'get_trading_availability'):
            avail_obj = self.adapter.get_trading_availability(self.ticker, order_type=cfg_type)
            self._sync_session_order_mode(avail_obj)
            eff_avail = bool(avail_obj.limit_available) if self.effective_order_type() == 'limit' else bool(avail_obj.market_available)
            return eff_avail, str(avail_obj.reason or '')

        # 1. Ночной технологический блок (21:00–03:00 UTC / 00:00–06:00 МСК) и ночное окно МСК (23:50–06:50) -> без REST
        win_key, _, lim_win, win_label = classify_moex_msk_window(now_utc)
        if self._is_rest_night_blocked(now_utc) or not lim_win:
            if TradingSessionAvailability is not None:
                self._sync_session_order_mode(
                    TradingSessionAvailability(
                        available=False,
                        reason=f"Торги закрыты: {win_label}",
                        market_available=False,
                        limit_available=False,
                        session_key=win_key,
                    )
                )
            return False, f"Торги закрыты: {win_label}"

        cache_key = f"{cfg_type}:{self.effective_order_type()}"
        if (
            self._avail_cache is not None
            and self._avail_cache_key == cache_key
            and (now_ts - self._avail_cache_time <= 15.0)
        ):
            return self._avail_cache

        # 2. Кратковременный кэш закрытого расписания (TTL 180с), сохраняющий исходную причину без чередования текста в логах
        cached_open = self._cached_schedule_has_open_session(now_utc)
        if cached_open is False and (now_ts - float(getattr(self, '_trading_schedule_cache_time', 0.0) or 0.0) <= 180.0):
            cached_reason = getattr(self, '_trading_schedule_closed_reason', None) or "Биржа закрыта (кэш расписания торговых сессий)"
            return False, cached_reason

        if get_market_availability is not None:
            try:
                avail_obj = get_market_availability(
                    ticker=self.ticker,
                    class_code=cls_code,
                    adapter=None if self.paper_mode else self.adapter,
                    order_type=cfg_type,
                )
                if getattr(avail_obj, 'sessions', None) is not None:
                    sessions_list = list(avail_obj.sessions or [])
                    is_holiday = ":HOLIDAY" in str(getattr(avail_obj, 'session_key', '') or '')
                    if sessions_list or is_holiday:
                        now_msk_date = now_utc.astimezone(MSK_TZ).date().isoformat()
                        cand_cache = {'sessions': sessions_list, 'is_holiday': is_holiday}
                        if getattr(avail_obj, 'limit_available', False):
                            has_now = any(
                                isinstance(s.get('start'), datetime)
                                and isinstance(s.get('end'), datetime)
                                and str(s.get('status') or '').upper() == 'OPEN'
                                and (s['start'] if s['start'].tzinfo is not None else s['start'].replace(tzinfo=timezone.utc))
                                <= now_utc
                                <= (s['end'] if s['end'].tzinfo is not None else s['end'].replace(tzinfo=timezone.utc))
                                for s in sessions_list
                            )
                            if has_now:
                                self._trading_schedule_cache = cand_cache
                                self._trading_schedule_cache_key = (cls_code, str(self.ticker), now_msk_date)
                                self._trading_schedule_cache_time = now_ts
                                self._trading_schedule_closed_reason = None
                            else:
                                self._trading_schedule_cache = None
                                self._trading_schedule_cache_key = None
                                self._trading_schedule_cache_time = 0.0
                                self._trading_schedule_closed_reason = None
                        else:
                            self._trading_schedule_cache = cand_cache
                            self._trading_schedule_cache_key = (cls_code, str(self.ticker), now_msk_date)
                            self._trading_schedule_cache_time = now_ts
                            self._trading_schedule_closed_reason = str(getattr(avail_obj, 'reason', '') or '') or None

                self._sync_session_order_mode(avail_obj)
                if getattr(avail_obj, 'is_otc_blocked', False):
                    res = (False, avail_obj.reason)
                elif self.effective_order_type() == 'limit':
                    res = (bool(avail_obj.limit_available), avail_obj.reason)
                else:
                    res = (bool(avail_obj.market_available), avail_obj.reason)
                self._avail_cache = res
                self._avail_cache_key = f"{cfg_type}:{self.effective_order_type()}"
                self._avail_cache_time = now_ts
                return res
            except Exception as e:
                logger.debug(f"[{self.name}] Ошибка get_market_availability: {e}")

        if is_market_open is not None:
            avail = is_market_open(
                ticker=self.ticker,
                class_code=cls_code,
                adapter=None if self.paper_mode else self.adapter,
                order_type=self.effective_order_type(),
            )
            res = (avail, "Сессия открыта" if avail else "Сессия закрыта")
            self._avail_cache = res
            self._avail_cache_key = cache_key
            self._avail_cache_time = now_ts
            return res

        return True, "MOEX TQBR"

    def _load_instrument_info(self):
        """
        Загрузка параметров инструмента (размер лота, шаг цены, точность).
        Приоритет 1: Официальный BCS Information Service (гарантирует точный lotSize для брокера БКС).
        Приоритет 2 (резерв): MOEX ISS TQBR.
        Параметр primaryBoard из ответа БКС строго игнорируется — всегда используется TQBR.
        """
        # 1. Запрос официальной спецификации из адаптера брокера
        if self.adapter and not self.paper_mode:
            try:
                adapter_info = self.adapter.get_ticker_info(self.ticker)
                if adapter_info:
                    if adapter_info.lot_size and int(adapter_info.lot_size) > 0:
                        self.lot_size = int(adapter_info.lot_size)
                    if adapter_info.price_step and float(adapter_info.price_step) > 0:
                        self.price_step = float(adapter_info.price_step)
                    if adapter_info.price_scale is not None:
                        self.scale = int(adapter_info.price_scale)
                    logger.info(f"📋 [{self.name}] Спецификация {self.adapter.broker_name}: Лот={self.lot_size} шт., Шаг цены={self.price_step}, Точность={self.scale}, Режим=TQBR")
                    return
            except Exception as e:
                logger.debug(f"[{self.ticker}] Не удалось загрузить спецификацию из адаптера: {e}")

        # 2. Резервный запрос через MOEX ISS
        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/tqbr/securities/{self.ticker}.json?iss.meta=off&iss.only=securities"
            req = urllib.request.Request(url, headers={'User-Agent': 'Botik/3.0'})
            ctx = get_shared_ssl_context()
            with urllib.request.urlopen(req, timeout=6, context=ctx) as r:
                data = json.loads(r.read().decode('utf-8'))
                securities = data.get('securities', {})
                cols = securities.get('columns', [])
                rows = securities.get('data', [])
                if rows:
                    if 'LOTSIZE' in cols:
                        self.lot_size = int(rows[0][cols.index('LOTSIZE')]) or 1
                    if 'MINSTEP' in cols:
                        self.price_step = float(rows[0][cols.index('MINSTEP')]) or 0.01
                    if 'DECIMALS' in cols:
                        self.scale = int(rows[0][cols.index('DECIMALS')]) or 2
                    logger.info(f"📋 [{self.name}] Спецификация MOEX ISS: Лот={self.lot_size} шт., Шаг цены={self.price_step}, Режим=TQBR")
        except Exception as e:
            logger.debug(f"[{self.ticker}] Ошибка загрузки параметров с MOEX: {e}")

    def get_moex_price(self, force_refresh: bool = False) -> Optional[float]:
        if not force_refresh and not self._rest_request_allowed():
            return self.cached_price if self.cached_price > 0 else None
        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/tqbr/securities/{self.ticker}.json?iss.meta=off"
            req = urllib.request.Request(url, headers={'User-Agent': 'Botik/3.0'})
            ctx = get_shared_ssl_context()
            with urllib.request.urlopen(req, timeout=6, context=ctx) as r:
                data = json.loads(r.read().decode('utf-8'))
                md = data.get('marketdata', {})
                m_cols = md.get('columns', [])
                m_rows = md.get('data', [])
                if m_rows:
                    row = m_rows[0]
                    for candidate in ['LAST', 'LCURRENTPRICE', 'LCLOSEPRICE', 'WAPRICE', 'MARKETPRICE2', 'MARKETPRICETODAY', 'MARKETPRICE', 'OPEN']:
                        if candidate in m_cols:
                            val = row[m_cols.index(candidate)]
                            if val is not None and float(val) > 0:
                                self.cached_price = float(val)
                                return self.cached_price

                # Fallback to securities PREVPRICE / PREVWAPRICE
                sec = data.get('securities', {})
                s_cols = sec.get('columns', [])
                s_rows = sec.get('data', [])
                if s_rows:
                    row = s_rows[0]
                    for candidate in ['PREVPRICE', 'PREVWAPRICE', 'PREVLEGALCLOSEPRICE']:
                        if candidate in s_cols:
                            val = row[s_cols.index(candidate)]
                            if val is not None and float(val) > 0:
                                self.cached_price = float(val)
                                return self.cached_price
        except Exception as e:
            logger.debug(f"[{self.ticker}] Ошибка запроса котировки MOEX: {e}")
        return self.cached_price if self.cached_price > 0 else None

    def get_current_price(self, force_refresh: bool = False) -> Optional[float]:
        """
        Получение актуальной рыночной цены:
        1. Если WebSocket БКС активен, подключен и получил свечу M1 <= 15 сек назад — возвращаем цену close из свечи БКС.
        2. Источник котировок адаптера (если разрешены REST-запросы).
        3. Fallback: MOEX ISS TQBR (если разрешены REST-запросы).
        """
        if getattr(self, 'backtest_mode', False) and self.adapter:
            ad_price = self.adapter.get_ticker_price(self.ticker)
            if ad_price and ad_price > 0:
                self.cached_price = ad_price
                self.price_source = "backtest_adapter"
                return ad_price
            return self.cached_price if self.cached_price > 0 else None

        now = time_module.time()
        if (
            self.bcs_ws_client
            and self.bcs_ws_client.is_connected
            and self.bcs_ws_client.last_price > 0
            and (now - self.bcs_ws_client.last_update_time) <= 15.0
        ):
            self.cached_price = self.bcs_ws_client.last_price
            self.price_source = "bcs_ws"
            return self.cached_price

        stream_client = getattr(self, "finam_ws_client", None) or getattr(self, "tinkoff_ws_client", None)
        stream_label = "finam_ws" if getattr(self, "finam_ws_client", None) else ("tbank_ws" if getattr(self, "tinkoff_ws_client", None) else None)
        if (
            not force_refresh
            and stream_client is not None
            and getattr(stream_client, "is_connected", False)
            and self.cached_price > 0
            and (now - getattr(self, "_stream_price_update_time", 0.0)) <= 15.0
            and (not self.adapter or getattr(self.adapter, "_cached_stream_price_time", 0.0) > 0.0)
        ):
            if stream_label:
                self.price_source = stream_label
            return self.cached_price

        if not force_refresh and not self._rest_request_allowed():
            return self.cached_price if self.cached_price > 0 else None

        # Источник котировок от унифицированного адаптера брокера (Т-Банк, Финам, Алор, БКС)
        if self.adapter:
            try:
                ad_price = self.adapter.get_ticker_price(self.ticker)
                if ad_price and ad_price > 0:
                    self.cached_price = ad_price
                    is_fresh_stream = (
                        stream_client is not None
                        and getattr(stream_client, "is_connected", False)
                        and (now - getattr(self.adapter, "_cached_stream_price_time", 0.0)) <= 2.5
                    )
                    self.price_source = stream_label if (is_fresh_stream and stream_label) else f"{self.adapter.broker_id}_adapter"
                    return ad_price
            except Exception:
                pass

        # Резервный источник (Fallback): официальный шлюз MOEX ISS TQBR
        moex_price = self.get_moex_price(force_refresh=force_refresh)
        if moex_price and moex_price > 0:
            self.price_source = "moex_iss"
            return moex_price

        return self.cached_price if self.cached_price > 0 else None

    def start_bcs_websocket(self):
        """
        Запуск WebSocket-потока котировок БКС (M1 свечи).
        Включается СТРОГО ПОСЛЕ того, как стартовая заявка исполнена и позиция гарантированно открыта.
        """
        if self.bcs_ws_started or self.broker != "bcs" or not self.adapter or self.paper_mode:
            return
        try:
            self.bcs_ws_started = True
            self.bcs_ws_client = BcsMarketDataWsClient(
                token_provider=self.adapter,
                ticker=self.ticker,
                class_code=self.class_code or "TQBR",
                on_price_update=self._on_bcs_ws_price
            )
            self.bcs_ws_client.start()
            logger.info(f"⚡ [{self.name}] Стартовая заявка подтверждена. Запущен WebSocket котировок БКС (M1 свечи {self.ticker}).")
        except Exception as e:
            logger.warning(f"⚠️ [{self.name}] Не удалось запустить WebSocket БКС ({e}). Робот продолжает работу по резервному потоку MOEX ISS.")

    def _on_bcs_ws_price(self, price: float):
        if price > 0:
            self.cached_price = price
            self.price_source = "bcs_ws"

    def calculate_initial_m(self, price: float) -> float:
        """
        Внутренняя математика Мартингейла (Antigeil):
        Расчет стартового капитала первого шага в зависимости от режима риска и бюджета E:
        - Режим 'high' (Высокий риск): жёстко 20% от E (5 равных шагов по 20%: Старт + 4 усреднения при C=1.0)
        - Режим 'low' (Низкий риск, по умолчанию):
          - E >= 50 000 ₽: 5% (широкий запас на длинную сетку усреднений)
          - 10 000 <= E < 50 000 ₽: 10%
          - E < 10 000 ₽: 20%
        """
        if getattr(self, 'risk_mode', 'low') == 'high':
            pct = 0.20
        elif self.E >= 50000:
            pct = 0.05
        elif self.E >= 10000:
            pct = 0.10
        else:
            pct = 0.20
        target = self.E * pct
        one_lot_cost = self.lot_size * price
        if one_lot_cost <= 0:
            return 0.0
        if one_lot_cost > self.E:
            logger.error(
                f"❌ [{self.name}] Бюджет кошелька E ({self.E:,.2f} ₽) меньше стоимости 1 лота "
                f"({one_lot_cost:,.2f} ₽). Торговля невозможна."
            )
            return 0.0
        lots = max(1, round(target / one_lot_cost))
        if lots * one_lot_cost > self.E:
            lots = int(self.E // one_lot_cost)
            if lots <= 0:
                return 0.0
        return lots * one_lot_cost

    def _check_cash_available(self, required_cost: float, operation_name: str = "усреднения") -> bool:
        """
        Строгая проверка наличия средств T365 перед отправкой торгового приказа.
        Предотвращает отправку ордеров при нехватке денег или при сбоях сервиса баланса БКС.
        """
        if self.paper_mode or not self.adapter:
            return True

        now = time_module.time()
        live_balance = self._broker_get_balance()
        broker_title = self.adapter.broker_name if self.adapter else "БКС"

        if live_balance is not None:
            self.free_cash = live_balance
            if live_balance < required_cost:
                self.next_order_retry_time = now + 60.0
                if now - getattr(self, '_last_low_balance_warn', 0.0) > 60.0:
                    self._last_low_balance_warn = now
                    logger.warning(
                        f"⚠️ [{self.name}] Недостаточно средств ({broker_title}) для {operation_name}: "
                        f"доступно {live_balance:,.2f} ₽, нужно {required_cost:,.2f} ₽. Докупка отложена."
                    )
                # Отправка уведомления: при первом обнаружении и не чаще 1 раза в 30 мин во избежание спама
                if now - getattr(self, '_last_low_balance_notif', 0.0) > 1800.0:
                    self._last_low_balance_notif = now
                    emit_trading_event(
                        bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
                        category="risk_alerts",
                        severity="warn",
                        title=f"⚠️ {self.name}: Недостаточно средств",
                        message=f"Для выполнения операции ({operation_name}) требуется {required_cost:,.2f} ₽, на счёте {broker_title} доступно {live_balance:,.2f} ₽. Заявка отложена до пополнения баланса.",
                        ticker=self.ticker,
                        bot_name=self.name,
                        broker=broker_title,
                        details={
                            "availableRub": live_balance,
                            "requiredRub": required_cost,
                            "operation": operation_name
                        }
                    )
                self.save_state()
                return False
            else:
                self._last_low_balance_notif = 0.0
            return True

        # Если шлюз баланса брокера ответил ошибкой или таймаутом:
        # Проверяем последний подтверждённый кэшированный баланс
        if self.free_cash is not None and self.free_cash < required_cost:
            self.next_order_retry_time = now + 60.0
            if now - getattr(self, '_last_low_balance_warn', 0.0) > 60.0:
                self._last_low_balance_warn = now
                logger.warning(
                    f"⚠️ [{self.name}] Недостаточно средств ({broker_title}) для {operation_name}: "
                    f"доступно {self.free_cash:,.2f} ₽, нужно {required_cost:,.2f} ₽. Докупка отложена."
                )
            if now - getattr(self, '_last_low_balance_notif', 0.0) > 1800.0:
                self._last_low_balance_notif = now
                emit_trading_event(
                    bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="warn",
                    title=f"⚠️ {self.name}: Недостаточно средств",
                    message=f"Для выполнения операции ({operation_name}) требуется {required_cost:,.2f} ₽, на счёте {broker_title} доступно {self.free_cash:,.2f} ₽. Заявка отложена до пополнения баланса.",
                    ticker=self.ticker,
                    bot_name=self.name,
                    broker=broker_title,
                    details={
                        "availableRub": self.free_cash,
                        "requiredRub": required_cost,
                        "operation": operation_name
                    }
                )
            self.save_state()
            return False

        # Если баланс совсем неизвестен из-за сетевого сбоя шлюза:
        self.next_order_retry_time = now + 30.0
        if now - getattr(self, '_last_balance_err_warn', 0.0) > 60.0:
            self._last_balance_err_warn = now
            logger.warning(
                f"⏳ [{self.name}] Сервис баланса {broker_title} временно не отвечает (таймаут шлюза). "
                f"Отправка заявки {operation_name} отложена на 30 сек в целях безопасности счета."
            )
        return False

    def _handle_network_failure(self, err_msg: str, operation: str = "торговая операция"):
        """
        Экспоненциальная задержка (Exponential Backoff) и Circuit Breaker при сбоях шлюза брокера.
        Предотвращает флуд запросами и блокировку API со стороны брокера.
        """
        now = time_module.time()
        broker_title = self.adapter.broker_name if (hasattr(self, 'adapter') and self.adapter) else "БКС"
        self.network_error_count += 1
        # 1-я ошибка: 15с, 2-я: 30с, 3-я: 60с, 4-я: 120с, 5+: 300с (5 минут)
        delay = min(300.0, 15.0 * (2 ** min(self.network_error_count - 1, 4)))
        self.next_order_retry_time = now + delay

        if self.network_error_count >= 5:
            logger.error(
                f"🛑 [{self.name}] [CIRCUIT BREAKER] Шлюз {broker_title} не отвечает уже {self.network_error_count} раз подряд ({err_msg}). "
                f"Активирована защитная пауза на {int(delay // 60)} мин во избежание спама и блокировки аккаунта."
            )
        else:
            logger.warning(
                f"⏱️ [{self.name}] Сбой шлюза {broker_title} ({err_msg}). "
                f"Попытка #{self.network_error_count}. Повтор через {int(delay)} сек..."
            )

        is_auth_error = any(term in str(err_msg).lower() for term in ('401', 'unauthorized', 'token', 'invalid token', 'auth', 'forbidden', '403'))
        if is_auth_error or self.network_error_count in (3, 5):
            emit_trading_event(
                bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
                category="broker",
                severity="error" if is_auth_error else "warn",
                title=f"⚠️ {self.name}: Сбой шлюза {broker_title}",
                message=f"{'Сбой авторизации или истечение токена' if is_auth_error else 'Разрыв биржевого соединения со шлюзом'}: {err_msg} (попытка #{self.network_error_count}).",
                ticker=self.ticker,
                bot_name=self.name,
                broker=broker_title,
                details={"errorCode": str(err_msg)[:120], "attempt": self.network_error_count}
            )

        self.save_state()

    def _reset_network_failure(self):
        """Сброс счетчика сетевых ошибок при успешном ответе шлюза"""
        self.network_error_count = 0

    def _sanitize_exec_price(self, exec_avg: float, ref_price: float, qty: int) -> float:
        """
        Предохранитель здравого смысла (Price Sanity Check):
        Защищает стратегию Antigeil от аномальной цены в ответе брокера (например, если цена 1 бумаги
        была ошибочно поделена на количество лотов или отличается от рыночной более чем на 15%).
        """
        if not exec_avg or exec_avg <= 0:
            return ref_price
        if not ref_price or ref_price <= 0:
            return exec_avg
        deviation = abs(exec_avg - ref_price) / ref_price
        if deviation > 0.15:
            if qty > 1 and abs((exec_avg * qty) - ref_price) / ref_price <= 0.12:
                corrected = exec_avg * qty
                logger.warning(
                    f"🛡️ [{self.name}] [PRICE SANITY CHECK] Скорректирована цена в ответе ордера "
                    f"({exec_avg:.4f} ₽ -> {corrected:.4f} ₽ за 1 шт., рыночная: {ref_price:.4f} ₽)."
                )
                return corrected
            _, real_avg = self._broker_get_position(force_refresh=True)
            if real_avg and real_avg > 0 and abs(real_avg - ref_price) / ref_price <= 0.15:
                logger.warning(
                    f"🛡️ [{self.name}] [PRICE SANITY CHECK] Аномальная цена ответа ордера ({exec_avg:.4f} ₽) "
                    f"заменена на подтвержденную цену портфеля ({real_avg:.4f} ₽)."
                )
                return float(real_avg)
            logger.warning(
                f"🛡️ [{self.name}] [PRICE SANITY CHECK] Отклонена аномальная цена ордера ({exec_avg:.4f} ₽, "
                f"отклонение {deviation * 100:.1f}% от рынка). Используется рыночная цена {ref_price:.4f} ₽."
            )
            return ref_price
        return exec_avg

    def execute_start_trade(self, price: float):
        """Открытие стартовой позиции (Шаг 0 — сохраняет догоняющую защиту старта)"""
        now = time_module.time()
        if now < self.next_order_retry_time:
            return

        # Защита от дублирующего открытия: проверяем, нет ли уже открытой позиции у брокера
        if self.adapter and not self.paper_mode:
            real_qty, real_avg = self._broker_get_position()
            if real_qty is not None and real_qty > 0:
                target_qty = int(real_qty)
                target_avg = self._sanitize_exec_price(float(real_avg or 0.0), price, target_qty) if (real_avg and real_avg > 0) else price
                broker_name = self.adapter.broker_name if self.adapter else "БКС"
                logger.warning(
                    f"🛡️ [{self.name}] [PRE-TRADE CHECK] В портфеле {broker_name} уже числится {target_qty} шт. (средняя {target_avg:.2f} ₽). "
                    f"Повторный стартовый ордер отменен. Позиция принята на сопровождение."
                )
                self.position_open = True
                self.current_quantity = target_qty
                self.average_price = target_avg
                self.current_invested = self.current_quantity * self.average_price
                self.last_trade_price = self.average_price
                self.last_trade_quantity = self.current_quantity
                self.pending_start_client_order_id = None
                self._reset_network_failure()
                self.save_state()
                if self.broker == "bcs" and self.adapter and not self.paper_mode:
                    self.start_bcs_websocket()
                return

        order_price = self.adjust_price_to_step(price) if self.effective_order_type() == "limit" else price
        m_cost = self.calculate_initial_m(order_price)
        if m_cost <= 0:
            return

        one_lot_val = self.lot_size * order_price
        lots = max(1, int(m_cost / one_lot_val)) if one_lot_val > 0 else 1
        qty = self.adjust_quantity_to_lot(lots * self.lot_size)
        if qty <= 0:
            return
        lots = max(1, qty // self.lot_size)
        cost = qty * order_price

        if cost > self.E:
            logger.error(
                f"❌ [{self.name}] Стоимость стартовой заявки ({cost:,.2f} ₽) превышает бюджет кошелька E ({self.E:,.2f} ₽). "
                f"Запуск отменен."
            )
            emit_trading_event(
                bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
                category="risk_alerts",
                severity="error",
                title=f"⛔ {self.name}: Превышен бюджет кошелька E",
                message=f"Стоимость стартовой заявки ({cost:,.2f} ₽) превышает выделенный бюджет ({self.E:,.2f} ₽).",
                ticker=self.ticker,
                bot_name=self.name,
                broker=getattr(self.adapter, 'broker_name', 'БКС') if self.adapter else 'БКС',
                details={"costRub": cost, "walletBudgetRub": self.E}
            )
            return

        cost_pct = (cost / self.E) * 100.0 if self.E > 0 else 100.0
        if cost_pct > 20.0 and not getattr(self, '_start_budget_warned', False):
            self._start_budget_warned = True
            approx_steps = max(0, int((self.E - cost) // one_lot_val)) if one_lot_val > 0 else 0
            min_rec_e = one_lot_val / 0.20 if one_lot_val > 0 else 0
            logger.warning(
                f"⚠️ [{self.name}] Стартовая покупка ({cost:,.2f} ₽) составляет {cost_pct:.1f}% от бюджета E ({self.E:,.2f} ₽). "
                f"Лимит первого входа (20%) превышен из-за неделимости лота ({self.lot_size} шт.). "
                f"Доступно шагов усреднения: всего ~{approx_steps}. Рекомендуемый бюджет: от {min_rec_e:,.0f} ₽."
            )

        # Проверка реального баланса на счете брокера
        if not self._check_cash_available(cost, operation_name=f"старта ({lots} лот, {qty} шт.)"):
            return

        cid = self.pending_start_client_order_id or str(uuid.uuid4())
        self.pending_start_client_order_id = cid

        order_info = ""
        exec_fill_price = order_price
        if self.adapter and not self.paper_mode:
            ok, order_id, err, exec_info = self._broker_send_order(
                side="BUY",
                qty=qty,
                price=order_price,
                cid=cid
            )
            broker_name = self.adapter.broker_name if self.adapter else "БКС"
            if not ok:
                err_str = re.sub(r"\s*\[tracking_id=[^\]]+\]", "", str(err or '').strip(), flags=re.IGNORECASE)
                err_str = re.sub(r"^(?:Ошибка\s+(?:Финам\s+gRPC|gRPC|REST\s+\d+)\s*:\s*)+", "", err_str, flags=re.IGNORECASE).strip()
                err_str = re.sub(r"^(?:gRPC\s+[A-Z_]+\s*:\s*)+", "", err_str, flags=re.IGNORECASE).strip()
                if err_str in ("30079", "[30079]"):
                    err_str = "[30079] Инструмент недоступен для неквалифицированных инвесторов / требуется тестирование"
                elif err_str in ("30081", "[30081]"):
                    err_str = "[30081] Для совершения сделки необходимо пройти тестирование у брокера"
                err_lower = err_str.lower()
                is_timeout = err_str and any(t in err_lower for t in ('timed out', 'timeout', 'connection', 'reset', 'urlopen error'))
                is_qual_err = err_str and any(
                    t in err_lower
                    for t in (
                        'квалификац', 'qualification', 'тестирован', '[257]', 'требующие тестирования',
                        'qualified investor', 'неквалифицирован', 'unqualified', '30079', '30081',
                        'недоступен для', 'пройти тестирование', 'нет прав на торговлю', 'нет прав',
                        'код 10', 'code 10', 'not authorized'
                    )
                )
                if is_timeout:
                    self._handle_network_failure(err_str, operation="старт цикла")
                elif is_qual_err:
                    self.pending_start_client_order_id = None
                    self._reset_network_failure()
                    self.next_order_retry_time = now + 1800.0  # Защитная пауза 30 мин при отсутствии тестирования/квалификации
                    logger.warning(
                        f"⛔ [{self.name}] Старт отложен на 30 мин: {broker_name} отклонил заявку из-за ограничений квалификации/тестирования ({err_str})."
                    )
                    if now - getattr(self, '_last_qual_notif', 0.0) > 1800.0:
                        self._last_qual_notif = now
                        emit_trading_event(
                            bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
                            category="risk_alerts",
                            severity="error",
                            title=f"⛔ {self.name}: Требуется тестирование / квалификация",
                            message=(
                                f"Брокер {broker_name} отклонил стартовую заявку по {self.ticker}: {err_str}. "
                                f"Подтвердите квалификационный уровень или пройдите тестирование в приложении брокера. Повтор через 30 мин."
                            ),
                            ticker=self.ticker,
                            bot_name=self.name,
                            broker=broker_name,
                            details={"errorCode": err_str[:200]}
                        )
                else:
                    self.pending_start_client_order_id = None
                    self._reset_network_failure()
                    switched = self._record_market_order_reject_if_applicable(err_str)
                    self.next_order_retry_time = (now + 1.0) if switched else (now + 45.0)
                    logger.warning(
                        f"⏳ [{self.name}] Старт отложен: {broker_name} отклонил заявку ({err_str}). "
                        f"Повторная попытка через {'1 сек (limit-режим)' if switched else '45 сек'}..."
                    )
                    if now - getattr(self, '_last_reject_notif', 0.0) > 600.0:
                        self._last_reject_notif = now
                        emit_trading_event(
                            bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
                            category="risk_alerts",
                            severity="warn",
                            title=f"⚠️ {self.name}: Заявка отклонена брокером",
                            message=f"Шлюз {broker_name} отклонил стартовую заявку ({err_str}).",
                            ticker=self.ticker,
                            bot_name=self.name,
                            broker=broker_name,
                            details={"errorCode": err_str[:200]}
                        )
                self.save_state()
                return

            self.pending_start_client_order_id = None
            self._reset_network_failure()
            self.last_order_id = str(order_id)
            order_info = f" | [{broker_name} Стакан: Заявка #{order_id}]"

            # Синхронизация с фактическим исполнением из exec_info или ожидания лимитки с контролем девиации цены (Шаг 0 догоняет рынок)
            if exec_info and exec_info.get("status_code") == 2:
                exec_qty = exec_info.get("executedQuantity", 0.0)
                exec_avg = exec_info.get("averagePrice", 0.0)
                if exec_qty > 0:
                    qty = int(exec_qty)
                    lots = max(1, qty // self.lot_size)
                if exec_avg > 0:
                    exec_fill_price = self._sanitize_exec_price(float(exec_avg), order_price, qty)
                cost = qty * exec_fill_price
            else:
                # Ожидание исполнения стартовой лимитной заявки в стакане с контролем девиации цены (защита от проскальзывания)
                filled, fact_qty, fact_price, reason = self.wait_for_limit_order_with_price_check(
                    order_id=str(order_id),
                    client_order_id=cid,
                    initial_price=order_price,
                    quantity=qty,
                    max_price_deviation=self.max_start_price_deviation,
                    timeout=self.start_order_timeout,
                )
                if not filled:
                    # Защитная контрольная проверка: возможно, акции уже зачислены в портфель брокера
                    time_module.sleep(1.5)
                    chk_qty, chk_avg = self._broker_get_position(force_refresh=True)
                    if chk_qty is not None and chk_qty > 0:
                        filled = True
                        fact_qty = int(chk_qty)
                        fact_price = float(chk_avg) if chk_avg and chk_avg > 0 else order_price
                        logger.info(
                            f"🛡️ [{self.name}] [DOUBLE-CHECK RECOVERY] Позиция {fact_qty} шт. обнаружена в портфеле брокера! "
                            f"Стартовая покупка подтверждена, отмена повторного входа."
                        )
                    else:
                        logger.warning(
                            f"⏳ [{self.name}] Стартовая позиция НЕ открыта ({reason}). "
                            f"Повторная оценка точки входа через 15 секунд..."
                        )
                        self.pending_start_client_order_id = None
                        self._reset_network_failure()
                        retry_wait = 1.0 if (getattr(self, 'backtest_mode', False) and reason == "backtest_limit_not_filled") else 15.0
                        self.next_order_retry_time = now + retry_wait
                        self.save_state()
                        return

                qty = int(fact_qty)
                lots = max(1, qty // self.lot_size)
                exec_fill_price = self._sanitize_exec_price(float(fact_price), order_price, qty)
                cost = qty * exec_fill_price

            # Контрольная сверка стартовой позиции с реальным портфелем брокера
            time_module.sleep(0.5)
            real_qty, real_avg = self._broker_get_position(force_refresh=True)
            if real_qty is not None and real_qty > 0:
                qty = int(real_qty)
                lots = max(1, qty // self.lot_size)
                if real_avg and real_avg > 0:
                    exec_fill_price = self._sanitize_exec_price(float(real_avg), exec_fill_price, qty)
                cost = round(qty * exec_fill_price, 2)

        self._reset_market_reject_counter_on_fill()
        price = exec_fill_price
        self.current_step = 0
        self.current_quantity = qty
        self.average_price = price
        self.current_invested = round(cost, 2)
        self.last_trade_price = price
        self.last_trade_quantity = qty
        self.position_open = True

        scale_val = getattr(self, 'scale', 2) or 2
        logger.info(f"🚀 [{self.name}] [{self.ticker}] СТАРТ ЦИКЛА #{self.cycles_completed + 1}: Покупка {qty} акций ({lots} лот) по цене {price:.{scale_val}f} ₽. Инвестировано: {cost:,.2f} ₽{order_info}")
        broker_name = getattr(self.adapter, 'broker_name', 'БКС') if self.adapter else 'БКС'
        self._record_trade_history(
            side="BUY",
            trade_type="entry",
            step=0,
            quantity=qty,
            price=price,
            entry_price=None,
            profit_rub=0.0,
            profit_pct=0.0,
            order_id=self.last_order_id
        )
        emit_trading_event(
            bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
            category="trades",
            severity="info",
            title=f"🛒 {self.name}: Старт цикла #{self.cycles_completed + 1}",
            message=f"Покупка {qty} акций ({lots} лот) по цене {price:.{scale_val}f} ₽. Инвестировано: {cost:,.2f} ₽.",
            ticker=self.ticker,
            bot_name=self.name,
            broker=broker_name,
            details={
                "price": price,
                "quantity": qty,
                "step": 0,
                "tradeType": "buy",
                "totalInvested": cost,
                "orderId": self.last_order_id,
            }
        )
        self.save_state()

        # Включение WebSocket БКС ТОЛЬКО ПОСЛЕ успешного исполнения стартовой заявки
        if self.broker == "bcs" and self.adapter and not self.paper_mode:
            self.start_bcs_websocket()

    def _apply_averaging_fill_delta(
        self,
        pending: Dict[str, Any],
        cum_executed_qty: int,
        exec_avg_price: float,
        is_terminal_fill: bool = False,
    ) -> int:
        """Учитывает дельту исполнения лимитной заявки усреднения (с защитой от двойного инкремента current_step)."""
        cum_qty = max(0, int(cum_executed_qty or 0))
        prev_accounted = max(0, int(pending.get("accounted_qty", 0) or 0))
        delta_qty = cum_qty - prev_accounted
        if delta_qty <= 0:
            return 0

        ref_price = float(pending.get("price") or self.cached_price or exec_avg_price or 0.0)
        fill_price = self._sanitize_exec_price(float(exec_avg_price or ref_price), ref_price, delta_qty)
        buy_cost = float(delta_qty) * fill_price

        prev_qty = int(self.current_quantity)
        prev_avg = float(self.average_price)
        prev_invested = float(self.current_invested) if self.current_invested > 0 else (prev_qty * prev_avg)

        new_total_invested = prev_invested + buy_cost
        new_total_qty = prev_qty + delta_qty
        new_avg_price = (new_total_invested / new_total_qty) if new_total_qty > 0 else fill_price

        if not pending.get("step_counted"):
            self.current_step += 1
            pending["step_counted"] = True

        self.current_quantity = new_total_qty
        self.average_price = new_avg_price
        self.current_invested = round(new_total_invested, 2)
        self.last_trade_price = fill_price
        self.last_trade_quantity = cum_qty
        self.position_open = True
        self.last_order_id = str(pending.get("order_id") or pending.get("client_order_id") or self.last_order_id or "")
        pending["accounted_qty"] = cum_qty
        self._reset_market_reject_counter_on_fill()

        scale_val = getattr(self, 'scale', 2) or 2
        lots = max(1, delta_qty // max(1, int(getattr(self, 'lot_size', 1) or 1)))
        broker_name = getattr(self.adapter, 'broker_name', 'БКС') if self.adapter else 'БКС'
        status_tag = "" if is_terminal_fill else " [ЧАСТИЧНОЕ ИСПОЛНЕНИЕ]"
        logger.info(
            f"⚡ [{self.name}] [{self.ticker}] УСРЕДНЕНИЕ ШАГ #{self.current_step}{status_tag}: Докупка +{delta_qty} акций ({lots} лот) "
            f"по {fill_price:.{scale_val}f} ₽ (+{buy_cost:,.2f} ₽). Новая средняя: {self.average_price:.{scale_val}f} ₽. "
            f"Всего в позиции: {self.current_quantity} шт ({self.current_invested:,.2f} ₽) | [Ордер #{self.last_order_id}]"
        )
        self._record_trade_history(
            side="BUY",
            trade_type="averaging",
            step=self.current_step,
            quantity=delta_qty,
            price=fill_price,
            entry_price=self.average_price,
            profit_rub=0.0,
            profit_pct=0.0,
            order_id=self.last_order_id,
        )
        emit_trading_event(
            bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
            category="trades",
            severity="info",
            title=f"⚡ {self.name}: Усреднение шаг #{self.current_step}",
            message=(
                f"Докупка +{delta_qty} акций ({lots} лот) по {fill_price:.{scale_val}f} ₽ (+{buy_cost:,.2f} ₽). "
                f"Новая средняя: {self.average_price:.{scale_val}f} ₽. Всего в позиции: {self.current_quantity} шт ({self.current_invested:,.2f} ₽)."
            ),
            ticker=self.ticker,
            bot_name=self.name,
            broker=broker_name,
            details={
                "price": fill_price,
                "quantity": delta_qty,
                "step": self.current_step,
                "tradeType": "buy",
                "totalInvested": self.current_invested,
                "orderId": self.last_order_id,
            },
        )
        return delta_qty

    def _apply_tp_fill_delta(
        self,
        pending: Dict[str, Any],
        cum_executed_qty: int,
        exec_avg_price: float,
    ) -> int:
        """
        Учитывает дельту исполнения лимитной заявки Тейк-Профита (Вариант Б):
        - При полном закрытии остатка (remaining_qty == 0) завершает цикл.
        - При частичном исполнении сохраняет average_price, current_step, last_trade_price и last_trade_quantity,
          а реализованную прибыль и остаток средств корректирует пропорционально проданному объему.
        """
        cum_qty = max(0, int(cum_executed_qty or 0))
        prev_accounted = max(0, int(pending.get("accounted_qty", 0) or 0))
        delta_qty = cum_qty - prev_accounted
        if delta_qty <= 0 or not self.position_open or self.current_quantity <= 0:
            return 0

        actual_sold = min(delta_qty, int(self.current_quantity))
        if actual_sold <= 0:
            return 0

        ref_price = float(pending.get("price") or self.cached_price or exec_avg_price or 0.0)
        fill_price = self._sanitize_exec_price(float(exec_avg_price or ref_price), ref_price, actual_sold)
        unit_cost = (self.current_invested / self.current_quantity) if (self.current_invested > 0 and self.current_quantity > 0) else self.average_price
        cost_basis_sold = float(actual_sold) * float(unit_cost)
        sell_sum = float(actual_sold) * fill_price
        partial_profit = sell_sum - cost_basis_sold
        partial_profit_pct = (partial_profit / cost_basis_sold * 100.0) if cost_basis_sold > 0 else 0.0

        self.total_realized_profit += partial_profit
        remaining_qty = max(0, int(self.current_quantity) - actual_sold)
        pending["accounted_qty"] = cum_qty
        self.last_order_id = str(pending.get("order_id") or pending.get("client_order_id") or self.last_order_id or "")
        self._reset_market_reject_counter_on_fill()

        scale_val = getattr(self, 'scale', 2) or 2
        lot_sz = max(1, int(getattr(self, 'lot_size', 1) or 1))
        lots_sold = max(1, actual_sold // lot_sz)
        broker_name = getattr(self.adapter, 'broker_name', 'БКС') if self.adapter else 'БКС'

        if remaining_qty == 0:
            self.cycles_completed += 1
            logger.info(
                f"🎯 [{self.name}] [{self.ticker}] ТЕЙК-ПРОФИТ ВЫПОЛНЕН! Продажа {actual_sold} акций ({lots_sold} лот) по {fill_price:.{scale_val}f} ₽. "
                f"Профит: +{partial_profit:,.2f} ₽ (+{partial_profit_pct:.2f}%). Всего накоплено: +{self.total_realized_profit:,.2f} ₽ | [Ордер #{self.last_order_id}]"
            )
            self._record_trade_history(
                side="SELL",
                trade_type="take_profit",
                step=self.current_step,
                quantity=actual_sold,
                price=fill_price,
                entry_price=self.average_price,
                profit_rub=partial_profit,
                profit_pct=partial_profit_pct,
                order_id=self.last_order_id,
            )
            emit_trading_event(
                bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
                category="take_profit",
                severity="success",
                title=f"🎯 {self.name}: Тейк-профит исполнен!",
                message=(
                    f"Продажа {actual_sold} акций ({lots_sold} лот) по цене {fill_price:.{scale_val}f} ₽. "
                    f"Прибыль: +{partial_profit:,.2f} ₽ (+{partial_profit_pct:.2f}%). "
                    f"Всего накоплено: +{self.total_realized_profit:,.2f} ₽ (цикл #{self.cycles_completed})."
                ),
                ticker=self.ticker,
                bot_name=self.name,
                broker=broker_name,
                details={
                    "price": fill_price,
                    "quantity": actual_sold,
                    "entryPrice": self.average_price,
                    "profitRub": partial_profit,
                    "profitPercent": partial_profit_pct,
                    "step": self.current_step,
                    "tradeType": "take_profit",
                    "orderId": self.last_order_id,
                },
            )
            self.position_open = False
            self.current_step = 0
            self.current_quantity = 0
            self.average_price = 0.0
            self.current_invested = 0.0
            self.last_trade_price = 0.0
            self.last_trade_quantity = 0
            self.pending_tp_order = None
            self.pending_averaging_order = None
            self.next_order_retry_time = time_module.time() + 10.0
        else:
            # Вариант Б: сохраняем average_price, current_step, last_trade_price и last_trade_quantity
            self.current_quantity = remaining_qty
            self.current_invested = round(max(0.0, self.current_invested - cost_basis_sold), 2)
            logger.warning(
                f"⚠️ [{self.name}] Частичное исполнение ТП (Вариант Б): продано {actual_sold} шт. по {fill_price:.{scale_val}f} ₽ "
                f"(профит +{partial_profit:,.2f} ₽). Остаток: {remaining_qty} шт., средняя {self.average_price:.{scale_val}f} ₽ и "
                f"шаг #{self.current_step} (last_trade_price={self.last_trade_price:.{scale_val}f} ₽) сохранены."
            )
            self._record_trade_history(
                side="SELL",
                trade_type="take_profit_partial",
                step=self.current_step,
                quantity=actual_sold,
                price=fill_price,
                entry_price=self.average_price,
                profit_rub=partial_profit,
                profit_pct=partial_profit_pct,
                order_id=self.last_order_id,
            )
        return actual_sold

    def _reconcile_pending_orders(self) -> None:
        """Сверяет отложенные лимитные заявки усреднения и тейк-профита со статусом у брокера."""
        if self.paper_mode or not self.adapter:
            return

        if getattr(self, 'pending_averaging_order', None):
            pending = self.pending_averaging_order
            oid = str(pending.get("order_id") or pending.get("client_order_id") or "")
            cid = str(pending.get("client_order_id") or "")
            st = self._broker_get_order_status(oid) if oid else None
            if st is None and cid and cid != oid:
                st = self._broker_get_order_status(cid)
            if st:
                code = int(st.get("status_code", 0) or 0)
                exec_qty = int(float(st.get("executedQuantity", 0.0) or 0.0))
                exec_avg = float(st.get("averagePrice", 0.0) or 0.0) or float(pending.get("price") or 0.0)
                if code == 2 and exec_qty <= 0:
                    exec_qty = int(pending.get("target_qty", 0) or 0)
                changed = False
                if exec_qty > int(pending.get("accounted_qty", 0) or 0):
                    self._apply_averaging_fill_delta(pending, exec_qty, exec_avg, is_terminal_fill=(code == 2))
                    changed = True
                if code == 2:
                    self.pending_averaging_order = None
                    self.pending_averaging_client_order_id = None
                    changed = True
                elif code in (4, 5, 8):
                    logger.info(
                        f"ℹ️ [{self.name}] Отложенная заявка усреднения #{oid} завершена со статусом {code} "
                        f"(учтено {pending.get('accounted_qty', 0)}/{pending.get('target_qty', 0)} шт.)."
                    )
                    self.pending_averaging_order = None
                    self.pending_averaging_client_order_id = None
                    changed = True
                if changed:
                    self.save_state()

        if getattr(self, 'pending_tp_order', None) and self.position_open:
            pending = self.pending_tp_order
            oid = str(pending.get("order_id") or pending.get("client_order_id") or "")
            cid = str(pending.get("client_order_id") or "")
            st = self._broker_get_order_status(oid) if oid else None
            if st is None and cid and cid != oid:
                st = self._broker_get_order_status(cid)
            if st:
                code = int(st.get("status_code", 0) or 0)
                exec_qty = int(float(st.get("executedQuantity", 0.0) or 0.0))
                exec_avg = float(st.get("averagePrice", 0.0) or 0.0) or float(pending.get("price") or 0.0)
                if code == 2 and exec_qty <= 0:
                    exec_qty = int(pending.get("target_qty", 0) or 0)
                changed = False
                if exec_qty > int(pending.get("accounted_qty", 0) or 0):
                    self._apply_tp_fill_delta(pending, exec_qty, exec_avg)
                    changed = True
                if code == 2:
                    self.pending_tp_order = None
                    changed = True
                elif code in (4, 5, 8):
                    logger.info(
                        f"ℹ️ [{self.name}] Отложенная заявка ТП #{oid} завершена со статусом {code} "
                        f"(продано {pending.get('accounted_qty', 0)}/{pending.get('target_qty', 0)} шт.)."
                    )
                    self.pending_tp_order = None
                    changed = True
                if changed:
                    self.save_state()

    def _is_order_still_active(self, oid: str, cid: str = "") -> bool:
        try:
            active_orders = self._broker_get_active_orders(self.ticker, force_refresh=True)
            targets = {x for x in (str(oid or "").strip(), str(cid or "").strip()) if x}
            for ao in active_orders:
                if str(ao.get("order_id") or "").strip() in targets or str(ao.get("client_order_id") or "").strip() in targets:
                    return True
            return False
        except Exception:
            return True

    def _cancel_and_reconcile_pending_averaging(self) -> bool:
        """Снимает неисполненную докупку перед продажей по ТП и дочитывает фактическое исполнение/остаток."""
        pending = getattr(self, 'pending_averaging_order', None)
        if not pending:
            return True
        oid = str(pending.get("order_id") or pending.get("client_order_id") or "")
        cid = str(pending.get("client_order_id") or "")
        if self.paper_mode or not self.adapter or not oid:
            self.pending_averaging_order = None
            self.pending_averaging_client_order_id = None
            self.save_state()
            return True

        self._reconcile_pending_orders()
        if not self.pending_averaging_order:
            return True

        logger.info(f"🛑 [{self.name}] Цена достигла ТП — снимаем отложенную заявку усреднения #{oid} перед продажей...")
        cancel_ok = self._broker_cancel_order(oid)
        if not cancel_ok and cid and cid != oid:
            cancel_ok = self._broker_cancel_order(cid)

        time_module.sleep(0.4)
        self._reconcile_pending_orders()
        if not self.pending_averaging_order:
            return True

        if cancel_ok and not self._is_order_still_active(oid, cid):
            self.pending_averaging_order = None
            self.pending_averaging_client_order_id = None
            self.save_state()
            return True

        logger.warning(f"⚠️ [{self.name}] Не удалось подтвердить снятие докупки #{oid} перед ТП. Откладываем продажу для защиты счёта.")
        return False

    def _cancel_and_reconcile_pending_tp(self) -> bool:
        """Снимает активную/частично исполненную заявку ТП (Вариант Б) при уходе цены вниз к очередному добору."""
        pending = getattr(self, 'pending_tp_order', None)
        if not pending:
            return True
        oid = str(pending.get("order_id") or pending.get("client_order_id") or "")
        cid = str(pending.get("client_order_id") or "")
        if self.paper_mode or not self.adapter or not oid:
            self.pending_tp_order = None
            self.save_state()
            return True

        self._reconcile_pending_orders()
        if not self.pending_tp_order:
            return True

        logger.info(f"🛑 [{self.name}] Цена ушла к шагу усреднения — снимаем заявку ТП #{oid} (Вариант Б)...")
        cancel_ok = self._broker_cancel_order(oid)
        if not cancel_ok and cid and cid != oid:
            cancel_ok = self._broker_cancel_order(cid)

        time_module.sleep(0.4)
        self._reconcile_pending_orders()
        if not self.pending_tp_order:
            return True

        if cancel_ok and not self._is_order_still_active(oid, cid):
            self.pending_tp_order = None
            self.save_state()
            return True

        logger.warning(f"⚠️ [{self.name}] Не удалось подтвердить снятие заявки ТП #{oid} перед докупкой. Новая покупка отложена.")
        return False

    def execute_averaging_trade(self, price: float):
        """Шаг усреднения сетки Мартингейла (безопасное выставление и удержание лимитки без перестановки)"""
        now = time_module.time()
        if now < self.next_order_retry_time:
            return
        if getattr(self, 'pending_averaging_order', None) or getattr(self, 'pending_tp_order', None):
            return
        max_steps = int(getattr(self, 'max_steps', 0) or 0)
        if max_steps > 0 and self.current_step >= max_steps:
            if now - getattr(self, '_last_max_steps_warn', 0.0) > 1800.0:
                self._last_max_steps_warn = now
                logger.info(
                    f"🛑 [{self.name}] Достигнут лимит шагов усреднения ({self.current_step}/{max_steps}, режим «Высокий риск»). "
                    f"Новые докупки приостановлены до закрытия позиции по тейк-профиту."
                )
            return

        order_price = self.adjust_price_to_step(price) if self.effective_order_type() == "limit" else price

        # Учитываем Вариант Б: если остаток после частичного ТП уменьшился, базу объёма не раздуваем сверх остатка
        effective_ref_qty = (
            min(int(self.last_trade_quantity or 0), int(self.current_quantity or 0))
            if (self.last_trade_quantity > 0 and self.current_quantity > 0)
            else int(self.current_quantity or 0)
        )
        last_cost = effective_ref_qty * self.last_trade_price
        if last_cost <= 0:
            last_cost = self.current_invested if self.current_invested > 0 else (self.current_quantity * self.average_price)

        min_required_invest = self.lot_size * order_price
        C_min = min_required_invest / last_cost if last_cost > 0 else 1.0
        effective_C = self.C
        if self.C < C_min:
            if C_min <= 1.0:
                effective_C = C_min
            else:
                logger.error(f"❌ [{self.name}] Даже C=1.0 не хватит на 1 лот (требуется C={C_min:.2f})")
                return

        new_capital = last_cost * effective_C
        if new_capital < min_required_invest:
            new_capital = min_required_invest

        max_lots_by_E = int((self.E - self.current_invested) // (self.lot_size * order_price))
        if max_lots_by_E <= 0:
            logger.warning(f"⚠️ [{self.name}] Достигнут лимит кошелька E ({self.E:,.0f} ₽). Докупка пропущена.")
            if now - getattr(self, '_last_budget_limit_notif', 0.0) > 1800.0:
                self._last_budget_limit_notif = now
                emit_trading_event(
                    bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="warn",
                    title=f"⚠️ {self.name}: Достигнут лимит кошелька E",
                    message=f"В позицию инвестировано {self.current_invested:,.2f} ₽ из выделенного бюджета {self.E:,.2f} ₽. Дальнейшие усреднения приостановлены до закрытия позиции по тейк-профиту.",
                    ticker=self.ticker,
                    bot_name=self.name,
                    broker=getattr(self.adapter, 'broker_name', 'БКС') if self.adapter else 'БКС',
                    details={"investedRub": self.current_invested, "budgetRub": self.E}
                )
            return

        possible_lots = int(new_capital // (self.lot_size * order_price))
        if possible_lots <= 0:
            possible_lots = 1
        lots = min(possible_lots, max_lots_by_E)
        buy_qty = self.adjust_quantity_to_lot(lots * self.lot_size)
        if buy_qty <= 0:
            return
        lots = max(1, buy_qty // self.lot_size)
        buy_cost = buy_qty * order_price

        # Строгая проверка баланса у брокера
        if not self._check_cash_available(buy_cost, operation_name=f"усреднения (Шаг #{self.current_step + 1})"):
            return

        # Идемпотентность: сохраняем и переиспользуем client_order_id при повторах
        cid = getattr(self, 'pending_averaging_client_order_id', None)
        if not cid:
            cid = str(uuid.uuid4())
            self.pending_averaging_client_order_id = cid
        else:
            if self.adapter and not self.paper_mode:
                existing_status = self._broker_get_order_status(cid)
                if existing_status:
                    st_code = existing_status.get("status_code", -1)
                    if st_code == 2 or (existing_status.get("executedQuantity", 0.0) >= buy_qty and buy_qty > 0):
                        logger.info(f"✅ [{self.name}] [IDEMPOTENCY RECOVERY] Ранее отправленный ордер усреднения {cid} уже исполнен биржей!")
                        self.pending_averaging_client_order_id = None
                        self._reset_network_failure()
                        self._reset_market_reject_counter_on_fill()
                        exec_qty = int(existing_status.get("executedQuantity", buy_qty))
                        exec_avg = self._sanitize_exec_price(float(existing_status.get("averagePrice", order_price) or order_price), order_price, exec_qty)
                        buy_qty = exec_qty
                        buy_cost = buy_qty * exec_avg
                        self._finalize_averaging_position(buy_qty, max(1, buy_qty // self.lot_size), exec_avg, buy_cost, existing_status.get("orderId") or cid)
                        return
                    elif st_code in (0, 1):
                        pending_av = {
                            "order_id": str(existing_status.get("orderId") or cid),
                            "client_order_id": str(cid),
                            "side": "BUY",
                            "target_qty": int(buy_qty),
                            "price": float(order_price),
                            "accounted_qty": 0,
                            "step_counted": False,
                            "created_at": time_module.time(),
                        }
                        self.pending_averaging_order = pending_av
                        self.pending_averaging_client_order_id = None
                        if st_code == 1:
                            ex_q = int(float(existing_status.get("executedQuantity", 0.0) or 0.0))
                            ex_a = float(existing_status.get("averagePrice", 0.0) or order_price)
                            if ex_q > 0:
                                self._apply_averaging_fill_delta(pending_av, ex_q, ex_a, is_terminal_fill=False)
                        self.save_state()
                        return
                    elif st_code in (4, 5, 8):
                        self.pending_averaging_client_order_id = None
                        cid = str(uuid.uuid4())
                        self.pending_averaging_client_order_id = cid

        order_info = ""
        exec_fill_price = order_price
        if self.adapter and not self.paper_mode:
            ok, order_id, err, exec_info = self._broker_send_order(
                side="BUY",
                qty=buy_qty,
                price=order_price,
                cid=cid
            )
            broker_name = self.adapter.broker_name if self.adapter else "БКС"
            if not ok:
                err_str = re.sub(r"\s*\[tracking_id=[^\]]+\]", "", str(err or '').strip(), flags=re.IGNORECASE)
                err_str = re.sub(r"^(?:Ошибка\s+(?:Финам\s+gRPC|gRPC|REST\s+\d+)\s*:\s*)+", "", err_str, flags=re.IGNORECASE).strip()
                err_str = re.sub(r"^(?:gRPC\s+[A-Z_]+\s*:\s*)+", "", err_str, flags=re.IGNORECASE).strip()
                if err_str in ("30079", "[30079]"):
                    err_str = "[30079] Инструмент недоступен для неквалифицированных инвесторов / требуется тестирование"
                elif err_str in ("30081", "[30081]"):
                    err_str = "[30081] Для совершения сделки необходимо пройти тестирование у брокера"
                err_lower = err_str.lower()
                is_timeout = err_str and any(t in err_lower for t in ('timed out', 'timeout', 'connection', 'reset', 'urlopen error'))
                is_qual_err = err_str and any(
                    t in err_lower
                    for t in (
                        'квалификац', 'qualification', 'тестирован', '[257]', 'требующие тестирования',
                        'qualified investor', 'неквалифицирован', 'unqualified', '30079', '30081',
                        'недоступен для', 'пройти тестирование', 'нет прав на торговлю', 'нет прав',
                        'код 10', 'code 10', 'not authorized'
                    )
                )
                if is_timeout:
                    self._handle_network_failure(err_str, operation="усреднение")
                elif is_qual_err:
                    self.pending_averaging_client_order_id = None
                    self._reset_network_failure()
                    self.next_order_retry_time = now + 1800.0
                    logger.warning(f"⛔ [{self.name}] Усреднение отложено на 30 мин: {broker_name} отклонил заявку ({err_str}).")
                    if now - getattr(self, '_last_qual_notif', 0.0) > 1800.0:
                        self._last_qual_notif = now
                        emit_trading_event(
                            bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
                            category="risk_alerts",
                            severity="error",
                            title=f"⛔ {self.name}: Требуется тестирование / квалификация",
                            message=(
                                f"Брокер {broker_name} отклонил заявку усреднения по {self.ticker}: {err_str}. "
                                f"Подтвердите квалификационный уровень или пройдите тестирование в приложении брокера."
                            ),
                            ticker=self.ticker,
                            bot_name=self.name,
                            broker=broker_name,
                            details={"errorCode": err_str[:200]}
                        )
                else:
                    self.pending_averaging_client_order_id = None
                    self._reset_network_failure()
                    switched = self._record_market_order_reject_if_applicable(err_str)
                    self.next_order_retry_time = (now + 1.0) if switched else (now + 45.0)
                    logger.warning(
                        f"⏳ [{self.name}] Усреднение отложено: {broker_name} отклонил заявку ({err_str})."
                    )
                    if now - getattr(self, '_last_reject_notif', 0.0) > 600.0:
                        self._last_reject_notif = now
                        emit_trading_event(
                            bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
                            category="risk_alerts",
                            severity="warn",
                            title=f"⚠️ {self.name}: Заявка усреднения отклонена",
                            message=f"Шлюз {broker_name} отклонил заявку усреднения ({err_str}).",
                            ticker=self.ticker,
                            bot_name=self.name,
                            broker=broker_name,
                            details={"errorCode": err_str[:200]}
                        )
                self.save_state()
                return

            self.pending_averaging_client_order_id = None
            self._reset_network_failure()
            self.last_order_id = str(order_id)
            order_info = f" | [{broker_name} Стакан: Заявка #{order_id}]"

            # Короткий опрос мгновенного исполнения (без перестановки цены)
            if not exec_info or exec_info.get("status_code", 0) == 0:
                if getattr(self, 'backtest_mode', False):
                    st_chk = self._broker_get_order_status(str(order_id) or cid)
                    if st_chk and st_chk.get("status_code") in (1, 2, 4, 5, 8):
                        exec_info = st_chk
                else:
                    poll_deadline = time_module.time() + 1.4
                    while time_module.time() < poll_deadline:
                        time_module.sleep(0.35)
                        st_chk = self._broker_get_order_status(str(order_id) or cid)
                        if st_chk and st_chk.get("status_code") in (1, 2, 4, 5, 8):
                            exec_info = st_chk
                            break

            st_code = int((exec_info or {}).get("status_code", 0) or 0)
            if st_code == 2:
                self._reset_market_reject_counter_on_fill()
                exec_qty = exec_info.get("executedQuantity", 0.0)
                exec_avg = exec_info.get("averagePrice", 0.0)
                if exec_qty > 0:
                    buy_qty = int(exec_qty)
                    lots = max(1, buy_qty // self.lot_size)
                if exec_avg > 0:
                    exec_fill_price = self._sanitize_exec_price(float(exec_avg), order_price, buy_qty)
                buy_cost = buy_qty * exec_fill_price
            elif st_code in (4, 5, 8):
                exec_qty = int(float((exec_info or {}).get("executedQuantity", 0.0) or 0.0))
                if exec_qty > 0:
                    exec_avg = float((exec_info or {}).get("averagePrice", 0.0) or order_price)
                    tmp_pending = {
                        "order_id": str(order_id or cid),
                        "client_order_id": str(cid),
                        "side": "BUY",
                        "target_qty": int(buy_qty),
                        "price": float(order_price),
                        "accounted_qty": 0,
                        "step_counted": False,
                    }
                    self._apply_averaging_fill_delta(tmp_pending, exec_qty, exec_avg, is_terminal_fill=True)
                self.save_state()
                logger.warning(f"⚠️ [{self.name}] Заявка усреднения #{order_id} завершена со статусом {st_code} без полного исполнения.")
                return
            else:
                # Заявка осталась в стакане (NEW или PARTIALLY_FILLED) — фиксируем pending_averaging_order и НЕ считаем неисполненное купленным
                pending_av = {
                    "order_id": str(order_id or cid),
                    "client_order_id": str(cid),
                    "side": "BUY",
                    "target_qty": int(buy_qty),
                    "price": float(order_price),
                    "accounted_qty": 0,
                    "step_counted": False,
                    "created_at": time_module.time(),
                }
                self.pending_averaging_order = pending_av
                if st_code == 1 and exec_info:
                    exec_qty = int(float(exec_info.get("executedQuantity", 0.0) or 0.0))
                    exec_avg = float(exec_info.get("averagePrice", 0.0) or order_price)
                    if exec_qty > 0:
                        self._apply_averaging_fill_delta(pending_av, exec_qty, exec_avg, is_terminal_fill=False)
                self.save_state()
                logger.info(
                    f"⏳ [{self.name}] Лимитная заявка усреднения #{pending_av['order_id']} ({buy_qty} шт. по {order_price}) "
                    f"оставлена в стакане без перестановки. Новые докупки заблокированы до исполнения или снятия."
                )
                return

        self._reset_market_reject_counter_on_fill()
        self._finalize_averaging_position(buy_qty, lots, exec_fill_price, buy_cost, order_info)

    def _finalize_averaging_position(self, buy_qty: int, lots: int, price: float, buy_cost: float, order_info_or_id: str):
        """Фиксация шага усреднения, расчет новой средней цены и сверка с портфелем брокера"""
        order_info = order_info_or_id if str(order_info_or_id).startswith(" | [") else f" | [Ордер #{order_info_or_id}]"

        prev_qty = int(self.current_quantity)
        prev_avg = float(self.average_price)
        prev_invested = float(self.current_invested) if self.current_invested > 0 else (prev_qty * prev_avg)

        # Рассчитываем новую позицию: предыдущая позиция + исполненная заявка усреднения
        new_total_invested = prev_invested + buy_cost
        new_total_qty = prev_qty + buy_qty
        new_avg_price = new_total_invested / new_total_qty if new_total_qty > 0 else price

        self.current_step += 1
        scale_val = getattr(self, 'scale', 2) or 2

        # Если LIVE-режим, запрашиваем подтвержденную позицию у брокера (с принудительным сбросом кэша)
        if self.adapter and not self.paper_mode:
            time_module.sleep(0.6)
            real_qty, real_avg = self._broker_get_position(force_refresh=True)
            if real_qty is not None and real_qty > 0:
                self.current_quantity = max(int(real_qty), new_total_qty)
                broker_avg_is_stale = (
                    not real_avg
                    or real_avg <= 0
                    or (prev_qty > 0 and abs(price - prev_avg) > 1e-4 and abs(float(real_avg) - prev_avg) < 1e-3)
                    or (new_avg_price > 0 and abs(float(real_avg) - new_avg_price) / new_avg_price > 0.0025)
                )
                if broker_avg_is_stale:
                    self.average_price = new_avg_price
                    self.current_invested = round(new_total_invested, 2)
                else:
                    self.average_price = float(real_avg)
                    self.current_invested = round(self.current_quantity * self.average_price, 2)
                    if buy_qty > 0 and self.current_quantity == new_total_qty:
                        implied_buy_cost = round(self.current_invested - prev_invested, 2)
                        implied_price = round(implied_buy_cost / buy_qty, max(scale_val, 4))
                        if implied_price > 0 and abs(implied_price - price) / price <= 0.03:
                            price = implied_price
                            buy_cost = round(buy_qty * price, 2)
            else:
                self.current_quantity = new_total_qty
                self.average_price = new_avg_price
                self.current_invested = round(new_total_invested, 2)
        else:
            self.current_quantity = new_total_qty
            self.average_price = new_avg_price
            self.current_invested = round(new_total_invested, 2)

        self.last_trade_price = price
        self.last_trade_quantity = buy_qty

        logger.info(f"⚡ [{self.name}] [{self.ticker}] УСРЕДНЕНИЕ ШАГ #{self.current_step}: Докупка +{buy_qty} акций ({lots} лот) по {price:.{scale_val}f} ₽ (+{buy_cost:,.2f} ₽). Новая средняя: {self.average_price:.{scale_val}f} ₽. Всего в позиции: {self.current_quantity} шт ({self.current_invested:,.2f} ₽){order_info}")
        broker_name = getattr(self.adapter, 'broker_name', 'БКС') if self.adapter else 'БКС'
        self._record_trade_history(
            side="BUY",
            trade_type="averaging",
            step=self.current_step,
            quantity=buy_qty,
            price=price,
            entry_price=self.average_price,
            profit_rub=0.0,
            profit_pct=0.0,
            order_id=self.last_order_id
        )
        emit_trading_event(
            bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
            category="trades",
            severity="info",
            title=f"⚡ {self.name}: Усреднение шаг #{self.current_step}",
            message=f"Докупка +{buy_qty} акций ({lots} лот) по {price:.{scale_val}f} ₽ (+{buy_cost:,.2f} ₽). Новая средняя: {self.average_price:.{scale_val}f} ₽. Всего в позиции: {self.current_quantity} шт ({self.current_invested:,.2f} ₽).",
            ticker=self.ticker,
            bot_name=self.name,
            broker=broker_name,
            details={
                "price": price,
                "quantity": buy_qty,
                "step": self.current_step,
                "tradeType": "buy",
                "totalInvested": self.current_invested,
                "orderId": self.last_order_id,
            }
        )
        self.save_state()

    def execute_take_profit(self, price: float):
        """Фиксация прибыли и закрытие цикла (с безопасным ожиданием лимитки и Вариантом Б)"""
        now = time_module.time()
        if now < self.next_order_retry_time:
            return
        if getattr(self, 'pending_tp_order', None) or getattr(self, 'pending_averaging_order', None):
            return

        order_price = self.adjust_price_to_step(price) if self.effective_order_type() == "limit" else price
        qty_to_sell = int(self.current_quantity)
        if qty_to_sell <= 0:
            return
        lots_to_sell = max(1, qty_to_sell // max(1, int(getattr(self, 'lot_size', 1) or 1)))
        sell_sum = qty_to_sell * order_price
        profit = sell_sum - self.current_invested
        profit_pct = (profit / self.current_invested) * 100 if self.current_invested > 0 else 0.0

        order_info = ""
        exec_fill_price = order_price
        if self.adapter and not self.paper_mode:
            broker_name = self.adapter.broker_name if self.adapter else "БКС"
            # Защита от перепродажи/шорта: сверка фактического остатка в портфеле брокера
            real_qty, _ = self._broker_get_position()
            if real_qty is not None:
                if real_qty <= 0:
                    logger.warning(f"⚠️ [{self.name}] Позиция по {self.ticker} в {broker_name} уже закрыта (0 шт.). Сброс позиции в ноль без начисления фиктивной прибыли.")
                    self.position_open = False
                    self.current_step = 0
                    self.current_quantity = 0
                    self.average_price = 0.0
                    self.current_invested = 0.0
                    self.last_trade_price = 0.0
                    self.last_trade_quantity = 0
                    self.next_order_retry_time = time_module.time() + 5.0
                    self.save_state()
                    return
                elif real_qty < qty_to_sell:
                    logger.warning(f"⚠️ [{self.name}] Коррекция объема продажи: в боте {qty_to_sell} шт., в {broker_name} фактически доступно {int(real_qty)} шт. Отправка ордера на {int(real_qty)} шт.")
                    qty_to_sell = int(real_qty)
                    lots_to_sell = max(1, qty_to_sell // max(1, int(getattr(self, 'lot_size', 1) or 1)))

            tp_cid = str(uuid.uuid4())
            ok, order_id, err, exec_info = self._broker_send_order(
                side="SELL",
                qty=qty_to_sell,
                price=order_price,
                cid=tp_cid,
            )
            if not ok:
                is_timeout = err and any(t in str(err).lower() for t in ('timed out', 'timeout', 'connection', 'reset', 'urlopen error'))
                if is_timeout:
                    self._handle_network_failure(str(err), operation="тейк-профит")
                else:
                    self._reset_network_failure()
                    switched = self._record_market_order_reject_if_applicable(str(err or ''))
                    self.next_order_retry_time = (now + 1.0) if switched else (now + 15.0)
                    logger.warning(f"⏳ [{self.name}] Тейк-профит отложен: {broker_name} отклонил заявку ({err}).")
                self.save_state()
                return

            self._reset_network_failure()
            self.last_order_id = str(order_id)
            order_info = f" | [{broker_name} Продажа: Заявка #{order_id}]"

            # Короткий опрос мгновенного исполнения
            if not exec_info or exec_info.get("status_code", 0) == 0:
                if getattr(self, 'backtest_mode', False):
                    st_chk = self._broker_get_order_status(str(order_id) or tp_cid)
                    if st_chk and st_chk.get("status_code") in (1, 2, 4, 5, 8):
                        exec_info = st_chk
                else:
                    poll_deadline = time_module.time() + 1.4
                    while time_module.time() < poll_deadline:
                        time_module.sleep(0.35)
                        st_chk = self._broker_get_order_status(str(order_id) or tp_cid)
                        if st_chk and st_chk.get("status_code") in (1, 2, 4, 5, 8):
                            exec_info = st_chk
                            break

            st_code = int((exec_info or {}).get("status_code", 0) or 0)
            if st_code == 2:
                self._reset_market_reject_counter_on_fill()
                exec_avg = (exec_info or {}).get("averagePrice", 0.0)
                if exec_avg > 0:
                    exec_fill_price = self._sanitize_exec_price(float(exec_avg), order_price, qty_to_sell)
                sell_sum = qty_to_sell * exec_fill_price
                profit = sell_sum - self.current_invested
                profit_pct = (profit / self.current_invested) * 100 if self.current_invested > 0 else 0.0
            elif st_code in (4, 5, 8):
                exec_qty = int(float((exec_info or {}).get("executedQuantity", 0.0) or 0.0))
                if exec_qty > 0:
                    exec_avg = float((exec_info or {}).get("averagePrice", 0.0) or order_price)
                    tmp_pending = {
                        "order_id": str(order_id or tp_cid),
                        "client_order_id": str(tp_cid),
                        "side": "SELL",
                        "target_qty": int(qty_to_sell),
                        "price": float(order_price),
                        "accounted_qty": 0,
                    }
                    self._apply_tp_fill_delta(tmp_pending, exec_qty, exec_avg)
                self.save_state()
                logger.warning(f"⚠️ [{self.name}] Заявка ТП #{order_id} завершена со статусом {st_code} без полного закрытия цикла.")
                return
            else:
                # Заявка осталась активной в стакане (NEW=0 или PARTIALLY_FILLED=1): цикл НЕ закрываем фиктивно
                pending_tp = {
                    "order_id": str(order_id or tp_cid),
                    "client_order_id": str(tp_cid),
                    "side": "SELL",
                    "target_qty": int(qty_to_sell),
                    "price": float(order_price),
                    "accounted_qty": 0,
                    "created_at": time_module.time(),
                }
                self.pending_tp_order = pending_tp
                if st_code == 1 and exec_info:
                    exec_qty = int(float(exec_info.get("executedQuantity", 0.0) or 0.0))
                    exec_avg = float(exec_info.get("averagePrice", 0.0) or order_price)
                    if exec_qty > 0:
                        self._apply_tp_fill_delta(pending_tp, exec_qty, exec_avg)
                self.save_state()
                if self.position_open:
                    logger.info(
                        f"⏳ [{self.name}] Заявка тейк-профита #{pending_tp['order_id']} ({qty_to_sell} шт. по {order_price}) "
                        f"остаётся активной в стакане. Цикл продолжается до полного исполнения."
                    )
                return

        self._reset_market_reject_counter_on_fill()
        price = exec_fill_price
        self.total_realized_profit += profit
        self.cycles_completed += 1

        scale_val = getattr(self, 'scale', 2) or 2
        logger.info(f"🎯 [{self.name}] [{self.ticker}] ТЕЙК-ПРОФИТ ВЫПОЛНЕН! Продажа {qty_to_sell} акций ({lots_to_sell} лот) по {price:.{scale_val}f} ₽. Профит цикла: +{profit:,.2f} ₽ (+{profit_pct:.2f}%). Всего накоплено: +{self.total_realized_profit:,.2f} ₽{order_info}")
        broker_name = getattr(self.adapter, 'broker_name', 'БКС') if self.adapter else 'БКС'
        self._record_trade_history(
            side="SELL",
            trade_type="take_profit",
            step=self.current_step,
            quantity=qty_to_sell,
            price=price,
            entry_price=self.average_price,
            profit_rub=profit,
            profit_pct=profit_pct,
            order_id=self.last_order_id
        )
        emit_trading_event(
            bot_id=self.bot_id,
            user_id=getattr(self, 'user_id', None),
            category="take_profit",
            severity="success",
            title=f"🎯 {self.name}: Тейк-профит исполнен!",
            message=f"Продажа {qty_to_sell} акций ({lots_to_sell} лот) по цене {price:.{scale_val}f} ₽. Прибыль цикла: +{profit:,.2f} ₽ (+{profit_pct:.2f}%). Всего накоплено: +{self.total_realized_profit:,.2f} ₽ (цикл #{self.cycles_completed}).",
            ticker=self.ticker,
            bot_name=self.name,
            broker=broker_name,
            details={
                "price": price,
                "quantity": qty_to_sell,
                "entryPrice": self.average_price,
                "profitRub": profit,
                "profitPercent": profit_pct,
                "step": self.current_step,
                "tradeType": "take_profit",
                "orderId": self.last_order_id,
            }
        )

        self.position_open = False
        self.current_step = 0
        self.current_quantity = 0
        self.average_price = 0.0
        self.current_invested = 0.0
        self.last_trade_price = 0.0
        self.last_trade_quantity = 0
        self.pending_tp_order = None
        self.pending_averaging_order = None
        # Пауза 10 сек для синхронизации клиринга и высвобождения средств перед новым циклом
        self.next_order_retry_time = time_module.time() + 10.0
        self.save_state()

    def _record_trade_history(
        self,
        side: str,
        trade_type: str,
        step: Optional[int],
        quantity: int,
        price: float,
        entry_price: Optional[float] = None,
        profit_rub: float = 0.0,
        profit_pct: float = 0.0,
        order_id: Optional[str] = None
    ):
        """Сохраняет детальную запись о совершенной сделке в локальный файл workdir/trades_history.json"""
        try:
            now_iso = datetime.now(timezone.utc).isoformat()
            self.last_trade_at = now_iso
            rec = {
                "id": f"trd_{self.bot_id}_{int(time_module.time() * 1000)}_{side}_{quantity}",
                "botId": self.bot_id,
                "botName": self.name,
                "botType": "antigeil",
                "broker": getattr(self, "broker", "bcs"),
                "ticker": self.ticker,
                "side": side,
                "tradeType": trade_type,
                "step": step,
                "quantity": quantity,
                "price": round(float(price), 6),
                "volumeRub": round(float(quantity) * float(price), 2),
                "entryPrice": round(float(entry_price), 6) if entry_price else None,
                "realizedPnlRub": round(float(profit_rub), 2),
                "realizedPnlPct": round(float(profit_pct), 2),
                "commission": 0.0,
                "orderId": str(order_id) if order_id else None,
                "createdAt": now_iso,
            }
            if hasattr(self, "_backtest_trades") and isinstance(self._backtest_trades, list):
                self._backtest_trades.append(rec)
            if getattr(self, 'backtest_mode', False):
                return

            hist_path = os.path.join(self.workdir, "trades_history.json")
            history = []
            if os.path.exists(hist_path):
                try:
                    with open(hist_path, "r", encoding="utf-8") as f:
                        loaded = json.load(f)
                        if isinstance(loaded, list):
                            history = loaded
                except Exception:
                    history = []
            history.append(rec)
            if len(history) > 1000:
                history = history[-1000:]
            with open(hist_path, "w", encoding="utf-8") as f:
                json.dump(history, f, ensure_ascii=False, indent=2)
        except Exception as e:
            logger.debug(f"[{self.name}] Ошибка записи в trades_history.json: {e}")

    def save_state(self):
        if getattr(self, 'backtest_mode', False):
            return
        workdir_state = os.path.join(self.workdir, "state.json")
        legacy_state = f"state/bot_{self.bot_id}_state.json"
        try:
            scale_val = getattr(self, 'scale', 2) or 2
            round_digits = max(4, scale_val)

            max_steps_val = int(getattr(self, 'max_steps', 0) or 0)
            averaging_allowed = self.position_open and not (max_steps_val > 0 and self.current_step >= max_steps_val)

            state_data = {
                "bot_id": self.bot_id,
                "bot_type": "antigeil",
                "risk_mode": getattr(self, 'risk_mode', 'low'),
                "max_steps": max_steps_val,
                "ticker": self.ticker,
                "name": self.name,
                "E": self.E,
                "P": self.P,
                "Z": self.Z,
                "C": self.C,
                "order_type": self.effective_order_type(),
                "configured_order_type": getattr(self, '_configured_order_type', self.order_type),
                "start_amount": self.start_amount,
                "start_lots": self.start_lots,
                "account_id": self.account_id,
                "position_open": self.position_open,
                "current_step": self.current_step,
                "current_quantity": self.current_quantity,
                "average_price": round(self.average_price, round_digits),
                "current_invested": round(self.current_invested, 2),
                "last_trade_price": round(self.last_trade_price, round_digits),
                "last_trade_quantity": int(getattr(self, 'last_trade_quantity', 0) or 0),
                "take_profit_price": round(self.average_price * (1 + self.Z / 100.0), round_digits) if self.position_open else 0.0,
                "next_drop_price": round(self.last_trade_price * (1 - self.P / 100.0), round_digits) if averaging_allowed else 0.0,
                "total_realized_profit": round(self.total_realized_profit, 2),
                "cycles_completed": self.cycles_completed,
                "last_price": round(self.cached_price, round_digits),
                "price_source": getattr(self, 'price_source', 'moex_iss'),
                "bcs_ws_connected": bool(getattr(self, 'bcs_ws_client', None) and self.bcs_ws_client.is_connected),
                "scale": scale_val,
                "last_order_id": self.last_order_id,
                "last_trade_at": getattr(self, 'last_trade_at', None),
                "pending_averaging_client_order_id": getattr(self, 'pending_averaging_client_order_id', None),
                "pending_averaging_order": getattr(self, 'pending_averaging_order', None),
                "pending_tp_order": getattr(self, 'pending_tp_order', None),
                "network_error_count": getattr(self, 'network_error_count', 0),
                "broker": getattr(self, 'broker', 'bcs'),
                "broker_name": self.adapter.broker_name if self.adapter else "БКС Мир Инвестиций",
                "is_live_broker": bool(not self.paper_mode and self.adapter and getattr(self.adapter, "broker_id", "") != "paper"),
                "market_status": getattr(self, '_last_schedule_reason', ""),
                "preflight_passed": getattr(self, 'preflight_passed', True),
                "pnl_bug_20261102_fixed": bool(getattr(self, 'pnl_bug_20261102_fixed', False)),
                "workdir": self.workdir,
                "pid": os.getpid(),
                "updated_at": datetime.now(timezone.utc).isoformat()
            }

            # 1. Сохранение в изолированный workdir (Основной источник правды)
            with open(workdir_state, 'w', encoding='utf-8') as f:
                json.dump(state_data, f, ensure_ascii=False, indent=2)
            try:
                os.chmod(workdir_state, 0o600)
            except Exception:
                pass

            # 2. Зеркалирование в legacy state/bot_<id>_state.json для обратной совместимости
            try:
                os.makedirs('state', mode=0o700, exist_ok=True)
                with open(legacy_state, 'w', encoding='utf-8') as f:
                    json.dump(state_data, f, ensure_ascii=False, indent=2)
                try:
                    os.chmod(legacy_state, 0o600)
                except Exception:
                    pass
            except Exception:
                pass

            # 3. Синхронизация состояния в PostgreSQL через локальный серверный API
            # Отправляем только если изменились значимые поля (кроме last_price/updated_at/market_status/price_source) или раз в 15 с
            try:
                _ignored_sync_keys = ("last_price", "updated_at", "market_status", "price_source")
                _sig_payload = {k: v for k, v in state_data.items() if k not in _ignored_sync_keys}
                _sync_sig = json.dumps(_sig_payload, sort_keys=True, ensure_ascii=False, default=str)
                _now_sync = time_module.time()
                _last_sig = getattr(self, "_last_node_sync_sig", None)
                _last_ts = float(getattr(self, "_last_node_sync_ts", 0.0) or 0.0)
                if _sync_sig != _last_sig or (_now_sync - _last_ts) >= 15.0:
                    self._last_node_sync_sig = _sync_sig
                    self._last_node_sync_ts = _now_sync
                    import urllib.request
                    req_url = f"http://127.0.0.1:{self._get_internal_api_port()}/api/internal/bots/{self.bot_id}/state"
                    req_data = json.dumps(state_data).encode('utf-8')
                    req = urllib.request.Request(
                        req_url,
                        data=req_data,
                        headers={'Content-Type': 'application/json', 'User-Agent': 'Botik-Process/1.0', 'X-Internal-Secret': os.environ.get('INTERNAL_API_SECRET', '')}
                    )
                    with urllib.request.urlopen(req, timeout=1.0) as resp:
                        pass
            except Exception:
                pass
        except Exception:
            pass

    @staticmethod
    def _get_internal_api_port() -> int:
        raw_port = str(os.environ.get('PORT') or '3000').strip()
        try:
            port = int(raw_port)
            if 1 <= port <= 65535:
                return port
        except (TypeError, ValueError):
            pass
        return 3000

    def run_tick(self) -> float:
        """
        Выполняет одну итерацию алгоритма и возвращает рекомендуемое время сна (в секундах)
        до следующей итерации для энергосберегающего режима в нерабочее время биржи.
        """
        # Если Preflight еще не пройден — блокируем любые сделки и пробуем перепроверить брокера
        if self.adapter and not self.paper_mode and not getattr(self, 'preflight_passed', False):
            if not self._rest_request_allowed():
                return 60.0
            now = time_module.time()
            if now - getattr(self, '_last_preflight_retry', 0.0) > 10.0:
                self._last_preflight_retry = now
                self.run_preflight(max_retries=2, retry_delay=1.0)
            if not getattr(self, 'preflight_passed', False):
                self.save_state()
                return 10.0

        # Периодический возврат неиспользуемых страниц кучи ОС (раз в 15 минут)
        if not getattr(self, 'backtest_mode', False):
            now_tick = time_module.time()
            if now_tick - getattr(self, '_last_memory_trim_time', 0.0) >= 900.0:
                self._last_memory_trim_time = now_tick
                release_unused_memory()

        # 1. Проверка часов работы биржи ПЕРЕД любыми сетевыми запросами цены
        is_market_open, schedule_reason = self.check_schedule()
        self._last_schedule_reason = schedule_reason
        if not is_market_open:
            now = time_module.time()
            is_auction = any(k in schedule_reason.lower() for k in ('аукцион', 'auction'))
            log_interval = 300 if is_auction else 1800
            reason_changed = (schedule_reason != getattr(self, '_last_logged_schedule_reason', None))
            if reason_changed or (now - self._last_schedule_log_time >= log_interval):
                self._last_schedule_log_time = now
                self._last_logged_schedule_reason = schedule_reason
                if is_auction:
                    logger.info(f"⏸️ [{self.name}] {schedule_reason}")
                else:
                    logger.info(f"⏳ [{self.name}] Торги на MOEX TQBR сейчас закрыты ({schedule_reason}). Ожидание открытия биржи...")

            # Если в нерабочее время кэшированная цена почему-либо равна 0, опрашиваем ТОЛЬКО если REST не заблокирован ночным окном
            if self.cached_price <= 0:
                if self._rest_request_allowed():
                    try:
                        off_p = self.get_current_price()
                        if (not off_p or off_p <= 0) and self.average_price > 0:
                            self.cached_price = self.average_price
                    except Exception:
                        if self.average_price > 0:
                            self.cached_price = self.average_price
                elif self.average_price > 0:
                    self.cached_price = self.average_price

            # Умное сохранение: пишем на диск только при смене статуса или не чаще 1 раза в 5 минут
            last_saved_status = getattr(self, '_last_saved_market_status', None)
            last_save_time = getattr(self, '_last_offhours_save_time', 0.0)
            if last_saved_status != schedule_reason or (now - last_save_time > 300.0):
                self._last_saved_market_status = schedule_reason
                self._last_offhours_save_time = now
                self.save_state()

            # Адаптивный интервал сна: 15 сек при аукционе, 60 сек в нерабочее время / выходной / техперерыв
            return 15.0 if is_auction else 60.0

        self._last_logged_schedule_reason = None
        self._last_schedule_log_time = 0.0

        # 2. Только если рынок открыт — опрашиваем актуальную цену (WebSocket -> адаптер -> fallback MOEX ISS)
        price = self.get_current_price()
        if not price or price <= 0:
            return 3.0

        if not self.position_open:
            self.execute_start_trade(price)
            return 3.0

        # 3. Сверяем статус отложенных лимитных заявок до расчёта уровней ТП / добора
        self._reconcile_pending_orders()
        if not self.position_open:
            return 3.0

        tp_price = self.average_price * (1 + self.Z / 100.0)
        drop_price = self.last_trade_price * (1 - self.P / 100.0)

        # Пока висит pending_averaging_order: новые докупки заблокированы, а при достижении ТП сначала снимаем её
        if getattr(self, 'pending_averaging_order', None):
            if price >= tp_price:
                if not self._cancel_and_reconcile_pending_averaging():
                    self.save_state()
                    return 3.0
                if self.position_open:
                    tp_price = self.average_price * (1 + self.Z / 100.0)
                    if price >= tp_price:
                        self.execute_take_profit(price)
            else:
                self.save_state()
            return 3.0

        max_steps_lim = int(getattr(self, 'max_steps', 0) or 0)
        averaging_allowed = not (max_steps_lim > 0 and self.current_step >= max_steps_lim)

        # Пока висит pending_tp_order (Вариант Б): при уходе вниз к drop_price снимаем её и переходим к добору
        # Если лимит шагов усреднения уже исчерпан — заявку ТП НЕ снимаем.
        if getattr(self, 'pending_tp_order', None):
            if averaging_allowed and price <= drop_price:
                if not self._cancel_and_reconcile_pending_tp():
                    self.save_state()
                    return 3.0
                if self.position_open:
                    drop_price = self.last_trade_price * (1 - self.P / 100.0)
                    if price <= drop_price:
                        self.execute_averaging_trade(price)
            else:
                self.save_state()
            return 3.0

        if price >= tp_price:
            self.execute_take_profit(price)
        elif averaging_allowed and price <= drop_price:
            self.execute_averaging_trade(price)
        else:
            self.save_state()
        return 3.0

    def run_loop(self, poll_interval: float = 3.0):
        logger.info(f"[{self.name}] Запущен фоновый процесс (PID: {os.getpid()}). Ожидание рыночных тиков...")
        try:
            while self.is_running:
                sleep_time = self.run_tick()
                if sleep_time is None or not isinstance(sleep_time, (int, float)):
                    sleep_time = poll_interval
                time_module.sleep(sleep_time)
        except KeyboardInterrupt:
            logger.info(f"[{self.name}] Получен сигнал остановки (SIGINT)")
        finally:
            self.stop()

    def stop(self):
        self.is_running = False
        if getattr(self, 'bcs_ws_client', None):
            try:
                self.bcs_ws_client.stop()
            except Exception:
                pass
        if getattr(self, 'finam_ws_client', None):
            try:
                self.finam_ws_client.stop()
            except Exception:
                pass
        self._release_pid_lock()
        self.save_state()
        logger.info(f"[{self.name}] Процесс LongBot (PID: {os.getpid()}) корректно завершен.")

# ====================== ТОЧКА ВХОДА ======================
def handle_signal(signum, frame):
    logger.info(f"Получен системный сигнал {signum}. Завершение процессов...")
    sys.exit(0)

signal.signal(signal.SIGTERM, handle_signal)
signal.signal(signal.SIGINT, handle_signal)
if hasattr(signal, 'SIGPIPE'):
    try:
        signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    except Exception:
        pass

def main():
    parser = argparse.ArgumentParser(description="Martingale v3 Trading Robot Engine")
    parser.add_argument("--bot-id", type=str, default="", help="ID бота в системе")
    parser.add_argument("--ticker", type=str, default="SBER", help="Тикер акции MOEX (TQBR)")
    parser.add_argument("--name", type=str, default="", help="Название робота")
    parser.add_argument("--wallet", type=float, default=50000, help="Кошелек E (₽)")
    parser.add_argument("--drop", type=float, default=1.0, help="Шаг падения P (%%)")
    parser.add_argument("--tp", type=float, default=0.8, help="Тейк-профит Z (%%)")
    parser.add_argument("--multiplier", type=float, default=0.8, help="Множитель C")
    parser.add_argument("--risk-mode", type=str, default="low", help="Режим риска: low или high")
    parser.add_argument("--order-type", type=str, default="market", help="market или limit")
    parser.add_argument("--start-amount", type=float, default=0.0, help="Стартовая сумма покупки M (₽)")
    parser.add_argument("--start-lots", type=int, default=0, help="Стартовое количество лотов для покупки")
    parser.add_argument("--token", type=str, default="", help="Refresh Token БКС или API-токен брокера")
    parser.add_argument("--broker", type=str, default="bcs", help="Биржевой адаптер (bcs, tinkoff, tbank, finam, alor, paper)")
    parser.add_argument("--account-id", type=str, default="", help="Идентификатор брокерского счета или портфеля")
    parser.add_argument("--workdir", type=str, default="", help="Изолированный рабочий каталог бота (workdir)")
    parser.add_argument("--config-file", type=str, default="long_bot_config.json", help="Путь к файлу конфигурации")
    args, _ = parser.parse_known_args()

    broker = (args.broker or "bcs").strip().lower()
    workdir = (args.workdir or "").strip()
    if not workdir and args.bot_id:
        workdir = os.path.join(os.getcwd(), 'bot_data', args.bot_id)

    def _is_valid_plain_token(t: str) -> bool:
        if not t or not isinstance(t, str):
            return False
        t = t.strip()
        if not t or t.startswith(("enc:v1:", "enc:v2:")) or "••••" in t or "***" in t:
            return False
        return True

    # Попытка извлечь токен: CLI аргумент -> изолированный .secrets.json -> переменные окружения
    token = (args.token or "").strip()
    if not _is_valid_plain_token(token):
        token = ""

    if not token and workdir and broker != "paper":
        secrets_path = os.path.join(workdir, ".secrets.json")
        if os.path.exists(secrets_path):
            try:
                with open(secrets_path, "r", encoding="utf-8") as f:
                    sec = json.load(f)
                    sec_broker = (sec.get("broker") or "").strip().lower()
                    if sec_broker and sec_broker != broker:
                        token = ""  # Секреты принадлежат другому брокеру!
                    else:
                        candidate = (
                            sec.get("raw_token")
                            or sec.get(f"{broker}_raw_token")
                            or sec.get(f"{broker}_token")
                            or ""
                        ).strip()
                        if not _is_valid_plain_token(candidate) and broker == "bcs":
                            candidate = (
                                sec.get("bcs_raw_token")
                                or sec.get("bcs_refresh_token")
                                or sec.get("token")
                                or ""
                            ).strip()
                        if _is_valid_plain_token(candidate):
                            token = candidate
            except Exception:
                pass

    if not token and broker != "paper":
        env_map = {
            "bcs": ["BCS_TOKEN", "TOKEN", "REFRESH_TOKEN"],
            "tinkoff": ["TINKOFF_TOKEN", "TBANK_TOKEN", "T_TOKEN", "TOKEN"],
            "tbank": ["TINKOFF_TOKEN", "TBANK_TOKEN", "T_TOKEN", "TOKEN"],
            "finam": ["FINAM_TOKEN", "TOKEN"],
            "alor": ["ALOR_TOKEN", "TOKEN"],
        }
        for env_var in env_map.get(broker, ["TOKEN"]):
            val = os.environ.get(env_var, "").strip()
            if _is_valid_plain_token(val):
                token = val
                break

    # Читаем изолированный workdir/config.json как базовый слой, но явные CLI-аргументы имеют высший приоритет
    persisted_cfg = {}
    if workdir:
        workdir_cfg_path = os.path.join(workdir, "config.json")
        if os.path.exists(workdir_cfg_path):
            try:
                with open(workdir_cfg_path, "r", encoding="utf-8") as f:
                    persisted_cfg = json.load(f) or {}
            except Exception:
                persisted_cfg = {}

    cli_args_raw = sys.argv[1:]
    has_cli = lambda flag: any(a == flag or a.startswith(flag + "=") for a in cli_args_raw)

    config = {
        **persisted_cfg,
        "id": args.bot_id or persisted_cfg.get("id") or "default_bot",
        "name": args.name if has_cli("--name") else (persisted_cfg.get("name") or args.name or f"Робот {args.ticker}"),
        "ticker": args.ticker if has_cli("--ticker") else (persisted_cfg.get("ticker") or args.ticker),
        "classCode": "TQBR",
        "E": args.wallet if has_cli("--wallet") else float(persisted_cfg.get("E", args.wallet)),
        "P": args.drop if has_cli("--drop") else float(persisted_cfg.get("P", args.drop)),
        "Z": args.tp if has_cli("--tp") else float(persisted_cfg.get("Z", args.tp)),
        "C": args.multiplier if has_cli("--multiplier") else float(persisted_cfg.get("C", args.multiplier)),
        "riskMode": args.risk_mode if has_cli("--risk-mode") else (persisted_cfg.get("riskMode") or persisted_cfg.get("risk_mode") or args.risk_mode),
        "orderType": args.order_type if has_cli("--order-type") else (persisted_cfg.get("orderType") or args.order_type),
        "startAmount": args.start_amount if has_cli("--start-amount") else float(persisted_cfg.get("startAmountM") or persisted_cfg.get("startAmount") or args.start_amount or 0.0),
        "startLots": args.start_lots if has_cli("--start-lots") else int(persisted_cfg.get("startLots") or args.start_lots or 0),
        "workdir": workdir,
        "broker": broker if has_cli("--broker") else (persisted_cfg.get("broker") or broker),
        "accountId": args.account_id if has_cli("--account-id") else (persisted_cfg.get("brokerAccountId") or persisted_cfg.get("accountId") or args.account_id or ""),
    }

    # Fallback к глобальному config_file ТОЛЬКО если бот запущен вручную из консоли без workdir/config.json
    if not persisted_cfg and not has_cli("--wallet") and os.path.exists(args.config_file):
        try:
            with open(args.config_file, 'r', encoding='utf-8') as f:
                loaded = json.load(f)
                if not token and broker != "paper":
                    cand_tok = loaded.get('refresh_token', '')
                    if _is_valid_plain_token(cand_tok):
                        token = cand_tok.strip()
                if args.bot_id and 'bots' in loaded:
                    for b in loaded['bots']:
                        if b.get('id') == args.bot_id:
                            for k, v in b.items():
                                if k != 'token' and v is not None:
                                    config[k] = v
                            break
        except Exception as e:
            logger.error(f"Ошибка чтения {args.config_file}: {e}")

    bot = LongBot(config=config, token=token, bot_id=args.bot_id, workdir=workdir)
    bot.run_loop(poll_interval=2.5)

if __name__ == "__main__":
    main()
