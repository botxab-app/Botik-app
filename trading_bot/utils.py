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
from datetime import datetime
import time as time_module

try:
    from .common import logger
except ImportError:
    from common import logger


def check_ticker_exists(ticker: str) -> Tuple[bool, Optional[Dict]]:
    """Проверяет существование тикера на MOEX."""
    try:
        url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/tqbr/securities/{ticker}.json"
        params = {'iss.meta': 'off', 'iss.only': 'securities'}
        response = requests.get(url, params=params, timeout=10)
        
        if response.status_code == 200:
            data = response.json()
            securities = data.get('securities', {})
            rows = securities.get('data', [])
            
            if rows and len(rows) > 0:
                columns = securities.get('columns', [])
                info = {}
                
                if 'SHORTNAME' in columns:
                    idx = columns.index('SHORTNAME')
                    info['shortname'] = rows[0][idx] if rows[0][idx] else ticker
                
                if 'LOTSIZE' in columns:
                    idx = columns.index('LOTSIZE')
                    info['lotSize'] = int(rows[0][idx]) if rows[0][idx] else 1
                
                if 'STEPPRICET' in columns:
                    idx = columns.index('STEPPRICET')
                    info['priceStep'] = float(rows[0][idx]) if rows[0][idx] else None
                
                if 'BOARDID' in columns:
                    idx = columns.index('BOARDID')
                    info['board'] = rows[0][idx] if rows[0][idx] else 'TQBR'
                
                return True, info
        
        return False, None
        
    except Exception as e:
        logger.error(f"Ошибка при проверке тикера {ticker}: {e}")
        return False, None


def suggest_similar_tickers(ticker: str) -> List[str]:
    """Предлагает похожие тикеры для исправления опечаток."""
    try:
        url = "https://iss.moex.com/iss/engines/stock/markets/shares/boards/tqbr/securities.json"
        params = {'iss.meta': 'off', 'iss.only': 'securities', 'limit': 100}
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


def get_ticker_info(ticker: str) -> Optional[Dict]:
    exists, info = check_ticker_exists(ticker)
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
_MOEX_STATUS_TTL = 30.0  # seconds


def get_moex_trading_status(ticker: str = "SBER", class_code: str = "TQBR") -> Tuple[Optional[str], Optional[str]]:
    """
    Запрашивает актуальный статус торгов инструмента на Московской бирже через официальный ISS API.
    Возвращает (TRADINGSTATUS, TRADINGSESSION):
      TRADINGSTATUS: 'T' (активно торгуется), 'N' (не торгуется), 'A' (аукцион)
      TRADINGSESSION: '1' (основная сессия), '2' (вечерняя сессия), '0' или None (закрыта)
    Кэшируется на 30 секунд.
    """
    clean_ticker = (ticker or "SBER").strip().upper()
    clean_board = (class_code or "TQBR").strip().lower()
    cache_key = f"{clean_ticker}_{clean_board}"
    now_ts = time_module.time() if 'time_module' in globals() else datetime.now().timestamp()

    cached = _MOEX_STATUS_CACHE.get(cache_key)
    if cached and (now_ts - cached[0] < _MOEX_STATUS_TTL):
        return cached[1], cached[2]

    url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/{clean_board}/securities/{clean_ticker}.json?iss.meta=off&iss.only=marketdata"
    try:
        resp = requests.get(url, timeout=4)
        if resp.status_code == 200:
            data = resp.json()
            md = data.get("marketdata", {})
            cols = md.get("columns", [])
            rows = md.get("data", [])
            if rows and cols:
                row_dict = dict(zip(cols, rows[0]))
                status = str(row_dict.get("TRADINGSTATUS") or "").strip().upper() or None
                session = str(row_dict.get("TRADINGSESSION") or "").strip() or None
                _MOEX_STATUS_CACHE[cache_key] = (now_ts, status, session)
                return status, session
    except Exception as e:
        logger.debug(f"[MOEX ISS] Ошибка запроса статуса торгов {clean_ticker}: {e}")

    # При сбое возвращаем ранее сохраненный кэш или None
    if cached:
        return cached[1], cached[2]
    return None, None


def is_market_open(
    target_dt: Optional[datetime] = None,
    ticker: Optional[str] = None,
    class_code: str = "TQBR",
    adapter: Optional[Any] = None
) -> bool:
    """
    Проверяет доступность торгов на Московской бирже (TQBR) с использованием динамического расписания.
    НЕ блокирует субботы и воскресенья вслепую: если биржа проводит торги в выходной день
    (перенос праздников, рабочая суббота), статус определяется по официальному расписанию брокера / MOEX ISS.
    """
    from datetime import datetime, time as dt_time, timezone, timedelta

    # 1. Если проверяется текущий момент (real-time) и передан адаптер брокера — используем его проверку
    if target_dt is None and adapter is not None and hasattr(adapter, "is_trading_available"):
        try:
            avail, _ = adapter.is_trading_available(ticker)
            return bool(avail)
        except Exception as e:
            logger.debug(f"[is_market_open] Ошибка проверки через адаптер: {e}")

    # 2. Если проверяется текущий момент (real-time)
    if target_dt is None:
        # Проверяем официальный статус инструмента на Мосбирже через ISS API
        moex_status, _ = get_moex_trading_status(ticker or "SBER", class_code)
        if moex_status is not None:
            if moex_status == "T":
                # 'T' = непрерывные торги (рыночные и лимитные заявки доступны)
                return True
            elif moex_status in ("N", "A"):
                # 'N' = торги закрыты, 'A' = дискретный аукцион открытия/закрытия (рыночные заявки отклоняются биржей)
                return False

    # 3. Вспомогательная проверка по времени непрерывных торговых сессий (UTC+3)
    msk_tz = timezone(timedelta(hours=3))
    if target_dt is not None:
        if target_dt.tzinfo is None:
            msk_time = target_dt.replace(tzinfo=timezone.utc).astimezone(msk_tz)
        else:
            msk_time = target_dt.astimezone(msk_tz)
    else:
        msk_time = datetime.now(timezone.utc).astimezone(msk_tz)

    current_time = msk_time.time()
    # Утренняя непрерывная торговая сессия: 07:00 - 09:50 МСК (без аукциона открытия 06:50-07:00)
    if dt_time(7, 0) <= current_time < dt_time(9, 50):
        return True
    # Основная непрерывная торговая сессия: 10:00 - 18:39:50 МСК (без аукциона открытия 09:50-10:00 и аукциона закрытия 18:40-18:45)
    if dt_time(10, 0) <= current_time < dt_time(18, 39, 50):
        return True
    # Вечерняя непрерывная торговая сессия: 19:05 - 23:49:50 МСК
    if dt_time(19, 5) <= current_time < dt_time(23, 49, 50):
        return True

    return False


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
