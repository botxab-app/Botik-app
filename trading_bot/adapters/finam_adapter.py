# -*- coding: utf-8 -*-
"""
Finam Trade API Adapter
Реализация адаптера для брокера Финам на базе официального Finam Invest API (api.finam.ru/v1).
Спецификация: https://api.finam.ru/docs/rest/
Поддерживает двухэтапную JWT авторизацию через /v1/sessions, периодическое обновление JWT (срок жизни 15 мин),
управление портфелями (/v1/accounts/{id}), подачу и отмену заявок (/v1/accounts/{id}/orders).
"""

import base64
import json
import logging
import time as time_module
import uuid
from datetime import datetime, timezone, timedelta
from typing import Dict, List, Optional, Tuple, Any

try:
    import requests
    from requests.adapters import HTTPAdapter
except ImportError:
    try:
        from ..http_client import requests, HTTPAdapter
    except ImportError:
        from trading_bot.http_client import requests, HTTPAdapter

from .base import (
    BaseExchangeAdapter,
    OrderSide,
    OrderType,
    OrderStatus,
    OrderResult,
    AccountBalance,
    Position,
    TickerInfo,
)

logger = logging.getLogger("FinamAdapter")


KNOWN_LOT_SIZES: Dict[str, int] = {
    "SNGS": 100,
    "SNGSP": 100,
    "SBER": 1,
    "SBERP": 1,
    "GAZP": 10,
    "VTBR": 10000,
    "LKOH": 1,
    "ROSN": 1,
    "GMKN": 1,
    "YNDX": 1,
    "YDEX": 1,
    "MOEX": 10,
    "ALRS": 10,
    "NLMK": 10,
    "CHMF": 1,
    "TATN": 1,
    "TATNP": 1,
    "NVTK": 1,
    "MGNT": 1,
    "PLZL": 1,
    "GLRX": 1,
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
    "POSI": 1,
    "T": 1,
    "TCSG": 1,
    "SVCB": 100,
    "SOFL": 1,
    "BSPB": 10,
    "CBOM": 100,
    "TRNFP": 1,
}


def _extract_jwt_expiry(token: str) -> float:
    """Извлекает unix timestamp окончания действия (exp) из полезной нагрузки JWT.
    Если не удается распарсить — по умолчанию отводит 15 минут (900 сек).
    """
    try:
        parts = token.split(".")
        if len(parts) >= 2:
            payload_b64 = parts[1]
            pad = len(payload_b64) % 4
            if pad:
                payload_b64 += "=" * (4 - pad)
            payload_bytes = base64.urlsafe_b64decode(payload_b64.encode("utf-8"))
            payload = json.loads(payload_bytes.decode("utf-8"))
            if "exp" in payload and isinstance(payload["exp"], (int, float)):
                return float(payload["exp"])
    except Exception:
        pass
    return time_module.time() + 900.0


def _to_decimal(val: Any, default: float = 0.0) -> float:
    """Безопасное извлечение вещественного числа из форматов Finam Invest API:
    число, строка, словарь вида {'value': '123.45'} или {'units': '100', 'nanos': 0}.
    """
    if val is None or val == "":
        return default
    if isinstance(val, (int, float)):
        return float(val)
    if isinstance(val, dict):
        if "value" in val:
            return _to_decimal(val.get("value"), default)
        if "units" in val:
            units = _to_decimal(val.get("units", 0), 0.0)
            nanos = _to_decimal(val.get("nanos", 0), 0.0) / 1e9
            return units + nanos
    try:
        return float(str(val).replace(",", ".").strip())
    except (ValueError, TypeError):
        return default


class FinamAdapter(BaseExchangeAdapter):
    """
    Адаптер для взаимодействия с брокером Финам (REST API v1 api.finam.ru).
    """
    BASE_URL = "https://api.finam.ru/v1"

    def __init__(self, api_token: str, client_id: Optional[str] = None, workdir: str = "."):
        self._broker_id = "finam"
        self._broker_name = "Финам (Trade API)"
        self.api_token = (api_token or "").strip()
        self.client_id = (client_id or "").strip()
        self.jwt_token: Optional[str] = None
        self.jwt_expiry: float = 0.0
        self._auth_verified: bool = False
        self.workdir = workdir
        self._last_error: Optional[str] = None
        self.clock_drift_seconds: Optional[float] = None
        self.last_clock_sync_time: float = 0.0

        self.session = requests.Session()
        retries = HTTPAdapter(max_retries=2)
        self.session.mount("https://", retries)
        self._ticker_info_cache: Dict[str, TickerInfo] = {}
        self._cached_stream_price: Optional[float] = None
        self._cached_stream_price_time: float = 0.0
        self.stream_subscriber: Optional[Any] = None

    def get_jwt_token(self, force: bool = False) -> Optional[str]:
        """Возвращает актуальный JWT токен, при необходимости обновляя его через sessions."""
        if self.authenticate(force=force):
            return self.jwt_token
        return None

    def update_cached_stream_price(self, price: float) -> None:
        """Обновляет тиковую цену, полученную из WebSocket стрима Финам."""
        if price and price > 0:
            self._cached_stream_price = price
            self._cached_stream_price_time = time_module.time()


    def _reset_session(self) -> None:
        """Пересоздает HTTP сессию requests для сброса разорванных или подвисших сокетов Envoy."""
        try:
            self.session.close()
        except Exception:
            pass
        self.session = requests.Session()
        retries = HTTPAdapter(max_retries=2)
        self.session.mount("https://", retries)

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return self._broker_name

    def _headers(self) -> Dict[str, str]:
        token = self.jwt_token or self.api_token
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Botik-Trade/1.0"
        }
        if token:
            headers["Authorization"] = token if token.startswith("Bearer ") else f"Bearer {token}"
        return headers

    def authenticate(self, force: bool = False) -> bool:
        """
        Выполняет авторизацию в Finam Invest API (https://api.finam.ru/docs/rest/#authservice_auth).
        1. Если force=False и JWT еще действует (с запасом 120 сек) — использует текущий токен.
        2. Если передан Secret Key (или токен истек) — запрашивает новый JWT через POST /v1/sessions.
        3. Если передан готовый JWT токен (начинается с ey...) — использует его, вычисляя срок жизни exp.
        4. Если client_id не указан — запрашивает детали сессии через /v1/sessions/details для автоопределения счета.
        """
        if not self.api_token:
            logger.error("❌ [Финам Adapter] API токен Финам / Secret Key не указан!")
            return False

        now = time_module.time()
        # Проверяем срок жизни токена: если до конца действия больше 120 секунд — повторный обмен не требуется
        if not force and self.jwt_token and self._auth_verified and (now < self.jwt_expiry - 120):
            # Периодическая сверка часов (раз в 5 минут) в фоновом режиме
            if now - self.last_clock_sync_time >= 300:
                self.sync_server_clock()
            return True

        # Случай 1: Передан уже готовый JWT токен (начинается с ey...)
        if self.api_token.startswith("ey"):
            self.jwt_token = self.api_token
            self.jwt_expiry = _extract_jwt_expiry(self.jwt_token)
            self._auth_verified = True
            exp_str = datetime.fromtimestamp(self.jwt_expiry, tz=timezone.utc).strftime("%H:%M:%S UTC")
            logger.info(f"🔑 [Финам Adapter] Использован прямой JWT токен Финам (действителен до {exp_str})")
            self._fetch_account_details_if_needed()
            self.sync_server_clock()
            return True

        # Случай 2: Секретный ключ (Secret Key / tapi_sk_...) -> запрос сессии POST /v1/sessions
        try:
            url = f"{self.BASE_URL}/sessions"
            payload = {"secret": self.api_token}
            resp = self.session.post(
                url,
                json=payload,
                headers={"Content-Type": "application/json", "Accept": "application/json"},
                timeout=10
            )

            if resp.status_code == 200:
                raw_text = resp.text.strip()
                if raw_text:
                    data = resp.json()
                    token = data.get("token")
                    if token:
                        self.jwt_token = str(token).strip()
                        self.jwt_expiry = _extract_jwt_expiry(self.jwt_token)
                        self._auth_verified = True
                        exp_str = datetime.fromtimestamp(self.jwt_expiry, tz=timezone.utc).strftime("%H:%M:%S UTC")
                        logger.info(f"🟢 [Финам Adapter] Сессионный JWT токен Финам успешно получен/обновлен! Действует до {exp_str}")

                        self._fetch_account_details_if_needed()
                        self.sync_server_clock()
                        return True

            err_text = resp.text[:300] if resp.text else f"status {resp.status_code}"
            logger.error(f"❌ [Финам Adapter] Ошибка авторизации в sessions (HTTP {resp.status_code}): {err_text}")
        except Exception as e:
            logger.error(f"❌ [Финам Adapter] Исключение при подключении к sessions: {e}")

        # Сброс токена при неудачной попытке обмена
        self.jwt_token = None
        self._auth_verified = False
        return False

    def _fetch_account_details_if_needed(self) -> None:
        """Запрашивает детали сессии для автоопределения торгового счета, если client_id не указан."""
        if self.client_id or not self.jwt_token:
            return
        try:
            det_url = f"{self.BASE_URL}/sessions/details"
            det_resp = self.session.post(
                det_url,
                json={"token": self.jwt_token},
                headers=self._headers(),
                timeout=10
            )
            if det_resp.status_code == 200:
                det_data = det_resp.json()
                accounts = det_data.get("account_ids") or det_data.get("accountIds") or det_data.get("accounts") or []
                if accounts and not self.client_id:
                    self.client_id = str(accounts[0]).strip()
                    logger.info(f"📋 [Финам Adapter] Автоматически определен счет клиента: {self.client_id}")
        except Exception as det_err:
            logger.debug(f"[Финам Adapter] Запрос деталей сессии: {det_err}")

    def get_server_clock(self) -> Optional[datetime]:
        """
        Запрашивает эталонное время торгового сервера Финам через REST API (AssetsService/Clock):
        GET /v1/assets/clock
        Спецификация: https://api.finam.ru/docs/rest/#assetsservice_clock
        Возвращает datetime в таймзоне UTC или None при ошибке/отсутствии связи.
        """
        if not self.jwt_token:
            return None
        try:
            url = f"{self.BASE_URL}/assets/clock"
            resp = self.session.get(url, headers=self._headers(), timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                raw_ts = data.get("timestamp")
                if raw_ts:
                    # Строка формата ISO 8601 (например "2026-10-27T11:14:19.123456Z" или "2026-10-27T11:14:19Z")
                    cleaned_ts = str(raw_ts).replace("Z", "+00:00")
                    server_dt = datetime.fromisoformat(cleaned_ts)
                    if server_dt.tzinfo is None:
                        server_dt = server_dt.replace(tzinfo=timezone.utc)
                    return server_dt
            elif resp.status_code == 401:
                logger.debug("[Финам Adapter] 401 при запросе assets/clock")
        except Exception as e:
            logger.debug(f"[Финам Adapter] Ошибка запроса assets/clock: {e}")
        return None

    def sync_server_clock(self, max_allowed_drift_sec: float = 5.0) -> Optional[float]:
        """
        Сверяет локальные системные часы машины с эталонным сервером Финам через AssetsService/Clock.
        Фиксирует дрифт часов (в секундах) и выдает диагностическое предупреждение при расхождении.
        """
        # Предотвращаем спам запросами часов чаще, чем раз в 5 минут
        now = time_module.time()
        if self.clock_drift_seconds is not None and (now - self.last_clock_sync_time < 300):
            return self.clock_drift_seconds

        server_dt = self.get_server_clock()
        if not server_dt:
            return None

        local_dt = datetime.now(timezone.utc)
        drift = (server_dt - local_dt).total_seconds()
        self.clock_drift_seconds = drift
        self.last_clock_sync_time = now

        if abs(drift) > max_allowed_drift_sec:
            logger.warning(
                f"⚠️ [Финам Adapter] Рассинхронизация системных часов: локальное время хоста отличается от сервера Финам на {drift:+.1f} сек! "
                f"(Хост: {local_dt.strftime('%Y-%m-%d %H:%M:%S UTC')}, Сервер Финам: {server_dt.strftime('%Y-%m-%d %H:%M:%S UTC')}). "
                f"Рекомендуется проверить службу синхронизации времени NTP на сервере."
            )
        else:
            logger.info(
                f"⏱️ [Финам Adapter] Часы синхронизированы с сервером Финам (AssetsService/Clock): дрифт {drift:+.2f} сек "
                f"(Сервер: {server_dt.strftime('%H:%M:%S UTC')})"
            )
        return drift

    def get_synced_now(self) -> datetime:
        """
        Возвращает текущее время UTC с учетом зафиксированного сдвига часов сервера Финам.
        """
        now = datetime.now(timezone.utc)
        if self.clock_drift_seconds is not None:
            return now + timedelta(seconds=self.clock_drift_seconds)
        return now

    def _request_api(
        self,
        method: str,
        path: str,
        json_data: Any = None,
        timeout: int = 10,
        extra_headers: Optional[Dict[str, str]] = None
    ) -> Optional[requests.Response]:
        """
        Выполняет HTTP запрос к API Финам с автоматической проверкой актуальности токена,
        защитой от сброса Keep-Alive сокетов балансировщиком Envoy и повтором при HTTP 401.
        """
        self._last_error = None
        if not self.authenticate():
            self._last_error = "Не удалось подтвердить JWT авторизацию в Финам"
            return None
        url = f"{self.BASE_URL}/{path.lstrip('/')}"
        headers = self._headers()
        if extra_headers:
            headers.update(extra_headers)

        for attempt in range(2):
            try:
                resp = self.session.request(method, url, json=json_data, headers=headers, timeout=timeout)
                if resp.status_code == 401:
                    logger.warning("⚠️ [Финам Adapter] Получен HTTP 401 Unauthorized (JWT истек), выполняем принудительное обновление токена...")
                    if self.authenticate(force=True):
                        headers = self._headers()
                        if extra_headers:
                            headers.update(extra_headers)
                        resp = self.session.request(method, url, json=json_data, headers=headers, timeout=timeout)
                return resp
            except (requests.exceptions.ConnectionError, requests.exceptions.ChunkedEncodingError) as conn_err:
                err_msg = f"{type(conn_err).__name__}: {conn_err}"
                self._last_error = err_msg
                logger.warning(f"⚠️ [Финам Adapter] Сброс сокета Envoy ({method} {url}, попытка {attempt + 1}): {err_msg}. Переподключение...")
                self._reset_session()
                if attempt == 1:
                    logger.error(f"[Финам Adapter] Повторный сбой соединения {method} {url}: {err_msg}")
                    return None
            except Exception as e:
                err_msg = f"{type(e).__name__}: {e}"
                self._last_error = err_msg
                logger.error(f"[Финам Adapter] Ошибка сети при запросе {method} {url}: {err_msg}")
                return None
        return None

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        """
        Запрашивает актуальный портфель и доступные средства:
        GET /v1/accounts/{account_id}
        """
        if not self.authenticate():
            return None
        if not self.client_id:
            logger.warning("⚠️ [Финам Adapter] Не указан account_id для запроса баланса")
            return None

        try:
            resp = self._request_api("GET", f"accounts/{self.client_id}", timeout=10)
            if resp is None:
                return None

            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                if not raw_text:
                    logger.warning("⚠️ [Финам Adapter] Пустой ответ (HTTP 200, 0 байт) при запросе баланса")
                    return None
                try:
                    data = resp.json()
                except Exception as json_err:
                    logger.error(f"[Финам Adapter] Ошибка парсинга JSON баланса: {json_err}. Ответ: {raw_text[:200]}")
                    return None

                rub_val = 0.0

                # 1. Раздел cash: [{"currency_code": "RUB", "units": "10000", "nanos": 0}]
                cash_items = data.get("cash", [])
                if isinstance(cash_items, list):
                    for c in cash_items:
                        if isinstance(c, dict):
                            cur = str(c.get("currency_code") or c.get("currency") or "").upper()
                            if cur == "RUB":
                                rub_val = _to_decimal(c)
                                break

                # 2. Раздел portfolio_mc / portfolio_forts (available_cash)
                if rub_val == 0.0:
                    mc = data.get("portfolio_mc", {})
                    if isinstance(mc, dict) and "available_cash" in mc:
                        rub_val = _to_decimal(mc.get("available_cash"))

                # 3. Общая оценка портфеля (equity)
                equity = _to_decimal(data.get("equity"))
                if rub_val == 0.0 and equity > 0:
                    rub_val = equity
                if equity == 0.0 and rub_val > 0:
                    equity = rub_val

                return AccountBalance(
                    currency="RUB",
                    available=rub_val,
                    blocked=max(0.0, equity - rub_val),
                    total=equity,
                    settle_terms={"T1": rub_val},
                    broker=self._broker_id
                )
            else:
                logger.error(f"[Финам Adapter] Ошибка получения баланса (HTTP {resp.status_code}): {resp.text[:300]}")
        except Exception as e:
            logger.error(f"[Финам Adapter] Исключение при получении баланса: {e}")
        return None

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[Optional[float], Optional[float]]:
        positions = self.get_positions(force_refresh=force_refresh)
        if positions is None:
            return None, None
        clean = ticker.split("@")[0].strip().upper()
        for p in positions:
            p_ticker = p.ticker.split("@")[0].strip().upper()
            if p_ticker == clean:
                return p.quantity, p.average_price
        return 0.0, 0.0

    def get_positions(self, force_refresh: bool = False) -> Optional[List[Position]]:
        """
        Запрашивает список открытых позиций по счету:
        GET /v1/accounts/{account_id}
        """
        if not self.authenticate():
            return None
        if not self.client_id:
            logger.warning("⚠️ [Финам Adapter] Не указан account_id для запроса позиций")
            return None

        try:
            resp = self._request_api("GET", f"accounts/{self.client_id}", timeout=10)
            if resp is None:
                return None

            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                if not raw_text:
                    logger.warning("⚠️ [Финам Adapter] Пустой ответ (HTTP 200, 0 байт) при запросе позиций")
                    return None
                try:
                    data = resp.json()
                except Exception as json_err:
                    logger.error(f"[Финам Adapter] Ошибка парсинга JSON позиций: {json_err}. Ответ: {raw_text[:200]}")
                    return None

                positions_raw = data.get("positions", []) if isinstance(data, dict) else []
                positions = []
                for pos in (positions_raw if isinstance(positions_raw, list) else []):
                    if not isinstance(pos, dict):
                        continue
                    raw_sym = str(pos.get("symbol") or pos.get("securityCode") or "").strip().upper()
                    ticker = raw_sym.split("@")[0]
                    if not ticker:
                        continue
                    qty = _to_decimal(pos.get("quantity"))
                    avg_p = _to_decimal(pos.get("average_price"))
                    cur_p = _to_decimal(pos.get("current_price")) or avg_p
                    pnl = _to_decimal(pos.get("unrealized_pnl"))
                    positions.append(Position(
                        ticker=ticker,
                        quantity=qty,
                        average_price=avg_p,
                        current_price=cur_p,
                        unrealized_pnl=pnl,
                        currency="RUB",
                        broker=self._broker_id
                    ))
                return positions
            else:
                logger.error(f"[Финам Adapter] Ошибка получения позиций (HTTP {resp.status_code}): {resp.text[:300]}")
                return None
        except Exception as e:
            logger.error(f"[Финам Adapter] Исключение при получении позиций: {e}")
            return None

    def get_ticker_info(self, ticker: str) -> Optional[TickerInfo]:
        clean = ticker.split("@")[0].strip().upper()
        if clean in self._ticker_info_cache:
            return self._ticker_info_cache[clean]

        known_lot = KNOWN_LOT_SIZES.get(clean)

        # 1. Приоритетный источник актуальной спецификации — официальный MOEX ISS API
        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = requests.get(url, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                sec = data.get("securities", {}).get("data", [])
                cols = data.get("securities", {}).get("columns", [])
                if sec and cols:
                    row = dict(zip(cols, sec[0]))
                    raw_lot = row.get("LOTSIZE")
                    lot = int(raw_lot) if raw_lot is not None and int(raw_lot) > 0 else (known_lot or 1)
                    step = float(row.get("MINSTEP", 0.01))
                    scale = int(row.get("DECIMALS", 2))
                    short_name = str(row.get("SHORTNAME") or clean)
                    info = TickerInfo(
                        ticker=clean,
                        lot_size=lot,
                        price_step=step,
                        price_scale=scale,
                        can_short=True,
                        class_code="TQBR",
                        name=short_name
                    )
                    self._ticker_info_cache[clean] = info
                    return info
        except Exception as e:
            logger.debug(f"[Финам Adapter] Ошибка запроса MOEX ISS для {clean}: {e}")

        # 2. Резервное получение через API Финам
        if self.authenticate():
            try:
                symbol = f"{clean}@MISX"
                # Пробуем эндпоинты instruments / assets
                resp = self._request_api("GET", f"instruments/{symbol}", timeout=5)
                if not resp or resp.status_code != 200:
                    resp = self._request_api("GET", f"assets/{symbol}", timeout=5)
                if resp and resp.status_code == 200:
                    raw_text = resp.text.strip() if resp.text else ""
                    if raw_text:
                        item = resp.json()
                        raw_lot = item.get("lot_size") or item.get("lotSize")
                        lot_val = int(_to_decimal(raw_lot)) if raw_lot else (known_lot or 1)
                        if lot_val <= 0:
                            lot_val = known_lot or 1
                        info = TickerInfo(
                            ticker=clean,
                            lot_size=lot_val,
                            price_step=float(_to_decimal(item.get("min_step") or item.get("minStep") or 0.01)),
                            price_scale=int(_to_decimal(item.get("decimals") or item.get("scale") or 2)),
                            can_short=bool(item.get("short_enabled", True)),
                            class_code="TQBR",
                            name=str(item.get("name") or clean)
                        )
                        self._ticker_info_cache[clean] = info
                        return info
            except Exception:
                pass

        default_info = TickerInfo(ticker=clean, lot_size=known_lot or 1, price_step=0.01, price_scale=2, class_code="TQBR")
        self._ticker_info_cache[clean] = default_info
        return default_info

    def get_ticker_price(self, ticker: str) -> Optional[float]:
        clean = ticker.split("@")[0].strip().upper()
        symbol = f"{clean}@MISX"

        # 0. Приоритетный источник: мгновенная тиковая цена из WebSocket стрима Финам
        now = time_module.time()
        if self._cached_stream_price and self._cached_stream_price > 0:
            if (now - self._cached_stream_price_time) <= 15.0:
                return self._cached_stream_price

        # 1. Запасной источник: котировка из Trade API Финам через REST
        if self.authenticate():
            try:
                resp = self._request_api("GET", f"instruments/{symbol}/quotes/latest", timeout=5)
                if resp and resp.status_code == 200:
                    data = resp.json()
                    p = data.get("price") or data.get("last") or data.get("close")
                    if isinstance(data.get("quote"), dict):
                        p = p or data["quote"].get("price") or data["quote"].get("last")
                    if p:
                        val = float(_to_decimal(p))
                        if val > 0:
                            return val
            except Exception as e:
                logger.debug(f"[Финам Adapter] quotes/latest для {symbol}: {e}")

            try:
                resp = self._request_api("GET", f"instruments/{symbol}/orderbook", timeout=5)
                if resp and resp.status_code == 200:
                    ob = resp.json()
                    bids = ob.get("bids", [])
                    asks = ob.get("asks", [])
                    b_p = float(_to_decimal(bids[0].get("price") if isinstance(bids[0], dict) else bids[0][0])) if bids else 0.0
                    a_p = float(_to_decimal(asks[0].get("price") if isinstance(asks[0], dict) else asks[0][0])) if asks else 0.0
                    if b_p > 0 and a_p > 0:
                        return (b_p + a_p) / 2.0
                    elif b_p > 0:
                        return b_p
                    elif a_p > 0:
                        return a_p
            except Exception as e:
                logger.debug(f"[Финам Adapter] orderbook для {symbol}: {e}")

        # 2. Резервный источник: котировка MOEX ISS
        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}.json"
            resp = requests.get(url, timeout=5)
            if resp.status_code == 200:
                data = resp.json()
                md = data.get("marketdata", {}).get("data", [])
                cols = data.get("marketdata", {}).get("columns", [])
                if md and cols:
                    row = dict(zip(cols, md[0]))
                    p = row.get("LAST") or row.get("LCURRENTPRICE")
                    if p and float(p) > 0:
                        return float(p)
        except Exception:
            pass
        return None

    def get_candles(self, ticker: str, interval_minutes: int = 5, count: int = 100) -> Optional[List[Dict[str, Any]]]:
        clean = ticker.split("@")[0].strip().upper()
        # Для таймфреймов, отсутствующих в MOEX ISS (M5, M15, M30), запрашиваем M1 и точно агрегируем в нужный интервал
        needs_resampling = interval_minutes in (2, 3, 5, 15, 30) or (interval_minutes > 1 and interval_minutes not in (10, 60, 1440))
        target_interval = interval_minutes

        if needs_resampling or interval_minutes <= 1:
            moex_interval = 1
            needed_raw = min(count * target_interval if needs_resampling else count, 3500)
        elif interval_minutes == 10:
            moex_interval = 10
            needed_raw = min(count, 1000)
        elif interval_minutes == 60:
            moex_interval = 60
            needed_raw = min(count, 1000)
        else:
            moex_interval = 24
            needed_raw = min(count, 500)

        try:
            url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{clean}/candles.json"
            all_raw_bars: List[Dict[str, Any]] = []
            start_offset = 0

            # Используем iss.reverse=true, чтобы ВСЕГДА гарантированно начинать с текущей минуты
            while len(all_raw_bars) < needed_raw:
                params = {"interval": moex_interval, "iss.reverse": "true", "start": start_offset}
                resp = requests.get(url, params=params, timeout=10)
                if not resp or resp.status_code != 200:
                    break
                data = resp.json()
                cd = data.get("candles", {}).get("data", [])
                cols = data.get("candles", {}).get("columns", [])
                if not cd or not cols:
                    break
                for row in cd:
                    d_row = dict(zip(cols, row))
                    t_val = d_row.get("begin")
                    iso_time = ""
                    if t_val:
                        try:
                            # MOEX ISSbegin format is 'YYYY-MM-DD HH:MM:SS' in Moscow Time (UTC+3)
                            # Конвертируем в единый UTC ISO формат (YYYY-MM-DDTHH:MM:SSZ)
                            dt_msk = datetime.strptime(str(t_val)[:19], "%Y-%m-%d %H:%M:%S")
                            dt_utc = dt_msk - timedelta(hours=3)
                            iso_time = dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
                        except Exception:
                            iso_time = str(t_val)

                    all_raw_bars.append({
                        "time": iso_time,
                        "open": float(d_row.get("open", 0) or 0),
                        "high": float(d_row.get("high", 0) or 0),
                        "low": float(d_row.get("low", 0) or 0),
                        "close": float(d_row.get("close", 0) or 0),
                        "volume": int(d_row.get("volume", 0) or 0)
                    })
                if len(cd) < 500:
                    break
                start_offset += len(cd)

            if not all_raw_bars:
                return None

            all_raw_bars.sort(key=lambda b: str(b.get("time") or ""))

            if needs_resampling:
                buckets: Dict[str, Dict[str, Any]] = {}
                for c in all_raw_bars:
                    t_str = c.get("time")
                    if not t_str:
                        continue
                    try:
                        clean_t = str(t_str).replace("Z", "").replace("T", " ")
                        dt = datetime.strptime(clean_t[:19], "%Y-%m-%d %H:%M:%S")
                        m = (dt.minute // target_interval) * target_interval
                        b_dt = dt.replace(minute=m, second=0)
                        b_key = b_dt.strftime("%Y-%m-%dT%H:%M:%SZ")

                        o = c["open"]
                        h = c["high"]
                        l = c["low"]
                        cl = c["close"]
                        v = c["volume"]

                        if b_key not in buckets:
                            buckets[b_key] = {
                                "time": b_key,
                                "open": o,
                                "high": h,
                                "low": l,
                                "close": cl,
                                "volume": v
                            }
                        else:
                            b = buckets[b_key]
                            b["high"] = max(b["high"], h)
                            b["low"] = min(b["low"], l)
                            b["close"] = cl
                            b["volume"] += v
                    except Exception:
                        continue

                final_bars = list(buckets.values())
                final_bars.sort(key=lambda b: str(b.get("time") or ""))
                return final_bars[-count:] if len(final_bars) > count else final_bars
            else:
                return all_raw_bars[-count:] if len(all_raw_bars) > count else all_raw_bars
        except Exception as e:
            logger.debug(f"[Финам Adapter] Ошибка загрузки свечей для {clean}: {e}")
            return None

    def place_market_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        return self._send_order(ticker, side, OrderType.MARKET, quantity, price=None, client_order_id=client_order_id)

    def place_limit_order(
        self,
        ticker: str,
        side: OrderSide,
        quantity: int,
        price: float,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        return self._send_order(ticker, side, OrderType.LIMIT, quantity, price=price, client_order_id=client_order_id)

    def _send_order(
        self,
        ticker: str,
        side: OrderSide,
        order_type: OrderType,
        quantity: int,
        price: Optional[float] = None,
        client_order_id: Optional[str] = None
    ) -> OrderResult:
        """
        Выставление торговой заявки в Finam Invest API:
        POST /v1/accounts/{account_id}/orders
        """
        if not self.authenticate():
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or "",
                status=OrderStatus.REJECTED,
                error_message="Не удалось авторизоваться в Финам Invest API",
                broker=self._broker_id
            )
        if not self.client_id:
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=client_order_id or "",
                status=OrderStatus.REJECTED,
                error_message="Не указан account_id для выставления заявки в Финам",
                broker=self._broker_id
            )

        # Финам строго требует: длина client_order_id не должна превышать 20 символов
        raw_cid = client_order_id or uuid.uuid4().hex[:16]
        cid = raw_cid.replace("-", "")[:20]

        clean = ticker.split("@")[0].strip().upper()
        symbol = f"{clean}@MISX" if "@" not in ticker else ticker
        side_val = "SIDE_BUY" if side.is_buy() else "SIDE_SELL"
        type_val = "ORDER_TYPE_LIMIT" if order_type == OrderType.LIMIT else "ORDER_TYPE_MARKET"

        info = self.get_ticker_info(clean)
        scale = info.price_scale if info else 2
        lot_sz = max(1, int(info.lot_size or 1)) if info else 1

        # Гарантируем кратность объёма лоту биржи (например, для SGZH 1 лот = 100 шт.)
        if quantity < lot_sz:
            adj_quantity = lot_sz
        else:
            adj_quantity = max(lot_sz, (quantity // lot_sz) * lot_sz)

        payload: Dict[str, Any] = {
            "symbol": symbol,
            "quantity": {"value": str(adj_quantity)},
            "side": side_val,
            "type": type_val,
            "time_in_force": "TIME_IN_FORCE_DAY",
            "client_order_id": cid
        }
        if order_type == OrderType.LIMIT:
            if price is None or price <= 0:
                cur_p = self.get_ticker_price(clean)
                if cur_p and cur_p > 0:
                    price = cur_p
            if price is not None and price > 0:
                payload["limit_price"] = {"value": f"{price:.{scale}f}"}

        try:
            resp = self._request_api(
                "POST",
                f"accounts/{self.client_id}/orders",
                json_data=payload,
                timeout=10,
                extra_headers={"Connection": "close"}
            )
            if resp is None:
                network_err = f"Ошибка сети Финам: {self._last_error or 'разрыв соединения / таймаут сокета'}"
                logger.error(f"❌ [Финам Adapter] {network_err}")
                return OrderResult(
                    success=False,
                    order_id="",
                    client_order_id=cid,
                    status=OrderStatus.REJECTED,
                    error_message=network_err,
                    broker=self._broker_id
                )

            if resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                res = {}
                if raw_text:
                    try:
                        res = resp.json()
                    except Exception:
                        pass
                oid = str(res.get("order_id") or res.get("orderId") or cid)
                logger.info(f"⚡ [Финам Adapter] Заявка {side.value} {adj_quantity} {clean} отправлена! [ID: {oid}]")
                return OrderResult(
                    success=True,
                    order_id=oid,
                    client_order_id=cid,
                    status=OrderStatus.NEW,
                    executed_qty=0.0,
                    avg_price=price or 0.0,
                    broker=self._broker_id,
                    raw_data=res
                )
            else:
                err_msg = ""
                try:
                    err_json = resp.json()
                    if isinstance(err_json, dict):
                        msg = err_json.get("message") or err_json.get("error") or err_json.get("description")
                        code = err_json.get("code")
                        if msg:
                            err_msg = f"{msg} (код {code})" if code is not None else str(msg)
                        else:
                            err_msg = json.dumps(err_json, ensure_ascii=False)
                except Exception:
                    err_msg = resp.text[:300] if resp.text else f"status {resp.status_code}"
                if not err_msg:
                    err_msg = f"HTTP {resp.status_code}"

                logger.error(f"❌ [Финам Adapter] Ошибка создания заявки (HTTP {resp.status_code}): {err_msg}")
                return OrderResult(
                    success=False,
                    order_id="",
                    client_order_id=cid,
                    status=OrderStatus.REJECTED,
                    error_message=f"Ошибка Финам (HTTP {resp.status_code}): {err_msg}",
                    broker=self._broker_id
                )
        except Exception as e:
            return OrderResult(
                success=False,
                order_id="",
                client_order_id=cid,
                status=OrderStatus.REJECTED,
                error_message=str(e),
                broker=self._broker_id
            )

    def cancel_order(self, order_id: str) -> bool:
        """
        Отмена заявки:
        DELETE /v1/accounts/{account_id}/orders/{order_id}
        """
        if not self.authenticate() or not self.client_id:
            return False
        try:
            resp = self._request_api("DELETE", f"accounts/{self.client_id}/orders/{order_id}", timeout=10)
            return bool(resp and resp.status_code == 200)
        except Exception:
            return False

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        """
        Проверка статуса заявки:
        1. Прямой запрос GET /v1/accounts/{account_id}/orders/{order_id}
        2. Резервный поиск по списку всех заявок счета GET /v1/accounts/{account_id}/orders
        """
        if not self.authenticate() or not self.client_id or not order_id:
            return None
        data = None
        clean_id = str(order_id).strip()
        c_target = str(client_order_id or clean_id).strip()

        # 1. Попытка прямого запроса
        try:
            resp = self._request_api("GET", f"accounts/{self.client_id}/orders/{clean_id}", timeout=8)
            if resp and resp.status_code == 200:
                raw_text = resp.text.strip() if resp.text else ""
                if raw_text:
                    data = resp.json()
        except Exception:
            pass

        # 2. Резервный поиск по списку всех заявок счёта
        if not data or not isinstance(data, dict):
            try:
                resp = self._request_api("GET", f"accounts/{self.client_id}/orders", timeout=10)
                if resp and resp.status_code == 200:
                    raw_text = resp.text.strip() if resp.text else ""
                    if raw_text:
                        raw_json = resp.json()
                        orders = raw_json.get("orders", []) if isinstance(raw_json, dict) else (raw_json if isinstance(raw_json, list) else [])
                        for o in (orders if isinstance(orders, list) else []):
                            if not isinstance(o, dict):
                                continue
                            oid = str(o.get("order_id") or o.get("orderId") or "").strip()
                            cid = str(o.get("client_order_id") or o.get("clientOrderId") or "").strip()
                            if oid == clean_id or cid == clean_id or (c_target and cid == c_target):
                                data = o
                                break
            except Exception:
                pass

        if not data or not isinstance(data, dict):
            return None

        raw_status = str(data.get("status") or "").upper()
        status = OrderStatus.UNKNOWN
        if "FILLED" in raw_status and "PARTIAL" not in raw_status:
            status = OrderStatus.FILLED
        elif "PARTIAL" in raw_status:
            status = OrderStatus.PARTIALLY_FILLED
        elif "CANCEL" in raw_status:
            status = OrderStatus.CANCELLED
        elif "REJECT" in raw_status:
            status = OrderStatus.REJECTED
        elif "NEW" in raw_status or "ACTIVE" in raw_status or "PLACED" in raw_status:
            status = OrderStatus.NEW

        exec_qty = _to_decimal(data.get("executed_quantity") or data.get("filled_quantity") or 0.0)
        avg_p = _to_decimal(data.get("average_price") or data.get("price") or 0.0)

        return OrderResult(
            success=True,
            order_id=str(data.get("order_id") or data.get("orderId") or clean_id),
            client_order_id=str(client_order_id or data.get("client_order_id") or data.get("clientOrderId") or clean_id),
            status=status,
            executed_qty=exec_qty,
            avg_price=avg_p,
            broker=self._broker_id,
            raw_data=data
        )

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        """
        Получение списка активных заявок по счету:
        GET /v1/accounts/{account_id}/orders
        """
        if not self.authenticate() or not self.client_id:
            return []
        try:
            resp = self._request_api("GET", f"accounts/{self.client_id}/orders", timeout=10)
            if resp is None or resp.status_code != 200:
                return []
            raw_text = resp.text.strip() if resp.text else ""
            if not raw_text:
                return []
            try:
                data = resp.json()
            except Exception:
                return []
            orders = data.get("orders", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
            clean = (ticker or "").split("@")[0].strip().upper()
            results = []
            for o in (orders if isinstance(orders, list) else []):
                sym = str(o.get("symbol") or "").split("@")[0].strip().upper()
                if clean and sym != clean:
                    continue
                oid = str(o.get("order_id") or o.get("orderId") or "")
                results.append(OrderResult(
                    success=True,
                    order_id=oid,
                    client_order_id=str(o.get("client_order_id") or oid),
                    status=OrderStatus.NEW,
                    broker=self._broker_id,
                    raw_data=o
                ))
            return results
        except Exception as e:
            logger.debug(f"[Финам Adapter] Ошибка запроса активных заявок: {e}")
        return []

    def get_trading_schedule(self, ticker: str, class_code: str = "TQBR") -> Optional[Dict[str, Any]]:
        """
        Запрашивает расписание торгов инструмента через Finam AssetsService/Schedule (кэш 60 сек).
        Документация: https://api.finam.ru/docs/rest/assetsservice_schedule.md
        """
        if not self.authenticate():
            return None
        clean = ticker.split("@")[0].strip().upper()
        now_ts = time_module.time()
        if not hasattr(self, "_schedule_cache"):
            self._schedule_cache = {}

        cached = self._schedule_cache.get(clean)
        if cached and (now_ts - cached[0] < 60.0):
            return cached[1]

        symbol = f"{clean}@MISX"
        try:
            resp = self._request_api("GET", f"assets/{symbol}/schedule", timeout=6)
            if resp and resp.status_code == 200:
                data = resp.json()
                self._schedule_cache[clean] = (now_ts, data)
                return data
        except Exception as e:
            logger.debug(f"[Финам Adapter] Ошибка запроса расписания {symbol}: {e}")
        return cached[1] if cached else None

    def is_trading_available(self, ticker: Optional[str] = None) -> Tuple[bool, str]:
        """
        Проверяет доступность торговой сессии через Finam AssetsService / MOEX ISS.
        """
        clean = (ticker or "SBER").split("@")[0].strip().upper()
        sched = self.get_trading_schedule(clean, "TQBR")
        if sched and isinstance(sched, dict):
            # Проверяем сессии Финам
            sessions = sched.get("sessions") or sched.get("schedule", [])
            if sessions and isinstance(sessions, list):
                now_utc = datetime.now(timezone.utc)
                now_t = now_utc.time()
                for s in sessions:
                    st_str = s.get("start") or s.get("startDate")
                    et_str = s.get("end") or s.get("endDate")
                    if st_str and et_str:
                        try:
                            st_dt = datetime.fromisoformat(st_str.replace("Z", "+00:00")).astimezone(timezone.utc).time()
                            et_dt = datetime.fromisoformat(et_str.replace("Z", "+00:00")).astimezone(timezone.utc).time()
                            if (st_dt <= et_dt and st_dt <= now_t <= et_dt) or (st_dt > et_dt and (now_t >= st_dt or now_t <= et_dt)):
                                return True, "Финам API: торговая сессия открыта"
                        except Exception:
                            pass

        # Резервный источник: проверка через MOEX ISS
        try:
            from ..utils import get_moex_trading_status
        except ImportError:
            try:
                from utils import get_moex_trading_status
            except ImportError:
                get_moex_trading_status = None

        if get_moex_trading_status:
            moex_st, moex_sess = get_moex_trading_status(clean, "TQBR")
            if moex_st in ("T", "A"):
                return True, f"MOEX ISS: торги активны (статус {moex_st}, сессия {moex_sess or '1'})"
            elif moex_st == "N":
                return False, "MOEX ISS: торги закрыты (статус N)"

        return True, "Сессия открыта"
