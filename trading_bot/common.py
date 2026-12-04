# trading_bot/common.py
# Общие утилиты: логирование, замена эмодзи, настройка вывода

import sys
import io
import os
import logging
import threading
from logging.handlers import RotatingFileHandler
from builtins import isinstance
import re
from datetime import datetime
from typing import Optional, Dict, Any, List

# ====================== НАСТРОЙКА ВЫВОДА UTF-8 ======================
if sys.platform == 'win32':
    try:
        if hasattr(sys.stdout, 'buffer'):
            sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
        if hasattr(sys.stderr, 'buffer'):
            sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')
    except (AttributeError, ValueError, OSError):
        try:
            sys.stdout = io.TextIOWrapper(open(sys.stdout.fileno(), 'wb', buffering=0), 
                                         encoding='utf-8', errors='replace')
            sys.stderr = io.TextIOWrapper(open(sys.stderr.fileno(), 'wb', buffering=0), 
                                         encoding='utf-8', errors='replace')
        except:
            pass

# ====================== НАСТРОЙКА ЛОГГЕРА ======================

LOG_LEVELS = {
    'DEBUG': logging.DEBUG,
    'INFO': logging.INFO,
    'WARNING': logging.WARNING,
    'ERROR': logging.ERROR,
    'CRITICAL': logging.CRITICAL,
}

CURRENT_LOG_LEVEL = logging.WARNING
FILE_LOG_LEVEL = logging.INFO


class DeduplicateFilter(logging.Filter):
    """Подавляет абсолютно одинаковые сообщения на короткий период."""

    def __init__(self, cooldown_by_level=None):
        super().__init__()
        self.cooldown_by_level = cooldown_by_level or {
            logging.DEBUG: 5.0,
            logging.INFO: 3.0,
            logging.WARNING: 10.0,
            logging.ERROR: 15.0,
            logging.CRITICAL: 0.0,
        }
        self._state = {}

    @staticmethod
    def _message_key(record: logging.LogRecord) -> tuple:
        try:
            message = record.getMessage()
        except Exception:
            message = str(record.msg)
        return record.name, record.levelno, message

    def filter(self, record: logging.LogRecord) -> bool:
        now = __import__('time').monotonic()
        cooldown = self.cooldown_by_level.get(record.levelno, 5.0)

        if cooldown <= 0:
            return True

        key = self._message_key(record)
        previous = self._state.get(key)

        if previous is None:
            self._state[key] = [now, 0]
            return True

        last_emit, suppressed = previous
        if now - last_emit < cooldown:
            previous[1] = suppressed + 1
            return False

        self._state[key] = [now, 0]
        return True


class ConsoleLevelFilter(logging.Filter):
    """Консоль показывает только уровень CURRENT_LOG_LEVEL и выше."""

    def filter(self, record: logging.LogRecord) -> bool:
        return record.levelno >= CURRENT_LOG_LEVEL


class FileDebugFilter(logging.Filter):
    """Файл принимает DEBUG и выше."""

    def filter(self, record: logging.LogRecord) -> bool:
        return record.levelno >= logging.DEBUG


# Создаём единый логгер для всего проекта.
logger = logging.getLogger("TradingBot")
logger.setLevel(logging.DEBUG)
logger.propagate = False


def _build_formatter() -> logging.Formatter:
    import time as time_mod
    fmt = logging.Formatter(
        fmt=(
            '%(asctime)s.%(msecs)03d UTC | '
            '%(levelname)-8s | '
            '%(name)s | '
            '%(message)s'
        ),
        datefmt='%Y-%m-%d %H:%M:%S',
    )
    fmt.converter = time_mod.gmtime
    return fmt


def _close_handlers() -> None:
    for handler in logger.handlers[:]:
        try:
            handler.flush()
            handler.close()
        except Exception:
            pass
        logger.removeHandler(handler)


def _make_file_handler(log_file: str) -> RotatingFileHandler:
    """Создаёт подробный ротационный файл DEBUG+ без спама одинаковых строк."""
    log_path = os.path.abspath(log_file)
    parent = os.path.dirname(log_path)
    if parent:
        os.makedirs(parent, exist_ok=True)

    handler = RotatingFileHandler(
        log_path,
        maxBytes=20 * 1024 * 1024,
        backupCount=10,
        encoding='utf-8',
        delay=True,
    )
    handler.setLevel(FILE_LOG_LEVEL)
    handler.setFormatter(_build_formatter())
    handler.addFilter(FileDebugFilter())
    handler.addFilter(DeduplicateFilter())
    return handler


def _make_console_handler() -> logging.StreamHandler:
    """Консоль по умолчанию показывает WARNING+; подробности остаются в файле."""
    handler = logging.StreamHandler()
    handler.setLevel(logging.DEBUG)
    handler.setFormatter(_build_formatter())
    handler.addFilter(ConsoleLevelFilter())
    handler.addFilter(DeduplicateFilter())
    return handler


def setup_logging(
    level=logging.WARNING,
    log_file="trading_bot.log",
    console_enabled=True,
    console_level=None,
):
    global CURRENT_LOG_LEVEL

    if isinstance(level, str):
        normalized = level.upper()
        CURRENT_LOG_LEVEL = LOG_LEVELS.get(normalized, logging.WARNING)
    elif isinstance(level, int):
        CURRENT_LOG_LEVEL = level
    else:
        CURRENT_LOG_LEVEL = logging.WARNING

    if console_level is not None:
        if isinstance(console_level, str):
            CURRENT_LOG_LEVEL = LOG_LEVELS.get(
                console_level.upper(), CURRENT_LOG_LEVEL
            )
        elif isinstance(console_level, int):
            CURRENT_LOG_LEVEL = console_level

    _close_handlers()
    logger.setLevel(logging.DEBUG)

    global FILE_LOG_LEVEL
    FILE_LOG_LEVEL = logging.DEBUG if os.getenv('TRADING_BOT_FILE_DEBUG', '').strip() == '1' else logging.INFO
    file_handler = _make_file_handler(log_file)
    logger.addHandler(file_handler)

    # Если stdout/stderr уже перенаправлен супервизором напрямую в тот же файл log_file,
    # отключаем дублирующий StreamHandler, чтобы WARNING/ERROR не записывались дважды.
    effective_console = bool(console_enabled)
    if effective_console:
        try:
            abs_log = os.path.abspath(log_file)
            if os.path.exists(abs_log):
                for stream in (sys.stderr, sys.stdout):
                    if stream is not None and hasattr(stream, "fileno"):
                        try:
                            if os.path.samefile(abs_log, stream.fileno()):
                                effective_console = False
                                break
                        except Exception:
                            pass
        except Exception:
            pass

    if effective_console:
        logger.addHandler(_make_console_handler())

    # Подключаем логгеры брокерских адаптеров к единым обработчикам без дублирования
    for adapter_logger_name in (
        "BCSAdapter",
        "TinkoffAdapter",
        "FinamAdapter",
        "AlorAdapter",
        "PaperAdapter",
        "AdapterFactory",
        "ExchangeAdapterFactory",
        "TinkoffGrpc",
    ):
        ad_log = logging.getLogger(adapter_logger_name)
        ad_log.setLevel(logging.INFO)
        ad_log.handlers.clear()
        ad_log.addHandler(file_handler)
        if effective_console:
            for h in logger.handlers:
                if not isinstance(h, RotatingFileHandler):
                    ad_log.addHandler(h)
        ad_log.propagate = False

    logger.info(
        "[LOGGING] configured file=%s file_level=INFO/DEBUG console=%s console_level=%s",
        os.path.abspath(log_file),
        effective_console,
        logging.getLevelName(CURRENT_LOG_LEVEL),
    )


def set_log_level(level: str):
    global CURRENT_LOG_LEVEL

    if not isinstance(level, str):
        logger.warning("[LOGGING] Invalid level type: %r", type(level).__name__)
        return

    normalized = level.upper()
    if normalized not in LOG_LEVELS:
        logger.warning("[LOGGING] Unknown level=%s; current=%s", normalized, logging.getLevelName(CURRENT_LOG_LEVEL))
        return

    CURRENT_LOG_LEVEL = LOG_LEVELS[normalized]
    logger.info(
        "[LOGGING] console_level=%s; file_level=INFO/DEBUG",
        normalized,
    )


def set_log_to_file_only():
    """Оставляет подробный файл и отключает консоль."""
    for handler in logger.handlers[:]:
        if isinstance(handler, logging.StreamHandler) and not isinstance(handler, RotatingFileHandler):
            try:
                handler.flush()
                handler.close()
            except Exception:
                pass
            logger.removeHandler(handler)
    logger.info("[LOGGING] console disabled; file logging remains DEBUG+")


def get_logger(name=None):
    if name:
        return logger.getChild(name)
    return logger


# Настройка по умолчанию для импорта модулей
setup_logging(
    level=logging.WARNING,
    log_file="trading_bot.log",
    console_enabled=True,
)

# ====================== КАРТА ЗАМЕНЫ ЭМОДЗИ ======================
EMOJI_MAP = {
    '📊': '[STAT]',
    '🔍': '[SCAN]', 
    '🔄': '[SYNC]',
    '⏳': '[WAIT]',
    '📌': '[MODE]',
    '⏸️': '[PAUSE]',
    '📈': '[UP]',
    '📉': '[DOWN]',
    '💰': '[MONEY]',
    '⛔': '[STOP]',
    '🟢': '[BUY]',
    '🔴': '[SELL]',
    '⚪': '[HOLD]',
    '🟡': '[WARN]',
    '📭': '[EMPTY]',
    '🎯': '[TARGET]',
    '💤': '[SLEEP]',
    '⚠️': '[WARN]',
    '✅': '[OK]',
    '❌': '[ERR]',
    '🔎': '[FIND]',
    '⏭️': '[SKIP]',
    '📋': '[INFO]',
    '📝': '[EDIT]',
    '🔼': '[UP]',
    '🔽': '[DOWN]',
    '▶️': '[PLAY]',
    '⏹️': '[STOP]',
    '⏺️': '[REC]',
    '🛑': '[STOP]',
}

def clean_emoji(text: str) -> str:
    """Заменяет эмодзи на текстовые метки."""
    if not isinstance(text, str):
        return str(text)
    for emoji, replacement in EMOJI_MAP.items():
        if isinstance(replacement, list):
            replacement = replacement[0] if replacement else ''
        if emoji in text:
            text = text.replace(emoji, str(replacement))
    return text

def remove_all_emoji(text: str) -> str:
    """Полностью удаляет все эмодзи из текста."""
    if not isinstance(text, str):
        return str(text)
    emoji_pattern = re.compile(
        "["
        u"\U0001F600-\U0001F64F"
        u"\U0001F300-\U0001F5FF"
        u"\U0001F680-\U0001F6FF"
        u"\U0001F1E0-\U0001F1FF"
        u"\U00002702-\U000027B0"
        u"\U000024C2-\U0001F251"
        u"\U00002600-\U000026FF"
        u"\U000025A0-\U000025FF"
        "]+", flags=re.UNICODE
    )
    return emoji_pattern.sub('', text)


BOT_EVENT_CTX = threading.local()


def emit_trading_event(bot_id: str = "", category: str = "trades", severity: str = "info",
                       title: str = "", message: str = "", ticker: str = "",
                       bot_name: str = "", broker: str = "", details: dict = None,
                       user_id: Optional[str] = None):
    """
    Асинхронно отправляет торговое событие в диспетчер уведомлений Node.js.
    Выполняется в фоновом потоке, не блокируя торговый цикл.
    """
    effective_bot_id = str(bot_id or getattr(BOT_EVENT_CTX, "bot_id", None) or os.environ.get("BOT_ID") or ticker or "").strip()
    effective_user_id = str(user_id or getattr(BOT_EVENT_CTX, "user_id", None) or os.environ.get("USER_ID") or "").strip()

    def _send():
        try:
            import json
            import urllib.request
            import os
            import sys
            port = os.environ.get("PORT", "3000")
            secret = os.environ.get("INTERNAL_API_SECRET", "botik_local_secret_2026")
            payload = {
                "botId": effective_bot_id,
                "userId": effective_user_id or None,
                "category": category,
                "severity": severity,
                "title": title,
                "message": message,
                "ticker": ticker,
                "botName": bot_name,
                "broker": broker,
                "details": details or {},
            }
            data = json.dumps(payload).encode("utf-8")
            
            # Приоритет URL: кастомный BOT_EVENT_URL -> 127.0.0.1 -> localhost
            target_urls = []
            env_url = os.environ.get("BOT_EVENT_URL", "").strip()
            if env_url:
                target_urls.append(env_url)
            target_urls.append(f"http://127.0.0.1:{port}/api/internal/bot-event")
            target_urls.append(f"http://localhost:{port}/api/internal/bot-event")

            sent_successfully = False
            last_err = None

            for url in target_urls:
                try:
                    req = urllib.request.Request(
                        url,
                        data=data,
                        headers={
                            "Content-Type": "application/json",
                            "X-Internal-Secret": secret,
                        },
                        method="POST"
                    )
                    with urllib.request.urlopen(req, timeout=3.0) as resp:
                        if resp.status == 200:
                            sent_successfully = True
                            break
                        else:
                            last_err = f"HTTP {resp.status}"
                except Exception as err:
                    last_err = err
                    continue

            if not sent_successfully:
                try:
                    logger.warning(f"⚠️ [NotificationDispatcher] Ошибка отправки события '{title}' на сервер Node.js: {last_err}")
                except Exception:
                    sys.stderr.write(f"⚠️ [NotificationDispatcher] Ошибка отправки события '{title}': {last_err}\n")
        except Exception as e:
            try:
                logger.warning(f"⚠️ [NotificationDispatcher] Критический сбой отправки события: {e}")
            except Exception:
                pass

    t = threading.Thread(target=_send, daemon=True)
    t.start()


_LIBC_MALLOC_TRIM = None
_LIBC_INITIALIZED = False


def release_unused_memory() -> None:
    """
    Освобождает неиспользуемые объекты Python (gc.collect) и возвращает
    свободные страницы C-кучи (glibc arena) обратно ядру Linux через malloc_trim(0).
    Полностью безопасно для активных потоков и открытых сокетов/gRPC-каналов.
    """
    global _LIBC_MALLOC_TRIM, _LIBC_INITIALIZED
    try:
        import gc
        gc.collect()
    except Exception:
        pass

    if not _LIBC_INITIALIZED:
        _LIBC_INITIALIZED = True
        try:
            import ctypes
            libc = ctypes.CDLL("libc.so.6")
            if hasattr(libc, "malloc_trim"):
                trim_fn = libc.malloc_trim
                trim_fn.argtypes = [ctypes.c_size_t]
                trim_fn.restype = ctypes.c_int
                _LIBC_MALLOC_TRIM = trim_fn
        except Exception:
            _LIBC_MALLOC_TRIM = None

    if _LIBC_MALLOC_TRIM is not None:
        try:
            _LIBC_MALLOC_TRIM(0)
        except Exception:
            pass
