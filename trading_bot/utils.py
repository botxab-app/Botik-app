# trading_bot/utils.py
# Вспомогательные утилиты: проверка тикеров, предложения похожих тикеров и другие

try:
    import requests
except ImportError:
    try:
        from .http_client import requests
    except ImportError:
        from http_client import requests
from typing import Optional, Dict, List, Tuple, Any
from datetime import datetime, timezone, timedelta
from email.utils import parsedate_to_datetime
import threading
import time as time_module

try:
    from .common import logger
except ImportError:
    from common import logger


_FUTURES_BOARD_ALIASES = ("SPBFUT", "RFUD", "FORTS", "FUT")
_MOEX_FUTURES_SPEC_CACHE: Dict[str, Tuple[float, Dict[str, Any]]] = {}
_MOEX_FUTURES_SPEC_TTL = 300.0  # 5 минут
_EXCHANGE_CLOCK_OFFSET_SEC: float = 0.0
_EXCHANGE_CLOCK_MAX_DRIFT_SEC: float = 600.0  # Защита от некорректных заголовков (±10 мин)
_MSK_TZ = timezone(timedelta(hours=3))


def get_exchange_clock_offset_sec() -> float:
    """Возвращает измеренное смещение серверного времени биржи относительно локальных часов (в секундах)."""
    return float(_EXCHANGE_CLOCK_OFFSET_SEC or 0.0)


def set_exchange_clock_offset_sec(offset_sec: float) -> None:
    """Явная установка смещения часов биржевого сервера (в секундах)."""
    global _EXCHANGE_CLOCK_OFFSET_SEC
    val = float(offset_sec or 0.0)
    if abs(val) <= _EXCHANGE_CLOCK_MAX_DRIFT_SEC:
        _EXCHANGE_CLOCK_OFFSET_SEC = val


def update_exchange_clock_offset_from_response(
    resp: Any = None,
    md_row: Optional[Dict[str, Any]] = None,
    local_now_utc: Optional[datetime] = None,
    payload: Optional[Dict[str, Any]] = None,
) -> Optional[float]:
    """
    Обновляет смещение времени биржевого сервера (server_utc - local_utc) по:
    1) полю SYSTIME из блока marketdata MOEX ISS ('YYYY-MM-DD HH:MM:SS' МСК UTC+3);
    2) HTTP-заголовку Date ответа биржи/брокера (RFC 2822 UTC).
    """
    global _EXCHANGE_CLOCK_OFFSET_SEC
    ref_local = local_now_utc or datetime.now(timezone.utc)
    if ref_local.tzinfo is None:
        ref_local = ref_local.replace(tzinfo=timezone.utc)

    if md_row is None and isinstance(payload, dict):
        md_block = payload.get("marketdata") or {}
        md_cols = md_block.get("columns") or []
        md_data = md_block.get("data") or []
        if md_cols and md_data and isinstance(md_data[0], (list, tuple)):
            md_row = dict(zip(md_cols, md_data[0]))

    server_utc: Optional[datetime] = None
    if isinstance(md_row, dict):
        raw_sys = str(md_row.get("SYSTIME") or "").strip()
        if raw_sys and ("-" in raw_sys and ":" in raw_sys):
            try:
                dt_msk = datetime.fromisoformat(raw_sys.replace("Z", "+00:00"))
                if dt_msk.tzinfo is None:
                    dt_msk = dt_msk.replace(tzinfo=_MSK_TZ)
                server_utc = dt_msk.astimezone(timezone.utc)
            except Exception:
                server_utc = None

    if server_utc is None and resp is not None:
        headers = getattr(resp, "headers", None)
        if headers and hasattr(headers, "get"):
            date_hdr = headers.get("Date") or headers.get("date")
            if date_hdr:
                try:
                    dt_hdr = parsedate_to_datetime(str(date_hdr))
                    if dt_hdr is not None:
                        if dt_hdr.tzinfo is None:
                            dt_hdr = dt_hdr.replace(tzinfo=timezone.utc)
                        server_utc = dt_hdr.astimezone(timezone.utc)
                except Exception:
                    server_utc = None

    if server_utc is not None:
        offset = (server_utc - ref_local).total_seconds()
        if abs(offset) <= _EXCHANGE_CLOCK_MAX_DRIFT_SEC:
            _EXCHANGE_CLOCK_OFFSET_SEC = float(offset)
            return _EXCHANGE_CLOCK_OFFSET_SEC
    return None


def get_exchange_now_utc(now_utc: Optional[datetime] = None, adapter: Optional[Any] = None) -> datetime:
    """
    Возвращает текущее время UTC, синхронизированное с часами биржевого сервера / адаптера брокера.
    При переданном явном now_utc возвращает его без смещения.
    """
    if now_utc is not None:
        return now_utc if now_utc.tzinfo is not None else now_utc.replace(tzinfo=timezone.utc)
    if adapter is not None:
        srv_fn = getattr(adapter, "get_server_time_utc", None)
        if callable(srv_fn):
            try:
                srv_dt = srv_fn()
                if isinstance(srv_dt, datetime):
                    return srv_dt if srv_dt.tzinfo is not None else srv_dt.replace(tzinfo=timezone.utc)
            except Exception:
                pass
        ad_off = getattr(adapter, "exchange_clock_offset_sec", None)
        if ad_off is not None:
            try:
                return datetime.now(timezone.utc) + timedelta(seconds=float(ad_off))
            except Exception:
                pass
    return datetime.now(timezone.utc) + timedelta(seconds=float(_EXCHANGE_CLOCK_OFFSET_SEC or 0.0))


def _is_futures_board(class_code: Optional[str]) -> bool:
    return str(class_code or "").strip().upper() in _FUTURES_BOARD_ALIASES


def _calc_decimals_from_step(step: Optional[float], fallback: int = 2) -> int:
    if not step or step <= 0:
        return fallback
    s = f"{float(step):.8f}".rstrip("0")
    if "." in s:
        return len(s.split(".")[1])
    return 0


def _build_moex_iss_security_url(ticker: str, class_code: str = "TQBR") -> str:
    clean = str(ticker or "").strip().upper()
    if _is_futures_board(class_code):
        return f"https://iss.moex.com/iss/engines/futures/markets/forts/boards/rfud/securities/{clean}.json"
    board = str(class_code or "tqbr").strip().lower() or "tqbr"
    return f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/{board}/securities/{clean}.json"


def _build_moex_iss_list_url(class_code: str = "TQBR") -> str:
    if _is_futures_board(class_code):
        return "https://iss.moex.com/iss/engines/futures/markets/forts/boards/rfud/securities.json"
    board = str(class_code or "tqbr").strip().lower() or "tqbr"
    return f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/{board}/securities.json"


def get_futures_spec_moex(ticker: str, force_refresh: bool = False) -> Optional[Dict[str, Any]]:
    """
    Загружает официальную спецификацию фьючерса FORTS из MOEX ISS (boards/RFUD):
    - price_step (MINSTEP), step_price (STEPPRICE в ₽), price_scale (DECIMALS)
    - initial_margin_buy / initial_margin_sell (INITIALMARGIN в ₽)
    - expiration_date (LASTTRADEDATE / MATDATE), basic_asset (ASSETCODE)
    - last_price / settle_price, trading_status
    Кэшируется на 5 минут.
    """
    clean = str(ticker or "").strip().upper()
    if not clean:
        return None
    now_ts = time_module.time()
    cached = _MOEX_FUTURES_SPEC_CACHE.get(clean)
    if not force_refresh and cached and (now_ts - cached[0]) < _MOEX_FUTURES_SPEC_TTL:
        return dict(cached[1])

    url = _build_moex_iss_security_url(clean, class_code="SPBFUT")
    try:
        resp = requests.get(
            url,
            params={"iss.meta": "off", "iss.only": "securities,marketdata"},
            timeout=6,
        )
        if resp.status_code != 200:
            return dict(cached[1]) if cached else None
        data = resp.json()
        sec_block = data.get("securities", {})
        sec_cols = sec_block.get("columns", [])
        sec_rows = sec_block.get("data", [])
        if not sec_rows or not sec_cols:
            return None

        sec = dict(zip(sec_cols, sec_rows[0]))
        md_block = data.get("marketdata", {})
        md_cols = md_block.get("columns", [])
        md_rows = md_block.get("data", [])
        md = dict(zip(md_cols, md_rows[0])) if (md_rows and md_cols) else {}
        update_exchange_clock_offset_from_response(resp=resp, md_row=md)

        min_step = safe_float(sec.get("MINSTEP"), 0.0)
        step_price = safe_float(sec.get("STEPPRICE"), 0.0)
        raw_decimals = sec.get("DECIMALS")
        decimals = (
            int(raw_decimals)
            if raw_decimals is not None
            else (_calc_decimals_from_step(min_step, 0) if min_step > 0 else 0)
        )
        initial_margin = safe_float(sec.get("INITIALMARGIN"), 0.0)
        exp_date = str(sec.get("LASTTRADEDATE") or sec.get("MATDATE") or "").strip() or None
        basic_asset = str(sec.get("ASSETCODE") or "").strip().upper() or None
        shortname = str(sec.get("SHORTNAME") or sec.get("SECNAME") or clean).strip()
        last_price = safe_float(md.get("LAST") or md.get("LCURRENTPRICE") or sec.get("PREVSETTLEPRICE"), 0.0)
        settle_price = safe_float(sec.get("PREVSETTLEPRICE") or md.get("SETTLEPRICE"), 0.0)
        trading_status = str(md.get("TRADINGSTATUS") or "").strip().upper() or None

        spec = {
            "ticker": clean,
            "shortname": shortname,
            "class_code": "SPBFUT",
            "board": str(sec.get("BOARDID") or "RFUD").strip().upper() or "RFUD",
            "lot_size": 1,  # Заявки на FORTS выставляются в контрактах (1 контракт = 1 лот)
            "lot_volume": max(1, safe_int(sec.get("LOTVOLUME"), 1)),
            "price_step": min_step if min_step > 0 else None,
            "step_price": step_price if step_price > 0 else None,
            "price_scale": max(0, decimals),
            "initial_margin_buy": initial_margin if initial_margin > 0 else None,
            "initial_margin_sell": initial_margin if initial_margin > 0 else None,
            "expiration_date": exp_date,
            "basic_asset": basic_asset,
            "last_price": last_price if last_price > 0 else None,
            "settle_price": settle_price if settle_price > 0 else None,
            "trading_status": trading_status,
        }
        _MOEX_FUTURES_SPEC_CACHE[clean] = (now_ts, spec)
        return dict(spec)
    except Exception as e:
        logger.debug(f"[MOEX ISS FORTS] Ошибка загрузки спецификации {clean}: {e}")
        return dict(cached[1]) if cached else None


def check_ticker_exists(ticker: str, class_code: str = "TQBR") -> Tuple[bool, Optional[Dict]]:
    """
    Проверяет существование тикера на MOEX.
    Поддерживает акции (TQBR) и фьючерсы FORTS (SPBFUT/RFUD), а также режим AUTO.
    """
    clean = str(ticker or "").strip().upper()
    if not clean:
        return False, None

    mode = str(class_code or "TQBR").strip().upper()
    boards_to_check = ["TQBR", "SPBFUT"] if mode == "AUTO" else [mode]

    for board_code in boards_to_check:
        if _is_futures_board(board_code):
            spec = get_futures_spec_moex(clean)
            if spec:
                return True, {
                    "shortname": spec["shortname"],
                    "lotSize": spec["lot_size"],
                    "priceStep": spec["price_step"],
                    "stepPrice": spec["step_price"],
                    "decimals": spec["price_scale"],
                    "initialMargin": spec["initial_margin_buy"],
                    "expirationDate": spec["expiration_date"],
                    "basicAsset": spec["basic_asset"],
                    "board": spec["board"],
                    "classCode": "SPBFUT",
                }
            continue

        try:
            url = _build_moex_iss_security_url(clean, class_code=board_code)
            params = {'iss.meta': 'off', 'iss.only': 'securities'}
            response = requests.get(url, params=params, timeout=10)

            if response.status_code == 200:
                data = response.json()
                securities = data.get('securities', {})
                rows = securities.get('data', [])

                if rows and len(rows) > 0:
                    columns = securities.get('columns', [])
                    row = dict(zip(columns, rows[0]))
                    info: Dict[str, Any] = {
                        'shortname': row.get('SHORTNAME') or clean,
                        'lotSize': int(row.get('LOTSIZE')) if row.get('LOTSIZE') else 1,
                        'board': row.get('BOARDID') or board_code or 'TQBR',
                        'classCode': str(row.get('BOARDID') or board_code or 'TQBR').upper(),
                    }
                    raw_step = row.get('MINSTEP') or row.get('STEPPRICET')
                    info['priceStep'] = float(raw_step) if raw_step else None
                    if row.get('DECIMALS') is not None:
                        info['decimals'] = int(row['DECIMALS'])
                    return True, info
        except Exception as e:
            logger.error(f"Ошибка при проверке тикера {clean} ({board_code}): {e}")

    return False, None


def suggest_similar_tickers(ticker: str, class_code: str = "TQBR") -> List[str]:
    """Предлагает похожие тикеры для исправления опечаток (TQBR или FORTS RFUD)."""
    try:
        url = _build_moex_iss_list_url(class_code=class_code)
        params = {'iss.meta': 'off', 'iss.only': 'securities', 'limit': 150}
        response = requests.get(url, params=params, timeout=10)

        if response.status_code == 200:
            data = response.json()
            securities = data.get('securities', {})
            rows = securities.get('data', [])
            columns = securities.get('columns', [])

            if rows and 'SECID' in columns:
                idx = columns.index('SECID')
                all_tickers = [row[idx] for row in rows if row[idx]]

                ticker_upper = ticker.upper()
                suggestions = []

                if ticker_upper in all_tickers:
                    return [ticker_upper]

                for t in all_tickers:
                    if t.startswith(ticker_upper[:2]) and t != ticker_upper:
                        suggestions.append(t)

                if len(suggestions) < 3:
                    for t in all_tickers:
                        if ticker_upper in t and t not in suggestions and t != ticker_upper:
                            suggestions.append(t)

                if len(suggestions) < 5:
                    for t in all_tickers:
                        if (len(t) == len(ticker_upper) and
                            sum(1 for a, b in zip(t, ticker_upper) if a == b) >= len(ticker_upper) - 1):
                            if t not in suggestions and t != ticker_upper:
                                suggestions.append(t)

                return suggestions[:5]

    except Exception as e:
        logger.error(f"Ошибка при поиске похожих тикеров: {e}")

    return []


def get_ticker_info(ticker: str, class_code: str = "TQBR") -> Optional[Dict]:
    exists, info = check_ticker_exists(ticker, class_code=class_code)
    return info if exists else None


def format_price(price: float, decimals: int = 2) -> str:
    if price is None:
        return "N/A"
    return f"{price:.{decimals}f}"


def format_percent(value: float, decimals: int = 2) -> str:
    if value is None:
        return "N/A"
    return f"{value:.{decimals}f}%"


def validate_ticker(ticker: str) -> bool:
    if not ticker:
        return False
    if not ticker.isalnum():
        return False
    if len(ticker) < 1 or len(ticker) > 10:
        return False
    return True


_MOEX_STATUS_CACHE: Dict[str, Tuple[float, Optional[str], Optional[str]]] = {}
_MOEX_STATUS_FAIL: Dict[str, float] = {}
_MOEX_STATUS_INFLIGHT: set = set()
_MOEX_STATUS_LOCK = threading.Lock()
_MOEX_STATUS_SESSION: Optional[Any] = None
_MOEX_STATUS_TTL = 30.0  # seconds
_MOEX_STATUS_FAIL_TTL = 30.0  # seconds


def _get_moex_status_session() -> Any:
    """Возвращает общую для процесса requests.Session для переиспользования TCP/TLS к iss.moex.com."""
    global _MOEX_STATUS_SESSION
    if _MOEX_STATUS_SESSION is not None:
        return _MOEX_STATUS_SESSION
    with _MOEX_STATUS_LOCK:
        if _MOEX_STATUS_SESSION is None:
            if hasattr(requests, "Session"):
                _MOEX_STATUS_SESSION = requests.Session()
            else:
                _MOEX_STATUS_SESSION = requests
        return _MOEX_STATUS_SESSION


def get_moex_trading_status(ticker: str = "SBER", class_code: str = "TQBR") -> Tuple[Optional[str], Optional[str]]:
    """
    Запрашивает актуальный статус торгов инструмента на Московской бирже через официальный ISS API.
    Поддерживает секцию акций (TQBR) и срочный рынок FORTS (SPBFUT/RFUD).
    Возвращает (TRADINGSTATUS, TRADINGSESSION):
      TRADINGSTATUS: 'T' (активно торгуется), 'N' (не торгуется), 'A' (аукцион)
      TRADINGSESSION: '1' (основная сессия), '2' (вечерняя сессия), '0' или None (закрыта)
    Успешный ответ и ошибка кэшируются на 30 секунд; параллельные запросы по одному тикеру не дублируются.
    """
    clean_ticker = (ticker or "SBER").strip().upper()
    is_fut = _is_futures_board(class_code)
    clean_board = "rfud" if is_fut else ((class_code or "TQBR").strip().lower() or "tqbr")
    cache_key = f"{clean_ticker}_{clean_board}"
    now_ts = time_module.time() if 'time_module' in globals() else datetime.now().timestamp()

    cached = _MOEX_STATUS_CACHE.get(cache_key)
    if cached and (now_ts - cached[0] < _MOEX_STATUS_TTL):
        return cached[1], cached[2]

    fail_ts = _MOEX_STATUS_FAIL.get(cache_key)
    if fail_ts is not None and (now_ts - fail_ts < _MOEX_STATUS_FAIL_TTL):
        if cached:
            return cached[1], cached[2]
        return None, None

    with _MOEX_STATUS_LOCK:
        if cache_key in _MOEX_STATUS_INFLIGHT:
            if cached:
                return cached[1], cached[2]
            return None, None
        _MOEX_STATUS_INFLIGHT.add(cache_key)

    url = f"{_build_moex_iss_security_url(clean_ticker, class_code=class_code)}?iss.meta=off&iss.only=marketdata"
    try:
        sess = _get_moex_status_session()
        resp = sess.get(url, timeout=(2, 3))
        if resp.status_code == 200:
            data = resp.json()
            md = data.get("marketdata", {})
            cols = md.get("columns", [])
            rows = md.get("data", [])
            if rows and cols:
                row_dict = dict(zip(cols, rows[0]))
                update_exchange_clock_offset_from_response(resp=resp, md_row=row_dict)
                status = str(row_dict.get("TRADINGSTATUS") or "").strip().upper() or None
                session = str(row_dict.get("TRADINGSESSION") or "").strip() or None
                _MOEX_STATUS_CACHE[cache_key] = (now_ts, status, session)
                _MOEX_STATUS_FAIL.pop(cache_key, None)
                return status, session
            update_exchange_clock_offset_from_response(resp=resp)
        # Не-200 ответ или пустой marketdata — запоминаем ошибку на 30 с, чтобы не вешать тики
        _MOEX_STATUS_FAIL[cache_key] = now_ts
    except Exception as e:
        _MOEX_STATUS_FAIL[cache_key] = now_ts
        logger.debug(f"[MOEX ISS] Ошибка запроса статуса торгов {clean_ticker} ({clean_board}): {e}")
    finally:
        with _MOEX_STATUS_LOCK:
            _MOEX_STATUS_INFLIGHT.discard(cache_key)

    # При сбое возвращаем ранее сохраненный кэш или None
    if cached:
        return cached[1], cached[2]
    return None, None


def get_market_availability(
    target_dt: Optional[datetime] = None,
    ticker: Optional[str] = None,
    class_code: str = "TQBR",
    adapter: Optional[Any] = None,
    order_type: str = "market",
):
    """
    Единая точка проверки доступности торгов для Мультика, Futures и Мартингейла:
    - Возвращает TradingSessionAvailability(available, reason, market_available, limit_available, session_key, sessions).
    - При переданном adapter делегирует в adapter.get_trading_availability(..., order_type=order_type).
    - Без адаптера (или с target_dt) использует единые правила MOEX TQBR / FORTS (МСК <-> UTC) + MOEX ISS статус.
    """
    from datetime import timezone
    try:
        from .adapters.base import TradingSessionAvailability, classify_market_msk_window
    except ImportError:
        from trading_bot.adapters.base import TradingSessionAvailability, classify_market_msk_window

    is_market = (order_type or "market").strip().lower() == "market"

    # 1. Приоритет: адаптер брокера (real-time)
    if target_dt is None and adapter is not None:
        if hasattr(adapter, "get_trading_availability"):
            try:
                try:
                    return adapter.get_trading_availability(ticker, order_type=order_type, class_code=class_code)
                except TypeError:
                    return adapter.get_trading_availability(ticker, order_type=order_type)
            except Exception as e:
                logger.debug(f"[get_market_availability] Ошибка get_trading_availability адаптера: {e}")
        if hasattr(adapter, "is_trading_available"):
            try:
                try:
                    avail, reason = adapter.is_trading_available(ticker, order_type=order_type, class_code=class_code)
                except TypeError:
                    try:
                        avail, reason = adapter.is_trading_available(ticker, order_type=order_type)
                    except TypeError:
                        avail, reason = adapter.is_trading_available(ticker)
                win_key, mkt_win, lim_win, _ = classify_market_msk_window(class_code=class_code)
                return TradingSessionAvailability(
                    available=bool(avail),
                    reason=str(reason),
                    market_available=mkt_win if avail else False,
                    limit_available=lim_win if avail else False,
                    session_key=win_key,
                )
            except Exception as e:
                logger.debug(f"[get_market_availability] Ошибка is_trading_available адаптера: {e}")

    # 2. Оценка фазы торгов по МСК (UTC+3) с учетом площадки (TQBR или FORTS) и синхронизации часов с биржей
    ref_utc = get_exchange_now_utc(target_dt, adapter=adapter)
    win_key, mkt_win, lim_win, win_label = classify_market_msk_window(ref_utc, class_code=class_code)

    # Ночь или клиринг FORTS: торги закрыты для всех заявок
    if not lim_win:
        return TradingSessionAvailability(
            available=False,
            reason=f"Торги закрыты: {win_label}",
            market_available=False,
            limit_available=False,
            session_key=win_key,
        )

    # 3. Проверка актуального статуса инструмента через MOEX ISS (для real-time)
    if target_dt is None:
        moex_status, moex_sess = get_moex_trading_status(ticker or "SBER", class_code)
        if moex_status == "N":
            return TradingSessionAvailability(
                available=False,
                reason="MOEX ISS: торги закрыты (статус N)",
                market_available=False,
                limit_available=False,
                session_key=f"{win_key}:CLOSED",
            )
        if moex_status == "A":
            return TradingSessionAvailability(
                available=(not is_market),
                reason=(
                    f"MOEX ISS: дискретный аукцион (статус A, сессия {moex_sess or '1'}) — рыночные заявки недоступны"
                    if is_market
                    else f"MOEX ISS: дискретный аукцион (статус A, лимитные заявки разрешены, сессия {moex_sess or '1'})"
                ),
                market_available=False,
                limit_available=True,
                session_key=f"{win_key}:AUCTION_A",
            )
        if moex_status == "T":
            avail = mkt_win if is_market else lim_win
            return TradingSessionAvailability(
                available=avail,
                reason=(
                    f"MOEX ISS: {win_label} — разрешены только лимитные заявки"
                    if not mkt_win
                    else f"MOEX ISS: непрерывные торги активны ({win_label})"
                ),
                market_available=mkt_win,
                limit_available=lim_win,
                session_key=win_key,
            )

    avail = mkt_win if is_market else lim_win
    return TradingSessionAvailability(
        available=avail,
        reason=(
            f"MOEX: {win_label} — разрешены только лимитные заявки"
            if not mkt_win
            else f"MOEX: {win_label}"
        ),
        market_available=mkt_win,
        limit_available=lim_win,
        session_key=win_key,
    )


def is_market_open(
    target_dt: Optional[datetime] = None,
    ticker: Optional[str] = None,
    class_code: str = "TQBR",
    adapter: Optional[Any] = None,
    order_type: str = "market",
) -> bool:
    """
    Унифицированная проверка доступности торгов на Московской бирже (TQBR / FORTS) с учётом типа заявки.
    Используется в Мультике, Futures и Мартингейле.
    """
    return bool(
        get_market_availability(
            target_dt=target_dt,
            ticker=ticker,
            class_code=class_code,
            adapter=adapter,
            order_type=order_type,
        ).available
    )


def get_current_moscow_time() -> str:
    from datetime import datetime, timezone, timedelta
    msk_tz = timezone(timedelta(hours=3))
    msk_time = datetime.now(timezone.utc).astimezone(msk_tz)
    return msk_time.strftime("%H:%M:%S")


def truncate_string(text: str, max_length: int = 50) -> str:
    if not text:
        return ""
    if len(text) <= max_length:
        return text
    return text[:max_length - 3] + "..."


def safe_float(value: Any, default: float = 0.0) -> float:
    try:
        if value is None:
            return default
        return float(value)
    except (ValueError, TypeError):
        return default


def safe_int(value: Any, default: int = 0) -> int:
    try:
        if value is None:
            return default
        return int(value)
    except (ValueError, TypeError):
        return default


def is_empty_candle(candle: Dict) -> bool:
    open_p = safe_float(candle.get('open'))
    high = safe_float(candle.get('high'))
    low = safe_float(candle.get('low'))
    close = safe_float(candle.get('close'))

    # Свеча пустая/битая только если цены отсутствуют или равны нулю
    if open_p <= 0.0 or high <= 0.0 or low <= 0.0 or close <= 0.0:
        return True

    return False
