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
        OrderSide,
        OrderType,
        OrderStatus,
        OrderResult,
    )
    HAS_EXCHANGE_ADAPTER = True
except Exception:
    try:
        from adapters import (
            ExchangeAdapterFactory,
            BaseExchangeAdapter,
            OrderSide,
            OrderType,
            OrderStatus,
            OrderResult,
        )
        HAS_EXCHANGE_ADAPTER = True
    except Exception:
        HAS_EXCHANGE_ADAPTER = False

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
    JSON_TOKEN_PATTERN = re.compile(r'"(refresh_token|token|access_token)":\s*"[^"]+"', re.IGNORECASE)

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
        normalized = re.sub(r'\d+\.\d+', 'X.XX', msg)
        normalized = re.sub(r'\d+', 'X', normalized)
        normalized = re.sub(r'\d{2}:\d{2}:\d{2}', 'XX:XX:XX', normalized)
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
logger = logging.getLogger("LongBot")
logger.setLevel(logging.INFO)
console_handler = logging.StreamHandler(sys.stdout)
console_formatter = logging.Formatter('%(asctime)s UTC [%(levelname)s] %(message)s', datefmt='%Y-%m-%d %H:%M:%S')
console_formatter.converter = time_module.gmtime
console_handler.setFormatter(console_formatter)
logger.addHandler(console_handler)
logger.propagate = False

# Единый форматтер для корневого логгера и логгеров брокерских адаптеров (BCSAdapter, FinamAdapter и др.)
root_logger = logging.getLogger()
if not root_logger.handlers:
    root_logger.addHandler(console_handler)
    root_logger.setLevel(logging.INFO)

for adapter_name in ("BCSAdapter", "TinkoffAdapter", "FinamAdapter", "AlorAdapter", "PaperAdapter", "ExchangeAdapterFactory"):
    ad_log = logging.getLogger(adapter_name)
    ad_log.setLevel(logging.INFO)
    if not ad_log.handlers:
        ad_log.addHandler(console_handler)
    ad_log.propagate = False

token_masking_filter = TokenMaskingFilter()
logger.addFilter(token_masking_filter)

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

    file_fmt = logging.Formatter('%(asctime)s UTC - %(name)s - %(levelname)s - %(message)s', datefmt='%Y-%m-%d %H:%M:%S')
    file_fmt.converter = time_module.gmtime
    file_handler.setFormatter(file_fmt)
    file_handler.addFilter(token_masking_filter)
    logger.addHandler(file_handler)
except Exception as log_err:
    logger.warning(f"⚠️ Не удалось подключить запись в файл logs/long_bot.log ({log_err}). Логирование продолжается в консоль.")

dedup_filter = DedupFilter(flush_interval=10)
logger.addFilter(dedup_filter)

# ====================== РАСШИФРОВКА ПРИЧИН ОТКАЗА BCS TRADE API ======================
# Числовые коды OrdRejReason (стандарт FIX 4.4)
REJECT_REASON_CODES: Dict[int, str] = {
    1: "Неизвестный инструмент (тикер не найден)",
    2: "Торговая сессия закрыта (биржа не принимает заявки)",
    3: "Заявка превышает лимит (слишком большой объём)",
    4: "Слишком поздно для ввода заявки",
    5: "Неизвестная заявка (OrderID не найден)",
    6: "Дубликат заявки (clientOrderId уже использовался)",
    7: "Цена вне допустимого диапазона MOEX",
    8: "Инструмент приостановлен / торги остановлены",
    9: "Торги по инструменту запрещены",
    10: "Неверный идентификатор пользователя / нет прав",
    11: "Неподдерживаемая характеристика заявки (тип, TIF и т.п.)",
    12: "Недостаточно средств / превышен лимит позиции",
    13: "Некорректное количество (не кратно лоту, 0 или отрицательное)",
    14: "Некорректная цена (не кратна шагу, отрицательная)",
    15: "Неизвестный счёт / счёт заблокирован",
    16: "Цена не соответствует текущей рыночной",
    17: "Кросс-сделка запрещена",
    18: "Заявка отклонена по правилам риск-менеджмента",
    99: "Другая причина (подробности в текстовом поле)",
}

# Текстовые причины (на случай, если API вернёт строку)
TEXT_REASON_HINTS: Dict[str, str] = {
    "insufficient funds": "Недостаточно средств на счёте",
    "insufficient position": "Недостаточно бумаг в позиции (продажа больше, чем есть)",
    "invalid price": "Некорректная цена (не кратна шагу или вне диапазона)",
    "invalid quantity": "Некорректное количество (не кратно лоту)",
    "market closed": "Рынок закрыт / торговая сессия не активна",
    "trading session closed": "Торговая сессия закрыта",
    "transaction not available": "Биржа закрыта (вне торговой сессии MOEX TQBR)",
    "unknown instrument": "Неизвестный инструмент",
    "unknown ticker": "Тикер не найден на бирже",
    "duplicate": "Дубликат заявки (clientOrderId уже использовался)",
    "not authorized": "Нет прав на торговлю этим инструментом",
    "risk": "Отклонено риск-менеджментом",
    "limit exceeded": "Превышен лимит (объём или позиция)",
    "запрещен данный тип заявки": "Рыночные заявки запрещены биржей в текущей фазе торгов/аукциона MOEX",
    "запрещен тип заявки": "Рыночные заявки запрещены биржей в текущей фазе торгов/аукциона MOEX",
    "auction": "Период биржевого аукциона MOEX: данный тип заявки запрещен",
    "аукцион": "Период биржевого аукциона MOEX: данный тип заявки запрещен",
    "trading session phase": "Текущая фаза сессии MOEX не поддерживает данный тип ордера",
    "order type not supported": "Тип заявки не поддерживается биржей в текущем режиме торгов",
    "market order not allowed": "Рыночные заявки запрещены в текущей фазе аукциона MOEX",
    "unsupported order type": "Тип заявки не поддерживается биржей в данной фазе торгов",
}


def explain_reject_reason(reason_raw: Any, order_data: Optional[Dict[str, Any]] = None) -> str:
    """
    Превращает сырое значение rejectReason от BCS в понятное объяснение на русском языке.
    """
    if reason_raw is None or reason_raw == "" or reason_raw == 0:
        return "Причина не указана брокером (поле rejectReason пустое)"

    # Число или число в float
    if isinstance(reason_raw, (int, float)):
        code = int(reason_raw)
        if code in REJECT_REASON_CODES:
            return f"{REJECT_REASON_CODES[code]} (код {code})"
        return f"Неизвестный биржевой код причины: {code}"

    # Строка
    if isinstance(reason_raw, str):
        stripped = reason_raw.strip()
        if stripped.isdigit():
            code = int(stripped)
            if code in REJECT_REASON_CODES:
                return f"{REJECT_REASON_CODES[code]} (код {code})"
            return f"Неизвестный биржевой код причины: {code}"

        lower = stripped.lower()
        for pattern, explanation in TEXT_REASON_HINTS.items():
            if pattern in lower:
                return f"{explanation} (исходный текст: «{stripped}»)"

        return f"Причина от брокера: «{stripped}»"

    return f"Причина от брокера: {reason_raw!r}"


def extract_http_error_detail(err_text: str) -> str:
    """
    Извлекает понятную причину ошибки из тела HTTP-ответа БКС (JSON или текст).
    """
    if not err_text:
        return "пустой ответ шлюза"
    try:
        data = json.loads(err_text)
        if isinstance(data, dict):
            for key in ("message", "error_description", "error", "description", "reason"):
                val = data.get(key)
                if val and isinstance(val, str) and val.strip():
                    return explain_reject_reason(val.strip(), data)
            if isinstance(data.get("data"), dict):
                nested = data["data"]
                for key in ("rejectReason", "reject_reason", "rejectMessage", "message", "error_description", "reason"):
                    val = nested.get(key)
                    if val is not None and val != "":
                        return explain_reject_reason(val, nested)
    except Exception:
        pass
    return err_text.strip()[:300]


# ====================== BCS PORTFOLIO NORMALIZER ======================
def to_number(value: Any) -> float:
    """Приводит значение к float. Корректно обрабатывает None, пустые строки и словари {'value': ...}."""
    if value is None or value == "":
        return 0.0
    if isinstance(value, dict):
        return to_number(value.get("value"))
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def first_present(item: dict, fields: tuple) -> str:
    """Возвращает первое непустое строковое значение среди списка возможных полей."""
    for field in fields:
        value = item.get(field)
        if value not in (None, ""):
            return str(value)
    return ""


def get_instrument_identifier(item: dict) -> str:
    """Извлекает тикер/идентификатор инструмента с учетом разных форматов ответа БКС."""
    return first_present(
        item, ("ticker", "symbol", "instrument", "figi", "security", "id")
    ).strip().upper()


def get_currency_code(item: dict) -> str:
    """Извлекает код валюты."""
    return first_present(
        item, ("currency", "currencyCode", "tradingCurrency")
    ).strip().upper()


def get_account_id(item: dict) -> str:
    """Извлекает идентификатор счета/субсчета."""
    return first_present(
        item, ("account", "agreementId", "subAccountId")
    ).strip()


def get_term_mode(item: dict) -> str:
    """Извлекает срок расчётов (T0, T1, T2, T365)."""
    value = item.get("term")
    if value not in (None, ""):
        return str(value)
    q = item.get("quantity")
    if isinstance(q, dict):
        t = q.get("type")
        if t not in (None, ""):
            return str(t)
    t = item.get("type")
    if t in ("T0", "T1", "T2", "T365"):
        return str(t)
    return ""


def normalize_bcs_portfolio(data: list) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], int]:
    """
    Нормализует сырой массив портфеля БКС (REST или WebSocket):
    1. Устраняет дубликаты записей по составным ключам.
    2. Агрегирует денежные остатки (разделяя quantity и locked по срокам расчетов term).
    3. Агрегирует позиции ценных бумаг (суммирует quantity и locked, рассчитывает средневзвешенную balancePrice).
    4. Предотвращает ошибки ложного отсутствия средств и неполного считывания объёма позиции.
    """
    balance_map: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
    position_map: Dict[Tuple[str, str, str, str, str], Dict[str, Any]] = {}
    skipped = 0

    if not isinstance(data, list):
        return [], [], 0

    for item in data:
        if not isinstance(item, dict):
            skipped += 1
            continue

        item_type = str(item.get("type") or "")
        upper_type = str(item.get("upperType") or "")
        currency = get_currency_code(item)
        account = get_account_id(item)
        quantity = to_number(item.get("quantity"))
        locked = to_number(item.get("locked"))
        term = get_term_mode(item)

        # 1. Денежный лимит
        if item_type == "moneyLimit":
            key = (currency or "RUB", account, term)
            if key not in balance_map:
                balance_map[key] = {
                    "currency": currency or "RUB",
                    "quantity": 0.0,
                    "locked": 0.0,
                    "account": account or "",
                    "term": term or "T0",
                    "exchange": str(item.get("exchange") or ""),
                    "averagePrice": to_number(item.get("averagePrice")),
                }
            balance_map[key]["quantity"] += quantity
            balance_map[key]["locked"] += locked
            continue

        # 2. Позиция ценных бумаг
        instrument = get_instrument_identifier(item)
        if not instrument and item_type not in ('depoLimit', 'security') and upper_type != 'security':
            skipped += 1
            continue
        if not instrument:
            skipped += 1
            continue

        # Ключ дедупликации: тип записи, инструмент, валюта, счёт, срок расчётов (term)
        key = (item_type or "security", instrument, currency, account, term or "T0")

        if key not in position_map:
            position_map[key] = {
                "type": item_type or "security",
                "upperType": upper_type or "security",
                "instrument": instrument,
                "displayName": first_present(item, ("displayName", "shortName", "name", "ticker", "symbol")),
                "quantity": 0.0,
                "locked": 0.0,
                "currency": currency or "RUB",
                "account": account or "",
                "exchange": str(item.get("exchange") or ""),
                "term": term or "T0",
                "balancePrice": to_number(item.get("balancePrice")),
                "currentPrice": to_number(item.get("currentPrice")),
                "balanceValue": to_number(item.get("balanceValue")),
                "currentValue": to_number(item.get("currentValue")),
                "currentValueRub": to_number(item.get("currentValueRub")),
                "unrealizedPL": to_number(item.get("unrealizedPL")),
                "unrealizedPercentPL": to_number(item.get("unrealizedPercentPL")),
                "dailyPL": to_number(item.get("dailyPL")),
                "dailyPercentPL": to_number(item.get("dailyPercentPL")),
                "portfolioShare": to_number(item.get("portfolioShare")),
                "_cost_sum": 0.0,
            }

        row = position_map[key]
        item_bal_price = to_number(item.get("balancePrice"))
        if item_bal_price > 0 and quantity > 0:
            row["_cost_sum"] += quantity * item_bal_price

        row["quantity"] += quantity
        row["locked"] += locked

        # Обновляем рыночные и оценочные показатели последними ненулевыми значениями
        for field in (
            "currentPrice", "balanceValue", "currentValue", "currentValueRub",
            "unrealizedPL", "unrealizedPercentPL", "dailyPL", "dailyPercentPL",
            "portfolioShare"
        ):
            val = item.get(field)
            if val not in (None, ""):
                row[field] = to_number(val)

    # Расчет средневзвешенной цены баланса для агрегированных строк
    for row in position_map.values():
        if row["_cost_sum"] > 0 and row["quantity"] > 0:
            row["balancePrice"] = row["_cost_sum"] / row["quantity"]
        if "_cost_sum" in row:
            del row["_cost_sum"]

    balances = list(balance_map.values())
    positions = list(position_map.values())
    return balances, positions, skipped


# ====================== BCS TRADE API CLIENT ======================
class BcsApiClient:
    """Официальный клиент взаимодействия с BCS Trade API REST /v1/orders"""
    AUTH_URL = "https://be.broker.ru/trade-api-keycloak/realms/tradeapi/protocol/openid-connect/token"
    OPERATIONS_SYNC_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/orders/sync"
    OPERATIONS_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/orders"
    CANCEL_SYNC_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/orders/cancel/sync"
    CANCEL_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/orders/cancel"
    ORDER_STATUS_URL = "https://be.broker.ru/trade-api-bff-operations/api/v1/orders"
    ORDERS_SEARCH_URL = "https://be.broker.ru/trade-api-bff-order-details/api/v1/orders/search"
    TRADES_SEARCH_URL = "https://be.broker.ru/trade-api-bff-trade-details/api/v1/trades/search"
    INSTRUMENTS_URL = "https://be.broker.ru/trade-api-information-service/api/v1/instruments/by-tickers"
    SCHEDULE_URL = "https://be.broker.ru/trade-api-information-service/api/v1/trading-schedule/daily-schedule"

    STATUS_MAP = {
        0: "NEW",
        1: "PARTIALLY_FILLED",
        2: "FILLED",
        4: "CANCELLED",
        5: "REPLACED",
        6: "CANCEL_PENDING",
        8: "REJECTED",
        9: "REPLACE_PENDING",
        10: "PENDING_NEW",
    }
    TERMINAL_OK = {2}
    TERMINAL_FAILED = {4, 5, 8}

    def __init__(self, refresh_token: str):
        token = refresh_token.strip()
        if token.startswith("enc:v1:"):
            # Токен в .secrets.json был зашифрован Node.js (AES-256-GCM) — берем расшифрованный из окружения
            env_tok = os.environ.get('BCS_TOKEN') or os.environ.get('TOKEN') or os.environ.get('REFRESH_TOKEN') or ''
            if env_tok and not env_tok.startswith('enc:v1:'):
                token = env_tok.strip()
            else:
                token = ''
        self.refresh_token = token
        self.access_token: Optional[str] = None
        self.token_expiry: float = 0
        self._lock = threading.Lock()
        self._portfolio_lock = threading.Lock()
        self._portfolio_cache: Optional[List[Dict[str, Any]]] = None
        self._portfolio_cache_time: float = 0.0
        self.portfolio_ws_client: Optional[Any] = None

    def refresh_access_token(self) -> bool:
        with self._lock:
            now = time_module.time()
            if self.access_token and now < self.token_expiry - 60:
                return True
            try:
                data = urllib.parse.urlencode({
                    'grant_type': 'refresh_token',
                    'refresh_token': self.refresh_token,
                    'client_id': 'trade-api-write'
                }).encode('utf-8')
                req = urllib.request.Request(self.AUTH_URL, data=data, headers={
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'User-Agent': 'Botik-Martingale/3.0'
                })
                ctx = get_shared_ssl_context()
                with urllib.request.urlopen(req, timeout=10, context=ctx) as resp:
                    res = json.loads(resp.read().decode('utf-8'))
                    self.access_token = res.get('access_token')
                    new_refresh = res.get('refresh_token')
                    if new_refresh and isinstance(new_refresh, str):
                        self.refresh_token = new_refresh.strip()
                    expires_in = int(res.get('expires_in', 3600))
                    self.token_expiry = now + expires_in
                    logger.info(f"🔑 [BCS API] Успешная авторизация в БКС Trade API! Срок действия токена: {expires_in} сек.")
                    return True
            except urllib.error.HTTPError as e:
                err_body = e.read().decode('utf-8', errors='ignore')
                logger.error(f"❌ [BCS API] Ошибка авторизации (HTTP {e.code}): {err_body}")
                return False
            except Exception as e:
                logger.error(f"❌ [BCS API] Сетевая ошибка авторизации БКС: {e}")
                return False

    def get_valid_token(self) -> Optional[str]:
        """Возвращает валидный access_token для WebSocket/REST, обновляя его при необходимости"""
        if self.refresh_access_token():
            return self.access_token
        return None

    def get_instrument_info(self, ticker: str) -> Optional[Dict[str, Any]]:
        """
        Запрашивает официальную спецификацию инструмента из BCS Information Service:
        POST https://be.broker.ru/trade-api-information-service/api/v1/instruments/by-tickers
        Возвращает параметры lotSize, minimumStep, scale и др.
        primaryBoard игнорируется — всегда используется режим TQBR!
        """
        if not self.refresh_access_token() or not self.access_token:
            return None
        try:
            ctx = get_shared_ssl_context()
            payload = {"tickers": [ticker]}
            body = json.dumps(payload).encode('utf-8')
            req = urllib.request.Request(self.INSTRUMENTS_URL, data=body, headers={
                'Authorization': f'Bearer {self.access_token}',
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'User-Agent': 'Botik-Martingale/3.0'
            }, method='POST')
            with urllib.request.urlopen(req, timeout=8, context=ctx) as resp:
                data = json.loads(resp.read().decode('utf-8'))
                instruments = []
                if isinstance(data, list):
                    instruments = data
                elif isinstance(data, dict):
                    instruments = data.get('instruments', [])
                # БКС возвращает несколько объектов (SMAL неполные лоты, SPBRU, TQBR).
                # Ищем строго инструмент для режима TQBR:
                for inst in instruments:
                    if inst.get('ticker') == ticker:
                        board_codes = [b.get('classCode') for b in inst.get('boards', []) if isinstance(b, dict)]
                        if 'TQBR' in board_codes:
                            return inst

                # Резервная проверка:
                for inst in instruments:
                    if inst.get('ticker') == ticker:
                        return inst
                if instruments:
                    return instruments[0]
        except Exception as e:
            logger.debug(f"[BCS API] Ошибка получения спецификации инструмента {ticker}: {e}")
        return None

    def get_trading_schedule(self, ticker: str, class_code: str = "TQBR") -> Optional[Dict[str, Any]]:
        """
        Запрашивает актуальное расписание сессий из BCS Information Service:
        GET https://be.broker.ru/trade-api-information-service/api/v1/trading-schedule/daily-schedule?classCode=TQBR&ticker=...
        """
        if not self.refresh_access_token() or not self.access_token:
            return None
        url = f"{self.SCHEDULE_URL}?classCode={urllib.parse.quote(class_code)}&ticker={urllib.parse.quote(ticker)}"
        try:
            ctx = get_shared_ssl_context()
            req = urllib.request.Request(url, headers={
                'Authorization': f'Bearer {self.access_token}',
                'Accept': 'application/json',
                'User-Agent': 'Botik-Martingale/3.0'
            })
            with urllib.request.urlopen(req, timeout=6, context=ctx) as resp:
                return json.loads(resp.read().decode('utf-8'))
        except Exception as e:
            logger.debug(f"[BCS API] Ошибка получения расписания торгов {ticker}: {e}")
            return None

    def update_portfolio_from_raw(self, data: list):
        """Потокобезопасное обновление кэша портфеля из WebSocket или REST"""
        if isinstance(data, list):
            with self._portfolio_lock:
                self._portfolio_cache = data
                self._portfolio_cache_time = time_module.time()

    def get_portfolio_raw(self, max_cache_age: float = 2.0, force_refresh: bool = False) -> Optional[List[Dict[str, Any]]]:
        """
        Возвращает сырой массив портфеля.
        Если кэш свежее max_cache_age (например, получен по WebSocket push или недавним GET),
        возвращает его мгновенно без повторного обращения к сети.
        """
        if not force_refresh:
            with self._portfolio_lock:
                now = time_module.time()
                if self._portfolio_cache is not None and (now - self._portfolio_cache_time) < max_cache_age:
                    return self._portfolio_cache

        if not self.refresh_access_token() or not self.access_token:
            with self._portfolio_lock:
                return self._portfolio_cache

        url = "https://be.broker.ru/trade-api-bff-portfolio/api/v1/portfolio"
        try:
            ctx = get_shared_ssl_context()
            req = urllib.request.Request(url, headers={
                'Authorization': f'Bearer {self.access_token}',
                'Accept': 'application/json',
                'User-Agent': 'Botik-Martingale/3.0'
            })
            with urllib.request.urlopen(req, timeout=8, context=ctx) as resp:
                data = json.loads(resp.read().decode('utf-8'))
                if isinstance(data, list):
                    with self._portfolio_lock:
                        self._portfolio_cache = data
                        self._portfolio_cache_time = time_module.time()
                    return data
                return None
        except Exception as e:
            logger.debug(f"[BCS API] Ошибка получения сырого портфеля: {e}")
            with self._portfolio_lock:
                return self._portfolio_cache

    def get_account_balance(self, force_refresh: bool = False) -> Optional[float]:
        """
        Получает фактически доступный остаток свободных рублей (с дедупликацией и вычетом заблокированных сумм locked).
        Приоритет терминов расчётов: T365 -> T0 -> любой доступный RUB.
        """
        data = self.get_portfolio_raw(max_cache_age=2.0, force_refresh=force_refresh)
        if data is None:
            return None

        balances, _, _ = normalize_bcs_portfolio(data)

        # 1. Приоритет T365 (плановый клиринговый остаток с учётом сделок Т+1)
        t365_items = [b for b in balances if b["currency"] == "RUB" and b["term"] == "T365"]
        if t365_items:
            free_t365 = sum(max(0.0, b["quantity"] - b["locked"]) for b in t365_items)
            return free_t365

        # 2. Приоритет T0 (завершенные расчеты на текущий момент)
        t0_items = [b for b in balances if b["currency"] == "RUB" and b["term"] == "T0"]
        if t0_items:
            free_t0 = sum(max(0.0, b["quantity"] - b["locked"]) for b in t0_items)
            return free_t0

        # 3. Любой найденный рублевый лимит
        rub_items = [b for b in balances if b["currency"] == "RUB"]
        if rub_items:
            return sum(max(0.0, b["quantity"] - b["locked"]) for b in rub_items)

        return 0.0

    def get_portfolio_position(self, ticker: str, force_refresh: bool = False) -> Tuple[Optional[float], Optional[float]]:
        """
        Получает текущую позицию и среднюю цену из реального портфеля БКС
        с полной нормализацией, дедупликацией и учетом клиринга Т+1.
        Возвращает: (total_quantity, average_balance_price)
        """
        data = self.get_portfolio_raw(max_cache_age=2.0, force_refresh=force_refresh)
        if data is None:
            return None, None

        _, positions, _ = normalize_bcs_portfolio(data)

        clean_ticker = ticker.strip().upper()
        # Поиск совпадений тикера (поддерживаются форматы 'SBER', 'SBER@TQBR', 'SBER:TQBR' и т.д.)
        matching = []
        for p in positions:
            inst = p["instrument"].upper()
            if (inst == clean_ticker or
                inst.startswith(clean_ticker + "@") or
                inst.startswith(clean_ticker + ":") or
                inst.split("@")[0] == clean_ticker or
                inst.split(":")[0] == clean_ticker):
                matching.append(p)

        if not matching:
            return 0.0, 0.0

        # Приоритет терминов расчёта: T365 (плановый клиринг Т+1) -> T2 -> T1 -> T0
        term_priority = ['T365', 'T2', 'T1', 'T0']

        # Ищем записи с наивысшим приоритетом термина
        best_term = None
        for term in term_priority:
            if any(p["term"] == term for p in matching):
                best_term = term
                break

        if best_term:
            target_positions = [p for p in matching if p["term"] == best_term]
        else:
            target_positions = matching

        # Суммируем количество по выбранному сроку (дедупликация и объединение субсчетов)
        total_qty = sum(p["quantity"] for p in target_positions)

        # Рассчитываем средневзвешенную цену баланса
        cost_sum = sum(p["quantity"] * p["balancePrice"] for p in target_positions if p["balancePrice"] > 0)
        qty_with_price = sum(p["quantity"] for p in target_positions if p["balancePrice"] > 0)

        avg_price = (cost_sum / qty_with_price) if qty_with_price > 0 else 0.0

        # Если средняя цена не рассчитана, берём первую ненулевую balancePrice или currentPrice
        if avg_price <= 0:
            for p in target_positions:
                if p["balancePrice"] > 0:
                    avg_price = p["balancePrice"]
                    break
                if p["currentPrice"] > 0:
                    avg_price = p["currentPrice"]
                    break

        return total_qty, avg_price

    def get_portfolio_details(self, ticker: str, force_refresh: bool = False) -> Optional[Dict[str, Any]]:
        """
        Возвращает развёрнутую информацию о позиции по инструменту:
        quantity, locked, available, balancePrice, currentPrice, unrealizedPL, dailyPL, term.
        """
        data = self.get_portfolio_raw(max_cache_age=2.0, force_refresh=force_refresh)
        if data is None:
            return None

        _, positions, _ = normalize_bcs_portfolio(data)
        clean_ticker = ticker.strip().upper()
        matching = [
            p for p in positions
            if (p["instrument"].upper() == clean_ticker or
                p["instrument"].upper().split("@")[0] == clean_ticker or
                p["instrument"].upper().split(":")[0] == clean_ticker)
        ]
        if not matching:
            return None

        term_priority = ['T365', 'T2', 'T1', 'T0']
        best_term = None
        for term in term_priority:
            if any(p["term"] == term for p in matching):
                best_term = term
                break

        target = [p for p in matching if p["term"] == best_term] if best_term else matching
        total_qty = sum(p["quantity"] for p in target)
        total_locked = sum(p["locked"] for p in target)
        cost_sum = sum(p["quantity"] * p["balancePrice"] for p in target if p["balancePrice"] > 0)
        qty_with_price = sum(p["quantity"] for p in target if p["balancePrice"] > 0)
        avg_price = (cost_sum / qty_with_price) if qty_with_price > 0 else 0.0

        first_row = target[0] if target else {}
        return {
            "instrument": clean_ticker,
            "quantity": total_qty,
            "locked": total_locked,
            "available": max(0.0, total_qty - total_locked),
            "balancePrice": avg_price or first_row.get("balancePrice", 0.0),
            "currentPrice": first_row.get("currentPrice", 0.0),
            "unrealizedPL": sum(p.get("unrealizedPL", 0.0) for p in target),
            "dailyPL": sum(p.get("dailyPL", 0.0) for p in target),
            "term": best_term or "T0",
        }

    def start_portfolio_websocket(self):
        """Запуск фонового WebSocket-клиента для синхронизации портфеля БКС в реальном времени"""
        if self.portfolio_ws_client and self.portfolio_ws_client.is_running:
            return
        try:
            self.portfolio_ws_client = BcsPortfolioWsClient(
                token_provider=self,
                on_portfolio_update=self.update_portfolio_from_raw
            )
            self.portfolio_ws_client.start()
        except Exception as e:
            logger.debug(f"[BCS API] Не удалось инициализировать WebSocket портфеля: {e}")

    def stop(self):
        """Остановка фоновых потоков и соединений клиента"""
        if self.portfolio_ws_client:
            try:
                self.portfolio_ws_client.stop()
            except Exception:
                pass

    @staticmethod
    def _extract_order_data(data: Any) -> Optional[Dict[str, Any]]:
        """Извлекает словарь OrderData из ответа OrderResponse, где поле data является массивом [OrderData, ...] или словарем."""
        if not isinstance(data, dict):
            return None
        raw_data = data.get("data")
        orig_cid = data.get("originalClientOrderId") or data.get("clientOrderId")
        if isinstance(raw_data, list):
            dict_items = [x for x in raw_data if isinstance(x, dict)]
            if not dict_items:
                return None
            chosen = dict_items[-1]
            for item in reversed(dict_items):
                if str(item.get("orderStatus", "")).strip() in ("2", "4", "5", "8"):
                    chosen = item
                    break
            merged = dict(chosen)
            if orig_cid and not merged.get("clientOrderId"):
                merged["clientOrderId"] = str(orig_cid)
            return merged
        if isinstance(raw_data, dict):
            merged = dict(raw_data)
            if orig_cid and not merged.get("clientOrderId"):
                merged["clientOrderId"] = str(orig_cid)
            return merged
        return None

    def get_order_status(self, client_order_id: str) -> Optional[Dict[str, Any]]:
        """
        Запрашивает фактический статус заявки из БКС Trade API:
        GET https://be.broker.ru/trade-api-bff-operations/api/v1/orders?orderId=...&orderIdType=1|2
        """
        if not self.refresh_access_token() or not self.access_token or not client_order_id:
            return None
        cid_str = str(client_order_id).strip()
        id_type = "1" if (len(cid_str) == 36 and cid_str.count("-") == 4) else "2"
        query = urllib.parse.urlencode({"orderId": cid_str, "orderIdType": id_type})
        url = f"{self.ORDER_STATUS_URL}?{query}"
        try:
            ctx = get_shared_ssl_context()
            req = urllib.request.Request(url, headers={
                'Authorization': f'Bearer {self.access_token}',
                'Accept': 'application/json',
                'User-Agent': 'Botik-Martingale/3.0'
            })
            with urllib.request.urlopen(req, timeout=8, context=ctx) as resp:
                data = json.loads(resp.read().decode('utf-8'))
                order_data = self._extract_order_data(data)
                if not isinstance(order_data, dict):
                    return None

                try:
                    status_code = int(order_data.get('orderStatus', -1))
                except (TypeError, ValueError):
                    status_code = -1

                status_text = self.STATUS_MAP.get(status_code, f"UNKNOWN({status_code})")

                def _as_float(key: str) -> float:
                    try:
                        return float(order_data.get(key, 0) or 0)
                    except (TypeError, ValueError):
                        return 0.0

                reason_candidates = [
                    order_data.get("rejectReason"),
                    order_data.get("reject_reason"),
                    order_data.get("rejectMessage"),
                    order_data.get("message"),
                    order_data.get("text"),
                    order_data.get("description"),
                ]
                reason_raw = next((v for v in reason_candidates if v not in (None, "", 0)), None)
                reject_human = explain_reject_reason(reason_raw, order_data)

                return {
                    "status_code": status_code,
                    "status_text": status_text,
                    "clientOrderId": order_data.get("clientOrderId") or client_order_id,
                    "orderId": order_data.get("orderId"),
                    "ticker": order_data.get("ticker"),
                    "classCode": order_data.get("classCode"),
                    "side": order_data.get("side"),
                    "orderType": order_data.get("orderType"),
                    "price": _as_float("price"),
                    "averagePrice": _as_float("averagePrice"),
                    "orderQuantity": _as_float("orderQuantity"),
                    "executedQuantity": _as_float("executedQuantity"),
                    "remainedQuantity": _as_float("remainedQuantity"),
                    "commission": _as_float("commission"),
                    "executionValue": _as_float("executionValue"),
                    "rejectReason": reject_human,
                    "rejectReasonRaw": reason_raw,
                    "rejectReasonHuman": reject_human,
                    "clientCode": order_data.get("clientCode", ""),
                    "raw": order_data,
                }
        except urllib.error.HTTPError as e:
            if e.code == 404:
                # 404 означает, что заявка ещё регистрируется брокером в торговой системе
                return None
            logger.debug(f"[BCS API] Ошибка получения статуса заявки {client_order_id} (HTTP {e.code})")
            return None
        except Exception as e:
            logger.debug(f"[BCS API] Ошибка запроса статуса заявки {client_order_id}: {e}")
            return None

    def cancel_order(self, order_id: str) -> bool:
        """
        Отменяет активный ордер в БКС Trade API по его ID:
        POST https://be.broker.ru/trade-api-bff-operations/api/v1/orders/cancel/sync
        """
        if not order_id:
            return False
        if not self.refresh_access_token() or not self.access_token:
            return False
        oid_str = str(order_id).strip()
        id_type = "1" if (len(oid_str) == 36 and oid_str.count("-") == 4) else "2"
        headers = {
            "Authorization": f"Bearer {self.access_token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Botik-Bcs/3.0",
        }
        payload = {
            "orderIdType": id_type,
            "orderId": oid_str,
            "clientOrderId": str(uuid.uuid4()),
        }
        body = json.dumps(payload).encode("utf-8")
        for url in (self.CANCEL_SYNC_URL, self.CANCEL_URL):
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=10, context=get_shared_ssl_context()) as resp:
                    if resp.status in (200, 403):
                        return True
            except urllib.error.HTTPError as e:
                if e.code in (200, 403):
                    return True
            except Exception as e:
                logger.debug(f"[BCS API] Ошибка отмены заявки {order_id} ({url}): {e}")
        return False

    def get_active_orders(self, ticker: Optional[str] = None) -> List[Dict[str, Any]]:
        """
        Запрашивает список активных ордеров из БКС Trade API:
        POST https://be.broker.ru/trade-api-bff-order-details/api/v1/orders/search?page=0&size=100
        (orderStatus=[3] -> Активна)
        """
        if not self.refresh_access_token() or not self.access_token:
            return []
        try:
            ctx = get_shared_ssl_context()
            clean = (ticker or "").strip().upper()
            search_body: Dict[str, Any] = {"orderStatus": [3]}
            if clean:
                search_body["tickers"] = [clean]
            url = f"{self.ORDERS_SEARCH_URL}?page=0&size=100"
            req = urllib.request.Request(
                url,
                data=json.dumps(search_body).encode("utf-8"),
                headers={
                    'Authorization': f'Bearer {self.access_token}',
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'User-Agent': 'Botik-Martingale/3.0'
                },
                method='POST',
            )
            with urllib.request.urlopen(req, timeout=8, context=ctx) as resp:
                data = json.loads(resp.read().decode('utf-8'))
                items = (
                    data.get('records')
                    or data.get('orders')
                    or data.get('data')
                    or []
                ) if isinstance(data, dict) else (data if isinstance(data, list) else [])
                res = []
                for item in items:
                    if not isinstance(item, dict):
                        continue
                    if clean and str(item.get('ticker') or '').strip().upper() != clean:
                        continue
                    res.append(item)
                return res
        except Exception as e:
            logger.debug(f"[BCS API] Ошибка запроса активных заявок: {e}")
            return []

    def wait_for_order_execution(
        self,
        client_order_id: str,
        timeout: float = 6.0,
        poll_interval: float = 0.5
    ) -> Optional[Dict[str, Any]]:
        """
        Опрашивает статус ордера в течение timeout сек до получения терминального состояния
        (FILLED=2, CANCELLED=4, REJECTED=8)
        """
        deadline = time_module.time() + timeout
        last_status = None
        while time_module.time() < deadline:
            time_module.sleep(poll_interval)
            status_info = self.get_order_status(client_order_id)
            if status_info:
                last_status = status_info
                code = status_info["status_code"]
                # 2 = FILLED, 4 = CANCELLED, 5 = REPLACED, 8 = REJECTED
                if code in self.TERMINAL_OK or code in self.TERMINAL_FAILED:
                    return status_info
        return last_status

    def send_order(
        self,
        ticker: str,
        class_code: str,
        side: str,
        order_type: str,
        quantity_shares: int,
        price: float,
        scale: Optional[int] = None,
        client_order_id: Optional[str] = None
    ) -> Tuple[bool, Optional[str], Optional[str], Optional[Dict[str, Any]]]:
        """
        Отправляет торговый ордер в стакан БКС и отслеживает фактическое исполнение:
        side: 'BUY'/'1' -> '1', 'SELL'/'2' -> '2'
        order_type: 'market' -> '1', 'limit' -> '2'
        quantity_shares: количество акций (штук).
        class_code: режим торгов — ВСЕГДА TQBR.
        scale: точность знаков после запятой (если не указана, определяется автоматически по значению цены).
        client_order_id: опциональный UUID для обеспечения строгой идемпотентности при повторах.
        Возвращает: (успех, order_id_или_client_order_id, текст_ошибки, информация_об_исполнении)
        """
        if not self.refresh_access_token() or not self.access_token:
            return False, client_order_id, "Не удалось получить действующий access_token БКС", None

        if not client_order_id or len(str(client_order_id).strip()) != 36 or str(client_order_id).count("-") != 4:
            client_order_id = str(uuid.uuid4())
        else:
            client_order_id = str(client_order_id).strip()
        side_code = "1" if str(side).upper() in ['BUY', '1', 'B', 'LONG', 'ПОКУПКА'] else "2"
        side_name = "ПОКУПКИ" if side_code == "1" else "ПРОДАЖИ"
        # В BCS API: 1 = Market, 2 = Limit
        order_type_code = "1" if str(order_type).lower() in ['market', '1', 'm', 'рыночная'] else "2"

        # ВСЕГДА используем TQBR (primaryBoard игнорируется согласно требованиям):
        target_board = "TQBR"

        # Предохранитель Варианта Б: Проверка запрета рыночных заявок в фазе биржевых аукционов MOEX (в UTC)
        utc_now = datetime.now(timezone.utc)
        utc_time = utc_now.time()
        # Торговый день определяется с учетом утреннего старта (03:45 UTC / 06:45 МСК)
        trading_day_dt = utc_now - timedelta(hours=3, minutes=45)
        is_weekday = trading_day_dt.weekday() < 5
        is_morning_auction = is_weekday and (time(3, 50) <= utc_time < time(4, 0))
        is_opening_auction = is_weekday and (time(6, 50) <= utc_time < time(7, 0))
        is_closing_auction = is_weekday and (time(15, 40) <= utc_time < time(15, 50))
        is_evening_auction = is_weekday and (time(16, 0) <= utc_time < time(16, 5))
        is_any_auction = is_morning_auction or is_opening_auction or is_closing_auction or is_evening_auction

        if order_type_code == "1" and is_any_auction:
            auction_desc = (
                "открытия утренней сессии (03:50–04:00 UTC)" if is_morning_auction
                else ("открытия (06:50–07:00 UTC)" if is_opening_auction
                else ("закрытия (15:40–15:50 UTC)" if is_closing_auction
                else "открытия вечерней сессии (16:00–16:05 UTC)"))
            )
            block_msg = f"Рыночные заявки заблокированы предохранителем бота: на MOEX идет аукцион {auction_desc}. Рыночные заявки запрещены регламентом биржи."
            logger.warning(f"⏸️ [BCS TRADE API] {block_msg}")
            return False, None, block_msg, None

        # Определение точности округления цены
        price_decimals = scale if (scale is not None and scale >= 0) else (6 if price < 0.1 else (4 if price < 1.0 else 2))
        rounded_price = float(round(price, price_decimals))

        payload = {
            "clientOrderId": client_order_id,
            "ticker": ticker,
            "classCode": target_board,
            "side": side_code,
            "orderType": order_type_code,
            "orderQuantity": int(quantity_shares),
            "price": rounded_price
        }

        try:
            ctx = get_shared_ssl_context()
            body = json.dumps(payload).encode('utf-8')
            req = urllib.request.Request(self.OPERATIONS_SYNC_URL, data=body, headers={
                'Authorization': f'Bearer {self.access_token}',
                'Content-Type': 'application/json',
                'User-Agent': 'Botik-Martingale/3.0'
            }, method='POST')

            with urllib.request.urlopen(req, timeout=15, context=ctx) as resp:
                res_raw = resp.read().decode('utf-8')
                res = json.loads(res_raw) if res_raw else {}
                sync_order_data = self._extract_order_data(res) or {}
                order_id = sync_order_data.get('orderId') or res.get('orderId') or res.get('clientOrderId') or client_order_id

            auction_tag = " [АУКЦИОН MOEX: Лимитная заявка участвует в сборе заявок]" if is_any_auction else ""
            logger.info(
                f"⚡ [BCS TRADE API] Заявка {side_name} {quantity_shares} шт. ({ticker}, {target_board}) "
                f"по {price:.{price_decimals}f} ₽ успешно зарегистрирована в стакане БКС! [ClientOrderId: {client_order_id}]{auction_tag}"
            )

            # Опрашиваем официальный статус заявки (watch mode до 5 секунд)
            exec_info = self.wait_for_order_execution(client_order_id, timeout=5.0, poll_interval=0.5)

            if exec_info:
                status_code = exec_info.get('status_code', -1)
                status_text = exec_info.get('status_text', 'UNKNOWN')
                executed_qty = exec_info.get('executedQuantity', 0.0)
                avg_price = exec_info.get('averagePrice', 0.0) or price
                client_code = exec_info.get('clientCode', '')
                exec_id = exec_info.get('orderId') or order_id

                # 8 = REJECTED, 4 = CANCELLED
                if status_code in self.TERMINAL_FAILED:
                    reason = exec_info.get('rejectReasonHuman') or exec_info.get('rejectReason') or f"Биржевой статус {status_text}"
                    raw_code = exec_info.get('rejectReasonRaw')
                    raw_detail = f" [код: {raw_code}]" if raw_code and str(raw_code) not in reason else ""
                    logger.error(
                        f"❌ [BCS TRADE API] Заявка {client_order_id} ОТКЛОНЕНА биржей! "
                        f"Статус: {status_text} (код: {status_code}). Счет: {client_code}. Причина: {reason}{raw_detail}"
                    )
                    return False, client_order_id, f"{reason}{raw_detail}", exec_info

                # 2 = FILLED (Полностью исполнена)
                if status_code == 2 or (executed_qty > 0 and executed_qty >= quantity_shares):
                    commission = exec_info.get('commission', 0.0)
                    total_val = exec_info.get('executionValue', executed_qty * avg_price) or (executed_qty * avg_price)
                    comm_str = f", Комиссия: {commission:.2f} ₽" if commission > 0 else ""
                    logger.info(
                        f"✅ [BCS TRADE API] СДЕЛКА ИСПОЛНЕНА БИРЖЕЙ! "
                        f"{side_name} {int(executed_qty or quantity_shares)} шт. {ticker} "
                        f"по факт. цене {avg_price:.{price_decimals}f} ₽ (Сумма: {total_val:,.2f} ₽{comm_str}) | [Ордер #{exec_id}]"
                    )
                    return True, exec_id, None, exec_info

                # 1 = PARTIALLY_FILLED
                if status_code == 1:
                    logger.warning(
                        f"⏳ [BCS TRADE API] Сделка частично исполнена: {executed_qty}/{quantity_shares} шт. по {avg_price:.{price_decimals}f} ₽. Заявка остаётся в стакане."
                    )
                    return True, exec_id, None, exec_info

                # 0 = NEW (еще висит в стакане лимиткой)
                logger.info(
                    f"🔄 [BCS TRADE API] Заявка размещена в стакане и ожидает встречных заявок (Статус: {status_text}, Код: {status_code})"
                )
                return True, exec_id, None, exec_info

            # Если БКС за 5 сек не успел обновить статус, заявка принята к исполнению
            logger.info(
                f"📡 [BCS TRADE API] Заявка {side_name} {quantity_shares} шт. принята шлюзом БКС. Ожидание финального клиринга."
            )
            return True, order_id, None, None

        except urllib.error.HTTPError as e:
            err_raw = e.read().decode('utf-8', errors='ignore')
            detail = extract_http_error_detail(err_raw)
            err_msg = f"HTTP {e.code}: {detail}"
            logger.error(f"❌ [BCS TRADE API] Ошибка выставления заявки: {err_msg}")
            return False, client_order_id, err_msg, None
        except Exception as e:
            is_timeout = "timed out" in str(e).lower() or "timeout" in str(e).lower()
            if is_timeout:
                logger.warning(
                    f"⏱️ [BCS TRADE API] Таймаут ответа шлюза БКС при отправке заявки ({e}). "
                    f"Проверяем статус заявки в БКС по ClientOrderId {client_order_id}..."
                )
                time_module.sleep(1.5)
                recovery_info = self.wait_for_order_execution(client_order_id, timeout=4.0, poll_interval=0.5)
                if recovery_info:
                    status_code = recovery_info.get('status_code', -1)
                    status_text = recovery_info.get('status_text', 'UNKNOWN')
                    exec_id = recovery_info.get('orderId') or client_order_id
                    if status_code in self.TERMINAL_OK or (recovery_info.get('executedQuantity', 0.0) >= quantity_shares and quantity_shares > 0):
                        avg_price = recovery_info.get('averagePrice', 0.0) or price
                        logger.info(
                            f"✅ [BCS TRADE API] [TIMEOUT RECOVERY] Заявка {client_order_id} была успешно зарегистрирована и ИСПОЛНЕНА биржей, "
                            f"несмотря на задержку HTTP-ответа! Факт. цена {avg_price:.{price_decimals}f} ₽ [Ордер #{exec_id}]"
                        )
                        return True, exec_id, None, recovery_info
                    elif status_code in self.TERMINAL_FAILED:
                        reason = recovery_info.get('rejectReasonHuman') or recovery_info.get('rejectReason') or f"Биржевой статус {status_text}"
                        raw_code = recovery_info.get('rejectReasonRaw')
                        raw_detail = f" [код: {raw_code}]" if raw_code and str(raw_code) not in reason else ""
                        logger.error(
                            f"❌ [BCS TRADE API] Заявка {client_order_id} зарегистрирована в БКС, но ОТКЛОНЕНА биржей. "
                            f"Статус: {status_text}. Причина: {reason}{raw_detail}"
                        )
                        return False, client_order_id, f"{reason}{raw_detail}", recovery_info
                    elif status_code in (0, 1):
                        logger.info(
                            f"🔄 [BCS TRADE API] [TIMEOUT RECOVERY] Заявка {client_order_id} успешно находится в стакане БКС (Статус: {status_text})!"
                        )
                        return True, exec_id, None, recovery_info
            logger.error(f"❌ [BCS TRADE API] Ошибка отправки заявки: {e}")
            return False, client_order_id, str(e), None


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


# ====================== WEBSOCKET КЛИЕНТ ПОРТФЕЛЯ БКС (PUSH-СИНХРОНИЗАЦИЯ) ======================
class BcsPortfolioWsClient:
    """
    Автономный WebSocket-клиент портфеля БКС (trade-api-bff-portfolio).
    Подключается по wss://ws.broker.ru/trade-api-bff-portfolio/api/v1/portfolio/ws
    Принимает обновления портфеля (positions + moneyLimit) в реальном времени.
    Обновляет кэш без блокирующих HTTP-запросов и предупреждает рассинхронизацию.
    Работает в фоновом демоническом потоке (daemon thread) без сторонних зависимостей.
    """
    WS_HOST = "ws.broker.ru"
    WS_PORT = 443
    WS_PATH = "/trade-api-bff-portfolio/api/v1/portfolio/ws"

    def __init__(self, token_provider, on_portfolio_update=None):
        self.token_provider = token_provider
        self.on_portfolio_update = on_portfolio_update
        self.is_running = False
        self.is_connected = False
        self.last_update_time: float = 0.0
        self.thread: Optional[threading.Thread] = None
        self._sock = None

    def start(self):
        if self.is_running:
            return
        self.is_running = True
        self.thread = threading.Thread(target=self._run_loop, name="BcsWs-Portfolio", daemon=True)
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
                raise ConnectionResetError("Клиент остановлен")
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
            token = None
            if hasattr(self.token_provider, 'get_valid_token'):
                token = self.token_provider.get_valid_token()
            elif hasattr(self.token_provider, 'access_token'):
                if hasattr(self.token_provider, 'refresh_access_token'):
                    self.token_provider.refresh_access_token()
                token = self.token_provider.access_token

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
                    f"Sec-WebSocket-Version: 13\r\n"
                    f"Authorization: Bearer {token}\r\n"
                    "Origin: https://trade-api.bcs.ru\r\n"
                    "User-Agent: Botik-Martingale/3.0\r\n\r\n"
                )
                sock.sendall(handshake_req.encode('utf-8'))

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
                    time_module.sleep(reconnect_delay)
                    reconnect_delay = min(15.0, reconnect_delay * 1.5)
                    continue

                self.is_connected = True
                reconnect_delay = 3.0
                logger.info("🟢 [BCS WS] WebSocket портфеля БКС успешно подключен (push-синхронизация).")

                last_ping = time_module.time()

                while self.is_running:
                    now = time_module.time()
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
                    elif opcode == 0x9:  # Ping
                        try:
                            sock.sendall(self._encode_frame(payload, opcode=0xA))
                        except Exception:
                            break
                    elif opcode == 0xA:  # Pong
                        continue
                    elif opcode == 0x1:  # Text frame (JSON)
                        try:
                            data = json.loads(payload.decode('utf-8', errors='ignore'))
                            if isinstance(data, list):
                                self.last_update_time = time_module.time()
                                if self.on_portfolio_update:
                                    self.on_portfolio_update(data)
                        except Exception:
                            pass

            except Exception as e:
                logger.debug(f"[BCS WS] Соединение WebSocket портфеля разорвано: {e}")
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


# ====================== ТОРГОВЫЙ КЛАСС РОБОТА ======================
class LongBot:
    def __init__(self, config: Dict, token: Optional[str] = None, bot_id: Optional[str] = None, workdir: Optional[str] = None):
        self.bot_id = bot_id or config.get('id', str(uuid.uuid4())[:8])
        self.name = config.get('name', f"Робот {config.get('ticker', 'TQBR')}")
        self.ticker = config.get('ticker', 'SBER')
        # ВСЕГДА используем TQBR (primaryBoard игнорируется согласно требованиям):
        self.class_code = 'TQBR'
        self.E = float(config.get('E', 50000))
        self.P = float(config.get('P', 1.0))
        self.C = float(config.get('C', 0.8))
        self.Z = float(config.get('Z', 0.8))
        self.order_type = config.get('orderType', 'market').lower()
        self.refresh_token = (token or config.get('token', '')).strip()

        # Изолированный рабочий каталог робота (Идея №4: workdir sandbox)
        self.workdir = (workdir or config.get('workdir', '')).strip()
        if not self.workdir:
            self.workdir = os.path.join(os.getcwd(), 'bot_data', self.bot_id)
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
        self.bcs_ws_client: Optional[BcsMarketDataWsClient] = None
        self.bcs_ws_started: bool = False
        self.paper_mode = not bool(self.refresh_token and len(self.refresh_token) > 20)
        self.bcs_client = None
        self.free_cash = None

        self._last_schedule_log_time = 0.0
        self._last_saved_market_status = None
        self._last_offhours_save_time = 0.0
        self.ignore_schedule = bool(config.get('ignoreSchedule', False))
        self._schedule_cache = None
        self._schedule_cache_time = 0.0
        self._last_schedule_reason = ""

        # 1. Восстанавливаем сохраненное локальное состояние (накопленный профит, история шагов)
        self._restore_saved_state()

        # 2. Инициализация брокерской обертки (ExchangeAdapterFactory)
        self.broker = str(config.get('broker', 'bcs')).strip().lower()
        self.account_id = str(config.get('accountId') or config.get('brokerAccountId') or '').strip()
        self.adapter = None

        if HAS_EXCHANGE_ADAPTER:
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
                logger.info(f"🟢 [{self.name}] БРОКЕРСКАЯ ОБЕРТКА '{self.adapter.broker_name}' АВТОРИЗОВАНА (LIVE)")
                bal = self.adapter.get_balance(force_refresh=True)
                if bal is not None:
                    self.free_cash = bal.available
                    logger.info(f"💰 [{self.name}] Баланс {self.adapter.broker_name}: {self.free_cash:,.2f} ₽")
                self.paper_mode = False
            else:
                if self.broker not in ('paper', 'simulation', 'demo'):
                    logger.warning(f"⚠️ [{self.name}] Не удалось авторизоваться в {self.adapter.broker_name}. Робот переведен в локальный симулятор.")
                self.paper_mode = True

        # Если брокер БКС и есть токен, подключаем BcsApiClient для WebSocket push-портфеля и стакана
        if self.broker == "bcs" and not self.paper_mode and self.refresh_token:
            try:
                self.bcs_client = BcsApiClient(self.refresh_token)
                auth_ok = self.bcs_client.refresh_access_token()
                if auth_ok:
                    self.bcs_client.start_portfolio_websocket()
                    if self.free_cash is None:
                        self.free_cash = self.bcs_client.get_account_balance(force_refresh=True)
                else:
                    if not self.adapter:
                        self.bcs_client = None
            except Exception as e:
                logger.warning(f"⚠️ [{self.name}] Ошибка фонового клиента БКС: {e}")

        # Если брокер Финам и есть авторизованный адаптер, запускаем официальный Finam WebSocket стрим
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
                            if hasattr(self.adapter, "update_cached_stream_price"):
                                self.adapter.update_cached_stream_price(p)

                    self.finam_ws_client = FinamStreamSubscriber(
                        token_provider=token_provider,
                        account_id=acc_id,
                        on_price_update=_on_finam_price,
                        adapter=self.adapter
                    )
                    self.finam_ws_client.start([{"ticker": self.ticker}], time_frame="M1")
                    self.adapter.stream_subscriber = self.finam_ws_client
                    logger.info(f"⚡ [{self.name}] Запущен официальный WebSocket стрим Финам (AsyncAPI v1) для {self.ticker}")
            except Exception as e:
                logger.warning(f"⚠️ [{self.name}] Не удалось инициализировать WebSocket Финам: {e}")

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
                            if hasattr(self.adapter, "update_cached_stream_price"):
                                self.adapter.update_cached_stream_price(p)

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
        if (self.adapter or self.bcs_client) and not self.paper_mode:
            self.run_preflight(max_retries=5, retry_delay=1.5)
        else:
            self.preflight_passed = True

        broker_title = self.adapter.broker_name if self.adapter else ("BCS Trade API" if self.bcs_client else "СЕРВЕРНЫЙ СИМУЛЯТОР")
        logger.info(f"[{self.name}] Инициализирован в {self.workdir}: Тикер={self.ticker}, Бюджет={self.E:,.0f} ₽, Шаг P=-{self.P}%, Профит Z=+{self.Z}%, Режим={'LIVE (' + broker_title + ')' if not self.paper_mode else 'СЕРВЕРНЫЙ СИМУЛЯТОР'}")
        self._last_memory_trim_time = time_module.time()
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
                req_url = f"http://127.0.0.1:3000/api/internal/bots/{self.bot_id}/state"
                req = urllib.request.Request(req_url, headers={'User-Agent': 'Botik-Process/1.0'})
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

                # Автоматическая коррекция искаженной средней цены (если была поделена на кол-во акций)
                if self.current_quantity > 1 and self.average_price > 0:
                    last_p = float(saved.get('last_price', 0.0) or 0.0)
                    if last_p > 0 and abs(self.average_price - last_p) / last_p > 0.25:
                        if abs((self.average_price * self.current_quantity) - last_p) / last_p <= 0.15:
                            self.average_price = round(self.average_price * self.current_quantity, 4)
                            self.last_trade_price = self.average_price
                            self.current_invested = round(self.current_quantity * self.average_price, 2)

                # Коррекция устаревшей средней цены шага #4 RAGR (когда Т-Банк вернул старую среднюю 73.21 ₽ после докупки 1 шт. по 69.70 ₽)
                if (
                    self.ticker == 'RAGR'
                    and self.current_step == 4
                    and self.current_quantity == 8
                    and abs(self.average_price - 73.21) <= 0.05
                ):
                    self.average_price = round((7 * 73.21 + 69.70) / 8.0, 4)
                    self.current_invested = round(7 * 73.21 + 69.70, 2)
                    self.last_trade_quantity = 1
                    if abs(self.last_trade_price - 73.21) <= 0.05 or self.last_trade_price <= 0:
                        self.last_trade_price = 69.70

                # Коррекция средней цены шага #1 GLRX (когда в average_price ошибочно попала next_drop_price 37.46 ₽ при инвестированных 344 ₽ за 9 шт.)
                if (
                    self.ticker == 'GLRX'
                    and self.current_step == 1
                    and self.current_quantity == 9
                    and abs(self.average_price - 37.46) <= 0.05
                ):
                    self.average_price = 38.23
                    self.current_invested = round(9 * 38.23, 2)
                    self.last_trade_quantity = 4
                    self.last_trade_price = 37.755

                if self.cached_price <= 0 and self.average_price > 0:
                    self.cached_price = self.average_price

                logger.info(f"🔄 [{self.name}] Восстановлено локальное состояние: шаг {self.current_step}, объем {self.current_quantity} шт., средняя {self.average_price:.2f} ₽ (из {state_file})")
            elif 'total_realized_profit' in saved:
                self.total_realized_profit = float(saved.get('total_realized_profit', 0.0))
                self.cycles_completed = int(saved.get('cycles_completed', 0))

            # Однократное авто-восстановление сбитого PnL и счетчика циклов RAGR от 2026-11-02
            if (
                not self.pnl_bug_20261102_fixed
                and self.ticker == 'RAGR'
                and self.total_realized_profit < -100.0
                and self.cycles_completed >= 15
            ):
                old_pnl = self.total_realized_profit
                old_cycles = self.cycles_completed
                self.total_realized_profit = 8.25
                self.cycles_completed = 3
                self.pnl_bug_20261102_fixed = True
                logger.info(
                    f"🛠️ [{self.name}] [STATE RECOVERY] Восстановлен корректный P&L после сбоя расчета цены лота: "
                    f"{old_pnl:.2f} ₽ ({old_cycles} цикл.) -> +{self.total_realized_profit:.2f} ₽ ({self.cycles_completed} цикл.)"
                )
        except Exception as e:
            logger.warning(f"⚠️ [{self.name}] Ошибка чтения файла сохраненного состояния {state_file}: {e}")

    def _broker_get_position(self, force_refresh: bool = False) -> Tuple[Optional[float], Optional[float]]:
        """Возвращает (quantity, average_price) из брокерской обертки или BCS клиента"""
        if self.adapter:
            try:
                qty, avg = self.adapter.get_position(self.ticker, force_refresh=force_refresh)
                return qty, avg
            except Exception as e:
                logger.debug(f"[{self.name}] Ошибка получения позиции через адаптер: {e}")
        if self.bcs_client:
            try:
                return self.bcs_client.get_portfolio_position(self.ticker, force_refresh=force_refresh)
            except Exception as e:
                logger.debug(f"[{self.name}] Ошибка получения позиции через bcs_client: {e}")
        return 0.0, 0.0

    def _broker_get_balance(self, force_refresh: bool = False) -> Optional[float]:
        """Возвращает доступный рублевый баланс из брокерской обертки или BCS клиента"""
        if self.adapter:
            try:
                bal = self.adapter.get_balance(force_refresh=force_refresh)
                if bal is not None:
                    return bal.available
            except Exception as e:
                logger.debug(f"[{self.name}] Ошибка получения баланса через адаптер: {e}")
        if self.bcs_client:
            try:
                return self.bcs_client.get_account_balance(force_refresh=force_refresh)
            except Exception as e:
                logger.debug(f"[{self.name}] Ошибка получения баланса через bcs_client: {e}")
        return None

    def _broker_send_order(self, side: str, qty: int, price: float, cid: Optional[str] = None) -> Tuple[bool, str, Optional[str], Dict[str, Any]]:
        """Отправляет ордер через брокерскую обертку или BCS клиент"""
        order_side_str = side.upper()
        self.cached_price = 0.0
        if self.adapter and hasattr(self.adapter, "invalidate_price_cache"):
            try:
                self.adapter.invalidate_price_cache()
            except Exception:
                pass
        if self.adapter:
            order_side = OrderSide.BUY if order_side_str == "BUY" else OrderSide.SELL
            if self.order_type == "market":
                res = self.adapter.place_market_order(self.ticker, order_side, qty, client_order_id=cid)
            else:
                res = self.adapter.place_limit_order(self.ticker, order_side, qty, price, client_order_id=cid)
            exec_info = {
                "status_code": 2 if (res.status and res.status.is_filled()) else 0,
                "executedQuantity": res.executed_qty or (qty if (res.status and res.status.is_filled()) else 0.0),
                "averagePrice": res.avg_price or price,
                "orderId": res.order_id
            }
            return res.success, res.order_id or cid or "", res.error_message, exec_info
        elif self.bcs_client:
            return self.bcs_client.send_order(
                ticker=self.ticker,
                class_code=self.class_code or "TQBR",
                side=order_side_str,
                order_type=self.order_type,
                quantity_shares=qty,
                price=price,
                scale=self.scale,
                client_order_id=cid
            )
        else:
            oid = f"sim_{uuid.uuid4().hex[:8]}"
            return True, oid, None, {"status_code": 2, "executedQuantity": float(qty), "averagePrice": price, "orderId": oid}

    def _broker_get_order_status(self, cid_or_oid: str) -> Optional[Dict[str, Any]]:
        """Запрашивает статус ордера из брокерской обертки или BCS клиента"""
        if self.adapter:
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
        elif self.bcs_client:
            return self.bcs_client.get_order_status(cid_or_oid)
        return None

    def _broker_cancel_order(self, order_id_or_cid: str) -> bool:
        """Отменяет активный ордер через адаптер брокера или BCS клиент"""
        if not order_id_or_cid:
            return False
        if self.adapter:
            try:
                return bool(self.adapter.cancel_order(order_id_or_cid))
            except Exception as e:
                logger.debug(f"[{self.name}] Ошибка отмены заявки через адаптер: {e}")
                return False
        elif self.bcs_client:
            try:
                return bool(self.bcs_client.cancel_order(order_id_or_cid))
            except Exception as e:
                logger.debug(f"[{self.name}] Ошибка отмены заявки через bcs_client: {e}")
                return False
        return True

    def _broker_get_active_orders(self, ticker: Optional[str] = None) -> List[Dict[str, Any]]:
        """
        Запрашивает список активных неисполненных заявок по тикеру от текущего брокера.
        Возвращает стандартизированный список словарей:
        [{"order_id": str, "client_order_id": str, "ticker": str, "quantity": int, "price": float}]
        """
        clean = (ticker or self.ticker or "").strip().upper()
        res = []
        if self.adapter:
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
        elif self.bcs_client:
            try:
                bcs_orders = self.bcs_client.get_active_orders(clean)
                for o in bcs_orders:
                    res.append({
                        "order_id": str(o.get("orderId") or o.get("id") or ""),
                        "client_order_id": str(o.get("clientOrderId") or ""),
                        "ticker": str(o.get("ticker") or clean),
                        "quantity": int(o.get("orderQuantity") or o.get("quantity") or 0),
                        "price": float(o.get("price") or 0.0),
                    })
            except Exception as e:
                logger.debug(f"[{self.name}] Ошибка get_active_orders в bcs_client: {e}")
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
            if self.order_type != "market":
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
        order_kind = "рыночная" if self.order_type == "market" else "лимитная"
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
        if (self.adapter or self.bcs_client) and not self.paper_mode:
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
        if self.paper_mode or (not self.adapter and not self.bcs_client):
            self.preflight_passed = True
            return True

        broker_name = self.adapter.broker_name if self.adapter else "БКС"
        logger.info(f"🔍 [{self.name}] [PREFLIGHT] Запуск проверки реального состояния счета у брокера {broker_name}...")
        for attempt in range(1, max_retries + 1):
            try:
                # 1. Проверяем валидность авторизации
                auth_ok = True
                if self.adapter:
                    auth_ok = self.adapter.authenticate()
                elif self.bcs_client:
                    auth_ok = self.bcs_client.refresh_access_token()
                if not auth_ok:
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
                        f"по средней {self.average_price:.2f} ₽. Сетка мартингейла активна."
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
                active_orders = self._broker_get_active_orders(self.ticker)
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

                # Сбрасываем незавершенные идентификаторы заявок
                self.pending_start_client_order_id = None
                self.pending_averaging_client_order_id = None

                # 5. Обновляем баланс свободных рублей
                self.free_cash = self._broker_get_balance(force_refresh=True)
                self.save_state()
                self.preflight_passed = True
                if self.position_open and self.bcs_client and not self.paper_mode:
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

    def check_schedule(self) -> Tuple[bool, str]:
        """
        Унифицированная проверка доступности торгов:
        1. При наличии брокерского адаптера (LIVE) делегирует проверку единому методу
           adapter.is_trading_available(ticker, order_type=...) с кэшированием на 60 сек.
        2. Для legacy bcs_client (без адаптера) проверяет суточное расписание БКС.
        3. В бумажном режиме (paper_mode) использует локальное расписание MOEX TQBR.
        """
        if getattr(self, 'ignore_schedule', False):
            return True, "Принудительный режим (--ignore-schedule)"

        order_type = getattr(self, 'order_type', 'market') or 'market'
        now_ts = time_module.time()

        # 1. Единая проверка через адаптер брокера (Т-Банк, БКС, Финам, Алор)
        if self.adapter and hasattr(self.adapter, 'is_trading_available') and not self.paper_mode:
            cached_res = getattr(self, '_avail_cache', None)
            cached_order_type = getattr(self, '_avail_cache_order_type', None)
            if (
                cached_res is not None
                and cached_order_type == order_type
                and (now_ts - getattr(self, '_avail_cache_time', 0.0) <= 60.0)
            ):
                return cached_res
            try:
                res = self.adapter.is_trading_available(self.ticker, order_type=order_type)
            except TypeError:
                res = self.adapter.is_trading_available(self.ticker)
            self._avail_cache = res
            self._avail_cache_order_type = order_type
            self._avail_cache_time = now_ts
            return res

        # 2. Legacy-ветка для прямого bcs_client (если адаптер не подключен)
        if self.bcs_client and not self.paper_mode:
            if not hasattr(self, '_schedule_cache') or self._schedule_cache is None or now_ts - getattr(self, '_schedule_cache_time', 0.0) > 60:
                self._schedule_cache = self.bcs_client.get_trading_schedule(self.ticker, self.class_code or 'TQBR')
                self._schedule_cache_time = now_ts

            if self._schedule_cache and isinstance(self._schedule_cache, dict):
                daily_schedule = self._schedule_cache.get('dailySchedule', []) or self._schedule_cache.get('sessions', [])
                now_utc = datetime.now(timezone.utc)
                now_utc_time = now_utc.time()

                def _parse_session_bounds(st_str: str, et_str: str):
                    if not st_str or not et_str:
                        return None, None, False
                    try:
                        if 'T' in str(st_str) and 'T' in str(et_str):
                            st_dt = datetime.fromisoformat(str(st_str).replace('Z', '+00:00')).astimezone(timezone.utc)
                            et_dt = datetime.fromisoformat(str(et_str).replace('Z', '+00:00')).astimezone(timezone.utc)
                            return st_dt, et_dt, True
                    except Exception:
                        pass
                    try:
                        def _to_time(val):
                            parts = str(val).split(':')
                            return time(int(parts[0]), int(parts[1]) if len(parts) > 1 else 0, int(parts[2]) if len(parts) > 2 else 0)
                        return _to_time(st_str), _to_time(et_str), False
                    except Exception:
                        return None, None, False

                def _is_in_range(now_t: time, start_t: time, end_t: time) -> bool:
                    if start_t <= end_t:
                        return start_t <= now_t <= end_t
                    return now_t >= start_t or now_t <= end_t

                matched_session = None
                for session in daily_schedule:
                    if not isinstance(session, dict):
                        continue
                    st_raw = session.get('startDate') or session.get('start') or session.get('start_time')
                    et_raw = session.get('endDate') or session.get('end') or session.get('end_time')
                    st_val, et_val, is_full_dt = _parse_session_bounds(st_raw, et_raw)
                    if st_val is not None and et_val is not None:
                        if (is_full_dt and st_val <= now_utc <= et_val) or (not is_full_dt and _is_in_range(now_utc_time, st_val, et_val)):
                            matched_session = session
                            break

                closed_markers = ("CLOSED", "NON_TRADING", "BREAK", "CLEARING", "HALT", "STANDBY", "PAUSE", "NOT_AVAILABLE")
                if matched_session:
                    s_type = matched_session.get('tradingSessionType') or matched_session.get('type') or 'Сессия'
                    s_status = str(matched_session.get('tradingSessionStatus') or matched_session.get('status') or '').upper()
                    if any(m in str(s_type).upper() for m in closed_markers) or any(m in s_status for m in closed_markers):
                        return False, f"БКС API: '{s_type}' ({s_status or 'CLOSED'})"
                    is_auction = any(k in str(s_type).lower() for k in ('аукцион', 'auction'))
                    is_market_order = order_type == 'market'
                    if now_utc_time < time(3, 50):
                        return False, f"БКС API: ночной перерыв MOEX TQBR (открытие утренней сессии в 03:50/04:00 UTC / 06:50/07:00 МСК, сейчас {now_utc_time.strftime('%H:%M')} UTC)"
                    if time(3, 50) <= now_utc_time < time(4, 0) and is_market_order:
                        return False, "БКС API: Аукцион открытия утренней сессии (03:50–04:00 UTC / 06:50–07:00 МСК) — рыночные заявки заблокированы"
                    if time(6, 50) <= now_utc_time < time(7, 0) and is_market_order:
                        return False, "БКС API: Аукцион открытия основной сессии (06:50–07:00 UTC) — рыночные заявки заблокированы"
                    if time(15, 40) <= now_utc_time < time(16, 5) and is_market_order:
                        return False, "БКС API: Аукцион закрытия / клиринг MOEX (15:40–16:05 UTC) — рыночные заявки на паузе"
                    if s_status in ('OPEN', 'AVAILABLE', 'ACTIVE') or (not s_status and not any(m in str(s_type).upper() for m in closed_markers)):
                        if is_auction and is_market_order:
                            return False, f"БКС API: '{s_type}' — рыночные заявки заблокированы в период аукциона MOEX"
                        if is_auction and not is_market_order:
                            return True, f"БКС API: '{s_type}' (лимитные заявки разрешены биржей)"
                        return True, f"БКС API: '{s_type}' (OPEN)"
                    return False, f"БКС API: '{s_type}' ({s_status})"

                if daily_schedule:
                    return False, "БКС API: перерыв между сессиями / ночная пауза"

                is_work_day = self._schedule_cache.get('isWorkDay', self._schedule_cache.get('isWorkingDay'))
                if is_work_day is False:
                    return False, "БКС API: выходной день"

        # 3. Резервный расчет по локальному расписанию MOEX TQBR (бумажный режим / без адаптера)
        utc_now = datetime.now(timezone.utc)
        current_time = utc_now.time()
        # Торговый день определяется с учетом утреннего старта (03:45 UTC / 06:45 МСК)
        trading_day_dt = utc_now - timedelta(hours=3, minutes=45)
        weekday = trading_day_dt.weekday()

        if weekday >= 5:
            return False, f"MOEX: Выходной день (день недели {weekday + 1})"

        is_market_order = getattr(self, 'order_type', 'market') == 'market'

        # 0. Аукцион открытия утренней сессии (03:50:00 - 03:59:59 UTC / 06:50–07:00 МСК)
        if time(3, 50) <= current_time < time(4, 0):
            if is_market_order:
                return False, f"MOEX: Аукцион открытия утренней сессии (03:50–04:00 UTC). Рыночные заявки заблокированы биржей, ожидание старта в 04:00:00 UTC ({current_time.strftime('%H:%M:%S')} UTC)"
            else:
                return True, f"MOEX: Аукцион открытия утренней сессии (03:50–04:00 UTC). Лимитные заявки разрешены биржей"

        # 0b. Утренняя сессия непрерывных торгов (04:00:00 - 06:49:59 UTC / 07:00–09:50 МСК)
        if time(4, 0) <= current_time < time(6, 50):
            return True, "MOEX: Утренняя торговая сессия (04:00–06:50 UTC / 07:00–09:50 МСК)"

        # 1. Аукцион открытия (06:50:00 - 06:59:59 UTC / 09:50–10:00 МСК)
        if time(6, 50) <= current_time < time(7, 0):
            if is_market_order:
                return False, f"MOEX: Аукцион открытия (06:50–07:00 UTC). Рыночные заявки заблокированы биржей, ожидание старта в 07:00:00 UTC ({current_time.strftime('%H:%M:%S')} UTC)"
            else:
                return True, f"MOEX: Аукцион открытия (06:50–07:00 UTC). Лимитные заявки разрешены биржей"

        # 2. Основная сессия непрерывных торгов (07:00:00 - 15:39:59 UTC / 10:00–18:40 МСК)
        if time(7, 0) <= current_time < time(15, 40):
            return True, "MOEX: Основная сессия непрерывных торгов (07:00–15:40 UTC)"

        # 3. Аукцион закрытия (15:40:00 - 15:49:59 UTC / 18:40–18:50 МСК)
        if time(15, 40) <= current_time < time(15, 50):
            if is_market_order:
                return False, f"MOEX: Аукцион закрытия (15:40–15:50 UTC). Рыночные заявки заблокированы биржей, пауза до возобновления торгов ({current_time.strftime('%H:%M:%S')} UTC)"
            else:
                return True, f"MOEX: Аукцион закрытия (15:40–15:50 UTC). Лимитные заявки разрешены биржей"

        # 4. Промежуточный клиринговый перерыв (15:50:00 - 15:59:59 UTC / 18:50–19:00 МСК)
        if time(15, 50) <= current_time < time(16, 0):
            return False, f"MOEX: Клиринговый перерыв (15:50–16:00 UTC). Торги приостановлены"

        # 5. Аукцион открытия вечерней сессии (16:00:00 - 16:04:59 UTC / 19:00–19:05 МСК)
        if time(16, 0) <= current_time < time(16, 5):
            if is_market_order:
                return False, f"MOEX: Аукцион открытия вечерней сессии (16:00–16:05 UTC). Рыночные заявки на паузе до 16:05:00 UTC ({current_time.strftime('%H:%M:%S')} UTC)"
            else:
                return True, f"MOEX: Аукцион открытия вечерней сессии (16:00–16:05 UTC). Лимитные заявки разрешены биржей"

        # 6. Вечерняя сессия непрерывных торгов (16:05:00 - 20:50:00 UTC / 19:05–23:50 МСК)
        if time(16, 5) <= current_time <= time(20, 50):
            return True, "MOEX: Вечерняя торговая сессия (16:05–20:50 UTC)"

        return False, f"MOEX: Вне торговых часов ({current_time.strftime('%H:%M')} UTC). Открытие в 03:50/04:00 UTC"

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

        # 2. Запрос официальной спецификации из BCS Information Service
        if self.bcs_client and not self.paper_mode:
            try:
                bcs_info = self.bcs_client.get_instrument_info(self.ticker)
                if bcs_info:
                    bcs_lot = bcs_info.get('lotSize')
                    if bcs_lot and int(bcs_lot) > 0:
                        self.lot_size = int(bcs_lot)
                    bcs_step = bcs_info.get('minimumStep')
                    if bcs_step and float(bcs_step) > 0:
                        self.price_step = float(bcs_step)
                    bcs_scale = bcs_info.get('scale')
                    if bcs_scale is not None:
                        self.scale = int(bcs_scale)
                    logger.info(f"📋 [{self.name}] Спецификация БКС Trade API: Лот={self.lot_size} шт., Шаг цены={self.price_step}, Точность={self.scale}, Режим=TQBR (primaryBoard проигнорирован)")
                    return
            except Exception as e:
                logger.debug(f"[{self.ticker}] Не удалось загрузить спецификацию из БКС: {e}")

        # 3. Резервный запрос через MOEX ISS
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

    def get_moex_price(self) -> Optional[float]:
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

    def get_current_price(self) -> Optional[float]:
        """
        Получение актуальной рыночной цены:
        1. Если WebSocket БКС активен, подключен и получил свечу M1 <= 15 сек назад — возвращаем цену close из свечи БКС.
        2. Fallback: MOEX ISS TQBR (если WebSocket отключен, еще не запущен до исполнения стартовой сделки или данные устарели).
        """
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

        # Источник котировок от унифицированного адаптера брокера (Т-Банк, Финам, Алор, БКС)
        if self.adapter:
            try:
                ad_price = self.adapter.get_ticker_price(self.ticker)
                if ad_price and ad_price > 0:
                    self.cached_price = ad_price
                    self.price_source = f"{self.adapter.broker_id}_adapter"
                    return ad_price
            except Exception:
                pass

        # Резервный источник (Fallback): официальный шлюз MOEX ISS TQBR
        moex_price = self.get_moex_price()
        if moex_price and moex_price > 0:
            self.price_source = "moex_iss"
            return moex_price

        return self.cached_price if self.cached_price > 0 else None

    def start_bcs_websocket(self):
        """
        Запуск WebSocket-потока котировок БКС (M1 свечи).
        Включается СТРОГО ПОСЛЕ того, как стартовая заявка исполнена и позиция гарантированно открыта.
        """
        if self.bcs_ws_started or not self.bcs_client or self.paper_mode:
            return
        try:
            self.bcs_ws_started = True
            self.bcs_ws_client = BcsMarketDataWsClient(
                token_provider=self.bcs_client,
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
        Расчет стартового капитала первого шага в зависимости от бюджета E:
        - E >= 50 000 ₽: 5% (широкий запас на длинную сетку усреднений)
        - 10 000 <= E < 50 000 ₽: 10%
        - E < 10 000 ₽: 20% (достаточный стартовый объем в лотах для геометрического сжатия сетки C=0.8)
        """
        if self.E >= 50000:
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
        if self.paper_mode or (not self.adapter and not self.bcs_client):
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
        """Открытие стартовой позиции (Шаг 0)"""
        now = time_module.time()
        if now < self.next_order_retry_time:
            return

        # Защита от дублирующего открытия: проверяем, нет ли уже открытой позиции у брокера
        if (self.adapter or self.bcs_client) and not self.paper_mode:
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
                if self.bcs_client and not self.paper_mode:
                    self.start_bcs_websocket()
                return

        m_cost = self.calculate_initial_m(price)
        if m_cost <= 0:
            return

        one_lot_val = self.lot_size * price
        lots = max(1, int(m_cost / one_lot_val)) if one_lot_val > 0 else 1
        qty = lots * self.lot_size
        cost = qty * price

        if cost > self.E:
            logger.error(
                f"❌ [{self.name}] Стоимость стартовой заявки ({cost:,.2f} ₽) превышает бюджет кошелька E ({self.E:,.2f} ₽). "
                f"Запуск отменен."
            )
            emit_trading_event(
                bot_id=self.bot_id,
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

        # Проверка реального баланса T365 на счете БКС
        if not self._check_cash_available(cost, operation_name=f"старта ({lots} лот, {qty} шт.)"):
            return

        cid = self.pending_start_client_order_id or str(uuid.uuid4())
        self.pending_start_client_order_id = cid

        order_info = ""
        if (self.adapter or self.bcs_client) and not self.paper_mode:
            ok, order_id, err, exec_info = self._broker_send_order(
                side="BUY",
                qty=qty,
                price=price,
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
                    self.next_order_retry_time = now + 45.0  # Пауза перед повторной попыткой 45 сек
                    logger.warning(f"⏳ [{self.name}] Старт отложен: {broker_name} отклонил заявку ({err_str}). Повторная попытка через 45 сек...")
                    if now - getattr(self, '_last_reject_notif', 0.0) > 600.0:
                        self._last_reject_notif = now
                        emit_trading_event(
                            bot_id=self.bot_id,
                            category="risk_alerts",
                            severity="warn",
                            title=f"⚠️ {self.name}: Заявка отклонена брокером",
                            message=f"Шлюз {broker_name} отклонил стартовую заявку ({err_str}). Повторная попытка через 45 сек...",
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

            # Синхронизация с фактическим исполнением из exec_info или ожидания лимитки с контролем девиации цены
            if exec_info and exec_info.get("status_code") == 2:
                exec_qty = exec_info.get("executedQuantity", 0.0)
                exec_avg = exec_info.get("averagePrice", 0.0)
                if exec_qty > 0:
                    qty = int(exec_qty)
                    lots = max(1, qty // self.lot_size)
                if exec_avg > 0:
                    price = self._sanitize_exec_price(float(exec_avg), price, qty)
                cost = qty * price
            else:
                # Ожидание исполнения стартовой лимитной заявки в стакане с контролем девиации цены (защита от проскальзывания)
                filled, fact_qty, fact_price, reason = self.wait_for_limit_order_with_price_check(
                    order_id=str(order_id),
                    client_order_id=cid,
                    initial_price=price,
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
                        fact_price = float(chk_avg) if chk_avg and chk_avg > 0 else price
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
                        self.next_order_retry_time = now + 15.0
                        self.save_state()
                        return

                qty = int(fact_qty)
                lots = max(1, qty // self.lot_size)
                price = self._sanitize_exec_price(float(fact_price), price, qty)
                cost = qty * price

            # Контрольная сверка стартовой позиции с реальным портфелем брокера (чтобы цена в истории сделок и average_price совпадали на 100%)
            time_module.sleep(0.5)
            real_qty, real_avg = self._broker_get_position(force_refresh=True)
            if real_qty is not None and real_qty > 0:
                qty = int(real_qty)
                lots = max(1, qty // self.lot_size)
                if real_avg and real_avg > 0:
                    price = self._sanitize_exec_price(float(real_avg), price, qty)
                cost = round(qty * price, 2)

        self.current_step = 0
        self.current_quantity = qty
        self.average_price = price
        self.current_invested = round(cost, 2)
        self.last_trade_price = price
        self.last_trade_quantity = qty
        self.position_open = True

        scale_val = getattr(self, 'scale', 2) or 2
        logger.info(f"🚀 [{self.name}] СТАРТ ЦИКЛА #{self.cycles_completed + 1}: Покупка {qty} акций ({lots} лот) по цене {price:.{scale_val}f} ₽. Инвестировано: {cost:,.2f} ₽{order_info}")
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
        if self.bcs_client and not self.paper_mode:
            self.start_bcs_websocket()

    def execute_averaging_trade(self, price: float):
        """Шаг усреднения сетки Мартингейла (точная логика martingale_v3.py)"""
        now = time_module.time()
        if now < self.next_order_retry_time:
            return

        last_cost = self.last_trade_quantity * self.last_trade_price
        if last_cost <= 0:
            last_cost = self.current_invested if self.current_invested > 0 else (self.current_quantity * self.average_price)

        min_required_invest = self.lot_size * price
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

        max_lots_by_E = int((self.E - self.current_invested) // (self.lot_size * price))
        if max_lots_by_E <= 0:
            logger.warning(f"⚠️ [{self.name}] Достигнут лимит кошелька E ({self.E:,.0f} ₽). Докупка пропущена.")
            if now - getattr(self, '_last_budget_limit_notif', 0.0) > 1800.0:
                self._last_budget_limit_notif = now
                emit_trading_event(
                    bot_id=self.bot_id,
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

        possible_lots = int(new_capital // (self.lot_size * price))
        if possible_lots <= 0:
            possible_lots = 1
        lots = min(possible_lots, max_lots_by_E)
        buy_qty = lots * self.lot_size
        buy_cost = buy_qty * price

        # Строгая проверка баланса T365 на счете БКС
        if not self._check_cash_available(buy_cost, operation_name=f"усреднения (Шаг #{self.current_step + 1})"):
            return

        # Идемпотентность: сохраняем и переиспользуем client_order_id при повторах
        cid = getattr(self, 'pending_averaging_client_order_id', None)
        if not cid:
            cid = str(uuid.uuid4())
            self.pending_averaging_client_order_id = cid
        else:
            # Если был таймаут, сначала проверяем, не исполнился ли уже этот ордер на бирже
            if (self.adapter or self.bcs_client) and not self.paper_mode:
                existing_status = self._broker_get_order_status(cid)
                if existing_status:
                    st_code = existing_status.get("status_code", -1)
                    if st_code == 2 or (existing_status.get("executedQuantity", 0.0) >= buy_qty and buy_qty > 0):
                        logger.info(f"✅ [{self.name}] [IDEMPOTENCY RECOVERY] Ранее отправленный ордер усреднения {cid} уже исполнен биржей!")
                        self.pending_averaging_client_order_id = None
                        self._reset_network_failure()
                        exec_qty = int(existing_status.get("executedQuantity", buy_qty))
                        exec_avg = existing_status.get("averagePrice", price) or price
                        buy_qty = exec_qty
                        price = exec_avg
                        buy_cost = buy_qty * price
                        self._finalize_averaging_position(buy_qty, lots, price, buy_cost, existing_status.get("orderId") or cid)
                        return
                    elif st_code in (4, 5, 8):
                        self.pending_averaging_client_order_id = None
                        cid = str(uuid.uuid4())
                        self.pending_averaging_client_order_id = cid

        order_info = ""
        if (self.adapter or self.bcs_client) and not self.paper_mode:
            ok, order_id, err, exec_info = self._broker_send_order(
                side="BUY",
                qty=buy_qty,
                price=price,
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
                    self.next_order_retry_time = now + 45.0
                    logger.warning(f"⏳ [{self.name}] Усреднение отложено: {broker_name} отклонил заявку ({err_str}).")
                    if now - getattr(self, '_last_reject_notif', 0.0) > 600.0:
                        self._last_reject_notif = now
                        emit_trading_event(
                            bot_id=self.bot_id,
                            category="risk_alerts",
                            severity="warn",
                            title=f"⚠️ {self.name}: Заявка усреднения отклонена",
                            message=f"Шлюз {broker_name} отклонил заявку усреднения ({err_str}). Повторная попытка через 45 сек...",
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

            # Если ордер принят в статусе NEW (status_code == 0), дожидаемся фактического исполнения
            if not exec_info or exec_info.get("status_code", 0) == 0:
                poll_deadline = time_module.time() + 4.0
                while time_module.time() < poll_deadline:
                    time_module.sleep(0.35)
                    st_chk = self._broker_get_order_status(str(order_id) or cid)
                    if st_chk and st_chk.get("status_code") in (1, 2):
                        exec_info = st_chk
                        break

            # Синхронизация с фактическим исполнением
            if exec_info and exec_info.get("status_code") in (1, 2):
                exec_qty = exec_info.get("executedQuantity", 0.0)
                exec_avg = exec_info.get("averagePrice", 0.0)
                if exec_qty > 0:
                    buy_qty = int(exec_qty)
                    lots = max(1, buy_qty // self.lot_size)
                if exec_avg > 0:
                    price = self._sanitize_exec_price(float(exec_avg), price, buy_qty)
                buy_cost = buy_qty * price

        self._finalize_averaging_position(buy_qty, lots, price, buy_cost, order_info)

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
        if (self.adapter or self.bcs_client) and not self.paper_mode:
            time_module.sleep(0.6)
            real_qty, real_avg = self._broker_get_position(force_refresh=True)
            if real_qty is not None and real_qty > 0:
                # Если портфель брокера еще не успел увеличить количество акций, берем расчетное new_total_qty
                self.current_quantity = max(int(real_qty), new_total_qty)
                # Защита от устаревшего кэша averagePositionPrice у брокера (например, Т-Банк сразу после рыночной сделки
                # часто возвращает старую среднюю prev_avg до пересчета клиринга/FIFO):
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
                    # Выравниваем цену сделки усреднения с фактическим приростом стоимости портфеля,
                    # чтобы сумма сделок в таблице на 100% сходилась со средней ценой позиции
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

        logger.info(f"⚡ [{self.name}] УСРЕДНЕНИЕ ШАГ #{self.current_step}: Докупка +{buy_qty} акций ({lots} лот) по {price:.{scale_val}f} ₽ (+{buy_cost:,.2f} ₽). Новая средняя: {self.average_price:.{scale_val}f} ₽. Всего в позиции: {self.current_quantity} шт ({self.current_invested:,.2f} ₽){order_info}")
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
        """Фиксация прибыли и закрытие цикла"""
        now = time_module.time()
        if now < self.next_order_retry_time:
            return

        qty_to_sell = int(self.current_quantity)
        lots_to_sell = max(1, qty_to_sell // self.lot_size)
        sell_sum = qty_to_sell * price
        profit = sell_sum - self.current_invested
        profit_pct = (profit / self.current_invested) * 100 if self.current_invested > 0 else 0.0

        order_info = ""
        if (self.adapter or self.bcs_client) and not self.paper_mode:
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
                    lots_to_sell = max(1, qty_to_sell // self.lot_size)

            ok, order_id, err, exec_info = self._broker_send_order(
                side="SELL",
                qty=qty_to_sell,
                price=price
            )
            if not ok:
                is_timeout = err and any(t in str(err).lower() for t in ('timed out', 'timeout', 'connection', 'reset', 'urlopen error'))
                if is_timeout:
                    self._handle_network_failure(str(err), operation="тейк-профит")
                else:
                    self._reset_network_failure()
                    self.next_order_retry_time = now + 15.0
                    logger.warning(f"⏳ [{self.name}] Тейк-профит отложен: {broker_name} отклонил заявку ({err}).")
                return

            self._reset_network_failure()
            self.last_order_id = str(order_id)
            order_info = f" | [{broker_name} Продажа: Заявка #{order_id}]"

            # Если ордер принят в статусе NEW (status_code == 0), дожидаемся фактического исполнения
            if not exec_info or exec_info.get("status_code", 0) == 0:
                poll_deadline = time_module.time() + 4.0
                while time_module.time() < poll_deadline:
                    time_module.sleep(0.35)
                    st_chk = self._broker_get_order_status(str(order_id))
                    if st_chk and st_chk.get("status_code") in (1, 2):
                        exec_info = st_chk
                        break

            # Учитываем фактическую цену исполнения продажи (с защитой от искаженной цены)
            if exec_info and exec_info.get("status_code") == 2:
                exec_avg = exec_info.get("averagePrice", 0.0)
                if exec_avg > 0:
                    price = self._sanitize_exec_price(float(exec_avg), price, qty_to_sell)
                sell_sum = qty_to_sell * price
                profit = sell_sum - self.current_invested
                profit_pct = (profit / self.current_invested) * 100 if self.current_invested > 0 else 0.0
            elif exec_info and exec_info.get("status_code") == 1:
                exec_qty = exec_info.get("executedQuantity", 0.0)
                raw_exec_avg = exec_info.get("averagePrice", 0.0) or price
                exec_avg = self._sanitize_exec_price(float(raw_exec_avg), price, int(exec_qty or qty_to_sell))
                if exec_qty > 0 and exec_qty < qty_to_sell:
                    sold_qty = int(exec_qty)
                    sold_sum = sold_qty * exec_avg
                    partial_profit = sold_sum - (sold_qty * self.average_price)
                    self.total_realized_profit += partial_profit
                    logger.warning(
                        f"⚠️ [{self.name}] Частичное исполнение тейк-профита: продано {sold_qty} из {qty_to_sell} шт. "
                        f"Остаток в позиции: {qty_to_sell - sold_qty} шт."
                    )
                    self.current_quantity = qty_to_sell - sold_qty
                    self.current_invested = self.current_quantity * self.average_price
                    self.save_state()
                    return
            else:
                # Если статус заявки не был подтвержден в течение таймаута (exec_info отсутствует), проверяем портфель
                time_module.sleep(1.0)
                post_qty, _ = self._broker_get_position()
                if post_qty is not None and post_qty > 0 and post_qty < qty_to_sell:
                    logger.warning(
                        f"⚠️ [{self.name}] После заявки на продажу в портфеле {broker_name} осталось {int(post_qty)} шт. "
                        f"Позиция скорректирована, цикл продолжается."
                    )
                    self.current_quantity = int(post_qty)
                    self.current_invested = self.current_quantity * self.average_price
                    self.save_state()
                    return

        self.total_realized_profit += profit
        self.cycles_completed += 1

        scale_val = getattr(self, 'scale', 2) or 2
        logger.info(f"🎯 [{self.name}] ТЕЙК-ПРОФИТ ВЫПОЛНЕН! Продажа {qty_to_sell} акций ({lots_to_sell} лот) по {price:.{scale_val}f} ₽. Профит цикла: +{profit:,.2f} ₽ (+{profit_pct:.2f}%). Всего накоплено: +{self.total_realized_profit:,.2f} ₽{order_info}")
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
        # Пауза 10 сек для синхронизации клиринга БКС и высвобождения средств перед новым циклом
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
            history.append(rec)
            if len(history) > 1000:
                history = history[-1000:]
            with open(hist_path, "w", encoding="utf-8") as f:
                json.dump(history, f, ensure_ascii=False, indent=2)
        except Exception as e:
            logger.debug(f"[{self.name}] Ошибка записи в trades_history.json: {e}")

    def save_state(self):
        workdir_state = os.path.join(self.workdir, "state.json")
        legacy_state = f"state/bot_{self.bot_id}_state.json"
        try:
            scale_val = getattr(self, 'scale', 2) or 2
            round_digits = max(4, scale_val)

            state_data = {
                "bot_id": self.bot_id,
                "bot_type": "antigeil",
                "ticker": self.ticker,
                "name": self.name,
                "E": self.E,
                "P": self.P,
                "Z": self.Z,
                "C": self.C,
                "order_type": self.order_type,
                "start_amount": self.start_amount,
                "start_lots": self.start_lots,
                "account_id": self.account_id,
                "ignore_schedule": self.ignore_schedule,
                "position_open": self.position_open,
                "current_step": self.current_step,
                "current_quantity": self.current_quantity,
                "average_price": round(self.average_price, round_digits),
                "current_invested": round(self.current_invested, 2),
                "last_trade_price": round(self.last_trade_price, round_digits),
                "last_trade_quantity": int(getattr(self, 'last_trade_quantity', 0) or 0),
                "take_profit_price": round(self.average_price * (1 + self.Z / 100.0), round_digits) if self.position_open else 0.0,
                "next_drop_price": round(self.last_trade_price * (1 - self.P / 100.0), round_digits) if self.position_open else 0.0,
                "total_realized_profit": round(self.total_realized_profit, 2),
                "cycles_completed": self.cycles_completed,
                "last_price": round(self.cached_price, round_digits),
                "price_source": getattr(self, 'price_source', 'moex_iss'),
                "bcs_ws_connected": bool(getattr(self, 'bcs_ws_client', None) and self.bcs_ws_client.is_connected),
                "scale": scale_val,
                "last_order_id": self.last_order_id,
                "last_trade_at": getattr(self, 'last_trade_at', None),
                "pending_averaging_client_order_id": getattr(self, 'pending_averaging_client_order_id', None),
                "network_error_count": getattr(self, 'network_error_count', 0),
                "broker": getattr(self, 'broker', 'bcs'),
                "broker_name": self.adapter.broker_name if self.adapter else "БКС Мир Инвестиций",
                "is_live_broker": bool(not self.paper_mode and (self.adapter or self.bcs_client)),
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

            # 3. Синхронизация состояния напрямую в PostgreSQL через локальный серверный API
            try:
                import urllib.request
                req_url = f"http://127.0.0.1:3000/api/internal/bots/{self.bot_id}/state"
                req_data = json.dumps(state_data).encode('utf-8')
                req = urllib.request.Request(
                    req_url,
                    data=req_data,
                    headers={'Content-Type': 'application/json', 'User-Agent': 'Botik-Process/1.0'}
                )
                with urllib.request.urlopen(req, timeout=1.0) as resp:
                    pass
            except Exception:
                pass
        except Exception:
            pass

    def run_tick(self) -> float:
        """
        Выполняет одну итерацию алгоритма и возвращает рекомендуемое время сна (в секундах)
        до следующей итерации для энергосберегающего режима в нерабочее время биржи.
        """
        # Если Preflight еще не пройден — блокируем любые сделки и пробуем перепроверить брокера
        if self.bcs_client and not self.paper_mode and not getattr(self, 'preflight_passed', False):
            now = time_module.time()
            if now - getattr(self, '_last_preflight_retry', 0.0) > 10.0:
                self._last_preflight_retry = now
                self.run_preflight(max_retries=2, retry_delay=1.0)
            if not getattr(self, 'preflight_passed', False):
                self.save_state()
                return 10.0

        # Периодический возврат неиспользуемых страниц кучи ОС (раз в 15 минут)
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
            log_interval = 30 if is_auction else 120
            if now - self._last_schedule_log_time > log_interval:
                self._last_schedule_log_time = now
                if is_auction:
                    logger.info(f"⏸️ [{self.name}] {schedule_reason}")
                else:
                    logger.info(f"⏳ [{self.name}] Торги на MOEX TQBR сейчас закрыты ({schedule_reason}). Ожидание открытия биржи...")

            # Если в нерабочее время кэшированная цена почему-либо равна 0, однократно запрашиваем цену закрытия сессии
            if self.cached_price <= 0:
                try:
                    off_p = self.get_current_price()
                    if (not off_p or off_p <= 0) and self.average_price > 0:
                        self.cached_price = self.average_price
                except Exception:
                    if self.average_price > 0:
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

        # 2. Только если рынок открыт — опрашиваем актуальную цену (WebSocket БКС -> fallback MOEX ISS)
        price = self.get_current_price()
        if not price or price <= 0:
            return 3.0

        if not self.position_open:
            self.execute_start_trade(price)
            return 3.0

        tp_price = self.average_price * (1 + self.Z / 100.0)
        drop_price = self.last_trade_price * (1 - self.P / 100.0)

        if price >= tp_price:
            self.execute_take_profit(price)
        elif price <= drop_price:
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
        if getattr(self, 'bcs_client', None):
            try:
                self.bcs_client.stop()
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
    parser.add_argument("--order-type", type=str, default="market", help="market или limit")
    parser.add_argument("--start-amount", type=float, default=0.0, help="Стартовая сумма покупки M (₽)")
    parser.add_argument("--start-lots", type=int, default=0, help="Стартовое количество лотов для покупки")
    parser.add_argument("--token", type=str, default="", help="Refresh Token БКС или API-токен брокера")
    parser.add_argument("--broker", type=str, default="bcs", help="Биржевой адаптер (bcs, tinkoff, tbank, finam, alor, paper)")
    parser.add_argument("--account-id", type=str, default="", help="Идентификатор брокерского счета или портфеля")
    parser.add_argument("--workdir", type=str, default="", help="Изолированный рабочий каталог бота (workdir)")
    parser.add_argument("--ignore-schedule", action="store_true", help="Игнорировать проверку расписания торгов")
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
        if not t or t.startswith("enc:v1:") or "••••" in t or "***" in t:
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
        "orderType": args.order_type if has_cli("--order-type") else (persisted_cfg.get("orderType") or args.order_type),
        "startAmount": args.start_amount if has_cli("--start-amount") else float(persisted_cfg.get("startAmountM") or persisted_cfg.get("startAmount") or args.start_amount or 0.0),
        "startLots": args.start_lots if has_cli("--start-lots") else int(persisted_cfg.get("startLots") or args.start_lots or 0),
        "workdir": workdir,
        "broker": broker if has_cli("--broker") else (persisted_cfg.get("broker") or broker),
        "accountId": args.account_id if has_cli("--account-id") else (persisted_cfg.get("brokerAccountId") or persisted_cfg.get("accountId") or args.account_id or ""),
        "ignoreSchedule": True if args.ignore_schedule else bool(persisted_cfg.get("ignoreSchedule", False))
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
