# -*- coding: utf-8 -*-
import os
import sys
import unittest
from datetime import datetime, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from trading_bot.adapters import (
    BacktestExchangeAdapter,
    ExchangeAdapterFactory,
    OrderSide,
    OrderStatus,
    TickerInfo,
)
from trading_bot.backtest_data import BacktestTick


class TestBacktestAdapter(unittest.TestCase):
    def setUp(self):
        self.info = TickerInfo(ticker="SBER", lot_size=10, price_step=0.01, price_scale=2)

    def test_factory_and_schedule(self):
        adapter = ExchangeAdapterFactory.create(
            "backtest",
            ticker_info=self.info,
            initial_cash=50000.0,
            mode="m1_fast",
            commission_rate=0.0004,
        )
        self.assertIsInstance(adapter, BacktestExchangeAdapter)
        self.assertEqual(adapter.broker_id, "backtest")

        # 02:00 MSK = 23:00 UTC (ночь -> закрыто)
        adapter.advance_time(datetime(2026, 11, 10, 23, 0, tzinfo=timezone.utc))
        self.assertFalse(adapter.is_trading_available("SBER", "market")[0])
        self.assertFalse(adapter.is_trading_available("SBER", "limit")[0])

        # 20:00 MSK = 17:00 UTC (вечерняя -> только лимитные)
        adapter.advance_time(datetime(2026, 11, 10, 17, 0, tzinfo=timezone.utc))
        self.assertFalse(adapter.is_trading_available("SBER", "market")[0])
        self.assertTrue(adapter.is_trading_available("SBER", "limit")[0])

        # 11:00 MSK = 08:00 UTC (основная -> всё доступно)
        adapter.advance_time(datetime(2026, 11, 10, 8, 0, tzinfo=timezone.utc))
        self.assertTrue(adapter.is_trading_available("SBER", "market")[0])
        self.assertTrue(adapter.is_trading_available("SBER", "limit")[0])

    def test_mode1_m1_fast_limit_matching_and_cancel(self):
        adapter = BacktestExchangeAdapter(
            ticker_info=self.info,
            initial_cash=100000.0,
            mode="m1_fast",
            commission_rate=0.001,  # 0.1% для простого счёта
        )
        adapter.update_market_price(260.0, dt_utc=datetime(2026, 11, 10, 8, 0, tzinfo=timezone.utc))

        # Лимитная покупка ниже рынка: резервирует кеш
        buy_res = adapter.place_limit_order("SBER", OrderSide.BUY, 100, 258.0, client_order_id="cid_buy_1")
        self.assertTrue(buy_res.success)
        self.assertEqual(buy_res.status, OrderStatus.NEW)
        self.assertLess(adapter.get_balance().available, 100000.0)

        # Лимитка, которую отменим: средства должны вернуться полностью
        buy_cancel = adapter.place_limit_order("SBER", OrderSide.BUY, 50, 255.0, client_order_id="cid_buy_cancel")
        self.assertTrue(adapter.cancel_order(buy_cancel.order_id, client_order_id="cid_buy_cancel"))
        self.assertEqual(adapter.get_order_status(buy_cancel.order_id).status, OrderStatus.CANCELLED)

        # Подаём бычью M1 свечу (O=259.5 -> L=257.5 -> H=262.0 -> C=261.0):
        # На L=257.5 сработает BUY LIMIT по 258.0!
        events = adapter.process_m1_bar({
            "time": "2026-11-10T08:01:00Z",
            "open": 259.5,
            "high": 262.0,
            "low": 257.5,
            "close": 261.0,
            "volume": 5000,
        })
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["filled_qty"], 100)
        self.assertEqual(events[0]["avg_price"], 258.0)

        pos_qty, pos_avg = adapter.get_position("SBER")
        self.assertEqual(pos_qty, 100.0)
        self.assertEqual(pos_avg, 258.0)

        # Ставим TP SELL LIMIT по 263.0 и подаём свечу с гэпом открытия 264.0
        tp_res = adapter.place_limit_order("SBER", OrderSide.SELL, 100, 263.0, client_order_id="cid_tp")
        self.assertEqual(tp_res.status, OrderStatus.NEW)
        adapter.process_m1_bar({
            "time": "2026-11-10T08:02:00Z",
            "open": 264.0,
            "high": 264.5,
            "low": 263.2,
            "close": 263.5,
            "volume": 2000,
        })
        st_tp = adapter.get_order_status("cid_tp")
        self.assertEqual(st_tp.status, OrderStatus.FILLED)
        self.assertEqual(st_tp.avg_price, 264.0)  # улучшение на гэпе Open
        self.assertEqual(adapter.get_position("SBER"), (0.0, 0.0))
        self.assertGreater(adapter.realized_pnl, 500.0)

    def test_mode3_ticks_real_partial_fills_and_spread(self):
        adapter = BacktestExchangeAdapter(
            ticker_info=self.info,
            initial_cash=200000.0,
            mode="ticks_real",
            commission_rate=0.0005,
            spread_steps=2,
            liquidity_factor=0.5,
        )
        t0 = datetime(2026, 11, 10, 8, 5, 0, tzinfo=timezone.utc)
        adapter.update_market_price(250.0, dt_utc=t0, side="SELL")

        # Рыночная покупка: в ticks_real учитывает спред (+2 шага = 250.02)
        mkt = adapter.place_market_order("SBER", OrderSide.BUY, 100)
        self.assertTrue(mkt.success)
        self.assertEqual(mkt.status, OrderStatus.FILLED)
        self.assertAlmostEqual(mkt.avg_price, 250.02, places=4)

        # Выставляем лимитную продажу 100 шт по 251.0
        lim_sell = adapter.place_limit_order("SBER", OrderSide.SELL, 100, 251.0)
        self.assertEqual(lim_sell.status, OrderStatus.NEW)

        # Тик 1: прошёл на точном уровне 251.0 объёмом 60 акций -> при liquidity_factor=0.5 исполнится 30 акций (PARTIALLY_FILLED)
        ev1 = adapter.process_tick(
            BacktestTick(
                ts_ms=int(t0.timestamp() * 1000) + 1000,
                time="2026-11-10T08:05:01Z",
                price=251.0,
                quantity=60,
                side="BUY",
            )
        )
        self.assertEqual(len(ev1), 1)
        self.assertEqual(ev1[0]["filled_qty"], 30)
        st1 = adapter.get_order_status(lim_sell.order_id)
        self.assertEqual(st1.status, OrderStatus.PARTIALLY_FILLED)
        self.assertEqual(st1.executed_qty, 30.0)
        self.assertEqual(adapter.get_position("SBER")[0], 70.0)

        # Тик 2: прошёл строго выше лимита (251.05) объёмом 100 акций -> добирает остаток 70 акций (FILLED)
        ev2 = adapter.process_tick(
            BacktestTick(
                ts_ms=int(t0.timestamp() * 1000) + 2000,
                time="2026-11-10T08:05:02Z",
                price=251.05,
                quantity=100,
                side="BUY",
            )
        )
        self.assertEqual(len(ev2), 1)
        self.assertEqual(ev2[0]["filled_qty"], 70)
        st2 = adapter.get_order_status(lim_sell.order_id)
        self.assertEqual(st2.status, OrderStatus.FILLED)
        self.assertEqual(st2.executed_qty, 100.0)
        self.assertEqual(adapter.get_position("SBER")[0], 0.0)

    def test_short_selling_balance_and_drawdown(self):
        adapter = BacktestExchangeAdapter(
            ticker_info=self.info,
            initial_cash=100000.0,
            mode="m1_fast",
            commission_rate=0.0,
        )
        adapter.update_market_price(100.0, dt_utc=datetime(2026, 11, 10, 8, 10, tzinfo=timezone.utc))
        adapter.record_equity_point()

        # Открываем SHORT на 400 акций (40 000 ₽)
        sh = adapter.place_market_order("SBER", OrderSide.SELL, 400)
        self.assertTrue(sh.success)
        self.assertEqual(adapter.get_position("SBER"), (-400.0, 100.0))

        # Доступная покупательная способность должна остаться ~60 000 ₽, а equity = 100 000 ₽
        bal = adapter.get_balance()
        self.assertAlmostEqual(bal.total, 100000.0, places=2)
        self.assertAlmostEqual(bal.available, 60000.0, places=2)

        # Цена выросла до 110 -> просадка по шорту -4 000 ₽ (4%)
        adapter.update_market_price(110.0, dt_utc=datetime(2026, 11, 10, 8, 11, tzinfo=timezone.utc))
        pt_dd = adapter.record_equity_point()
        self.assertAlmostEqual(pt_dd["equity"], 96000.0, places=2)
        self.assertAlmostEqual(adapter.max_drawdown_rub, 4000.0, places=2)
        self.assertAlmostEqual(adapter.max_drawdown_pct, 4.0, places=2)

        # Цена упала до 90 -> закрываем SHORT в +4 000 ₽
        adapter.update_market_price(90.0, dt_utc=datetime(2026, 11, 10, 8, 12, tzinfo=timezone.utc))
        cov = adapter.place_market_order("SBER", OrderSide.BUY, 400)
        self.assertTrue(cov.success)
        self.assertEqual(adapter.get_position("SBER"), (0.0, 0.0))
        self.assertAlmostEqual(adapter.realized_pnl, 4000.0, places=2)
        self.assertAlmostEqual(adapter.get_equity(), 104000.0, places=2)

    def test_no_lookahead_candles(self):
        warmup = [
            {"time": "2026-11-10T07:00:00Z", "open": 100, "high": 101, "low": 99, "close": 100.5, "volume": 10},
            {"time": "2026-11-10T07:05:00Z", "open": 100.5, "high": 102, "low": 100, "close": 101, "volume": 15},
        ]
        adapter = BacktestExchangeAdapter(
            ticker_info=self.info,
            warmup_candles=warmup,
            candle_timeframe_minutes=5,
        )
        self.assertEqual(len(adapter.get_candles("SBER", 5, 100)), 2)
        for m in range(5):
            adapter.append_closed_m1_candle({
                "time": f"2026-11-10T07:{10 + m:02d}:00Z",
                "open": 101 + m * 0.1,
                "high": 102,
                "low": 100.5,
                "close": 101.2 + m * 0.1,
                "volume": 20,
            })
        bars = adapter.get_candles("SBER", 5, 100)
        self.assertEqual(len(bars), 3)
        self.assertEqual(bars[-1]["time"], "2026-11-10T07:10:00Z")


if __name__ == "__main__":
    unittest.main()
