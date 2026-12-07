# trading_bot/__init__.py
try:
    from .common import logger, clean_emoji
except ImportError:
    from common import logger, clean_emoji

__all__ = [
    'logger',
    'clean_emoji',
    'BCSBaseBot',
    'SignalCombiner',
    'DivergenceTrackerPrice',
    'StrategyType',
    'MABot',
    'FuturesBot',
    'check_ticker_exists',
    'suggest_similar_tickers',
    'LastCandleSubscriber',
    'Candle',
    'FinamStreamSubscriber',
]


def __getattr__(name: str):
    """Ленивая (отложенная) подгрузка тяжелых классов пакета по PEP 562 для экономии RAM."""
    if name == "BCSBaseBot":
        try:
            from .base_bot import BCSBaseBot
        except ImportError:
            from base_bot import BCSBaseBot
        return BCSBaseBot
    if name in ("SignalCombiner", "DivergenceTrackerPrice", "StrategyType"):
        try:
            from . import strategies as _strat
        except ImportError:
            import strategies as _strat
        return getattr(_strat, name)
    if name == "MABot":
        try:
            from .ma_bot import MABot
        except ImportError:
            from ma_bot import MABot
        return MABot
    if name == "FuturesBot":
        try:
            from .futures_bot import FuturesBot
        except ImportError:
            from futures_bot import FuturesBot
        return FuturesBot
    if name in ("check_ticker_exists", "suggest_similar_tickers"):
        try:
            from . import utils as _utils
        except ImportError:
            import utils as _utils
        return getattr(_utils, name)
    if name in ("LastCandleSubscriber", "Candle"):
        try:
            from . import candle_subscriber as _cs
        except ImportError:
            import candle_subscriber as _cs
        return getattr(_cs, name)
    if name == "FinamStreamSubscriber":
        try:
            from .finam_subscriber import FinamStreamSubscriber
            return FinamStreamSubscriber
        except ImportError:
            try:
                from finam_subscriber import FinamStreamSubscriber
                return FinamStreamSubscriber
            except ImportError:
                return None
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


