import unittest
from martingale_v3 import LongBot
from trading_bot.adapters.base import TickerInfo
from trading_bot.adapters.backtest_adapter import BacktestExchangeAdapter
from trading_bot.backtest_engine import _build_antigeil_config


class TestAntigeilRiskMode(unittest.TestCase):
    def _make_bot(self, price=100.0, **overrides):
        wallet = float(overrides.get("E", 100000.0))
        ticker_info = TickerInfo(
            ticker="TEST",
            class_code="TQBR",
            lot_size=1,
            price_step=0.01,
            price_scale=2,
        )
        adapter = BacktestExchangeAdapter(
            ticker_info=ticker_info,
            initial_cash=wallet,
            mode="m1_fast",
            commission_rate=0.0,
            spread_steps=0,
            respect_moex_schedule=False,
        )
        adapter.update_market_price(price)

        config = {
            "ticker": "TEST",
            "E": wallet,
            "C": 0.8,
            "P": 1.5,
            "Z": 0.8,
            "orderType": "market",
            "backtest_mode": True,
        }
        config.update(overrides)
        bot = LongBot(
            config,
            token="",
            bot_id="test_bot",
            user_id="test",
            adapter=adapter,
            backtest_mode=True,
        )
        bot.lot_size = 1
        bot.price_step = 0.01
        bot.scale = 2
        bot.cached_price = price
        bot.preflight_passed = True
        bot.check_schedule = lambda: (True, "open")
        return bot, adapter

    def test_low_risk_defaults_preserved(self):
        bot, _ = self._make_bot(riskMode="low", E=100000.0, C=0.8, P=1.5, Z=0.8)
        self.assertEqual(bot.risk_mode, "low")
        self.assertEqual(bot.max_steps, 0)
        self.assertAlmostEqual(bot.C, 0.8)
        self.assertAlmostEqual(bot.P, 1.5)
        self.assertAlmostEqual(bot.Z, 0.8)
        # 5% of 100,000 = 5,000
        self.assertAlmostEqual(bot.calculate_initial_m(100.0), 5000.0)

        # Mid tier: 10% for 20,000
        bot_mid, _ = self._make_bot(riskMode="low", E=20000.0)
        self.assertAlmostEqual(bot_mid.calculate_initial_m(100.0), 2000.0)

        # Small tier: 20% for 5,000
        bot_small, _ = self._make_bot(riskMode="low", E=5000.0)
        self.assertAlmostEqual(bot_small.calculate_initial_m(100.0), 1000.0)

    def test_high_risk_init_and_clamping(self):
        # Deliberately pass low-risk C/P/Z — high mode must enforce C=1.0, P in [5, 20], Z in [5, 30]
        bot, _ = self._make_bot(riskMode="high", E=100000.0, C=0.5, P=1.5, Z=0.8)
        self.assertEqual(bot.risk_mode, "high")
        self.assertEqual(bot.max_steps, 4)
        self.assertAlmostEqual(bot.C, 1.0)
        self.assertAlmostEqual(bot.P, 5.0)
        self.assertAlmostEqual(bot.Z, 5.0)
        # Strictly 20% even at E=100,000
        self.assertAlmostEqual(bot.calculate_initial_m(100.0), 20000.0)

        # Upper bounds clamping
        bot_upper, _ = self._make_bot(riskMode="high", P=50.0, Z=80.0, C=0.2)
        self.assertAlmostEqual(bot_upper.C, 1.0)
        self.assertAlmostEqual(bot_upper.P, 20.0)
        self.assertAlmostEqual(bot_upper.Z, 30.0)

    def test_high_risk_stops_at_4_averagings(self):
        bot, adapter = self._make_bot(price=100.0, riskMode="high", E=100000.0, C=1.0, P=10.0, Z=10.0)
        # Start purchase at 100.0 -> 20,000 RUB = 200 shares
        bot.run_tick()
        self.assertEqual(bot.current_step, 0)
        self.assertEqual(bot.current_quantity, 200)
        self.assertAlmostEqual(bot.current_invested, 20000.0)

        # Trigger 4 consecutive drops of 11% each (> 10% threshold)
        price = 100.0
        for expected_step in range(1, 5):
            price = round(price * 0.89, 2)
            adapter.update_market_price(price)
            bot.run_tick()
            self.assertEqual(bot.current_step, expected_step)

        qty_at_step_4 = bot.current_quantity
        invested_at_step_4 = bot.current_invested

        # 5th drop MUST NOT trigger another averaging even if extra cash is injected
        adapter.cash += 50000.0
        adapter.update_market_price(round(price * 0.80, 2))
        bot.run_tick()
        self.assertEqual(bot.current_step, 4)
        self.assertEqual(bot.current_quantity, qty_at_step_4)
        self.assertAlmostEqual(bot.current_invested, invested_at_step_4)

    def test_high_risk_does_not_cancel_pending_tp_after_max_steps(self):
        bot, adapter = self._make_bot(price=55.0, riskMode="high", E=100000.0, C=1.0, P=10.0, Z=10.0, orderType="limit")
        bot.position_open = True
        bot.current_quantity = 1000
        bot.average_price = 80.0
        bot.current_invested = 80000.0
        bot.last_trade_price = 70.0
        bot.last_trade_capital = 20000.0
        bot.current_step = 4
        bot.pending_tp_order = {"order_id": "tp-123", "price": 88.0, "qty": 1000}

        bot._reconcile_pending_orders = lambda: None
        cancelled = []
        bot._cancel_pending_tp_order = lambda reason="": cancelled.append(reason)

        # Price drops well below 70 * 0.90 = 63 -> must NOT cancel TP order because step 4 == max_steps
        adapter.update_market_price(55.0)
        bot.run_tick()
        self.assertEqual(cancelled, [])
        self.assertIsNotNone(bot.pending_tp_order)

    def test_backtest_engine_builds_high_risk_config(self):
        cfg = _build_antigeil_config({"ticker": "SBER", "E": 50000, "riskMode": "high", "C": 0.4, "P": 12.0, "Z": 25.0})
        self.assertEqual(cfg["riskMode"], "high")
        self.assertEqual(cfg["C"], 1.0)
        self.assertEqual(cfg["P"], 12.0)
        self.assertEqual(cfg["Z"], 25.0)

        cfg_low = _build_antigeil_config({"ticker": "SBER", "E": 50000, "C": 0.6, "P": 2.0, "Z": 1.0})
        self.assertEqual(cfg_low["riskMode"], "low")
        self.assertEqual(cfg_low["C"], 0.6)
        self.assertEqual(cfg_low["P"], 2.0)
        self.assertEqual(cfg_low["Z"], 1.0)


if __name__ == "__main__":
    unittest.main()
