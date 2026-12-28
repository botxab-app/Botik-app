import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from adapters.base import OrderResult, OrderSide, OrderStatus, TickerInfo
from candle_store import CandleStore, candle_key
from futures_bot import FuturesBot


def _make_candle(dt: datetime, price: float, volume: int = 100):
    return {
        "time": dt.strftime("%Y-%m-%dT%H:%M:%S"),
        "open": price,
        "high": price + 1.0,
        "low": price - 1.0,
        "close": price,
        "volume": volume,
    }


def _build_vbh7_candles(start_dt: datetime, count: int = 40):
    """Серия свечей VBH7 около 5409 ₽ с разворотом TEMA вверх на последнем баре."""
    candles = []
    for i in range(count - 2):
        dt = start_dt + timedelta(minutes=5 * i)
        candles.append(_make_candle(dt, 5480.0 - i * 2.0))
    base_p = 5480.0 - (count - 3) * 2.0
    candles.append(_make_candle(start_dt + timedelta(minutes=5 * (count - 2)), base_p - 4.0))
    candles.append(_make_candle(start_dt + timedelta(minutes=5 * (count - 1)), 5409.0))
    return candles


class _ScenarioBrokerAdapter:
    """Симулятор реального брокера (Финам/Т-Банк) для сквозного регрессионного сценария этапов 1–5."""

    def __init__(self, broker_id="finam", candles=None):
        self.broker_id = broker_id
        self.auth_ok = True
        self.auth_calls = 0
        self.broker_margin_buy = 2800.0
        self.broker_margin_sell = 2900.0
        self.return_none_margin = False
        self.best_bid = 5408.0
        self.best_ask = 5410.0
        self.last_price = 5409.0
        self.candles = list(candles or [])
        self.limit_orders = []
        self.market_orders = []
        self.cancelled_orders = []

    def authenticate(self):
        self.auth_calls += 1
        return self.auth_ok

    def get_auth_backoff_remaining(self):
        return 0.0 if self.auth_ok else 10.0

    def get_ticker_info(self, ticker, class_code="SPBFUT"):
        return TickerInfo(
            ticker=ticker,
            class_code=class_code,
            lot_size=1,
            price_step=1.0,
            price_scale=2,
            step_price=1.0,
            initial_margin_buy=None if self.return_none_margin else self.broker_margin_buy,
            initial_margin_sell=None if self.return_none_margin else self.broker_margin_sell,
        )

    def get_best_bid_ask(self, ticker, class_code="SPBFUT"):
        if self.best_bid and self.best_ask:
            return (self.best_bid, self.best_ask)
        return None

    def get_ticker_price(self, ticker, class_code="SPBFUT"):
        return self.last_price

    def get_candles(self, ticker, interval_minutes, count):
        return list(self.candles[-count:])

    def get_balance(self):
        return 50000.0

    def get_positions(self):
        return []

    def get_active_orders(self, ticker=None):
        return []

    def place_limit_order(self, ticker, side, quantity, price, client_order_id=None):
        oid = f"lim_{len(self.limit_orders) + 1}"
        cid = client_order_id or f"cid_{len(self.limit_orders) + 1}"
        self.limit_orders.append({
            "order_id": oid,
            "client_order_id": cid,
            "ticker": ticker,
            "side": side,
            "quantity": quantity,
            "price": price,
        })
        return OrderResult(
            success=True,
            order_id=oid,
            client_order_id=cid,
            status=OrderStatus.NEW,
            avg_price=price,
        )

    def place_market_order(self, ticker, side, quantity, client_order_id=None):
        oid = f"mkt_{len(self.market_orders) + 1}"
        cid = client_order_id or f"mcid_{len(self.market_orders) + 1}"
        self.market_orders.append({
            "order_id": oid,
            "client_order_id": cid,
            "ticker": ticker,
            "side": side,
            "quantity": quantity,
        })
        return OrderResult(
            success=True,
            order_id=oid,
            client_order_id=cid,
            status=OrderStatus.FILLED,
            executed_qty=quantity,
            avg_price=self.last_price,
        )

    def cancel_order(self, order_id, client_order_id=None):
        self.cancelled_orders.append(order_id)
        return True


class TestStage6EndToEndRegression(unittest.TestCase):
    def test_vbh7_full_incident_lifecycle_stages_1_to_5(self):
        """
        Сквозной регрессионный тест инцидента VBH7 (все 5 этапов вместе):
          1) Потеря авторизации Финам -> recovery_mode (нет «зомби-бота»), восстановление без спама.
          2) Ночной сброс ГО -> сохранено последнее брокерское ГО 2800 ₽ без подстановки MOEX ISS.
          3) Аномальная стартовая котировка 5722 ₽ отклоняется -> Bias ждёт свежий стакан 5408/5410.
          4) Вход LONG на фьючерсе идёт строго пассивно (Maker: BUY по Bid 5408.0),
             защитный ADVERSE-EXIT — агрессивно (Taker: SELL по Bid 5408.0 / сдвиг 1–2 шага при chasing),
             штатный выход — пассивно (Maker: SELL по Ask 5410.0).
          5) Смена свечи с потерянным _tracked_open_bar_key ждёт подтверждения bar_close REST,
             и только после ответа REST выдаёт сигнал TEMA.
        """
        start_dt = datetime(2026, 4, 8, 10, 0, 0)
        candles = _build_vbh7_candles(start_dt, count=40)
        adapter = _ScenarioBrokerAdapter(broker_id="finam", candles=candles)

        with tempfile.TemporaryDirectory() as tmpdir:
            bot = FuturesBot.__new__(FuturesBot)
            bot.bot_id = "e2e_vbh7"
            bot.user_id = "u_e2e"
            bot.name = "VBH7 E2E"
            bot.bot_type = "futures"
            bot.ticker = "VBH7"
            bot.class_code = "SPBFUT"
            bot.broker_id = "finam"
            bot.broker_name = "Финам"
            bot.adapter = adapter
            bot.paper_trading = False
            bot.backtest_mode = False
            bot.closed_candles_only = False
            bot.interval_minutes = 5
            bot.candle_timeframe = "M5"
            bot.order_type = "market"
            bot.trade_mode = "both"
            bot.capital_usage_percent = 50.0
            bot.futures_max_position_pct = 80.0
            bot.lot_size = 1
            bot.minimum_step = 1.0
            bot.price_step = 1.0
            bot.price_scale = 2
            bot.step_price = 1.0
            bot.initial_margin_buy = 2800.0
            bot.initial_margin_sell = 2900.0
            bot._initial_margin_source = "broker"
            bot._broker_margin_stale = False
            bot._last_valid_broker_margin_buy = 2800.0
            bot._last_valid_broker_margin_sell = 2900.0
            bot._last_valid_broker_margin_ts = time.time()
            bot._last_spec_refresh_ts = 0.0
            bot._last_spec_refresh_attempt_ts = 0.0
            bot._last_spec_refresh_slot = None
            bot.expiration_date = None
            bot.state_file = os.path.join(tmpdir, "state.json")

            # Поля состояния подключения (Этап 1)
            bot.ws_connected = False
            bot.orders_stream_connected = False
            bot.execution_stream_connected = False
            bot._last_periodic_portfolio_sync = 999999.0
            bot._recovery_cooldown_until = 0.0
            bot._recovery_config = {"recovery_success_cooldown": 60}
            bot._connection_state = {
                "status": "connected",
                "recovery_mode": False,
                "disconnect_start": None,
                "reconnect_attempts": 0,
                "consecutive_failures": 0,
                "last_success_time": 0.0,
                "position_frozen": False,
            }
            bot._save_recovery_snapshot = MagicMock()
            bot.ensure_valid_token = lambda: adapter.auth_ok
            bot.candle_subscriber = MagicMock(
                is_connected=False,
                orders_stream_connected=False,
                trades_stream_connected=False,
            )

            # Поля цены и стакана (Этапы 3–4)
            bot.cached_price = 5409.0
            bot.last_price_fetch = time.time()
            bot.cached_bid = None
            bot.cached_ask = None
            bot.cached_spread = 0.0
            bot.order_book_update_time = 0.0
            bot._last_stream_price_ts = 0.0
            bot._bot_started_ts = time.time()
            bot._bias_warmup_timeout_sec = 25.0
            bot._price_outlier_streak = 0
            bot._price_outlier_last = None
            bot._last_price_guard_log_ts = 0.0
            bot._last_chase_count = 0
            bot._next_order_context = None
            bot._last_close_reason = None

            # Поля позиций и ордеров
            bot.position_open = False
            bot.short_position_open = False
            bot.current_quantity = 0.0
            bot.short_quantity = 0.0
            bot.average_price = 0.0
            bot.short_average_price = 0.0
            bot.current_invested = 0.0
            bot.realized_pl = 0.0
            bot.active_orders = []
            bot._active_order_meta = {}
            bot.deferred_order = None
            bot.pending_signal = None
            bot.capital = 50000.0
            bot.available_balance = 50000.0

            # Поля свечей и TEMA (Этап 5)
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
            bot.use_ma_cross = False
            bot.use_macd = False
            bot.use_macd_hist = False
            bot.use_rsi = False
            bot.use_elliott_wave = False
            bot.use_divergence = False
            bot.fast_period = 5
            bot.slow_period = 10
            bot.fast_ma = bot.slow_ma = bot.prev_fast_ma = bot.prev_slow_ma = None
            bot.macd_line = bot.signal_line = bot.prev_macd_line = bot.prev_signal_line = None
            bot.rsi_value = bot.prev_rsi_value = None
            bot._macd_confirmed_side = bot._ma_confirmed_side = None
            bot._latched_macd_signal = bot._latched_ma_signal = None
            bot._last_elliott_eval_bar_key = None

            last_bar_key = candle_key(candles[-1])
            bot.store = CandleStore(max_candles=600, allow_live_extra=True)
            bot.store.bulk_load(candles, open_bar_key=last_bar_key)
            bot.candles = bot.store.valid_candles()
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
            bot.is_market_open = lambda: True
            bot.save_state = lambda: None
            bot._get_bot_label = lambda: "E2E-VBH7"
            bot._is_weekly_timeframe = lambda: False
            bot._get_required_history_candles = lambda: 600
            bot._get_tema_flat_deadband = lambda: 1e-6
            bot.get_candles = adapter.get_candles
            bot.get_balance = lambda force_update=False: 50000.0
            bot.sync_position = lambda force=False: None
            bot.has_pending_buy_orders = lambda: False
            bot.has_pending_sell_orders = lambda: False
            bot.cancel_orders_by_side = lambda side: None
            bot.is_in_clearing_or_buffer = lambda: (False, "")

            # --- ШАГ 1 (Этап 1): Сбой авторизации Финам -> recovery_mode без зомби-зависания ---
            adapter.auth_ok = False
            with patch("ma_bot.emit_trading_event"):
                conn_ok = bot._check_and_handle_connection()
            self.assertFalse(conn_ok)
            self.assertTrue(bot._connection_state["recovery_mode"])
            self.assertIsNotNone(bot._connection_state["disconnect_start"])

            # Восстановление связи и потоков
            adapter.auth_ok = True
            bot.candle_subscriber.is_connected = True
            bot.candle_subscriber.orders_stream_connected = True
            bot.candle_subscriber.trades_stream_connected = True
            with patch("ma_bot.emit_trading_event"):
                conn_ok2 = bot._check_and_handle_connection()
            self.assertTrue(conn_ok2)
            self.assertFalse(bot._connection_state["recovery_mode"])
            self.assertTrue(bot.ws_connected)

            # --- ШАГ 2 (Этап 2): Ночной клиринг — брокер вернул ГО=None; сохраняется брокерское ГО 2800 ₽ ---
            adapter.return_none_margin = True
            with patch("futures_bot.get_futures_spec_moex", return_value={"initial_margin": 12500.0, "step_price": 1.0, "price_step": 1.0}):
                bot.refresh_futures_spec(force=True)
            self.assertEqual(bot.initial_margin_buy, 2800.0)
            self.assertEqual(bot.initial_margin_sell, 2900.0)
            self.assertEqual(bot._initial_margin_source, "broker_cached")
            self.assertTrue(bot._broker_margin_stale)

            # После клиринга брокер снова возвращает актуальное ГО
            adapter.return_none_margin = False
            bot.refresh_futures_spec(force=True)
            self.assertFalse(bot._broker_margin_stale)
            self.assertEqual(bot._initial_margin_source, "broker")
            self.assertEqual(bot.initial_margin_buy, 2800.0)

            # --- ШАГ 3 (Этап 3): Аномальная цена 5722 отклоняется, Bias ждёт валидный стакан ---
            bot._on_price_update(5722.0)
            self.assertEqual(bot.cached_price, 5409.0)
            ready_before, _ = bot._is_bias_market_data_ready()
            self.assertFalse(ready_before)

            # Приходит валидный двухсторонний стакан 5408 / 5410 -> Bias готов
            bot.cached_bid = 5408.0
            bot.cached_ask = 5410.0
            bot.order_book_update_time = time.time()
            ready_after, _ = bot._is_bias_market_data_ready()
            self.assertTrue(ready_after)

            # --- ШАГ 4 (Этап 4): Вариант 2 — пассивный вход/выход Maker vs агрессивный защитный Taker ---
            self.assertTrue(bot._is_futures_maker_policy_active())
            self.assertTrue(bot._is_emergency_protective_exit_reason("adverse_exit"))
            self.assertFalse(bot._is_emergency_protective_exit_reason("tema_flat_exit"))

            # Вход LONG -> Maker #1 внутри 2-тикового спреда (Bid+1 = 5409.0 < Ask 5410.0)
            entry_price = bot.get_execution_limit_price("buy", passive=True)
            self.assertEqual(entry_price, 5409.0)

            # Штатный выход из LONG -> Maker #1 внутри 2-тикового спреда (Ask-1 = 5409.0 > Bid 5408.0)
            norm_exit_price = bot.get_execution_limit_price("sell", passive=True)
            self.assertEqual(norm_exit_price, 5409.0)

            # Защитный выход ADVERSE-EXIT из LONG -> агрессивно SELL по Bid (5408.0), а при перестановке chasing -> 5407.0 / 5406.0
            prot_exit_0 = bot.get_execution_limit_price("sell", passive=False, aggressive_ticks=0)
            prot_exit_2 = bot.get_execution_limit_price("sell", passive=False, aggressive_ticks=2)
            self.assertEqual(prot_exit_0, 5408.0)
            self.assertEqual(prot_exit_2, 5406.0)

            # --- ШАГ 5 (Этап 5): Смена бара с потерянным _tracked_open_bar_key ждёт REST bar_close ---
            next_bar_str = (start_dt + timedelta(minutes=5 * 40)).strftime("%Y-%m-%dT%H:%M:%S")
            next_bar_key = candle_key({"time": next_bar_str})
            bot._tracked_open_bar_key = None
            bot._get_current_bucket_time = lambda: next_bar_str
            bot._is_bar_key_open = lambda k, assume_market_open=False: (k >= next_bar_key)

            bot._update_live_candle(5411.0)
            self.assertEqual(bot._pending_bar_close_sync_key, last_bar_key)
            self.assertIsNone(bot.check_signal_tema())  # Заблокирован до подтверждения REST!

            # Приходит подтверждение bar_close от REST -> сигнал TEMA разблокируется и выдаёт BUY
            ok_sync = bot._sync_bcs_historical_candles(
                reason="bar_close",
                tail_count=50,
                expected_closed_key=last_bar_key,
            )
            self.assertTrue(ok_sync)
            self.assertIsNone(bot._pending_bar_close_sync_key)
            self.assertEqual(bot._last_synced_closed_bar_key, last_bar_key)
            self.assertEqual(bot.check_signal_tema(), "BUY")


if __name__ == "__main__":
    unittest.main()
