import os
import sys
import time
import unittest
from datetime import datetime, timedelta

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from candle_store import CandleStore, candle_key
from ma_bot import MABot


def _make_candle(dt: datetime, price: float, volume: int = 100):
    return {
        "time": dt.strftime("%Y-%m-%dT%H:%M:%S"),
        "open": price,
        "high": price + 0.5,
        "low": price - 0.5,
        "close": price,
        "volume": volume,
    }


def _build_tema_reversal_candles(start_dt: datetime, count: int = 40, step_minutes: int = 5):
    """
    Строит ряд из `count` свечей, где сначала идёт уверенное снижение,
    а на последних барах — разворот вверх, чтобы TEMA(period=5, long_bars=1, short_bars=1)
    давал детерминированный сигнал 'BUY' на последнем закрытом баре.
    """
    candles = []
    # 35 баров плавного снижения: 5500 -> 5432
    for i in range(count - 2):
        dt = start_dt + timedelta(minutes=step_minutes * i)
        price = 5500.0 - i * 2.0
        candles.append(_make_candle(dt, price))
    # Предпоследний бар продолжает вниз, последний резко вверх -> гарантированный разворот TEMA вверх
    base_p = 5500.0 - (count - 3) * 2.0
    candles.append(_make_candle(start_dt + timedelta(minutes=step_minutes * (count - 2)), base_p - 5.0))
    candles.append(_make_candle(start_dt + timedelta(minutes=step_minutes * (count - 1)), base_p + 60.0))
    return candles


def _make_tema_bot(candles, open_bar_key=None, broker_id="finam"):
    """Создаёт минимальный экземпляр MABot с активной стратегией TEMA без сетевых вызовов."""
    bot = MABot.__new__(MABot)
    bot.bot_id = "test_stage5_tema"
    bot.ticker = "VBH7"
    bot.broker_id = broker_id
    bot.broker_name = "Финам" if broker_id == "finam" else "БКС"
    bot.interval_minutes = 5
    bot.candle_timeframe = "M5"
    bot.price_scale = 2
    bot.backtest_mode = False
    bot.closed_candles_only = False
    bot.strategies = ["tema"]
    bot.use_tema = True
    bot.tema_period = 5
    bot.tema_long_bars = 1
    bot.tema_short_bars = 1
    bot.tema_flat_exit_bars = 1
    bot.tema_value = None
    bot.prev_tema_value = None
    bot._tema_direction = None
    bot._tema_up_bars = 0
    bot._tema_down_bars = 0
    bot._tema_flat_bars = 0
    bot._tema_active_bar_signal = None
    bot._tema_confirmed_trend = None
    bot._tema_flat_exit_triggered = False
    bot._tema_flat_exit_bar_key = None
    bot._tema_last_eval_bar_key = None
    bot._tema_startup_bar_key = None

    # Остальные индикаторы отключены / базовые значения
    bot.use_ma_cross = False
    bot.use_macd = False
    bot.use_macd_hist = False
    bot.use_rsi = False
    bot.use_elliott_wave = False
    bot.use_divergence = False
    bot.fast_period = 5
    bot.slow_period = 10
    bot.macd_fast = 12
    bot.macd_slow = 26
    bot.macd_signal = 9
    bot.rsi_period = 14
    bot.fast_ma = None
    bot.slow_ma = None
    bot.prev_fast_ma = None
    bot.prev_slow_ma = None
    bot.macd_line = None
    bot.signal_line = None
    bot.prev_macd_line = None
    bot.prev_signal_line = None
    bot.rsi_value = None
    bot.prev_rsi_value = None
    bot._macd_confirmed_side = None
    bot._ma_confirmed_side = None
    bot._latched_macd_signal = None
    bot._latched_ma_signal = None
    bot._last_elliott_eval_bar_key = None

    bot.store = CandleStore(max_candles=600, allow_live_extra=True)
    bot.store.bulk_load(candles, open_bar_key=open_bar_key)
    bot.candles = bot.store.valid_candles()
    bot.cached_price = float(bot.candles[-1]["close"]) if bot.candles else 0.0

    bot._tracked_open_bar_key = bot.store.open_bar_key()
    closed_list = bot.store.closed_candles()
    bot._last_synced_closed_bar_key = candle_key(closed_list[-1]) if closed_list else None
    bot._pending_bar_close_sync_key = None
    bot._pending_bar_close_detected_ts = 0.0
    bot._pending_bar_close_retries = 0
    bot._last_sync_confirmed_expected_key = False
    bot._bar_close_sync_exhausted_key = None
    bot._tail_sync_candles = 50
    bot._last_bcs_candles_sync_ts = time.time()
    bot._last_bcs_candles_sync_attempt_ts = 0.0

    # Заглушки методов базового класса
    bot._get_bot_label = lambda: "TEST-TEMA"
    bot.is_market_open = lambda: True
    bot.save_state = lambda: None
    bot._is_weekly_timeframe = lambda: False
    bot._get_required_history_candles = lambda: 600
    bot._get_tema_flat_deadband = lambda: 1e-6

    return bot


class TestStage5TemaBarCloseSync(unittest.TestCase):
    def test_update_live_candle_rollover_when_tracked_open_is_none_blocks_premature_tema(self):
        """
        Если _tracked_open_bar_key сброшен в None, переход на новый бар в _update_live_candle
        всё равно ставит закрывшуюся свечу в очередь bar_close REST-синхронизации и блокирует
        преждевременный сигнал TEMA.
        """
        start_dt = datetime(2026, 4, 8, 10, 0, 0)
        candles = _build_tema_reversal_candles(start_dt, count=40, step_minutes=5)
        # Последняя свеча была открыта (не подтверждена REST как закрытая)
        last_bar_dt = start_dt + timedelta(minutes=5 * 39)
        last_bar_key = candle_key({"time": last_bar_dt.strftime("%Y-%m-%dT%H:%M:%S")})
        next_bar_dt = last_bar_dt + timedelta(minutes=5)
        next_bar_str = next_bar_dt.strftime("%Y-%m-%dT%H:%M:%S")
        next_bar_key = candle_key({"time": next_bar_str})

        bot = _make_tema_bot(candles, open_bar_key=last_bar_key)
        # Имитируем баг: _tracked_open_bar_key потерян (None), а _last_synced_closed_bar_key = предпоследний бар
        bot._tracked_open_bar_key = None
        bot._get_current_bucket_time = lambda: next_bar_str

        changed = bot._update_live_candle(candles[-1]["close"] + 1.0)
        self.assertTrue(changed)
        self.assertEqual(bot._pending_bar_close_sync_key, last_bar_key)
        self.assertEqual(bot._tracked_open_bar_key, next_bar_key)
        self.assertTrue(bot._is_closed_bar_awaiting_rest_sync(last_bar_key))
        self.assertTrue(bot._has_pending_closed_bar_rest_sync())

        # TEMA не должен вычислять и выдавать сигнал по неподтверждённой свече
        self.assertIsNone(bot.check_signal_tema())
        self.assertNotEqual(bot._tema_last_eval_bar_key, last_bar_key)

    def test_update_live_candle_rollover_with_stale_tracked_open_schedules_actual_last_key(self):
        """
        Если _tracked_open_bar_key отстал от фактического последнего бара (last_key),
        синхронизация планируется именно для фактического закрывшегося last_key.
        """
        start_dt = datetime(2026, 4, 8, 10, 0, 0)
        candles = _build_tema_reversal_candles(start_dt, count=40, step_minutes=5)
        last_bar_key = candle_key(candles[-1])
        stale_key = candle_key(candles[-3])
        next_bar_str = (start_dt + timedelta(minutes=5 * 40)).strftime("%Y-%m-%dT%H:%M:%S")

        bot = _make_tema_bot(candles, open_bar_key=last_bar_key)
        bot._tracked_open_bar_key = stale_key
        bot._get_current_bucket_time = lambda: next_bar_str

        bot._update_live_candle(candles[-1]["close"] + 2.0)
        self.assertEqual(bot._pending_bar_close_sync_key, last_bar_key)
        self.assertIsNone(bot.check_signal_tema())

    def test_update_live_candle_clock_drift_preserves_newer_last_key(self):
        """
        При рассинхроне часов (last_key > bucket_key) _tracked_open_bar_key
        не откатывается назад к более старому локальному bucket_key.
        """
        start_dt = datetime(2026, 4, 8, 10, 0, 0)
        candles = _build_tema_reversal_candles(start_dt, count=40, step_minutes=5)
        last_bar_key = candle_key(candles[-1])
        older_bucket_str = (start_dt + timedelta(minutes=5 * 38)).strftime("%Y-%m-%dT%H:%M:%S")

        bot = _make_tema_bot(candles, open_bar_key=last_bar_key)
        bot._get_current_bucket_time = lambda: older_bucket_str

        bot._update_live_candle(candles[-1]["close"] + 0.5)
        self.assertEqual(bot._tracked_open_bar_key, last_bar_key)
        self.assertIsNone(bot._pending_bar_close_sync_key)

    def test_update_live_candle_already_synced_bar_does_not_schedule_spurious_sync(self):
        """
        Если последний бар уже подтверждён REST (например, закрытие вчерашней сессии),
        открытие новой утренней свечи не ставит ложную синхронизацию по вчерашнему бару.
        """
        start_dt = datetime(2026, 4, 8, 10, 0, 0)
        candles = _build_tema_reversal_candles(start_dt, count=40, step_minutes=5)
        next_bar_str = (start_dt + timedelta(minutes=5 * 40)).strftime("%Y-%m-%dT%H:%M:%S")

        # Все 40 свечей закрыты и подтверждены REST (open_bar_key=None)
        bot = _make_tema_bot(candles, open_bar_key=None)
        bot._get_current_bucket_time = lambda: next_bar_str

        bot._update_live_candle(candles[-1]["close"] + 1.0)
        self.assertIsNone(bot._pending_bar_close_sync_key)

    def test_on_candle_received_rollover_and_closed_bar_schedule_sync_and_gate_tema(self):
        """
        _on_candle_received планирует bar_close REST-синхронизацию:
          1) при приходе новой открытой свечи даже если _tracked_open_bar_key был None;
          2) при приходе уже закрытой свечи из потока (is_open_bar=False) новее _last_synced_closed_bar_key.
        """
        start_dt = datetime(2026, 4, 8, 10, 0, 0)
        candles = _build_tema_reversal_candles(start_dt, count=40, step_minutes=5)
        last_bar_key = candle_key(candles[-1])
        next_bar_str = (start_dt + timedelta(minutes=5 * 40)).strftime("%Y-%m-%dT%H:%M:%S")
        next_bar_key = candle_key({"time": next_bar_str})

        # Сценарий 1: новая открытая свеча при _tracked_open_bar_key=None
        bot = _make_tema_bot(candles, open_bar_key=last_bar_key)
        bot._tracked_open_bar_key = None
        bot._is_bar_key_open = lambda k, assume_market_open=False: (k == next_bar_key)

        bot._on_candle_received({
            "time": next_bar_str,
            "open": candles[-1]["close"],
            "high": candles[-1]["close"] + 1.0,
            "low": candles[-1]["close"] - 1.0,
            "close": candles[-1]["close"] + 0.5,
            "volume": 10,
        })
        self.assertEqual(bot._pending_bar_close_sync_key, last_bar_key)
        self.assertEqual(bot._tracked_open_bar_key, next_bar_key)
        self.assertIsNone(bot.check_signal_tema())

        # Сценарий 2: из потока пришёл финальный закрытый пакет нового бара (is_open_bar=False)
        bot2 = _make_tema_bot(candles[:-1], open_bar_key=None)
        bot2._is_bar_key_open = lambda k, assume_market_open=False: False
        bot2._on_candle_received(candles[-1])
        self.assertEqual(bot2._pending_bar_close_sync_key, last_bar_key)
        self.assertIsNone(bot2.check_signal_tema())

    def test_rest_sync_lag_keeps_waiting_then_confirmed_sync_releases_tema_signal(self):
        """
        Если REST-ответ запаздывает и НЕ содержит expected_closed_key:
          - _last_synced_closed_bar_key НЕ продвигается ложно на expected_closed_key;
          - TEMA продолжает ждать (check_signal_tema() == None).
        Как только REST возвращает expected_closed_key:
          - _pending_bar_close_sync_key очищается;
          - _last_synced_closed_bar_key обновляется до expected_closed_key;
          - TEMA пересчитывается и выдаёт подтверждённый сигнал 'BUY'.
        """
        start_dt = datetime(2026, 4, 8, 10, 0, 0)
        candles = _build_tema_reversal_candles(start_dt, count=40, step_minutes=5)
        last_bar_key = candle_key(candles[-1])
        prev_bar_key = candle_key(candles[-2])
        next_bar_str = (start_dt + timedelta(minutes=5 * 40)).strftime("%Y-%m-%dT%H:%M:%S")
        next_bar_key = candle_key({"time": next_bar_str})

        bot = _make_tema_bot(candles, open_bar_key=last_bar_key)
        bot._get_current_bucket_time = lambda: next_bar_str
        bot._is_bar_key_open = lambda k, assume_market_open=False: (k >= next_bar_key)

        # Происходит смена бара на тике -> ставим last_bar_key в ожидание REST
        bot._update_live_candle(candles[-1]["close"] + 1.0)
        self.assertEqual(bot._pending_bar_close_sync_key, last_bar_key)
        self.assertIsNone(bot.check_signal_tema())

        # Попытка 1: REST запаздывает и возвращает только свечи до prev_bar_key (без last_bar_key)
        bot.get_candles = lambda ticker, interval, count: list(candles[:-1])
        ok1 = bot._sync_bcs_historical_candles(
            reason="bar_close",
            tail_count=50,
            expected_closed_key=last_bar_key,
        )
        self.assertTrue(ok1)
        self.assertFalse(bot._last_sync_confirmed_expected_key)
        self.assertEqual(bot._last_synced_closed_bar_key, prev_bar_key)
        self.assertEqual(bot._pending_bar_close_sync_key, last_bar_key)
        self.assertIsNone(bot.check_signal_tema())

        # Попытка 2: REST вернул финализированную свечу last_bar_key (с уточнённым close)
        confirmed_candles = list(candles[:-1]) + [dict(candles[-1], close=candles[-1]["close"] + 5.0)]
        bot.get_candles = lambda ticker, interval, count: confirmed_candles
        ok2 = bot._sync_bcs_historical_candles(
            reason="bar_close",
            tail_count=50,
            expected_closed_key=last_bar_key,
        )
        self.assertTrue(ok2)
        self.assertTrue(bot._last_sync_confirmed_expected_key)
        self.assertIsNone(bot._pending_bar_close_sync_key)
        self.assertEqual(bot._last_synced_closed_bar_key, last_bar_key)
        self.assertFalse(bot._has_pending_closed_bar_rest_sync())
        self.assertEqual(bot.check_signal_tema(), "BUY")
        self.assertEqual(bot._tema_last_eval_bar_key, last_bar_key)

    def test_defense_in_depth_auto_schedules_unsynced_closed_bar(self):
        """
        Даже если _pending_bar_close_sync_key не был выставлен (например, был сброшен),
        закрытый бар строго новее _last_synced_closed_bar_key автоматически ставится в очередь
        в _is_closed_bar_awaiting_rest_sync / _has_pending_closed_bar_rest_sync и блокирует TEMA.
        """
        start_dt = datetime(2026, 4, 8, 10, 0, 0)
        candles = _build_tema_reversal_candles(start_dt, count=40, step_minutes=5)
        last_bar_key = candle_key(candles[-1])
        prev_bar_key = candle_key(candles[-2])

        bot = _make_tema_bot(candles, open_bar_key=None)
        bot._last_synced_closed_bar_key = prev_bar_key
        bot._pending_bar_close_sync_key = None

        self.assertTrue(bot._has_pending_closed_bar_rest_sync())
        self.assertEqual(bot._pending_bar_close_sync_key, last_bar_key)
        self.assertIsNone(bot.check_signal_tema())

    def test_fallback_timeout_and_exhausted_key_prevent_deadlock(self):
        """
        После таймаута >30с или исчерпания 2 ретраев (_bar_close_sync_exhausted_key)
        блокировка снимается без бесконечного повторного планирования того же бара,
        но на следующем закрытом баре защита снова включается.
        """
        start_dt = datetime(2026, 4, 8, 10, 0, 0)
        candles = _build_tema_reversal_candles(start_dt, count=40, step_minutes=5)
        last_bar_key = candle_key(candles[-1])
        prev_bar_key = candle_key(candles[-2])

        # 1) Таймаут >30с
        bot = _make_tema_bot(candles, open_bar_key=None)
        bot._last_synced_closed_bar_key = prev_bar_key
        bot._pending_bar_close_sync_key = last_bar_key
        bot._pending_bar_close_detected_ts = time.time() - 35.0

        self.assertFalse(bot._is_closed_bar_awaiting_rest_sync(last_bar_key))
        self.assertEqual(bot._bar_close_sync_exhausted_key, last_bar_key)
        self.assertIsNone(bot._pending_bar_close_sync_key)
        self.assertEqual(bot.check_signal_tema(), "BUY")

        # 2) Следующий закрытый бар снова ждёт REST-синхронизации
        next_dt = start_dt + timedelta(minutes=5 * 40)
        next_candle = _make_candle(next_dt, candles[-1]["close"] + 10.0)
        next_key = candle_key(next_candle)
        bot.store.upsert(next_candle, is_open=False)
        bot.candles = bot.store.valid_candles()

        self.assertTrue(bot._is_closed_bar_awaiting_rest_sync(next_key))
        self.assertEqual(bot._pending_bar_close_sync_key, next_key)
        self.assertIsNone(bot.check_signal_tema())

    def test_backtest_and_closed_candles_only_bypass_rest_gate(self):
        """
        В backtest_mode и closed_candles_only REST-ожидание bar_close никогда не блокирует TEMA.
        """
        start_dt = datetime(2026, 4, 8, 10, 0, 0)
        candles = _build_tema_reversal_candles(start_dt, count=40, step_minutes=5)
        last_bar_key = candle_key(candles[-1])
        prev_bar_key = candle_key(candles[-2])

        for attr in ("backtest_mode", "closed_candles_only"):
            bot = _make_tema_bot(candles, open_bar_key=None)
            setattr(bot, attr, True)
            bot._last_synced_closed_bar_key = prev_bar_key
            bot._pending_bar_close_sync_key = last_bar_key
            bot._pending_bar_close_detected_ts = time.time()

            self.assertFalse(bot._is_closed_bar_awaiting_rest_sync(last_bar_key))
            self.assertFalse(bot._has_pending_closed_bar_rest_sync())
            self.assertEqual(bot.check_signal_tema(), "BUY")


if __name__ == "__main__":
    unittest.main()
