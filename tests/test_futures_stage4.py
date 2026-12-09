import os
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

import robot_host
import multik_runner
import futures_runner
from tests.test_futures_stage3 import FakeFuturesAdapter


class TestFuturesStage4(unittest.TestCase):
    def test_api_config_to_robot_spec_futures(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = {
                "id": "fut-bot-1",
                "botType": "futures",
                "ticker": "SiH7",
                "classCode": "SPBFUT",
                "broker": "tbank",
                "brokerAccountId": "acc-42",
                "userId": "user-1",
                "timeframe": "M15",
                "tradeMode": "both",
                "strategies": ["ma_cross", "rsi"],
                "signalCombineMode": "all",
                "maxPositionPercent": 35,
                "dailyLossLimit": 2500,
                "maxContracts": 7,
                "closeBeforeExpirationDays": 2,
                "autoCloseOnExpiration": True,
                "avoidClearingMinutes": 5,
                "fallbackStepPrice": 11.5,
                "fallbackInitialMargin": 15000.0,
            }
            client_cfg, spec = robot_host.api_config_to_robot_spec(cfg, "tok_secret_1234567890123456", tmpdir)
            self.assertEqual(client_cfg["broker"], "tinkoff")
            self.assertEqual(client_cfg["account_id"], "acc-42")
            self.assertEqual(spec["type"], "futures")
            self.assertEqual(spec["ticker"], "SIH7")
            self.assertIn("Futures", spec["name"])

            params = spec["params"]
            self.assertEqual(params["class_code"], "SPBFUT")
            self.assertEqual(params["max_contracts"], 7)
            self.assertEqual(params["close_before_expiration_days"], 2)
            self.assertTrue(params["auto_close_on_expiration"])
            self.assertEqual(params["avoid_clearing_minutes"], 5)
            self.assertEqual(params["fallback_step_price"], 11.5)
            self.assertEqual(params["fallback_initial_margin"], 15000.0)
            self.assertEqual(params["daily_loss_limit_rub"], 2500.0)
            self.assertEqual(params["interval_minutes"], 15)
            self.assertTrue(params["use_ma"])
            self.assertTrue(params["use_rsi"])

    def test_robot_host_builds_and_instantiates_hosted_futures_bot(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            mods = robot_host.RobotModules(ROOT_DIR, need_ma=True, need_mg=False, need_futures=True)
            self.assertIsNotNone(mods.HostedFuturesBot)
            self.assertIn(mods.fut_mod.logger, mods.robot_loggers())

            cfg = {
                "id": "fut-host-1",
                "botType": "futures",
                "ticker": "RIH7",
                "broker": "paper",
                "timeframe": "M5",
                "strategies": ["ma_cross"],
                "maxContracts": 4,
                "closeBeforeExpirationDays": 3,
                "autoCloseOnExpiration": True,
                "avoidClearingMinutes": 4,
            }
            client_cfg, spec = robot_host.api_config_to_robot_spec(cfg, "", tmpdir)
            ctx = robot_host.ClientContext(client_cfg, "", tmpdir, share_adapter=False, mods=mods)
            gate = robot_host.StartGate(rate_per_sec=100, max_concurrent=10)
            runner = robot_host.RobotRunner(ctx, spec, mods, gate, tmpdir)

            self.assertEqual(runner.type, "futures")
            self.assertEqual(runner._run_name, "run")
            self.assertEqual(runner._stop_attr, "is_active")

            fake_adapter = FakeFuturesAdapter(ticker="RIH7", cash=200000.0)
            with patch.object(ctx, "shared_adapter", return_value=fake_adapter), \
                 patch.object(mods.HostedFuturesBot, "ensure_valid_token", return_value=True), \
                 patch.object(mods.HostedFuturesBot, "_load_historical_candles", return_value=None):
                bot = runner._factory()

            self.assertIsInstance(bot, mods.HostedFuturesBot)
            self.assertEqual(bot.bot_type, "futures")
            self.assertEqual(bot.class_code, "SPBFUT")
            self.assertEqual(bot.max_contracts, 4)
            self.assertEqual(bot.close_before_expiration_days, 3)
            self.assertTrue(bot.auto_close_on_expiration)
            self.assertEqual(bot.avoid_clearing_minutes, 4)
            self.assertIs(bot._GLOBAL_RECOVERY_LOCK, ctx.recovery_lock)

    def test_cli_runners_instantiate_futures_bot_without_running_loop(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            created = {}

            class DummyBot:
                def __init__(self, **kwargs):
                    created["kwargs"] = kwargs
                    self.is_active = True

                def set_daily_loss_limit(self, val):
                    created["daily_loss"] = val

                def save_state(self):
                    pass

                def run(self):
                    created["ran"] = True

            fake_adapter = FakeFuturesAdapter(ticker="BRF7", cash=200000.0)
            with patch.object(multik_runner, "FuturesBot", DummyBot), \
                 patch.object(multik_runner.ExchangeAdapterFactory, "create", return_value=fake_adapter), \
                 patch.object(sys, "argv", [
                     "futures_runner.py",
                     "--bot-id", "fut-cli-1",
                     "--ticker", "BRF7",
                     "--broker", "paper",
                     "--workdir", tmpdir,
                     "--max-contracts", "6",
                     "--close-before-expiration-days", "2",
                     "--auto-close-on-expiration",
                     "--avoid-clearing-minutes", "3",
                     "--fallback-step-price", "10.5",
                     "--fallback-initial-margin", "9500",
                     "--daily-loss", "1500",
                 ]):
                futures_runner.main()

            self.assertTrue(created.get("ran"))
            self.assertEqual(created.get("daily_loss"), 1500.0)
            kw = created["kwargs"]
            self.assertEqual(kw["ticker"], "BRF7")
            self.assertEqual(kw["class_code"], "SPBFUT")
            self.assertEqual(kw["max_contracts"], 6)
            self.assertEqual(kw["close_before_expiration_days"], 2)
            self.assertTrue(kw["auto_close_on_expiration"])
            self.assertEqual(kw["avoid_clearing_minutes"], 3)
            self.assertEqual(kw["fallback_step_price"], 10.5)
            self.assertEqual(kw["fallback_initial_margin"], 9500.0)
            self.assertFalse(kw["allow_min_one_contract"])

    def test_defaults_and_cli_no_auto_close_and_allow_min_one_contract(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            _, spec = robot_host.api_config_to_robot_spec(
                {
                    "id": "fut-def-1",
                    "botType": "futures",
                    "ticker": "SIM7",
                    "broker": "paper",
                },
                "",
                tmpdir,
            )
            self.assertTrue(spec["params"]["auto_close_on_expiration"])
            self.assertFalse(spec["params"]["allow_min_one_contract"])

            created = {}

            class DummyBot:
                def __init__(self, **kwargs):
                    created["kwargs"] = kwargs
                    self.is_active = True

                def set_daily_loss_limit(self, val):
                    pass

                def save_state(self):
                    pass

                def run(self):
                    pass

            fake_adapter = FakeFuturesAdapter(ticker="SIM7", cash=200000.0)
            with patch.object(multik_runner, "FuturesBot", DummyBot), \
                 patch.object(multik_runner.ExchangeAdapterFactory, "create", return_value=fake_adapter), \
                 patch.object(sys, "argv", [
                     "futures_runner.py",
                     "--bot-id", "fut-cli-2",
                     "--ticker", "SIM7",
                     "--broker", "paper",
                     "--workdir", tmpdir,
                     "--no-auto-close-on-expiration",
                     "--allow-min-one-contract",
                 ]):
                futures_runner.main()

            kw = created["kwargs"]
            self.assertFalse(kw["auto_close_on_expiration"])
            self.assertTrue(kw["allow_min_one_contract"])


if __name__ == "__main__":
    unittest.main()
