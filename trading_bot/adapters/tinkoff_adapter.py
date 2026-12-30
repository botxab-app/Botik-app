# -*- coding: utf-8 -*-
"""
T-Bank (T-Invest API v1 / v2) Hybrid Adapter
Реализация адаптера для Т-Банка (Т-Инвестиции):
1. Основной высокопроизводительный протокол: нативный gRPC (HTTP/2 + Protobuf v3)
   через invest-public-api.tbank.ru:443 (см. https://developer.tbank.ru/invest/intro/developer/protocols/grpc).
2. Резервный протокол (Fallback): официальный gRPC-Gateway REST API
   (https://invest-public-api.tbank.ru/rest и https://invest-public-api.tinkoff.ru/rest).
3. Поддержка современных идентификаторов instrument_id (UID и FIGI), точной арифметики Quotation/MoneyValue,
   контроля лимитов (x-ratelimit-remaining) и x-tracking-id.
"""

import json
import logging
import math
import re
import threading
import time as time_module
import uuid
from datetime import datetime, timezone, timedelta, time as dt_time
from typing import Dict, List, Optional, Tuple, Any

try:
    import requests
    from requests.adapters import HTTPAdapter
except ImportError:
    try:
        from ..http_client import requests, HTTPAdapter
    except ImportError:
        from trading_bot.http_client import requests, HTTPAdapter

try:
    from ..tinkoff_grpc import (
        GRPC_AVAILABLE,
        TinkoffGrpcClient,
        INSTRUMENT_ID_TYPE_TICKER,
        INSTRUMENT_ID_TYPE_FIGI,
        INSTRUMENT_ID_TYPE_UID,
        ORDER_ID_TYPE_EXCHANGE,
        ORDER_ID_TYPE_REQUEST,
        PRICE_TYPE_POINT,
        PRICE_TYPE_CURRENCY,
        detect_order_id_type,
        float_to_quotation_dict,
        quotation_to_float,
    )
except ImportError:
    from tinkoff_grpc import (
        GRPC_AVAILABLE,
        TinkoffGrpcClient,
        INSTRUMENT_ID_TYPE_TICKER,
        INSTRUMENT_ID_TYPE_FIGI,
        INSTRUMENT_ID_TYPE_UID,
        ORDER_ID_TYPE_EXCHANGE,
        ORDER_ID_TYPE_REQUEST,
        PRICE_TYPE_POINT,
        PRICE_TYPE_CURRENCY,
        detect_order_id_type,
        float_to_quotation_dict,
        quotation_to_float,
    )

from .base import (
    BaseExchangeAdapter,
    MSK_TZ,
    OrderSide,
    OrderType,
    OrderStatus,
    OrderResult,
    AccountBalance,
    Position,
    TickerInfo,
    TradingSessionAvailability,
    parse_broker_datetime,
    classify_moex_msk_window,
    classify_market_msk_window,
    is_futures_class_code,
    adjust_price_to_step_decimal,
    adjust_quantity_to_lot,
)

logger = logging.getLogger("TinkoffAdapter")


def float_to_quotation(value: float) -> Dict[str, Any]:
    """Совместимая функция перевода float -> Quotation {'units': str, 'nano': int}."""
    return float_to_quotation_dict(value)


def _calc_price_scale(price_step: float) -> int:
    if not price_step or price_step <= 0:
        return 2
    s = f"{price_step:.8f}".rstrip("0")
    if "." in s:
        return len(s.split(".")[1])
    return 0


KNOWN_LOT_SIZES: Dict[str, int] = {
    "SNGS": 100,
    "SNGSP": 10,
    "SBER": 1,
    "SBERP": 1,
    "GAZP": 10,
    "VTBR": 1,
    "LKOH": 1,
    "ROSN": 1,
    "GMKN": 10,
    "YDEX": 1,
    "YNDX": 1,
    "MOEX": 10,
    "ALRS": 10,
    "NLMK": 10,
    "CHMF": 1,
    "TATN": 1,
    "TATNP": 1,
    "NVTK": 1,
    "MGNT": 1,
    "PLZL": 1,
    "FLOT": 10,
    "MAGN": 10,
    "MTSS": 10,
    "AFLT": 10,
    "IRAO": 100,
    "FEES": 10000,
    "HYDR": 1000,
    "RUAL": 10,
    "SELG": 10,
    "PIKK": 1,
    "OZON": 1,
    "VKCO": 1,
    "T": 1,
    "TCSG": 1,
}


class TinkoffAdapter(BaseExchangeAdapter):
    """
    Унифицированный адаптер Т-Инвестиций (T-Invest API).
    Приоритетно использует нативный бинарный протокол gRPC (invest-public-api.tbank.ru:443)
    с прозрачным переключением на REST-шлюз при отсутствии grpcio или блокировке HTTP/2.
    """

    PRIMARY_REST_URL = "https://invest-public-api.tbank.ru/rest"
    BACKUP_REST_URL = "https://invest-public-api.tinkoff.ru/rest"
    SANDBOX_REST_URL = "https://sandbox-invest-public-api.tbank.ru/rest"
    BASE_URL = PRIMARY_REST_URL

    APP_NAME = "botik.martingale"

    STATUS_MAP = {
        "EXECUTION_REPORT_STATUS_NEW": OrderStatus.NEW,
        "EXECUTION_REPORT_STATUS_PARTIALLYFILL": OrderStatus.PARTIALLY_FILLED,
        "EXECUTION_REPORT_STATUS_FILL": OrderStatus.FILLED,
        "EXECUTION_REPORT_STATUS_CANCELLED": OrderStatus.CANCELLED,
        "EXECUTION_REPORT_STATUS_REJECTED": OrderStatus.REJECTED,
        "EXECUTION_REPORT_STATUS_UNSPECIFIED": OrderStatus.UNKNOWN,
    }

    def __init__(
        self,
        api_token: str,
        account_id: Optional[str] = None,
        workdir: str = ".",
        sandbox: bool = False,
    ):
        self._broker_id = "tinkoff"
        self.api_token = (api_token or "").strip()
        self.account_id = (account_id or "").strip() or None
        self.workdir = workdir
        self.sandbox = sandbox or self.api_token.startswith("t.sandbox")

        self._use_grpc: bool = bool(GRPC_AVAILABLE and self.api_token)
        self._grpc_client: Optional[TinkoffGrpcClient] = (
            TinkoffGrpcClient(
                api_token=self.api_token,
                app_name=self.APP_NAME,
                sandbox=self.sandbox,
            )
            if self._use_grpc
            else None
        )
        self._broker_name = (
            "Т-Банк (T-Invest gRPC API)"
            if self._use_grpc
            else "Т-Банк (T-Invest API v2)"
        )

        self._rest_urls = (
            [self.SANDBOX_REST_URL, self.PRIMARY_REST_URL]
            if self.sandbox
            else [self.PRIMARY_REST_URL, self.BACKUP_REST_URL]
        )
        self._rest_url_idx = 0

        self.session = requests.Session()
        retries = HTTPAdapter(max_retries=3)
        self.session.mount("https://", retries)

        # Кэши идентификаторов инструментов (ticker -> figi, ticker -> uid, uid/figi -> ticker)
        self._figi_cache: Dict[str, str] = {}
        self._uid_cache: Dict[str, str] = {}
        self._id_to_ticker: Dict[str, str] = {}
        self._ticker_info_cache: Dict[str, TickerInfo] = {}
        self._ticker_class_cache: Dict[str, str] = {}
        self._order_id_to_ticker: Dict[str, str] = {}

        # Кэш потоковой цены из TinkoffStreamSubscriber (изолирован по тикерам для общего адаптера)
        self._price_cache_lock = threading.Lock()
        self._cached_stream_prices_by_ticker: Dict[str, Tuple[float, float]] = {}
        self._cached_stream_price: Optional[float] = None
        self._cached_stream_price_time: float = 0.0
        self.stream_subscriber: Optional[Any] = None

        # Потокобезопасный TTL-кэш портфеля и баланса (снижает нагрузку при нескольких роботах на одном счете)
        self._portfolio_cache_lock = threading.Lock()
        self._balance_cache: Optional[AccountBalance] = None
        self._balance_cache_time: float = 0.0
        self._positions_cache: Optional[List[Position]] = None
        self._positions_cache_time: float = 0.0

        self._auth_lock = threading.RLock()
        self._auth_verified: bool = False
        self._auth_fail_count: int = 0
        self._auth_backoff_until: float = 0.0
        self._last_auth_error_log_ts: float = 0.0
        self._suppressed_auth_errors: int = 0
        self._last_grpc_attempt_time: float = 0.0
        self._last_account_recovery_ts: float = 0.0
        self._account_mismatch: bool = False
        self._last_mismatch_recheck_ts: float = 0.0
        self.available_accounts: List[Dict[str, Any]] = []
        self._status_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}
        self._schedule_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}
        self._exchange_cache: Dict[str, str] = {}
        self._weekend_flag_cache: Dict[str, bool] = {}

    GRPC_FAILBACK_INTERVAL = 60.0
    PORTFOLIO_CACHE_TTL = 2.5
    AUTH_BACKOFF_STEPS = (5.0, 15.0, 30.0, 60.0)
    AUTH_ERROR_LOG_INTERVAL = 300.0
    ACCOUNT_MISMATCH_RECHECK_INTERVAL = 30.0

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return self._broker_name

    def get_grpc_client(self) -> Optional[TinkoffGrpcClient]:
        """Возвращает активный gRPC клиент T-Invest API (с авто-восстановлением Failback)."""
        if self._use_grpc and self._grpc_client:
            return self._grpc_client
        if self.probe_or_restore_grpc():
            return self._grpc_client
        return None

    def probe_or_restore_grpc(self, force: bool = False) -> bool:
        """
        Проверяет или восстанавливает ведущий gRPC-канал T-Invest API (Failback).
        Если ранее адаптер временно переключился на REST-шлюз из-за сетевого сбоя,
        пересоздает/сбрасывает канал TinkoffGrpcClient и возвращает режим _use_grpc = True.
        Не сбрасывает канал, если по нему уже активно работает gRPC-стрим котировок/заявок.
        """
        if not GRPC_AVAILABLE or not self.api_token:
            return False

        now = time_module.time()
        if self._use_grpc and self._grpc_client is not None and not force:
            return True

        # Если подписка уже активно получает данные по gRPC на этом клиенте — канал жив, не закрываем его
        sub = getattr(self, "stream_subscriber", None)
        stream_active_on_grpc = bool(
            sub is not None
            and (
                (getattr(sub, "is_connected", False) and getattr(sub, "transport_mode", "") == "grpc")
                or getattr(sub, "orders_stream_connected", False)
                or getattr(sub, "trades_stream_connected", False)
            )
        )
        if stream_active_on_grpc and self._grpc_client is not None:
            self._use_grpc = True
            self._broker_name = "Т-Банк (T-Invest gRPC API)"
            return True

        if not force and (now - self._last_grpc_attempt_time < self.GRPC_FAILBACK_INTERVAL):
            return False

        self._last_grpc_attempt_time = now
        was_fallback = not self._use_grpc and self._auth_verified
        try:
            if self._grpc_client is None:
                self._grpc_client = TinkoffGrpcClient(
                    api_token=self.api_token,
                    app_name=self.APP_NAME,
                    sandbox=self.sandbox,
                )
            else:
                # Сначала пробуем текущий канал без принудительного сброса
                try:
                    data = self._grpc_client.get_accounts(timeout=5.0)
                    probe_accounts = data.get("accounts")
                    if probe_accounts is not None:
                        if probe_accounts:
                            self._match_or_select_account_id(probe_accounts)
                        self._use_grpc = True
                        self._auth_verified = True
                        self._broker_name = "Т-Банк (T-Invest gRPC API)"
                        return True
                except Exception:
                    pass
                self._grpc_client.reset_channel(switch_target=force)

            data = self._grpc_client.get_accounts(timeout=6.0)
            accounts = data.get("accounts", [])
            if accounts is not None:
                if accounts:
                    self._match_or_select_account_id(accounts)
                self._use_grpc = True
                self._auth_verified = True
                self._broker_name = "Т-Банк (T-Invest gRPC API)"
                if was_fallback:
                    logger.info(
                        f"🔄 [Т-Банк gRPC Failback] Ведущий gRPC-канал успешно восстановлен ({self._grpc_client.current_target})!"
                    )
                return True
        except Exception as e:
            logger.debug(f"[Т-Банк gRPC Probe] Канал gRPC пока недоступен: {e}")
            self._use_grpc = False
            self._broker_name = "Т-Банк (T-Invest API v2)"
        return False

    def update_cached_stream_price(self, price: float, ticker: Optional[str] = None):
        """Обновляет мгновенную цену из gRPC/WS потока MarketDataStream (с изоляцией по тикеру)."""
        if not price or price <= 0:
            return
        now = time_module.time()
        val = float(price)
        clean = (ticker or "").strip().upper()
        with self._price_cache_lock:
            self._cached_stream_price_time = now
            if clean:
                self._cached_stream_prices_by_ticker[clean] = (val, now)
                # Если адаптер используется несколькими тикерами, сбрасываем общий скалярный кэш
                if len(self._cached_stream_prices_by_ticker) > 1:
                    self._cached_stream_price = None
                else:
                    self._cached_stream_price = val
            elif not self._cached_stream_prices_by_ticker:
                # Обратная совместимость для одиночных вызовов без указания тикера
                self._cached_stream_price = val

    def get_cached_stream_price(self, ticker: Optional[str] = None, max_age: float = 15.0) -> Optional[float]:
        """Возвращает свежую потоковую цену строго для указанного тикера."""
        now = time_module.time()
        clean = (ticker or "").strip().upper()
        with self._price_cache_lock:
            if clean:
                rec = self._cached_stream_prices_by_ticker.get(clean)
                if rec and rec[0] > 0 and (now - rec[1]) <= max_age:
                    return rec[0]
                if self._cached_stream_prices_by_ticker:
                    return None
            if self._cached_stream_price and self._cached_stream_price > 0 and (now - self._cached_stream_price_time) <= max_age:
                return self._cached_stream_price
        return None

    def invalidate_portfolio_cache(self) -> None:
        """Сбрасывает TTL-кэш баланса и позиций."""
        with self._portfolio_cache_lock:
            self._balance_cache_time = 0.0
            self._positions_cache_time = 0.0

    def _headers(self) -> Dict[str, str]:
        return {
            "Authorization": f"Bearer {self.api_token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "x-app-name": self.APP_NAME,
        }

    def _rest_post(
        self,
        service: str,
        method: str,
        payload: Dict[str, Any],
        timeout: float = 10.0,
    ) -> Tuple[int, Dict[str, Any], str]:
        """Выполняет POST-запрос к REST-шлюзу T-Invest API с автоматическим переключением домена."""
        last_status = 0
        last_text = ""
        for attempt in range(len(self._rest_urls)):
            base_url = self._rest_urls[(self._rest_url_idx + attempt) % len(self._rest_urls)]
            url = f"{base_url}/tinkoff.public.invest.api.contract.v1.{service}/{method}"
            try:
                resp = self.session.post(url, json=payload, headers=self._headers(), timeout=timeout)
                last_status = resp.status_code
                last_text = resp.text or ""
                if resp.status_code == 200:
                    if attempt > 0:
                        self._rest_url_idx = (self._rest_url_idx + attempt) % len(self._rest_urls)
                    return 200, resp.json(), ""
                if resp.status_code in (400, 401, 403, 404, 429):
                    try:
                        err_json = resp.json()
                        msg = err_json.get("message") or err_json.get("description") or last_text[:200]
                    except Exception:
                        msg = last_text[:200]
                    return resp.status_code, {}, msg
            except Exception as e:
                last_text = str(e)
                continue
        return last_status or 500, {}, last_text[:200]

    def _reset_auth_backoff(self) -> None:
        if self._auth_fail_count > 0:
            suppressed = self._suppressed_auth_errors
            extra = f" (после {self._auth_fail_count} неудач, подавлено {suppressed} повторных сообщений)" if suppressed > 0 else ""
            logger.info(f"🟢 [Т-Банк Adapter] Связь с API авторизации восстановлена{extra}.")
        self._auth_fail_count = 0
        self._auth_backoff_until = 0.0
        self._last_auth_error_log_ts = 0.0
        self._suppressed_auth_errors = 0

    def _record_auth_failure(self, err_detail: str) -> None:
        now = time_module.time()
        self._auth_fail_count += 1
        step_idx = min(self._auth_fail_count - 1, len(self.AUTH_BACKOFF_STEPS) - 1)
        backoff_sec = self.AUTH_BACKOFF_STEPS[step_idx]
        self._auth_backoff_until = now + backoff_sec

        should_log = (
            self._auth_fail_count == 1
            or (now - self._last_auth_error_log_ts) >= self.AUTH_ERROR_LOG_INTERVAL
        )
        if should_log:
            suppressed = self._suppressed_auth_errors
            self._suppressed_auth_errors = 0
            self._last_auth_error_log_ts = now
            supp_txt = f" (подавлено {suppressed} повторных ошибок)" if suppressed > 0 else ""
            logger.error(f"[Т-Банк Adapter] {err_detail}{supp_txt}. Повтор через {int(backoff_sec)}с...")
        else:
            self._suppressed_auth_errors += 1
            logger.debug(
                f"[Т-Банк Adapter] Повторная ошибка авторизации (#{self._auth_fail_count}, пауза {int(backoff_sec)}с): {err_detail}"
            )

    def get_auth_backoff_remaining(self) -> float:
        rem = float(self._auth_backoff_until) - time_module.time()
        return max(0.0, rem)

    @staticmethod
    def _rank_account(acc: Dict[str, Any]) -> Tuple[int, int, int]:
        status = acc.get("status")
        status_str = str(status or "").upper()
        is_open = (status == 2) or (status_str in ("2", "ACCOUNT_STATUS_OPEN", "OPEN"))

        access = acc.get("accessLevel") if "accessLevel" in acc else acc.get("access_level")
        access_str = str(access or "").upper()
        is_full = (access == 1) or (access_str in ("1", "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS", "FULL_ACCESS"))

        acc_type = acc.get("type")
        type_str = str(acc_type or "").upper()
        if acc_type == 1 or type_str in ("1", "ACCOUNT_TYPE_TINKOFF"):
            type_rank = 0
        elif acc_type == 2 or type_str in ("2", "ACCOUNT_TYPE_TINKOFF_IIS"):
            type_rank = 1
        else:
            type_rank = 2

        return (0 if is_open else 1, 0 if is_full else 1, type_rank)

    @classmethod
    def _select_preferred_account(cls, accounts: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        valid = [a for a in accounts if isinstance(a, dict) and str(a.get("id") or "").strip()]
        if not valid:
            return None
        return min(valid, key=cls._rank_account)

    def _match_or_select_account_id(self, accounts: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        """
        Валидирует self.account_id против списка реальных счетов GetAccounts:
        1) точное совпадение по id;
        2) совпадение по имени счёта (без учёта регистра);
        3) если указан несуществующий/чужой счёт (например, метка счёта БКС «фьюч») —
           автоматически выбирает рабочий счёт этого токена с предупреждением в лог.
        """
        self.available_accounts = [dict(a) for a in accounts if isinstance(a, dict)]
        valid = [a for a in self.available_accounts if str(a.get("id") or "").strip()]
        if not valid:
            return None
        # Сбрасываем флаг при каждой проверке: если права токена исправили, торговля возобновится
        self._account_mismatch = False

        requested = str(self.account_id or "").strip()
        if requested:
            for acc in valid:
                acc_id = str(acc.get("id") or "").strip()
                if acc_id == requested:
                    self.account_id = acc_id
                    return acc

            req_low = requested.lower()
            for acc in valid:
                acc_name = str(acc.get("name") or "").strip()
                if acc_name and acc_name.lower() == req_low:
                    resolved_id = str(acc.get("id") or "").strip()
                    logger.info(
                        f"ℹ️ [Т-Банк Adapter] Счёт '{requested}' сопоставлен по названию с ID {resolved_id} ({acc_name})."
                    )
                    self.account_id = resolved_id
                    return acc

            avail_desc = ", ".join(
                f"{str(a.get('id') or '').strip()} ({a.get('name', 'Основной')})"
                for a in valid[:5]
            )
            # Явно заданный НОМЕР счёта Т-Банка (или UUID песочницы), которого нет у токена
            # (нет доступа, счёт закрыт, временный сбой GetAccounts), — не повод торговать на
            # ДРУГОМ счёте пользователя (основной, ИИС): заявки уйдут не туда, где выделен капитал.
            # Переключаемся только с «метки» (например, название счёта БКС «фьюч»).
            if self._looks_like_tinkoff_account_id(requested):
                logger.error(
                    f"⛔ [Т-Банк Adapter] Счёт {requested} не найден среди счетов этого токена Т-Банка "
                    f"(доступно: {avail_desc}). Торговля остановлена: робот не будет переключаться на другой "
                    f"счёт сам. Проверьте номер счёта в настройках робота и права токена."
                )
                self.account_id = requested
                self._account_mismatch = True
                self._last_mismatch_recheck_ts = time_module.time()
                return None

            fallback = self._select_preferred_account(valid) or valid[0]
            fallback_id = str(fallback.get("id") or "").strip()
            logger.warning(
                f"⚠️ [Т-Банк Adapter] Заданный счёт '{requested}' не найден среди счетов этого токена Т-Банка "
                f"(доступно: {avail_desc}). Автоматически выбран счёт {fallback_id} ({fallback.get('name', 'Основной')})."
            )
            self.account_id = fallback_id
            return fallback

        preferred = self._select_preferred_account(valid) or valid[0]
        self.account_id = str(preferred.get("id") or "").strip()
        return preferred

    _SANDBOX_UUID_RE = re.compile(
        r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
    )

    @classmethod
    def _looks_like_tinkoff_account_id(cls, value: Any) -> bool:
        """Номер счёта Т-Инвестиций — строка из цифр (обычно 10) либо UUID песочницы. Метка вида «фьюч» — не номер."""
        v = str(value or "").strip()
        if not v:
            return False
        if v.isdigit() and len(v) >= 6:
            return True
        return bool(cls._SANDBOX_UUID_RE.match(v))

    @staticmethod
    def _is_account_not_found_error(err: Any) -> bool:
        txt = str(err or "").lower()
        return ("50004" in txt) or ("account not found" in txt) or ("account_not_found" in txt)

    def _handle_account_not_found(self, failed_account_id: Optional[str] = None) -> bool:
        """Пытается автоматически перевыбрать реальный счёт через GetAccounts при ошибке [50004] Account not found."""
        with self._auth_lock:
            now = time_module.time()
            current_id = str(self.account_id or "").strip()
            failed_id = str(failed_account_id or current_id).strip()
            if current_id == failed_id and (now - self._last_account_recovery_ts) < 10.0:
                return False
            self._last_account_recovery_ts = now
            if self._looks_like_tinkoff_account_id(failed_id):
                logger.error(
                    f"⛔ [Т-Банк Adapter] Ошибка [50004] Account not found для счёта {failed_id}. "
                    f"Автопереключение на другой счёт отключено для явно заданного номера счёта — "
                    f"проверьте номер счёта и права токена."
                )
                self._account_mismatch = True
                self._last_mismatch_recheck_ts = now
                return False
            logger.warning(
                f"⚠️ [Т-Банк Adapter] Ошибка [50004] Account not found для счёта '{failed_id}'. "
                f"Перезапрашиваем список счетов (GetAccounts) для автокоррекции..."
            )
            self._auth_verified = False
            self.account_id = None
            ok = self.authenticate()
            return bool(ok and self.account_id and str(self.account_id).strip() != failed_id)

    def authenticate(self) -> bool:
        if not self.api_token:
            return False
        with self._auth_lock:
            now = time_module.time()
            if self._auth_verified and self.account_id:
                if self._account_mismatch:
                    # Периодически перепроверяем GetAccounts, чтобы при исправлении прав токена
                    # или завершении временного сбоя торговля восстановилась без перезапуска робота
                    if (now - self._last_mismatch_recheck_ts) < self.ACCOUNT_MISMATCH_RECHECK_INTERVAL:
                        return True
                    self._last_mismatch_recheck_ts = now
                else:
                    if not self._use_grpc and GRPC_AVAILABLE:
                        self.probe_or_restore_grpc(force=False)
                    return True

            if self._auth_fail_count > 0 and now < self._auth_backoff_until:
                return False

            # 1. Приоритет: нативный ведущий gRPC (invest-public-api.tbank.ru:443)
            if GRPC_AVAILABLE and self._grpc_client:
                try:
                    self._last_grpc_attempt_time = now
                    data = self._grpc_client.get_accounts(timeout=10.0)
                    accounts = data.get("accounts", [])
                    if accounts:
                        selected = self._match_or_select_account_id(accounts) or {
                            "name": "НЕ НАЙДЕН у этого токена — торговля остановлена"
                        }
                        self._use_grpc = True
                        self._auth_verified = True
                        self._broker_name = "Т-Банк (T-Invest gRPC API)"
                        self._reset_auth_backoff()
                        logger.info(
                            f"🔑 [Т-Банк gRPC] Авторизация по HTTP/2 успешна ({self._grpc_client.current_target}). "
                            f"Счёт: {self.account_id} ({selected.get('name', 'Основной')})"
                        )
                        return True
                except Exception as grpc_err:
                    if self._auth_fail_count == 0 or (now - self._last_auth_error_log_ts) >= self.AUTH_ERROR_LOG_INTERVAL:
                        logger.warning(f"⚠️ [Т-Банк gRPC] Переключение на временный REST-шлюз после ошибки gRPC: {grpc_err}")
                    self._use_grpc = False
                    self._broker_name = "Т-Банк (T-Invest API v2)"

            # 2. Резерв: официальный REST-шлюз (invest-public-api.tbank.ru/rest)
            try:
                service = "SandboxService" if self.sandbox else "UsersService"
                status_code, data, err_msg = self._rest_post(service, "GetAccounts", {}, timeout=10.0)
                if status_code == 200:
                    accounts = data.get("accounts", [])
                    if accounts:
                        selected = self._match_or_select_account_id(accounts) or {
                            "name": "НЕ НАЙДЕН у этого токена — торговля остановлена"
                        }
                        self._auth_verified = True
                        self._reset_auth_backoff()
                        logger.info(
                            f"🔑 [Т-Банк Adapter] Авторизация успешна. Выбран счёт: {self.account_id} ({selected.get('name', 'Основной')})"
                        )
                        return True
                    elif self.account_id:
                        if self._looks_like_tinkoff_account_id(self.account_id):
                            logger.error(
                                f"⛔ [Т-Банк Adapter] GetAccounts вернул пустой список счетов — счёт {self.account_id} "
                                f"не подтверждён. Торговля остановлена до восстановления списка счетов."
                            )
                            self._account_mismatch = True
                            self._last_mismatch_recheck_ts = now
                        self._auth_verified = True
                        self._reset_auth_backoff()
                        return True
                    self._record_auth_failure("Ошибка авторизации: API вернул пустой список счетов")
                else:
                    self._record_auth_failure(f"Ошибка авторизации (HTTP {status_code}): {err_msg}")
            except Exception as e:
                self._record_auth_failure(f"Ошибка авторизации: {e}")

            return bool(self.account_id and self._auth_verified)

    def _resolve_class_code(self, ticker: str, class_code: Optional[str] = None) -> str:
        clean = (ticker or "").strip().upper()
        if class_code and str(class_code).strip():
            cc = str(class_code).strip().upper()
            return "SPBFUT" if is_futures_class_code(cc) else cc
        if clean in self._ticker_class_cache:
            return self._ticker_class_cache[clean]
        cached = self._ticker_info_cache.get(clean)
        if cached and getattr(cached, "class_code", None):
            return str(cached.class_code).strip().upper()
        return "TQBR"

    @staticmethod
    def _load_moex_futures_spec(clean_ticker: str, force_refresh: bool = False) -> Optional[Dict[str, Any]]:
        try:
            from ..utils import get_futures_spec_moex
        except ImportError:
            try:
                from utils import get_futures_spec_moex
            except ImportError:
                return None
        try:
            return get_futures_spec_moex(clean_ticker, force_refresh=force_refresh)
        except Exception:
            return None

    def _fetch_future_by(
        self,
        id_type: Any,
        class_code: str,
        instrument_id: str,
    ) -> Optional[Dict[str, Any]]:
        """Запрашивает расширенную спецификацию фьючерса через InstrumentsService/FutureBy."""
        try:
            if self._use_grpc and self._grpc_client:
                res = self._grpc_client.get_future_by(
                    id_type=id_type,
                    class_code=class_code,
                    instrument_id=instrument_id,
                    timeout=6.0,
                )
                return res.get("instrument") if isinstance(res, dict) else None
            else:
                id_type_str = (
                    "INSTRUMENT_ID_TYPE_UID"
                    if id_type in (INSTRUMENT_ID_TYPE_UID, "INSTRUMENT_ID_TYPE_UID")
                    else (
                        "INSTRUMENT_ID_TYPE_FIGI"
                        if id_type in (INSTRUMENT_ID_TYPE_FIGI, "INSTRUMENT_ID_TYPE_FIGI")
                        else "INSTRUMENT_ID_TYPE_TICKER"
                    )
                )
                payload = {
                    "idType": id_type_str,
                    "classCode": class_code or "SPBFUT",
                    "id": instrument_id,
                }
                sc, data, _ = self._rest_post("InstrumentsService", "FutureBy", payload, timeout=6.0)
                if sc == 200 and isinstance(data, dict):
                    return data.get("instrument")
        except Exception as e:
            logger.debug(f"[Т-Банк Adapter] Ошибка FutureBy({instrument_id}, {class_code}): {e}")
        return None

    def _fetch_futures_margin(self, instrument_id: str) -> Optional[Dict[str, Any]]:
        """Запрашивает актуальное ГО и стоимость шага фьючерса через InstrumentsService/GetFuturesMargin."""
        iid = str(instrument_id or "").strip()
        if not iid:
            return None
        try:
            if self._use_grpc and self._grpc_client:
                res = self._grpc_client.get_futures_margin(iid, timeout=6.0)
                return res if isinstance(res, dict) else None
            else:
                payload = {"instrumentId": iid}
                sc, data, _ = self._rest_post("InstrumentsService", "GetFuturesMargin", payload, timeout=6.0)
                if sc == 200 and isinstance(data, dict):
                    return data
        except Exception as e:
            logger.debug(f"[Т-Банк Adapter] Ошибка GetFuturesMargin({iid}): {e}")
        return None

    def get_futures_margin(self, ticker: str, class_code: Optional[str] = "SPBFUT") -> Optional[Dict[str, float]]:
        """Возвращает актуальные ГО (buy/sell), шаг цены и стоимость шага по фьючерсу от брокера Т-Банк."""
        clean = (ticker or "").strip().upper()
        if not clean:
            return None
        iid = self._uid_cache.get(clean) or self._figi_cache.get(clean) or self.resolve_instrument_id(clean, class_code=class_code)
        if not iid:
            return None
        raw = self._fetch_futures_margin(iid)
        if not raw:
            return None
        mb = quotation_to_float(raw.get("initialMarginOnBuy"))
        ms = quotation_to_float(raw.get("initialMarginOnSell"))
        mpi = quotation_to_float(raw.get("minPriceIncrement"))
        mpia = quotation_to_float(raw.get("minPriceIncrementAmount"))
        cached = self._ticker_info_cache.get(clean)
        if cached is not None:
            if mb > 0:
                cached.initial_margin_buy = mb
            if ms > 0:
                cached.initial_margin_sell = ms
            if mpia > 0:
                cached.step_price = mpia
            if mpi > 0:
                cached.price_step = mpi
                cached.price_scale = _calc_price_scale(mpi)
        return {
            "initial_margin_buy": mb,
            "initial_margin_sell": ms,
            "price_step": mpi,
            "step_price": mpia,
        }

    def get_risk_rates(self, instrument_ids: List[str]) -> List[Dict[str, Any]]:
        """Запрашивает клиентские ставки риска (КНУР/КСУР/КПУР/КОУР) через InstrumentsService/GetRiskRates."""
        clean_ids = [str(x or "").strip() for x in (instrument_ids or []) if str(x or "").strip()]
        if not clean_ids:
            return []
        try:
            if self._use_grpc and self._grpc_client:
                res = self._grpc_client.get_risk_rates(clean_ids, timeout=6.0)
                return list(res.get("instrumentRiskRates") or []) if isinstance(res, dict) else []
            sc, data, _ = self._rest_post(
                "InstrumentsService",
                "GetRiskRates",
                {"instrumentId": clean_ids},
                timeout=6.0,
            )
            if sc == 200 and isinstance(data, dict):
                return list(data.get("instrumentRiskRates") or [])
        except Exception as e:
            logger.debug(f"[Т-Банк Adapter] Ошибка GetRiskRates({clean_ids[:3]}): {e}")
        return []

    def get_asset_fundamentals(self, asset_uids: List[str]) -> List[Dict[str, Any]]:
        """Запрашивает фундаментальные показатели активов по asset_uid через InstrumentsService/GetAssetFundamentals."""
        clean_ids = [str(x or "").strip() for x in (asset_uids or []) if str(x or "").strip()][:100]
        if not clean_ids:
            return []
        try:
            if self._use_grpc and self._grpc_client:
                res = self._grpc_client.get_asset_fundamentals(clean_ids, timeout=8.0)
                return list(res.get("fundamentals") or []) if isinstance(res, dict) else []
            sc, data, _ = self._rest_post(
                "InstrumentsService",
                "GetAssetFundamentals",
                {"assets": clean_ids},
                timeout=8.0,
            )
            if sc == 200 and isinstance(data, dict):
                return list(data.get("fundamentals") or [])
        except Exception as e:
            logger.debug(f"[Т-Банк Adapter] Ошибка GetAssetFundamentals({clean_ids[:3]}): {e}")
        return []

    def _cache_instrument_details(
        self,
        clean_ticker: str,
        inst: Dict[str, Any],
        force_refresh: bool = False,
    ) -> Tuple[Optional[str], Optional[str]]:
        """Сохраняет figi, uid и спецификацию инструмента (включая ГО, step_price и экспирацию для фьючерсов) в кэш."""
        figi = str(inst.get("figi") or "").strip()
        uid = str(inst.get("uid") or inst.get("instrumentUid") or "").strip()
        raw_cc = str(inst.get("classCode") or "").strip().upper()
        inst_type = str(inst.get("instrumentType") or "").strip().lower()
        is_fut = is_futures_class_code(raw_cc) or inst_type in ("futures", "future")
        class_code = ("SPBFUT" if (not raw_cc or is_futures_class_code(raw_cc)) else raw_cc) if is_fut else (raw_cc or "TQBR")
        lot = 1 if is_fut else int(inst.get("lot") or KNOWN_LOT_SIZES.get(clean_ticker, 1) or 1)
        min_inc = quotation_to_float(inst.get("minPriceIncrement")) or 0.01
        can_short = bool(inst.get("shortEnabledFlag", True))
        name = str(inst.get("name") or clean_ticker)

        step_price: Optional[float] = None
        margin_buy: Optional[float] = None
        margin_sell: Optional[float] = None
        expiration_date: Optional[str] = None
        basic_asset: Optional[str] = None

        if is_fut:
            sp_val = quotation_to_float(inst.get("minPriceIncrementAmount"))
            if sp_val > 0:
                step_price = sp_val
            mb_val = quotation_to_float(inst.get("initialMarginOnBuy"))
            if mb_val > 0:
                margin_buy = mb_val
            ms_val = quotation_to_float(inst.get("initialMarginOnSell"))
            if ms_val > 0:
                margin_sell = ms_val
            raw_exp = str(inst.get("expirationDate") or "").strip()
            if raw_exp:
                expiration_date = raw_exp[:10]
            raw_ba = str(inst.get("basicAsset") or "").strip().upper()
            if raw_ba:
                basic_asset = raw_ba

            # Актуализируем брокерское ГО и стоимость шага через официальный InstrumentsService/GetFuturesMargin.
            # Это гарантирует точное ГО Т-Банка даже для вечных фьючерсов (GLDRUBF/CNYRUBF) и при изменении ГО после клиринга.
            margin_iid = uid or figi
            if margin_iid and (force_refresh or margin_buy is None or margin_sell is None or step_price is None):
                fm = self._fetch_futures_margin(margin_iid)
                if fm:
                    fm_buy = quotation_to_float(fm.get("initialMarginOnBuy"))
                    fm_sell = quotation_to_float(fm.get("initialMarginOnSell"))
                    fm_step = quotation_to_float(fm.get("minPriceIncrement"))
                    fm_step_price = quotation_to_float(fm.get("minPriceIncrementAmount"))
                    if fm_buy > 0:
                        margin_buy = fm_buy
                    if fm_sell > 0:
                        margin_sell = fm_sell
                    if fm_step_price > 0:
                        step_price = fm_step_price
                    if fm_step > 0:
                        min_inc = fm_step

            # Если каких-то биржевых констант контракта нет (шаг цены, стоимость шага, экспирация), добираем с MOEX ISS.
            # ГО (initial_margin) берётся СТРОГО от брокера (GetFuturesMargin / FutureBy) без подстановки MOEX ISS.
            if not step_price or not expiration_date:
                moex_fut = self._load_moex_futures_spec(clean_ticker, force_refresh=force_refresh)
                if moex_fut:
                    if not step_price and float(moex_fut.get("step_price") or 0) > 0:
                        step_price = float(moex_fut["step_price"])
                    if not expiration_date and moex_fut.get("expiration_date"):
                        expiration_date = str(moex_fut["expiration_date"])[:10]
                    if not basic_asset and moex_fut.get("basic_asset"):
                        basic_asset = str(moex_fut["basic_asset"]).upper()
                    if min_inc == 0.01 and float(moex_fut.get("price_step") or 0) > 0:
                        min_inc = float(moex_fut["price_step"])

        scale = _calc_price_scale(min_inc)

        if figi:
            self._figi_cache[clean_ticker] = figi
            self._id_to_ticker[figi] = clean_ticker
        if uid:
            self._uid_cache[clean_ticker] = uid
            self._id_to_ticker[uid] = clean_ticker
        self._ticker_class_cache[clean_ticker] = class_code

        exchange_val = str(inst.get("exchange") or "").strip().upper()
        if exchange_val:
            self._exchange_cache[clean_ticker] = exchange_val
        if "weekendFlag" in inst:
            self._weekend_flag_cache[clean_ticker] = bool(inst.get("weekendFlag", False))

        self._ticker_info_cache[clean_ticker] = TickerInfo(
            ticker=clean_ticker,
            lot_size=lot,
            price_step=min_inc,
            price_scale=scale,
            can_short=can_short,
            class_code=class_code,
            name=name,
            step_price=step_price,
            initial_margin_buy=margin_buy,
            initial_margin_sell=margin_sell,
            expiration_date=expiration_date,
            basic_asset=basic_asset,
        )
        return (uid or figi or None), (figi or uid or None)

    def resolve_instrument_id(
        self,
        ticker: str,
        class_code: Optional[str] = None,
        force_refresh: bool = False,
    ) -> Optional[str]:
        """
        Возвращает актуальный instrument_id (предпочтительно UID, иначе FIGI) для методов T-Invest API v1.
        Приоритет 1: FutureBy (для SPBFUT) / GetInstrumentBy (для TQBR/TQTF).
        Приоритет 2: FindInstrument (поиск по строке тикера среди TQBR / TQTF / SPBFUT).
        """
        clean = (ticker or "").strip().upper()
        if not clean:
            return None

        hint_fut = is_futures_class_code(class_code) if class_code else None
        cached_cc = self._ticker_class_cache.get(clean)
        cache_matches = (hint_fut is None) or (cached_cc is not None and is_futures_class_code(cached_cc) == hint_fut)

        if not force_refresh and cache_matches:
            if clean in self._uid_cache:
                return self._uid_cache[clean]
            if clean in self._figi_cache:
                return self._figi_cache[clean]

        boards = ("SPBFUT", "TQBR", "TQTF") if hint_fut else ("TQBR", "TQTF", "SPBFUT")

        # 1. Точный запрос InstrumentsService/FutureBy (для SPBFUT) и GetInstrumentBy
        for board in boards:
            try:
                inst: Optional[Dict[str, Any]] = None
                if board == "SPBFUT":
                    fut_inst = self._fetch_future_by(INSTRUMENT_ID_TYPE_TICKER, board, clean)
                    if fut_inst and (fut_inst.get("uid") or fut_inst.get("figi")):
                        inst = fut_inst

                if inst is None:
                    if self._use_grpc and self._grpc_client:
                        data = self._grpc_client.get_instrument_by(
                            id_type=INSTRUMENT_ID_TYPE_TICKER,
                            class_code=board,
                            instrument_id=clean,
                            timeout=6.0,
                        )
                        cand = data.get("instrument")
                        if cand and (cand.get("uid") or cand.get("figi")):
                            inst = dict(cand)
                    else:
                        payload = {
                            "idType": "INSTRUMENT_ID_TYPE_TICKER",
                            "classCode": board,
                            "id": clean,
                        }
                        sc, data, _ = self._rest_post("InstrumentsService", "GetInstrumentBy", payload, timeout=6.0)
                        if sc == 200 and data.get("instrument"):
                            inst = dict(data["instrument"])

                if inst and (inst.get("uid") or inst.get("figi")):
                    if (
                        (board == "SPBFUT" or is_futures_class_code(inst.get("classCode")))
                        and quotation_to_float(inst.get("initialMarginOnBuy")) <= 0
                    ):
                        fut_extra = None
                        if inst.get("uid"):
                            fut_extra = self._fetch_future_by(INSTRUMENT_ID_TYPE_UID, "", str(inst["uid"]))
                        if not fut_extra:
                            fut_extra = self._fetch_future_by(INSTRUMENT_ID_TYPE_TICKER, "SPBFUT", clean)
                        if fut_extra:
                            for k, v in fut_extra.items():
                                if isinstance(v, dict) and ("units" in v or "nano" in v):
                                    if quotation_to_float(v) > 0:
                                        inst[k] = v
                                elif v not in (None, "", 0):
                                    inst[k] = v
                    iid, _ = self._cache_instrument_details(clean, inst, force_refresh=force_refresh)
                    if iid:
                        return iid
            except Exception:
                continue

        # 2. Резервный поиск через InstrumentsService/FindInstrument
        try:
            if self._use_grpc and self._grpc_client:
                data = self._grpc_client.find_instrument(clean, timeout=8.0)
                instruments = data.get("instruments", [])
            else:
                sc, data, _ = self._rest_post(
                    "InstrumentsService",
                    "FindInstrument",
                    {"query": clean},
                    timeout=8.0,
                )
                instruments = data.get("instruments", []) if sc == 200 else []

            matched_list = [
                i for i in instruments
                if str(i.get("ticker") or "").strip().upper() == clean
                and str(i.get("classCode") or "").strip().upper() in ("TQBR", "TQTF", "SPBFUT", "")
            ]
            if hint_fut is True:
                matched_list.sort(key=lambda x: 0 if is_futures_class_code(x.get("classCode")) else 1)
            elif hint_fut is False:
                matched_list.sort(key=lambda x: 1 if is_futures_class_code(x.get("classCode")) else 0)

            for inst in matched_list:
                inst_copy = dict(inst)
                if is_futures_class_code(inst_copy.get("classCode")) or str(inst_copy.get("instrumentType") or "").lower() == "futures":
                    fut_extra = None
                    if inst_copy.get("uid"):
                        fut_extra = self._fetch_future_by(INSTRUMENT_ID_TYPE_UID, "", str(inst_copy["uid"]))
                    if not fut_extra:
                        fut_extra = self._fetch_future_by(INSTRUMENT_ID_TYPE_TICKER, "SPBFUT", clean)
                    if fut_extra:
                        for k, v in fut_extra.items():
                            if isinstance(v, dict) and ("units" in v or "nano" in v):
                                if quotation_to_float(v) > 0:
                                    inst_copy[k] = v
                            elif v not in (None, "", 0):
                                inst_copy[k] = v
                iid, _ = self._cache_instrument_details(clean, inst_copy, force_refresh=force_refresh)
                if iid:
                    return iid
        except Exception as e:
            logger.error(f"[Т-Банк Adapter] Ошибка разрешения instrument_id/FIGI для {clean}: {e}")

        return None

    def _resolve_figi(self, ticker: str) -> Optional[str]:
        """Совместимый метод разрешения идентификатора инструмента (возвращает FIGI или UID)."""
        clean = (ticker or "").strip().upper()
        if clean in self._figi_cache:
            return self._figi_cache[clean]
        iid = self.resolve_instrument_id(clean)
        return self._figi_cache.get(clean) or iid

    def get_balance(self, force_refresh: bool = False, _retry_account: bool = True) -> Optional[AccountBalance]:
        if not force_refresh:
            with self._portfolio_cache_lock:
                if (
                    self._balance_cache is not None
                    and (time_module.time() - self._balance_cache_time) < self.PORTFOLIO_CACHE_TTL
                ):
                    return self._balance_cache

        if not self.authenticate() or not self.account_id or self._account_mismatch:
            return None
        used_account_id = self.account_id
        try:
            if self._use_grpc and self._grpc_client:
                data = self._grpc_client.get_positions(used_account_id, timeout=10.0)
            else:
                service = "SandboxService" if self.sandbox else "OperationsService"
                method = "GetSandboxPositions" if self.sandbox else "GetPositions"
                sc, data, err_msg = self._rest_post(service, method, {"accountId": used_account_id}, timeout=10.0)
                if sc != 200:
                    if _retry_account and self._is_account_not_found_error(err_msg) and self._handle_account_not_found(used_account_id):
                        return self.get_balance(force_refresh=True, _retry_account=False)
                    return None

            money = data.get("money", [])
            rub_val = 0.0
            blocked_val = 0.0
            for m in money:
                if str(m.get("currency", "")).upper() == "RUB":
                    rub_val += quotation_to_float(m)

            blocked = data.get("blocked", [])
            for b in blocked:
                if str(b.get("currency", "")).upper() == "RUB":
                    blocked_val += quotation_to_float(b)

            avail_val = max(0.0, rub_val - blocked_val)
            bal = AccountBalance(
                currency="RUB",
                available=avail_val,
                blocked=blocked_val,
                total=rub_val,
                settle_terms={"T0": avail_val, "T1": rub_val, "T365": avail_val},
                broker=self._broker_id,
            )
            with self._portfolio_cache_lock:
                self._balance_cache = bal
                self._balance_cache_time = time_module.time()
            return bal
        except Exception as e:
            if _retry_account and self._is_account_not_found_error(e) and self._handle_account_not_found(used_account_id):
                return self.get_balance(force_refresh=True, _retry_account=False)
            logger.error(f"[Т-Банк Adapter] Ошибка получения баланса: {e}")
        return None

    def _remember_order_ticker(
        self,
        order_id: Optional[str],
        client_order_id: Optional[str],
        ticker: str,
    ) -> None:
        clean = (ticker or "").strip().upper()
        if not clean:
            return
        if len(self._order_id_to_ticker) > 2000:
            # Сбрасываем старую половину кэша, чтобы не накапливать память
            keys_to_drop = list(self._order_id_to_ticker.keys())[:1000]
            for k in keys_to_drop:
                self._order_id_to_ticker.pop(k, None)
        if order_id:
            self._order_id_to_ticker[str(order_id).strip()] = clean
        if client_order_id:
            self._order_id_to_ticker[str(client_order_id).strip()] = clean

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[Optional[float], Optional[float]]:
        clean = (ticker or "").strip().upper()
        # Предварительно резолвим тикер, чтобы сопоставить figi/uid в портфеле с тикером
        self.resolve_instrument_id(clean)
        positions = self.get_positions(force_refresh=force_refresh)
        # КРИТИЧЕСКАЯ ЗАЩИТА: при ошибке API (gRPC INTERNAL 70001 / DEADLINE_EXCEEDED / REST != 200)
        # возвращаем (None, None), а НЕ (0.0, 0.0), чтобы Position Guard не сбрасывал открытую позицию!
        if positions is None:
            return None, None
        for p in positions:
            if p.ticker.upper() == clean:
                return p.quantity, p.average_price
        return 0.0, 0.0

    def get_positions(self, force_refresh: bool = False, _retry_account: bool = True) -> Optional[List[Position]]:
        if not force_refresh:
            with self._portfolio_cache_lock:
                if (
                    self._positions_cache is not None
                    and (time_module.time() - self._positions_cache_time) < self.PORTFOLIO_CACHE_TTL
                ):
                    return list(self._positions_cache)

        if not self.authenticate() or not self.account_id or self._account_mismatch:
            return None
        used_account_id = self.account_id
        try:
            if self._use_grpc and self._grpc_client:
                data = self._grpc_client.get_portfolio(used_account_id, timeout=10.0)
            else:
                service = "SandboxService" if self.sandbox else "OperationsService"
                method = "GetSandboxPortfolio" if self.sandbox else "GetPortfolio"
                sc, data, err_msg = self._rest_post(service, method, {"accountId": used_account_id}, timeout=10.0)
                if sc != 200 or not isinstance(data, dict):
                    if _retry_account and self._is_account_not_found_error(err_msg) and self._handle_account_not_found(used_account_id):
                        return self.get_positions(force_refresh=True, _retry_account=False)
                    return None

            positions: List[Position] = []
            for pos in data.get("positions", []):
                qty = quotation_to_float(pos.get("quantity"))
                avg_raw = pos.get("averagePositionPrice")
                cur_raw = pos.get("currentPrice")
                avg_p = quotation_to_float(avg_raw)
                cur_p = quotation_to_float(cur_raw)
                exp_yield = quotation_to_float(pos.get("expectedYield"))
                if exp_yield == 0.0 and pos.get("varMargin"):
                    exp_yield = quotation_to_float(pos.get("varMargin"))

                # В современном API поле ticker приходит напрямую в PortfolioPosition (поле 32),
                # иначе определяем по кэшу instrumentUid / figi
                ticker_name = str(pos.get("ticker") or "").strip().upper()
                figi = str(pos.get("figi") or "").strip()
                uid = str(pos.get("instrumentUid") or "").strip()
                raw_cc = str(pos.get("classCode") or "").strip().upper()
                inst_type = str(pos.get("instrumentType") or "").strip().lower()
                is_fut = is_futures_class_code(raw_cc) or inst_type in ("futures", "future")
                pos_cc = "SPBFUT" if is_fut else (raw_cc or "TQBR")

                if not ticker_name:
                    ticker_name = (
                        self._id_to_ticker.get(uid)
                        or self._id_to_ticker.get(figi)
                        or figi
                        or uid
                    )
                if ticker_name and is_fut:
                    self._ticker_class_cache[ticker_name] = "SPBFUT"
                    # Для фьючерсов в GetPortfolio averagePositionPrice приходит в валюте (рублях),
                    # а цена в пунктах котировки — в averagePositionPricePt (поле 7).
                    avg_pt = quotation_to_float(pos.get("averagePositionPricePt"))
                    cached_info = self._ticker_info_cache.get(ticker_name)
                    mult = self._get_futures_point_multiplier(cached_info)
                    if avg_pt > 0:
                        avg_p = avg_pt
                    elif avg_p > 0 and abs(mult - 1.0) > 1e-6:
                        avg_curr = str(avg_raw.get("currency") or "").strip().lower() if isinstance(avg_raw, dict) else ""
                        if avg_curr and avg_curr not in ("pt", "pts", "point", "points"):
                            avg_p = avg_p / mult
                    if cur_p > 0 and abs(mult - 1.0) > 1e-6:
                        cur_curr = str(cur_raw.get("currency") or "").strip().lower() if isinstance(cur_raw, dict) else ""
                        if cur_curr and cur_curr not in ("pt", "pts", "point", "points"):
                            cur_p = cur_p / mult

                positions.append(
                    Position(
                        ticker=ticker_name,
                        quantity=qty,
                        average_price=avg_p,
                        current_price=cur_p,
                        unrealized_pnl=exp_yield,
                        currency="RUB",
                        broker=self._broker_id,
                        class_code=pos_cc,
                    )
                )
            with self._portfolio_cache_lock:
                self._positions_cache = list(positions)
                self._positions_cache_time = time_module.time()
            return positions
        except Exception as e:
            if _retry_account and self._is_account_not_found_error(e) and self._handle_account_not_found(used_account_id):
                return self.get_positions(force_refresh=True, _retry_account=False)
            logger.error(f"[Т-Банк Adapter] Ошибка позиций портфеля: {e}")
        return None

    def get_ticker_info(
        self,
        ticker: str,
        class_code: Optional[str] = None,
        force_refresh: bool = False,
    ) -> Optional[TickerInfo]:
        clean = (ticker or "").strip().upper()
        hint_fut = is_futures_class_code(class_code) if class_code else None
        if not force_refresh:
            cached = self._ticker_info_cache.get(clean)
            if cached is not None and (hint_fut is None or cached.is_futures == hint_fut):
                return cached

        self.resolve_instrument_id(clean, class_code=class_code, force_refresh=force_refresh)
        cached = self._ticker_info_cache.get(clean)
        if cached is not None and (hint_fut is None or cached.is_futures == hint_fut):
            return cached

        # Резерв биржевых констант фьючерса через MOEX ISS FORTS RFUD (ГО НЕ подставляется — только от брокера)
        if hint_fut or (hint_fut is None and clean not in KNOWN_LOT_SIZES):
            moex_fut = self._load_moex_futures_spec(clean, force_refresh=force_refresh)
            if moex_fut:
                step = float(moex_fut.get("price_step") or 0.01)
                scale = int(moex_fut.get("price_scale") if moex_fut.get("price_scale") is not None else _calc_price_scale(step))
                sp = float(moex_fut.get("step_price") or 0.0) or None
                info = TickerInfo(
                    ticker=clean,
                    lot_size=int(moex_fut.get("lot_size") or 1),
                    price_step=step,
                    price_scale=scale,
                    can_short=True,
                    class_code="SPBFUT",
                    name=str(moex_fut.get("name") or clean),
                    step_price=sp,
                    initial_margin_buy=None,
                    initial_margin_sell=None,
                    expiration_date=moex_fut.get("expiration_date"),
                    basic_asset=moex_fut.get("basic_asset"),
                )
                self._ticker_class_cache[clean] = "SPBFUT"
                self._ticker_info_cache[clean] = info
                return info

        eff_cc = "SPBFUT" if hint_fut else "TQBR"
        return TickerInfo(
            ticker=clean,
            lot_size=1 if hint_fut else KNOWN_LOT_SIZES.get(clean, 1),
            price_step=0.01,
            price_scale=2,
            class_code=eff_cc,
        )

    def get_best_bid_ask(self, ticker: str, class_code: Optional[str] = None) -> Optional[Tuple[float, float]]:
        """Запрашивает свежие лучшие цены стакана (best_bid, best_ask) через Т-Банк GetOrderBook."""
        clean = (ticker or "").strip().upper()
        instrument_id = self.resolve_instrument_id(clean, class_code=class_code)
        figi = self._figi_cache.get(clean) or instrument_id
        if instrument_id and self.authenticate():
            try:
                payload: Dict[str, Any] = {"instrumentId": instrument_id, "depth": 1}
                if figi:
                    payload["figi"] = figi
                sc, data, _ = self._rest_post("MarketDataService", "GetOrderBook", payload, timeout=5.0)
                if sc == 200 and isinstance(data, dict):
                    bids = data.get("bids") or []
                    asks = data.get("asks") or []
                    b_price = quotation_to_float(bids[0].get("price")) if bids and isinstance(bids[0], dict) else 0.0
                    a_price = quotation_to_float(asks[0].get("price")) if asks and isinstance(asks[0], dict) else 0.0
                    if b_price > 0 and a_price > 0 and a_price >= b_price:
                        return (b_price, a_price)
            except Exception as e:
                logger.debug(f"[Т-Банк] get_best_bid_ask({clean}): {e}")
        return None

    def get_ticker_price(self, ticker: str, class_code: Optional[str] = None) -> Optional[float]:
        clean = (ticker or "").strip().upper()

        # 1. Мгновенная цена из активного gRPC / WebSocket потока MarketDataStream строго по тикеру (если свежее 15с)
        cached = self.get_cached_stream_price(clean, max_age=15.0)
        if cached and cached > 0:
            return cached

        instrument_id = self.resolve_instrument_id(clean, class_code=class_code)
        figi = self._figi_cache.get(clean) or instrument_id

        # 2. Запрос через MarketDataService/GetLastPrices (gRPC или REST)
        if instrument_id and self.authenticate():
            try:
                if self._use_grpc and self._grpc_client:
                    data = self._grpc_client.get_last_prices([instrument_id], timeout=5.0)
                    prices = data.get("lastPrices", [])
                    if prices:
                        p = quotation_to_float(prices[0].get("price"))
                        if p > 0:
                            return p
                else:
                    payload: Dict[str, Any] = {"instrumentId": [instrument_id]}
                    if figi:
                        payload["figi"] = [figi]
                    sc, data, _ = self._rest_post("MarketDataService", "GetLastPrices", payload, timeout=5.0)
                    if sc == 200:
                        prices = data.get("lastPrices", [])
                        if prices:
                            p = quotation_to_float(prices[0].get("price"))
                            if p > 0:
                                return p
            except Exception:
                pass

        # 3. Fallback to MOEX ISS (FORTS RFUD или TQBR)
        eff_cc = self._resolve_class_code(clean, class_code)
        try:
            if is_futures_class_code(eff_cc):
                url = f"https://iss.moex.com/iss/engines/futures/markets/forts/boards/RFUD/securities/{clean}.json"
            else:
                url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = requests.get(url, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                md = data.get("marketdata", {}).get("data", [])
                cols = data.get("marketdata", {}).get("columns", [])
                if md and cols:
                    row = dict(zip(cols, md[0]))
                    price = row.get("LAST") or row.get("LCURRENTPRICE")
                    if price and float(price) > 0:
                        return float(price)
        except Exception:
            pass
        return None

    def get_candles(self, ticker: str, interval_minutes: int = 5, count: int = 100) -> Optional[List[Dict[str, Any]]]:
        clean = (ticker or "").strip().upper()
        instrument_id = self.resolve_instrument_id(clean)
        figi = self._figi_cache.get(clean) or instrument_id

        if instrument_id and self.authenticate():
            try:
                interval_map = {
                    1: "CANDLE_INTERVAL_1_MIN",
                    2: "CANDLE_INTERVAL_2_MIN",
                    3: "CANDLE_INTERVAL_3_MIN",
                    5: "CANDLE_INTERVAL_5_MIN",
                    10: "CANDLE_INTERVAL_10_MIN",
                    15: "CANDLE_INTERVAL_15_MIN",
                    30: "CANDLE_INTERVAL_30_MIN",
                    60: "CANDLE_INTERVAL_HOUR",
                    240: "CANDLE_INTERVAL_4_HOUR",
                    1440: "CANDLE_INTERVAL_DAY",
                    10080: "CANDLE_INTERVAL_WEEK",
                }
                tf = interval_map.get(interval_minutes, "CANDLE_INTERVAL_5_MIN")
                if interval_minutes >= 10080:
                    count = min(max(1, int(count or 400)), 400)
                    chunk_days = 365
                    max_iterations = 10
                    max_empty_streak = 3
                elif interval_minutes >= 1440:
                    chunk_days = 365
                    max_iterations = 5
                    max_empty_streak = 2
                elif interval_minutes >= 240:
                    chunk_days = 30
                    max_iterations = 24
                    max_empty_streak = 4
                elif interval_minutes > 15:
                    chunk_days = 7
                    max_iterations = 25
                    max_empty_streak = 4
                else:
                    chunk_days = 1
                    max_iterations = 60
                    max_empty_streak = 16

                all_candles: List[Dict[str, Any]] = []
                seen_times = set()
                empty_streak = 0

                current_to = datetime.now(timezone.utc)

                for _ in range(max_iterations):
                    if len(all_candles) >= count:
                        break
                    current_from = current_to - timedelta(days=chunk_days)
                    from_iso = current_from.isoformat().replace("+00:00", "Z")
                    to_iso = current_to.isoformat().replace("+00:00", "Z")

                    added_in_chunk = 0
                    try:
                        if self._use_grpc and self._grpc_client:
                            data = self._grpc_client.get_candles(
                                instrument_id=instrument_id,
                                from_dt=current_from,
                                to_dt=current_to,
                                interval=tf,
                                timeout=10.0,
                            )
                            chunk = data.get("candles", [])
                        else:
                            payload: Dict[str, Any] = {
                                "instrumentId": instrument_id,
                                "from": from_iso,
                                "to": to_iso,
                                "interval": tf,
                                "candleSourceType": "CANDLE_SOURCE_UNSPECIFIED",
                            }
                            if figi:
                                payload["figi"] = figi
                            sc, data, _ = self._rest_post("MarketDataService", "GetCandles", payload, timeout=10.0)
                            chunk = data.get("candles", []) if sc == 200 else []

                        for c in chunk:
                            t = c.get("time")
                            if not t or t in seen_times:
                                continue
                            o_val = quotation_to_float(c.get("open"))
                            h_val = quotation_to_float(c.get("high"))
                            l_val = quotation_to_float(c.get("low"))
                            c_val = quotation_to_float(c.get("close"))
                            v_val = int(c.get("volume", 0) or 0)
                            if min(o_val, h_val, l_val, c_val) <= 0 or v_val <= 0:
                                continue
                            seen_times.add(t)
                            all_candles.append(
                                {
                                    "time": t,
                                    "open": o_val,
                                    "high": h_val,
                                    "low": l_val,
                                    "close": c_val,
                                    "volume": v_val,
                                }
                            )
                            added_in_chunk += 1
                    except Exception as chunk_err:
                        logger.debug(f"[Т-Банк Adapter] Ошибка чанка свечей: {chunk_err}")
                    if added_in_chunk == 0 and all_candles:
                        empty_streak += 1
                        if empty_streak >= max_empty_streak:
                            break
                    elif added_in_chunk > 0:
                        empty_streak = 0
                    current_to = current_from

                if all_candles:
                    all_candles.sort(key=lambda b: str(b.get("time") or ""))
                    return all_candles[-count:] if len(all_candles) > count else all_candles
            except Exception as e:
                logger.error(f"[Т-Банк Adapter] Ошибка запроса свечей: {e}")

        return None

    def place_market_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        client_order_id: Optional[str] = None,
    ) -> OrderResult:
        return self._post_order(ticker, side, OrderType.MARKET, quantity, price=None, client_order_id=client_order_id)

    def place_limit_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        price: float,
        client_order_id: Optional[str] = None,
    ) -> OrderResult:
        return self._post_order(ticker, side, OrderType.LIMIT, quantity, price=price, client_order_id=client_order_id)

    @staticmethod
    def _get_futures_point_multiplier(info: Optional[TickerInfo]) -> float:
        if info and getattr(info, "is_futures", False):
            ps = float(getattr(info, "price_step", 0.0) or 0.0)
            sp = float(getattr(info, "step_price", 0.0) or 0.0)
            if ps > 0 and sp > 0:
                return sp / ps
        return 1.0

    @staticmethod
    def _extract_order_avg_price(
        res: Dict[str, Any],
        exec_qty: float,
        lot_size: int,
        fallback_price: Optional[float] = None,
        point_multiplier: float = 1.0,
    ) -> float:
        """
        Извлекает фактическую цену исполнения ЗА 1 БУМАГУ/КОНТРАКТ из ответа PostOrder / GetOrderState.
        В T-Invest API:
        - Для фьючерсов MoneyValue-поля (initialSecurityPrice, executedOrderPrice, averagePositionPrice,
          stages[].price, totalOrderAmount) при price_type=UNSPECIFIED/CURRENCY возвращаются в ВАЛЮТЕ (currency="rub"),
          а при price_type=PRICE_TYPE_POINT — в пунктах котировки (currency="pt" / "").
        - Перевод рублёвых MoneyValue в пункты фьючерса выполняется через point_multiplier = step_price / price_step.
        """
        mult = float(point_multiplier or 1.0) if (point_multiplier and float(point_multiplier) > 0) else 1.0
        has_fut_mult = abs(mult - 1.0) > 1e-6
        fb = float(fallback_price) if (fallback_price and float(fallback_price) > 0) else 0.0

        def _money_to_price(mv: Any, hint: float = 0.0) -> float:
            val = quotation_to_float(mv)
            if val <= 0:
                return 0.0
            if not has_fut_mult:
                return val
            curr = str(mv.get("currency") or "").strip().lower() if isinstance(mv, dict) else ""
            if curr in ("pt", "pts", "point", "points"):
                return val
            converted = val / mult
            if curr:
                # Явно указана валюта расчётов (например "rub"): значение в деньгах, делим на point_multiplier.
                # Защита: если hint задан и raw уже совпадает с hint (в пунктах), а converted — нет, оставляем raw.
                if hint > 0 and abs(val - hint) / hint <= 0.15 and abs(converted - hint) / hint > 0.15:
                    return val
                return converted
            # Валюта не указана: сверяемся с ориентиром (hint), если он известен
            if hint > 0:
                if abs(val - hint) / hint <= 0.15:
                    return val
                if abs(converted - hint) / hint <= 0.15:
                    return converted
            return val

        # 0. Приоритет: фактические сделки внутри OrderState.stages (взвешенное среднее)
        stages = res.get("stages")
        if isinstance(stages, list) and stages:
            st_val = 0.0
            st_qty = 0.0
            for st_item in stages:
                if not isinstance(st_item, dict):
                    continue
                sp = _money_to_price(st_item.get("price"), fb)
                sq = float(st_item.get("quantity") or 0)
                if sp > 0 and sq > 0:
                    st_val += sp * sq
                    st_qty += sq
            if st_qty > 0:
                stages_avg = st_val / st_qty
                if fb <= 0 or abs(stages_avg - fb) / fb <= 0.25:
                    return stages_avg

        sec_p = _money_to_price(res.get("initialSecurityPrice"), fb)
        exec_ord_p = _money_to_price(res.get("executedOrderPrice"), fb)
        total_amt = quotation_to_float(res.get("totalOrderAmount"))
        avg_pos_p = _money_to_price(res.get("averagePositionPrice"), fb)

        # Референсная цена: предпочитаем явный ориентир (цену заявки), иначе initialSecurityPrice
        if fb > 0:
            ref = fb
        else:
            ref = sec_p

        # 1. Если есть averagePositionPrice и она близка к референсной цене 1 бумаги/контракта
        if avg_pos_p > 0:
            if ref <= 0 or abs(avg_pos_p - ref) / ref <= 0.15:
                return avg_pos_p

        # 2. Проверяем executedOrderPrice относительно референсной цены 1 бумаги/контракта
        if exec_ord_p > 0 and ref > 0:
            # Уже является ценой за 1 бумагу/контракт
            if abs(exec_ord_p - ref) / ref <= 0.15:
                return exec_ord_p
            # Если лот > 1 и executedOrderPrice равен стоимости 1 лота
            if lot_size > 1 and abs((exec_ord_p / lot_size) - ref) / ref <= 0.15:
                return exec_ord_p / lot_size
            # Если executedOrderPrice равен сумме всей заявки за exec_qty штук
            if exec_qty > 1 and abs((exec_ord_p / exec_qty) - ref) / ref <= 0.15:
                return exec_ord_p / exec_qty

        # 3. Если есть точная цена 1 бумаги/контракта initialSecurityPrice
        if sec_p > 0 and (fb <= 0 or abs(sec_p - fb) / fb <= 0.25):
            return sec_p

        # 4. Если есть общая сумма заявки totalOrderAmount и количество бумаг/контрактов exec_qty
        if total_amt > 0 and exec_qty > 0:
            per_share = (total_amt / exec_qty) / mult
            if ref <= 0 or abs(per_share - ref) / ref <= 0.15:
                return per_share

        if exec_ord_p > 0 and (fb <= 0 or abs(exec_ord_p - fb) / fb <= 0.25):
            return exec_ord_p

        return fb

    def _post_order(
        self,
        ticker: str,
        side: OrderSide,
        order_type: OrderType,
        quantity: int,
        price: Optional[float] = None,
        client_order_id: Optional[str] = None,
    ) -> OrderResult:
        if not self.authenticate() or not self.account_id:
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or "",
                status=OrderStatus.REJECTED,
                error_message="Не удалось авторизоваться в Т-Банк Invest API",
                broker=self._broker_id,
            )
        if self._account_mismatch:
            # Номер счёта из настроек не найден у токена — заявку не отправляем вовсе (см. _match_or_select_account_id)
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or "",
                status=OrderStatus.REJECTED,
                error_message=(
                    f"Счёт {self.account_id} не найден у токена Т-Банка. Заявка не отправлена: "
                    f"проверьте номер счёта в настройках робота."
                ),
                broker=self._broker_id,
            )

        clean = (ticker or "").strip().upper()
        instrument_id = self.resolve_instrument_id(clean)
        figi = self._figi_cache.get(clean) or instrument_id
        if not instrument_id:
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or "",
                status=OrderStatus.REJECTED,
                error_message=f"Не найден instrument_id/FIGI для инструмента {clean}",
                broker=self._broker_id,
            )

        cid = (client_order_id or str(uuid.uuid4()))[:36]
        direction = "ORDER_DIRECTION_BUY" if side.is_buy() else "ORDER_DIRECTION_SELL"
        t_order_type = "ORDER_TYPE_MARKET" if order_type == OrderType.MARKET else "ORDER_TYPE_LIMIT"

        info = self.get_ticker_info(clean)
        lot_size = info.lot_size if (info and info.lot_size > 0) else 1
        adj_qty = adjust_quantity_to_lot(quantity, lot_size)
        lots = max(1, adj_qty // lot_size)
        adj_price = price
        if order_type == OrderType.LIMIT and price is not None and price > 0:
            step = float(getattr(info, "price_step", 0.01) or 0.01) if info else 0.01
            scale = int(getattr(info, "price_scale", 2) or 2) if info else 2
            adj_price = adjust_price_to_step_decimal(price, step, scale)

        self._remember_order_ticker(None, cid, clean)

        # 1. Нативный gRPC вызов OrdersService/PostOrder
        if self._use_grpc and self._grpc_client:
            try:
                res = self._grpc_client.post_order(
                    instrument_id=instrument_id,
                    quantity=lots,
                    direction=direction,
                    account_id=self.account_id,
                    order_type=t_order_type,
                    order_id=cid,
                    price=adj_price if order_type == OrderType.LIMIT else None,
                    confirm_margin_trade=True,
                    timeout=10.0,
                )
                oid = str(res.get("orderId") or cid)
                self._remember_order_ticker(oid, cid, clean)
                raw_st = str(res.get("executionReportStatus") or "")
                st = self.STATUS_MAP.get(raw_st, OrderStatus.NEW)
                lots_exec = int(res.get("lotsExecuted", 0) or 0)
                exec_qty = lots_exec * lot_size
                avg_p = self._extract_order_avg_price(
                    res,
                    float(exec_qty),
                    lot_size,
                    price,
                    point_multiplier=self._get_futures_point_multiplier(info),
                )
                comm = quotation_to_float(res.get("executedCommission")) or quotation_to_float(res.get("initialCommission"))
                tracking_sfx = f" [tracking_id: {self._grpc_client.last_tracking_id}]" if self._grpc_client.last_tracking_id else ""
                logger.info(
                    f"⚡ [Т-Банк gRPC] Ордер {side.value} {lots} лот ({quantity} шт.) {clean} размещен! [ID: {oid}, req_id: {cid}]{tracking_sfx}"
                )
                return OrderResult(
                    success=st not in (OrderStatus.REJECTED, OrderStatus.CANCELLED),
                    order_id=oid,
                    client_order_id=cid,
                    status=st,
                    executed_qty=float(exec_qty),
                    avg_price=avg_p,
                    commission=comm,
                    error_message=res.get("message") if st == OrderStatus.REJECTED else None,
                    broker=self._broker_id,
                    raw_data=res,
                )
            except Exception as grpc_err:
                logger.error(f"❌ [Т-Банк gRPC] Ошибка выставления ордера: {grpc_err}")
                return OrderResult(
                    success=False,
                    order_id="",
                    client_order_id=cid,
                    status=OrderStatus.REJECTED,
                    error_message=str(grpc_err),
                    broker=self._broker_id,
                )

        # 2. Резервный вызов через REST-шлюз OrdersService/PostOrder
        payload: Dict[str, Any] = {
            "instrumentId": instrument_id,
            "quantity": str(lots),
            "direction": direction,
            "accountId": self.account_id,
            "orderType": t_order_type,
            "orderId": cid,
            "confirmMarginTrade": True,
        }
        if figi:
            payload["figi"] = figi
        if adj_price is not None and order_type == OrderType.LIMIT:
            payload["price"] = float_to_quotation(adj_price)

        try:
            service = "SandboxService" if self.sandbox else "OrdersService"
            method = "PostSandboxOrder" if self.sandbox else "PostOrder"
            sc, res, err_msg = self._rest_post(service, method, payload, timeout=10.0)
            if sc == 200:
                oid = str(res.get("orderId") or cid)
                self._remember_order_ticker(oid, cid, clean)
                raw_st = str(res.get("executionReportStatus") or "")
                st = self.STATUS_MAP.get(raw_st, OrderStatus.NEW)
                lots_exec = int(res.get("lotsExecuted", 0) or 0)
                exec_qty = lots_exec * lot_size
                avg_p = self._extract_order_avg_price(
                    res,
                    float(exec_qty),
                    lot_size,
                    price,
                    point_multiplier=self._get_futures_point_multiplier(info),
                )
                comm = quotation_to_float(res.get("executedCommission")) or quotation_to_float(res.get("initialCommission"))
                logger.info(f"⚡ [Т-Банк Adapter] Ордер {side.value} {quantity} {clean} размещен! [ID: {oid}]")
                return OrderResult(
                    success=st not in (OrderStatus.REJECTED, OrderStatus.CANCELLED),
                    order_id=oid,
                    client_order_id=cid,
                    status=st,
                    executed_qty=float(exec_qty),
                    avg_price=avg_p,
                    commission=comm,
                    error_message=res.get("message") if st == OrderStatus.REJECTED else None,
                    broker=self._broker_id,
                    raw_data=res,
                )
            else:
                logger.error(f"❌ [Т-Банк Adapter] Ошибка ордера (HTTP {sc}): {err_msg}")
                return OrderResult(
                    success=False,
                    order_id="",
                    client_order_id=cid,
                    status=OrderStatus.REJECTED,
                    error_message=f"Ошибка Т-Банк API: {err_msg}",
                    broker=self._broker_id,
                )
        except Exception as e:
            logger.error(f"❌ [Т-Банк Adapter] Сетевая ошибка ордера: {e}")
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=cid,
                status=OrderStatus.REJECTED,
                error_message=str(e),
                broker=self._broker_id,
            )

    def cancel_order(self, order_id: str, client_order_id: Optional[str] = None) -> bool:
        """
        Отменяет заявку в Т-Банке через OrdersService/CancelOrder (gRPC / REST).
        Автоматически определяет тип идентификатора (ORDER_ID_TYPE_EXCHANGE для биржевого order_id
        или ORDER_ID_TYPE_REQUEST для 36-символьного UUID идемпотентности) и при необходимости
        выполняет резервную попытку по второму идентификатору.
        """
        if not self.authenticate() or not self.account_id or (not order_id and not client_order_id):
            return False
        if self._account_mismatch:
            logger.error(
                f"⛔ [Т-Банк Adapter] Счёт {self.account_id} не найден у токена Т-Банка. "
                f"Отмена заявки {order_id or client_order_id} заблокирована."
            )
            return False

        candidates: List[Tuple[str, int]] = []
        for raw_id in (order_id, client_order_id):
            s_id = str(raw_id or "").strip()
            if not s_id:
                continue
            id_type = detect_order_id_type(s_id)
            if (s_id, id_type) not in candidates:
                candidates.append((s_id, id_type))

        # Приоритет отдаем биржевому order_id (ORDER_ID_TYPE_EXCHANGE = 1)
        candidates.sort(key=lambda item: 0 if item[1] == ORDER_ID_TYPE_EXCHANGE else 1)

        last_err: Optional[str] = None
        for cand_id, cand_type in candidates:
            cand_type_str = (
                "ORDER_ID_TYPE_REQUEST"
                if cand_type == ORDER_ID_TYPE_REQUEST
                else "ORDER_ID_TYPE_EXCHANGE"
            )
            try:
                if self._use_grpc and self._grpc_client:
                    self._grpc_client.cancel_order(
                        self.account_id,
                        cand_id,
                        order_id_type=cand_type,
                        timeout=10.0,
                    )
                    logger.info(
                        f"🛑 [Т-Банк gRPC] Заявка {cand_id} ({cand_type_str}) успешно отменена."
                    )
                    return True

                service = "SandboxService" if self.sandbox else "OrdersService"
                method = "CancelSandboxOrder" if self.sandbox else "CancelOrder"
                sc, _, err_msg = self._rest_post(
                    service,
                    method,
                    {
                        "accountId": self.account_id,
                        "orderId": cand_id,
                        "orderIdType": cand_type_str,
                    },
                    timeout=10.0,
                )
                if sc == 200:
                    logger.info(
                        f"🛑 [Т-Банк Adapter] Заявка {cand_id} ({cand_type_str}) успешно отменена."
                    )
                    return True
                last_err = err_msg or f"HTTP {sc}"
            except Exception as e:
                last_err = str(e)
                logger.debug(
                    f"[Т-Банк Adapter] Попытка отмены заявки {cand_id} ({cand_type_str}) не удалась: {e}"
                )

        if last_err:
            logger.warning(
                f"⚠️ [Т-Банк Adapter] Не удалось отменить заявку {order_id} (alt={client_order_id}): {last_err}"
            )
        return False

    def replace_order(
        self,
        order_id: str,
        quantity: int,
        price: float,
        client_order_id: Optional[str] = None,
        ticker: Optional[str] = None,
    ) -> OrderResult:
        """
        Изменяет активную лимитную заявку в Т-Банке через нативный метод OrdersService/ReplaceOrder.
        В качестве order_id требуется биржевой идентификатор заявки (exchange order_id).
        """
        cid = (client_order_id or str(uuid.uuid4()))[:36]
        if not self.authenticate() or not self.account_id or not order_id:
            return OrderResult(
                success=False,
                order_id=order_id or "",
                client_order_id=cid,
                status=OrderStatus.REJECTED,
                error_message="Не удалось авторизоваться или пустой order_id для ReplaceOrder",
                broker=self._broker_id,
            )
        if self._account_mismatch:
            return OrderResult(
                success=False,
                order_id=str(order_id),
                client_order_id=cid,
                status=OrderStatus.REJECTED,
                error_message=(
                    f"Счёт {self.account_id} не найден у токена Т-Банка. Изменение заявки не выполнено: "
                    f"проверьте номер счёта в настройках робота."
                ),
                broker=self._broker_id,
            )

        clean = (ticker or "").strip().upper()
        info = None
        lot_size = 1
        step = 0.01
        scale = 2
        is_fut = False
        if clean:
            info = self.get_ticker_info(clean)
            if info:
                is_fut = bool(getattr(info, "is_futures", False))
                if info.lot_size > 0:
                    lot_size = info.lot_size
                if info.price_step and info.price_step > 0:
                    step = float(info.price_step)
                scale = int(getattr(info, "price_scale", 2) or 2)
        adj_qty = adjust_quantity_to_lot(quantity, lot_size)
        lots = max(1, adj_qty // lot_size)
        adj_price = adjust_price_to_step_decimal(price, step, scale) if price and price > 0 else price
        grpc_price_type = PRICE_TYPE_POINT if is_fut else PRICE_TYPE_CURRENCY
        rest_price_type = "PRICE_TYPE_POINT" if is_fut else "PRICE_TYPE_CURRENCY"

        if self._use_grpc and self._grpc_client:
            try:
                res = self._grpc_client.replace_order(
                    account_id=self.account_id,
                    order_id=str(order_id),
                    idempotency_key=cid,
                    quantity=lots,
                    price=adj_price,
                    price_type=grpc_price_type,
                    timeout=10.0,
                )
                new_oid = str(res.get("orderId") or order_id)
                raw_st = str(res.get("executionReportStatus") or "")
                st = self.STATUS_MAP.get(raw_st, OrderStatus.NEW)
                lots_exec = int(res.get("lotsExecuted", 0) or 0)
                exec_qty = lots_exec * lot_size
                avg_p = self._extract_order_avg_price(
                    res,
                    float(exec_qty),
                    lot_size,
                    price,
                    point_multiplier=self._get_futures_point_multiplier(info),
                )
                comm = quotation_to_float(res.get("executedCommission")) or quotation_to_float(res.get("initialCommission"))
                logger.info(
                    f"🔄 [Т-Банк gRPC] Заявка {order_id} переставлена через ReplaceOrder -> [ID: {new_oid}, цена: {price}]"
                )
                return OrderResult(
                    success=st not in (OrderStatus.REJECTED, OrderStatus.CANCELLED),
                    order_id=new_oid,
                    client_order_id=cid,
                    status=st,
                    executed_qty=float(exec_qty),
                    avg_price=avg_p,
                    commission=comm,
                    error_message=res.get("message") if st == OrderStatus.REJECTED else None,
                    broker=self._broker_id,
                    raw_data=res,
                )
            except Exception as grpc_err:
                logger.warning(f"⚠️ [Т-Банк gRPC] Ошибка ReplaceOrder ({order_id}): {grpc_err}")
                return OrderResult(
                    success=False,
                    order_id=str(order_id),
                    client_order_id=cid,
                    status=OrderStatus.REJECTED,
                    error_message=str(grpc_err),
                    broker=self._broker_id,
                )

        service = "SandboxService" if self.sandbox else "OrdersService"
        method = "ReplaceSandboxOrder" if self.sandbox else "ReplaceOrder"
        payload: Dict[str, Any] = {
            "accountId": self.account_id,
            "orderId": str(order_id),
            "idempotencyKey": cid,
            "quantity": str(lots),
            "price": float_to_quotation(adj_price),
            "priceType": rest_price_type,
        }
        try:
            sc, res, err_msg = self._rest_post(service, method, payload, timeout=10.0)
            if sc == 200:
                new_oid = str(res.get("orderId") or order_id)
                raw_st = str(res.get("executionReportStatus") or "")
                st = self.STATUS_MAP.get(raw_st, OrderStatus.NEW)
                lots_exec = int(res.get("lotsExecuted", 0) or 0)
                exec_qty = lots_exec * lot_size
                avg_p = self._extract_order_avg_price(
                    res,
                    float(exec_qty),
                    lot_size,
                    price,
                    point_multiplier=self._get_futures_point_multiplier(info),
                )
                comm = quotation_to_float(res.get("executedCommission")) or quotation_to_float(res.get("initialCommission"))
                return OrderResult(
                    success=st not in (OrderStatus.REJECTED, OrderStatus.CANCELLED),
                    order_id=new_oid,
                    client_order_id=cid,
                    status=st,
                    executed_qty=float(exec_qty),
                    avg_price=avg_p,
                    commission=comm,
                    error_message=res.get("message") if st == OrderStatus.REJECTED else None,
                    broker=self._broker_id,
                    raw_data=res,
                )
            return OrderResult(
                success=False,
                order_id=str(order_id),
                client_order_id=cid,
                status=OrderStatus.REJECTED,
                error_message=err_msg or f"HTTP {sc}",
                broker=self._broker_id,
            )
        except Exception as e:
            return OrderResult(
                success=False,
                order_id=str(order_id),
                client_order_id=cid,
                status=OrderStatus.REJECTED,
                error_message=str(e),
                broker=self._broker_id,
            )

    def get_order_status(
        self,
        order_id: str,
        client_order_id: Optional[str] = None,
        ticker: Optional[str] = None,
        expected_price: Optional[float] = None,
    ) -> Optional[OrderResult]:
        if not self.authenticate() or not self.account_id or (not order_id and not client_order_id):
            return None

        candidates: List[Tuple[str, int]] = []
        for raw_id in (order_id, client_order_id):
            s_id = str(raw_id or "").strip()
            if not s_id:
                continue
            id_type = detect_order_id_type(s_id)
            if (s_id, id_type) not in candidates:
                candidates.append((s_id, id_type))
        candidates.sort(key=lambda item: 0 if item[1] == ORDER_ID_TYPE_EXCHANGE else 1)

        # Определяем, относится ли заявка к фьючерсу, чтобы запросить цены в пунктах (PRICE_TYPE_POINT)
        hint_ticker = (
            str(ticker or "").strip().upper()
            or self._order_id_to_ticker.get(str(order_id or "").strip(), "")
            or self._order_id_to_ticker.get(str(client_order_id or "").strip(), "")
        )
        hint_info = self._ticker_info_cache.get(hint_ticker) if hint_ticker else None
        is_fut_hint = bool(
            (hint_info and getattr(hint_info, "is_futures", False))
            or (hint_ticker and is_futures_class_code(self._ticker_class_cache.get(hint_ticker, "")))
        )
        req_price_type_grpc = PRICE_TYPE_POINT if is_fut_hint else 0

        res: Optional[Dict[str, Any]] = None
        for cand_id, cand_type in candidates:
            cand_type_str = (
                "ORDER_ID_TYPE_REQUEST"
                if cand_type == ORDER_ID_TYPE_REQUEST
                else "ORDER_ID_TYPE_EXCHANGE"
            )
            try:
                if self._use_grpc and self._grpc_client:
                    res = self._grpc_client.get_order_state(
                        self.account_id,
                        cand_id,
                        price_type=req_price_type_grpc,
                        order_id_type=cand_type,
                        timeout=5.0,
                    )
                    if res:
                        break
                else:
                    service = "SandboxService" if self.sandbox else "OrdersService"
                    method = "GetSandboxOrderState" if self.sandbox else "GetOrderState"
                    rest_payload: Dict[str, Any] = {
                        "accountId": self.account_id,
                        "orderId": cand_id,
                        "orderIdType": cand_type_str,
                    }
                    if is_fut_hint:
                        rest_payload["priceType"] = "PRICE_TYPE_POINT"
                    sc, data, _ = self._rest_post(
                        service,
                        method,
                        rest_payload,
                        timeout=5.0,
                    )
                    if sc == 200 and data:
                        res = data
                        break
            except Exception:
                continue

        if not res:
            return None

        try:
            raw_st = str(res.get("executionReportStatus") or "")
            st = self.STATUS_MAP.get(raw_st, OrderStatus.UNKNOWN)

            # Определяем лотность инструмента для перевода lotsExecuted -> штук акций
            ticker_name = str(res.get("ticker") or "").strip().upper()
            if not ticker_name:
                uid = str(res.get("instrumentUid") or "")
                figi = str(res.get("figi") or "")
                ticker_name = self._id_to_ticker.get(uid) or self._id_to_ticker.get(figi) or hint_ticker or ""
            lot_size = 1
            t_info = None
            if ticker_name:
                t_info = self.get_ticker_info(ticker_name)
                if t_info and t_info.lot_size > 0:
                    lot_size = t_info.lot_size

            lots_exec = int(res.get("lotsExecuted", 0) or 0)
            exec_qty = float(lots_exec * lot_size)
            avg_p = self._extract_order_avg_price(
                res,
                exec_qty,
                lot_size,
                fallback_price=expected_price,
                point_multiplier=self._get_futures_point_multiplier(t_info),
            )
            exec_comm = quotation_to_float(res.get("executedCommission")) or quotation_to_float(res.get("initialCommission"))
            srv_comm = quotation_to_float(res.get("serviceCommission"))
            total_comm = exec_comm + srv_comm

            return OrderResult(
                success=st not in (OrderStatus.REJECTED, OrderStatus.CANCELLED),
                order_id=str(res.get("orderId") or order_id),
                client_order_id=str(res.get("orderRequestId") or client_order_id or order_id),
                status=st,
                executed_qty=exec_qty,
                avg_price=avg_p,
                commission=total_comm,
                broker=self._broker_id,
                raw_data=res,
            )
        except Exception:
            pass
        return None

    def get_active_orders(self, ticker: Optional[str] = None, _retry_account: bool = True) -> List[OrderResult]:
        if not self.authenticate() or not self.account_id or self._account_mismatch:
            return []
        clean = (ticker or "").strip().upper()
        target_iid = self.resolve_instrument_id(clean) if clean else None
        target_figi = self._figi_cache.get(clean) if clean else None
        used_account_id = self.account_id

        try:
            if self._use_grpc and self._grpc_client:
                data = self._grpc_client.get_orders(used_account_id, timeout=10.0)
            else:
                service = "SandboxService" if self.sandbox else "OrdersService"
                method = "GetSandboxOrders" if self.sandbox else "GetOrders"
                sc, data, err_msg = self._rest_post(service, method, {"accountId": used_account_id}, timeout=10.0)
                if sc != 200:
                    if _retry_account and self._is_account_not_found_error(err_msg) and self._handle_account_not_found(used_account_id):
                        return self.get_active_orders(ticker=ticker, _retry_account=False)
                    return []

            orders = data.get("orders", [])
            results: List[OrderResult] = []
            for o in orders:
                o_figi = str(o.get("figi") or "")
                o_uid = str(o.get("instrumentUid") or "")
                o_ticker = str(o.get("ticker") or "").strip().upper()
                if not o_ticker:
                    o_ticker = self._id_to_ticker.get(o_uid) or self._id_to_ticker.get(o_figi) or ""
                if clean:
                    matched = (
                        (o_ticker and o_ticker == clean)
                        or (target_iid and o_uid == target_iid)
                        or (target_figi and o_figi == target_figi)
                        or (target_iid and o_figi == target_iid)
                    )
                    if not matched:
                        continue

                raw_st = str(o.get("executionReportStatus") or "")
                st = self.STATUS_MAP.get(raw_st, OrderStatus.NEW)
                if st in (OrderStatus.FILLED, OrderStatus.CANCELLED, OrderStatus.REJECTED):
                    continue

                lot_size = 1
                t_info = None
                ref_ticker = o_ticker or clean
                if ref_ticker:
                    t_info = self.get_ticker_info(ref_ticker)
                    if t_info and t_info.lot_size > 0:
                        lot_size = t_info.lot_size

                lots_req = int(o.get("lotsRequested", 0) or 0)
                lots_exec = int(o.get("lotsExecuted", 0) or 0)
                exec_qty = float(lots_exec * lot_size)
                avg_p = self._extract_order_avg_price(
                    o,
                    exec_qty,
                    lot_size,
                    point_multiplier=self._get_futures_point_multiplier(t_info),
                )
                comm = quotation_to_float(o.get("executedCommission")) or quotation_to_float(o.get("initialCommission"))
                oid = str(o.get("orderId") or "")
                enriched = dict(o)
                enriched["lot_size"] = lot_size
                enriched["quantity"] = int(lots_req * lot_size)
                results.append(
                    OrderResult(
                        success=True,
                        order_id=oid,
                        client_order_id=str(o.get("orderRequestId") or oid),
                        status=st,
                        executed_qty=exec_qty,
                        avg_price=avg_p,
                        commission=comm,
                        broker=self._broker_id,
                        raw_data=enriched,
                    )
                )
            return results
        except Exception as e:
            if _retry_account and self._is_account_not_found_error(e) and self._handle_account_not_found(used_account_id):
                return self.get_active_orders(ticker=ticker, _retry_account=False)
            logger.debug(f"[Т-Банк Adapter] Ошибка запроса активных заявок: {e}")
        return []

    def get_trading_status(self, ticker: str) -> Optional[Dict[str, Any]]:
        """
        Запрашивает актуальный торговый статус инструмента в Т-Банке (MarketDataService/GetTradingStatus).
        Возвращает tradingStatus, apiTradeAvailableFlag, limitOrderAvailableFlag, marketOrderAvailableFlag.
        Кэшируется на 30 секунд.
        """
        if not self.authenticate():
            return None
        clean = (ticker or "").strip().upper()
        now_ts = time_module.time()

        cached = self._status_cache.get(clean)
        if cached and (now_ts - cached[0] < 30.0):
            return cached[1]

        instrument_id = self.resolve_instrument_id(clean)
        figi = self._figi_cache.get(clean) or instrument_id
        if not instrument_id:
            return cached[1] if cached else None

        try:
            if self._use_grpc and self._grpc_client:
                data = self._grpc_client.get_trading_status(instrument_id, timeout=5.0)
                if data:
                    self._status_cache[clean] = (now_ts, data)
                    return data
            else:
                payload: Dict[str, Any] = {"instrumentId": instrument_id}
                if figi:
                    payload["figi"] = figi
                sc, data, _ = self._rest_post("MarketDataService", "GetTradingStatus", payload, timeout=5.0)
                if sc == 200 and data:
                    self._status_cache[clean] = (now_ts, data)
                    return data
        except Exception as e:
            logger.debug(f"[Т-Банк Adapter] Ошибка GetTradingStatus {clean}: {e}")
        return cached[1] if cached else None

    def _fetch_exchange_schedule(self, exchange: str = "MOEX") -> Optional[Dict[str, Any]]:
        """
        Запрашивает календарь торговых сессий напрямую у брокера Т-Банк (InstrumentsService/TradingSchedules)
        с обязательными параметрами from / to в UTC (исключает HTTP 400 / INVALID_ARGUMENT в REST и gRPC).
        Кэшируется на 300 секунд по имени площадки.
        """
        ex_name = (exchange or "MOEX").strip()
        now_ts = time_module.time()
        cached = self._schedule_cache.get(ex_name)
        if cached and (now_ts - cached[0] < 300.0):
            return dict(cached[1])

        now_utc = datetime.now(timezone.utc)
        msk_tz = timezone(timedelta(hours=3))
        msk_now = now_utc.astimezone(msk_tz)
        msk_date_str = msk_now.strftime("%Y-%m-%d")
        utc_date_str = now_utc.strftime("%Y-%m-%d")

        # Начало суток МСК соответствует 21:00 UTC предыдущего календарного дня UTC,
        # поэтому сдвигаем нижнюю границу на 1 день назад, чтобы сегодняшний торговый день гарантированно попал в выборку
        from_dt = now_utc.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=1)
        to_dt = from_dt + timedelta(days=3)
        from_iso = from_dt.isoformat().replace("+00:00", "Z")
        to_iso = to_dt.isoformat().replace("+00:00", "Z")

        data: Dict[str, Any] = {}
        try:
            if self._use_grpc and self._grpc_client:
                data = self._grpc_client.get_trading_schedules(
                    exchange=ex_name,
                    from_dt=from_dt,
                    to_dt=to_dt,
                    timeout=6.0,
                )
            else:
                sc, data, err_msg = self._rest_post(
                    "InstrumentsService",
                    "TradingSchedules",
                    {"exchange": ex_name, "from": from_iso, "to": to_iso},
                    timeout=6.0,
                )
                if sc == 400:
                    # Повтор с текущим моментом UTC на случай строгой проверки нижней границы `from`
                    alt_from = now_utc.replace(microsecond=0)
                    alt_to = alt_from + timedelta(days=2)
                    sc, data, err_msg = self._rest_post(
                        "InstrumentsService",
                        "TradingSchedules",
                        {
                            "exchange": ex_name,
                            "from": alt_from.isoformat().replace("+00:00", "Z"),
                            "to": alt_to.isoformat().replace("+00:00", "Z"),
                        },
                        timeout=6.0,
                    )
                if sc != 200:
                    logger.debug(f"[Т-Банк Adapter] TradingSchedules({ex_name}) вернул HTTP {sc}: {err_msg}")
                    data = {}

            if data and isinstance(data, dict):
                exchanges = data.get("exchanges", [])
                daily_schedule: List[Dict[str, Any]] = []
                is_work_day = False
                matched_today = False

                for ex in exchanges:
                    days = ex.get("days", [])
                    if not days:
                        continue

                    # Подбираем запись именно за сегодняшний календарный день в МСК (UTC+3),
                    # не подменяя сегодняшний день завтрашним (days[0]) при сдвиге границ UTC
                    today = None
                    now_covering_day = None
                    for d in days:
                        d_iso = str(d.get("date") or "")
                        if not d_iso:
                            continue
                        try:
                            d_dt = parse_broker_datetime(d_iso, now_utc=now_utc, default_tz=timezone.utc)
                            if d_dt is not None:
                                d_msk = d_dt.astimezone(msk_tz).strftime("%Y-%m-%d")
                                if d_msk == msk_date_str:
                                    today = d
                                    break
                        except Exception:
                            if d_iso[:10] == msk_date_str:
                                today = d
                                break

                        if now_covering_day is None:
                            for st_k, et_k in (
                                ("openingAuctionStartTime", "startTime"),
                                ("startTime", "endTime"),
                                ("eveningOpeningAuctionStartTime", "eveningStartTime"),
                                ("eveningStartTime", "eveningEndTime"),
                            ):
                                st_p = parse_broker_datetime(d.get(st_k), now_utc=now_utc, default_tz=timezone.utc)
                                et_p = parse_broker_datetime(d.get(et_k), now_utc=now_utc, default_tz=timezone.utc)
                                if st_p and et_p and st_p <= now_utc <= et_p:
                                    now_covering_day = d
                                    break

                    if today is None:
                        today = now_covering_day
                    if today is None:
                        continue

                    matched_today = True
                    is_work_day = bool(today.get("isTradingDay", False))
                    if is_work_day:
                        if today.get("openingAuctionStartTime") and today.get("startTime"):
                            daily_schedule.append({
                                "tradingSessionType": f"Аукцион открытия ({ex_name})",
                                "tradingSessionStatus": "OPEN",
                                "startDate": today["openingAuctionStartTime"],
                                "endDate": today["startTime"],
                            })
                        if today.get("startTime") and today.get("endTime"):
                            daily_schedule.append({
                                "tradingSessionType": f"Основная торговая сессия ({ex_name})",
                                "tradingSessionStatus": "OPEN",
                                "startDate": today["startTime"],
                                "endDate": today["endTime"],
                            })
                        if today.get("eveningOpeningAuctionStartTime") and today.get("eveningStartTime"):
                            daily_schedule.append({
                                "tradingSessionType": f"Аукцион открытия вечерней сессии ({ex_name})",
                                "tradingSessionStatus": "OPEN",
                                "startDate": today["eveningOpeningAuctionStartTime"],
                                "endDate": today["eveningStartTime"],
                            })
                        if today.get("eveningStartTime") and today.get("eveningEndTime"):
                            daily_schedule.append({
                                "tradingSessionType": f"Вечерняя торговая сессия ({ex_name})",
                                "tradingSessionStatus": "OPEN",
                                "startDate": today["eveningStartTime"],
                                "endDate": today["eveningEndTime"],
                            })
                    break

                if not matched_today:
                    return dict(cached[1]) if cached else None

                data["dailySchedule"] = daily_schedule
                data["isWorkDay"] = is_work_day
                data["exchange"] = ex_name
                self._schedule_cache[ex_name] = (now_ts, data)
                return dict(data)
        except Exception as e:
            logger.debug(f"[Т-Банк Adapter] Ошибка TradingSchedules({ex_name}): {e}")
            if cached:
                return dict(cached[1])
        return dict(cached[1]) if cached else None

    @staticmethod
    def _has_active_session_now(schedule_data: Optional[Dict[str, Any]], now_utc: datetime) -> bool:
        if not schedule_data or not schedule_data.get("isWorkDay"):
            return False
        for session in schedule_data.get("dailySchedule") or []:
            st_raw = session.get("startDate")
            et_raw = session.get("endDate")
            if not st_raw or not et_raw:
                continue
            try:
                if "T" in str(st_raw) and "T" in str(et_raw):
                    st_dt = datetime.fromisoformat(str(st_raw).replace("Z", "+00:00")).astimezone(timezone.utc)
                    et_dt = datetime.fromisoformat(str(et_raw).replace("Z", "+00:00")).astimezone(timezone.utc)
                    if st_dt <= now_utc <= et_dt:
                        return True
            except Exception:
                continue
        return False

    @staticmethod
    def _current_msk_window_session(now_utc: datetime, class_code: str = "TQBR") -> Optional[Dict[str, Any]]:
        """Возвращает текущее торговое окно MOEX / FORTS в МСК как нормализованную OPEN-сессию."""
        msk_now = now_utc.astimezone(MSK_TZ)
        d = msk_now.date()
        t = msk_now.time()
        if is_futures_class_code(class_code):
            windows = [
                (dt_time(8, 50), dt_time(9, 0), "Аукцион открытия утренней сессии FORTS (МСК)"),
                (dt_time(9, 0), dt_time(10, 0), "Утренняя торговая сессия FORTS (МСК)"),
                (dt_time(10, 0), dt_time(14, 0), "Основная дневная сессия FORTS (МСК)"),
                (dt_time(14, 5), dt_time(18, 50), "Основная сессия FORTS после клиринга (МСК)"),
                (dt_time(19, 5), dt_time(23, 50), "Вечерняя торговая сессия FORTS (МСК)"),
            ]
        else:
            windows = [
                (dt_time(6, 50), dt_time(7, 0), "Аукцион открытия утренней сессии (МСК)"),
                (dt_time(7, 0), dt_time(9, 50), "Утренняя торговая сессия (МСК)"),
                (dt_time(9, 50), dt_time(10, 0), "Аукцион открытия основной сессии (МСК)"),
                (dt_time(10, 0), dt_time(18, 40), "Основная торговая сессия (МСК)"),
                (dt_time(18, 40), dt_time(18, 50), "Аукцион закрытия основной сессии (МСК)"),
                (dt_time(18, 50), dt_time(19, 0), "Вечерний клиринг MOEX (МСК)"),
                (dt_time(19, 0), dt_time(19, 5), "Аукцион открытия вечерней сессии (МСК)"),
                (dt_time(19, 5), dt_time(23, 50), "Вечерняя торговая сессия (МСК)"),
            ]
        for s_t, e_t, label in windows:
            if s_t <= t < e_t:
                st_utc = datetime(d.year, d.month, d.day, s_t.hour, s_t.minute, 0, tzinfo=MSK_TZ).astimezone(timezone.utc)
                et_utc = datetime(d.year, d.month, d.day, e_t.hour, e_t.minute, 0, tzinfo=MSK_TZ).astimezone(timezone.utc)
                return {"start": st_utc, "end": et_utc, "status": "OPEN", "type": label}
        return None

    def get_normalized_schedule(self, ticker: str, class_code: Optional[str] = None) -> Optional[Dict[str, Any]]:
        clean = (ticker or "SBER").strip().upper()
        eff_cc = self._resolve_class_code(clean, class_code)
        now_utc = datetime.now(timezone.utc)
        msk_now = now_utc.astimezone(MSK_TZ)
        msk_weekday = msk_now.weekday()

        inst_exchange = str(self._exchange_cache.get(clean) or "").strip()
        is_fut = is_futures_class_code(eff_cc)
        primary_exchange = (inst_exchange if ("FORTS" in inst_exchange or "MOEX" in inst_exchange) else "FORTS") if is_fut else "MOEX"
        primary_sched = self._fetch_exchange_schedule(primary_exchange)

        sched_list: List[Optional[Dict[str, Any]]] = [primary_sched]
        if is_fut and primary_exchange != "MOEX":
            moex_fallback = self._fetch_exchange_schedule("MOEX")
            if moex_fallback and not (primary_sched and primary_sched.get("dailySchedule")):
                sched_list.append(moex_fallback)
        elif not is_fut:
            if inst_exchange and inst_exchange not in ("MOEX", "MOEX_WEEKEND"):
                sched_list.append(self._fetch_exchange_schedule(inst_exchange))
            if msk_weekday >= 5 or not (primary_sched and primary_sched.get("isWorkDay")) or self._weekend_flag_cache.get(clean):
                sched_list.append(self._fetch_exchange_schedule("MOEX_WEEKEND"))

        norm_sessions: List[Dict[str, Any]] = []
        seen_intervals = set()
        any_work_day = False
        for sched_data in sched_list:
            if not sched_data or not sched_data.get("isWorkDay"):
                continue
            any_work_day = True
            for session in sched_data.get("dailySchedule") or []:
                st_dt = parse_broker_datetime(session.get("startDate"), now_utc=now_utc, default_tz=timezone.utc)
                et_dt = parse_broker_datetime(session.get("endDate"), now_utc=now_utc, default_tz=timezone.utc)
                if st_dt and et_dt:
                    key = (st_dt, et_dt)
                    if key in seen_intervals:
                        continue
                    seen_intervals.add(key)
                    norm_sessions.append({
                        "start": st_dt,
                        "end": et_dt,
                        "status": "OPEN",
                        "type": str(session.get("tradingSessionType") or "Сессия"),
                    })

        # На вечерней сессии (19:00–23:50 МСК) для фондового рынка добираем MOEX_EVENING_WEEKEND при необходимости
        if not is_fut and msk_now.time() >= dt_time(19, 0) and not any(s["start"] <= now_utc <= s["end"] for s in norm_sessions):
            eve_sched = self._fetch_exchange_schedule("MOEX_EVENING_WEEKEND")
            if eve_sched and eve_sched.get("isWorkDay"):
                any_work_day = True
                for session in eve_sched.get("dailySchedule") or []:
                    st_dt = parse_broker_datetime(session.get("startDate"), now_utc=now_utc, default_tz=timezone.utc)
                    et_dt = parse_broker_datetime(session.get("endDate"), now_utc=now_utc, default_tz=timezone.utc)
                    if st_dt and et_dt and (st_dt, et_dt) not in seen_intervals:
                        seen_intervals.add((st_dt, et_dt))
                        norm_sessions.append({
                            "start": st_dt,
                            "end": et_dt,
                            "status": "OPEN",
                            "type": str(session.get("tradingSessionType") or "Вечерняя сессия"),
                        })

        return {"sessions": norm_sessions, "isWorkDay": any_work_day}

    def get_trading_availability(
        self,
        ticker: Optional[str] = None,
        order_type: str = "market",
        class_code: Optional[str] = None,
    ) -> TradingSessionAvailability:
        """
        Унифицированная проверка доступности официальной биржевой торговой сессии Т-Банка (MOEX TQBR и FORTS SPBFUT):
        - DEALER_* (внебиржевой дилерский режим) блокируется безоговорочно для всех заявок.
        - Для FORTS учитывает утренний аукцион (08:50–09:00), клиринги (14:00–14:05 и 18:50–19:05) и вечернюю сессию.
        - Во время клиринга / BREAK_IN_TRADING доверяет apiTradeAvailableFlag & limitOrderAvailableFlag (при False — не пускает).
        """
        clean = (ticker or "SBER").strip().upper()
        is_market = (order_type or "market").strip().lower() == "market"
        eff_cc = self._resolve_class_code(clean, class_code)

        now_utc = datetime.now(timezone.utc)
        win_key, mkt_win, lim_win, win_label = classify_market_msk_window(now_utc, class_code=eff_cc)
        norm_sched = self.get_normalized_schedule(clean, eff_cc)
        norm_sessions = list(norm_sched.get("sessions", []) if norm_sched else [])

        def _ensure_open_session_for_now(sessions_list: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
            if any(s.get("status") == "OPEN" and s["start"] <= now_utc <= s["end"] for s in sessions_list):
                return sessions_list
            cur_win = self._current_msk_window_session(now_utc, class_code=eff_cc)
            if cur_win is not None:
                return sessions_list + [cur_win]
            return sessions_list

        # 1. Приоритет: фактический статус инструмента в реальном времени (MarketDataService/GetTradingStatus)
        status_data = self.get_trading_status(clean)
        if status_data and isinstance(status_data, dict):
            st = str(status_data.get("tradingStatus") or "").upper()
            api_avail = bool(status_data.get("apiTradeAvailableFlag", True))
            limit_avail = bool(status_data.get("limitOrderAvailableFlag", True))
            market_avail = bool(status_data.get("marketOrderAvailableFlag", True))

            # Жёстко блокируем внебиржевую дилерскую торговлю Т-Банка (только официальная сессия биржи)
            if st in (
                "SECURITY_TRADING_STATUS_DEALER_NORMAL_TRADING",
                "SECURITY_TRADING_STATUS_DEALER_BREAK_IN_TRADING",
                "SECURITY_TRADING_STATUS_DEALER_NOT_AVAILABLE_FOR_TRADING",
            ):
                return TradingSessionAvailability(
                    available=False,
                    reason=f"Т-Банк API: {st} (внебиржевой дилерский режим — заблокирован)",
                    market_available=False,
                    limit_available=False,
                    session_key=f"{win_key}:DEALER",
                    is_otc_blocked=True,
                    sessions=norm_sessions,
                )

            if not lim_win:
                return TradingSessionAvailability(
                    available=False,
                    reason=f"Т-Банк API: перерыв/клиринг — {win_label}",
                    market_available=False,
                    limit_available=False,
                    session_key=win_key,
                    sessions=norm_sessions,
                )

            if st in (
                "SECURITY_TRADING_STATUS_OPENING_PERIOD",
                "SECURITY_TRADING_STATUS_OPENING_AUCTION_PERIOD",
                "SECURITY_TRADING_STATUS_CLOSING_PERIOD",
                "SECURITY_TRADING_STATUS_CLOSING_AUCTION",
                "SECURITY_TRADING_STATUS_DISCRETE_AUCTION",
                "SECURITY_TRADING_STATUS_DARK_POOL_AUCTION",
            ):
                if not api_avail or not limit_avail:
                    return TradingSessionAvailability(
                        available=False,
                        reason=f"Т-Банк API: Аукцион ({st}) — заявки временно недоступны",
                        market_available=False,
                        limit_available=False,
                        session_key=f"{win_key}:CLOSED",
                        sessions=norm_sessions,
                    )
                return TradingSessionAvailability(
                    available=(not is_market),
                    reason=(
                        f"Т-Банк API: Аукцион ({st}) — рыночные заявки заблокированы биржей"
                        if is_market
                        else f"Т-Банк API: Аукцион ({st}) — лимитные заявки разрешены биржей"
                    ),
                    market_available=False,
                    limit_available=True,
                    session_key=f"{win_key}:AUCTION",
                    sessions=_ensure_open_session_for_now(norm_sessions),
                )

            if st == "SECURITY_TRADING_STATUS_BREAK_IN_TRADING":
                if is_futures_class_code(eff_cc):
                    return TradingSessionAvailability(
                        available=False,
                        reason=f"Т-Банк API: клиринг FORTS ({st}) — подача заявок приостановлена",
                        market_available=False,
                        limit_available=False,
                        session_key=f"{win_key}:CLEARING",
                        sessions=norm_sessions,
                    )
                # Во время технического клиринга / перерыва на фондовой секции доверяем limitOrderAvailableFlag
                if not api_avail or not limit_avail:
                    return TradingSessionAvailability(
                        available=False,
                        reason=f"Т-Банк API: {st} (клиринг/перерыв, limit_avail={limit_avail})",
                        market_available=False,
                        limit_available=False,
                        session_key=f"{win_key}:BREAK",
                        sessions=norm_sessions,
                    )
                return TradingSessionAvailability(
                    available=(not is_market),
                    reason=(
                        f"Т-Банк API: клиринг ({st}) — рыночные заявки заблокированы, разрешены только лимитные"
                        if is_market
                        else f"Т-Банк API: клиринг ({st}) — лимитные заявки разрешены"
                    ),
                    market_available=False,
                    limit_available=True,
                    session_key=f"{win_key}:CLEARING",
                    sessions=_ensure_open_session_for_now(norm_sessions),
                )

            if (
                st in (
                    "SECURITY_TRADING_STATUS_NOT_AVAILABLE_FOR_TRADING",
                    "SECURITY_TRADING_STATUS_SESSION_CLOSE",
                )
                or not api_avail
                or not (limit_avail or market_avail)
            ):
                return TradingSessionAvailability(
                    available=False,
                    reason=f"Т-Банк API: {st} (торги закрыты)",
                    market_available=False,
                    limit_available=False,
                    session_key=f"{win_key}:CLOSED",
                    sessions=norm_sessions,
                )

            if st in (
                "SECURITY_TRADING_STATUS_NORMAL_TRADING",
                "SECURITY_TRADING_STATUS_SESSION_OPEN",
            ) and api_avail and (limit_avail or market_avail):
                eff_mkt = bool(market_avail and mkt_win)
                eff_lim = bool(limit_avail and lim_win)
                avail = eff_mkt if is_market else eff_lim
                if not eff_mkt:
                    reason = (
                        f"Т-Банк API: {clean} ({win_label}) — рыночные заявки недоступны, разрешены только лимитные"
                        if is_market
                        else f"Т-Банк API: {clean} ({win_label}) — лимитные заявки разрешены"
                    )
                else:
                    reason = f"Т-Банк API: {st} (официальные биржевые торги активны)"
                return TradingSessionAvailability(
                    available=avail,
                    reason=reason,
                    market_available=eff_mkt,
                    limit_available=eff_lim,
                    session_key=win_key,
                    sessions=_ensure_open_session_for_now(norm_sessions) if eff_lim else norm_sessions,
                )

        if not lim_win:
            return TradingSessionAvailability(
                available=False,
                reason=f"Т-Банк API: ночной перерыв — {win_label}",
                market_available=False,
                limit_available=False,
                session_key=win_key,
                sessions=norm_sessions,
            )

        # 2. Резерв: официальный календарь самого брокера Т-Банк (TradingSchedules для MOEX / MOEX_WEEKEND)
        for sess in norm_sessions:
            if sess["start"] <= now_utc <= sess["end"]:
                s_type = str(sess.get("type") or "Сессия")
                is_auction = any(k in s_type.lower() for k in ("аукцион", "auction"))
                eff_mkt = bool(mkt_win and not is_auction)
                eff_lim = bool(lim_win)
                avail = eff_mkt if is_market else eff_lim
                if not eff_mkt:
                    reason = (
                        f"Т-Банк API: '{s_type}' ({win_label}) — рыночные заявки заблокированы, разрешены только лимитные"
                        if is_market
                        else f"Т-Банк API: '{s_type}' ({win_label}) — лимитные заявки разрешены"
                    )
                else:
                    reason = f"Т-Банк API: '{s_type}' (MOEX OPEN)"
                return TradingSessionAvailability(
                    available=avail,
                    reason=reason,
                    market_available=eff_mkt,
                    limit_available=eff_lim,
                    session_key=win_key,
                    sessions=norm_sessions,
                )

        if norm_sched and norm_sched.get("isWorkDay") is False:
            return TradingSessionAvailability(
                available=False,
                reason="Т-Банк API: выходной день",
                market_available=False,
                limit_available=False,
                session_key=f"{win_key}:HOLIDAY",
                sessions=norm_sessions,
            )

        return TradingSessionAvailability(
            available=False,
            reason="Т-Банк API: вне торговой сессии",
            market_available=False,
            limit_available=False,
            session_key=f"{win_key}:CLOSED",
            sessions=norm_sessions,
        )

    def is_trading_available(
        self,
        ticker: Optional[str] = None,
        order_type: str = "market",
        class_code: Optional[str] = None,
    ) -> Tuple[bool, str]:
        res = self.get_trading_availability(ticker, order_type=order_type, class_code=class_code)
        return res.available, res.reason


