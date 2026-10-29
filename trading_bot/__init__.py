# trading_bot/__init__.py
try:
    from .common import logger, clean_emoji
    from .base_bot import BCSBaseBot
    from .strategies import SignalCombiner, DivergenceTrackerPrice, StrategyType
    from .ma_bot import MABot
    from .utils import check_ticker_exists, suggest_similar_tickers
    from .candle_subscriber import LastCandleSubscriber, Candle
    try:
        from .finam_subscriber import FinamStreamSubscriber
    except ImportError:
        FinamStreamSubscriber = None
except ImportError:
    from common import logger, clean_emoji
    from base_bot import BCSBaseBot
    from strategies import SignalCombiner, DivergenceTrackerPrice, StrategyType
    from ma_bot import MABot
    from utils import check_ticker_exists, suggest_similar_tickers
    from candle_subscriber import LastCandleSubscriber, Candle
    try:
        from finam_subscriber import FinamStreamSubscriber
    except ImportError:
        FinamStreamSubscriber = None

__all__ = [
    'logger',
    'clean_emoji',
    'BCSBaseBot',
    'SignalCombiner',
    'DivergenceTrackerPrice',
    'StrategyType',
    'MABot',
    'check_ticker_exists',
    'suggest_similar_tickers',
    'LastCandleSubscriber',
    'Candle',
    'FinamStreamSubscriber',
]

