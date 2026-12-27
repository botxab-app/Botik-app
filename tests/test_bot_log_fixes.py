# -*- coding: utf-8 -*-
import logging
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from typing import Dict, List
from unittest.mock import MagicMock, patch

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from trading_bot.candle_store import CandleStore
from trading_bot.ma_bot import MABot


def _gen_bars(
    count: int,
    step_minutes: int = 60,
    start_dt: datetime = None,
    base_price: float = 2700.0,
    closes: List[float] = None,
) -> List[Dict]:
    if start_dt is None:
        start_dt = datetime(2025, 11, 20, 7, 0, tzinfo=timezone.utc)
    bars: List[Dict] = []
    for i in range(count):
        dt = start_dt + timedelta(minutes=step_minutes * i)
        c = float(closes[i]) if closes is not None else round(base_price + (i % 7) * 0.5, 2)
        bars.append({
            "time": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "open": round(c - 0.5, 2),
            "high": round(c + 1.0, 2),
            "low": round(c - 1.0, 2),
            "close": c,
            "volume": 100 + i,
        })
    return bars


class _MockLiveAdapter:
    def __init__(self, candle_provider):
        self.candle_provider = candle_provider
        self.candle_calls = []
        self.broker_id = "bcs"
        self.broker_name = "БКС"
        self.stream_subscriber = None

    def get_instrument_info(self, ticker, class_code="SPBFUT"):
        return {
            "ticker": ticker,
            "classCode": class_code,
            "lotSize": 1,
            "minPriceStep": 0.5,
            "priceScale": 2,
        }

    def get_candles(self, ticker, interval_minutes, count, class_code=None):
        self.candle_calls.append({
            "ticker": ticker,
            "interval_minutes": interval_minutes,
            "count": count,
            "class_code": class_code,
        })
        return self.candle_provider(ticker, interval_minutes, count)

    def get_portfolio_summary(self):
        return {"cash": 100000.0, "positions": []}

    def get_active_orders(self, ticker=None):
        return []

    def get_current_price(self, ticker, class_code=None):
        return 2700.0

    def get_orderbook(self, ticker, depth=5, class_code=None):
        return {"bids": [(2699.5, 10)], "asks": [(2700.5, 10)]}

    def check_token(self):
        return True

    def ensure_valid_token(self):
        return True


class TestCandleStoreIncompleteRestProtection(unittest.TestCase):
    def test_replace_with_history_preserves_valid_bars_missing_from_incomplete_rest(self):
        """
        Если REST БКС вернул неполный хвост (например, пропустил 18 будних свечей внутри окна),
        replace_with_history() не должен удалять уже имеющиеся валидные свечи (600 -> 582).
        """
        store = CandleStore(max_candles=600, allow_live_extra=True)
        # Понедельник -> рабочие дни, чтобы пропущенные свечи были именно будними
        bars_601 = _gen_bars(601, step_minutes=60, start_dt=datetime(2025, 12, 1, 7, 0, tzinfo=timezone.utc))
        store.bulk_load(bars_601[:600], open_bar_key=None)
        self.assertEqual(store.stats()["closed"], 600)

        # Имитируем неполный хвост REST из 51 свечи: берём окно 69 свечей и вырезаем 18 будних баров из середины
        tail_window = [dict(b) for b in bars_601[531:600]]
        self.assertEqual(len(tail_window), 69)
        incomplete_rest = tail_window[:15] + tail_window[33:]  # пропущено 18 будних баров
        self.assertEqual(len(incomplete_rest), 51)
        incomplete_rest[-1]["close"] = 2777.5  # REST уточнил последнюю закрытую свечу

        store.replace_with_history(incomplete_rest, open_bar_key=None)

        st = store.stats()
        self.assertEqual(st["closed"], 600, "Буфер не должен проваливаться с 600 до 582 из-за пробела в REST")
        self.assertEqual(st["valid"], 600)
        self.assertEqual(store.get_candle(bars_601[599]["time"])["close"], 2777.5)
        # Пропущенная в REST будняя свеча должна остаться в хранилище
        omitted_key = tail_window[20]["time"]
        self.assertIsNotNone(store.get_candle(omitted_key))

        # При появлении новой 601-й закрытой свечи FIFO-вытеснение 1-й свечи должно работать штатно
        tail_with_601 = incomplete_rest[-49:] + [dict(bars_601[600])]
        store.replace_with_history(tail_with_601, open_bar_key=None)
        st2 = store.stats()
        self.assertEqual(st2["closed"], 600)
        self.assertEqual(store.valid_candles()[0]["time"], bars_601[1]["time"])
        self.assertEqual(store.valid_candles()[-1]["time"], bars_601[600]["time"])


class TestWaitForBarCloseRestSync(unittest.TestCase):
    def _make_bot(self, tmpdir: str, adapter: _MockLiveAdapter, **extra_kwargs) -> MABot:
        with patch.object(MABot, "start_candle_subscription", return_value=None):
            return MABot(
                refresh_token="dummy_refresh_token_over_20_chars",
                ticker="IMOEXF",
                class_code="SPBFUT",
                interval_minutes=60,
                candle_timeframe="H1",
                strategies=extra_kwargs.pop("strategies", ["tema"]),
                use_ma=False,
                use_macd=False,
                use_rsi=False,
                use_elliott=extra_kwargs.pop("use_elliott", False),
                use_tema=extra_kwargs.pop("use_tema", True),
                tema_period=extra_kwargs.pop("tema_period", 5),
                tema_long_bars=extra_kwargs.pop("tema_long_bars", 1),
                tema_short_bars=extra_kwargs.pop("tema_short_bars", 1),
                use_candle_subscription=False,
                clear_console=False,
                workdir=tmpdir,
                adapter=adapter,
                broker="bcs",
                **extra_kwargs,
            )

    def test_tema_waits_for_bar_close_rest_sync_and_uses_refined_bar(self):
        """
        Пока закрывшаяся по WS свеча ожидает bar_close REST-синхронизации,
        TEMA не должна рассчитывать сигнал по неподтверждённой WS-свече.
        После REST-синхронизации расчёт идёт строго по подтверждённой свече.
        """
        now_hour = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        # 50 растущих баров, затем bar50 (открытый) закрывается по WS резким падением (ложный SELL),
        # но REST уточняет его закрытие вверх (SELL отменяется -> тренд остаётся UP, сигнала SELL нет).
        closes = [2700.0 + i * 2.0 for i in range(50)] + [2798.0, 2802.0]
        bars = _gen_bars(52, step_minutes=60, start_dt=now_hour - timedelta(hours=50), closes=closes)
        bar_prev_closed = bars[49]
        bar_open = bars[50]
        bar_next = bars[51]

        state = {"bars": [dict(b) for b in bars[:51]]}
        adapter = _MockLiveAdapter(lambda ticker, iv, count: [dict(b) for b in state["bars"][-count:]])

        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._make_bot(tmpdir, adapter, strategies=["tema"], use_tema=True, tema_period=5, tema_long_bars=1, tema_short_bars=1)
            bot.update_indicators()
            self.assertEqual(bot._tema_last_eval_bar_key, bar_prev_closed["time"])

            # WS обновляет открытую свечу резким провалом вниз, затем открывает новую свечу -> bar_open закрылся по WS
            ws_spike_down = dict(bar_open, close=2650.0, low=2650.0)
            bot._on_candle_received(ws_spike_down)
            bot._on_candle_received(dict(bar_next))

            self.assertEqual(bot._pending_bar_close_sync_key, bar_open["time"])
            # До REST-синхронизации TEMA не должна пересчитываться на bar_open и не должна выдавать SELL
            self.assertEqual(bot._tema_last_eval_bar_key, bar_prev_closed["time"])
            self.assertIsNone(bot.check_signal_tema())

            # Теперь REST подтверждает bar_open с реальным закрытием 2804.0 (никакого разворота вниз не было!)
            refined_bar_open = dict(bar_open, close=2804.0, high=2806.0, low=2798.0)
            state["bars"] = [dict(b) for b in bars[:50]] + [refined_bar_open, dict(bar_next)]

            with patch.object(bot, "_is_bar_key_open", side_effect=lambda k: k == bar_next["time"]):
                ok = bot._sync_bcs_historical_candles(
                    reason="bar_close",
                    tail_count=50,
                    expected_closed_key=bar_open["time"],
                )

            self.assertTrue(ok)
            self.assertIsNone(bot._pending_bar_close_sync_key)
            self.assertEqual(bot._tema_last_eval_bar_key, bar_open["time"])
            # После REST-уточнения вверх ложного SELL нет
            self.assertNotEqual(bot.check_signal_tema(), "SELL")

    def test_elliott_waits_for_bar_close_rest_sync(self):
        """
        Elliott Wave также не должен запускать update()/выдавать сигнал по неподтверждённой WS-свече
        до завершения bar_close REST-синхронизации.
        """
        now_hour = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        bars = _gen_bars(52, step_minutes=60, start_dt=now_hour - timedelta(hours=50))
        bar_open = bars[50]
        bar_next = bars[51]

        state = {"bars": [dict(b) for b in bars[:51]]}
        adapter = _MockLiveAdapter(lambda ticker, iv, count: [dict(b) for b in state["bars"][-count:]])

        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._make_bot(
                tmpdir,
                adapter,
                strategies=["elliott_wave"],
                use_tema=False,
                use_elliott=True,
            )
            bot.update_indicators()
            tracker_spy = MagicMock(return_value={"signal": "BUY", "pattern_type": "impulse"})
            bot.elliott_tracker.update = tracker_spy

            # WS закрывает bar_open приходом bar_next
            bot._on_candle_received(dict(bar_next))
            self.assertEqual(bot._pending_bar_close_sync_key, bar_open["time"])

            # Пока ждём REST — tracker.update не вызывается и сигнал None
            bot.update_indicators()
            self.assertIsNone(bot.check_signal_elliott_wave())
            self.assertEqual(tracker_spy.call_count, 0)

            # После REST bar_close синхронизации tracker.update вызывается на подтверждённом баре
            state["bars"] = [dict(b) for b in bars[:52]]
            with patch.object(bot, "_is_bar_key_open", side_effect=lambda k: k == bar_next["time"]):
                ok = bot._sync_bcs_historical_candles(
                    reason="bar_close",
                    tail_count=50,
                    expected_closed_key=bar_open["time"],
                )
            self.assertTrue(ok)
            self.assertEqual(tracker_spy.call_count, 1)
            self.assertEqual(bot._last_elliott_eval_bar_key, bar_open["time"])
            self.assertEqual(bot.check_signal_elliott_wave(), "BUY")

    def test_run_tick_wakes_up_promptly_and_falls_back_after_two_failed_syncs(self):
        """
        1) Во время ожидания bar_close delay run_tick() не спит полные 5с, а просыпается к концу задержки.
        2) Если 2 попытки REST bar_close не удались, блокировка снимается и расчёт выполняется по WS-свече.
        """
        now_hour = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        closes = [2700.0 + i * 2.0 for i in range(50)] + [2620.0, 2619.0]
        bars = _gen_bars(52, step_minutes=60, start_dt=now_hour - timedelta(hours=50), closes=closes)
        bar_open = bars[50]
        bar_next = bars[51]

        fail_rest = {"fail": False}

        def provider(ticker, iv, count):
            if fail_rest["fail"]:
                return None
            return [dict(b) for b in bars[:51][-count:]]

        adapter = _MockLiveAdapter(provider)

        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._make_bot(tmpdir, adapter, strategies=["tema"], use_tema=True, tema_period=5, tema_long_bars=1, tema_short_bars=1)
            bot.ensure_valid_token = MagicMock(return_value=True)
            bot.is_market_open = MagicMock(return_value=True)
            bot.get_current_price = MagicMock(return_value=2619.0)
            bot.reconcile_active_orders = MagicMock()
            bot.save_state = MagicMock()
            bot.open_short = MagicMock(return_value=True)

            bot.update_indicators()
            # WS закрывает bar_open
            bot._on_candle_received(dict(bar_next))
            bot._pending_bar_close_detected_ts = time.time() - 2.0  # осталось ~2.0с из 4.0с

            sleep_sec = bot.run_tick()
            # Не должно выставлять заявку до REST-синхронизации и должно проснуться раньше 5с
            bot.open_short.assert_not_called()
            self.assertLess(sleep_sec, 4.0)
            self.assertGreaterEqual(sleep_sec, 0.5)

            # Имитируем 2 неудачных REST-ответа -> fallback снимает блокировку и оценивает bar_open
            fail_rest["fail"] = True
            bot._pending_bar_close_detected_ts = time.time() - 10.0
            bot.run_tick()  # retry 1 (retries -> 1)
            self.assertEqual(bot._pending_bar_close_sync_key, bar_open["time"])
            bot.open_short.assert_not_called()

            bot._last_bcs_candles_sync_attempt_ts = time.time() - 10.0
            bot.run_tick()  # retry 2 (retries -> 2 -> очистка + fallback update_indicators)
            self.assertIsNone(bot._pending_bar_close_sync_key)
            self.assertEqual(bot._tema_last_eval_bar_key, bar_open["time"])


class TestOvernightSignalOutsideSessionDedup(unittest.TestCase):
    def test_closed_session_signal_logged_once_per_bar_across_hours(self):
        """
        При закрытой сессии один и тот же сигнал по последнему бару должен логироваться
        строго 1 раз за всю ночь (даже если прошло много часов и > 300с между тиками),
        а не каждые 5 минут.
        """
        bars = _gen_bars(50, step_minutes=60, start_dt=datetime(2025, 12, 23, 7, 0, tzinfo=timezone.utc))
        adapter = _MockLiveAdapter(lambda ticker, iv, count: [dict(b) for b in bars[-count:]])

        with tempfile.TemporaryDirectory() as tmpdir:
            with patch.object(MABot, "start_candle_subscription", return_value=None):
                bot = MABot(
                    refresh_token="dummy_refresh_token_over_20_chars",
                    ticker="IMOEXF",
                    class_code="SPBFUT",
                    interval_minutes=60,
                    candle_timeframe="H1",
                    strategies=["tema"],
                    trade_mode="both",
                    use_ma=False,
                    use_macd=False,
                    use_rsi=False,
                    use_tema=True,
                    use_candle_subscription=False,
                    clear_console=False,
                    workdir=tmpdir,
                    adapter=adapter,
                    broker="bcs",
                )

            bot.ensure_valid_token = MagicMock(return_value=True)
            bot.reconcile_active_orders = MagicMock()
            bot.save_state = MagicMock()
            bot.get_current_price = MagicMock(return_value=2750.0)
            bot.is_market_open = MagicMock(return_value=False)
            bot.check_signal = MagicMock(return_value="SELL")
            bot._pending_bar_close_sync_key = None

            records: List[str] = []

            class _CaptureHandler(logging.Handler):
                def emit(self, record):
                    msg = record.getMessage()
                    if "Торговая сессия закрыта. Сигнал" in msg:
                        records.append(msg)

            from trading_bot.ma_bot import logger as ma_logger
            handler = _CaptureHandler()
            ma_logger.addHandler(handler)
            try:
                base_ts = time.time()
                # Прогоняем 5 тиков, сдвигая время на +600с и часовой бакет на +1ч каждый раз (имитация ночи)
                for i in range(5):
                    fake_now = base_ts + i * 600.0
                    fake_bucket = f"2025-12-26T0{i}:00:00Z"
                    with patch("trading_bot.ma_bot.time_module.time", return_value=fake_now), \
                         patch.object(bot, "_get_current_bucket_time", return_value=fake_bucket):
                        bot.run_tick()

                self.assertEqual(len(records), 1, f"Ожидалась ровно 1 запись за ночь, получено {len(records)}: {records}")
                self.assertIsNotNone(bot.deferred_order)
                self.assertEqual(bot.deferred_order.get("reason"), "SIGNAL_OUTSIDE_SESSION")

                # При открытии и последующем закрытии сессии предупреждение снова выводится ровно 1 раз
                bot.is_market_open = MagicMock(return_value=True)
                bot.check_signal = MagicMock(return_value=None)
                bot.clear_deferred_order("test reset")
                bot.run_tick()

                bot.is_market_open = MagicMock(return_value=False)
                bot.check_signal = MagicMock(return_value="BUY")
                bot.run_tick()
                bot.run_tick()
                self.assertEqual(len(records), 2)
            finally:
                ma_logger.removeHandler(handler)


if __name__ == "__main__":
    unittest.main()
