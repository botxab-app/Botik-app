# trading_bot/ma_bot.py
# Основной бот на основе скользящих средних (MA), MACD и RSI

import os
import sys
import json
import hashlib
import time as time_module
import threading
from typing import Dict, Optional, List, Any, Tuple, Callable
from datetime import datetime, time, timedelta, timezone
import uuid

try:
    from .common import logger, emit_trading_event
    from .base_bot import BCSBaseBot
    from .strategies import SignalCombiner, DivergenceTrackerPrice, ElliottWaveTracker
    from .utils import is_empty_candle, check_ticker_exists, suggest_similar_tickers, is_market_open
    from .candle_store import (
        CandleStore,
        candle_key,
        calculate_sma as store_calculate_sma,
        calculate_sma_series as store_calculate_sma_series,
        calculate_macd_indicator,
        calculate_rsi_indicator,
        calculate_tema_series as store_calculate_tema_series,
        valid_indicator_candles
    )
except ImportError:
    from common import logger, emit_trading_event
    from base_bot import BCSBaseBot
    from strategies import SignalCombiner, DivergenceTrackerPrice, ElliottWaveTracker
    from utils import is_empty_candle, check_ticker_exists, suggest_similar_tickers, is_market_open
    from candle_store import (
        CandleStore,
        candle_key,
        calculate_sma as store_calculate_sma,
        calculate_sma_series as store_calculate_sma_series,
        calculate_macd_indicator,
        calculate_rsi_indicator,
        calculate_tema_series as store_calculate_tema_series,
        valid_indicator_candles
    )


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
                 strategies: Optional[List[str]] = None,
                 signal_combine_mode: str = 'any',
                 strategy_weights: Optional[Dict[str, float]] = None,
                 ma_strategy: str = "cross", 
                 divergence_percent: float = 0.5,
                 divergence_entry_distance: float = 0.01,
                 ma_hysteresis: float = 0.0,
                 macd_hysteresis: float = 0.0,
                 use_ma: bool = True,
                 use_macd: bool = False,
                 use_macd_hist: bool = False,
                 macd_fast: int = 12, macd_slow: int = 26, macd_signal: int = 9,
                 hist_bars_threshold: int = 3,
                 adverse_exit_percent: float = 0.7,
                 use_trailing_stop: bool = False,
                 use_breakeven: bool = False,
                 breakeven_percent: float = 1.5,
                 use_bias: bool = False,
                 use_rsi: bool = False,
                 rsi_period: int = 14,
                 rsi_overbought: int = 70, rsi_oversold: int = 30,
                 use_elliott: bool = False,
                 elliott_zigzag_pct: float = 0.8,
                 elliott_pivot_bars: int = 3,
                 elliott_cluster_tolerance_pct: float = 0.45,
                 elliott_require_confirmation: bool = True,
                 use_tema: bool = False,
                 tema_period: int = 9,
                 tema_long_bars: int = 3,
                 tema_short_bars: int = 1,
                 tema_flat_exit_bars: int = 0,
                 use_candle_subscription: bool = True,
                 candle_timeframe: str = "M5",
                 bot_id: Optional[str] = None,
                 name: Optional[str] = None,
                 workdir: str = ".",
                 adapter: Optional[Any] = None,
                 broker: str = "bcs",
                 account_id: Optional[str] = None,
                 user_id: Optional[str] = None,
                 backtest_mode: bool = False,
                 closed_candles_only: bool = False,
                 class_code: str = "TQBR",
                 bot_type: str = "multik"):
        self.backtest_mode: bool = bool(
            backtest_mode
            or str(broker or "").strip().lower() == "backtest"
            or (adapter is not None and getattr(adapter, "broker_id", "") == "backtest")
        )
        self.closed_candles_only: bool = bool(closed_candles_only)
        self.bot_type: str = str(bot_type or "multik").strip().lower() or "multik"
        super().__init__(
            refresh_token,
            order_type=order_type,
            clear_console=clear_console,
            workdir=workdir,
            adapter=adapter,
            broker=broker,
            account_id=account_id,
            user_id=user_id,
            backtest_mode=self.backtest_mode,
            class_code=class_code,
        )

        self.bot_id = bot_id or ticker
        self.name = name or f"Робот {ticker} ({self._get_bot_label()})"
        self._last_close_reason: Optional[str] = None
        self._last_close_sources: List[str] = []
        self._last_entry_reason: Optional[str] = None
        self._last_entry_sources: List[str] = []
        self._last_bias_sources: List[str] = []
        self.use_candle_subscription = use_candle_subscription
        self.candle_timeframe = candle_timeframe
        self.ticker = ticker
        self.fast_period = fast_period
        self.slow_period = slow_period
        self.interval_minutes = interval_minutes
        self.max_position_percent = max_position_percent
        self.trade_mode = trade_mode.lower()
        self.use_bias = bool(use_bias)
        self.bias_entry_used = False
        self._bias_baseline_trades_count: int = 0
        self._last_bias_reason = ""
        self._last_bias_log_ts = 0.0

        self.strategies = strategies or ['ma_cross']
        self.signal_combine_mode = signal_combine_mode
        self.strategy_weights = {k: float(v) for k, v in (strategy_weights or {}).items()}
        self.signal_combiner = SignalCombiner(mode=signal_combine_mode, weights=self.strategy_weights)

        self.ma_strategy = ma_strategy.lower()
        self.divergence_percent = divergence_percent
        self.divergence_entry_distance = divergence_entry_distance
        self.ma_hysteresis = max(0.0, float(ma_hysteresis if ma_hysteresis is not None else 0.0))
        self.macd_hysteresis = max(0.0, float(macd_hysteresis if macd_hysteresis is not None else 0.0))
        self.divergence_tracker_price = DivergenceTrackerPrice(
            entry_distance=divergence_entry_distance,
            expansion_buffer_percent=divergence_percent
        )
        self._divergence_v2_result = None
        self._last_signals: Dict[str, Optional[str]] = {}

        self.use_ma = use_ma and (any(s.startswith('ma_') for s in (strategies or [])) if strategies is not None else True)
        self.use_macd = use_macd or any('macd' in s for s in (strategies or []))
        self.use_macd_hist = use_macd_hist or any('macd_hist' in s for s in (strategies or []))
        if self.use_macd_hist:
            self.use_macd = True
        self.macd_fast = macd_fast
        self.macd_slow = macd_slow
        self.macd_signal = macd_signal
        self.hist_bars_threshold = max(1, min(10, hist_bars_threshold))

        self.use_rsi = use_rsi or any('rsi' in s for s in (strategies or []))
        self.rsi_period = rsi_period
        self.rsi_overbought = rsi_overbought
        self.rsi_oversold = rsi_oversold

        self.use_elliott = bool(use_elliott or any('elliott' in str(s).lower() for s in (strategies or [])))
        self.elliott_zigzag_pct = max(0.05, float(elliott_zigzag_pct if elliott_zigzag_pct is not None else 0.8))
        self.elliott_pivot_bars = max(1, int(elliott_pivot_bars if elliott_pivot_bars is not None else 3))
        self.elliott_cluster_tolerance_pct = max(
            0.05, float(elliott_cluster_tolerance_pct if elliott_cluster_tolerance_pct is not None else 0.45)
        )
        self.elliott_require_confirmation = bool(
            True if elliott_require_confirmation is None else elliott_require_confirmation
        )
        self.elliott_tracker = ElliottWaveTracker(
            zigzag_pct=self.elliott_zigzag_pct,
            pivot_bars=self.elliott_pivot_bars,
            cluster_tolerance_pct=self.elliott_cluster_tolerance_pct,
            require_cluster_confirmation=self.elliott_require_confirmation,
            macd_fast=self.macd_fast,
            macd_slow=self.macd_slow,
            macd_signal=self.macd_signal,
        )
        self._elliott_status: Dict[str, Any] = self.elliott_tracker.get_status()
        self._latched_elliott_signal: Optional[str] = None
        self._last_elliott_eval_bar_key: Optional[str] = None

        self.use_tema = bool(use_tema or any(str(s).lower() == 'tema' for s in (strategies or [])))
        self.tema_period = max(1, min(50, int(tema_period if tema_period is not None else 9)))
        self.tema_long_bars = max(1, min(10, int(tema_long_bars if tema_long_bars is not None else 3)))
        self.tema_short_bars = max(1, min(10, int(tema_short_bars if tema_short_bars is not None else 1)))
        self.tema_flat_exit_bars = max(0, min(10, int(tema_flat_exit_bars if tema_flat_exit_bars is not None else 0)))
        self.tema_value: Optional[float] = None
        self.prev_tema_value: Optional[float] = None
        self._tema_direction: Optional[str] = None
        self._tema_up_bars: int = 0
        self._tema_down_bars: int = 0
        self._tema_flat_bars: int = 0
        self._tema_confirmed_trend: Optional[str] = None
        self._tema_active_bar_signal: Optional[str] = None
        self._tema_last_eval_bar_key: Optional[str] = None
        self._tema_startup_bar_key: Optional[str] = None
        self._tema_flat_exit_triggered: bool = False
        self._tema_flat_exit_bar_key: Optional[str] = None
        self._tema_flat_exit_consumed_bar_key: Optional[str] = None
        self._saved_tema_bar_key: Optional[str] = None
        self._saved_tema_startup_bar_key: Optional[str] = None
        self._saved_tema_has_startup_key: bool = False

        self.store = CandleStore(
            max_candles=self._get_required_history_candles(),
            allow_live_extra=(not self.backtest_mode and not self.closed_candles_only),
        )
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
        self.use_trailing_stop = bool(use_trailing_stop)
        self.use_breakeven = bool(use_breakeven)
        self.breakeven_percent = max(
            0.1,
            min(self._get_max_breakeven_percent(), float(breakeven_percent if breakeven_percent is not None else 1.5)),
        )
        self._peak_position_price: Optional[float] = None
        self._adverse_exit_locked_side: Optional[str] = None
        self._adverse_exit_block_until: Dict[str, float] = {'long': 0.0, 'short': 0.0}
        self._last_adverse_block_log: Dict[str, float] = {'long': 0.0, 'short': 0.0}
        self.pending_signal = None
        self._latched_macd_signal: Optional[str] = None
        self._latched_ma_signal: Optional[str] = None
        self._last_bcs_candles_sync_ts: float = time_module.time()
        self._last_bcs_candles_sync_attempt_ts: float = 0.0
        self._last_seen_ws_reconnect_ts: float = 0.0
        self._tail_sync_candles: int = 50
        self._pending_bar_close_sync_key: Optional[str] = None
        self._pending_bar_close_detected_ts: float = 0.0
        self._pending_bar_close_retries: int = 0
        self._last_synced_closed_bar_key: Optional[str] = None
        self._last_sync_confirmed_expected_key: bool = False
        self._bar_close_sync_exhausted_key: Optional[str] = None
        self._tracked_open_bar_key: Optional[str] = None
        self._bar_close_sync_delay_sec: float = (
            2.0 + (sum(ord(ch) for ch in str(bot_id or ticker or "bot")) % 41) * 0.1
            if int(interval_minutes or 5) <= 1
            else 4.0
        )
        self._last_macd_hist_signal_bar_key: Optional[str] = None
        self._last_macd_hist_signal_value: Optional[str] = None
        self._last_adverse_exit_ts: float = 0.0
        self._ma_confirmed_side: Optional[str] = None
        self._ma_hyst_active: bool = False
        self._ma_hyst_origin_side: Optional[str] = None
        self._ma_hyst_eval_tuple: Optional[Tuple[Optional[float], Optional[float]]] = None
        self._macd_confirmed_side: Optional[str] = None
        self._macd_hyst_active: bool = False
        self._macd_hyst_origin_side: Optional[str] = None
        self._macd_hyst_eval_tuple: Optional[Tuple[Optional[float], Optional[float]]] = None
        self._prev_loop_market_open: Optional[bool] = None
        self._prev_loop_bar_key: Optional[str] = None
        self._adverse_exit_bar_key: Optional[str] = None
        self._post_adverse_bias_pending: bool = False
        self._last_adverse_bias_log_ts: float = 0.0
        self._last_locked_bar_log_ts: float = 0.0
        self._last_planka_defer_log_ts: float = 0.0
        self._last_closed_defer_bar_key: Optional[str] = None
        self._last_closed_market_warn: float = 0.0
        self._last_closed_market_warn_key: Optional[Tuple[Any, ...]] = None
        self._state_lock = threading.Lock()

        if self.ticker:
            try:
                info = self.get_instrument_info(self.ticker, class_code=self.class_code)
                if info:
                    if hasattr(self.divergence_tracker_price, 'set_price_step') and self.price_step:
                        self.divergence_tracker_price.set_price_step(self.price_step)
                    logger.info(
                        f"📋 [{self._get_bot_label()}] Параметры инструмента {self.ticker} ({self.class_code}): "
                        f"размер лота = {self.lot_size}, шаг цены = {self.price_step}, шкала = {self.price_scale}, "
                        f"код расчетов = {getattr(self, 'settle_code', 'T1')}"
                    )
            except Exception as e:
                logger.debug(f"[{self._get_bot_label()}] Ошибка загрузки параметров {self.ticker}: {e}")

            # Подключаем OrderBook/Quotes WS БКС уже после того, как известны self.ticker и self.class_code
            # (в BCSBaseBot.__init__ тикер ещё None, поэтому ранняя попытка откладывается до этого момента).
            if (
                not self.backtest_mode
                and getattr(self, "broker_id", "bcs") == "bcs"
                and getattr(self, "refresh_token", None)
                and hasattr(self, "_start_orderbook_websocket")
            ):
                try:
                    self._start_orderbook_websocket()
                except Exception as ob_err:
                    logger.debug(f"[{self._get_bot_label()}] Ошибка подключения OrderBook/Quotes WS БКС: {ob_err}")

        # Первичная синхронизация баланса и открытых позиций счета брокера при старте
        try:
            self.update_balance()
            self.sync_positions(force_rest=True)
            if self.available_cash is not None:
                logger.info(
                    f"💰 [{self._get_bot_label()}] Баланс счета ({getattr(self, 'account_id', '') or 'основной'}): "
                    f"доступно {self.available_cash:,.2f} ₽"
                )
            scale = getattr(self, 'price_scale', 4) or 4
            p_unit = self._get_price_unit()
            if self.position_open and self.current_quantity > 0:
                logger.info(
                    f"📦 [{self._get_bot_label()}] Синхронизирована открытая позиция LONG по {self.ticker}: "
                    f"{self.current_quantity:.0f} шт. (средняя: {self.average_price:.{scale}f} {p_unit})"
                )
            elif self.short_position_open and self.short_quantity > 0:
                logger.info(
                    f"📦 [{self._get_bot_label()}] Синхронизирована открытая позиция SHORT по {self.ticker}: "
                    f"-{self.short_quantity:.0f} шт. (средняя: {self.short_average_price:.{scale}f} {p_unit})"
                )
        except Exception as e:
            logger.debug(f"[{self._get_bot_label()}] Ошибка первичной синхронизации портфеля: {e}")

        if self.position_open or self.short_position_open:
            self.bias_entry_used = True
        if not self.backtest_mode:
            self._load_saved_deferred_order()
        self._load_historical_candles()
        self.update_indicators()
        self._latched_macd_signal = None
        self._latched_ma_signal = None
        self._latched_elliott_signal = None
        init_hist_sig, init_hist_bar_key, _, _ = self._evaluate_macd_hist_closed_pattern()
        if init_hist_bar_key:
            self._last_macd_hist_signal_bar_key = init_hist_bar_key
            if init_hist_sig:
                self._last_macd_hist_signal_value = init_hist_sig
        if self._tema_last_eval_bar_key:
            cur_tema_key = self._tema_last_eval_bar_key
            saved_tema_key = None if self.backtest_mode else getattr(self, "_saved_tema_bar_key", None)
            if saved_tema_key:
                if cur_tema_key > saved_tema_key:
                    # Во время перезапуска закрылся новый бар — не подавляем сигнал нового бара.
                    self._tema_startup_bar_key = (
                        self._saved_tema_startup_bar_key
                        if getattr(self, "_saved_tema_has_startup_key", False)
                        else saved_tema_key
                    )
                    if self._tema_active_bar_signal or self._tema_flat_exit_triggered:
                        logger.info(
                            f"🔄 [{self._get_bot_label()}] TEMA после перезапуска: обнаружен новый закрытый бар "
                            f"{cur_tema_key} (было {saved_tema_key}), сигнал={self._tema_active_bar_signal or 'FLAT_EXIT'} сохранён."
                        )
                elif cur_tema_key == saved_tema_key:
                    if getattr(self, "_saved_tema_has_startup_key", False):
                        self._tema_startup_bar_key = self._saved_tema_startup_bar_key
                        if (
                            self._tema_flat_exit_triggered
                            and self._tema_startup_bar_key == cur_tema_key
                            and not self._tema_flat_exit_consumed_bar_key
                        ):
                            self._tema_flat_exit_consumed_bar_key = cur_tema_key
                    else:
                        # Одноразовая миграция со старого state.json без поля tema_startup_bar_key
                        self._tema_startup_bar_key = cur_tema_key
                        if self._tema_flat_exit_triggered:
                            self._tema_flat_exit_consumed_bar_key = cur_tema_key
                else:
                    self._tema_startup_bar_key = cur_tema_key
                    if self._tema_flat_exit_triggered:
                        self._tema_flat_exit_consumed_bar_key = cur_tema_key
            else:
                self._tema_startup_bar_key = cur_tema_key
                if self._tema_flat_exit_triggered:
                    self._tema_flat_exit_consumed_bar_key = cur_tema_key
        self.save_state()

    def _compute_config_signature(self) -> str:
        """Возвращает стабильный хэш торговых настроек бота для защиты от наследования чужого state.json."""
        broker_norm = str(getattr(self, "broker_id", "bcs") or "bcs").strip().lower()
        payload = {
            "ticker": str(getattr(self, "ticker", "") or "").strip().upper(),
            "broker": broker_norm,
            # Для БКС account_id — лишь пользовательская метка ключа (1 токен = 1 счёт),
            # поэтому смена просроченного API-ключа не должна менять config_signature и перезапускать Bias.
            "account_id": "" if broker_norm == "bcs" else str(getattr(self, "account_id", "") or "").strip(),
            "trade_mode": str(getattr(self, "trade_mode", "long") or "long").strip().lower(),
            "order_type": str(getattr(self, "_configured_order_type", getattr(self, "order_type", "market")) or "market").strip().lower(),
            "timeframe": str(getattr(self, "candle_timeframe", "M5") or "M5").strip().upper(),
            "strategies": sorted([str(s) for s in (getattr(self, "strategies", None) or [])]),
            "signal_combine_mode": str(getattr(self, "signal_combine_mode", "any") or "any").strip().lower(),
            "fast_period": int(getattr(self, "fast_period", 9) or 9),
            "slow_period": int(getattr(self, "slow_period", 21) or 21),
            "ma_strategy": str(getattr(self, "ma_strategy", "cross") or "cross").strip().lower(),
            "divergence_percent": round(float(getattr(self, "divergence_percent", 0.5) or 0.5), 6),
            "divergence_entry_distance": round(float(getattr(self, "divergence_entry_distance", 0.01) or 0.01), 6),
            "ma_hysteresis": round(float(getattr(self, "ma_hysteresis", 0.0) or 0.0), 6),
            "macd_hysteresis": round(float(getattr(self, "macd_hysteresis", 0.0) or 0.0), 6),
            "use_ma": bool(getattr(self, "use_ma", True)),
            "use_macd": bool(getattr(self, "use_macd", False)),
            "macd_fast": int(getattr(self, "macd_fast", 12) or 12),
            "macd_slow": int(getattr(self, "macd_slow", 26) or 26),
            "macd_signal": int(getattr(self, "macd_signal", 9) or 9),
            "use_macd_hist": bool(getattr(self, "use_macd_hist", False)),
            "hist_bars_threshold": int(getattr(self, "hist_bars_threshold", 3) or 3),
            "use_rsi": bool(getattr(self, "use_rsi", False)),
            "rsi_period": int(getattr(self, "rsi_period", 14) or 14),
            "rsi_overbought": float(getattr(self, "rsi_overbought", 70) or 70),
            "rsi_oversold": float(getattr(self, "rsi_oversold", 30) or 30),
            "use_elliott": bool(getattr(self, "use_elliott", False)),
            "elliott_zigzag_pct": round(float(getattr(self, "elliott_zigzag_pct", 0.8) or 0.8), 4),
            "elliott_pivot_bars": int(getattr(self, "elliott_pivot_bars", 3) or 3),
            "elliott_cluster_tolerance_pct": round(float(getattr(self, "elliott_cluster_tolerance_pct", 0.45) or 0.45), 4),
            "elliott_require_confirmation": bool(getattr(self, "elliott_require_confirmation", True)),
            "use_tema": bool(getattr(self, "use_tema", False)),
            "tema_period": int(getattr(self, "tema_period", 9) or 9),
            "tema_long_bars": int(getattr(self, "tema_long_bars", 3) or 3),
            "tema_short_bars": int(getattr(self, "tema_short_bars", 1) or 1),
            "tema_flat_exit_bars": int(getattr(self, "tema_flat_exit_bars", 0) or 0),
            "max_position_percent": round(float(getattr(self, "max_position_percent", 50.0) or 50.0), 4),
            "adverse_exit_percent": round(float(getattr(self, "adverse_exit_percent", 0.7) or 0.7), 4),
            "use_trailing_stop": bool(getattr(self, "use_trailing_stop", False)),
            "use_breakeven": bool(getattr(self, "use_breakeven", False)),
            "breakeven_percent": round(float(getattr(self, "breakeven_percent", 1.5) or 1.5), 4),
            "use_bias": bool(getattr(self, "use_bias", False)),
            "strategy_weights": {str(k): float(v) for k, v in sorted((getattr(self, "strategy_weights", None) or {}).items())},
        }
        extra_sig = self._extra_signature_fields()
        if extra_sig:
            payload.update(extra_sig)
        raw = json.dumps(payload, sort_keys=True, ensure_ascii=False)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]

    @staticmethod
    def _get_bot_label() -> str:
        return "Multik"

    def _extra_signature_fields(self) -> Dict[str, Any]:
        return {}

    def _extra_state_data(self) -> Dict[str, Any]:
        return {}

    def _pre_tick_guard(self, now_loop: float, curr_p: Optional[float], market_open: bool) -> Optional[float]:
        return None

    def _load_saved_deferred_order(self) -> None:
        """Восстанавливает отложенную заявку вдогонку и статус первой сделки Bias из state.json после перезапуска процесса."""
        workdir_state = os.path.join(self.workdir, "state.json")
        if not os.path.exists(workdir_state):
            return
        try:
            with open(workdir_state, "r", encoding="utf-8") as f:
                data = json.load(f)
            saved_ticker = str(data.get("ticker") or "").strip().upper()
            cur_ticker = str(getattr(self, "ticker", "") or "").strip().upper()
            saved_bot_type = str(data.get("bot_type") or "multik").strip().lower()
            cur_bot_type = str(getattr(self, "bot_type", "multik") or "multik").strip().lower()
            m_state = data.get("multik_state") or {}
            saved_trades = max(
                int(data.get("trades_count") or 0),
                int(data.get("cycles_completed") or 0),
                int(m_state.get("trades_count") or 0),
            )
            cur_trades_cnt = max(
                int(getattr(self, "trades_count", 0) or 0),
                len(getattr(self, "execution_history", None) or []),
                saved_trades,
            )
            if (saved_ticker and cur_ticker and saved_ticker != cur_ticker) or (saved_bot_type != cur_bot_type):
                logger.info(
                    f"🧹 [{self._get_bot_label()}] Обнаружена смена тикера/типа в state.json "
                    f"({saved_bot_type}:{saved_ticker} -> {cur_bot_type}:{cur_ticker}). "
                    f"Устаревшие флаги, отложенные заявки и счетчики сброшены."
                )
                self.bias_entry_used = bool(self.position_open or self.short_position_open)
                self._bias_baseline_trades_count = cur_trades_cnt
                self._adverse_exit_bar_key = None
                self._adverse_exit_locked_side = None
                self._peak_position_price = None
                self._post_adverse_bias_pending = False
                self._last_adverse_exit_ts = 0.0
                self._ma_confirmed_side = None
                self._ma_hyst_active = False
                self._ma_hyst_origin_side = None
                self._macd_confirmed_side = None
                self._macd_hyst_active = False
                self._macd_hyst_origin_side = None
                self._saved_tema_bar_key = None
                self._saved_tema_startup_bar_key = None
                self._saved_tema_has_startup_key = False
                self._tema_flat_exit_consumed_bar_key = None
                self.deferred_order = None
                return

            saved_sig = m_state.get("config_signature")
            cur_sig = self._compute_config_signature()
            if saved_sig and str(saved_sig) != cur_sig:
                logger.info(
                    f"🧹 [{self._get_bot_label()}] Обнаружено изменение настроек бота ({saved_sig} -> {cur_sig}). "
                    f"Устаревшие сигнальные флаги и отложенная заявка сброшены."
                )
                self.bias_entry_used = bool(self.position_open or self.short_position_open)
                self._bias_baseline_trades_count = cur_trades_cnt
                self._adverse_exit_bar_key = None
                self._adverse_exit_locked_side = None
                self._peak_position_price = None
                self._post_adverse_bias_pending = False
                self._last_adverse_exit_ts = 0.0
                self._ma_confirmed_side = None
                self._ma_hyst_active = False
                self._ma_hyst_origin_side = None
                self._macd_confirmed_side = None
                self._macd_hyst_active = False
                self._macd_hyst_origin_side = None
                self._saved_tema_bar_key = None
                self._saved_tema_startup_bar_key = None
                self._saved_tema_has_startup_key = False
                self._tema_flat_exit_consumed_bar_key = None
                self.deferred_order = None
                return

            raw_baseline = m_state.get("bias_baseline_trades_count")
            if raw_baseline is not None:
                try:
                    self._bias_baseline_trades_count = max(0, int(raw_baseline))
                except (TypeError, ValueError):
                    self._bias_baseline_trades_count = 0
            else:
                self._bias_baseline_trades_count = 0

            if "bias_entry_used" in m_state and m_state.get("bias_entry_used") is not None:
                saved_bias_used = bool(m_state.get("bias_entry_used"))
                self.bias_entry_used = bool(
                    saved_bias_used
                    or self.position_open
                    or self.short_position_open
                    or (cur_trades_cnt > self._bias_baseline_trades_count)
                )
            elif saved_trades > 0 or self.position_open or self.short_position_open:
                self.bias_entry_used = True
            else:
                self.bias_entry_used = False
            if m_state.get("adverse_exit_bar_key"):
                self._adverse_exit_bar_key = str(m_state.get("adverse_exit_bar_key"))
            if m_state.get("adverse_exit_locked_side"):
                self._adverse_exit_locked_side = str(m_state.get("adverse_exit_locked_side"))
            if m_state.get("peak_position_price") and (self.position_open or self.short_position_open):
                try:
                    p_val = float(m_state.get("peak_position_price") or 0.0)
                    if p_val > 0:
                        self._peak_position_price = p_val
                except Exception:
                    pass
            if m_state.get("last_adverse_exit_ts"):
                self._last_adverse_exit_ts = float(m_state.get("last_adverse_exit_ts") or 0.0)
            self._post_adverse_bias_pending = bool(m_state.get("post_adverse_bias_pending", False))
            if m_state.get("ma_confirmed_side") in ("BUY", "SELL"):
                self._ma_confirmed_side = str(m_state.get("ma_confirmed_side"))
            self._ma_hyst_active = bool(m_state.get("ma_hyst_active", False))
            if m_state.get("ma_hyst_origin_side") in ("BUY", "SELL"):
                self._ma_hyst_origin_side = str(m_state.get("ma_hyst_origin_side"))
            if m_state.get("macd_confirmed_side") in ("BUY", "SELL"):
                self._macd_confirmed_side = str(m_state.get("macd_confirmed_side"))
            self._macd_hyst_active = bool(m_state.get("macd_hyst_active", False))
            if m_state.get("macd_hyst_origin_side") in ("BUY", "SELL"):
                self._macd_hyst_origin_side = str(m_state.get("macd_hyst_origin_side"))
            if m_state.get("tema_bar_key"):
                self._saved_tema_bar_key = str(m_state.get("tema_bar_key"))
            if "tema_startup_bar_key" in m_state:
                self._saved_tema_has_startup_key = True
                raw_tema_startup = m_state.get("tema_startup_bar_key")
                self._saved_tema_startup_bar_key = str(raw_tema_startup) if raw_tema_startup else None
            if m_state.get("tema_flat_exit_consumed_bar_key"):
                self._tema_flat_exit_consumed_bar_key = str(m_state.get("tema_flat_exit_consumed_bar_key"))
            saved_def = m_state.get("deferred_order")
            if isinstance(saved_def, dict) and saved_def.get("side"):
                created_at = float(saved_def.get("created_at") or 0.0)
                now = time_module.time()
                # Восстанавливаем только если заявке не более 18 часов
                if created_at > 0 and (now - created_at) <= 64800.0:
                    self.deferred_order = saved_def
                    self._last_chase_count = int(saved_def.get("chases_count") or 0)
                    logger.info(
                        f"📌 [{self._get_bot_label()}] Восстановлена отложенная заявка вдогонку из state.json: "
                        f"{saved_def.get('side', '').upper()} (причина: {saved_def.get('reason')}, "
                        f"цена сигнала: {saved_def.get('signal_price')})"
                    )
        except Exception as e:
            logger.debug(f"[{self._get_bot_label()}] Ошибка чтения deferred_order из state.json: {e}")

    def save_state(self):
        workdir_state = os.path.join(self.workdir, "state.json")
        try:
            if self.position_open and self.current_quantity > 0:
                pos_qty = self.current_quantity
                avg_p = self.average_price
                invested = self.current_invested
            elif self.short_position_open and self.short_quantity > 0:
                pos_qty = self.short_quantity
                avg_p = self.short_average_price
                invested = self.short_invested
            else:
                pos_qty = 0.0
                avg_p = 0.0
                invested = 0.0
            
            eff_scale = self.price_scale
            p_ref = self.cached_price or avg_p or (float(self.candles[-1].get('close', 0.0)) if self.candles else 0.0) or 0.0
            if not eff_scale or eff_scale <= 2:
                if p_ref > 0:
                    if p_ref < 0.01:
                        eff_scale = 6
                    elif p_ref < 0.1:
                        eff_scale = 5
                    elif p_ref < 1.0:
                        eff_scale = 4
                    elif p_ref < 10.0:
                        eff_scale = 3
                    else:
                        eff_scale = 2
                else:
                    eff_scale = 4

            trades_cnt = max(int(getattr(self, "trades_count", 0) or 0), len(self.execution_history))
            baseline_trades = max(0, int(getattr(self, "_bias_baseline_trades_count", 0) or 0))
            if self.position_open or self.short_position_open or trades_cnt > baseline_trades:
                self.bias_entry_used = True
            if getattr(self, 'backtest_mode', False):
                return
            realized_pnl_pct = self.get_realized_pnl_pct() if hasattr(self, "get_realized_pnl_pct") else 0.0
            eff_capital = self.get_effective_capital() if hasattr(self, "get_effective_capital") else round(invested, 2)
            state_data = {
                "bot_id": self.bot_id,
                "bot_type": getattr(self, "bot_type", "multik"),
                "class_code": getattr(self, "class_code", "TQBR"),
                "ticker": self.ticker,
                "name": self.name,
                "position_open": bool(self.position_open or self.short_position_open),
                "current_step": 1 if (self.position_open or self.short_position_open) else 0,
                "current_quantity": pos_qty,
                "average_price": round(avg_p, eff_scale),
                "current_invested": round(invested, 2),
                "effective_capital": eff_capital,
                "last_trade_price": round(avg_p, eff_scale),
                "take_profit_price": 0.0,
                "next_drop_price": 0.0,
                "total_realized_profit": round(self.realized_pl, 2),
                "total_pnl_pct": realized_pnl_pct,
                "cycles_completed": trades_cnt,
                "trades_count": trades_cnt,
                "last_price": round(self.cached_price or 0.0, eff_scale),
                "price_source": (
                    "alor_ws" if (getattr(self, "broker_id", "bcs") == "alor" and getattr(self.candle_subscriber, "is_connected", False))
                    else ("tbank_ws" if (getattr(self, "broker_id", "bcs") in ("tinkoff", "tbank") and getattr(self.candle_subscriber, "is_connected", False))
                    else ("finam_stream" if (getattr(self, "broker_id", "bcs") == "finam" and getattr(self.candle_subscriber, "is_connected", False))
                    else ("bcs_ws" if getattr(self, "broker_id", "bcs") == "bcs" else "unified_adapter")))
                ),
                "broker": getattr(self, "broker_id", "bcs"),
                "broker_name": getattr(self, "broker_name", "БКС Мир Инвестиций"),
                "bcs_ws_connected": bool(
                    (getattr(self, "broker_id", "bcs") == "bcs" and self.ws_connected) or
                    (getattr(self, "broker_id", "bcs") == "alor" and hasattr(self, 'candle_subscriber') and self.candle_subscriber and getattr(self.candle_subscriber, 'is_connected', False)) or
                    (getattr(self, "broker_id", "bcs") in ("tinkoff", "tbank") and hasattr(self, 'candle_subscriber') and self.candle_subscriber and getattr(self.candle_subscriber, 'is_connected', False)) or
                    (getattr(self, "broker_id", "bcs") == "finam" and hasattr(self, 'candle_subscriber') and self.candle_subscriber and getattr(self.candle_subscriber, 'is_connected', False)) or
                    getattr(self, 'orderbook_ws_connected', False)
                ),
                "scale": eff_scale,
                "last_order_id": self.active_orders[-1] if self.active_orders else None,
                "is_live_broker": getattr(self, "broker_id", "bcs") != "paper",
                "market_status": "OPEN",
                "workdir": self.workdir,
                "pid": os.getpid(),
                "updated_at": datetime.now(timezone.utc).isoformat(),
                "multik_state": {
                    "trade_mode": self.trade_mode,
                    "trades_count": trades_cnt,
                    "use_ma": getattr(self, "use_ma", True),
                    "ma_strategy": getattr(self, "ma_strategy", "cross"),
                    "divergence_percent": getattr(self, "divergence_percent", 0.5),
                    "divergence_entry_distance": getattr(self, "divergence_entry_distance", 0.01),
                    "ma_hysteresis": round(float(getattr(self, "ma_hysteresis", 0.0) or 0.0), 6),
                    "macd_hysteresis": round(float(getattr(self, "macd_hysteresis", 0.0) or 0.0), 6),
                    "position_side": "long" if self.position_open else ("short" if self.short_position_open else "flat"),
                    "own_position_confirmed": bool(getattr(self, "_own_position_confirmed", False) and (self.position_open or self.short_position_open)),
                    "strategies": self.strategies,
                    "timeframe": self.candle_timeframe,
                    "fast_period": self.fast_period,
                    "slow_period": self.slow_period,
                    "use_macd": getattr(self, "use_macd", False),
                    "macd_fast": self.macd_fast,
                    "macd_slow": self.macd_slow,
                    "macd_signal": self.macd_signal,
                    "use_macd_hist": getattr(self, "use_macd_hist", False),
                    "hist_bars_threshold": getattr(self, "hist_bars_threshold", 3),
                    "use_rsi": getattr(self, "use_rsi", False),
                    "rsi_period": self.rsi_period,
                    "rsi_overbought": getattr(self, "rsi_overbought", 70),
                    "rsi_oversold": getattr(self, "rsi_oversold", 30),
                    "use_elliott": bool(getattr(self, "use_elliott", False)),
                    "elliott_zigzag_pct": round(float(getattr(self, "elliott_zigzag_pct", 0.8) or 0.8), 4),
                    "elliott_pivot_bars": int(getattr(self, "elliott_pivot_bars", 3) or 3),
                    "elliott_cluster_tolerance_pct": round(float(getattr(self, "elliott_cluster_tolerance_pct", 0.45) or 0.45), 4),
                    "elliott_require_confirmation": bool(getattr(self, "elliott_require_confirmation", True)),
                    "elliott": self._build_elliott_state_snapshot(eff_scale),
                    "use_tema": bool(getattr(self, "use_tema", False)),
                    "tema_period": int(getattr(self, "tema_period", 9) or 9),
                    "tema_long_bars": int(getattr(self, "tema_long_bars", 3) or 3),
                    "tema_short_bars": int(getattr(self, "tema_short_bars", 1) or 1),
                    "tema_flat_exit_bars": int(getattr(self, "tema_flat_exit_bars", 0) or 0),
                    "tema_value": round(float(self.tema_value), eff_scale) if getattr(self, "tema_value", None) is not None else None,
                    "tema_prev_value": round(float(self.prev_tema_value), eff_scale) if getattr(self, "prev_tema_value", None) is not None else None,
                    "tema_direction": getattr(self, "_tema_direction", None),
                    "tema_up_bars": int(getattr(self, "_tema_up_bars", 0) or 0),
                    "tema_down_bars": int(getattr(self, "_tema_down_bars", 0) or 0),
                    "tema_flat_bars": int(getattr(self, "_tema_flat_bars", 0) or 0),
                    "tema_confirmed_trend": getattr(self, "_tema_confirmed_trend", None),
                    "tema_bar_key": getattr(self, "_tema_last_eval_bar_key", None),
                    "tema_startup_bar_key": getattr(self, "_tema_startup_bar_key", None),
                    "tema_flat_exit_consumed_bar_key": getattr(self, "_tema_flat_exit_consumed_bar_key", None),
                    "max_position_percent": getattr(self, "max_position_percent", 50.0),
                    "fast_ma": round(self.fast_ma, eff_scale) if self.fast_ma is not None else None,
                    "slow_ma": round(self.slow_ma, eff_scale) if self.slow_ma is not None else None,
                    "ma_spread": round(self.get_ma_spread() or 0.0, eff_scale) if self.get_ma_spread() is not None else None,
                    "macd_line": round(self.macd_line, 6) if self.macd_line is not None else None,
                    "signal_line": round(self.signal_line, 6) if self.signal_line is not None else None,
                    "histogram": round(self.histogram, 6) if self.histogram is not None else None,
                    "rsi_value": round(self.rsi_value, 2) if self.rsi_value is not None else None,
                    "last_signal": self.last_signal,
                    "signal_combine_mode": self.signal_combine_mode,
                    "strategy_weights": getattr(self, "strategy_weights", {}),
                    "daily_realized_pl": round(self.daily_realized_pl, 2),
                    "daily_loss_limit": self.daily_loss_limit,
                    "daily_loss_exceeded": bool(self.daily_loss_exceeded),
                    "adverse_exit_percent": round(self.adverse_exit_percent, 2),
                    "use_trailing_stop": bool(getattr(self, "use_trailing_stop", False)),
                    "use_breakeven": bool(getattr(self, "use_breakeven", False)),
                    "breakeven_percent": round(float(getattr(self, "breakeven_percent", 1.5) or 1.5), 2),
                    "peak_position_price": round(float(self._peak_position_price), eff_scale) if getattr(self, "_peak_position_price", None) else None,
                    "adverse_exit_locked_side": getattr(self, "_adverse_exit_locked_side", None),
                    "use_bias": bool(getattr(self, "use_bias", False)),
                    "bias_entry_used": bool(getattr(self, "bias_entry_used", False)),
                    "bias_baseline_trades_count": baseline_trades,
                    "adverse_exit_bar_key": getattr(self, "_adverse_exit_bar_key", None),
                    "last_adverse_exit_ts": float(getattr(self, "_last_adverse_exit_ts", 0.0) or 0.0),
                    "post_adverse_bias_pending": bool(getattr(self, "_post_adverse_bias_pending", False)),
                    "ma_confirmed_side": getattr(self, "_ma_confirmed_side", None),
                    "ma_hyst_active": bool(getattr(self, "_ma_hyst_active", False)),
                    "ma_hyst_origin_side": getattr(self, "_ma_hyst_origin_side", None),
                    "macd_confirmed_side": getattr(self, "_macd_confirmed_side", None),
                    "macd_hyst_active": bool(getattr(self, "_macd_hyst_active", False)),
                    "macd_hyst_origin_side": getattr(self, "_macd_hyst_origin_side", None),
                    "config_signature": self._compute_config_signature(),
                    "deferred_order": getattr(self, "deferred_order", None)
                }
            }
            extra_state = self._extra_state_data()
            if extra_state:
                state_data.update(extra_state)
            state_lock = getattr(self, '_state_lock', None)
            if state_lock:
                state_lock.acquire()
            try:
                tmp_state = workdir_state + ".tmp"
                with open(tmp_state, 'w', encoding='utf-8') as f:
                    json.dump(state_data, f, ensure_ascii=False, indent=2)
                os.replace(tmp_state, workdir_state)
            finally:
                if state_lock:
                    state_lock.release()
        except Exception as e:
            logger.debug(f"Save state error: {e}")

    def _uses_native_stream_candles(self) -> bool:
        """
        Возвращает True для брокеров с полноценным потоком live-свечей (БКС, Т-Банк, Финам),
        где живая свеча формируется напрямую биржевым потоком (CandleStick WS / MarketDataStream / SubscribeBars),
        и модификация баров через среднюю цену стакана (_update_live_candle) не требуется.
        """
        return bool(
            getattr(self, "use_candle_subscription", True)
            and getattr(self, "broker_id", "bcs") in ("bcs", "tinkoff", "tbank", "finam")
        )

    def _get_macd_step_deadband(self) -> float:
        """
        Вычисляет порог микро-шума гистограммы MACD, соответствующий ~1.5 минимальным шагам цены (price_step).
        Защищает от ложных пересечений при бид-аск дребезге в 1 копейку/шаг цены, когда линии MACD и Signal слились.
        """
        step = float(getattr(self, "price_step", 0.01) or 0.01)
        if step <= 0:
            step = 0.01
        fast_p = max(1, int(getattr(self, "macd_fast", 12) or 12))
        slow_p = max(fast_p + 1, int(getattr(self, "macd_slow", 26) or 26))
        sig_p = max(1, int(getattr(self, "macd_signal", 9) or 9))
        k_f = 2.0 / (fast_p + 1.0)
        k_s = 2.0 / (slow_p + 1.0)
        k_sig = 2.0 / (sig_p + 1.0)
        one_step_hist = step * abs(k_f - k_s) * (1.0 - k_sig)
        return max(one_step_hist * 1.5, step * 0.05, 1e-9)

    def _build_elliott_state_snapshot(self, eff_scale: int = 4) -> Optional[Dict[str, Any]]:
        """Формирует компактный снимок состояния волн Эллиотта для сохранения в state.json и отображения в UI."""
        if not getattr(self, "use_elliott", False):
            return None
        st = getattr(self, "_elliott_status", None) or {}
        prim_cl = st.get("primary_cluster")
        prim_compact = None
        if isinstance(prim_cl, dict):
            prim_compact = {
                "center_price": round(float(prim_cl.get("center_price") or 0.0), eff_scale),
                "low_price": round(float(prim_cl.get("low_price") or 0.0), eff_scale),
                "high_price": round(float(prim_cl.get("high_price") or 0.0), eff_scale),
                "target_wave": prim_cl.get("target_wave"),
                "role": prim_cl.get("role"),
                "ratios": prim_cl.get("ratios") or [],
                "distinct_sources_count": int(prim_cl.get("distinct_sources_count") or 0),
            }
        inv_p = st.get("invalidation_price")
        return {
            "pattern_type": st.get("pattern_type"),
            "pattern_direction": st.get("pattern_direction"),
            "current_wave": st.get("current_wave"),
            "sub_type": st.get("sub_type"),
            "trend_state": st.get("trend_state"),
            "invalidation_price": round(float(inv_p), eff_scale) if inv_p is not None else None,
            "extended_wave": st.get("extended_wave"),
            "alternation_expected": st.get("alternation_expected"),
            "in_cluster": bool(st.get("in_cluster", False)),
            "primary_cluster": prim_compact,
            "divergence_detected": bool(st.get("divergence_detected", False)),
            "divergence_reason": st.get("divergence_reason") or "",
            "price_action_confirmed": bool(st.get("price_action_confirmed", False)),
            "wave3_max_macd_confirmed": bool(st.get("wave3_max_macd_confirmed", False)),
            "notes": list(st.get("notes") or [])[:4],
        }

    def _is_weekly_timeframe(self) -> bool:
        tf_upper = str(getattr(self, "candle_timeframe", "") or "").strip().upper()
        return tf_upper == "W" or int(getattr(self, "interval_minutes", 0) or 0) >= 10080

    def _get_required_history_candles(self) -> int:
        # Для недельного таймфрейма W потолок истории — 400 свечей (~7.7-8 лет).
        # Для всех остальных таймфреймов единый диапазон — 600 свечей для прогрева индикаторов и волн Эллиотта.
        # Для молодых бумаг брокер вернёт фактическую доступную историю.
        if self._is_weekly_timeframe():
            return 400
        return 600

    def _is_bar_key_open(self, bar_key: Optional[str], assume_market_open: bool = False) -> bool:
        """
        Определяет, является ли свеча с ключом bar_key текущей ещё не сформированной (601-й открытой) свечой.
        В режиме бэктеста или closed_candles_only открытые свечи не выделяются.

        Свеча считается открытой, пока текущее время находится внутри её временного бакета
        (bar_key >= cur_bucket_key), независимо от кратковременного закрытия сессии (клиринг, ночь,
        выходной до смены недельного/дневного бакета). Это сохраняет единую семантику с
        _get_closed_candles_for_elliott / _get_closed_macd_hist_series и гарантирует
        корректное таймерное закрытие свечи при переходе бакета.
        """
        if not bar_key or getattr(self, "closed_candles_only", False) or getattr(self, "backtest_mode", False):
            return False
        try:
            cur_bucket_key = candle_key({"time": self._get_current_bucket_time()})
        except Exception:
            cur_bucket_key = ""
        if not cur_bucket_key or bar_key < cur_bucket_key:
            return False
        return True

    def _schedule_bar_close_sync(self, closed_bar_key: Optional[str]) -> None:
        """Ставит в очередь синхронизацию последних 50 свечей после формирования 601-й свечи."""
        if not closed_bar_key or getattr(self, "backtest_mode", False) or getattr(self, "closed_candles_only", False):
            return
        last_synced = getattr(self, "_last_synced_closed_bar_key", None)
        if last_synced and closed_bar_key <= last_synced:
            return
        if closed_bar_key == getattr(self, "_bar_close_sync_exhausted_key", None):
            return
        pending_k = getattr(self, "_pending_bar_close_sync_key", None)
        if pending_k and closed_bar_key < pending_k:
            return
        if pending_k != closed_bar_key:
            self._pending_bar_close_sync_key = closed_bar_key
            self._pending_bar_close_detected_ts = time_module.time()
            self._pending_bar_close_retries = 0

    def _is_closed_bar_awaiting_rest_sync(self, closed_key: Optional[str]) -> bool:
        """
        Возвращает True, если только что закрывшийся бар `closed_key` ещё ожидает
        подтверждающей REST-синхронизации `bar_close`, чтобы не рассчитывать закрытые
        сигналы (TEMA / Elliott) по неподтверждённой WS-свече.
        """
        if not closed_key or getattr(self, "backtest_mode", False) or getattr(self, "closed_candles_only", False):
            return False
        exhausted_k = getattr(self, "_bar_close_sync_exhausted_key", None)
        if exhausted_k and closed_key == exhausted_k:
            return False
        last_synced = getattr(self, "_last_synced_closed_bar_key", None)
        if last_synced and closed_key <= last_synced:
            return False
        pending_k = getattr(self, "_pending_bar_close_sync_key", None)
        if pending_k != closed_key:
            # Страховка: если закрывшийся бар строго новее последнего подтверждённого REST-бара,
            # автоматически ставим его в очередь bar_close-синхронизации и блокируем преждевременный сигнал.
            if last_synced and closed_key > last_synced:
                self._schedule_bar_close_sync(closed_key)
                return getattr(self, "_pending_bar_close_sync_key", None) == closed_key
            return False
        detected_ts = float(getattr(self, "_pending_bar_close_detected_ts", 0.0) or 0.0)
        if detected_ts > 0.0 and (time_module.time() - detected_ts) > 30.0:
            self._bar_close_sync_exhausted_key = closed_key
            self._pending_bar_close_sync_key = None
            self._pending_bar_close_retries = 0
            return False
        return True

    def _has_pending_closed_bar_rest_sync(self) -> bool:
        """Быстрая проверка, ожидает ли текущий последний закрытый бар REST-синхронизации `bar_close`."""
        if getattr(self, "backtest_mode", False) or getattr(self, "closed_candles_only", False):
            return False
        if not getattr(self, "_pending_bar_close_sync_key", None) and not getattr(self, "_last_synced_closed_bar_key", None):
            return False
        candles_src = self.store.valid_candles() if hasattr(self, "store") else self.candles
        _, closed_key = self._get_closed_candles_for_elliott(candles_src or [])
        return self._is_closed_bar_awaiting_rest_sync(closed_key)

    def _load_historical_candles(self) -> bool:
        # Для прогрева EMA/MACD/TEMA и волновой разметки Эллиотта запрашиваем 600 закрытых свечей
        # (+1 возможную открытую 601-ю свечу при старте в ходе торгов; для W потолок — 400).
        required_closed = self._get_required_history_candles()
        fetch_count = required_closed if self._is_weekly_timeframe() else (required_closed + 1)
        self._last_bcs_candles_sync_attempt_ts = time_module.time()
        candles_data = self.get_candles(self.ticker, self.interval_minutes, fetch_count)
        if candles_data:
            last_k = candle_key(candles_data[-1])
            open_key = last_k if self._is_bar_key_open(last_k) else None
            self.store.bulk_load(candles_data, open_bar_key=open_key)
            self.candles = self.store.valid_candles()
            self._tracked_open_bar_key = self.store.open_bar_key()
            closed_list = self.store.closed_candles()
            self._last_synced_closed_bar_key = candle_key(closed_list[-1]) if closed_list else None
            self._pending_bar_close_sync_key = None
            self._pending_bar_close_retries = 0
            self._bar_close_sync_exhausted_key = None
            stats = self.store.stats()
            if self.candles:
                self.cached_price = float(self.candles[-1].get('close', 0.0))
                if self.cached_price > 0:
                    self.last_price_fetch = time_module.time()
                logger.info(
                    f"[{self._get_bot_label()}] Загружено {stats['valid']} валидных свечей ({self.candle_timeframe}, "
                    f"закрыто={stats['closed']}, открытая={stats['has_open']}, всего={stats['total']}, "
                    f"отфильтровано={stats['filtered_out']}): "
                    f"{self.candles[0].get('time')} -> {self.candles[-1].get('time')}, "
                    f"стартовая цена C={self.cached_price}"
                )
                # Для БКС и Т-Банка не используем среднюю цену стакана (mid_price) для модификации свечи:
                # опираемся строго на реальные биржевые бары и тики из свечного потока брокера
                if not getattr(self, 'closed_candles_only', False) and not self._uses_native_stream_candles():
                    try:
                        cur_p = self.get_current_price(force_update=True)
                        if cur_p and cur_p > 0:
                            self._update_live_candle(cur_p)
                    except Exception:
                        pass
                self._last_bcs_candles_sync_ts = time_module.time()
            return bool(self.candles)

        self._last_bcs_candles_sync_ts = 0.0
        logger.warning(
            f"⚠️ [{self._get_bot_label()}] Не удалось загрузить исторические свечи для {self.ticker} "
            f"({self.candle_timeframe}): адаптер вернул пустой ответ. Индикаторы будут в ожидании до повторной синхронизации."
        )
        return False

    def _sync_bcs_historical_candles(
        self,
        reason: str = "bar_close",
        tail_count: Optional[int] = None,
        expected_closed_key: Optional[str] = None,
    ) -> bool:
        """
        Синхронизация исторических свечей для всех адаптеров (БКС, Т-Банк, Алор, Финам, Paper/MOEX ISS):
          - Штатный режим (по закрытию 601-й свечи, session_open, ws_reconnect): загружаем лёгкий хвост
            из последних 50 свечей (включая только что сформированную 601-ю), объединяем с буфером
            и удаляем 1-ю (самую старую) свечу, поддерживая ровно 600 закрытых (+1 открытую).
          - Если буфер пуст/неполный или после долгого обрыва обнаружен разрыв > 50 баров (нет перекрытия),
            автоматически выполняется полный добор до 600 закрытых свечей (400 для W).
        """
        broker_id_val = getattr(self, "broker_id", "bcs")
        broker_label = getattr(self, "broker_name", None) or (
            "Т-Банк" if broker_id_val in ("tinkoff", "tbank")
            else ("Финам" if broker_id_val == "finam" else ("Алор" if broker_id_val == "alor" else ("Paper (MOEX ISS)" if broker_id_val == "paper" else "БКС")))
        )
        self._last_bcs_candles_sync_attempt_ts = time_module.time()
        self._last_sync_confirmed_expected_key = False
        try:
            required_closed = self._get_required_history_candles()
            min_sync_bars = 3 if self._is_weekly_timeframe() else max(self.slow_period, 10)
            existing_closed_cnt = len(self.store.closed_candles())
            full_fetch_count = required_closed if self._is_weekly_timeframe() else (required_closed + 1)

            use_full = existing_closed_cnt < min_sync_bars
            if use_full:
                fetch_count = full_fetch_count
            else:
                eff_tail = max(10, int(tail_count if tail_count is not None else getattr(self, "_tail_sync_candles", 50)))
                # +1 чтобы даже при уже открывшемся новом баре в хвосте гарантированно было >= eff_tail закрытых свечей
                fetch_count = min(full_fetch_count, eff_tail + 1)

            candles_data = self.get_candles(self.ticker, self.interval_minutes, fetch_count)
            if not candles_data:
                logger.warning(
                    f"⚠️ [{self._get_bot_label()} {broker_label}] Синхронизация свечей ({reason}, {self.candle_timeframe}, "
                    f"запрошено={fetch_count}) вернула пустой ответ."
                )
                return False

            temp_store = CandleStore(max_candles=max(fetch_count, required_closed), allow_live_extra=True)
            temp_store.bulk_load(candles_data)
            new_valid = temp_store.valid_candles()
            if not new_valid:
                return False

            # Если при доборе хвоста (50 свечей) нет временного перекрытия с текущим хранилищем (пропущено > 50 баров),
            # автоматически переключаемся на полную загрузку 600 свечей, чтобы исключить разрыв в истории.
            if not use_full and not self.store.has_overlap_with(new_valid):
                use_full = True
                full_data = self.get_candles(self.ticker, self.interval_minutes, full_fetch_count)
                if full_data:
                    temp_full = CandleStore(max_candles=max(full_fetch_count, required_closed), allow_live_extra=True)
                    temp_full.bulk_load(full_data)
                    full_valid = temp_full.valid_candles()
                    if full_valid:
                        new_valid = full_valid

            if use_full and len(new_valid) < min_sync_bars:
                return False

            # Запоминаем OHLCV проверяемого закрытого бара ДО синхронизации, чтобы пересчитать Elliott/TEMA,
            # если REST уточнил финальные значения закрывшейся 601-й свечи по сравнению с WS-снимком.
            before_closed_bar = self.store.get_candle(expected_closed_key) if expected_closed_key else None
            new_keys_set = {candle_key(c) for c in new_valid}
            if expected_closed_key:
                self._last_sync_confirmed_expected_key = expected_closed_key in new_keys_set

            # Сохраняем текущую формирующуюся живую свечу (например, новую 602-ю), если она новее REST
            # или совпадает с последним открытым баром REST — сливаем актуальный live close/high/low/volume.
            prev_last = self.store.last_candle()
            rest_last = new_valid[-1]
            prev_k = candle_key(prev_last) if prev_last is not None else ""
            rest_k = candle_key(rest_last) if rest_last is not None else ""
            preserve_live = False
            if prev_last is not None and rest_last is not None and prev_k and rest_k:
                if prev_k > rest_k:
                    preserve_live = True
                elif prev_k == rest_k and prev_k != expected_closed_key and self._is_bar_key_open(prev_k):
                    preserve_live = True

            eff_last_k = prev_k if (preserve_live and prev_k and (not rest_k or prev_k >= rest_k)) else rest_k
            if expected_closed_key and eff_last_k == expected_closed_key:
                next_open_key = None
            elif eff_last_k and self._is_bar_key_open(eff_last_k):
                next_open_key = eff_last_k
            else:
                next_open_key = None

            # Атомарная синхронизация истории: объединяем хвост 50 свечей со старыми барами и вытесняем 1-ю свечу
            # при превышении 600 закрытых (400 для W), чтобы 2-я стала 1-й.
            self.store.replace_with_history(
                new_valid,
                preserve_last=(prev_last if preserve_live else None),
                open_bar_key=next_open_key,
            )

            self.candles = self.store.valid_candles()
            if not self.candles:
                return False

            self._tracked_open_bar_key = self.store.open_bar_key()
            closed_after = self.store.closed_candles()
            # Продвигаем _last_synced_closed_bar_key ТОЛЬКО до закрытых баров, реально подтверждённых REST-ответом
            synced_closed_keys = [candle_key(c) for c in closed_after if candle_key(c) in new_keys_set]
            if synced_closed_keys:
                confirmed_last_closed_k = synced_closed_keys[-1]
                prev_synced_k = getattr(self, "_last_synced_closed_bar_key", None)
                if not prev_synced_k or confirmed_last_closed_k >= prev_synced_k:
                    self._last_synced_closed_bar_key = confirmed_last_closed_k
                exhausted_k = getattr(self, "_bar_close_sync_exhausted_key", None)
                if exhausted_k and exhausted_k <= confirmed_last_closed_k:
                    self._bar_close_sync_exhausted_key = None

            # Если REST уточнил OHLCV только что закрывшейся свечи — разрешаем повторный расчёт Elliott/TEMA
            if expected_closed_key:
                after_closed_bar = self.store.get_candle(expected_closed_key)
                if after_closed_bar is not None and after_closed_bar != before_closed_bar:
                    if getattr(self, "_last_elliott_eval_bar_key", None) == expected_closed_key:
                        self._last_elliott_eval_bar_key = None
                    if getattr(self, "_tema_last_eval_bar_key", None) == expected_closed_key:
                        self._tema_last_eval_bar_key = None
                if (
                    getattr(self, "_last_sync_confirmed_expected_key", False)
                    and getattr(self, "_pending_bar_close_sync_key", None) == expected_closed_key
                ):
                    self._pending_bar_close_sync_key = None
                    self._pending_bar_close_retries = 0
                    if getattr(self, "_bar_close_sync_exhausted_key", None) == expected_closed_key:
                        self._bar_close_sync_exhausted_key = None

            self.cached_price = float(self.candles[-1].get('close', 0.0) or self.cached_price or 0.0)
            self._last_bcs_candles_sync_ts = time_module.time()

            # Запоминаем подтверждённые направления тренда до синхронизации, чтобы плановая калибровка цифр
            # не вызывала ложного сигнала пересечения, но если на реальном графике произошёл подтверждённый
            # выход/пересечение за время рассинхрона — фиксируем его.
            was_macd_confirmed = getattr(self, "_macd_confirmed_side", None)
            was_ma_confirmed = getattr(self, "_ma_confirmed_side", None)
            prev_latched_macd = getattr(self, "_latched_macd_signal", None)
            prev_latched_ma = getattr(self, "_latched_ma_signal", None)

            self.update_indicators()

            now_macd_confirmed = getattr(self, "_macd_confirmed_side", None)
            now_ma_confirmed = getattr(self, "_ma_confirmed_side", None)

            # Выравниваем prev_* по актуализированному ряду, чтобы следующий тик сравнивался с чистой базой
            self.prev_fast_ma = self.fast_ma
            self.prev_slow_ma = self.slow_ma
            self.prev_macd_line = self.macd_line
            self.prev_signal_line = self.signal_line
            self.prev_rsi_value = self.rsi_value

            if was_macd_confirmed is None or now_macd_confirmed is None or was_macd_confirmed == now_macd_confirmed:
                self._latched_macd_signal = prev_latched_macd
            if was_ma_confirmed is None or now_ma_confirmed is None or was_ma_confirmed == now_ma_confirmed:
                self._latched_ma_signal = prev_latched_ma

            stats = self.store.stats()
            mode_tag = "полная" if use_full else f"хвост {len(new_valid)}"
            raw_scale = getattr(self, "price_scale", None)
            c_scale = max(0, int(raw_scale)) if raw_scale is not None else 4
            price_str = f"{float(self.cached_price):.{c_scale}f}" if self.cached_price is not None else "None"
            logger.info(
                f"🔄 [{self._get_bot_label()} {broker_label}] Синхронизация свечей ({reason}, {mode_tag}, {self.candle_timeframe}): "
                f"закрыто {stats['closed']}" + (f" (+{stats['has_open']} открытая)" if stats['has_open'] else "")
                + f" до {self.candles[-1].get('time')}, C={price_str}"
                + (
                    f" | MACD={self.macd_line:.4f}, Signal={self.signal_line:.4f}, Hist={self.histogram:+.4f}"
                    if (self.macd_line is not None and self.signal_line is not None and self.histogram is not None)
                    else ""
                )
            )
            self.save_state()
            return True
        except Exception as e:
            logger.debug(f"[{self._get_bot_label()} {broker_label}] Ошибка фоновой синхронизации исторических свечей: {e}")
            return False

    def _get_current_bucket_time(self) -> str:
        """Определяет округленное начало текущего интервала таймфрейма в UTC ISO формате."""
        now = datetime.now(timezone.utc)
        mins = max(1, self.interval_minutes)
        if mins >= 10080:
            msk_tz = timezone(timedelta(hours=3))
            now_msk = now.astimezone(msk_tz)
            monday_msk = (now_msk - timedelta(days=now_msk.weekday())).replace(
                hour=0, minute=0, second=0, microsecond=0
            )
            last_c = self.store.last_candle() if hasattr(self, "store") else None
            if last_c is not None:
                last_k = candle_key(last_c)
                if last_k:
                    try:
                        last_dt = datetime.fromisoformat(last_k.replace("Z", "+00:00"))
                        last_msk = last_dt.astimezone(msk_tz)
                        last_monday_date = (last_msk - timedelta(days=last_msk.weekday())).date()
                        if last_monday_date == monday_msk.date():
                            return last_k
                        if last_dt.hour == 0 and last_dt.minute == 0:
                            return monday_msk.strftime("%Y-%m-%dT00:00:00Z")
                    except Exception:
                        pass
            return monday_msk.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        if mins >= 1440:
            msk_tz = timezone(timedelta(hours=3))
            now_msk = now.astimezone(msk_tz)
            last_c = self.store.last_candle() if hasattr(self, "store") else None
            if last_c is not None:
                last_k = candle_key(last_c)
                if last_k:
                    try:
                        last_dt = datetime.fromisoformat(last_k.replace("Z", "+00:00"))
                        if last_dt.astimezone(msk_tz).date() == now_msk.date():
                            return last_k
                        if last_dt.hour == 0 and last_dt.minute == 0:
                            return now_msk.strftime("%Y-%m-%dT00:00:00Z")
                    except Exception:
                        pass
            bucket_msk = now_msk.replace(hour=0, minute=0, second=0, microsecond=0)
            return bucket_msk.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        elif mins >= 60:
            bucket_hours = mins // 60
            h = (now.hour // bucket_hours) * bucket_hours
            bucket = now.replace(hour=h, minute=0, second=0, microsecond=0)
        else:
            m = (now.minute // mins) * mins
            bucket = now.replace(minute=m, second=0, microsecond=0)
        return bucket.strftime("%Y-%m-%dT%H:%M:%SZ")

    def _get_current_bar_key(self) -> Optional[str]:
        """Возвращает нормализованный ключ текущего временного бара (UTC ISO)."""
        if getattr(self, 'closed_candles_only', False):
            last_c = self.store.last_candle() if hasattr(self, "store") else None
            if last_c is not None:
                k = candle_key(last_c)
                if k:
                    return k
        try:
            bucket_key = self._get_current_bucket_time()
            if bucket_key:
                return bucket_key
        except Exception:
            pass
        candles = getattr(self, 'candles', None)
        if candles:
            k = candle_key(candles[-1])
            if k:
                return k
        return None

    def is_market_open(self, target_dt: Optional[datetime] = None) -> bool:
        """
        Динамическая проверка доступности торгов по расписанию брокера / MOEX ISS.
        Не блокирует выходные дни (суббота/воскресенье), если биржа или брокер проводят торги.
        """
        if target_dt is None and hasattr(self, "is_trading_available"):
            avail, _ = self.is_trading_available(self.ticker)
            return bool(avail)
        eff_type = self.effective_order_type() if hasattr(self, "effective_order_type") else getattr(self, "order_type", "market")
        cls_code = str(getattr(self, "class_code", "TQBR") or "TQBR")
        return is_market_open(target_dt, ticker=self.ticker, class_code=cls_code, adapter=getattr(self, "adapter", None), order_type=eff_type)

    def _update_live_candle(self, curr_p: float) -> bool:
        """
        Обновляет текущую формирующуюся свечу либо открывает новую при переходе границы интервала.
        Гарантирует строгое совпадение индикаторов с графиком брокера в реальном времени.
        Возвращает True, если свеча в хранилище была изменена или создана.
        """
        if not curr_p or curr_p <= 0:
            return False

        last_c = self.store.last_candle()
        if last_c is not None:
            ref_close = float(last_c.get('close', 0.0) or 0.0)
            if ref_close > 0 and abs(curr_p - ref_close) / ref_close > 0.15:
                logger.debug(
                    f"⚠️ [{self._get_bot_label()}] Отфильтрован аномальный тик {curr_p:.4f} ₽ по {self.ticker} "
                    f"(отклонение >15% от последней свечи {ref_close:.4f} ₽)"
                )
                return False

        self.cached_price = curr_p

        # Если торговая сессия закрыта (ночь, клиринг, нерабочий день), не генерируем искусственные бары в будущее!
        if not self.is_market_open():
            if not self.candles:
                self.candles = self.store.valid_candles()
            return False

        bucket_time = self._get_current_bucket_time()
        bucket_key = candle_key({'time': bucket_time})
        changed = False
        prev_open = getattr(self, "_tracked_open_bar_key", None) or self.store.open_bar_key()
        eff_open_key = bucket_key

        if last_c is not None:
            last_key = candle_key(last_c)
            if last_key == bucket_key:
                c_dict = dict(last_c)
                c_dict['close'] = curr_p
                c_dict['high'] = max(float(c_dict.get('high', curr_p)), curr_p)
                c_dict['low'] = min(float(c_dict.get('low', curr_p)), curr_p)
                vol = int(c_dict.get('volume', 0) or 0)
                c_dict['volume'] = max(1, vol)
                changed = self.store.upsert(c_dict, is_open=True)
            elif last_key < bucket_key:
                # Предыдущая открытая (601-я) свеча закрылась — ставим в очередь синхронизацию последних 50 свечей.
                # Даже если _tracked_open_bar_key был None или отстал от last_key, синхронизируем фактический закрывшийся бар.
                last_synced = getattr(self, "_last_synced_closed_bar_key", None) or ""
                closed_to_sync: Optional[str] = None
                if last_key and (not last_synced or last_key > last_synced):
                    closed_to_sync = last_key
                elif prev_open and bucket_key > prev_open:
                    closed_to_sync = prev_open
                if closed_to_sync:
                    self._schedule_bar_close_sync(closed_to_sync)
                # Наступил новый период и пришла реальная сделка — открываем новый 601-й бар
                new_c = {
                    'time': bucket_time,
                    'open': curr_p,
                    'high': curr_p,
                    'low': curr_p,
                    'close': curr_p,
                    'volume': 1
                }
                changed = self.store.upsert(new_c, is_open=True)
            else:
                eff_open_key = last_key
                c_dict = dict(last_c)
                c_dict['close'] = curr_p
                c_dict['high'] = max(float(c_dict.get('high', curr_p)), curr_p)
                c_dict['low'] = min(float(c_dict.get('low', curr_p)), curr_p)
                vol = int(c_dict.get('volume', 0) or 0)
                c_dict['volume'] = max(1, vol)
                changed = self.store.upsert(c_dict, is_open=True)
        else:
            new_c = {
                'time': bucket_time,
                'open': curr_p,
                'high': curr_p,
                'low': curr_p,
                'close': curr_p,
                'volume': 1
            }
            changed = self.store.upsert(new_c, is_open=True)

        self._tracked_open_bar_key = self.store.open_bar_key() or eff_open_key
        if changed or not self.candles:
            self.candles = self.store.valid_candles()
        return changed

    def apply_closed_candle(self, candle_dict: Dict[str, Any]) -> bool:
        """
        Применяет полностью закрытую свечу старшего таймфрейма в хранилище и один раз
        пересчитывает индикаторы без создания фиктивных живых баров.
        """
        if not candle_dict:
            return False
        c_close = float(candle_dict.get('close') or 0.0)
        if c_close <= 0:
            return False
        self.cached_price = c_close
        changed = self.store.upsert({
            'time': candle_dict.get('time'),
            'open': float(candle_dict.get('open') or c_close),
            'high': float(candle_dict.get('high') or c_close),
            'low': float(candle_dict.get('low') or c_close),
            'close': c_close,
            'volume': max(1, int(float(candle_dict.get('volume', 0) or 1))),
        })
        if changed or not self.candles:
            self.candles = self.store.valid_candles()
        self.update_indicators()
        return changed

    @staticmethod
    def _get_max_breakeven_percent() -> float:
        return 100.0

    def _compute_protection_gain_pct(self, side: str, curr_p: float, entry_p: float) -> float:
        if entry_p <= 0 or curr_p <= 0:
            return 0.0
        if str(side).lower() in ("short", "sell", "2"):
            return ((entry_p - curr_p) / entry_p) * 100.0
        return ((curr_p - entry_p) / entry_p) * 100.0

    def _compute_protection_loss_pct(self, side: str, curr_p: float, ref_p: float) -> float:
        if ref_p <= 0 or curr_p <= 0:
            return 0.0
        if str(side).lower() in ("short", "sell", "2"):
            return ((curr_p - ref_p) / ref_p) * 100.0
        return ((ref_p - curr_p) / ref_p) * 100.0

    def _get_protection_pct_suffix(self) -> str:
        return " ГО" if (self._get_price_unit() == "пт." or getattr(self, "bot_type", "") == "futures") else ""

    def _get_deferred_adverse_threshold_pct(self, sig_price: float, side: str) -> float:
        return max(1.0, float(getattr(self, "adverse_exit_percent", 1.0)) * 1.5)

    def _should_defer_exit_for_clearing(self) -> Tuple[bool, str, float]:
        """
        Возвращает (True, reason, remaining_seconds), если прямо сейчас идет биржевой клиринг
        или активен защитный кулдаун после клирингового реджекта, и защитный выход следует
        отложить в deferred_order до окончания клиринга вместо отправки заведомо отклоняемой заявки.
        В базовом MABot возвращает (False, "", 0.0), переопределяется в FuturesBot для FORTS.
        """
        now_ts = time_module.time()
        clr_until = float(getattr(self, '_clearing_cooldown_until_ts', 0.0) or 0.0)
        if now_ts < clr_until:
            return True, "clearing_reject_cooldown", max(1.0, clr_until - now_ts)
        return False, "", 0.0

    def _defer_protective_exit_until_session_open(
        self,
        side: str,
        curr_p: float,
        stop_reason: str,
        clr_reason: str,
        clr_rem_sec: float,
        bar_key: Optional[str] = None,
        sources: Optional[List[str]] = None,
    ) -> None:
        """
        Ставит защитный выход (Adverse Exit, Trailing Stop, Breakeven, Breakdown Cross) в очередь
        deferred_order на время клиринга FORTS (14:00–14:05 / 18:50–19:05 МСК), не отправляя ордер
        в закрытую клиринговую сессию и не вызывая цикл реджектов.
        """
        now_ts = time_module.time()
        side_norm = 'sell' if str(side).lower() in ('sell', '2') else 'buy'
        rem_cd = max(5.0, float(clr_rem_sec or 30.0))
        self._clearing_cooldown_until_ts = max(
            float(getattr(self, '_clearing_cooldown_until_ts', 0.0) or 0.0),
            now_ts + rem_cd,
        )
        self._order_retry_cooldown_until = max(
            float(getattr(self, '_order_retry_cooldown_until', 0.0) or 0.0),
            now_ts + rem_cd,
        )
        qty_to_close = (
            int(self.current_quantity)
            if (side_norm == 'sell' and self.position_open and self.current_quantity > 0)
            else (int(self.short_quantity) if (side_norm == 'buy' and self.short_position_open and self.short_quantity > 0) else 0)
        )
        existing_def = getattr(self, 'deferred_order', None)
        already_queued = (
            isinstance(existing_def, dict)
            and bool(existing_def.get('is_closing'))
            and str(existing_def.get('side', '')).lower() == side_norm
        )
        if not already_queued:
            is_fut_maker = self._is_futures_maker_policy_active()
            is_emerg_stop = self._is_emergency_protective_exit_reason(stop_reason)
            self._register_deferred_order(
                {
                    'side': side_norm,
                    'quantity': qty_to_close,
                    'price': curr_p,
                    'signal_price': curr_p,
                    'is_short': False,
                    'is_closing': True,
                    'passive_entry': bool(is_fut_maker and not is_emerg_stop),
                    'aggressive_exit': bool(is_fut_maker and is_emerg_stop),
                    'signal_reason': stop_reason,
                    'signal_kind': stop_reason,
                    'signal_sources': list(sources or []),
                },
                reason="CLEARING_DEFERRED_EXIT",
            )
        if stop_reason in ("adverse_exit", "trailing_stop"):
            if bar_key:
                self._adverse_exit_bar_key = bar_key
            self._last_adverse_exit_ts = now_ts
            self._adverse_exit_locked_side = 'BUY' if side_norm == 'sell' else 'SELL'
            self._post_adverse_bias_pending = True
            self._latched_macd_signal = None
            self._latched_ma_signal = None
            self._latched_elliott_signal = None
        if now_ts - float(getattr(self, '_last_clearing_exit_defer_log_ts', 0.0) or 0.0) >= 30.0:
            self._last_clearing_exit_defer_log_ts = now_ts
            logger.info(
                f"⏸️ [Clearing Exit Guard] Защитный выход ({stop_reason.upper()}, {side_norm.upper()}) по {self.ticker} "
                f"отложен до завершения клиринга ({clr_reason}, ожидание ~{rem_cd:.0f} с)."
            )

    def evaluate_closed_sub_bar_protection(
        self,
        sub_price: float,
        main_bar_key: Optional[str] = None,
    ) -> bool:
        """
        Проверяет ситуативные защитные выходы (Breakeven, Adverse Exit, Trailing Stop)
        на закрытой свече младшего таймфрейма без пересчёта индикаторов старшего ТФ.
        Возвращает True, если позиция была закрыта (или выход поставлен в очередь на время клиринга).
        """
        curr_p = float(sub_price or 0.0)
        if curr_p <= 0:
            return False

        self.cached_price = curr_p
        now_loop = time_module.time()
        adverse_threshold_pct = max(0.05, float(getattr(self, 'adverse_exit_percent', 0.7)))
        use_trailing = bool(getattr(self, 'use_trailing_stop', False))
        use_breakeven = bool(getattr(self, 'use_breakeven', False))
        breakeven_threshold_pct = max(
            0.1,
            min(self._get_max_breakeven_percent(), float(getattr(self, 'breakeven_percent', 1.5) or 1.5)),
        )
        bar_key = main_bar_key or self._get_current_bar_key()
        defer_clr, clr_reason, clr_rem = self._should_defer_exit_for_clearing()
        if not defer_clr and not self.is_market_open():
            defer_clr = True
            clr_reason = "session_closed"
            clr_rem = self.get_clearing_cooldown_seconds()

        if self.position_open and self.average_price > 0:
            prev_peak = getattr(self, '_peak_position_price', None)
            if prev_peak is None or prev_peak < self.average_price:
                self._peak_position_price = max(self.average_price, curr_p)
            elif curr_p > prev_peak:
                self._peak_position_price = curr_p
            peak_p = float(self._peak_position_price or self.average_price)

            gain_pct = self._compute_protection_gain_pct('long', curr_p, self.average_price)
            if use_breakeven and gain_pct >= breakeven_threshold_pct:
                if defer_clr:
                    self._defer_protective_exit_until_session_open(
                        'sell', curr_p, "breakeven", clr_reason, clr_rem, bar_key=bar_key
                    )
                    return False
                self._last_adverse_exit_attempt_ts = now_loop
                if getattr(self, 'deferred_order', None) and not self.deferred_order.get('is_closing'):
                    self.clear_deferred_order("Сработала защита прибыли BREAKEVEN по LONG")
                self.cancel_orders_by_side('buy')
                self._last_close_reason = "breakeven"
                self._last_close_sources = []
                self._next_order_context = {'reason': 'breakeven', 'sources': []}
                try:
                    closed_ok = self.close_long()
                finally:
                    self._next_order_context = None
                if closed_ok:
                    if not self.position_open:
                        self._peak_position_price = None
                    self._adverse_exit_bar_key = None
                    self._last_adverse_exit_ts = 0.0
                    self._adverse_exit_locked_side = None
                    self._post_adverse_bias_pending = True
                    self._latched_macd_signal = None
                    self._latched_ma_signal = None
                    self._latched_elliott_signal = None
                    self._adverse_exit_block_until['long'] = 0.0
                    self.last_signal = 'SELL'
                    return True
                return False

            ref_stop_base = peak_p if use_trailing else self.average_price
            loss_pct = self._compute_protection_loss_pct('long', curr_p, ref_stop_base)
            if loss_pct >= adverse_threshold_pct:
                stop_reason = "trailing_stop" if use_trailing else "adverse_exit"
                if defer_clr:
                    self._defer_protective_exit_until_session_open(
                        'sell', curr_p, stop_reason, clr_reason, clr_rem, bar_key=bar_key
                    )
                    return False
                self._last_adverse_exit_attempt_ts = now_loop
                if getattr(self, 'deferred_order', None) and not self.deferred_order.get('is_closing'):
                    self.clear_deferred_order("Сработал защитный выход ADVERSE-EXIT против LONG")
                self.cancel_orders_by_side('buy')
                self._last_close_reason = stop_reason
                self._last_close_sources = []
                self._next_order_context = {'reason': stop_reason, 'sources': []}
                try:
                    closed_ok = self.close_long()
                finally:
                    self._next_order_context = None
                if closed_ok:
                    now_adv = time_module.time()
                    if not self.position_open:
                        self._peak_position_price = None
                    self._adverse_exit_bar_key = bar_key
                    self._last_adverse_exit_ts = now_adv
                    self._adverse_exit_locked_side = 'BUY'
                    self._post_adverse_bias_pending = True
                    self._latched_macd_signal = None
                    self._latched_ma_signal = None
                    self._latched_elliott_signal = None
                    self._adverse_exit_block_until['long'] = 0.0
                    self.last_signal = 'SELL'
                    return True
                return False

        elif self.short_position_open and self.short_average_price > 0:
            prev_peak = getattr(self, '_peak_position_price', None)
            if prev_peak is None or prev_peak > self.short_average_price or prev_peak <= 0:
                self._peak_position_price = min(self.short_average_price, curr_p)
            elif curr_p < prev_peak:
                self._peak_position_price = curr_p
            peak_p = float(self._peak_position_price or self.short_average_price)

            gain_pct = self._compute_protection_gain_pct('short', curr_p, self.short_average_price)
            if use_breakeven and gain_pct >= breakeven_threshold_pct:
                if defer_clr:
                    self._defer_protective_exit_until_session_open(
                        'buy', curr_p, "breakeven", clr_reason, clr_rem, bar_key=bar_key
                    )
                    return False
                self._last_adverse_exit_attempt_ts = now_loop
                if getattr(self, 'deferred_order', None) and not self.deferred_order.get('is_closing'):
                    self.clear_deferred_order("Сработала защита прибыли BREAKEVEN по SHORT")
                self.cancel_orders_by_side('sell')
                self._last_close_reason = "breakeven"
                self._last_close_sources = []
                self._next_order_context = {'reason': 'breakeven', 'sources': []}
                try:
                    closed_ok = self.close_short()
                finally:
                    self._next_order_context = None
                if closed_ok:
                    if not self.short_position_open:
                        self._peak_position_price = None
                    self._adverse_exit_bar_key = None
                    self._last_adverse_exit_ts = 0.0
                    self._adverse_exit_locked_side = None
                    self._post_adverse_bias_pending = True
                    self._latched_macd_signal = None
                    self._latched_ma_signal = None
                    self._latched_elliott_signal = None
                    self._adverse_exit_block_until['short'] = 0.0
                    self.last_signal = 'BUY'
                    return True
                return False

            ref_stop_base = peak_p if use_trailing else self.short_average_price
            loss_pct = self._compute_protection_loss_pct('short', curr_p, ref_stop_base)
            if loss_pct >= adverse_threshold_pct:
                stop_reason = "trailing_stop" if use_trailing else "adverse_exit"
                if defer_clr:
                    self._defer_protective_exit_until_session_open(
                        'buy', curr_p, stop_reason, clr_reason, clr_rem, bar_key=bar_key
                    )
                    return False
                self._last_adverse_exit_attempt_ts = now_loop
                if getattr(self, 'deferred_order', None) and not self.deferred_order.get('is_closing'):
                    self.clear_deferred_order("Сработал защитный выход ADVERSE-EXIT против SHORT")
                self.cancel_orders_by_side('sell')
                self._last_close_reason = stop_reason
                self._last_close_sources = []
                self._next_order_context = {'reason': stop_reason, 'sources': []}
                try:
                    closed_ok = self.close_short()
                finally:
                    self._next_order_context = None
                if closed_ok:
                    now_adv = time_module.time()
                    if not self.short_position_open:
                        self._peak_position_price = None
                    self._adverse_exit_bar_key = bar_key
                    self._last_adverse_exit_ts = now_adv
                    self._adverse_exit_locked_side = 'SELL'
                    self._post_adverse_bias_pending = True
                    self._latched_macd_signal = None
                    self._latched_ma_signal = None
                    self._latched_elliott_signal = None
                    self._adverse_exit_block_until['short'] = 0.0
                    self.last_signal = 'BUY'
                    return True
                return False

        return False

    def _on_candle_received(self, candle) -> None:
        """Callback для обновления свечей в реальном времени из WebSocket / gRPC."""
        try:
            c_dict = candle.to_dict() if hasattr(candle, 'to_dict') else (candle if isinstance(candle, dict) else {})
            c_close = float(c_dict.get('close') or getattr(candle, 'close', 0.0) or 0.0)
            if c_close <= 0:
                return

            c_time = c_dict.get('time') or c_dict.get('datetime_start') or (str(getattr(candle, 'datetime_start', '')) if hasattr(candle, 'datetime_start') else '')
            c_open = float(c_dict.get('open') or getattr(candle, 'open', c_close) or c_close)
            c_high = float(c_dict.get('high') or getattr(candle, 'high', max(c_open, c_close)) or max(c_open, c_close))
            c_low = float(c_dict.get('low') or getattr(candle, 'low', min(c_open, c_close)) or min(c_open, c_close))
            c_vol = int(c_dict.get('volume') or getattr(candle, 'volume', 0) or 0)
            c_time_str = str(c_time or '')

            is_native_broker = getattr(self, "broker_id", "bcs") in ("tinkoff", "tbank", "finam", "bcs", "alor")

            # Принимаем все свечи из нативного свечного потока брокера (включая сессии выходного дня и утренние бары),
            # чтобы индикаторы 1-в-1 совпадали с графиком терминала брокера.
            # Выставление реальных заявок во внебиржевое время по-прежнему контролируется через market_open в основном цикле.
            if not is_native_broker:
                if not self.is_market_open():
                    logger.debug(
                        f"[{self._get_bot_label()}] Пропуск внебиржевой свечи во внеторговое время ({c_time_str}, C={c_close})"
                    )
                    return

            # Потокобезопасный upsert с моделью «600 закрытых + 1 открытая (601-я)»
            c_key = candle_key({'time': c_time_str})
            is_open_bar = self._is_bar_key_open(c_key, assume_market_open=is_native_broker)
            prev_last = self.store.last_candle()
            prev_last_key = candle_key(prev_last) if prev_last is not None else None
            prev_open_key = getattr(self, "_tracked_open_bar_key", None) or self.store.open_bar_key()
            last_synced = getattr(self, "_last_synced_closed_bar_key", None) or ""
            closed_to_sync: Optional[str] = None
            if c_key:
                if not is_open_bar and (not last_synced or c_key > last_synced):
                    # Из потока пришла только что закрывшаяся свеча — ждём подтверждения по REST
                    closed_to_sync = c_key
                elif prev_last_key and c_key > prev_last_key and (not last_synced or prev_last_key > last_synced):
                    # Открылась новая свеча поверх неподтверждённой предыдущей (даже если _tracked_open_bar_key был None/устарел)
                    closed_to_sync = prev_last_key
                elif prev_open_key and c_key > prev_open_key:
                    closed_to_sync = prev_open_key
            if closed_to_sync:
                self._schedule_bar_close_sync(closed_to_sync)

            changed = self.store.upsert(
                {
                    'time': c_time_str,
                    'open': c_open,
                    'high': c_high,
                    'low': c_low,
                    'close': c_close,
                    'volume': c_vol,
                },
                is_open=is_open_bar,
            )

            if is_open_bar:
                self._tracked_open_bar_key = self.store.open_bar_key() or c_key
            else:
                self._tracked_open_bar_key = self.store.open_bar_key()

            # Если данные не изменились, пропускаем повторный расчёт
            if not changed:
                return

            self.candles = self.store.valid_candles()
            self.cached_price = c_close
            self.update_indicators()
            self.save_state()
        except Exception as e:
            logger.debug(f"[{self._get_bot_label()}] Ошибка обработки live-свечи: {e}")

    def _on_price_update(self, price: float) -> None:
        """Callback для обновления последней котировки сделки."""
        try:
            old_p = self.cached_price
            accepted = super()._on_price_update(price)
            if not accepted:
                return
            if price and price > 0:
                self.cached_price = price
                # Для старших таймфреймов (M5..D) и брокеров без нативного свечного стрима
                # синхронизируем текущую формирующуюся свечу по реальным сделкам без ожидания закрытия бара
                if not getattr(self, 'closed_candles_only', False) and (not self._uses_native_stream_candles() or self.interval_minutes > 1):
                    if self._update_live_candle(price):
                        self.update_indicators()
                if old_p != price:
                    self.save_state()
        except Exception as e:
            logger.debug(f"[{self._get_bot_label()}] Ошибка обработки цены: {e}")

    def calculate_sma(self, candles: List[Dict], period: int) -> Optional[float]:
        return store_calculate_sma(candles, period)

    def calculate_sma_series(self, candles: List[Dict], period: int) -> List[Optional[float]]:
        return store_calculate_sma_series(candles, period)

    def calculate_macd_optimized(self, candles: List[Dict], fast: int = 12, slow: int = 26, signal: int = 9) -> Dict[str, Optional[float]]:
        return calculate_macd_indicator(candles, fast, slow, signal)

    def calculate_rsi_wilders(self, candles: List[Dict], period: int = 14) -> Optional[float]:
        return calculate_rsi_indicator(candles, period)

    def _step_hysteresis_state(
        self,
        indicator_name: str,
        prev_val1: Optional[float],
        prev_val2: Optional[float],
        new_val1: Optional[float],
        new_val2: Optional[float],
        threshold: float,
    ) -> Optional[str]:
        """
        Универсальная двухфазная машина состояний симметричного гистерезиса [-H, +H]
        для стратегий пересечения (MA Cross и MACD):
        - До физического пересечения нуля порог H полностью игнорируется (нет ложного сигнала при сближении).
        - При пересечении нуля в пределах |diff| < H открывается коридор [-H, +H] от исходной стороны (hyst_origin_side).
        - Пока |diff| < H, любые повторные пересечения нуля не генерируют сигнал.
        - При выходе за [-H, +H]:
            * в противоположную от origin сторону -> сигнал 'BUY'/'SELL' и обновление подтверждённого тренда;
            * в ту же сторону -> без сигнала (продолжение удержания позиции).
          В ОБОИХ случаях выхода гистерезис сбрасывается ('забывается') до следующего пересечения нуля.
        """
        if new_val1 is None or new_val2 is None:
            return None

        if indicator_name == 'ma':
            conf_attr, act_attr, orig_attr = '_ma_confirmed_side', '_ma_hyst_active', '_ma_hyst_origin_side'
        else:
            conf_attr, act_attr, orig_attr = '_macd_confirmed_side', '_macd_hyst_active', '_macd_hyst_origin_side'

        confirmed_side: Optional[str] = getattr(self, conf_attr, None)
        hyst_active: bool = bool(getattr(self, act_attr, False))
        hyst_origin_side: Optional[str] = getattr(self, orig_attr, None)

        h = max(0.0, float(threshold or 0.0))
        new_diff = float(new_val1) - float(new_val2)
        eps = 1e-12
        tol = max(1e-12, (abs(float(new_val1)) + abs(float(new_val2))) * 1e-12)

        if confirmed_side is None and not hyst_active and prev_val1 is not None and prev_val2 is not None:
            prev_diff = float(prev_val1) - float(prev_val2)
            if prev_diff > eps:
                confirmed_side = 'BUY'
            elif prev_diff < -eps:
                confirmed_side = 'SELL'
            elif abs(new_diff) > eps:
                # Пересечение из плоского равновесия (prev_diff == 0) при наличии прошлых значений
                if h <= 0.0 or abs(new_diff) >= h - tol:
                    sig = 'BUY' if new_diff > eps else 'SELL'
                    setattr(self, conf_attr, sig)
                    setattr(self, act_attr, False)
                    setattr(self, orig_attr, None)
                    return sig
                setattr(self, conf_attr, None)
                setattr(self, act_attr, True)
                setattr(self, orig_attr, None)
                return None

        if confirmed_side is None and not hyst_active:
            if new_diff > eps:
                confirmed_side = 'BUY'
            elif new_diff < -eps:
                confirmed_side = 'SELL'
            setattr(self, conf_attr, confirmed_side)
            setattr(self, act_attr, False)
            setattr(self, orig_attr, None)
            return None

        sig: Optional[str] = None
        if h <= 0.0:
            hyst_active = False
            hyst_origin_side = None
            if confirmed_side == 'SELL' and new_diff > eps:
                sig = 'BUY'
                confirmed_side = 'BUY'
            elif confirmed_side == 'BUY' and new_diff < -eps:
                sig = 'SELL'
                confirmed_side = 'SELL'
        elif not hyst_active:
            if confirmed_side == 'BUY' and new_diff <= eps:
                if new_diff < -eps and abs(new_diff) >= h - tol:
                    sig = 'SELL'
                    confirmed_side = 'SELL'
                else:
                    hyst_active = True
                    hyst_origin_side = 'BUY'
            elif confirmed_side == 'SELL' and new_diff >= -eps:
                if new_diff > eps and abs(new_diff) >= h - tol:
                    sig = 'BUY'
                    confirmed_side = 'BUY'
                else:
                    hyst_active = True
                    hyst_origin_side = 'SELL'
        else:
            origin = hyst_origin_side or confirmed_side
            if abs(new_diff) >= h - tol:
                exit_side = 'BUY' if new_diff > 0 else 'SELL'
                if origin is None or exit_side != origin:
                    sig = exit_side
                confirmed_side = exit_side
                hyst_active = False
                hyst_origin_side = None

        setattr(self, conf_attr, confirmed_side)
        setattr(self, act_attr, hyst_active)
        setattr(self, orig_attr, hyst_origin_side)
        return sig

    def _get_closed_candles_for_elliott(self, valid: List[Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], Optional[str]]:
        """
        Возвращает строго закрытые свечи для волновой разметки Эллиотта (без перерисовки на текущей
        формирующейся живой свече) и ключ последнего закрытого бара.
        """
        if not valid:
            return [], None
        if getattr(self, 'closed_candles_only', False):
            return valid, (candle_key(valid[-1]) or None)
        last_c_key = candle_key(valid[-1])
        store_open_key = self.store.open_bar_key() if hasattr(self, "store") and self.store is not None else None
        if store_open_key and last_c_key == store_open_key and len(valid) >= 2:
            closed_list = valid[:-1]
            return closed_list, (candle_key(closed_list[-1]) or None)
        try:
            bucket_key = self._get_current_bucket_time()
        except Exception:
            bucket_key = ""
        if last_c_key and bucket_key and last_c_key >= bucket_key and len(valid) >= 2:
            closed_list = valid[:-1]
            return closed_list, (candle_key(closed_list[-1]) or None)
        return valid, (last_c_key or None)

    def update_indicators(self) -> None:
        valid = self.store.valid_candles() if hasattr(self, 'store') else self.candles
        min_bars = max(
            self.slow_period if getattr(self, 'use_ma', True) else 2,
            10 if getattr(self, 'use_elliott', False) else 2,
        )
        if not valid or len(valid) < min_bars:
            return
        self.candles = valid
        self.prev_fast_ma = self.fast_ma
        self.prev_slow_ma = self.slow_ma
        self.prev_macd_line = self.macd_line
        self.prev_signal_line = self.signal_line
        self.prev_rsi_value = self.rsi_value

        try:
            if getattr(self, 'use_ma', True):
                new_fast_ma = self.calculate_sma(valid, self.fast_period)
                new_slow_ma = self.calculate_sma(valid, self.slow_period)
                if new_fast_ma is not None and new_slow_ma is not None:
                    sig_ma = self._step_hysteresis_state(
                        'ma',
                        self.fast_ma,
                        self.slow_ma,
                        new_fast_ma,
                        new_slow_ma,
                        getattr(self, 'ma_hysteresis', 0.0),
                    )
                    if sig_ma:
                        self._latched_ma_signal = sig_ma
                    self._ma_hyst_eval_tuple = (new_fast_ma, new_slow_ma)
                self.fast_ma = new_fast_ma
                self.slow_ma = new_slow_ma
            else:
                self.fast_ma = None
                self.slow_ma = None

            if self.use_macd or getattr(self, 'use_macd_hist', False):
                macd_data = self.calculate_macd_optimized(valid, self.macd_fast, self.macd_slow, self.macd_signal)
                new_macd = macd_data['macd_line']
                new_sig = macd_data['signal_line']
                if new_macd is not None and new_sig is not None:
                    sig_macd = self._step_hysteresis_state(
                        'macd',
                        self.macd_line,
                        self.signal_line,
                        new_macd,
                        new_sig,
                        getattr(self, 'macd_hysteresis', 0.0),
                    )
                    if sig_macd:
                        self._latched_macd_signal = sig_macd
                    self._macd_hyst_eval_tuple = (new_macd, new_sig)

                self.macd_line = new_macd
                self.signal_line = new_sig
                self.histogram = macd_data['histogram']
                if self.histogram is not None:
                    hist_series = macd_data.get('histogram_series')
                    if hist_series:
                        self.hist_history = list(hist_series[-100:])
                    else:
                        if not hasattr(self, 'hist_history') or self.hist_history is None:
                            self.hist_history = []
                        if not self.hist_history:
                            self.hist_history.append(self.histogram)
                        else:
                            self.hist_history[-1] = self.histogram

            if self.use_rsi:
                self.rsi_value = self.calculate_rsi_wilders(valid, self.rsi_period)
                if self.rsi_value is not None:
                    self.rsi_hist.append(self.rsi_value)
                    if len(self.rsi_hist) > 100:
                        self.rsi_hist.pop(0)

            if getattr(self, 'use_elliott', False) and getattr(self, 'elliott_tracker', None) is not None:
                closed_candles, closed_key = self._get_closed_candles_for_elliott(valid)
                if (
                    closed_candles
                    and closed_key != getattr(self, '_last_elliott_eval_bar_key', None)
                    and not self._is_closed_bar_awaiting_rest_sync(closed_key)
                ):
                    self._last_elliott_eval_bar_key = closed_key
                    ew_res = self.elliott_tracker.update(closed_candles, closed_only=True)
                    self._elliott_status = ew_res
                    ew_sig = ew_res.get('signal') if isinstance(ew_res, dict) else None
                    if ew_sig in ('BUY', 'SELL'):
                        self._latched_elliott_signal = ew_sig

            if getattr(self, 'use_tema', False):
                self._evaluate_tema_closed_state(valid)
        except Exception as e:
            logger.error(f"Indicators update error: {e}")

    def get_ma_spread(self) -> Optional[float]:
        if self.fast_ma is None or self.slow_ma is None:
            return None
        return self.fast_ma - self.slow_ma

    def check_signal_ma_cross(self) -> Optional[str]:
        if getattr(self, '_latched_ma_signal', None):
            sig = self._latched_ma_signal
            self._latched_ma_signal = None
            if self.fast_ma is not None and self.slow_ma is not None:
                self._ma_hyst_eval_tuple = (self.fast_ma, self.slow_ma)
            return sig
        if self.fast_ma is None or self.slow_ma is None:
            return None
        if getattr(self, '_ma_hyst_eval_tuple', None) == (self.fast_ma, self.slow_ma):
            return None
        sig = self._step_hysteresis_state(
            'ma',
            self.prev_fast_ma,
            self.prev_slow_ma,
            self.fast_ma,
            self.slow_ma,
            getattr(self, 'ma_hysteresis', 0.0),
        )
        self._ma_hyst_eval_tuple = (self.fast_ma, self.slow_ma)
        return sig

    def check_signal_divergence_v2_price(self) -> Optional[str]:
        if self.fast_ma is None or self.slow_ma is None:
            return None
        result = self.divergence_tracker_price.update(self.fast_ma, self.slow_ma)
        self._divergence_v2_result = result
        return result.get('signal')

    def check_signal_macd(self) -> Optional[str]:
        if getattr(self, '_latched_macd_signal', None):
            sig = self._latched_macd_signal
            self._latched_macd_signal = None
            if self.macd_line is not None and self.signal_line is not None:
                self._macd_hyst_eval_tuple = (self.macd_line, self.signal_line)
            return sig
        if self.macd_line is None or self.signal_line is None:
            return None
        if getattr(self, '_macd_hyst_eval_tuple', None) == (self.macd_line, self.signal_line):
            return None
        sig = self._step_hysteresis_state(
            'macd',
            self.prev_macd_line,
            self.prev_signal_line,
            self.macd_line,
            self.signal_line,
            getattr(self, 'macd_hysteresis', 0.0),
        )
        self._macd_hyst_eval_tuple = (self.macd_line, self.signal_line)
        return sig

    def _get_macd_hist_deadband(self) -> float:
        """
        Минимально значимый шаг изменения столбца гистограммы MACD.
        Фильтрует микро-колебания меньше ~0.75 от эффекта 1 шага цены.
        """
        return max(self._get_macd_step_deadband() * 0.5, 1e-9)

    def _get_closed_macd_hist_series(self) -> Tuple[List[float], Optional[str]]:
        """
        Возвращает серию значений гистограммы MACD строго по ЗАКРЫТЫМ барам
        и ключ времени последнего закрытого бара.
        """
        hist_list = list(getattr(self, 'hist_history', None) or [])
        if not hist_list:
            return [], None

        candles = getattr(self, 'candles', None) or []
        if candles:
            last_c_key = candle_key(candles[-1])
            try:
                bucket_key = self._get_current_bucket_time()
            except Exception:
                bucket_key = ""
            if last_c_key and bucket_key and last_c_key >= bucket_key:
                closed_hist = hist_list[:-1]
                closed_bar_key = candle_key(candles[-2]) if len(candles) >= 2 else None
                return closed_hist, closed_bar_key
            return hist_list, (last_c_key or None)

        return hist_list, None

    def _analyze_closed_macd_hist_colors(
        self,
        closed_hist: List[float],
        hist_eps: float,
        threshold: int,
    ) -> Dict[str, Any]:
        """
        Разбирает закрытую серию гистограммы MACD на 4 цвета:
        - < 0: 'red' (снижение, diff < -hist_eps) и 'pink' (рост, diff > hist_eps)
        - > 0: 'dark_green' (рост, diff > hist_eps) и 'light_green' (снижение, diff < -hist_eps)
        Симметричный единичный сигнал формируется строго на одном баре, когда счётчик после смены цвета достигает threshold:
        - ниже 0:
            * pink после red (затухание падения) -> 'BUY'
            * red после pink (возобновление падения / отмена отскока) -> 'SELL'
        - выше 0:
            * light_green после dark_green (затухание роста) -> 'SELL'
            * dark_green после light_green (возобновление роста / отмена отката) -> 'BUY'
        На последующих барах той же серии возвращается None до новой смены цвета.
        Пересечение нулевой линии само по себе сигналом не является.
        """
        colors: List[str] = []
        seen_red = False
        seen_pink = False
        seen_dark_green = False
        seen_light_green = False
        pink_count = 0
        red_after_pink_count = 0
        light_green_count = 0
        dark_green_after_light_green_count = 0
        last_color: Optional[str] = None
        last_signal: Optional[str] = None

        for i in range(1, len(closed_hist)):
            prev_v = float(closed_hist[i - 1])
            curr_v = float(closed_hist[i])
            diff = curr_v - prev_v
            bar_sig: Optional[str] = None

            if curr_v < 0:
                seen_dark_green = False
                seen_light_green = False
                light_green_count = 0
                dark_green_after_light_green_count = 0
                if diff < -hist_eps:
                    last_color = 'red'
                    seen_red = True
                    pink_count = 0
                    if seen_pink:
                        red_after_pink_count += 1
                        if red_after_pink_count == threshold:
                            bar_sig = 'SELL'
                    else:
                        red_after_pink_count = 0
                elif diff > hist_eps:
                    last_color = 'pink'
                    seen_pink = True
                    red_after_pink_count = 0
                    if seen_red:
                        pink_count += 1
                        if pink_count == threshold:
                            bar_sig = 'BUY'
                    else:
                        pink_count = 0
                else:
                    if last_color not in ('red', 'pink'):
                        last_color = 'red'
                if last_color:
                    colors.append(last_color)
            elif curr_v > 0:
                seen_red = False
                seen_pink = False
                pink_count = 0
                red_after_pink_count = 0
                if diff > hist_eps:
                    last_color = 'dark_green'
                    seen_dark_green = True
                    light_green_count = 0
                    if seen_light_green:
                        dark_green_after_light_green_count += 1
                        if dark_green_after_light_green_count == threshold:
                            bar_sig = 'BUY'
                    else:
                        dark_green_after_light_green_count = 0
                elif diff < -hist_eps:
                    last_color = 'light_green'
                    seen_light_green = True
                    dark_green_after_light_green_count = 0
                    if seen_dark_green:
                        light_green_count += 1
                        if light_green_count == threshold:
                            bar_sig = 'SELL'
                    else:
                        light_green_count = 0
                else:
                    if last_color not in ('dark_green', 'light_green'):
                        last_color = 'dark_green'
                if last_color:
                    colors.append(last_color)
            else:
                seen_red = False
                seen_pink = False
                seen_dark_green = False
                seen_light_green = False
                pink_count = 0
                red_after_pink_count = 0
                light_green_count = 0
                dark_green_after_light_green_count = 0
                last_color = None

            last_signal = bar_sig

        return {
            'colors': colors,
            'last_color': last_color,
            'pink_after_red_count': pink_count,
            'red_after_pink_count': red_after_pink_count,
            'light_green_after_dark_green_count': light_green_count,
            'dark_green_after_light_green_count': dark_green_after_light_green_count,
            'signal': last_signal,
        }

    def _evaluate_macd_hist_closed_pattern(self) -> Tuple[Optional[str], Optional[str], Optional[float], Optional[float]]:
        """
        Оценивает паттерн гистограммы MACD строго по закрытым барам с учетом deadband,
        не изменяя состояние защелки (latch).
        """
        closed_hist, closed_bar_key = self._get_closed_macd_hist_series()
        if not closed_hist:
            self.color_history = []
            self.pink_after_red_count = 0
            self.light_green_after_dark_green_count = 0
            self.last_color = None
            return None, closed_bar_key, None, None

        threshold = max(1, getattr(self, 'hist_bars_threshold', 3))
        curr_val = closed_hist[-1]
        prev_val = closed_hist[-2] if len(closed_hist) >= 2 else None
        if len(closed_hist) < 2:
            self.color_history = []
            self.pink_after_red_count = 0
            self.light_green_after_dark_green_count = 0
            self.last_color = None
            return None, closed_bar_key, prev_val, curr_val

        hist_eps = self._get_macd_hist_deadband()
        analysis = self._analyze_closed_macd_hist_colors(closed_hist, hist_eps, threshold)
        self.color_history = analysis['colors']
        self.pink_after_red_count = analysis['pink_after_red_count']
        self.light_green_after_dark_green_count = analysis['light_green_after_dark_green_count']
        self.last_color = analysis['last_color']

        return analysis['signal'], closed_bar_key, prev_val, curr_val

    def check_signal_macd_hist(self) -> Optional[str]:
        """
        Единичный сигнал разворота импульса по гистограмме MACD (строго по закрытым барам):
        - BUY: гистограмма ниже 0, после красных баров (снижения) начинается рост (розовые бары);
               сигнал выдаётся строго один раз на баре, где счётчик розовых баров == hist_bars_threshold.
        - SELL: гистограмма выше 0, после тёмно-зелёных баров (роста) начинается снижение (светло-зелёные бары);
                сигнал выдаётся строго один раз на баре, где счётчик светло-зелёных баров == hist_bars_threshold.
        На последующих барах той же серии возвращает None до новой смены цвета.
        Выдаёт сигнал не более одного раза на каждый закрытый бар.
        """
        sig, closed_bar_key, _, _ = self._evaluate_macd_hist_closed_pattern()
        if not sig:
            return None

        if closed_bar_key:
            if (
                getattr(self, '_last_macd_hist_signal_bar_key', None) == closed_bar_key
                and getattr(self, '_last_macd_hist_signal_value', None) == sig
            ):
                return None
            self._last_macd_hist_signal_bar_key = closed_bar_key
            self._last_macd_hist_signal_value = sig

        return sig

    def check_signal_rsi(self) -> Optional[str]:
        if self.rsi_value is None:
            return None
        if self.rsi_value <= self.rsi_oversold:
            return 'BUY'
        if self.rsi_value >= self.rsi_overbought:
            return 'SELL'
        return None

    def check_signal_elliott_wave(self) -> Optional[str]:
        if not getattr(self, 'use_elliott', False) or getattr(self, 'elliott_tracker', None) is None:
            return None
        valid = self.store.valid_candles() if hasattr(self, 'store') else self.candles
        closed_candles, closed_key = self._get_closed_candles_for_elliott(valid or [])
        if self._is_closed_bar_awaiting_rest_sync(closed_key):
            return None
        if getattr(self, '_latched_elliott_signal', None):
            sig = self._latched_elliott_signal
            self._latched_elliott_signal = None
            return sig
        if closed_candles and closed_key != getattr(self, '_last_elliott_eval_bar_key', None):
            self._last_elliott_eval_bar_key = closed_key
            ew_res = self.elliott_tracker.update(closed_candles, closed_only=True)
            self._elliott_status = ew_res
            return ew_res.get('signal') if isinstance(ew_res, dict) else None
        return None

    def _get_tema_flat_deadband(self) -> float:
        """
        Микро-допуск горизонтальности TEMA (5% от минимального шага цены инструмента, не менее 1e-8),
        отделяющий реальный горизонтальный участок от погрешности чисел с плавающей запятой.
        """
        step = float(getattr(self, 'price_step', 0.0) or 0.0)
        if step > 0:
            return max(step * 0.05, 1e-8)
        return 1e-8

    def _evaluate_tema_closed_state(self, valid: Optional[List[Dict[str, Any]]] = None) -> None:
        """
        Оценивает линию TEMA строго по ЗАКРЫТЫМ барам (без внутрисвечной перерисовки):
        - рассчитывает серии подряд идущих баров роста (up_streak), падения (down_streak) и флэта (flat_streak);
        - формирует активный сигнал разворота на ровно N-м баре (up_streak == tema_long_bars -> BUY,
          down_streak == tema_short_bars -> SELL) и удерживает его на всём протяжении этого бара до закрытия следующего;
        - определяет подтверждённую фазу тренда (streak >= N) для комбайнера и Bias;
        - фиксирует срабатывание защитного флэт-выхода при flat_streak >= tema_flat_exit_bars.
        """
        if not getattr(self, 'use_tema', False):
            return
        candles_src = valid if valid is not None else (self.store.valid_candles() if hasattr(self, 'store') else self.candles)
        closed_candles, closed_key = self._get_closed_candles_for_elliott(candles_src or [])
        if not closed_candles:
            return
        if self._is_closed_bar_awaiting_rest_sync(closed_key):
            return
        if closed_key is not None and closed_key == getattr(self, '_tema_last_eval_bar_key', None) and getattr(self, 'tema_value', None) is not None:
            return

        period = max(1, min(50, int(getattr(self, 'tema_period', 9) or 9)))
        long_bars = max(1, min(10, int(getattr(self, 'tema_long_bars', 3) or 3)))
        short_bars = max(1, min(10, int(getattr(self, 'tema_short_bars', 1) or 1)))
        flat_exit_bars = max(0, min(10, int(getattr(self, 'tema_flat_exit_bars', 0) or 0)))

        series = store_calculate_tema_series(closed_candles, period=period)
        vals = [float(v) for v in series if v is not None]
        self._tema_last_eval_bar_key = closed_key

        if len(vals) < 2:
            self.tema_value = vals[-1] if vals else None
            self.prev_tema_value = None
            self._tema_direction = None
            self._tema_up_bars = 0
            self._tema_down_bars = 0
            self._tema_flat_bars = 0
            self._tema_active_bar_signal = None
            self._tema_confirmed_trend = None
            self._tema_flat_exit_triggered = False
            self._tema_flat_exit_bar_key = None
            return

        eps = self._get_tema_flat_deadband()
        up_streak = 0
        down_streak = 0
        flat_streak = 0
        last_dir: Optional[str] = None

        for i in range(1, len(vals)):
            diff = vals[i] - vals[i - 1]
            if diff > eps:
                up_streak += 1
                down_streak = 0
                flat_streak = 0
                last_dir = 'up'
            elif diff < -eps:
                down_streak += 1
                up_streak = 0
                flat_streak = 0
                last_dir = 'down'
            else:
                flat_streak += 1
                up_streak = 0
                down_streak = 0
                last_dir = 'flat'

        self.tema_value = vals[-1]
        self.prev_tema_value = vals[-2]
        self._tema_direction = last_dir
        self._tema_up_bars = up_streak
        self._tema_down_bars = down_streak
        self._tema_flat_bars = flat_streak

        active_sig: Optional[str] = None
        if up_streak == long_bars:
            active_sig = 'BUY'
        elif down_streak == short_bars:
            active_sig = 'SELL'
        self._tema_active_bar_signal = active_sig

        confirmed_trend: Optional[str] = None
        if up_streak >= long_bars:
            confirmed_trend = 'BUY'
        elif down_streak >= short_bars:
            confirmed_trend = 'SELL'
        self._tema_confirmed_trend = confirmed_trend

        flat_triggered = bool(flat_exit_bars > 0 and flat_streak >= flat_exit_bars)
        self._tema_flat_exit_triggered = flat_triggered
        self._tema_flat_exit_bar_key = closed_key if flat_triggered else None

    def check_signal_tema(self) -> Optional[str]:
        """
        Возвращает сигнал разворота TEMA ('BUY' на N_long-м баре роста, 'SELL' на N_short-м баре падения).
        Сигнал удерживается активным на всём протяжении этого закрытого бара до закрытия следующей свечи.
        """
        if not getattr(self, 'use_tema', False):
            return None
        candles_src = self.store.valid_candles() if hasattr(self, 'store') else self.candles
        _, closed_key = self._get_closed_candles_for_elliott(candles_src or [])
        if self._is_closed_bar_awaiting_rest_sync(closed_key):
            return None
        self._evaluate_tema_closed_state(candles_src)
        bar_key = getattr(self, '_tema_last_eval_bar_key', None)
        if bar_key is not None and bar_key == getattr(self, '_tema_startup_bar_key', None):
            return None
        return getattr(self, '_tema_active_bar_signal', None)

    def get_all_signals(self) -> Dict[str, Optional[str]]:
        signals = {}
        for strategy in self.strategies:
            sig = None
            if strategy == 'ma_cross':
                sig = self.check_signal_ma_cross()
            elif strategy in ('ma_divergence_v2_price', 'ma_divergence'):
                sig = self.check_signal_divergence_v2_price()
            elif strategy == 'macd':
                sig = self.check_signal_macd()
            elif strategy == 'macd_hist':
                sig = self.check_signal_macd_hist()
            elif strategy == 'rsi':
                sig = self.check_signal_rsi()
            elif strategy == 'elliott_wave':
                sig = self.check_signal_elliott_wave()
            elif strategy == 'tema':
                sig = self.check_signal_tema()
            if sig:
                signals[strategy] = sig
        self._last_signals = dict(signals)
        return signals

    def _get_current_position_side(self) -> Optional[str]:
        if getattr(self, 'position_open', False):
            return 'long'
        if getattr(self, 'short_position_open', False):
            return 'short'
        return None

    def check_signal(self) -> Optional[str]:
        signals = self.get_all_signals()
        if not signals:
            return None
        mode = str(getattr(self, 'signal_combine_mode', 'any') or 'any').strip().lower()
        pos_side = self._get_current_position_side()
        if mode == 'any':
            return self.signal_combiner.combine(
                signals,
                current_position_side=pos_side,
            )

        trend_states = self.get_strategy_trend_states()
        combined_votes: Dict[str, Optional[str]] = {}
        for strategy in (self.strategies or []):
            sig = signals.get(strategy) or trend_states.get(strategy)
            if sig is not None:
                combined_votes[strategy] = sig

        if mode == 'all':
            active_strats = [s for s in (self.strategies or []) if s]
            if len(combined_votes) < len(active_strats):
                return None

        result = self.signal_combiner.combine(
            combined_votes,
            current_position_side=pos_side,
        )
        if result not in signals.values():
            return None

        self._last_signals = {k: v for k, v in combined_votes.items() if v == result}
        return result

    def get_strategy_trend_states(self) -> Dict[str, Optional[str]]:
        """Возвращает текущую фазу тренда по каждой активной стратегии отдельно."""
        state_signals: Dict[str, Optional[str]] = {}
        for strategy in self.strategies:
            st_sig = None
            if strategy == 'ma_cross':
                ma_conf = getattr(self, '_ma_confirmed_side', None)
                if ma_conf in ('BUY', 'SELL') and getattr(self, '_ma_hyst_eval_tuple', None) == (self.fast_ma, self.slow_ma):
                    st_sig = ma_conf
                elif self.fast_ma is not None and self.slow_ma is not None:
                    if self.fast_ma > self.slow_ma:
                        st_sig = 'BUY'
                    elif self.fast_ma < self.slow_ma:
                        st_sig = 'SELL'
            elif strategy in ('ma_divergence_v2_price', 'ma_divergence'):
                if self.fast_ma is not None and self.slow_ma is not None:
                    if self.fast_ma > self.slow_ma:
                        st_sig = 'BUY'
                    elif self.fast_ma < self.slow_ma:
                        st_sig = 'SELL'
            elif strategy == 'macd':
                macd_conf = getattr(self, '_macd_confirmed_side', None)
                if macd_conf in ('BUY', 'SELL') and getattr(self, '_macd_hyst_eval_tuple', None) == (self.macd_line, self.signal_line):
                    st_sig = macd_conf
                elif self.macd_line is not None and self.signal_line is not None:
                    diff = self.macd_line - self.signal_line
                    if diff > 1e-12:
                        st_sig = 'BUY'
                    elif diff < -1e-12:
                        st_sig = 'SELL'
            elif strategy == 'macd_hist':
                # Оцениваем состояние гистограммы строго по закрытым барам (без потребления одноразовой защёлки)
                direct_hist_sig, _, _, _ = self._evaluate_macd_hist_closed_pattern()
                if direct_hist_sig in ('BUY', 'SELL'):
                    st_sig = direct_hist_sig
                else:
                    last_c = getattr(self, 'last_color', None)
                    if last_c in ('pink', 'dark_green'):
                        st_sig = 'BUY'
                    elif last_c in ('light_green', 'red'):
                        st_sig = 'SELL'
            elif strategy == 'rsi':
                if self.rsi_value is not None:
                    if self.rsi_value <= min(50, self.rsi_oversold + 12):
                        st_sig = 'BUY'
                    elif self.rsi_value >= max(50, self.rsi_overbought - 12):
                        st_sig = 'SELL'
            elif strategy == 'elliott_wave':
                ew_st = getattr(self, '_elliott_status', None) or {}
                ew_trend = ew_st.get('trend_state')
                if ew_trend in ('BUY', 'SELL'):
                    st_sig = ew_trend
            elif strategy == 'tema':
                self._evaluate_tema_closed_state()
                t_trend = getattr(self, '_tema_confirmed_trend', None)
                if t_trend in ('BUY', 'SELL'):
                    st_sig = t_trend
            if st_sig:
                state_signals[strategy] = st_sig
        return state_signals

    def get_trend_state_signal(self, for_entry: bool = False) -> Optional[str]:
        """
        Оценивает текущую фазу (состояние) тренда по активным индикаторам (в отличие от одномоментного пересечения).
        Используется для проверки актуальности отложенной заявки («вдогонку») на открытии новой сессии,
        подтверждения закрытия позиции в Анти-Дребезге или при перестановке лимитной заявки.
        При конфликте BUY и SELL в режиме ANY:
        - если позиция открыта (и for_entry=False), приоритет отдается сигналу закрытия текущей позиции;
        - если позиции нет (или for_entry=True), возвращается None (NONE).
        """
        state_signals = self.get_strategy_trend_states()
        pos_side = None if for_entry else self._get_current_position_side()
        return self.signal_combiner.combine(state_signals, current_position_side=pos_side)

    def _evaluate_bias_trend_signal(self) -> Optional[str]:
        """
        Оценивает фактическое направление тренда по правилу Bias:
        - Все включенные трендовые стратегии (MA, MACD, Elliott Wave, TEMA) должны показывать единый тренд (BUY или SELL).
        - Для TEMA проверяются строго последние N закрытых баров: up_streak >= tema_long_bars -> BUY,
          down_streak >= tema_short_bars -> SELL; если хотя бы один бар из серии не совпадает — Bias не одобряется.
        - Если из стратегий активен только RSI — используется вход по зонам перепроданности/перекупленности.
        Используется как для первой сделки (Bias), так и для повторной оценки на следующей свече после ADVERSE-EXIT.
        """
        if self.position_open or self.short_position_open or self.has_pending_orders() or getattr(self, 'deferred_order', None):
            return None

        ma_active = bool(getattr(self, 'use_ma', False) or any(s.startswith('ma_') for s in (self.strategies or [])))
        macd_active = bool(
            getattr(self, 'use_macd', False)
            or getattr(self, 'use_macd_hist', False)
            or any('macd' in s for s in (self.strategies or []))
        )
        elliott_active = bool(
            getattr(self, 'use_elliott', False)
            or any(str(s).lower() == 'elliott_wave' for s in (self.strategies or []))
        )
        tema_active = bool(
            getattr(self, 'use_tema', False)
            or any(str(s).lower() == 'tema' for s in (self.strategies or []))
        )

        trend_votes: List[Tuple[Optional[str], List[str], str]] = []
        ma_keys = [s for s in (self.strategies or []) if str(s).startswith('ma_')] or (['ma_cross'] if ma_active else [])
        macd_keys = [s for s in (self.strategies or []) if 'macd' in str(s)] or (['macd'] if macd_active else [])

        if ma_active:
            if self.fast_ma is None or self.slow_ma is None:
                return None
            ma_dir: Optional[str] = None
            if self.fast_ma > self.slow_ma:
                ma_dir = 'BUY'
            elif self.fast_ma < self.slow_ma:
                ma_dir = 'SELL'
            trend_votes.append((ma_dir, ma_keys, f"MA ({self.fast_ma:.4f} vs {self.slow_ma:.4f})"))

        if macd_active:
            if self.macd_line is None or self.signal_line is None:
                return None
            diff = self.macd_line - self.signal_line
            macd_dir: Optional[str] = None
            if diff > 1e-12:
                macd_dir = 'BUY'
            elif diff < -1e-12:
                macd_dir = 'SELL'
            trend_votes.append((macd_dir, macd_keys, f"MACD ({self.macd_line:.4f} vs {self.signal_line:.4f})"))

        if elliott_active:
            ew_st = getattr(self, '_elliott_status', None) or {}
            ew_trend = ew_st.get('trend_state')
            elliott_dir = ew_trend if ew_trend in ('BUY', 'SELL') else None
            trend_votes.append((
                elliott_dir,
                ['elliott_wave'],
                f"Elliott ({ew_st.get('pattern_type')} W{ew_st.get('current_wave')})",
            ))

        if tema_active:
            self._evaluate_tema_closed_state()
            tema_dir: Optional[str] = None
            up_n = int(getattr(self, '_tema_up_bars', 0) or 0)
            down_n = int(getattr(self, '_tema_down_bars', 0) or 0)
            req_long = int(getattr(self, 'tema_long_bars', 3) or 3)
            req_short = int(getattr(self, 'tema_short_bars', 1) or 1)
            if up_n >= req_long:
                tema_dir = 'BUY'
                tema_desc = f"TEMA({self.tema_period}) ↑ {up_n}/{req_long} баров"
            elif down_n >= req_short:
                tema_dir = 'SELL'
                tema_desc = f"TEMA({self.tema_period}) ↓ {down_n}/{req_short} баров"
            else:
                tema_desc = f"TEMA({self.tema_period}) не подтверждена"
            trend_votes.append((tema_dir, ['tema'], tema_desc))

        bias_sig: Optional[str] = None
        bias_reason = ""
        bias_sources: List[str] = []

        if trend_votes:
            dirs = [v[0] for v in trend_votes]
            if any(d is None for d in dirs):
                return None
            unique_dirs = set(dirs)
            if len(unique_dirs) != 1:
                return None
            bias_sig = unique_dirs.pop()
            for _, srcs, _ in trend_votes:
                bias_sources.extend(srcs)
            desc_joined = " + ".join(v[2] for v in trend_votes)
            bias_reason = f"{desc_joined} -> {'BULLISH' if bias_sig == 'BUY' else 'BEARISH'}"
        elif getattr(self, 'use_rsi', False) and self.rsi_value is not None:
            if self.rsi_value <= self.rsi_oversold:
                bias_sig = 'BUY'
                bias_sources = ['rsi']
                bias_reason = f"RSI ({self.rsi_value:.1f} <= {self.rsi_oversold}) -> BULLISH"
            elif self.rsi_value >= self.rsi_overbought:
                bias_sig = 'SELL'
                bias_sources = ['rsi']
                bias_reason = f"RSI ({self.rsi_value:.1f} >= {self.rsi_overbought}) -> BEARISH"

        if not bias_sig:
            return None

        if bias_sig == 'BUY' and self.trade_mode not in ('long', 'both'):
            return None
        if bias_sig == 'SELL' and (self.trade_mode not in ('short', 'both') or getattr(self, '_short_disabled', False)):
            return None

        self._last_bias_reason = bias_reason
        self._last_bias_sources = list(dict.fromkeys(bias_sources))
        return bias_sig

    def _is_bias_market_data_ready(self, now_ts: Optional[float] = None) -> Tuple[bool, str]:
        """
        Проверяет, что перед запуском первой сделки по Bias (1-я сделка) получены живые рыночные данные
        (валидный тик стрима или свежий двухсторонний стакан), чтобы не входить по «холодной»
        исторической свече или стартовой аномальной REST-котировке.
        Имеет ограниченный таймаут прогрева (25с на открытом рынке) для малоликвидных контрактов.
        """
        if getattr(self, "backtest_mode", False):
            return True, "backtest"
        broker_id = str(getattr(self, "broker_id", "bcs") or "bcs").strip().lower()
        if broker_id in ("paper", "backtest", ""):
            return True, "paper"
        if not getattr(self, "use_candle_subscription", True):
            return True, "no_stream"

        now = float(now_ts) if now_ts is not None else time_module.time()
        if getattr(self, "_live_price_confirmed", False):
            return True, "live_stream"

        ob_ts = float(getattr(self, "order_book_update_time", 0.0) or 0.0)
        c_bid = float(getattr(self, "cached_bid", 0.0) or 0.0)
        c_ask = float(getattr(self, "cached_ask", 0.0) or 0.0)
        if ob_ts > 0 and (now - ob_ts) <= 30.0 and c_bid > 0 and c_ask >= c_bid and ((c_ask - c_bid) / c_bid) <= 0.02:
            self._live_price_confirmed = True
            return True, "live_orderbook"

        wait_started = float(getattr(self, "_bias_wait_started_ts", 0.0) or 0.0)
        if wait_started <= 0.0:
            self._bias_wait_started_ts = now
            wait_started = now

        warmup_timeout = float(getattr(self, "_bias_warmup_timeout_sec", 25.0) or 25.0)
        elapsed = max(0.0, now - wait_started)
        if elapsed < warmup_timeout:
            if now - float(getattr(self, "_last_bias_warmup_log_ts", 0.0) or 0.0) >= 15.0:
                self._last_bias_warmup_log_ts = now
                logger.info(
                    f"⏳ [Bias Warmup] {self.ticker}: ожидаем первый валидный тик/стакан "
                    f"перед Bias (1-я сделка) ({elapsed:.0f}/{warmup_timeout:.0f}с)..."
                )
            return False, f"waiting_live_data_{elapsed:.0f}s"

        # Таймаут прогрева истёк (малоликвидный инструмент без сделок 25с):
        # делаем одну валидированную проверку цены через get_current_price (с Price Guard)
        validated_p = self.get_current_price(force_update=True)
        if validated_p and float(validated_p) > 0:
            return True, "warmup_timeout_validated"
        return False, "no_valid_price_after_warmup"

    def check_initial_bias_signal(self) -> Optional[str]:
        """Формирует сигнал входа по текущему направлению тренда (Bias) для первой сделки."""
        if not getattr(self, 'use_bias', False) or getattr(self, 'bias_entry_used', False):
            return None
        ready, _ = self._is_bias_market_data_ready()
        if not ready:
            return None
        return self._evaluate_bias_trend_signal()

    def _is_orderbook_spread_sane(self, max_spread_pct: float = 1.5) -> Tuple[bool, float]:
        """
        Проверяет, не раздвинут ли спред стакана аномально широко (например, на открытии/закрытии сессии,
        в дискретном аукционе или при пустом стакане).
        Возвращает (is_sane, current_spread_pct).
        """
        spread = getattr(self, 'cached_spread', None)
        ref_price = getattr(self, 'cached_price', None) or getattr(self, 'last_valid_price', None)
        if spread is not None and ref_price is not None and float(spread) > 0 and float(ref_price) > 0:
            spread_pct = (float(spread) / float(ref_price)) * 100.0
            if spread_pct > max_spread_pct:
                return False, spread_pct
            return True, spread_pct
        return True, 0.0

    def is_deferred_signal_still_valid(self, deferred: Dict[str, Any], curr_p: float) -> Tuple[bool, str]:
        """
        Проверяет, можно ли подавать отложенную заявку вдогонку:
        1. Срок давности сигнала не превышает 18 часов (одна смена торговых суток).
        2. Лимит перестановок отсутствует — бот догоняет рынок, пока сигнал индикаторов актуален.
        3. Цена не пробила порог слома против сигнала (adverse_exit_percent * 1.5).
        4. Текущее состояние индикаторов не развернулось в противоположную сторону.
        """
        if not deferred or not curr_p or curr_p <= 0:
            return False, "Некорректные данные отложенной заявки"

        now = time_module.time()
        created_at = float(deferred.get("created_at") or now)
        if (now - created_at) > 64800.0:
            return False, "Истек срок ожидания отложенной заявки (>18 ч)"

        chases = int(deferred.get("chases_count") or 0)
        side = str(deferred.get("side") or "buy").lower()
        target_sig = "BUY" if side in ("buy", "long", "1") else "SELL"
        def_reason_raw = str(deferred.get("reason") or "")
        is_closing = bool(deferred.get("is_closing", False)) or (
            (def_reason_raw == "REVERSE_TO_SHORT" and self.position_open)
            or (def_reason_raw == "REVERSE_TO_LONG" and self.short_position_open)
        )

        # Если это заявка на закрытие уже открытой позиции — закрывать нужно в любом случае
        if is_closing:
            if target_sig == "SELL" and self.position_open:
                attempt_disp = chases if chases > 0 else 1
                return True, f"Дозакрытие открытой позиции LONG (перестановка #{attempt_disp})"
            if target_sig == "BUY" and self.short_position_open:
                attempt_disp = chases if chases > 0 else 1
                return True, f"Дозакрытие открытой позиции SHORT (перестановка #{attempt_disp})"
            return False, "Позиция уже закрыта"

        if self.daily_loss_exceeded:
            return False, "Превышен суточный лимит потерь"

        sig_price = float(deferred.get("signal_price") or 0.0)
        if sig_price > 0:
            max_adverse_pct = self._get_deferred_adverse_threshold_pct(sig_price, side)
            if target_sig == "BUY":
                adverse_pct = ((sig_price - curr_p) / sig_price) * 100.0
            else:
                adverse_pct = ((curr_p - sig_price) / sig_price) * 100.0

            if adverse_pct > max_adverse_pct:
                return False, f"Цена пошла против сигнала на {adverse_pct:.2f}% (порог отмены {max_adverse_pct:.2f}%)"

        trend_state = self.get_trend_state_signal(for_entry=True)
        if trend_state and trend_state != target_sig:
            return False, f"Индикаторы развернулись в {trend_state} (ожидался {target_sig})"

        scale = getattr(self, "price_scale", 4) or 4
        p_unit = self._get_price_unit()
        reason_code = deferred.get("reason", "DEFERRED")
        attempt_disp = chases if (reason_code in ("LIMIT_CHASE_TIMEOUT", "PASSIVE_ACCUMULATION") and chases > 0) else (chases + 1)
        return True, f"причина={reason_code}, цена сигнала={sig_price:.{scale}f} {p_unit} -> текущая={curr_p:.{scale}f} {p_unit}, перестановка #{attempt_disp}"

    def get_effective_spread(self) -> float:
        """
        Возвращает эффективный спред инструмента.
        Базируется на данных стакана (cached_spread) либо шаге цены (price_step).
        Ограничивает аномальные всплески спреда в моменты паники.
        """
        base_step = float(self.price_step or 0.01)
        if base_step <= 0:
            base_step = 0.01

        spread = getattr(self, 'cached_spread', None)
        if spread is not None and spread > 0:
            # Ограничиваем сверху 10 шагами цены или 2% от цены, чтобы при расширении спреда порог не улетал
            max_allowed = max(base_step * 10, (self.cached_price or 1.0) * 0.02)
            return max(base_step, min(float(spread), max_allowed))
        return base_step

    def get_three_spreads_distance(self) -> float:
        """Размер 3 спредов для фильтрации микрошума и критического выхода."""
        return self.get_effective_spread() * 3.0

    def _get_min_order_cash_cost(self, side: str, price: float) -> float:
        """Минимальная стоимость 1 лота/контракта в рублях для контроля баланса/ГО перед входом."""
        return float(max(1, int(self.lot_size or 1))) * float(price or 0.0)

    def _get_unit_notional_rub(self, price: float) -> float:
        """Рублевая оценка стоимости 1 шт./контракта в стакане для разбивки ордеров >100k."""
        return float(price or 0.0)

    def _get_position_invested_rub(self, side: str, ref_price: float) -> float:
        """Текущий задействованный объем позиции в рублях (для акций — стоимость, для фьючерсов — ГО)."""
        is_short = str(side or "").lower() in ("sell", "short", "2")
        if is_short:
            return (
                float(self.short_quantity or 0.0) * float(ref_price or 0.0)
                if (self.short_position_open and self.short_quantity > 0 and ref_price > 0)
                else 0.0
            )
        return (
            float(self.current_quantity or 0.0) * float(ref_price or 0.0)
            if (self.position_open and self.current_quantity > 0 and ref_price > 0)
            else 0.0
        )

    def calculate_quantity(self, price: float, size_percent: float, side: str = "buy") -> int:
        if price <= 0:
            return 0
        cash = self.get_available_cash()
        target_value = cash * (min(100.0, float(size_percent)) / 100.0)
        lots = int(target_value // (self.lot_size * price))
        return max(1, lots) * self.lot_size

    def open_long(
        self,
        percent: float,
        limit_price: Optional[float] = None,
        explicit_quantity: Optional[int] = None,
        passive_entry: bool = False,
    ) -> bool:
        if self.has_pending_buy_orders():
            return False
        threshold_rub = float(getattr(self, 'PASSIVE_ACCUMULATION_THRESHOLD_RUB', 100000.0))
        ref_pos_p = float(self.average_price or self.cached_price or 0.0)
        current_invested_rub = self._get_position_invested_rub('buy', ref_pos_p)
        is_fut_maker = self._is_futures_maker_policy_active()
        use_passive = bool(is_fut_maker or passive_entry or current_invested_rub >= threshold_rub)

        if self.order_type != "limit" and not use_passive:
            spread_ok, spread_pct = self._is_orderbook_spread_sane(max_spread_pct=1.5)
            if not spread_ok:
                now_sp = time_module.time()
                if now_sp - getattr(self, '_last_spread_guard_log', 0.0) >= 15.0:
                    self._last_spread_guard_log = now_sp
                    logger.warning(
                        f"🛡️ [Spread Guard] Вход в LONG по {self.ticker} по рынку отложен: "
                        f"спред стакана слишком широк ({spread_pct:.2f}% > 1.50%). Ожидаем нормализации стакана..."
                    )
                return False
        self.cancel_orders_by_side('sell')
        if use_passive:
            p = self.get_execution_limit_price('buy', explicit_limit_price=limit_price, passive=True)
        elif self.order_type == "limit":
            p = self.get_execution_limit_price('buy', explicit_limit_price=limit_price, passive=False)
        else:
            raw_p = limit_price or self.get_current_price()
            p = self.adjust_price_to_step(raw_p, side='buy') if (raw_p and raw_p > 0) else None
        if not p or p <= 0:
            return False

        # Контроль баланса/ГО перед выставлением ордера
        min_required_cash = self._get_min_order_cash_cost('buy', p)
        cash = self.get_available_cash()
        now = time_module.time()
        if cash is not None and cash < min_required_cash:
            self._order_retry_cooldown_until = max(getattr(self, '_order_retry_cooldown_until', 0.0), now + 30.0)
            scale = getattr(self, 'price_scale', 2) or 2
            logger.warning(
                f"⚠️ [{self._get_bot_label()}] Недостаточно средств для открытия LONG ({self.ticker}): "
                f"доступно {cash:,.2f} ₽, требуется минимум {min_required_cash:,.2f} ₽ (1 лот = {self.lot_size} шт. по {p:.{scale}f})."
            )
            if now - getattr(self, '_last_insufficient_cash_notif', 0.0) > 1800.0:
                self._last_insufficient_cash_notif = now
                emit_trading_event(
                    bot_id=getattr(self, 'bot_id', self.ticker),
                    user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="warn",
                    title=f"⚠️ {getattr(self, 'name', self.ticker)}: Недостаточно средств",
                    message=f"Для открытия позиции LONG требуется минимум {min_required_cash:,.2f} ₽, на счёте доступно {cash:,.2f} ₽. Вход отложен до пополнения баланса.",
                    ticker=self.ticker,
                    bot_name=getattr(self, 'name', self.ticker),
                    broker=getattr(self, 'broker_name', 'БКС'),
                    details={"availableRub": cash, "requiredRub": min_required_cash, "operation": "open_long"}
                )
            return False
        else:
            self._last_insufficient_cash_notif = 0.0

        qty = int(explicit_quantity) if (explicit_quantity and int(explicit_quantity) > 0) else self.calculate_quantity(p, percent, side='buy')
        if explicit_quantity and int(explicit_quantity) > 0 and cash is not None and cash > 0 and min_required_cash > 0:
            max_affordable_lots = int(cash // min_required_cash)
            if max_affordable_lots <= 0:
                return False
            qty = min(qty, max_affordable_lots * self.lot_size)
        if qty <= 0:
            now = time_module.time()
            if now - getattr(self, '_last_zero_qty_log', 0.0) >= 60.0:
                self._last_zero_qty_log = now
                max_c = getattr(self, 'max_contracts', None)
                logger.warning(
                    f"⚠️ [{self._get_bot_label()}] Вход LONG пропущен: рассчитанный объём заявки = 0 "
                    f"(баланс={cash or 0.0:,.2f} ₽, мин. требуется={min_required_cash:,.2f} ₽, лот={self.lot_size}"
                    f"{f', лимит контрактов={max_c}' if max_c else ''})."
                )
            return False

        # Двухфазный набор для больших сумм (> 100 000 ₽):
        unit_notional = max(1e-6, self._get_unit_notional_rub(p))
        lot_notional = self.lot_size * unit_notional
        passive_remainder_qty = 0
        if not use_passive and (current_invested_rub + qty * unit_notional) > threshold_rub:
            rem_aggr_rub = max(0.0, threshold_rub - current_invested_rub)
            aggr_lots = int(rem_aggr_rub // lot_notional)
            aggr_qty = max(self.lot_size, aggr_lots * self.lot_size)
            if aggr_qty < qty:
                passive_remainder_qty = ((qty - aggr_qty) // self.lot_size) * self.lot_size
                if passive_remainder_qty >= self.lot_size:
                    qty = aggr_qty

        scale = getattr(self, 'price_scale', 2) or 2
        if use_passive:
            if is_fut_maker and not passive_entry and current_invested_rub < threshold_rub:
                logger.info(
                    f"🔺 [{self._get_bot_label()}] Пассивная (Maker) заявка LONG по цене спроса (Bid): "
                    f"{qty} шт. по цене {p:.{scale}f} ({percent}%)"
                )
            else:
                logger.info(
                    f"🔺 [{self._get_bot_label()}] Пассивный добор LONG по цене спроса (Bid): {qty} шт. по цене {p:.{scale}f} "
                    f"(уже набрано {current_invested_rub:,.0f} ₽ >= {threshold_rub:,.0f} ₽)"
                )
            success = self.execute_trade('buy', qty, is_short=False, limit_price=p, passive_entry=True, force_limit=True)
        else:
            logger.info(f"🔺 [{self._get_bot_label()}] Выставление заявки LONG: {qty} шт. по цене {p:.{scale}f} ({percent}%)")
            success = self.execute_trade('buy', qty, is_short=False, limit_price=p, passive_entry=False)

        if success:
            if passive_remainder_qty >= self.lot_size:
                logger.info(
                    f"💰 [Large Order >100k ₽] LONG разбит: агрессивный транш {qty} шт. (~{qty * unit_notional:,.0f} ₽) по предложению, "
                    f"остаток {passive_remainder_qty} шт. (~{passive_remainder_qty * unit_notional:,.0f} ₽) переведён в пассивный добор по спросу (Bid)."
                )
                ctx_passive = getattr(self, '_next_order_context', None) or {}
                self._register_deferred_order(
                    {
                        'side': 'buy',
                        'price': p,
                        'signal_price': p,
                        'is_short': False,
                        'is_closing': False,
                        'passive_entry': True,
                        'remaining_quantity': passive_remainder_qty,
                        'signal_reason': ctx_passive.get('reason') or getattr(self, '_last_entry_reason', None) or 'indicator',
                        'signal_sources': list(ctx_passive.get('sources') if ctx_passive.get('sources') is not None else (getattr(self, '_last_entry_sources', None) or [])),
                    },
                    reason="PASSIVE_ACCUMULATION",
                )
            # Позиция фиксируется строго при подтверждении исполнения (FILLED) через sync_positions
            self.save_state()
            return True
        return False

    def open_short(
        self,
        percent: float,
        limit_price: Optional[float] = None,
        explicit_quantity: Optional[int] = None,
        passive_entry: bool = False,
    ) -> bool:
        if getattr(self, '_short_disabled', False):
            return False
        if self.has_pending_sell_orders():
            return False
        threshold_rub = float(getattr(self, 'PASSIVE_ACCUMULATION_THRESHOLD_RUB', 100000.0))
        ref_pos_p = float(self.short_average_price or self.cached_price or 0.0)
        current_invested_rub = self._get_position_invested_rub('sell', ref_pos_p)
        is_fut_maker = self._is_futures_maker_policy_active()
        use_passive = bool(is_fut_maker or passive_entry or current_invested_rub >= threshold_rub)

        if self.order_type != "limit" and not use_passive:
            spread_ok, spread_pct = self._is_orderbook_spread_sane(max_spread_pct=1.5)
            if not spread_ok:
                now_sp = time_module.time()
                if now_sp - getattr(self, '_last_spread_guard_log', 0.0) >= 15.0:
                    self._last_spread_guard_log = now_sp
                    logger.warning(
                        f"🛡️ [Spread Guard] Вход в SHORT по {self.ticker} по рынку отложен: "
                        f"спред стакана слишком широк ({spread_pct:.2f}% > 1.50%). Ожидаем нормализации стакана..."
                    )
                return False
        self.cancel_orders_by_side('buy')
        if use_passive:
            p = self.get_execution_limit_price('sell', explicit_limit_price=limit_price, passive=True)
        elif self.order_type == "limit":
            p = self.get_execution_limit_price('sell', explicit_limit_price=limit_price, passive=False)
        else:
            raw_p = limit_price or self.get_current_price()
            p = self.adjust_price_to_step(raw_p, side='sell') if (raw_p and raw_p > 0) else None
        if not p or p <= 0:
            return False

        # Контроль баланса/обеспечения перед выставлением ордера
        min_required_cash = self._get_min_order_cash_cost('sell', p)
        cash = self.get_available_cash()
        now = time_module.time()
        if cash is not None and cash < min_required_cash:
            self._order_retry_cooldown_until = max(getattr(self, '_order_retry_cooldown_until', 0.0), now + 30.0)
            scale = getattr(self, 'price_scale', 2) or 2
            logger.warning(
                f"⚠️ [{self._get_bot_label()}] Недостаточно средств для открытия SHORT ({self.ticker}): "
                f"доступно {cash:,.2f} ₽, требуется минимум {min_required_cash:,.2f} ₽ (1 лот = {self.lot_size} шт. по {p:.{scale}f})."
            )
            if now - getattr(self, '_last_insufficient_cash_notif', 0.0) > 1800.0:
                self._last_insufficient_cash_notif = now
                emit_trading_event(
                    bot_id=getattr(self, 'bot_id', self.ticker),
                    user_id=getattr(self, 'user_id', None),
                    category="risk_alerts",
                    severity="warn",
                    title=f"⚠️ {getattr(self, 'name', self.ticker)}: Недостаточно средств",
                    message=f"Для открытия позиции SHORT требуется минимум {min_required_cash:,.2f} ₽, на счёте доступно {cash:,.2f} ₽. Вход отложен до пополнения баланса.",
                    ticker=self.ticker,
                    bot_name=getattr(self, 'name', self.ticker),
                    broker=getattr(self, 'broker_name', 'БКС'),
                    details={"availableRub": cash, "requiredRub": min_required_cash, "operation": "open_short"}
                )
            return False
        else:
            self._last_insufficient_cash_notif = 0.0

        qty = int(explicit_quantity) if (explicit_quantity and int(explicit_quantity) > 0) else self.calculate_quantity(p, percent, side='sell')
        if explicit_quantity and int(explicit_quantity) > 0 and cash is not None and cash > 0 and min_required_cash > 0:
            max_affordable_lots = int(cash // min_required_cash)
            if max_affordable_lots <= 0:
                return False
            qty = min(qty, max_affordable_lots * self.lot_size)
        if qty <= 0:
            now = time_module.time()
            if now - getattr(self, '_last_zero_qty_log', 0.0) >= 60.0:
                self._last_zero_qty_log = now
                max_c = getattr(self, 'max_contracts', None)
                logger.warning(
                    f"⚠️ [{self._get_bot_label()}] Вход SHORT пропущен: рассчитанный объём заявки = 0 "
                    f"(баланс={cash or 0.0:,.2f} ₽, мин. требуется={min_required_cash:,.2f} ₽, лот={self.lot_size}"
                    f"{f', лимит контрактов={max_c}' if max_c else ''})."
                )
            return False

        # Двухфазный набор для больших сумм (> 100 000 ₽):
        unit_notional = max(1e-6, self._get_unit_notional_rub(p))
        lot_notional = self.lot_size * unit_notional
        passive_remainder_qty = 0
        if not use_passive and (current_invested_rub + qty * unit_notional) > threshold_rub:
            rem_aggr_rub = max(0.0, threshold_rub - current_invested_rub)
            aggr_lots = int(rem_aggr_rub // lot_notional)
            aggr_qty = max(self.lot_size, aggr_lots * self.lot_size)
            if aggr_qty < qty:
                passive_remainder_qty = ((qty - aggr_qty) // self.lot_size) * self.lot_size
                if passive_remainder_qty >= self.lot_size:
                    qty = aggr_qty

        scale = getattr(self, 'price_scale', 2) or 2
        if use_passive:
            if is_fut_maker and not passive_entry and current_invested_rub < threshold_rub:
                logger.info(
                    f"🔻 [{self._get_bot_label()}] Пассивная (Maker) заявка SHORT по цене предложения (Ask): "
                    f"{qty} шт. по цене {p:.{scale}f} ({percent}%)"
                )
            else:
                logger.info(
                    f"🔻 [{self._get_bot_label()}] Пассивный добор SHORT по цене предложения (Ask): {qty} шт. по цене {p:.{scale}f} "
                    f"(уже набрано {current_invested_rub:,.0f} ₽ >= {threshold_rub:,.0f} ₽)"
                )
            success = self.execute_trade('sell', qty, is_short=True, limit_price=p, passive_entry=True, force_limit=True)
        else:
            logger.info(f"🔻 [{self._get_bot_label()}] Выставление заявки SHORT: {qty} шт. по цене {p:.{scale}f} ({percent}%)")
            success = self.execute_trade('sell', qty, is_short=True, limit_price=p, passive_entry=False)

        if success:
            if passive_remainder_qty >= self.lot_size:
                logger.info(
                    f"💰 [Large Order >100k ₽] SHORT разбит: агрессивный транш {qty} шт. (~{qty * unit_notional:,.0f} ₽) по встречной цене, "
                    f"остаток {passive_remainder_qty} шт. (~{passive_remainder_qty * unit_notional:,.0f} ₽) переведён в пассивный добор по Ask."
                )
                ctx_passive = getattr(self, '_next_order_context', None) or {}
                self._register_deferred_order(
                    {
                        'side': 'sell',
                        'price': p,
                        'signal_price': p,
                        'is_short': True,
                        'is_closing': False,
                        'passive_entry': True,
                        'remaining_quantity': passive_remainder_qty,
                        'signal_reason': ctx_passive.get('reason') or getattr(self, '_last_entry_reason', None) or 'indicator',
                        'signal_sources': list(ctx_passive.get('sources') if ctx_passive.get('sources') is not None else (getattr(self, '_last_entry_sources', None) or [])),
                    },
                    reason="PASSIVE_ACCUMULATION",
                )
            # Позиция фиксируется строго при подтверждении исполнения (FILLED) через sync_positions
            self.save_state()
            return True
        return False

    def _sync_broker_stream_flags(self) -> None:
        """Синхронизирует флаги состояния стримов с фактическим состоянием подписчика."""
        broker_id = str(getattr(self, "broker_id", "bcs") or "bcs").strip().lower()
        if broker_id not in ("finam", "tinkoff", "tbank", "alor"):
            return
        sub = getattr(self, "candle_subscriber", None)
        if sub is None:
            return
        self.ws_connected = bool(getattr(sub, "is_connected", False))
        if hasattr(sub, "orders_stream_connected"):
            self.orders_stream_connected = bool(getattr(sub, "orders_stream_connected", False))
        if hasattr(sub, "trades_stream_connected"):
            self.execution_stream_connected = bool(getattr(sub, "trades_stream_connected", False))

    def _check_and_handle_connection(self) -> bool:
        """
        Универсальная проверка готовности торгового шлюза для всех реальных брокеров
        (БКС, Финам, Т-Банк, Алор). Переводит робота в recovery_mode при недоступности
        авторизации/шлюза и инициирует немедленную ресинхронизацию после восстановления.
        """
        if getattr(self, "backtest_mode", False):
            return True

        broker_id = str(getattr(self, "broker_id", "bcs") or "bcs").strip().lower()
        if broker_id in ("paper", "backtest", ""):
            return True

        self._sync_broker_stream_flags()

        if broker_id == "bcs":
            auth_ok = bool(self.ensure_valid_token())
        elif broker_id in ("finam", "tinkoff", "tbank", "alor"):
            adapter = getattr(self, "adapter", None)
            if adapter is not None and hasattr(adapter, "authenticate"):
                try:
                    auth_ok = bool(adapter.authenticate())
                except Exception as auth_err:
                    logger.debug(f"[{broker_id}] Ошибка проверки авторизации шлюза: {auth_err}")
                    auth_ok = False
            else:
                auth_ok = True
        else:
            return True

        broker_label = getattr(self, "broker_name", None) or broker_id.upper()

        if not auth_ok:
            was_recovery = bool(self._connection_state.get('recovery_mode', False))
            if not was_recovery:
                self._enter_recovery_mode(f"Ошибка авторизации / недоступность шлюза {broker_label}")
                if self._connection_state.get('recovery_mode', False):
                    emit_trading_event(
                        bot_id=getattr(self, 'bot_id', self.ticker),
                        user_id=getattr(self, 'user_id', None),
                        category="broker",
                        severity="error",
                        title=f"⚠️ {getattr(self, 'name', self.ticker)}: Сбой шлюза {broker_label}",
                        message=(
                            f"Не удалось подтвердить авторизацию или подключиться к шлюзу брокера ({broker_label}). "
                            "Торговый цикл переведён в режим ожидания восстановления."
                        ),
                        ticker=self.ticker,
                        bot_name=getattr(self, 'name', self.ticker),
                        broker=broker_label,
                    )
            return False

        if self._connection_state.get('recovery_mode', False):
            exited = self._exit_recovery_mode()
            if exited:
                # Сбрасываем таймеры периодической синхронизации, чтобы на этом же тике
                # подтянуть актуальные позиции, баланс и недостающие свечи
                self._last_periodic_portfolio_sync = 0.0
                if not getattr(self, "candles", None) or len(self.candles) < 10:
                    self._last_bcs_candles_sync_attempt_ts = 0.0

        return True

    def run(self):
        logger.info(f"🚀 Запуск стратегии {self._get_bot_label()} для {self.ticker} ({self.class_code}) через {getattr(self, 'broker_name', 'БКС')}")
        roe_sfx = self._get_protection_pct_suffix()
        logger.info(
            f"   Таймфрейм: {self.candle_timeframe}, стратегии: {self.strategies}, режим: {self.trade_mode}"
            + (f", Bias (1-я сделка): ВКЛ" if getattr(self, 'use_bias', False) else "")
            + (f", Защита (Adverse Exit): {self.adverse_exit_percent:.2f}%{roe_sfx}{' + Трейлинг' if getattr(self, 'use_trailing_stop', False) else ''}")
            + (f", Фиксация прибыли (Breakeven): {self.breakeven_percent:.2f}%{roe_sfx}" if getattr(self, 'use_breakeven', False) else "")
        )
        if self.use_candle_subscription and getattr(self, "broker_id", "bcs") in ("bcs", "tinkoff", "tbank", "alor", "finam"):
            self.start_candle_subscription(
                [{"ticker": self.ticker, "classCode": self.class_code}], 
                time_frame=self.candle_timeframe,
                callback=self._on_candle_received
            )

        while self.is_active:
            try:
                wake_ev = getattr(self, '_orderbook_wake_event', None)
                if wake_ev is not None:
                    wake_ev.clear()
                sleep_sec = self.run_tick()
                wait_s = float(sleep_sec) if isinstance(sleep_sec, (int, float)) else 5.0
                if wake_ev is not None and self.has_pending_orders():
                    wake_ev.wait(timeout=max(0.05, wait_s))
                else:
                    time_module.sleep(max(0.05, wait_s))
            except KeyboardInterrupt:
                break
            except Exception as e:
                logger.error(f"Loop error: {e}")
                time_module.sleep(5)

        self.stop()
        self.save_state()
        logger.info(f"🏁 Бот {self._get_bot_label()} остановлен")

    def run_tick(self) -> float:
        """Выполняет одну итерацию стратегии Multik и возвращает рекомендуемый интервал сна в секундах."""
        if True:
            if True:
                # Универсальная проверка готовности торгового шлюза для всех реальных брокеров
                connection_ready = self._check_and_handle_connection()
                if not connection_ready:
                    # При недоступности шлюза / ошибке авторизации не гоняем REST-запросы
                    # (котировки, сверку заявок, портфель, баланс) — ждём восстановления в спокойном цикле.
                    self.check_daily_loss_limit()
                    self.save_state()
                    backoff_rem = 0.0
                    adapter = getattr(self, "adapter", None)
                    if adapter is not None and hasattr(adapter, "get_auth_backoff_remaining"):
                        try:
                            backoff_rem = float(adapter.get_auth_backoff_remaining() or 0.0)
                        except Exception:
                            backoff_rem = 0.0
                    if backoff_rem > 0.0:
                        return max(5.0, min(15.0, backoff_rem))
                    return 10.0

                # Котировка, формирование live-бара и индикаторы:
                # Для БКС и Т-Банка живая свеча формируется строго по существующим тикам/свечам из потока брокера,
                # средняя цена стакана (mid_price) при отсутствии тиков НЕ используется для модификации свечи.
                curr_p = self.get_current_price(force_update=False) or self._get_price_safe(max_age=5)
                no_indicators_yet = (
                    self.fast_ma is None
                    and self.macd_line is None
                    and self.rsi_value is None
                    and (not getattr(self, 'use_elliott', False) or not (getattr(self, '_elliott_status', None) or {}).get('pattern_type'))
                    and (not getattr(self, 'use_tema', False) or getattr(self, 'tema_value', None) is None)
                )
                if not getattr(self, 'closed_candles_only', False):
                    if not self._uses_native_stream_candles():
                        if curr_p and self._update_live_candle(curr_p):
                            self.update_indicators()
                        elif no_indicators_yet:
                            self.update_indicators()
                    elif no_indicators_yet:
                        self.update_indicators()
                elif no_indicators_yet:
                    self.update_indicators()

                # Двухфазная сверка статусов активных заявок по REST (защита от потери WS-событий)
                self.reconcile_active_orders()

                # Автоматический сброс суточного лимита потерь при наступлении новой сессии (03:45 UTC)
                self.check_daily_loss_limit()

                now_loop = time_module.time()
                market_open = self.is_market_open()
                was_market_open = getattr(self, '_prev_loop_market_open', None)
                self._prev_loop_market_open = market_open
                if market_open:
                    self._last_closed_market_warn_key = None

                guard_sleep = self._pre_tick_guard(now_loop, curr_p, market_open)
                if guard_sleep is not None:
                    self.save_state()
                    return guard_sleep

                curr_bar_key = self._get_current_bar_key()
                prev_bar_key = getattr(self, '_prev_loop_bar_key', None)
                if curr_bar_key and prev_bar_key and curr_bar_key != prev_bar_key:
                    # При переходе на новую свечу сбрасываем устаревшие внутрисвечные защелки от прошлой заблокированной ADVERSE-EXIT свечи
                    if getattr(self, '_adverse_exit_bar_key', None) == prev_bar_key:
                        self._latched_ma_signal = None
                        self._latched_macd_signal = None
                        self._latched_elliott_signal = None
                    # Снимаем побарную блокировку повторного входа в ту же сторону после ADVERSE-EXIT при открытии новой свечи
                    if getattr(self, '_adverse_exit_bar_key', None) and getattr(self, '_adverse_exit_bar_key', None) != curr_bar_key:
                        if getattr(self, '_adverse_exit_locked_side', None):
                            logger.info(
                                f"🔓 [Bar Guard] Открылась новая свеча ({curr_bar_key}): блокировка направления "
                                f"{self._adverse_exit_locked_side} после ADVERSE-EXIT снята."
                            )
                        self._adverse_exit_locked_side = None
                        self._adverse_exit_bar_key = None
                elif curr_bar_key and getattr(self, '_adverse_exit_bar_key', None) and getattr(self, '_adverse_exit_bar_key', None) != curr_bar_key:
                    self._adverse_exit_locked_side = None
                    self._adverse_exit_bar_key = None
                if curr_bar_key:
                    self._prev_loop_bar_key = curr_bar_key

                # Таймерное обнаружение закрытия 601-й свечи (даже если по новому бару ещё не было сделок в WS):
                # переводим сформированную 601-ю в закрытые (вытесняя 1-ю -> 2-я становится 1-й) и планируем добор 50 свечей.
                if not getattr(self, 'backtest_mode', False) and not getattr(self, 'closed_candles_only', False):
                    tracked_open_k = getattr(self, "_tracked_open_bar_key", None) or self.store.open_bar_key()
                    if tracked_open_k and curr_bar_key and curr_bar_key > tracked_open_k:
                        self.store.mark_open_bar_closed(tracked_open_k)
                        self.candles = self.store.valid_candles()
                        self._tracked_open_bar_key = None
                        self._schedule_bar_close_sync(tracked_open_k)

                # Синхронизация исторических свечей для всех адаптеров (БКС, Т-Банк, Алор, Финам, Paper):
                #   1) по факту закрытия 601-й свечи (с буфером финализации 2-6с) — лёгкий добор хвоста 50 свечей;
                #   2) при пустом/неполном хранилище (если старт не смог загрузить историю) — повтор с backoff 60с;
                #   3) при ws_reconnect / session_open — добор 50 свечей (с авто-переходом на полную при разрыве > 50 баров);
                #   4) страховочный редкий добор хвоста 50 свечей раз в час для длинных ТФ (H4/D/W).
                pending_bar_close_sleep: Optional[float] = None
                if connection_ready and not getattr(self, 'backtest_mode', False):
                    min_sync_bars = 3 if self._is_weekly_timeframe() else max(self.slow_period, 10)
                    last_attempt_ts = float(getattr(self, '_last_bcs_candles_sync_attempt_ts', 0.0) or 0.0)
                    synced_this_tick = False

                    pending_close_k = getattr(self, "_pending_bar_close_sync_key", None)
                    if pending_close_k:
                        retries = int(getattr(self, "_pending_bar_close_retries", 0) or 0)
                        wait_sec = 8.0 if retries > 0 else float(getattr(self, "_bar_close_sync_delay_sec", 4.0) or 4.0)
                        ref_ts = last_attempt_ts if retries > 0 else float(getattr(self, "_pending_bar_close_detected_ts", 0.0) or 0.0)
                        elapsed_wait = now_loop - ref_ts
                        if elapsed_wait >= wait_sec:
                            ok_close = self._sync_bcs_historical_candles(
                                reason="bar_close",
                                tail_count=self._tail_sync_candles,
                                expected_closed_key=pending_close_k,
                            )
                            synced_this_tick = True
                            if ok_close and getattr(self, "_last_sync_confirmed_expected_key", False):
                                self._pending_bar_close_sync_key = None
                                self._pending_bar_close_retries = 0
                            else:
                                self._pending_bar_close_retries = retries + 1
                                if self._pending_bar_close_retries >= 2:
                                    self._bar_close_sync_exhausted_key = pending_close_k
                                    self._pending_bar_close_sync_key = None
                                    self._pending_bar_close_retries = 0
                                    self.update_indicators()
                        else:
                            remaining_wait = max(0.5, wait_sec - elapsed_wait + 0.1)
                            pending_bar_close_sleep = min(5.0, remaining_wait)

                    if not synced_this_tick and len(self.store.closed_candles()) < min_sync_bars:
                        if (now_loop - last_attempt_ts) >= 60.0:
                            self._sync_bcs_historical_candles(reason="startup_retry")
                            synced_this_tick = True

                    sub_obj = getattr(self, 'candle_subscriber', None) or getattr(getattr(self, 'adapter', None), 'stream_subscriber', None)
                    ws_recon_ts = float(getattr(sub_obj, 'last_reconnect_ts', 0.0) or 0.0)
                    if ws_recon_ts > 0.0:
                        if self._last_seen_ws_reconnect_ts == 0.0:
                            self._last_seen_ws_reconnect_ts = ws_recon_ts
                        elif ws_recon_ts > self._last_seen_ws_reconnect_ts:
                            self._last_seen_ws_reconnect_ts = ws_recon_ts
                            if not synced_this_tick and (market_open or not self.candles) and (now_loop - last_attempt_ts) >= 30.0:
                                self._sync_bcs_historical_candles(reason="ws_reconnect", tail_count=self._tail_sync_candles)
                                synced_this_tick = True

                    if not synced_this_tick and was_market_open is False and market_open is True:
                        if (now_loop - last_attempt_ts) >= 30.0:
                            self._sync_bcs_historical_candles(reason="session_open", tail_count=self._tail_sync_candles)
                            synced_this_tick = True

                    if (
                        not synced_this_tick
                        and market_open
                        and (now_loop - getattr(self, '_last_bcs_candles_sync_ts', 0.0)) >= 3600.0
                        and (now_loop - last_attempt_ts) >= 120.0
                    ):
                        self._sync_bcs_historical_candles(reason="periodic_tail_50", tail_count=self._tail_sync_candles)

                # Периодическая сверка открытой позиции и баланса с портфелем брокера (раз в 30 сек),
                # чтобы робот всегда видел фактическую позицию (T365) даже при тихом режиме WS или ручных сделках
                if connection_ready and not self.has_pending_orders() and (now_loop - getattr(self, '_last_periodic_portfolio_sync', 0.0) >= 30.0):
                    self._last_periodic_portfolio_sync = now_loop
                    try:
                        self.sync_positions(force_rest=True)
                        self.update_balance()
                    except Exception as sync_err:
                        logger.debug(f"[{self._get_bot_label()}] Ошибка периодической сверки портфеля: {sync_err}")

                # Сброс пика цены при отсутствии открытой позиции
                if not self.position_open and not self.short_position_open:
                    self._peak_position_price = None

                # Защита накопленной прибыли (Breakeven / Тейк-профит внутри тренда) и Защита от разворота (ADVERSE-EXIT / Трейлинг)
                adverse_threshold_pct = max(0.05, float(getattr(self, 'adverse_exit_percent', 0.7)))
                use_trailing = bool(getattr(self, 'use_trailing_stop', False))
                use_breakeven = bool(getattr(self, 'use_breakeven', False))
                breakeven_threshold_pct = max(
                    0.1,
                    min(self._get_max_breakeven_percent(), float(getattr(self, 'breakeven_percent', 1.5) or 1.5)),
                )
                defer_clr_exit, clr_exit_reason, clr_exit_rem = self._should_defer_exit_for_clearing()
                if curr_p and connection_ready and (market_open or defer_clr_exit):
                    # Проверка адекватности спреда стакана (защита от неликвидного стакана / аукциона без блокировки реальных ценовых гэпов)
                    spread_sane, _ = self._is_orderbook_spread_sane(max_spread_pct=1.5)
                    price_sane = bool(spread_sane) if market_open else True

                    has_deferred_closing = bool(
                        getattr(self, 'deferred_order', None) and self.deferred_order.get('is_closing')
                    )
                    adverse_cooldown_active = (now_loop - getattr(self, '_last_adverse_exit_attempt_ts', 0.0)) < 60.0

                    if price_sane and not has_deferred_closing and not adverse_cooldown_active:
                        if self.position_open and self.average_price > 0:
                            # Отслеживаем максимальную достигнутую цену в сделке LONG (движется только вверх)
                            prev_peak = getattr(self, '_peak_position_price', None)
                            if prev_peak is None or prev_peak < self.average_price:
                                self._peak_position_price = max(self.average_price, curr_p)
                            elif curr_p > prev_peak:
                                self._peak_position_price = curr_p
                            peak_p = float(self._peak_position_price or self.average_price)

                            # 1. Проверка фиксации накопленной прибыли (Breakeven), без кулдауна и без блокировки стороны
                            gain_pct = self._compute_protection_gain_pct('long', curr_p, self.average_price)
                            if use_breakeven and gain_pct >= breakeven_threshold_pct:
                                if defer_clr_exit or not market_open:
                                    self._defer_protective_exit_until_session_open(
                                        'sell', curr_p, "breakeven", clr_exit_reason or "session_closed", clr_exit_rem, bar_key=curr_bar_key
                                    )
                                    self.save_state()
                                    return 2.0
                                if self.has_pending_sell_orders():
                                    logger.debug(
                                        f"⏳ [BREAKEVEN] Заявка на закрытие LONG по {self.ticker} уже активна на бирже, "
                                        f"ожидаем исполнения..."
                                    )
                                    self.save_state()
                                    return 2.0
                                planka_be = self.get_orderbook_planka_state('sell')
                                if planka_be.get('blocked'):
                                    if now_loop - getattr(self, '_last_planka_defer_log_ts', 0.0) >= 60.0:
                                        self._last_planka_defer_log_ts = now_loop
                                        logger.info(
                                            f"⏸️ [Планка] Выход по защите прибыли BREAKEVEN SELL поставлен в ожидание: {planka_be.get('reason')}"
                                        )
                                    self.save_state()
                                    return 2.0
                                self._last_adverse_exit_attempt_ts = now_loop
                                p_unit = self._get_price_unit()
                                roe_sfx = self._get_protection_pct_suffix()
                                logger.info(
                                    f"🎯 [BREAKEVEN] Достигнута цель защиты прибыли LONG +{gain_pct:.2f}%{roe_sfx} "
                                    f"(порог: +{breakeven_threshold_pct:.2f}%{roe_sfx}, вход: {self.average_price:.4f} {p_unit}, текущая: {curr_p:.4f} {p_unit}). "
                                    f"Фиксируем прибыль внутри тренда! Повторный вход по Post-Adverse Bias разрешен без кулдауна в любом направлении."
                                )
                                emit_trading_event(
                                    bot_id=getattr(self, 'bot_id', self.ticker),
                                    user_id=getattr(self, 'user_id', None),
                                    category="trades",
                                    severity="info",
                                    title=f"🎯 {getattr(self, 'name', self.ticker)}: Фиксация прибыли (Breakeven +{gain_pct:.2f}%{roe_sfx})",
                                    message=f"Достигнут порог защиты прибыли LONG +{gain_pct:.2f}%{roe_sfx} (цель: +{breakeven_threshold_pct:.2f}%{roe_sfx}). Закрытие позиции по цене {curr_p:.4f} {p_unit}.",
                                    ticker=self.ticker,
                                    bot_name=getattr(self, 'name', self.ticker),
                                    broker=getattr(self, 'broker_name', 'БКС'),
                                    details={"gainPercent": gain_pct, "threshold": breakeven_threshold_pct, "price": curr_p, "isRoeGo": bool(roe_sfx)}
                                )
                                if getattr(self, 'deferred_order', None) and not self.deferred_order.get('is_closing'):
                                    self.clear_deferred_order("Сработала защита прибыли BREAKEVEN по LONG")
                                self.cancel_orders_by_side('buy')
                                self._last_close_reason = "breakeven"
                                self._last_close_sources = []
                                self._next_order_context = {'reason': 'breakeven', 'sources': []}
                                try:
                                    closed_ok = self.close_long()
                                finally:
                                    self._next_order_context = None
                                if closed_ok:
                                    if not self.position_open:
                                        self._peak_position_price = None
                                    self._adverse_exit_bar_key = None
                                    self._last_adverse_exit_ts = 0.0
                                    self._adverse_exit_locked_side = None
                                    self._post_adverse_bias_pending = True
                                    self._latched_macd_signal = None
                                    self._latched_ma_signal = None
                                    self._adverse_exit_block_until['long'] = 0.0
                                self.last_signal = 'SELL'
                                self.save_state()
                                return 2.0

                            # 2. Проверка ADVERSE-EXIT (статического от цены входа ИЛИ динамического Трейлинга от максимума цены peak_p)
                            ref_stop_base = peak_p if use_trailing else self.average_price
                            loss_pct = self._compute_protection_loss_pct('long', curr_p, ref_stop_base)
                            if loss_pct >= adverse_threshold_pct:
                                stop_reason = "trailing_stop" if use_trailing else "adverse_exit"
                                if defer_clr_exit or not market_open:
                                    self._defer_protective_exit_until_session_open(
                                        'sell', curr_p, stop_reason, clr_exit_reason or "session_closed", clr_exit_rem, bar_key=curr_bar_key
                                    )
                                    self.save_state()
                                    return 2.0
                                if self.has_pending_sell_orders():
                                    logger.debug(
                                        f"⏳ [ADVERSE-EXIT] Заявка на закрытие LONG по {self.ticker} уже активна на бирже, "
                                        f"ожидаем исполнения без повторной отмены..."
                                    )
                                    self.save_state()
                                    return 2.0
                                planka_exit = self.get_orderbook_planka_state('sell')
                                if planka_exit.get('blocked'):
                                    if now_loop - getattr(self, '_last_planka_defer_log_ts', 0.0) >= 60.0:
                                        self._last_planka_defer_log_ts = now_loop
                                        logger.info(
                                            f"⏸️ [Планка] Защитный выход ADVERSE-EXIT SELL поставлен в ожидание: {planka_exit.get('reason')}"
                                        )
                                    self.save_state()
                                    return 2.0
                                self._last_adverse_exit_attempt_ts = now_loop
                                p_unit = self._get_price_unit()
                                roe_sfx = self._get_protection_pct_suffix()
                                peak_gain_pct = self._compute_protection_gain_pct('long', peak_p, self.average_price)
                                trailing_note = (
                                    f" [Трейлинг от пика {peak_p:.4f} {p_unit} (+{peak_gain_pct:.2f}%{roe_sfx} от входа {self.average_price:.4f} {p_unit})]"
                                    if use_trailing and peak_p > self.average_price
                                    else ""
                                )
                                logger.warning(
                                    f"🚨 [ADVERSE-EXIT{' ТРЕЙЛИНГ' if use_trailing else ''}] Отклонение против LONG на {loss_pct:.2f}%{roe_sfx} "
                                    f"(порог: {adverse_threshold_pct:.2f}%{roe_sfx}, вход: {self.average_price:.4f} {p_unit}, пик: {peak_p:.4f} {p_unit}, текущая: {curr_p:.4f} {p_unit}){trailing_note}. "
                                    f"Отмена встречных BUY-заявок и защитное закрытие LONG позиции! "
                                    f"Повторный вход в LONG заблокирован до открытия следующей свечи (разрешен только разворот в SHORT)."
                                )
                                emit_trading_event(
                                    bot_id=getattr(self, 'bot_id', self.ticker),
                                    user_id=getattr(self, 'user_id', None),
                                    category="risk_alerts",
                                    severity="warn",
                                    title=f"🚨 {getattr(self, 'name', self.ticker)}: {'Трейлинг-стоп' if use_trailing else 'Защитный выход'} (Adverse Exit)",
                                    message=f"Отклонение против позиции LONG на {loss_pct:.2f}%{roe_sfx} (порог: {adverse_threshold_pct:.2f}%{roe_sfx}){trailing_note}. Защитное закрытие позиции по цене {curr_p:.4f} {p_unit}.",
                                    ticker=self.ticker,
                                    bot_name=getattr(self, 'name', self.ticker),
                                    broker=getattr(self, 'broker_name', 'БКС'),
                                    details={"lossPercent": loss_pct, "threshold": adverse_threshold_pct, "price": curr_p, "peakPrice": peak_p, "trailing": use_trailing, "isRoeGo": bool(roe_sfx)}
                                )
                                if getattr(self, 'deferred_order', None) and not self.deferred_order.get('is_closing'):
                                    self.clear_deferred_order("Сработал защитный выход ADVERSE-EXIT против LONG")
                                self.cancel_orders_by_side('buy')
                                self._last_close_reason = stop_reason
                                self._last_close_sources = []
                                self._next_order_context = {'reason': stop_reason, 'sources': []}
                                try:
                                    closed_ok = self.close_long()
                                finally:
                                    self._next_order_context = None
                                if closed_ok:
                                    now_adv = time_module.time()
                                    if not self.position_open:
                                        self._peak_position_price = None
                                    self._adverse_exit_bar_key = curr_bar_key
                                    self._last_adverse_exit_ts = now_adv
                                    self._adverse_exit_locked_side = 'BUY'
                                    self._post_adverse_bias_pending = True
                                    self._latched_macd_signal = None
                                    self._latched_ma_signal = None
                                    self._adverse_exit_block_until['long'] = (
                                        now_adv + 120.0 if self.interval_minutes <= 1 else 0.0
                                    )
                                self.last_signal = 'SELL'
                                self.save_state()
                                return 2.0

                        elif self.short_position_open and self.short_average_price > 0:
                            # Отслеживаем минимальную достигнутую цену в сделке SHORT (движется только вниз)
                            prev_peak = getattr(self, '_peak_position_price', None)
                            if prev_peak is None or prev_peak > self.short_average_price or prev_peak <= 0:
                                self._peak_position_price = min(self.short_average_price, curr_p)
                            elif curr_p < prev_peak:
                                self._peak_position_price = curr_p
                            peak_p = float(self._peak_position_price or self.short_average_price)

                            # 1. Проверка фиксации накопленной прибыли (Breakeven), без кулдауна и без блокировки стороны
                            gain_pct = self._compute_protection_gain_pct('short', curr_p, self.short_average_price)
                            if use_breakeven and gain_pct >= breakeven_threshold_pct:
                                if defer_clr_exit or not market_open:
                                    self._defer_protective_exit_until_session_open(
                                        'buy', curr_p, "breakeven", clr_exit_reason or "session_closed", clr_exit_rem, bar_key=curr_bar_key
                                    )
                                    self.save_state()
                                    return 2.0
                                if self.has_pending_buy_orders():
                                    logger.debug(
                                        f"⏳ [BREAKEVEN] Заявка на закрытие SHORT по {self.ticker} уже активна на бирже, "
                                        f"ожидаем исполнения..."
                                    )
                                    self.save_state()
                                    return 2.0
                                planka_be = self.get_orderbook_planka_state('buy')
                                if planka_be.get('blocked'):
                                    if now_loop - getattr(self, '_last_planka_defer_log_ts', 0.0) >= 60.0:
                                        self._last_planka_defer_log_ts = now_loop
                                        logger.info(
                                            f"⏸️ [Планка] Выход по защите прибыли BREAKEVEN BUY поставлен в ожидание: {planka_be.get('reason')}"
                                        )
                                    self.save_state()
                                    return 2.0
                                self._last_adverse_exit_attempt_ts = now_loop
                                p_unit = self._get_price_unit()
                                roe_sfx = self._get_protection_pct_suffix()
                                logger.info(
                                    f"🎯 [BREAKEVEN] Достигнута цель защиты прибыли SHORT +{gain_pct:.2f}%{roe_sfx} "
                                    f"(порог: +{breakeven_threshold_pct:.2f}%{roe_sfx}, вход: {self.short_average_price:.4f} {p_unit}, текущая: {curr_p:.4f} {p_unit}). "
                                    f"Фиксируем прибыль внутри тренда! Повторный вход по Post-Adverse Bias разрешен без кулдауна в любом направлении."
                                )
                                emit_trading_event(
                                    bot_id=getattr(self, 'bot_id', self.ticker),
                                    user_id=getattr(self, 'user_id', None),
                                    category="trades",
                                    severity="info",
                                    title=f"🎯 {getattr(self, 'name', self.ticker)}: Фиксация прибыли (Breakeven +{gain_pct:.2f}%{roe_sfx})",
                                    message=f"Достигнут порог защиты прибыли SHORT +{gain_pct:.2f}%{roe_sfx} (цель: +{breakeven_threshold_pct:.2f}%{roe_sfx}). Закрытие позиции по цене {curr_p:.4f} {p_unit}.",
                                    ticker=self.ticker,
                                    bot_name=getattr(self, 'name', self.ticker),
                                    broker=getattr(self, 'broker_name', 'БКС'),
                                    details={"gainPercent": gain_pct, "threshold": breakeven_threshold_pct, "price": curr_p, "isRoeGo": bool(roe_sfx)}
                                )
                                if getattr(self, 'deferred_order', None) and not self.deferred_order.get('is_closing'):
                                    self.clear_deferred_order("Сработала защита прибыли BREAKEVEN по SHORT")
                                self.cancel_orders_by_side('sell')
                                self._last_close_reason = "breakeven"
                                self._last_close_sources = []
                                self._next_order_context = {'reason': 'breakeven', 'sources': []}
                                try:
                                    closed_ok = self.close_short()
                                finally:
                                    self._next_order_context = None
                                if closed_ok:
                                    if not self.short_position_open:
                                        self._peak_position_price = None
                                    self._adverse_exit_bar_key = None
                                    self._last_adverse_exit_ts = 0.0
                                    self._adverse_exit_locked_side = None
                                    self._post_adverse_bias_pending = True
                                    self._latched_macd_signal = None
                                    self._latched_ma_signal = None
                                    self._adverse_exit_block_until['short'] = 0.0
                                self.last_signal = 'BUY'
                                self.save_state()
                                return 2.0

                            # 2. Проверка ADVERSE-EXIT (статического от цены входа ИЛИ динамического Трейлинга от минимума цены peak_p)
                            ref_stop_base = peak_p if use_trailing else self.short_average_price
                            loss_pct = self._compute_protection_loss_pct('short', curr_p, ref_stop_base)
                            if loss_pct >= adverse_threshold_pct:
                                stop_reason = "trailing_stop" if use_trailing else "adverse_exit"
                                if defer_clr_exit or not market_open:
                                    self._defer_protective_exit_until_session_open(
                                        'buy', curr_p, stop_reason, clr_exit_reason or "session_closed", clr_exit_rem, bar_key=curr_bar_key
                                    )
                                    self.save_state()
                                    return 2.0
                                if self.has_pending_buy_orders():
                                    logger.debug(
                                        f"⏳ [ADVERSE-EXIT] Заявка на закрытие SHORT по {self.ticker} уже активна на бирже, "
                                        f"ожидаем исполнения без повторной отмены..."
                                    )
                                    self.save_state()
                                    return 2.0
                                planka_exit = self.get_orderbook_planka_state('buy')
                                if planka_exit.get('blocked'):
                                    if now_loop - getattr(self, '_last_planka_defer_log_ts', 0.0) >= 60.0:
                                        self._last_planka_defer_log_ts = now_loop
                                        logger.info(
                                            f"⏸️ [Планка] Защитный выход ADVERSE-EXIT BUY поставлен в ожидание: {planka_exit.get('reason')}"
                                        )
                                    self.save_state()
                                    return 2.0
                                self._last_adverse_exit_attempt_ts = now_loop
                                p_unit = self._get_price_unit()
                                roe_sfx = self._get_protection_pct_suffix()
                                peak_gain_pct = self._compute_protection_gain_pct('short', peak_p, self.short_average_price)
                                trailing_note = (
                                    f" [Трейлинг от минимума {peak_p:.4f} {p_unit} (+{peak_gain_pct:.2f}%{roe_sfx} от входа {self.short_average_price:.4f} {p_unit})]"
                                    if use_trailing and peak_p < self.short_average_price
                                    else ""
                                )
                                logger.warning(
                                    f"🚨 [ADVERSE-EXIT{' ТРЕЙЛИНГ' if use_trailing else ''}] Отклонение против SHORT на {loss_pct:.2f}%{roe_sfx} "
                                    f"(порог: {adverse_threshold_pct:.2f}%{roe_sfx}, вход: {self.short_average_price:.4f} {p_unit}, минимум: {peak_p:.4f} {p_unit}, текущая: {curr_p:.4f} {p_unit}){trailing_note}. "
                                    f"Отмена встречных SELL-заявок и защитное закрытие SHORT позиции! "
                                    f"Повторный вход в SHORT заблокирован до открытия следующей свечи (разрешен только разворот в LONG)."
                                )
                                emit_trading_event(
                                    bot_id=getattr(self, 'bot_id', self.ticker),
                                    user_id=getattr(self, 'user_id', None),
                                    category="risk_alerts",
                                    severity="warn",
                                    title=f"🚨 {getattr(self, 'name', self.ticker)}: {'Трейлинг-стоп' if use_trailing else 'Защитный выход'} (Adverse Exit)",
                                    message=f"Отклонение против позиции SHORT на {loss_pct:.2f}%{roe_sfx} (порог: {adverse_threshold_pct:.2f}%{roe_sfx}){trailing_note}. Защитное закрытие позиции по цене {curr_p:.4f} {p_unit}.",
                                    ticker=self.ticker,
                                    bot_name=getattr(self, 'name', self.ticker),
                                    broker=getattr(self, 'broker_name', 'БКС'),
                                    details={"lossPercent": loss_pct, "threshold": adverse_threshold_pct, "price": curr_p, "peakPrice": peak_p, "trailing": use_trailing, "isRoeGo": bool(roe_sfx)}
                                )
                                if getattr(self, 'deferred_order', None) and not self.deferred_order.get('is_closing'):
                                    self.clear_deferred_order("Сработал защитный выход ADVERSE-EXIT против SHORT")
                                self.cancel_orders_by_side('sell')
                                self._last_close_reason = stop_reason
                                self._last_close_sources = []
                                self._next_order_context = {'reason': stop_reason, 'sources': []}
                                try:
                                    closed_ok = self.close_short()
                                finally:
                                    self._next_order_context = None
                                if closed_ok:
                                    now_adv = time_module.time()
                                    if not self.short_position_open:
                                        self._peak_position_price = None
                                    self._adverse_exit_bar_key = curr_bar_key
                                    self._last_adverse_exit_ts = now_adv
                                    self._adverse_exit_locked_side = 'SELL'
                                    self._post_adverse_bias_pending = True
                                    self._latched_macd_signal = None
                                    self._latched_ma_signal = None
                                    self._adverse_exit_block_until['short'] = (
                                        now_adv + 120.0 if self.interval_minutes <= 1 else 0.0
                                    )
                                self.last_signal = 'BUY'
                                self.save_state()
                                return 2.0

                signal = self.check_signal()
                signal_sources: List[str] = (
                    [k for k, v in (getattr(self, '_last_signals', None) or {}).items() if v == signal]
                    if signal
                    else []
                )
                signal_kind: str = "indicator" if signal else ""

                # Побарная защита после ADVERSE-EXIT (для дневного таймфрейма D — блокировка на 1 час вместо целых суток;
                # для H4 и W — строгая побарная блокировка до открытия следующей свечи):
                # новые входы заблокированы до следующей свечи, чтобы исключить бесконечный цикл стоп -> немедленный перезаход.
                tf_upper = str(getattr(self, 'candle_timeframe', '') or '').strip().upper()
                tf_mins = int(getattr(self, 'interval_minutes', 0) or 0)
                is_daily_tf = (tf_upper == 'D' or tf_mins == 1440) and tf_upper != 'W' and tf_mins < 10080
                if is_daily_tf:
                    last_adv_ts = float(getattr(self, '_last_adverse_exit_ts', 0.0) or 0.0)
                    same_adverse_bar = bool(last_adv_ts > 0.0 and (now_loop - last_adv_ts) < 3600.0)
                else:
                    same_adverse_bar = bool(curr_bar_key and getattr(self, '_adverse_exit_bar_key', None) == curr_bar_key)

                if same_adverse_bar:
                    self._latched_ma_signal = None
                    self._latched_macd_signal = None
                    self._latched_elliott_signal = None
                    if signal:
                        if time_module.time() - getattr(self, '_last_locked_bar_log_ts', 0.0) >= 60.0:
                            self._last_locked_bar_log_ts = time_module.time()
                            if is_daily_tf:
                                rem_min = max(1, int(round((3600.0 - (now_loop - float(getattr(self, '_last_adverse_exit_ts', 0.0) or 0.0))) / 60.0)))
                                logger.info(
                                    f"🛡️ [Bar Guard D] Сигнал {signal} временно заблокирован после ADVERSE-EXIT "
                                    f"(таймфрейм D: осталось ~{rem_min} мин из 60 мин)."
                                )
                            else:
                                logger.info(
                                    f"🛡️ [Bar Guard] Сигнал {signal} на свече {curr_bar_key} заблокирован после ADVERSE-EXIT: "
                                    f"ожидаем открытия следующей свечи для оценки тренда."
                                )
                        signal = None
                        signal_sources = []
                        signal_kind = ""

                # Если после ADVERSE-EXIT (или Трейлинга) активна блокировка стороны до открытия следующей свечи,
                # блокируем также любой обычный сигнал входа в ту же самую сторону на текущей свече
                locked_side = getattr(self, '_adverse_exit_locked_side', None)
                locked_bar_key = getattr(self, '_adverse_exit_bar_key', None)
                is_same_side_locked_on_bar = bool(
                    locked_side
                    and (not locked_bar_key or not curr_bar_key or curr_bar_key == locked_bar_key)
                )
                if signal and is_same_side_locked_on_bar and signal == locked_side and not self.position_open and not self.short_position_open:
                    if time_module.time() - getattr(self, '_last_locked_bar_log_ts', 0.0) >= 60.0:
                        self._last_locked_bar_log_ts = time_module.time()
                        logger.info(
                            f"🛡️ [Post-Adverse Lock] Повторный вход в {signal} на текущей свече ({curr_bar_key}) заблокирован "
                            f"после ADVERSE-EXIT до открытия новой свечи (разрешен только разворот в противоположную сторону)."
                        )
                    signal = None
                    signal_sources = []
                    signal_kind = ""

                is_bias_signal = False
                if not signal and not same_adverse_bar:
                    if getattr(self, '_post_adverse_bias_pending', False):
                        if not self.position_open and not self.short_position_open:
                            post_bias_sig = self._evaluate_bias_trend_signal()
                            if post_bias_sig:
                                if is_same_side_locked_on_bar and post_bias_sig == locked_side:
                                    if time_module.time() - getattr(self, '_last_adverse_bias_log_ts', 0.0) >= 60.0:
                                        self._last_adverse_bias_log_ts = time_module.time()
                                        logger.info(
                                            f"🛡️ [Post-Adverse Bias] Индикаторы показывают прежнее направление {post_bias_sig} "
                                            f"({getattr(self, '_last_bias_reason', 'Bias')}), но повторный вход в {locked_side} "
                                            f"заблокирован до открытия новой свечи (на текущей свече {curr_bar_key} разрешен только противоположный вход)."
                                        )
                                else:
                                    signal = post_bias_sig
                                    signal_sources = list(getattr(self, '_last_bias_sources', None) or [])
                                    signal_kind = "post_adverse_bias"
                                    is_bias_signal = True
                                    if time_module.time() - getattr(self, '_last_adverse_bias_log_ts', 0.0) >= 15.0:
                                        self._last_adverse_bias_log_ts = time_module.time()
                                        exit_context = "после ADVERSE-EXIT" if locked_side else "после фиксации прибыли (Breakeven)"
                                        logger.info(
                                            f"🧭 [Post-Adverse Bias] {exit_context}: индикаторы формируют "
                                            f"тренд {post_bias_sig} ({getattr(self, '_last_bias_reason', 'Bias')}) — открываем позицию!"
                                        )
                    elif getattr(self, 'use_bias', False) and not getattr(self, 'bias_entry_used', False):
                        bias_sig = self.check_initial_bias_signal()
                        if bias_sig:
                            signal = bias_sig
                            signal_sources = list(getattr(self, '_last_bias_sources', None) or [])
                            signal_kind = "bias"
                            is_bias_signal = True
                            if time_module.time() - getattr(self, '_last_bias_log_ts', 0.0) >= 15.0:
                                self._last_bias_log_ts = time_module.time()
                                logger.info(
                                    f"🧭 [Bias 1-я сделка] Активен тренд {bias_sig} ({getattr(self, '_last_bias_reason', 'Bias')}) — "
                                    f"формируем сигнал {bias_sig} на первую сделку!"
                                )

                # Автоматическая очистка отложенной заявки, если целевая позиция уже открыта (кроме доисполнения PARTIAL_FILL_REMAINDER и PASSIVE_ACCUMULATION)
                if getattr(self, 'deferred_order', None):
                    def_side = str(self.deferred_order.get('side', '')).lower()
                    def_closing = bool(self.deferred_order.get('is_closing', False))
                    def_reason = str(self.deferred_order.get('reason', '') or '')
                    if not def_closing:
                        if def_reason not in ('PARTIAL_FILL_REMAINDER', 'PASSIVE_ACCUMULATION'):
                            if def_side == 'buy' and self.position_open:
                                self.clear_deferred_order("Позиция LONG уже открыта")
                            elif def_side == 'sell' and self.short_position_open:
                                self.clear_deferred_order("Позиция SHORT уже открыта")
                    else:
                        if def_side == 'sell' and not self.position_open:
                            self.clear_deferred_order("Позиция LONG уже закрыта")
                        elif def_side == 'buy' and not self.short_position_open:
                            self.clear_deferred_order("Позиция SHORT уже закрыта")

                # Если пришел новый противоположный сигнал на открытом рынке — сбрасываем устаревшую открывающую отложенную заявку
                if signal and market_open and getattr(self, 'deferred_order', None):
                    def_side = str(self.deferred_order.get('side', '')).lower()
                    if not self.deferred_order.get('is_closing') and ((signal == 'BUY' and def_side == 'sell') or (signal == 'SELL' and def_side == 'buy')):
                        self.clear_deferred_order(f"Разворот сигнала на {signal}")
                        self._last_chase_count = 0

                # Защита: Слом тренда до раскрытия веера (обратное пересечение быстрой и медленной MA).
                # На свече после ADVERSE-EXIT по индикаторам не закрываем (работает только ADVERSE-EXIT).
                div_res = getattr(self, '_divergence_v2_result', None)
                if div_res and div_res.get('breakdown_cross') and connection_ready and (market_open or defer_clr_exit) and not same_adverse_bar:
                    b_side = div_res.get('breakdown_side')
                    if b_side == 'SELL':
                        if self.position_open:
                            if defer_clr_exit or not market_open:
                                self._defer_protective_exit_until_session_open(
                                    'sell', curr_p or self.cached_price or 0.0, "breakdown_cross",
                                    clr_exit_reason or "session_closed", clr_exit_rem,
                                    bar_key=curr_bar_key, sources=["ma_divergence_v2_price"],
                                )
                                self.save_state()
                                return 2.0
                            if self.has_pending_sell_orders():
                                logger.debug("⏳ [BREAKDOWN-CROSS] Заявка на закрытие LONG уже активна на бирже, ожидаем исполнения...")
                                self.save_state()
                                return 2.0
                            planka_bd = self.get_orderbook_planka_state('sell')
                            if planka_bd.get('blocked'):
                                if now_loop - getattr(self, '_last_planka_defer_log_ts', 0.0) >= 60.0:
                                    self._last_planka_defer_log_ts = now_loop
                                    logger.info(f"⏸️ [Планка] Закрытие BREAKDOWN-CROSS SELL приостановлено: {planka_bd.get('reason')}")
                            else:
                                logger.warning(
                                    f"🚨 [BREAKDOWN-CROSS] Слом восходящего тренда до достижения порога раскрытия веера "
                                    f"(Fast MA пересекла Slow MA вниз). Отмена встречных BUY-заявок и закрытие LONG!"
                                )
                                self.clear_deferred_order("Слом тренда вниз (Breakdown Cross)")
                                self.cancel_orders_by_side('buy')
                                self._last_close_reason = "breakdown_cross"
                                self._last_close_sources = ["ma_divergence_v2_price"]
                                self._next_order_context = {
                                    "reason": "breakdown_cross",
                                    "sources": ["ma_divergence_v2_price"],
                                }
                                try:
                                    self.close_long()
                                finally:
                                    self._next_order_context = None
                                if not self.position_open:
                                    self._peak_position_price = None
                                self.last_signal = 'SELL'
                                self.save_state()
                                return 2.0
                        elif self.has_pending_buy_orders():
                            logger.info("🚨 [BREAKDOWN-CROSS] Слом тренда вниз: отмена неисполненных лимитных заявок на покупку")
                            self.clear_deferred_order("Слом тренда вниз")
                            self.cancel_orders_by_side('buy')
                    elif b_side == 'BUY':
                        if self.short_position_open:
                            if defer_clr_exit or not market_open:
                                self._defer_protective_exit_until_session_open(
                                    'buy', curr_p or self.cached_price or 0.0, "breakdown_cross",
                                    clr_exit_reason or "session_closed", clr_exit_rem,
                                    bar_key=curr_bar_key, sources=["ma_divergence_v2_price"],
                                )
                                self.save_state()
                                return 2.0
                            if self.has_pending_buy_orders():
                                logger.debug("⏳ [BREAKDOWN-CROSS] Заявка на закрытие SHORT уже активна на бирже, ожидаем исполнения...")
                                self.save_state()
                                return 2.0
                            planka_bd = self.get_orderbook_planka_state('buy')
                            if planka_bd.get('blocked'):
                                if now_loop - getattr(self, '_last_planka_defer_log_ts', 0.0) >= 60.0:
                                    self._last_planka_defer_log_ts = now_loop
                                    logger.info(f"⏸️ [Планка] Закрытие BREAKDOWN-CROSS BUY приостановлено: {planka_bd.get('reason')}")
                            else:
                                logger.warning(
                                    f"🚨 [BREAKDOWN-CROSS] Слом нисходящего тренда до достижения порога раскрытия веера "
                                    f"(Fast MA пересекла Slow MA вверх). Отмена встречных SELL-заявок и закрытие SHORT!"
                                )
                                self.clear_deferred_order("Слом тренда вверх (Breakdown Cross)")
                                self.cancel_orders_by_side('sell')
                                self._last_close_reason = "breakdown_cross"
                                self._last_close_sources = ["ma_divergence_v2_price"]
                                self._next_order_context = {
                                    "reason": "breakdown_cross",
                                    "sources": ["ma_divergence_v2_price"],
                                }
                                try:
                                    self.close_short()
                                finally:
                                    self._next_order_context = None
                                if not self.short_position_open:
                                    self._peak_position_price = None
                                self.last_signal = 'BUY'
                                self.save_state()
                                return 2.0
                        elif self.has_pending_sell_orders():
                            logger.info("🚨 [BREAKDOWN-CROSS] Слом тренда вверх: отмена неисполненных лимитных заявок на продажу")
                            self.clear_deferred_order("Слом тренда вверх")
                            self.cancel_orders_by_side('sell')

                # Защита: Закрытие позиции по горизонтальным барам TEMA (выход в FLAT без разворота в режиме BOTH).
                if (
                    getattr(self, 'use_tema', False)
                    and int(getattr(self, 'tema_flat_exit_bars', 0) or 0) > 0
                    and getattr(self, '_tema_flat_exit_triggered', False)
                    and not self._has_pending_closed_bar_rest_sync()
                    and connection_ready
                    and (market_open or defer_clr_exit)
                    and not same_adverse_bar
                ):
                    flat_bar_key = getattr(self, '_tema_flat_exit_bar_key', None)
                    if flat_bar_key != getattr(self, '_tema_flat_exit_consumed_bar_key', None):
                        flat_cnt = int(getattr(self, '_tema_flat_bars', 0) or 0)
                        flat_thr = int(getattr(self, 'tema_flat_exit_bars', 0) or 0)
                        if self.position_open:
                            if defer_clr_exit or not market_open:
                                self._defer_protective_exit_until_session_open(
                                    'sell', curr_p or self.cached_price or 0.0, "tema_flat_exit",
                                    clr_exit_reason or "session_closed", clr_exit_rem,
                                    bar_key=curr_bar_key, sources=["tema"],
                                )
                                self._tema_flat_exit_consumed_bar_key = flat_bar_key
                                self.save_state()
                                return 2.0
                            if self.has_pending_sell_orders():
                                logger.debug("⏳ [TEMA FLAT-EXIT] Заявка на закрытие LONG уже активна на бирже, ожидаем исполнения...")
                                self.save_state()
                                return 2.0
                            planka_tf = self.get_orderbook_planka_state('sell')
                            if planka_tf.get('blocked'):
                                if now_loop - getattr(self, '_last_planka_defer_log_ts', 0.0) >= 60.0:
                                    self._last_planka_defer_log_ts = now_loop
                                    logger.info(f"⏸️ [Планка] Закрытие TEMA FLAT-EXIT SELL приостановлено: {planka_tf.get('reason')}")
                            else:
                                logger.info(
                                    f"⏸️ [TEMA FLAT-EXIT] Линия TEMA({self.tema_period}) горизонтальна {flat_cnt}/{flat_thr} закрытых баров подряд. "
                                    f"Закрытие LONG в FLAT без разворота!"
                                )
                                self.clear_deferred_order("Флэт TEMA (закрытие LONG)")
                                self.cancel_orders_by_side('buy')
                                self._last_close_reason = "tema_flat_exit"
                                self._last_close_sources = ["tema"]
                                self._next_order_context = {
                                    "reason": "tema_flat_exit",
                                    "sources": ["tema"],
                                }
                                try:
                                    closed_flat_ok = self.close_long()
                                finally:
                                    self._next_order_context = None
                                if closed_flat_ok:
                                    self._tema_flat_exit_consumed_bar_key = flat_bar_key
                                    if not self.position_open:
                                        self._peak_position_price = None
                                    self.last_signal = 'SELL'
                                self.save_state()
                                return 2.0
                        elif self.short_position_open:
                            if defer_clr_exit or not market_open:
                                self._defer_protective_exit_until_session_open(
                                    'buy', curr_p or self.cached_price or 0.0, "tema_flat_exit",
                                    clr_exit_reason or "session_closed", clr_exit_rem,
                                    bar_key=curr_bar_key, sources=["tema"],
                                )
                                self._tema_flat_exit_consumed_bar_key = flat_bar_key
                                self.save_state()
                                return 2.0
                            if self.has_pending_buy_orders():
                                logger.debug("⏳ [TEMA FLAT-EXIT] Заявка на закрытие SHORT уже активна на бирже, ожидаем исполнения...")
                                self.save_state()
                                return 2.0
                            planka_tf = self.get_orderbook_planka_state('buy')
                            if planka_tf.get('blocked'):
                                if now_loop - getattr(self, '_last_planka_defer_log_ts', 0.0) >= 60.0:
                                    self._last_planka_defer_log_ts = now_loop
                                    logger.info(f"⏸️ [Планка] Закрытие TEMA FLAT-EXIT BUY приостановлено: {planka_tf.get('reason')}")
                            else:
                                logger.info(
                                    f"⏸️ [TEMA FLAT-EXIT] Линия TEMA({self.tema_period}) горизонтальна {flat_cnt}/{flat_thr} закрытых баров подряд. "
                                    f"Закрытие SHORT в FLAT без разворота!"
                                )
                                self.clear_deferred_order("Флэт TEMA (закрытие SHORT)")
                                self.cancel_orders_by_side('sell')
                                self._last_close_reason = "tema_flat_exit"
                                self._last_close_sources = ["tema"]
                                self._next_order_context = {
                                    "reason": "tema_flat_exit",
                                    "sources": ["tema"],
                                }
                                try:
                                    closed_flat_ok = self.close_short()
                                finally:
                                    self._next_order_context = None
                                if closed_flat_ok:
                                    self._tema_flat_exit_consumed_bar_key = flat_bar_key
                                    if not self.short_position_open:
                                        self._peak_position_price = None
                                    self.last_signal = 'BUY'
                                self.save_state()
                                return 2.0

                # Если сигнал появился во внеторговое время (ночью / в клиринг / до старта сессии),
                # НЕ отправляем заявки в закрытую биржу, а сохраняем отложенную заявку вдогонку до открытия сессии.
                if signal and curr_p and not market_open:
                    need_defer = False
                    is_short_intent = False
                    is_closing_intent = False
                    if signal == 'BUY':
                        if self.short_position_open:
                            need_defer = True
                            is_closing_intent = True
                        elif not self.position_open and self.trade_mode in ('long', 'both') and not self.daily_loss_exceeded:
                            need_defer = True
                    elif signal == 'SELL':
                        if self.position_open:
                            need_defer = True
                            is_closing_intent = True
                        elif not self.short_position_open and self.trade_mode in ('short', 'both') and not getattr(self, '_short_disabled', False) and not self.daily_loss_exceeded:
                            need_defer = True
                            is_short_intent = True

                    if need_defer:
                        existing_def = getattr(self, 'deferred_order', None)
                        target_side_str = 'buy' if signal == 'BUY' else 'sell'
                        can_write_def = False
                        if not existing_def:
                            can_write_def = True
                        elif existing_def.get('reason') != 'SIGNAL_OUTSIDE_SESSION' and existing_def.get('side') != target_side_str:
                            can_write_def = True
                        elif is_closing_intent and existing_def.get('side') != target_side_str:
                            can_write_def = True
                        elif existing_def.get('side') != target_side_str and curr_bar_key and self._last_closed_defer_bar_key != curr_bar_key:
                            can_write_def = True

                        if can_write_def:
                            self._last_closed_defer_bar_key = curr_bar_key
                            self._register_deferred_order(
                                {
                                    'side': target_side_str,
                                    'price': curr_p,
                                    'signal_price': curr_p,
                                    'is_short': is_short_intent,
                                    'is_closing': is_closing_intent,
                                    'signal_reason': signal_kind or 'indicator',
                                    'signal_kind': signal_kind or 'indicator',
                                    'signal_sources': list(signal_sources),
                                },
                                reason="SIGNAL_OUTSIDE_SESSION"
                            )
                        last_c_warn = self.store.last_candle() if hasattr(self, "store") else (self.candles[-1] if getattr(self, "candles", None) else None)
                        signal_bar_key = (
                            (candle_key(last_c_warn) if last_c_warn is not None else None)
                            or getattr(self, '_tema_last_eval_bar_key', None)
                            or getattr(self, '_last_elliott_eval_bar_key', None)
                            or curr_bar_key
                            or ''
                        )
                        closed_warn_key = (signal, signal_bar_key, bool(is_closing_intent), bool(is_short_intent))
                        if can_write_def or getattr(self, '_last_closed_market_warn_key', None) != closed_warn_key:
                            logger.info(
                                f"⏸️ [{self._get_bot_label()}] Торговая сессия закрыта. Сигнал {signal} по {self.ticker} сохранен в очередь "
                                f"и будет автоматически подан при открытии торгов."
                            )
                            self._last_closed_market_warn_key = closed_warn_key
                            self._last_closed_market_warn = time_module.time()
                    signal = None
                    signal_sources = []
                    signal_kind = ""

                # Исполнение отложенной заявки «вдогонку» (после снятия биржей, при таймауте/частичном остатке или перевороте REVERSE_TO_*)
                is_deferred_execution = False
                deferred_explicit_qty: Optional[int] = None
                deferred_reason = ""
                if (
                    not signal
                    and market_open
                    and connection_ready
                    and curr_p
                    and getattr(self, 'deferred_order', None)
                    and not self.has_pending_orders()
                    and time_module.time() >= getattr(self, '_order_retry_cooldown_until', 0.0)
                ):
                    def_side_chk = str(self.deferred_order.get('side') or 'buy').lower()
                    def_is_closing_chk = bool(self.deferred_order.get('is_closing', False))
                    def_reason_chk = str(self.deferred_order.get('reason') or '')
                    def_blocked_by_adverse = bool(same_adverse_bar and not def_is_closing_chk)
                    conn_state_chk = getattr(self, '_connection_state', None) or {}
                    def_blocked_by_freeze = bool(
                        not def_is_closing_chk
                        and (conn_state_chk.get('position_frozen') or conn_state_chk.get('recovery_mode'))
                    )
                    if def_blocked_by_adverse:
                        pass
                    elif def_blocked_by_freeze:
                        if now_loop - getattr(self, '_last_freeze_defer_log_ts', 0.0) >= 60.0:
                            self._last_freeze_defer_log_ts = now_loop
                            logger.warning(
                                f"⏸️ [Заявка вдогонку] Активация отложенной заявки {def_side_chk.upper()} по {self.ticker} "
                                f"поставлена на паузу до восстановления синхронизации портфеля "
                                f"(position_frozen={bool(conn_state_chk.get('position_frozen'))}, "
                                f"recovery_mode={bool(conn_state_chk.get('recovery_mode'))})."
                            )
                    else:
                        planka_def = self.get_orderbook_planka_state(def_side_chk)
                        if planka_def.get('blocked'):
                            if now_loop - getattr(self, '_last_planka_defer_log_ts', 0.0) >= 60.0:
                                self._last_planka_defer_log_ts = now_loop
                                logger.info(
                                    f"⏸️ [Планка] Отложенная заявка {def_side_chk.upper()} по {self.ticker} поставлена на паузу "
                                    f"(попытки не тратятся): {planka_def.get('reason')}"
                                )
                        else:
                            valid_def, def_info = self.is_deferred_signal_still_valid(self.deferred_order, curr_p)
                            if valid_def:
                                if getattr(self, 'broker_id', 'bcs') in ('tinkoff', 'tbank') and hasattr(self, 'adapter') and self.adapter:
                                    try:
                                        lingering = self.adapter.get_active_orders(self.ticker)
                                        if lingering:
                                            for lo in lingering:
                                                logger.info(
                                                    f"🧹 [Т-Банк GetOrders] Найдена активная заявка {lo.order_id} перед подачей вдогонку — снимаем и обновляем баланс..."
                                                )
                                                self.adapter.cancel_order(lo.order_id, client_order_id=lo.client_order_id)
                                            time_module.sleep(0.5)
                                            self.update_balance()
                                            self.sync_positions(force_rest=True)
                                    except Exception as lo_err:
                                        logger.debug(f"[{self._get_bot_label()}] Ошибка проверки GetOrders перед заявкой вдогонку: {lo_err}")

                                signal = 'BUY' if def_side_chk == 'buy' else 'SELL'
                                is_deferred_execution = True
                                deferred_reason = def_reason_chk
                                if def_reason_chk in ('REVERSE_TO_LONG', 'REVERSE_TO_SHORT'):
                                    # Изолируем счетчик перестановок для новой входной ноги после закрытия позиции
                                    self._last_chase_count = 0
                                signal_sources = list(self.deferred_order.get('signal_sources') or [])
                                signal_kind = str(
                                    self.deferred_order.get('signal_kind')
                                    or self.deferred_order.get('signal_reason')
                                    or ('reverse' if deferred_reason in ('REVERSE_TO_LONG', 'REVERSE_TO_SHORT') else 'indicator')
                                )
                                if not signal_sources and not self.deferred_order.get('is_closing'):
                                    signal_sources = [
                                        k for k, v in self.get_strategy_trend_states().items()
                                        if v == signal
                                    ]
                                if def_reason_chk in ('PARTIAL_FILL_REMAINDER', 'PASSIVE_ACCUMULATION') and self.deferred_order.get('quantity'):
                                    deferred_explicit_qty = int(self.deferred_order.get('quantity') or 0) or None
                                logger.info(f"🎯 [Заявка вдогонку] Активация отложенной заявки {signal} по {self.ticker} ({def_info})")
                            else:
                                self.clear_deferred_order(def_info)
                                self._last_chase_count = 0

                if signal and curr_p and market_open:
                    sig_side_norm = 'buy' if signal == 'BUY' else 'sell'
                    planka_now = self.get_orderbook_planka_state(sig_side_norm)
                    if planka_now.get('blocked'):
                        if now_loop - getattr(self, '_last_planka_defer_log_ts', 0.0) >= 60.0:
                            self._last_planka_defer_log_ts = now_loop
                            logger.info(
                                f"⏸️ [Планка] Выставление заявки {signal} по {self.ticker} поставлено на паузу: {planka_now.get('reason')}"
                            )
                        is_closing_planka = (
                            (signal == 'SELL' and self.position_open)
                            or (signal == 'BUY' and self.short_position_open)
                        )
                        if is_closing_planka and not getattr(self, 'deferred_order', None):
                            self._register_deferred_order(
                                {
                                    'side': sig_side_norm,
                                    'price': curr_p,
                                    'signal_price': curr_p,
                                    'is_short': False,
                                    'is_closing': True,
                                    'signal_reason': signal_kind or 'indicator',
                                    'signal_kind': signal_kind or 'indicator',
                                    'signal_sources': list(signal_sources),
                                },
                                reason="PLANKA_WAIT"
                            )
                        signal = None
                        signal_sources = []
                        signal_kind = ""

                if signal and curr_p and market_open:
                    if time_module.time() < getattr(self, '_order_retry_cooldown_until', 0.0):
                        is_closing_sig = (
                            (signal == 'SELL' and self.position_open)
                            or (signal == 'BUY' and self.short_position_open)
                        )
                        if is_closing_sig and not getattr(self, 'deferred_order', None):
                            self._register_deferred_order(
                                {
                                    'side': 'sell' if signal == 'SELL' else 'buy',
                                    'price': curr_p,
                                    'signal_price': curr_p,
                                    'is_short': False,
                                    'is_closing': True,
                                    'signal_reason': signal_kind or 'indicator',
                                    'signal_kind': signal_kind or 'indicator',
                                    'signal_sources': list(signal_sources),
                                },
                                reason="ORDER_RETRY_COOLDOWN"
                            )
                    elif not connection_ready:
                        if time_module.time() - getattr(self, '_last_recovery_warn', 0) > 30:
                            logger.warning(
                                f"⚠️ Торговый сигнал {signal} обнаружен, но выставление ордера отложено: ожидание готовности WS-потоков брокера"
                            )
                            self._last_recovery_warn = time_module.time()
                    elif signal == 'BUY':
                        is_partial_topup = bool(is_deferred_execution and deferred_reason in ('PARTIAL_FILL_REMAINDER', 'PASSIVE_ACCUMULATION'))
                        is_passive_topup = bool(
                            is_deferred_execution
                            and (
                                deferred_reason == 'PASSIVE_ACCUMULATION'
                                or bool((getattr(self, 'deferred_order', None) or {}).get('passive_entry', False))
                            )
                        )
                        if self.short_position_open:
                            if self.has_pending_orders():
                                logger.debug("⏳ Заявка на закрытие SHORT уже выставлена на бирже, ожидаем исполнения...")
                            else:
                                trig_src = dict(getattr(self, '_last_signals', None) or {})
                                close_src_keys = list(signal_sources) if signal_sources else [k for k, v in trig_src.items() if v == 'BUY']
                                close_reason_val = (
                                    signal_kind
                                    if (is_deferred_execution and signal_kind in ('breakeven', 'adverse_exit', 'trailing_stop', 'breakdown_cross', 'tema_flat_exit', 'expiration'))
                                    else 'indicator'
                                )
                                def_aggr_short = (
                                    bool(self.deferred_order.get('aggressive_exit'))
                                    if (is_deferred_execution and isinstance(getattr(self, 'deferred_order', None), dict) and 'aggressive_exit' in self.deferred_order)
                                    else None
                                )
                                logger.info(
                                    f"🔺 Сигнал BUY: закрытие позиции SHORT ({self.short_quantity} шт.) "
                                    f"[источник={close_src_keys or trig_src}, MA={self.fast_ma}/{self.slow_ma}, Hist={self.histogram}, RSI={self.rsi_value}, TEMA={self.tema_value}]"
                                )
                                self._last_close_reason = close_reason_val
                                self._last_close_sources = list(close_src_keys)
                                self._next_order_context = {
                                    'reason': close_reason_val,
                                    'sources': list(close_src_keys),
                                }
                                try:
                                    closed_short_ok = self.close_short(aggressive_exit=def_aggr_short)
                                finally:
                                    self._next_order_context = None
                                if closed_short_ok:
                                    if not self.short_position_open:
                                        self._peak_position_price = None
                                    self.last_signal = 'BUY'
                                    self._last_signal_trade_ts = time_module.time()
                                    if is_deferred_execution:
                                        self.clear_deferred_order("Ордер на закрытие SHORT выставлен")
                                    # Если включен режим торговли в обе стороны (both) — ставим в очередь разворот в LONG (кроме защитного флэт-выхода TEMA)
                                    if self.trade_mode in ('long', 'both') and not self.daily_loss_exceeded and close_reason_val != 'tema_flat_exit':
                                        self._register_deferred_order(
                                            {
                                                'side': 'buy',
                                                'price': curr_p,
                                                'signal_price': curr_p,
                                                'is_short': False,
                                                'is_closing': False,
                                                'chases_count': 0,
                                                'signal_reason': 'reverse',
                                                'signal_kind': 'reverse',
                                                'signal_sources': list(close_src_keys),
                                            },
                                            reason="REVERSE_TO_LONG"
                                        )
                                elif is_deferred_execution and getattr(self, 'deferred_order', None):
                                    self._order_retry_cooldown_until = max(
                                        float(getattr(self, '_order_retry_cooldown_until', 0.0) or 0.0),
                                        time_module.time() + 30.0,
                                    )
                        else:
                            if self.has_pending_sell_orders():
                                logger.info("🔺 Сигнал BUY: отмена неисполненных встречных заявок на продажу при развороте тренда")
                                self.cancel_orders_by_side('sell')

                            can_buy_enter = (
                                self.trade_mode in ('long', 'both')
                                and not self.short_position_open
                                and (not self.position_open or is_partial_topup)
                            )
                            if can_buy_enter:
                                now_entry = time_module.time()
                                long_block_until = getattr(self, '_adverse_exit_block_until', {}).get('long', 0.0)
                                if now_entry < long_block_until and self.interval_minutes <= 1:
                                    rem_sec = long_block_until - now_entry
                                    if now_entry - getattr(self, '_last_adverse_block_log', {}).get('long', 0.0) >= 30.0:
                                        self._last_adverse_block_log['long'] = now_entry
                                        logger.info(
                                            f"⏳ [ADVERSE-EXIT Guard] Повторный вход в LONG по {self.ticker} временно заблокирован "
                                            f"(осталось {rem_sec:.0f} с из 120 с после защитного выхода)."
                                        )
                                elif self.daily_loss_exceeded:
                                    warn_key = f"{self.daily_loss_date}_{self.daily_loss_limit}_long"
                                    if getattr(self, '_loss_limit_warned_key', None) != warn_key:
                                        logger.warning(
                                            f"⛔ [RISK] Достигнут суточный лимит потерь (исчерпано: {abs(self.daily_realized_pl):.2f} ₽ / лимит: {self.daily_loss_limit:.2f} ₽). Открытие лонга заблокировано до 03:45 UTC."
                                        )
                                        self._loss_limit_warned_key = warn_key
                                elif self.has_pending_buy_orders():
                                    logger.debug("⏳ Лимитная заявка на вход в LONG уже выставлена на бирже, ожидаем исполнения...")
                                elif self.can_open_new_position(is_short=False):
                                    entry_reason_val = signal_kind or 'indicator'
                                    entry_sources_val = list(signal_sources)
                                    self._last_entry_reason = entry_reason_val
                                    self._last_entry_sources = list(entry_sources_val)
                                    self._next_order_context = {
                                        'reason': entry_reason_val,
                                        'sources': list(entry_sources_val),
                                    }
                                    try:
                                        opened_long = self.open_long(
                                            self.max_position_percent,
                                            explicit_quantity=deferred_explicit_qty,
                                            passive_entry=is_passive_topup,
                                        )
                                    finally:
                                        self._next_order_context = None
                                    if opened_long:
                                        now_open = time_module.time()
                                        self.bias_entry_used = True
                                        self.last_signal = 'BUY'
                                        self._last_signal_trade_ts = now_open
                                        if not is_partial_topup or not getattr(self, '_peak_position_price', None):
                                            self._peak_position_price = curr_p
                                        self._adverse_exit_bar_key = None
                                        self._adverse_exit_locked_side = None
                                        self._last_adverse_exit_ts = 0.0
                                        self._post_adverse_bias_pending = False
                                        cur_def = getattr(self, 'deferred_order', None)
                                        if cur_def and str(cur_def.get('side')).lower() == 'buy':
                                            # Не стираем только что созданный 1-м траншем PASSIVE_ACCUMULATION для 2-го пассивного транша
                                            if is_deferred_execution or cur_def.get('reason') != 'PASSIVE_ACCUMULATION':
                                                self.deferred_order = None
                                        emit_trading_event(
                                            bot_id=getattr(self, 'bot_id', self.ticker),
                                            user_id=getattr(self, 'user_id', None),
                                            category="trades",
                                            severity="info",
                                            title=f"🔺 {getattr(self, 'name', self.ticker)}: {'Заявка вдогонку BUY' if is_deferred_execution else 'Сигнал BUY'}",
                                            message=f"{'Повторно выставлена заявка вдогонку' if is_deferred_execution else 'Подтверждён сигнал'} на вход в LONG по стратегиям: {', '.join(self.strategies)}. Цена ~{curr_p:.4f} ₽.",
                                            ticker=self.ticker,
                                            bot_name=getattr(self, 'name', self.ticker),
                                            broker=getattr(self, 'broker_name', 'БКС'),
                                            details={"signal": "BUY", "strategies": self.strategies, "price": curr_p, "isDeferred": is_deferred_execution}
                                        )
                                    elif is_deferred_execution and getattr(self, 'deferred_order', None):
                                        now_fail = time_module.time()
                                        def_r = str(self.deferred_order.get('reason') or '')
                                        in_clr_cd = now_fail < float(getattr(self, '_clearing_cooldown_until_ts', 0.0) or 0.0)
                                        self._order_retry_cooldown_until = max(
                                            float(getattr(self, '_order_retry_cooldown_until', 0.0) or 0.0),
                                            now_fail + 3.0,
                                        )
                                        if not in_clr_cd and def_r not in ('SESSION_CLOSED', 'CLEARING_DEFERRED_EXIT', 'SIGNAL_OUTSIDE_SESSION'):
                                            new_chases = int(self.deferred_order.get('chases_count', 0) or 0) + 1
                                            self.deferred_order['chases_count'] = new_chases
                                else:
                                    if is_deferred_execution and getattr(self, 'deferred_order', None):
                                        now_block = time_module.time()
                                        self._order_retry_cooldown_until = max(
                                            float(getattr(self, '_order_retry_cooldown_until', 0.0) or 0.0),
                                            now_block + 10.0,
                                        )

                    elif signal == 'SELL':
                        is_partial_topup = bool(is_deferred_execution and deferred_reason in ('PARTIAL_FILL_REMAINDER', 'PASSIVE_ACCUMULATION'))
                        is_passive_topup = bool(
                            is_deferred_execution
                            and (
                                deferred_reason == 'PASSIVE_ACCUMULATION'
                                or bool((getattr(self, 'deferred_order', None) or {}).get('passive_entry', False))
                            )
                        )
                        if self.position_open:
                            if self.has_pending_orders():
                                logger.debug("⏳ Заявка на закрытие LONG уже выставлена на бирже, ожидаем исполнения...")
                            else:
                                trig_src = dict(getattr(self, '_last_signals', None) or {})
                                close_src_keys = list(signal_sources) if signal_sources else [k for k, v in trig_src.items() if v == 'SELL']
                                close_reason_val = (
                                    signal_kind
                                    if (is_deferred_execution and signal_kind in ('breakeven', 'adverse_exit', 'trailing_stop', 'breakdown_cross', 'tema_flat_exit', 'expiration'))
                                    else 'indicator'
                                )
                                def_aggr_long = (
                                    bool(self.deferred_order.get('aggressive_exit'))
                                    if (is_deferred_execution and isinstance(getattr(self, 'deferred_order', None), dict) and 'aggressive_exit' in self.deferred_order)
                                    else None
                                )
                                logger.info(
                                    f"🔻 Сигнал SELL: закрытие позиции LONG ({self.current_quantity} шт.) "
                                    f"[источник={close_src_keys or trig_src}, MA={self.fast_ma}/{self.slow_ma}, Hist={self.histogram}, RSI={self.rsi_value}, TEMA={self.tema_value}]"
                                )
                                self._last_close_reason = close_reason_val
                                self._last_close_sources = list(close_src_keys)
                                self._next_order_context = {
                                    'reason': close_reason_val,
                                    'sources': list(close_src_keys),
                                }
                                try:
                                    closed_long_ok = self.close_long(aggressive_exit=def_aggr_long)
                                finally:
                                    self._next_order_context = None
                                if closed_long_ok:
                                    if not self.position_open:
                                        self._peak_position_price = None
                                    self.last_signal = 'SELL'
                                    self._last_signal_trade_ts = time_module.time()
                                    if is_deferred_execution:
                                        self.clear_deferred_order("Ордер на закрытие LONG выставлен")
                                    # Если включен режим торговли в обе стороны (both) — ставим в очередь разворот в SHORT (кроме защитного флэт-выхода TEMA)
                                    if self.trade_mode in ('short', 'both') and not getattr(self, '_short_disabled', False) and not self.daily_loss_exceeded and close_reason_val != 'tema_flat_exit':
                                        self._register_deferred_order(
                                            {
                                                'side': 'sell',
                                                'price': curr_p,
                                                'signal_price': curr_p,
                                                'is_short': True,
                                                'is_closing': False,
                                                'chases_count': 0,
                                                'signal_reason': 'reverse',
                                                'signal_kind': 'reverse',
                                                'signal_sources': list(close_src_keys),
                                            },
                                            reason="REVERSE_TO_SHORT"
                                        )
                                elif is_deferred_execution and getattr(self, 'deferred_order', None):
                                    self._order_retry_cooldown_until = max(
                                        float(getattr(self, '_order_retry_cooldown_until', 0.0) or 0.0),
                                        time_module.time() + 30.0,
                                    )
                        else:
                            if self.has_pending_buy_orders():
                                logger.info("🔻 Сигнал SELL: отмена неисполненных встречных заявок на покупку при развороте тренда")
                                self.cancel_orders_by_side('buy')

                            can_sell_enter = (
                                self.trade_mode in ('short', 'both')
                                and not self.position_open
                                and (not self.short_position_open or is_partial_topup)
                            )
                            if can_sell_enter:
                                now_entry = time_module.time()
                                short_block_until = getattr(self, '_adverse_exit_block_until', {}).get('short', 0.0)
                                if now_entry < short_block_until and self.interval_minutes <= 1:
                                    rem_sec = short_block_until - now_entry
                                    if now_entry - getattr(self, '_last_adverse_block_log', {}).get('short', 0.0) >= 30.0:
                                        self._last_adverse_block_log['short'] = now_entry
                                        logger.info(
                                            f"⏳ [ADVERSE-EXIT Guard] Повторный вход в SHORT по {self.ticker} временно заблокирован "
                                            f"(осталось {rem_sec:.0f} с из 120 с после защитного выхода)."
                                        )
                                elif getattr(self, '_short_disabled', False):
                                    now_cb_warn = time_module.time()
                                    warn_bar = curr_bar_key or str(int(now_cb_warn // 1800))
                                    if (
                                        getattr(self, '_last_short_disabled_warn_bar_key', None) != warn_bar
                                        and (now_cb_warn - getattr(self, '_last_short_disabled_warn', 0.0)) >= 1800.0
                                    ):
                                        logger.warning(
                                            f"⛔ [Circuit Breaker] Открытие шорта по {self.ticker} заблокировано (получено 3 REJECTED ранее). "
                                            f"Сигнал SELL пропущен (разрешено только закрытие позиций)."
                                        )
                                        self._last_short_disabled_warn = now_cb_warn
                                        self._last_short_disabled_warn_bar_key = warn_bar
                                elif self.daily_loss_exceeded:
                                    warn_key = f"{self.daily_loss_date}_{self.daily_loss_limit}_short"
                                    if getattr(self, '_loss_limit_warned_key', None) != warn_key:
                                        logger.warning(
                                            f"⛔ [RISK] Достигнут суточный лимит потерь (исчерпано: {abs(self.daily_realized_pl):.2f} ₽ / лимит: {self.daily_loss_limit:.2f} ₽). Открытие шорта заблокировано до 03:45 UTC."
                                        )
                                        self._loss_limit_warned_key = warn_key
                                elif self.has_pending_sell_orders():
                                    logger.debug("⏳ Лимитная заявка на вход в SHORT уже выставлена на бирже, ожидаем исполнения...")
                                elif self.can_open_new_position(is_short=True):
                                    entry_reason_val = signal_kind or 'indicator'
                                    entry_sources_val = list(signal_sources)
                                    self._last_entry_reason = entry_reason_val
                                    self._last_entry_sources = list(entry_sources_val)
                                    self._next_order_context = {
                                        'reason': entry_reason_val,
                                        'sources': list(entry_sources_val),
                                    }
                                    try:
                                        opened_short = self.open_short(
                                            self.max_position_percent,
                                            explicit_quantity=deferred_explicit_qty,
                                            passive_entry=is_passive_topup,
                                        )
                                    finally:
                                        self._next_order_context = None
                                    if opened_short:
                                        now_open = time_module.time()
                                        self.bias_entry_used = True
                                        self.last_signal = 'SELL'
                                        self._last_signal_trade_ts = now_open
                                        if not is_partial_topup or not getattr(self, '_peak_position_price', None):
                                            self._peak_position_price = curr_p
                                        self._adverse_exit_bar_key = None
                                        self._adverse_exit_locked_side = None
                                        self._last_adverse_exit_ts = 0.0
                                        self._post_adverse_bias_pending = False
                                        cur_def = getattr(self, 'deferred_order', None)
                                        if cur_def and str(cur_def.get('side')).lower() == 'sell':
                                            if is_deferred_execution or cur_def.get('reason') != 'PASSIVE_ACCUMULATION':
                                                self.deferred_order = None
                                        emit_trading_event(
                                            bot_id=getattr(self, 'bot_id', self.ticker),
                                            user_id=getattr(self, 'user_id', None),
                                            category="trades",
                                            severity="info",
                                            title=f"🔻 {getattr(self, 'name', self.ticker)}: {'Заявка вдогонку SELL (Шорт)' if is_deferred_execution else 'Сигнал SELL (Шорт)'}",
                                            message=f"{'Повторно выставлена заявка вдогонку' if is_deferred_execution else 'Подтверждён сигнал'} на вход в SHORT по стратегиям: {', '.join(self.strategies)}. Цена ~{curr_p:.4f} ₽.",
                                            ticker=self.ticker,
                                            bot_name=getattr(self, 'name', self.ticker),
                                            broker=getattr(self, 'broker_name', 'БКС'),
                                            details={"signal": "SELL", "strategies": self.strategies, "price": curr_p, "isDeferred": is_deferred_execution}
                                        )
                                    elif is_deferred_execution and getattr(self, 'deferred_order', None):
                                        now_fail = time_module.time()
                                        def_r = str(self.deferred_order.get('reason') or '')
                                        in_clr_cd = now_fail < float(getattr(self, '_clearing_cooldown_until_ts', 0.0) or 0.0)
                                        self._order_retry_cooldown_until = max(
                                            float(getattr(self, '_order_retry_cooldown_until', 0.0) or 0.0),
                                            now_fail + 3.0,
                                        )
                                        if not in_clr_cd and def_r not in ('SESSION_CLOSED', 'CLEARING_DEFERRED_EXIT', 'SIGNAL_OUTSIDE_SESSION'):
                                            new_chases = int(self.deferred_order.get('chases_count', 0) or 0) + 1
                                            self.deferred_order['chases_count'] = new_chases
                                else:
                                    if is_deferred_execution and getattr(self, 'deferred_order', None):
                                        now_block = time_module.time()
                                        self._order_retry_cooldown_until = max(
                                            float(getattr(self, '_order_retry_cooldown_until', 0.0) or 0.0),
                                            now_block + 10.0,
                                        )

                self.save_state()
                base_sleep = pending_bar_close_sleep if pending_bar_close_sleep is not None else 5.0
                if not getattr(self, 'backtest_mode', False):
                    if self.has_pending_orders():
                        return min(base_sleep, 0.5)
                    def_ord_sleep = getattr(self, 'deferred_order', None)
                    conn_sleep = getattr(self, '_connection_state', None) or {}
                    def_paused_freeze = bool(
                        def_ord_sleep
                        and not bool(def_ord_sleep.get('is_closing', False))
                        and (conn_sleep.get('position_frozen') or conn_sleep.get('recovery_mode'))
                    )
                    if (
                        def_ord_sleep
                        and not def_paused_freeze
                        and market_open
                        and time_module.time() >= float(getattr(self, '_order_retry_cooldown_until', 0.0) or 0.0)
                    ):
                        return min(base_sleep, 1.0)
                return base_sleep
        return 5.0
