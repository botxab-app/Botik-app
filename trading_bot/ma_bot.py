# trading_bot/ma_bot.py
# Основной бот на основе скользящих средних (MA), MACD и RSI

import os
import sys
import json
import time as time_module
import threading
from typing import Dict, Optional, List, Any, Tuple, Callable
from datetime import datetime, time, timedelta, timezone
import uuid

try:
    from .common import logger, emit_trading_event
    from .base_bot import BCSBaseBot
    from .strategies import SignalCombiner, DivergenceTrackerPrice
    from .utils import is_empty_candle, check_ticker_exists, suggest_similar_tickers, is_market_open
    from .candle_store import (
        CandleStore,
        candle_key,
        calculate_sma as store_calculate_sma,
        calculate_sma_series as store_calculate_sma_series,
        calculate_macd_indicator,
        calculate_rsi_indicator,
        valid_indicator_candles
    )
except ImportError:
    from common import logger, emit_trading_event
    from base_bot import BCSBaseBot
    from strategies import SignalCombiner, DivergenceTrackerPrice
    from utils import is_empty_candle, check_ticker_exists, suggest_similar_tickers, is_market_open
    from candle_store import (
        CandleStore,
        candle_key,
        calculate_sma as store_calculate_sma,
        calculate_sma_series as store_calculate_sma_series,
        calculate_macd_indicator,
        calculate_rsi_indicator,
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
                 open_test_position: bool = False,
                 strategies: Optional[List[str]] = None,
                 signal_combine_mode: str = 'any',
                 strategy_weights: Optional[Dict[str, float]] = None,
                 ma_strategy: str = "cross", 
                 divergence_percent: float = 0.5,
                 divergence_entry_distance: float = 0.01,
                 use_ma: bool = True,
                 use_macd: bool = False,
                 use_macd_hist: bool = False,
                 macd_fast: int = 12, macd_slow: int = 26, macd_signal: int = 9,
                 hist_bars_threshold: int = 3,
                 adverse_exit_percent: float = 0.7,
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
        self.strategy_weights = {k: float(v) for k, v in (strategy_weights or {}).items()}
        self.signal_combiner = SignalCombiner(mode=signal_combine_mode, weights=self.strategy_weights)

        self.ma_strategy = ma_strategy.lower()
        self.divergence_percent = divergence_percent
        self.divergence_entry_distance = divergence_entry_distance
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

        self.use_rsi = use_rsi
        self.rsi_period = rsi_period
        self.rsi_overbought = rsi_overbought
        self.rsi_oversold = rsi_oversold

        self.store = CandleStore(max_candles=max(1000, self.slow_period * 10))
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
        self._adverse_exit_block_until: Dict[str, float] = {'long': 0.0, 'short': 0.0}
        self._last_adverse_block_log: Dict[str, float] = {'long': 0.0, 'short': 0.0}
        self.pending_signal = None
        self._latched_macd_signal: Optional[str] = None
        self._state_lock = threading.Lock()

        if self.ticker:
            try:
                info = self.get_instrument_info(self.ticker)
                if info:
                    logger.info(
                        f"📋 [Multik] Параметры инструмента {self.ticker} (TQBR): "
                        f"размер лота = {self.lot_size}, шаг цены = {self.price_step}, шкала = {self.price_scale}, "
                        f"код расчетов = {getattr(self, 'settle_code', 'T1')}"
                    )
            except Exception as e:
                logger.debug(f"[Multik] Ошибка загрузки параметров {self.ticker}: {e}")

        # Первичная синхронизация баланса и открытых позиций счета брокера при старте
        try:
            self.update_balance()
            self.sync_positions(force_rest=True)
            if self.available_cash is not None:
                logger.info(
                    f"💰 [Multik] Баланс счета ({getattr(self, 'account_id', '') or 'основной'}): "
                    f"доступно {self.available_cash:,.2f} ₽"
                )
            scale = getattr(self, 'price_scale', 4) or 4
            if self.position_open and self.current_quantity > 0:
                logger.info(
                    f"📦 [Multik] Синхронизирована открытая позиция LONG по {self.ticker}: "
                    f"{self.current_quantity:.0f} шт. (средняя: {self.average_price:.{scale}f} ₽)"
                )
            elif self.short_position_open and self.short_quantity > 0:
                logger.info(
                    f"📦 [Multik] Синхронизирована открытая позиция SHORT по {self.ticker}: "
                    f"-{self.short_quantity:.0f} шт. (средняя: {self.short_average_price:.{scale}f} ₽)"
                )
        except Exception as e:
            logger.debug(f"[Multik] Ошибка первичной синхронизации портфеля: {e}")

        self._load_saved_deferred_order()
        self._load_historical_candles()
        self.update_indicators()
        self.save_state()

    def _load_saved_deferred_order(self) -> None:
        """Восстанавливает отложенную заявку вдогонку из state.json после перезапуска процесса."""
        workdir_state = os.path.join(self.workdir, "state.json")
        if not os.path.exists(workdir_state):
            return
        try:
            with open(workdir_state, "r", encoding="utf-8") as f:
                data = json.load(f)
            m_state = data.get("multik_state") or {}
            saved_def = m_state.get("deferred_order")
            if isinstance(saved_def, dict) and saved_def.get("side"):
                created_at = float(saved_def.get("created_at") or 0.0)
                now = time_module.time()
                # Восстанавливаем только если заявке не более 18 часов
                if created_at > 0 and (now - created_at) <= 64800.0:
                    self.deferred_order = saved_def
                    self._last_chase_count = int(saved_def.get("chases_count") or 0)
                    logger.info(
                        f"📌 [Multik] Восстановлена отложенная заявка вдогонку из state.json: "
                        f"{saved_def.get('side', '').upper()} (причина: {saved_def.get('reason')}, "
                        f"цена сигнала: {saved_def.get('signal_price')})"
                    )
        except Exception as e:
            logger.debug(f"[Multik] Ошибка чтения deferred_order из state.json: {e}")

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
            realized_pnl_pct = self.get_realized_pnl_pct() if hasattr(self, "get_realized_pnl_pct") else 0.0
            eff_capital = self.get_effective_capital() if hasattr(self, "get_effective_capital") else round(invested, 2)
            state_data = {
                "bot_id": self.bot_id,
                "bot_type": "multik",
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
                "price_source": "alor_ws" if (getattr(self, "broker_id", "bcs") == "alor" and getattr(self.candle_subscriber, "is_connected", False)) else ("tbank_ws" if (getattr(self, "broker_id", "bcs") in ("tinkoff", "tbank") and getattr(self.candle_subscriber, "is_connected", False)) else ("bcs_ws" if getattr(self, "broker_id", "bcs") == "bcs" else "unified_adapter")),
                "broker": getattr(self, "broker_id", "bcs"),
                "broker_name": getattr(self, "broker_name", "БКС Мир Инвестиций"),
                "bcs_ws_connected": bool(
                    (getattr(self, "broker_id", "bcs") == "bcs" and self.ws_connected) or
                    (getattr(self, "broker_id", "bcs") == "alor" and hasattr(self, 'candle_subscriber') and self.candle_subscriber and getattr(self.candle_subscriber, 'is_connected', False)) or
                    (getattr(self, "broker_id", "bcs") in ("tinkoff", "tbank") and hasattr(self, 'candle_subscriber') and self.candle_subscriber and getattr(self.candle_subscriber, 'is_connected', False)) or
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
                    "position_side": "long" if self.position_open else ("short" if self.short_position_open else "flat"),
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
                    "deferred_order": getattr(self, "deferred_order", None)
                }
            }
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

    def _load_historical_candles(self) -> bool:
        # Для прогрева EMA (MACD) и точного совпадения с графиком брокера
        # запрашиваем оптимальный объем (250-350 свечей), чтобы гарантированно
        # охватывать актуальную сессию и не упираться в лимиты пагинации API (500)
        slow_ref = max(self.slow_period, getattr(self, 'macd_slow', 26))
        required_candles = max(200, min(350, slow_ref * 10))
        candles_data = self.get_candles(self.ticker, self.interval_minutes, required_candles)
        if candles_data:
            self.store.bulk_load(candles_data)
            self.candles = self.store.valid_candles()
            stats = self.store.stats()
            if self.candles:
                self.cached_price = float(self.candles[-1].get('close', 0.0))
                logger.info(
                    f"[Multik] Загружено {stats['valid']} валидных свечей ({self.candle_timeframe}, "
                    f"всего={stats['total']}, отфильтровано={stats['filtered_out']}): "
                    f"{self.candles[0].get('time')} -> {self.candles[-1].get('time')}, "
                    f"стартовая цена C={self.cached_price}"
                )
                try:
                    cur_p = self.get_current_price(force_update=True)
                    if cur_p and cur_p > 0:
                        self._update_live_candle(cur_p)
                except Exception:
                    pass
            return bool(self.candles)
        return False

    def _get_current_bucket_time(self) -> str:
        """Определяет округленное начало текущего интервала таймфрейма в UTC ISO формате."""
        now = datetime.now(timezone.utc)
        mins = max(1, self.interval_minutes)
        if mins >= 1440:
            bucket = now.replace(hour=0, minute=0, second=0, microsecond=0)
        elif mins >= 60:
            bucket_hours = mins // 60
            h = (now.hour // bucket_hours) * bucket_hours
            bucket = now.replace(hour=h, minute=0, second=0, microsecond=0)
        else:
            m = (now.minute // mins) * mins
            bucket = now.replace(minute=m, second=0, microsecond=0)
        return bucket.strftime("%Y-%m-%dT%H:%M:%SZ")

    def is_market_open(self, target_dt: Optional[datetime] = None) -> bool:
        """
        Динамическая проверка доступности торгов по расписанию брокера / MOEX ISS.
        Не блокирует выходные дни (суббота/воскресенье), если биржа или брокер проводят торги.
        """
        if target_dt is None and hasattr(self, "is_trading_available"):
            avail, _ = self.is_trading_available(self.ticker)
            return bool(avail)
        return is_market_open(target_dt, ticker=self.ticker, adapter=getattr(self, "adapter", None))

    def _update_live_candle(self, curr_p: float) -> None:
        """
        Обновляет текущую формирующуюся свечу либо открывает новую при переходе границы интервала.
        Гарантирует строгое совпадение индикаторов с графиком брокера в реальном времени.
        """
        if not curr_p or curr_p <= 0:
            return

        last_c = self.store.last_candle()
        if last_c is not None:
            ref_close = float(last_c.get('close', 0.0) or 0.0)
            if ref_close > 0 and abs(curr_p - ref_close) / ref_close > 0.15:
                logger.debug(
                    f"⚠️ [Multik] Отфильтрован аномальный тик {curr_p:.4f} ₽ по {self.ticker} "
                    f"(отклонение >15% от последней свечи {ref_close:.4f} ₽)"
                )
                return

        self.cached_price = curr_p

        # Если торговая сессия закрыта (ночь, клиринг, нерабочий день), не генерируем искусственные бары в будущее!
        if not self.is_market_open():
            self.candles = self.store.valid_candles()
            self.update_indicators()
            return

        bucket_time = self._get_current_bucket_time()
        bucket_key = candle_key({'time': bucket_time})

        if last_c is not None:
            last_key = candle_key(last_c)
            if last_key == bucket_key:
                c_dict = dict(last_c)
                c_dict['close'] = curr_p
                c_dict['high'] = max(float(c_dict.get('high', curr_p)), curr_p)
                c_dict['low'] = min(float(c_dict.get('low', curr_p)), curr_p)
                vol = int(c_dict.get('volume', 0) or 0)
                c_dict['volume'] = max(1, vol)
                self.store.upsert(c_dict)
            elif last_key < bucket_key:
                # Наступил новый период — закрываем предыдущий(ие) и открываем новый бар.
                try:
                    last_dt = datetime.fromisoformat(last_key.replace("Z", "+00:00"))
                    bucket_dt = datetime.fromisoformat(bucket_key.replace("Z", "+00:00"))
                    step = timedelta(minutes=max(1, self.interval_minutes))
                    curr_dt = last_dt + step
                    last_close = float(last_c.get('close', curr_p))
                    prev_c = last_close
                    # Мостим только короткий пропуск (до 2 интервалов), чтобы не генерировать
                    # длинные фиктивные цепочки плоских баров, искажающие индикаторы
                    gap_bars_count = int((bucket_dt - last_dt) / step)
                    if gap_bars_count <= 2:
                        while curr_dt < bucket_dt:
                            if self.is_market_open(curr_dt):
                                inter_time = curr_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
                                self.store.upsert({
                                    'time': inter_time,
                                    'open': prev_c,
                                    'high': max(prev_c, curr_p),
                                    'low': min(prev_c, curr_p),
                                    'close': curr_p,
                                    'volume': 1
                                })
                                prev_c = curr_p
                            curr_dt += step
                except Exception as e:
                    logger.debug(f"[Multik] Ошибка заполнения пропущенных баров: {e}")

                new_c = {
                    'time': bucket_time,
                    'open': curr_p,
                    'high': curr_p,
                    'low': curr_p,
                    'close': curr_p,
                    'volume': 1
                }
                self.store.upsert(new_c)
            else:
                c_dict = dict(last_c)
                c_dict['close'] = curr_p
                vol = int(c_dict.get('volume', 0) or 0)
                c_dict['volume'] = max(1, vol)
                self.store.upsert(c_dict)
        else:
            new_c = {
                'time': bucket_time,
                'open': curr_p,
                'high': curr_p,
                'low': curr_p,
                'close': curr_p,
                'volume': 1
            }
            self.store.upsert(new_c)

        self.candles = self.store.valid_candles()

    def _on_candle_received(self, candle) -> None:
        """Callback для обновления свечей в реальном времени из WebSocket."""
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

            # Потокобезопасный upsert с дедупликацией по ключу времени
            changed = self.store.upsert({
                'time': c_time_str,
                'open': c_open,
                'high': c_high,
                'low': c_low,
                'close': c_close,
                'volume': c_vol
            })

            # Если данные не изменились, пропускаем повторный расчёт
            if not changed:
                return

            self.candles = self.store.valid_candles()
            self.cached_price = c_close
            self.update_indicators()
            self.save_state()
        except Exception as e:
            logger.debug(f"[Multik] Ошибка обработки live-свечи: {e}")

    def _on_price_update(self, price: float) -> None:
        """Callback для обновления последней котировки сделки."""
        try:
            super()._on_price_update(price)
            if price and price > 0:
                old_p = self.cached_price
                self.cached_price = price
                # Обновляем формирующуюся свечу последней котировкой сделки
                self._update_live_candle(price)
                self.update_indicators()
                if old_p != price:
                    self.save_state()
        except Exception as e:
            logger.debug(f"[Multik] Ошибка обработки цены: {e}")

    def calculate_sma(self, candles: List[Dict], period: int) -> Optional[float]:
        return store_calculate_sma(candles, period)

    def calculate_sma_series(self, candles: List[Dict], period: int) -> List[Optional[float]]:
        return store_calculate_sma_series(candles, period)

    def calculate_macd_optimized(self, candles: List[Dict], fast: int = 12, slow: int = 26, signal: int = 9) -> Dict[str, Optional[float]]:
        return calculate_macd_indicator(candles, fast, slow, signal)

    def calculate_rsi_wilders(self, candles: List[Dict], period: int = 14) -> Optional[float]:
        return calculate_rsi_indicator(candles, period)

    def update_indicators(self) -> None:
        valid = self.store.valid_candles() if hasattr(self, 'store') else self.candles
        if not valid or len(valid) < max(self.slow_period, 2):
            return
        self.candles = valid
        self.prev_fast_ma = self.fast_ma
        self.prev_slow_ma = self.slow_ma
        self.prev_macd_line = self.macd_line
        self.prev_signal_line = self.signal_line
        self.prev_rsi_value = self.rsi_value

        try:
            if getattr(self, 'use_ma', True):
                self.fast_ma = self.calculate_sma(valid, self.fast_period)
                self.slow_ma = self.calculate_sma(valid, self.slow_period)
            else:
                self.fast_ma = None
                self.slow_ma = None

            if self.use_macd or getattr(self, 'use_macd_hist', False):
                macd_data = self.calculate_macd_optimized(valid, self.macd_fast, self.macd_slow, self.macd_signal)
                new_macd = macd_data['macd_line']
                new_sig = macd_data['signal_line']
                # Фиксация момента пересечения (latch), чтобы тики в фоновом потоке не затерли сигнал до опроса основным циклом
                if self.macd_line is not None and self.signal_line is not None and new_macd is not None and new_sig is not None:
                    if self.macd_line <= self.signal_line and new_macd > new_sig:
                        self._latched_macd_signal = 'BUY'
                    elif self.macd_line >= self.signal_line and new_macd < new_sig:
                        self._latched_macd_signal = 'SELL'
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
        except Exception as e:
            logger.error(f"Indicators update error: {e}")

    def get_ma_spread(self) -> Optional[float]:
        if self.fast_ma is None or self.slow_ma is None:
            return None
        return self.fast_ma - self.slow_ma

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
        if getattr(self, '_latched_macd_signal', None):
            sig = self._latched_macd_signal
            self._latched_macd_signal = None
            return sig
        if self.prev_macd_line is None or self.prev_signal_line is None or self.macd_line is None or self.signal_line is None:
            return None
        if self.prev_macd_line <= self.prev_signal_line and self.macd_line > self.signal_line:
            return 'BUY'
        if self.prev_macd_line >= self.prev_signal_line and self.macd_line < self.signal_line:
            return 'SELL'
        return None

    def check_signal_macd_hist(self) -> Optional[str]:
        """
        Сигнал разворота импульса по гистограмме MACD:
        - BUY: гистограмма ниже 0 и растет threshold баров подряд (затухание давления медведей)
               либо пересекает нулевой уровень снизу вверх.
        - SELL: гистограмма выше 0 и снижается threshold баров подряд (затухание давления быков)
               либо пересекает нулевой уровень сверху вниз.
        """
        if not hasattr(self, 'hist_history') or not self.hist_history:
            return None
        threshold = max(1, getattr(self, 'hist_bars_threshold', 3))
        if len(self.hist_history) < threshold + 1:
            return None

        recent = self.hist_history[-(threshold + 1):]
        curr = recent[-1]
        prev = recent[-2]

        is_rising = all(recent[i] > recent[i - 1] for i in range(1, len(recent)))
        is_falling = all(recent[i] < recent[i - 1] for i in range(1, len(recent)))

        # Переход через ноль
        if prev <= 0 and curr > 0:
            return 'BUY'
        if prev >= 0 and curr < 0:
            return 'SELL'

        # Разворот в отрицательной зоне (затухание снижения)
        if is_rising and curr < 0:
            return 'BUY'

        # Разворот в положительной зоне (затухание роста)
        if is_falling and curr > 0:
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
            elif strategy in ('ma_divergence_v2_price', 'ma_divergence'):
                sig = self.check_signal_divergence_v2_price()
            elif strategy == 'macd':
                sig = self.check_signal_macd()
            elif strategy == 'macd_hist':
                sig = self.check_signal_macd_hist()
            elif strategy == 'rsi':
                sig = self.check_signal_rsi()
            if sig:
                signals[strategy] = sig
        self._last_signals = dict(signals)
        return signals

    def check_signal(self) -> Optional[str]:
        signals = self.get_all_signals()
        return self.signal_combiner.combine(signals)

    def get_trend_state_signal(self) -> Optional[str]:
        """
        Оценивает текущую фазу (состояние) тренда по активным индикаторам (в отличие от одномоментного пересечения).
        Используется для проверки актуальности отложенной заявки («вдогонку») на открытии новой сессии
        или при перестановке лимитной заявки, когда сам бар пересечения уже позади.
        """
        state_signals: Dict[str, Optional[str]] = {}
        for strategy in self.strategies:
            st_sig = None
            if strategy == 'ma_cross':
                if self.fast_ma is not None and self.slow_ma is not None:
                    if self.fast_ma > self.slow_ma:
                        st_sig = 'BUY'
                    elif self.fast_ma < self.slow_ma:
                        st_sig = 'SELL'
            elif strategy in ('ma_divergence_v2_price', 'ma_divergence'):
                if self.fast_ma is not None and self.slow_ma is not None:
                    # Для конвергенции: если быстрая выше медленной и сходится — ожидание SELL, иначе BUY
                    st_sig = 'SELL' if self.fast_ma > self.slow_ma else 'BUY'
            elif strategy == 'macd':
                if self.macd_line is not None and self.signal_line is not None:
                    if self.macd_line > self.signal_line:
                        st_sig = 'BUY'
                    elif self.macd_line < self.signal_line:
                        st_sig = 'SELL'
            elif strategy == 'macd_hist':
                # Для гистограммы MACD тренд на SELL сохраняется, пока гистограмма отрицательна (< 0),
                # либо линии MACD находятся в медвежьем положении (macd_line < signal_line), либо гистограмма падает
                if self.histogram is not None:
                    is_falling = len(self.hist_history) >= 2 and self.hist_history[-1] < self.hist_history[-2]
                    is_rising = len(self.hist_history) >= 2 and self.hist_history[-1] > self.hist_history[-2]
                    macd_bearish = (self.macd_line is not None and self.signal_line is not None and self.macd_line < self.signal_line)
                    macd_bullish = (self.macd_line is not None and self.signal_line is not None and self.macd_line > self.signal_line)
                    if self.histogram < 0 or is_falling or macd_bearish:
                        if not (self.histogram > 0 and is_rising and macd_bullish):
                            st_sig = 'SELL' if (self.histogram < 0 or is_falling or macd_bearish) and not (is_rising and self.histogram > 0) else None
                    if st_sig is None and (self.histogram > 0 or is_rising or macd_bullish):
                        st_sig = 'BUY'
            elif strategy == 'rsi':
                if self.rsi_value is not None:
                    if self.rsi_value <= min(50, self.rsi_oversold + 12):
                        st_sig = 'BUY'
                    elif self.rsi_value >= max(50, self.rsi_overbought - 12):
                        st_sig = 'SELL'
            if st_sig:
                state_signals[strategy] = st_sig
        return self.signal_combiner.combine(state_signals)

    def is_deferred_signal_still_valid(self, deferred: Dict[str, Any], curr_p: float) -> Tuple[bool, str]:
        """
        Проверяет, можно ли подавать отложенную заявку вдогонку:
        1. Срок давности сигнала не превышает 18 часов (одна смена торговых суток).
        2. Количество перестановок (chases_count) не превысило 5.
        3. Цена не ушла слишком далеко без нас (не более 3.5% проскальзывания по тренду)
           и не пробила порог слома против сигнала (adverse_exit_percent * 1.5).
        4. Текущее состояние индикаторов не развернулось в противоположную сторону.
        """
        if not deferred or not curr_p or curr_p <= 0:
            return False, "Некорректные данные отложенной заявки"

        now = time_module.time()
        created_at = float(deferred.get("created_at") or now)
        if (now - created_at) > 64800.0:
            return False, "Истек срок ожидания отложенной заявки (>18 ч)"

        chases = int(deferred.get("chases_count") or 0)
        if chases > 5:
            return False, f"Превышен лимит попыток перестановки ({chases}/5)"

        side = str(deferred.get("side") or "buy").lower()
        target_sig = "BUY" if side in ("buy", "long", "1") else "SELL"
        is_closing = bool(deferred.get("is_closing", False))

        # Если это заявка на закрытие уже открытой позиции — закрывать нужно в любом случае
        if is_closing:
            if target_sig == "SELL" and self.position_open:
                return True, "Дозакрытие открытой позиции LONG"
            if target_sig == "BUY" and self.short_position_open:
                return True, "Дозакрытие открытой позиции SHORT"
            return False, "Позиция уже закрыта"

        sig_price = float(deferred.get("signal_price") or 0.0)
        if sig_price > 0:
            max_adverse_pct = max(1.0, float(getattr(self, "adverse_exit_percent", 1.0)) * 1.5)
            max_runaway_pct = 3.5
            if target_sig == "BUY":
                # Если цена улетела вверх более чем на 3.5% без нас — догонять поздно
                runaway_pct = ((curr_p - sig_price) / sig_price) * 100.0
                adverse_pct = ((sig_price - curr_p) / sig_price) * 100.0
            else:
                # Для SELL (шорт): если цена упала более чем на 3.5% без нас — догонять поздно;
                # если цена чуть выше вчерашней (в пределах max_adverse_pct) — это даже более выгодная цена для входа в шорт
                runaway_pct = ((sig_price - curr_p) / sig_price) * 100.0
                adverse_pct = ((curr_p - sig_price) / sig_price) * 100.0

            if runaway_pct > max_runaway_pct:
                return False, f"Цена ушла по тренду без нас на {runaway_pct:.2f}% (лимит вдогонку {max_runaway_pct:.1f}%)"
            if adverse_pct > max_adverse_pct:
                return False, f"Цена пошла против сигнала на {adverse_pct:.2f}% (порог отмены {max_adverse_pct:.2f}%)"

        trend_state = self.get_trend_state_signal()
        if trend_state and trend_state != target_sig:
            return False, f"Индикаторы развернулись в {trend_state} (ожидался {target_sig})"

        scale = getattr(self, "price_scale", 4) or 4
        reason_code = deferred.get("reason", "DEFERRED")
        return True, f"причина={reason_code}, цена сигнала={sig_price:.{scale}f} ₽ -> текущая={curr_p:.{scale}f} ₽, попытка={chases + 1}/5"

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

    def calculate_quantity(self, price: float, size_percent: float) -> int:
        if price <= 0:
            return 0
        cash = self.get_available_cash()
        target_value = cash * (min(100.0, float(size_percent)) / 100.0)
        lots = int(target_value // (self.lot_size * price))
        return max(1, lots) * self.lot_size

    def open_long(self, percent: float, limit_price: Optional[float] = None) -> bool:
        if self.has_pending_buy_orders():
            return False
        self.cancel_orders_by_side('sell')
        if self.order_type == "limit":
            p = self.get_execution_limit_price('buy', explicit_limit_price=limit_price)
        else:
            raw_p = limit_price or self.get_current_price()
            p = self.adjust_price_to_step(raw_p, side='buy') if (raw_p and raw_p > 0) else None
        if not p or p <= 0:
            return False

        # Контроль баланса перед выставлением ордера
        min_required_cash = self.lot_size * p
        cash = self.get_available_cash()
        now = time_module.time()
        if cash is not None and cash < min_required_cash:
            self._order_retry_cooldown_until = max(getattr(self, '_order_retry_cooldown_until', 0.0), now + 30.0)
            scale = getattr(self, 'price_scale', 2) or 2
            logger.warning(
                f"⚠️ [Multik] Недостаточно средств для открытия LONG ({self.ticker}): "
                f"доступно {cash:,.2f} ₽, требуется минимум {min_required_cash:,.2f} ₽ (1 лот = {self.lot_size} шт. по {p:.{scale}f} ₽)."
            )
            if now - getattr(self, '_last_insufficient_cash_notif', 0.0) > 1800.0:
                self._last_insufficient_cash_notif = now
                emit_trading_event(
                    bot_id=getattr(self, 'bot_id', self.ticker),
                    category="risk_alerts",
                    severity="warn",
                    title=f"⚠️ {getattr(self, 'name', self.ticker)}: Недостаточно средств",
                    message=f"Для открытия позиции LONG требуется минимум {min_required_cash:,.2f} ₽ (1 лот), на счёте доступно {cash:,.2f} ₽. Вход отложен до пополнения баланса.",
                    ticker=self.ticker,
                    bot_name=getattr(self, 'name', self.ticker),
                    broker=getattr(self, 'broker_name', 'БКС'),
                    details={"availableRub": cash, "requiredRub": min_required_cash, "operation": "open_long"}
                )
            return False
        else:
            self._last_insufficient_cash_notif = 0.0

        qty = self.calculate_quantity(p, percent)
        if qty <= 0:
            return False
        scale = getattr(self, 'price_scale', 2) or 2
        logger.info(f"🔺 [Multik] Выставление заявки LONG: {qty} шт. по цене {p:.{scale}f} ₽ ({percent}%)")
        success = self.execute_trade('buy', qty, is_short=False, limit_price=p)
        if success:
            # Позиция фиксируется строго при подтверждении исполнения (FILLED) через sync_positions
            self.save_state()
            return True
        return False

    def open_short(self, percent: float, limit_price: Optional[float] = None) -> bool:
        if getattr(self, '_short_disabled', False):
            return False
        if self.has_pending_sell_orders():
            return False
        self.cancel_orders_by_side('buy')
        if self.order_type == "limit":
            p = self.get_execution_limit_price('sell', explicit_limit_price=limit_price)
        else:
            raw_p = limit_price or self.get_current_price()
            p = self.adjust_price_to_step(raw_p, side='sell') if (raw_p and raw_p > 0) else None
        if not p or p <= 0:
            return False

        # Контроль баланса/обеспечения перед выставлением ордера
        min_required_cash = self.lot_size * p
        cash = self.get_available_cash()
        now = time_module.time()
        if cash is not None and cash < min_required_cash:
            self._order_retry_cooldown_until = max(getattr(self, '_order_retry_cooldown_until', 0.0), now + 30.0)
            scale = getattr(self, 'price_scale', 2) or 2
            logger.warning(
                f"⚠️ [Multik] Недостаточно средств для открытия SHORT ({self.ticker}): "
                f"доступно {cash:,.2f} ₽, требуется минимум {min_required_cash:,.2f} ₽ (1 лот = {self.lot_size} шт. по {p:.{scale}f} ₽)."
            )
            if now - getattr(self, '_last_insufficient_cash_notif', 0.0) > 1800.0:
                self._last_insufficient_cash_notif = now
                emit_trading_event(
                    bot_id=getattr(self, 'bot_id', self.ticker),
                    category="risk_alerts",
                    severity="warn",
                    title=f"⚠️ {getattr(self, 'name', self.ticker)}: Недостаточно средств",
                    message=f"Для открытия позиции SHORT требуется минимум {min_required_cash:,.2f} ₽ (1 лот), на счёте доступно {cash:,.2f} ₽. Вход отложен до пополнения баланса.",
                    ticker=self.ticker,
                    bot_name=getattr(self, 'name', self.ticker),
                    broker=getattr(self, 'broker_name', 'БКС'),
                    details={"availableRub": cash, "requiredRub": min_required_cash, "operation": "open_short"}
                )
            return False
        else:
            self._last_insufficient_cash_notif = 0.0

        qty = self.calculate_quantity(p, percent)
        if qty <= 0:
            return False
        scale = getattr(self, 'price_scale', 2) or 2
        logger.info(f"🔻 [Multik] Выставление заявки SHORT: {qty} шт. по цене {p:.{scale}f} ₽ ({percent}%)")
        success = self.execute_trade('sell', qty, is_short=True, limit_price=p)
        if success:
            # Позиция фиксируется строго при подтверждении исполнения (FILLED) через sync_positions
            self.save_state()
            return True
        return False

    def _check_and_handle_connection(self) -> bool:
        """
        Проверка доступности торговых сервисов для робота Multik.
        Multik использует поток рыночных данных (Market Data WS/REST) и REST-эндпоинты БКС.
        Не блокирует работу робота при отсутствии неиспользуемых WebSocket-потоков портфеля.
        """
        if not self.ensure_valid_token():
            if not self._connection_state.get('recovery_mode', False):
                self._enter_recovery_mode("Ошибка авторизации токена БКС")
                emit_trading_event(
                    bot_id=getattr(self, 'bot_id', self.ticker),
                    category="broker",
                    severity="error",
                    title=f"⚠️ {getattr(self, 'name', self.ticker)}: Ошибка токена БКС",
                    message="Не удалось подтвердить авторизацию токена брокера. Проверьте актуальность токена в профиле.",
                    ticker=self.ticker,
                    bot_name=getattr(self, 'name', self.ticker),
                    broker=getattr(self, 'broker_name', 'БКС')
                )
            return False

        if self._connection_state.get('recovery_mode', False):
            self._exit_recovery_mode()

        return True

    def run(self):
        logger.info(f"🚀 Запуск стратегии Multik для {self.ticker} через {getattr(self, 'broker_name', 'БКС')}")
        logger.info(f"   Таймфрейм: {self.candle_timeframe}, стратегии: {self.strategies}, режим: {self.trade_mode}")
        if self.use_candle_subscription and getattr(self, "broker_id", "bcs") in ("bcs", "tinkoff", "tbank", "alor", "finam"):
            self.start_candle_subscription(
                [{"ticker": self.ticker, "classCode": self.class_code}], 
                time_frame=self.candle_timeframe,
                callback=self._on_candle_received
            )

        while self.is_active:
            try:
                # Проверка готовности торгового шлюза брокера
                connection_ready = True
                if getattr(self, "broker_id", "bcs") == "bcs":
                    connection_ready = self._check_and_handle_connection()

                # Котировка, формирование live-бара и индикаторы обновляются ВСЕГДА
                curr_p = self.get_current_price(force_update=False) or self._get_price_safe(max_age=5)
                if curr_p:
                    self._update_live_candle(curr_p)

                self.update_indicators()

                # Двухфазная сверка статусов активных заявок по REST (защита от потери WS-событий)
                self.reconcile_active_orders()

                # Автоматический сброс суточного лимита потерь при наступлении новой сессии (03:45 UTC)
                self.check_daily_loss_limit()

                # Периодическая сверка открытой позиции и баланса с портфелем брокера (раз в 30 сек),
                # чтобы робот всегда видел фактическую позицию (T365) даже при тихом режиме WS или ручных сделках
                now_loop = time_module.time()
                if connection_ready and not self.has_pending_orders() and (now_loop - getattr(self, '_last_periodic_portfolio_sync', 0.0) >= 30.0):
                    self._last_periodic_portfolio_sync = now_loop
                    try:
                        self.sync_positions(force_rest=True)
                        self.update_balance()
                    except Exception as sync_err:
                        logger.debug(f"[Multik] Ошибка периодической сверки портфеля: {sync_err}")

                # Защита от резкого движения цены против тренда (по умолчанию 0.7% отклонения вместо 3 спредов)
                market_open = self.is_market_open()
                adverse_threshold_pct = max(0.05, float(getattr(self, 'adverse_exit_percent', 0.7)))
                if curr_p and connection_ready and market_open:
                    # Проверка адекватности котировки относительно последней свечи (защита от неликвидного стакана)
                    price_sane = True
                    if self.candles and len(self.candles) > 0:
                        ref_c = float(self.candles[-1].get('close', 0.0) or 0.0)
                        if ref_c > 0 and abs(curr_p - ref_c) / ref_c > 0.15:
                            price_sane = False

                    has_deferred_closing = bool(
                        getattr(self, 'deferred_order', None) and self.deferred_order.get('is_closing')
                    )
                    adverse_cooldown_active = (now_loop - getattr(self, '_last_adverse_exit_attempt_ts', 0.0)) < 60.0

                    if price_sane and not has_deferred_closing and not adverse_cooldown_active:
                        if self.position_open and self.average_price > 0:
                            loss_delta = self.average_price - curr_p
                            loss_pct = (loss_delta / self.average_price) * 100.0
                            if loss_pct >= adverse_threshold_pct and loss_pct <= 25.0:
                                if self.has_pending_sell_orders():
                                    logger.debug(
                                        f"⏳ [ADVERSE-EXIT] Заявка на закрытие LONG по {self.ticker} уже активна на бирже, "
                                        f"ожидаем исполнения без повторной отмены..."
                                    )
                                    self.save_state()
                                    time_module.sleep(2)
                                    continue
                                self._last_adverse_exit_attempt_ts = now_loop
                                logger.warning(
                                    f"🚨 [ADVERSE-EXIT] Отклонение цены против LONG на {loss_pct:.2f}% "
                                    f"(порог: {adverse_threshold_pct:.2f}%, вход: {self.average_price:.4f} ₽, текущая: {curr_p:.4f} ₽). "
                                    f"Отмена встречных BUY-заявок и защитное закрытие LONG позиции!"
                                )
                                emit_trading_event(
                                    bot_id=getattr(self, 'bot_id', self.ticker),
                                    category="risk_alerts",
                                    severity="warn",
                                    title=f"🚨 {getattr(self, 'name', self.ticker)}: Защитный выход (Adverse Exit)",
                                    message=f"Отклонение цены против позиции LONG на {loss_pct:.2f}% (порог: {adverse_threshold_pct:.2f}%). Защитное закрытие позиции по цене {curr_p:.4f} ₽.",
                                    ticker=self.ticker,
                                    bot_name=getattr(self, 'name', self.ticker),
                                    broker=getattr(self, 'broker_name', 'БКС'),
                                    details={"lossPercent": loss_pct, "threshold": adverse_threshold_pct, "price": curr_p}
                                )
                                if getattr(self, 'deferred_order', None) and str(self.deferred_order.get('side', '')).lower() == 'buy' and not self.deferred_order.get('is_closing'):
                                    self.clear_deferred_order("Сработал защитный выход ADVERSE-EXIT против LONG")
                                self.cancel_orders_by_side('buy')
                                if self.close_long():
                                    self._adverse_exit_block_until['long'] = time_module.time() + 120.0
                                self.last_signal = 'SELL'
                                self.save_state()
                                time_module.sleep(2)
                                continue

                        elif self.short_position_open and self.short_average_price > 0:
                            loss_delta = curr_p - self.short_average_price
                            loss_pct = (loss_delta / self.short_average_price) * 100.0
                            if loss_pct >= adverse_threshold_pct and loss_pct <= 25.0:
                                if self.has_pending_buy_orders():
                                    logger.debug(
                                        f"⏳ [ADVERSE-EXIT] Заявка на закрытие SHORT по {self.ticker} уже активна на бирже, "
                                        f"ожидаем исполнения без повторной отмены..."
                                    )
                                    self.save_state()
                                    time_module.sleep(2)
                                    continue
                                self._last_adverse_exit_attempt_ts = now_loop
                                logger.warning(
                                    f"🚨 [ADVERSE-EXIT] Отклонение цены против SHORT на {loss_pct:.2f}% "
                                    f"(порог: {adverse_threshold_pct:.2f}%, вход: {self.short_average_price:.4f} ₽, текущая: {curr_p:.4f} ₽). "
                                    f"Отмена встречных SELL-заявок и защитное закрытие SHORT позиции!"
                                )
                                emit_trading_event(
                                    bot_id=getattr(self, 'bot_id', self.ticker),
                                    category="risk_alerts",
                                    severity="warn",
                                    title=f"🚨 {getattr(self, 'name', self.ticker)}: Защитный выход (Adverse Exit)",
                                    message=f"Отклонение цены против позиции SHORT на {loss_pct:.2f}% (порог: {adverse_threshold_pct:.2f}%). Защитное закрытие позиции по цене {curr_p:.4f} ₽.",
                                    ticker=self.ticker,
                                    bot_name=getattr(self, 'name', self.ticker),
                                    broker=getattr(self, 'broker_name', 'БКС'),
                                    details={"lossPercent": loss_pct, "threshold": adverse_threshold_pct, "price": curr_p}
                                )
                                if getattr(self, 'deferred_order', None) and str(self.deferred_order.get('side', '')).lower() == 'sell' and not self.deferred_order.get('is_closing'):
                                    self.clear_deferred_order("Сработал защитный выход ADVERSE-EXIT против SHORT")
                                self.cancel_orders_by_side('sell')
                                if self.close_short():
                                    self._adverse_exit_block_until['short'] = time_module.time() + 120.0
                                self.last_signal = 'BUY'
                                self.save_state()
                                time_module.sleep(2)
                                continue

                signal = self.check_signal()

                # Автоматическая очистка отложенной заявки, если целевая позиция уже открыта
                if getattr(self, 'deferred_order', None):
                    def_side = str(self.deferred_order.get('side', '')).lower()
                    def_closing = bool(self.deferred_order.get('is_closing', False))
                    if not def_closing:
                        if def_side == 'buy' and self.position_open:
                            self.clear_deferred_order("Позиция LONG уже открыта")
                        elif def_side == 'sell' and self.short_position_open:
                            self.clear_deferred_order("Позиция SHORT уже открыта")
                    else:
                        if def_side == 'sell' and not self.position_open:
                            self.clear_deferred_order("Позиция LONG уже закрыта")
                        elif def_side == 'buy' and not self.short_position_open:
                            self.clear_deferred_order("Позиция SHORT уже закрыта")

                # Если пришел новый противоположный сигнал — сбрасываем устаревшую отложенную заявку
                if signal and getattr(self, 'deferred_order', None):
                    def_side = str(self.deferred_order.get('side', '')).lower()
                    if (signal == 'BUY' and def_side == 'sell') or (signal == 'SELL' and def_side == 'buy'):
                        self.clear_deferred_order(f"Разворот сигнала на {signal}")
                        self._last_chase_count = 0

                # Защита: Слом тренда до раскрытия веера (обратное пересечение быстрой и медленной MA)
                div_res = getattr(self, '_divergence_v2_result', None)
                if div_res and div_res.get('breakdown_cross') and connection_ready and market_open:
                    b_side = div_res.get('breakdown_side')
                    if b_side == 'SELL':
                        if self.position_open:
                            if self.has_pending_sell_orders():
                                logger.debug("⏳ [BREAKDOWN-CROSS] Заявка на закрытие LONG уже активна на бирже, ожидаем исполнения...")
                                self.save_state()
                                time_module.sleep(2)
                                continue
                            logger.warning(
                                f"🚨 [BREAKDOWN-CROSS] Слом восходящего тренда до достижения порога раскрытия веера "
                                f"(Fast MA пересекла Slow MA вниз). Отмена встречных BUY-заявок и закрытие LONG!"
                            )
                            self.clear_deferred_order("Слом тренда вниз (Breakdown Cross)")
                            self.cancel_orders_by_side('buy')
                            self.close_long()
                            self.last_signal = 'SELL'
                            self.save_state()
                            time_module.sleep(2)
                            continue
                        elif self.has_pending_buy_orders():
                            logger.info("🚨 [BREAKDOWN-CROSS] Слом тренда вниз: отмена неисполненных лимитных заявок на покупку")
                            self.clear_deferred_order("Слом тренда вниз")
                            self.cancel_orders_by_side('buy')
                    elif b_side == 'BUY':
                        if self.short_position_open:
                            if self.has_pending_buy_orders():
                                logger.debug("⏳ [BREAKDOWN-CROSS] Заявка на закрытие SHORT уже активна на бирже, ожидаем исполнения...")
                                self.save_state()
                                time_module.sleep(2)
                                continue
                            logger.warning(
                                f"🚨 [BREAKDOWN-CROSS] Слом нисходящего тренда до достижения порога раскрытия веера "
                                f"(Fast MA пересекла Slow MA вверх). Отмена встречных SELL-заявок и закрытие SHORT!"
                            )
                            self.clear_deferred_order("Слом тренда вверх (Breakdown Cross)")
                            self.cancel_orders_by_side('sell')
                            self.close_short()
                            self.last_signal = 'BUY'
                            self.save_state()
                            time_module.sleep(2)
                            continue
                        elif self.has_pending_sell_orders():
                            logger.info("🚨 [BREAKDOWN-CROSS] Слом тренда вверх: отмена неисполненных лимитных заявок на продажу")
                            self.clear_deferred_order("Слом тренда вверх")
                            self.cancel_orders_by_side('sell')

                # Если сигнал появился во внеторговое время (ночью / в клиринг / до старта сессии),
                # НЕ отправляем заявки в закрытую биржу (чтобы не ловить REJECTED и не триггерить Circuit Breaker),
                # а сохраняем отложенную заявку вдогонку до открытия сессии.
                if signal and curr_p and not market_open:
                    need_defer = False
                    is_short_intent = False
                    is_closing_intent = False
                    if signal == 'BUY':
                        if self.short_position_open:
                            need_defer = True
                            is_closing_intent = True
                        elif not self.position_open and self.trade_mode in ('long', 'both'):
                            need_defer = True
                    elif signal == 'SELL':
                        if self.position_open:
                            need_defer = True
                            is_closing_intent = True
                        elif not self.short_position_open and self.trade_mode in ('short', 'both') and not getattr(self, '_short_disabled', False):
                            need_defer = True
                            is_short_intent = True

                    if need_defer:
                        existing_def = getattr(self, 'deferred_order', None)
                        target_side_str = 'buy' if signal == 'BUY' else 'sell'
                        if not existing_def or existing_def.get('side') != target_side_str:
                            self._register_deferred_order(
                                {
                                    'side': target_side_str,
                                    'price': curr_p,
                                    'signal_price': curr_p,
                                    'is_short': is_short_intent,
                                    'is_closing': is_closing_intent,
                                },
                                reason="SIGNAL_OUTSIDE_SESSION"
                            )
                        if time_module.time() - getattr(self, '_last_closed_market_warn', 0.0) > 300.0:
                            logger.info(
                                f"⏸️ [Multik] Торговая сессия закрыта. Сигнал {signal} по {self.ticker} сохранен в очередь "
                                f"и будет автоматически подан при открытии торгов."
                            )
                            self._last_closed_market_warn = time_module.time()
                    signal = None

                # Исполнение отложенной заявки «вдогонку» (после снятия биржей на закрытии вечерней сессии
                # или при перестановке зависшей лимитной заявки за ценой)
                is_deferred_execution = False
                if (
                    not signal
                    and market_open
                    and connection_ready
                    and curr_p
                    and getattr(self, 'deferred_order', None)
                    and not self.has_pending_orders()
                    and time_module.time() >= getattr(self, '_order_retry_cooldown_until', 0.0)
                ):
                    valid_def, def_info = self.is_deferred_signal_still_valid(self.deferred_order, curr_p)
                    if valid_def:
                        # Для Т-Банка перед выставлением заявки вдогонку проверяем через GetOrders,
                        # не осталась ли на бирже старая неотмененная заявка, блокирующая средства/бумаги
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
                                logger.debug(f"[Multik] Ошибка проверки GetOrders перед заявкой вдогонку: {lo_err}")

                        signal = 'BUY' if str(self.deferred_order.get('side')).lower() == 'buy' else 'SELL'
                        is_deferred_execution = True
                        logger.info(f"🎯 [Заявка вдогонку] Активация отложенной заявки {signal} по {self.ticker} ({def_info})")
                    else:
                        self.clear_deferred_order(def_info)
                        self._last_chase_count = 0

                if signal and curr_p and market_open:
                    # Анти-дребезг (Anti-Whipsaw Guard): не допускаем мгновенного разворота по индикаторному шуму
                    # в первые 30 секунд после предыдущей сделки (защитный ADVERSE-EXIT и BREAKDOWN-CROSS работают выше без задержки)
                    since_last_sig_trade = time_module.time() - getattr(self, '_last_signal_trade_ts', 0.0)
                    if (
                        not is_deferred_execution
                        and since_last_sig_trade < 30.0
                        and getattr(self, 'last_signal', None)
                        and signal != getattr(self, 'last_signal', None)
                    ):
                        logger.debug(
                            f"🛡️ [Anti-Whipsaw] Игнорируем встречный сигнал {signal} через {since_last_sig_trade:.1f}с после сделки {self.last_signal}."
                        )
                        signal = None

                if signal and curr_p and market_open:
                    if not connection_ready:
                        if time_module.time() - getattr(self, '_last_recovery_warn', 0) > 30:
                            logger.warning(
                                f"⚠️ Торговый сигнал {signal} обнаружен, но выставление ордера отложено: ожидание готовности WS-потоков брокера"
                            )
                            self._last_recovery_warn = time_module.time()
                    elif signal == 'BUY':
                        if self.short_position_open:
                            if self.has_pending_orders():
                                logger.debug("⏳ Заявка на закрытие SHORT уже выставлена на бирже, ожидаем исполнения...")
                            else:
                                logger.info(f"🔺 Сигнал BUY: закрытие позиции SHORT ({self.short_quantity} шт.)")
                                if self.close_short():
                                    self.last_signal = 'BUY'
                                    self._last_signal_trade_ts = time_module.time()
                                    if is_deferred_execution:
                                        self.clear_deferred_order("Ордер на закрытие SHORT выставлен")
                                    # Если включен режим торговли в обе стороны (both) — ставим в очередь разворот в LONG
                                    # сразу после подтверждения закрытия SHORT
                                    if self.trade_mode in ('long', 'both') and not self.daily_loss_exceeded:
                                        self._register_deferred_order(
                                            {
                                                'side': 'buy',
                                                'price': curr_p,
                                                'signal_price': curr_p,
                                                'is_short': False,
                                                'is_closing': False,
                                            },
                                            reason="REVERSE_TO_LONG"
                                        )
                                elif is_deferred_execution and getattr(self, 'deferred_order', None):
                                    self.deferred_order['chases_count'] = int(self.deferred_order.get('chases_count', 0) or 0) + 1
                                    self._order_retry_cooldown_until = time_module.time() + 30.0
                        else:
                            # Отменяем старые неисполненные встречные ордера на продажу перед новым входом в лонг
                            if self.has_pending_sell_orders():
                                logger.info("🔺 Сигнал BUY: отмена неисполненных встречных заявок на продажу при развороте тренда")
                                self.cancel_orders_by_side('sell')

                            if not self.position_open and not self.short_position_open and self.trade_mode in ('long', 'both'):
                                now_entry = time_module.time()
                                long_block_until = getattr(self, '_adverse_exit_block_until', {}).get('long', 0.0)
                                if now_entry < long_block_until:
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
                                    if self.open_long(self.max_position_percent):
                                        self.last_signal = 'BUY'
                                        self._last_signal_trade_ts = time_module.time()
                                        if getattr(self, 'deferred_order', None) and str(self.deferred_order.get('side')).lower() == 'buy':
                                            self.deferred_order = None
                                        emit_trading_event(
                                            bot_id=getattr(self, 'bot_id', self.ticker),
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
                                        new_chases = int(self.deferred_order.get('chases_count', 0) or 0) + 1
                                        self.deferred_order['chases_count'] = new_chases
                                        self._order_retry_cooldown_until = time_module.time() + 30.0
                                        if new_chases >= 5:
                                            self.clear_deferred_order(f"Не удалось выставить заявку вдогонку после {new_chases} попыток")
                                            self._last_chase_count = 0

                    elif signal == 'SELL':
                        if self.position_open:
                            # Закрытие существующего лонга — продажа собственных акций (НЕ является шортом!)
                            if self.has_pending_orders():
                                logger.debug("⏳ Заявка на закрытие LONG уже выставлена на бирже, ожидаем исполнения...")
                            else:
                                logger.info(f"🔻 Сигнал SELL: закрытие позиции LONG ({self.current_quantity} шт.)")
                                if self.close_long():
                                    self.last_signal = 'SELL'
                                    self._last_signal_trade_ts = time_module.time()
                                    if is_deferred_execution:
                                        self.clear_deferred_order("Ордер на закрытие LONG выставлен")
                                    # Если включен режим торговли в обе стороны (both) — ставим в очередь разворот в SHORT
                                    # сразу после подтверждения закрытия LONG
                                    if self.trade_mode in ('short', 'both') and not getattr(self, '_short_disabled', False) and not self.daily_loss_exceeded:
                                        self._register_deferred_order(
                                            {
                                                'side': 'sell',
                                                'price': curr_p,
                                                'signal_price': curr_p,
                                                'is_short': True,
                                                'is_closing': False,
                                            },
                                            reason="REVERSE_TO_SHORT"
                                        )
                                elif is_deferred_execution and getattr(self, 'deferred_order', None):
                                    self.deferred_order['chases_count'] = int(self.deferred_order.get('chases_count', 0) or 0) + 1
                                    self._order_retry_cooldown_until = time_module.time() + 30.0
                        else:
                            # Отменяем старые неисполненные встречные ордера на покупку при развороте тренда вниз
                            if self.has_pending_buy_orders():
                                logger.info("🔻 Сигнал SELL: отмена неисполненных встречных заявок на покупку при развороте тренда")
                                self.cancel_orders_by_side('buy')

                            # Открытие НОВОГО шорта: только если нет открытого лонга и стратегия разрешает шорт
                            if not self.position_open and not self.short_position_open and self.trade_mode in ('short', 'both'):
                                now_entry = time_module.time()
                                short_block_until = getattr(self, '_adverse_exit_block_until', {}).get('short', 0.0)
                                if now_entry < short_block_until:
                                    rem_sec = short_block_until - now_entry
                                    if now_entry - getattr(self, '_last_adverse_block_log', {}).get('short', 0.0) >= 30.0:
                                        self._last_adverse_block_log['short'] = now_entry
                                        logger.info(
                                            f"⏳ [ADVERSE-EXIT Guard] Повторный вход в SHORT по {self.ticker} временно заблокирован "
                                            f"(осталось {rem_sec:.0f} с из 120 с после защитного выхода)."
                                        )
                                elif getattr(self, '_short_disabled', False):
                                    if time_module.time() - getattr(self, '_last_short_disabled_warn', 0) > 60:
                                        logger.warning(
                                            f"⛔ [Circuit Breaker] Открытие шорта по {self.ticker} заблокировано (получено 3 REJECTED ранее). "
                                            f"Сигнал SELL пропущен (разрешено только закрытие позиций)."
                                        )
                                        self._last_short_disabled_warn = time_module.time()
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
                                    if self.open_short(self.max_position_percent):
                                        self.last_signal = 'SELL'
                                        self._last_signal_trade_ts = time_module.time()
                                        if getattr(self, 'deferred_order', None) and str(self.deferred_order.get('side')).lower() == 'sell':
                                            self.deferred_order = None
                                        emit_trading_event(
                                            bot_id=getattr(self, 'bot_id', self.ticker),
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
                                        new_chases = int(self.deferred_order.get('chases_count', 0) or 0) + 1
                                        self.deferred_order['chases_count'] = new_chases
                                        self._order_retry_cooldown_until = time_module.time() + 30.0
                                        if new_chases >= 5:
                                            self.clear_deferred_order(f"Не удалось выставить заявку вдогонку после {new_chases} попыток")
                                            self._last_chase_count = 0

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
