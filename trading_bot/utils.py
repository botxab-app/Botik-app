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


def get_market_availability(
    target_dt: Optional[datetime] = None,
    ticker: Optional[str] = None,
    class_code: str = "TQBR",
    adapter: Optional[Any] = None,
    order_type: str = "market",
):
    """
    Единая точка проверки доступности торгов для Мультика и Мартингейла:
    - Возвращает TradingSessionAvailability(available, reason, market_available, limit_available, session_key, sessions).
    - При переданном adapter делегирует в adapter.get_trading_availability(..., order_type=order_type).
    - Без адаптера (или с target_dt) использует единые правила MOEX TQBR (МСК <-> UTC) + MOEX ISS статус.
    """
    from datetime import timezone
    try:
        from .adapters.base import TradingSessionAvailability, classify_moex_msk_window
    except ImportError:
        from trading_bot.adapters.base import TradingSessionAvailability, classify_moex_msk_window

    is_market = (order_type or "market").strip().lower() == "market"

    # 1. Приоритет: адаптер брокера (real-time)
    if target_dt is None and adapter is not None:
        if hasattr(adapter, "get_trading_availability"):
            try:
                return adapter.get_trading_availability(ticker, order_type=order_type)
            except Exception as e:
                logger.debug(f"[get_market_availability] Ошибка get_trading_availability адаптера: {e}")
        if hasattr(adapter, "is_trading_available"):
            try:
                try:
                    avail, reason = adapter.is_trading_available(ticker, order_type=order_type)
                except TypeError:
                    avail, reason = adapter.is_trading_available(ticker)
                win_key, mkt_win, lim_win, _ = classify_moex_msk_window()
                return TradingSessionAvailability(
                    available=bool(avail),
                    reason=str(reason),
                    market_available=mkt_win if avail else False,
                    limit_available=lim_win if avail else False,
                    session_key=win_key,
                )
            except Exception as e:
                logger.debug(f"[get_market_availability] Ошибка is_trading_available адаптера: {e}")

    # 2. Оценка фазы торгов по МСК (UTC+3)
    ref_utc = target_dt
    if ref_utc is not None and ref_utc.tzinfo is None:
        ref_utc = ref_utc.replace(tzinfo=timezone.utc)
    win_key, mkt_win, lim_win, win_label = classify_moex_msk_window(ref_utc)

    # Ночь (23:50–06:50 МСК): торги закрыты для всех заявок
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
    Унифицированная проверка доступности торгов на Московской бирже (TQBR) с учётом типа заявки.
    Используется и в Мультике, и в Мартингейле.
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
