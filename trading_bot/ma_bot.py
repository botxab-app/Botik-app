# trading_bot/ma_bot.py
# Основной бот на основе скользящих средних (MA), MACD и RSI

import os
import sys
import json
import time as time_module
from typing import Dict, Optional, List, Any, Tuple, Callable
from datetime import datetime, time, timedelta, timezone
import uuid

try:
    from .common import logger
    from .base_bot import BCSBaseBot
    from .strategies import SignalCombiner, DivergenceTrackerPrice
    from .utils import is_empty_candle, check_ticker_exists, suggest_similar_tickers
except ImportError:
    from common import logger
    from base_bot import BCSBaseBot
    from strategies import SignalCombiner, DivergenceTrackerPrice
    from utils import is_empty_candle, check_ticker_exists, suggest_similar_tickers


class MABot(BCSBaseBot):
    """
    Торговый бот "Multik" на основе комбинации стратегий:
    - MA Cross (пересечение скользящих средних)
    - MA Divergence (дивергенция скользящих средних)
    - MACD (пересечение линий)
    - MACD Histogram (серии свечей гистограммы)
    - RSI (индекс относительной силы)
    """
    
    def __init__(self, refresh_token: str, ticker: str, 
                 fast_period: int = 9, slow_period: int = 21,
                 interval_minutes: int = 5, max_position_percent: float = 50,
                 trade_mode: str = "long", 
                 order_type: str = "market", clear_console: bool = True, 
                 open_test_position: bool = False,
                 strategies: Optional[List[str]] = None,
                 signal_combine_mode: str = 'any',
                 ma_strategy: str = "cross", 
                 divergence_percent: float = 0.5,
                 divergence_entry_distance: float = 0.01,
                 use_macd: bool = False,
                 macd_fast: int = 12, macd_slow: int = 26, macd_signal: int = 9,
                 hist_bars_threshold: int = 3,
                 adverse_exit_percent: float = 1.5,
                 use_rsi: bool = False,
                 rsi_period: int = 14,
                 rsi_overbought: int = 70, rsi_oversold: int = 30,
                 use_candle_subscription: bool = True,
                 candle_timeframe: str = "M5",
                 bot_id: Optional[str] = None,
                 name: Optional[str] = None,
                 workdir: str = ".",
                 adapter: Optional[Any] = None,
                 broker: str = "bcs",
                 account_id: Optional[str] = None):
        super().__init__(
            refresh_token,
            order_type=order_type,
            clear_console=clear_console,
            workdir=workdir,
            adapter=adapter,
            broker=broker,
            account_id=account_id
        )

        self.bot_id = bot_id or ticker
        self.name = name or f"Робот {ticker} (Multik)"
        self.use_candle_subscription = use_candle_subscription
        self.candle_timeframe = candle_timeframe
        self.ticker = ticker
        self.fast_period = fast_period
        self.slow_period = slow_period
        self.interval_minutes = interval_minutes
        self.max_position_percent = max_position_percent
        self.trade_mode = trade_mode.lower()
        self.should_open_test_position = open_test_position

        self.strategies = strategies or ['ma_cross']
        self.signal_combine_mode = signal_combine_mode
        self.signal_combiner = SignalCombiner(mode=signal_combine_mode)

        self.ma_strategy = ma_strategy.lower()
        self.divergence_percent = divergence_percent
        self.divergence_entry_distance = divergence_entry_distance
        self.divergence_tracker_price = DivergenceTrackerPrice(entry_distance=divergence_entry_distance)
        self._divergence_v2_result = None
        self._last_signals: Dict[str, Optional[str]] = {}

        self.use_macd = use_macd
        self.macd_fast = macd_fast
        self.macd_slow = macd_slow
        self.macd_signal = macd_signal
        self.hist_bars_threshold = max(1, min(5, hist_bars_threshold))

        self.use_rsi = use_rsi
        self.rsi_period = rsi_period
        self.rsi_overbought = rsi_overbought
        self.rsi_oversold = rsi_oversold

        self.candles: List[Dict] = []
        self.fast_ma: Optional[float] = None
        self.slow_ma: Optional[float] = None
        self.prev_fast_ma: Optional[float] = None
        self.prev_slow_ma: Optional[float] = None

        self.macd_line: Optional[float] = None
        self.signal_line: Optional[float] = None
        self.histogram: Optional[float] = None
        self.prev_macd_line: Optional[float] = None
        self.prev_signal_line: Optional[float] = None

        self.rsi_value: Optional[float] = None
        self.prev_rsi_value: Optional[float] = None
        self.rsi_hist: List[float] = []

        self.hist_history: List[float] = []
        self.color_history: List[str] = []
        self.pink_after_red_count = 0
        self.light_green_after_dark_green_count = 0
        self.last_color: Optional[str] = None

        self.last_signal = None
        self.signal_counter = 0
        self.required_confirmations = 1
        self.adverse_exit_percent = max(0.0, float(adverse_exit_percent))
        self.pending_signal = None

        self._load_historical_candles()
        self.update_indicators()
        self.save_state()

    def save_state(self):
        workdir_state = os.path.join(self.workdir, "state.json")
        try:
            pos_qty = self.current_quantity if self.position_open else self.short_quantity
            avg_p = self.average_price if self.position_open else self.short_average_price
            invested = self.current_invested if self.position_open else self.short_invested
            state_data = {
                "bot_id": self.bot_id,
                "bot_type": "multik",
                "ticker": self.ticker,
                "name": self.name,
                "position_open": bool(self.position_open or self.short_position_open),
                "current_step": 1 if (self.position_open or self.short_position_open) else 0,
                "current_quantity": pos_qty,
                "average_price": round(avg_p, 4),
                "current_invested": round(invested, 2),
                "last_trade_price": round(avg_p, 4),
                "take_profit_price": 0.0,
                "next_drop_price": 0.0,
                "total_realized_profit": round(self.realized_pl, 2),
                "cycles_completed": len(self.execution_history),
                "last_price": round(self.cached_price or 0.0, 4),
                "price_source": "unified_adapter" if getattr(self, "broker_id", "bcs") != "bcs" else "bcs_ws",
                "broker": getattr(self, "broker_id", "bcs"),
                "broker_name": getattr(self, "broker_name", "БКС Мир Инвестиций"),
                "bcs_ws_connected": bool(self.ws_connected),
                "scale": self.price_scale or 2,
                "last_order_id": self.active_orders[-1] if self.active_orders else None,
                "is_live_broker": getattr(self, "broker_id", "bcs") != "paper",
                "market_status": "OPEN",
                "workdir": self.workdir,
                "pid": os.getpid(),
                "updated_at": datetime.now(timezone.utc).isoformat(),
                "multik_state": {
                    "trade_mode": self.trade_mode,
                    "position_side": "long" if self.position_open else ("short" if self.short_position_open else "flat"),
                    "strategies": self.strategies,
                    "timeframe": self.candle_timeframe,
                    "fast_ma": round(self.fast_ma, 4) if self.fast_ma is not None else None,
                    "slow_ma": round(self.slow_ma, 4) if self.slow_ma is not None else None,
                    "ma_spread": round(self.get_ma_spread() or 0.0, 4) if self.get_ma_spread() is not None else None,
                    "macd_line": round(self.macd_line, 6) if self.macd_line is not None else None,
                    "signal_line": round(self.signal_line, 6) if self.signal_line is not None else None,
                    "histogram": round(self.histogram, 6) if self.histogram is not None else None,
                    "rsi_value": round(self.rsi_value, 2) if self.rsi_value is not None else None,
                    "last_signal": self.last_signal,
                    "signal_combine_mode": self.signal_combine_mode
                }
            }
            with open(workdir_state, 'w', encoding='utf-8') as f:
                json.dump(state_data, f, ensure_ascii=False, indent=2)
        except Exception as e:
            logger.debug(f"Save state error: {e}")

    def _load_historical_candles(self) -> bool:
        required_candles = max(300, self.slow_period * 3 + 50)
        candles_data = self.get_candles(self.ticker, self.interval_minutes, required_candles)
        if candles_data:
            self.candles = candles_data
            return True
        return False

    def calculate_sma(self, candles: List[Dict], period: int) -> List[Optional[float]]:
        closes = [float(c['close']) for c in candles]
        res = [None] * len(closes)
        if len(closes) < period:
            return res
        for i in range(period - 1, len(closes)):
            res[i] = sum(closes[i - period + 1 : i + 1]) / period
        return res

    def calculate_ema(self, candles: List[Dict], period: int) -> List[Optional[float]]:
        closes = [float(c['close']) for c in candles]
        res = [None] * len(closes)
        if not closes or len(closes) < period:
            return res
        k = 2.0 / (period + 1)
        ema = closes[0]
        for i, val in enumerate(closes):
            if i > 0:
                ema = val * k + ema * (1 - k)
            if i >= period - 1:
                res[i] = ema
        return res

    def calculate_macd_optimized(self, candles: List[Dict], fast: int = 12, slow: int = 26, signal: int = 9) -> Dict[str, Optional[float]]:
        closes = [float(c['close']) for c in candles]
        if len(closes) < slow:
            return {'macd_line': None, 'signal_line': None, 'histogram': None}
        
        k_fast = 2.0 / (fast + 1)
        k_slow = 2.0 / (slow + 1)
        ema_fast = closes[0]
        ema_slow = closes[0]
        macd_series = []
        for i, val in enumerate(closes):
            ema_fast = val * k_fast + ema_fast * (1 - k_fast)
            ema_slow = val * k_slow + ema_slow * (1 - k_slow)
            macd_series.append(ema_fast - ema_slow)

        k_sig = 2.0 / (signal + 1)
        sig = macd_series[0]
        for val in macd_series:
            sig = val * k_sig + sig * (1 - k_sig)

        curr_macd = macd_series[-1]
        hist = curr_macd - sig
        return {'macd_line': curr_macd, 'signal_line': sig, 'histogram': hist}

    def calculate_rsi_wilders(self, candles: List[Dict], period: int = 14) -> Optional[float]:
        closes = [float(c['close']) for c in candles]
        if len(closes) < period + 1:
            return None
        deltas = [closes[i] - closes[i - 1] for i in range(1, len(closes))]
        gains = [max(d, 0) for d in deltas]
        losses = [max(-d, 0) for d in deltas]
        avg_gain = sum(gains[-period:]) / period
        avg_loss = sum(losses[-period:]) / period
        if avg_loss == 0:
            return 100.0
        rs = avg_gain / avg_loss
        return float(100 - (100 / (1 + rs)))

    def update_indicators(self) -> None:
        if not self.candles or len(self.candles) < max(self.slow_period, 2):
            return
        self.prev_fast_ma = self.fast_ma
        self.prev_slow_ma = self.slow_ma
        self.prev_macd_line = self.macd_line
        self.prev_signal_line = self.signal_line
        self.prev_rsi_value = self.rsi_value

        try:
            fast_vals = self.calculate_sma(self.candles, self.fast_period)
            slow_vals = self.calculate_sma(self.candles, self.slow_period)
            self.fast_ma = fast_vals[-1]
            self.slow_ma = slow_vals[-1]

            if self.use_macd:
                macd_data = self.calculate_macd_optimized(self.candles, self.macd_fast, self.macd_slow, self.macd_signal)
                self.macd_line = macd_data['macd_line']
                self.signal_line = macd_data['signal_line']
                self.histogram = macd_data['histogram']

            if self.use_rsi:
                self.rsi_value = self.calculate_rsi_wilders(self.candles, self.rsi_period)
                if self.rsi_value is not None:
                    self.rsi_hist.append(self.rsi_value)
                    if len(self.rsi_hist) > 100:
                        self.rsi_hist.pop(0)
        except Exception as e:
            logger.error(f"Indicators update error: {e}")

    def get_ma_spread(self) -> Optional[float]:
        if self.fast_ma is None or self.slow_ma is None:
            return None
        return abs(self.fast_ma - self.slow_ma)

    def check_signal_ma_cross(self) -> Optional[str]:
        if self.prev_fast_ma is None or self.prev_slow_ma is None or self.fast_ma is None or self.slow_ma is None:
            return None
        if self.prev_fast_ma <= self.prev_slow_ma and self.fast_ma > self.slow_ma:
            return 'BUY'
        if self.prev_fast_ma >= self.prev_slow_ma and self.fast_ma < self.slow_ma:
            return 'SELL'
        return None

    def check_signal_divergence_v2_price(self) -> Optional[str]:
        if self.fast_ma is None or self.slow_ma is None:
            return None
        result = self.divergence_tracker_price.update(self.fast_ma, self.slow_ma)
        self._divergence_v2_result = result
        return result.get('signal')

    def check_signal_macd(self) -> Optional[str]:
        if self.prev_macd_line is None or self.prev_signal_line is None or self.macd_line is None or self.signal_line is None:
            return None
        if self.prev_macd_line <= self.prev_signal_line and self.macd_line > self.signal_line:
            return 'BUY'
        if self.prev_macd_line >= self.prev_signal_line and self.macd_line < self.signal_line:
            return 'SELL'
        return None

    def check_signal_rsi(self) -> Optional[str]:
        if self.rsi_value is None:
            return None
        if self.rsi_value <= self.rsi_oversold:
            return 'BUY'
        if self.rsi_value >= self.rsi_overbought:
            return 'SELL'
        return None

    def get_all_signals(self) -> Dict[str, Optional[str]]:
        signals = {}
        for strategy in self.strategies:
            sig = None
            if strategy == 'ma_cross':
                sig = self.check_signal_ma_cross()
            elif strategy == 'ma_divergence_v2_price':
                sig = self.check_signal_divergence_v2_price()
            elif strategy == 'macd':
                sig = self.check_signal_macd()
            elif strategy == 'rsi':
                sig = self.check_signal_rsi()
            if sig:
                signals[strategy] = sig
        self._last_signals = dict(signals)
        return signals

    def check_signal(self) -> Optional[str]:
        signals = self.get_all_signals()
        return self.signal_combiner.combine(signals)

    def calculate_quantity(self, price: float, size_percent: float) -> int:
        if price <= 0:
            return 0
        cash = self.get_available_cash()
        target_value = cash * (min(100.0, float(size_percent)) / 100.0)
        lots = int(target_value // (self.lot_size * price))
        return max(1, lots) * self.lot_size

    def open_long(self, percent: float, limit_price: Optional[float] = None) -> bool:
        p = limit_price or self.get_current_price()
        if not p or p <= 0:
            return False
        qty = self.calculate_quantity(p, percent)
        if qty <= 0:
            return False
        success = self.execute_trade('buy', qty, is_short=False, limit_price=limit_price)
        if success:
            self.current_quantity = qty
            self.average_price = p
            self.current_invested = qty * p
            self.position_open = True
            self.save_state()
            return True
        return False

    def open_short(self, percent: float, limit_price: Optional[float] = None) -> bool:
        p = limit_price or self.get_current_price()
        if not p or p <= 0:
            return False
        qty = self.calculate_quantity(p, percent)
        if qty <= 0:
            return False
        success = self.execute_trade('sell', qty, is_short=True, limit_price=limit_price)
        if success:
            self.short_quantity = qty
            self.short_average_price = p
            self.short_invested = qty * p
            self.short_position_open = True
            self.save_state()
            return True
        return False

    def run(self):
        logger.info(f"🚀 Запуск стратегии Multik для {self.ticker} через {getattr(self, 'broker_name', 'БКС')}")
        logger.info(f"   Таймфрейм: {self.candle_timeframe}, стратегии: {self.strategies}, режим: {self.trade_mode}")
        if self.use_candle_subscription and getattr(self, "broker_id", "bcs") == "bcs":
            self.start_candle_subscription([{"ticker": self.ticker, "classCode": self.class_code}], time_frame=self.candle_timeframe)

        while self.is_active:
            try:
                if getattr(self, "broker_id", "bcs") == "bcs" and not self._check_and_handle_connection():
                    time_module.sleep(3)
                    continue

                curr_p = self.get_current_price() or self._get_price_safe()
                if curr_p:
                    self.cached_price = curr_p

                self.update_indicators()
                signal = self.check_signal()

                if signal and curr_p:
                    if signal == 'BUY' and self.trade_mode in ('long', 'both'):
                        if self.short_position_open:
                            self.close_short()
                        if not self.position_open and self.can_open_new_position():
                            self.open_long(self.max_position_percent)
                            self.last_signal = 'BUY'
                    elif signal == 'SELL' and self.trade_mode in ('short', 'both'):
                        if self.position_open:
                            self.close_long()
                        if not self.short_position_open and self.can_open_new_position():
                            self.open_short(self.max_position_percent)
                            self.last_signal = 'SELL'

                self.save_state()
                time_module.sleep(5)
            except KeyboardInterrupt:
                break
            except Exception as e:
                logger.error(f"Loop error: {e}")
                time_module.sleep(5)

        self.stop()
        self.save_state()
        logger.info("🏁 Бот Multik остановлен")
