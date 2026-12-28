# -*- coding: utf-8 -*-
"""
Тест-страж Этапа 7 (CPU-оптимизации от 16.12):
1. Запрещает возврат жёсткого `127.0.0.1:3000` / `localhost:3000` в Python-коде.
2. Проверяет наличие ключевых CPU-правок в Node, фронте и Python.
3. Проверяет negative cache (30 с), общую сессию, timeout=(2, 3) и inflight-дедупликацию
   в trading_bot.utils.get_moex_trading_status.
4. Проверяет PORT и троттлинг отправки state в Node (значимые поля или раз в 15 с)
   в martingale_v3.LongBot.save_state.
"""

from __future__ import annotations

import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import martingale_v3
from trading_bot import utils as tb_utils

REPO_ROOT = Path(__file__).resolve().parent.parent


class CpuOptimizationsRegressionGuardTest(unittest.TestCase):
    def test_no_hardcoded_localhost_3000_in_python_code(self) -> None:
        py_files = list(REPO_ROOT.glob("*.py")) + list((REPO_ROOT / "trading_bot").rglob("*.py"))
        offenders = []
        for path in py_files:
            if "__pycache__" in path.parts:
                continue
            text = path.read_text(encoding="utf-8", errors="ignore")
            for idx, line in enumerate(text.splitlines(), start=1):
                if "127.0.0.1:3000" in line or "localhost:3000" in line:
                    offenders.append(f"{path.relative_to(REPO_ROOT)}:{idx}: {line.strip()}")
        self.assertEqual(offenders, [], f"Found hardcoded :3000 URL in Python code: {offenders}")

    def test_cpu_optimization_markers_present(self) -> None:
        checks = [
            ("src/server/apiRouter.ts", "orphanScanCache"),
            ("src/server/botProcessManager.ts", "getBotProcessStatusCached"),
            ("src/server/botProcessManager.ts", "32 * 1024"),
            ("src/App.tsx", "document.hidden"),
            ("src/components/Dashboard/LogsDrawer.tsx", "document.hidden"),
            ("trading_bot/utils.py", "_MOEX_STATUS_FAIL"),
            ("martingale_v3.py", "os.environ.get('PORT')"),
            ("trading_bot/candle_store.py", "_PREFIX_CACHE_MAX = 1024"),
        ]
        for rel_path, marker in checks:
            content = (REPO_ROOT / rel_path).read_text(encoding="utf-8")
            self.assertIn(marker, content, f"Missing CPU optimization marker '{marker}' in {rel_path}")


class MoexStatusCacheAndDedupTest(unittest.TestCase):
    def setUp(self) -> None:
        tb_utils._MOEX_STATUS_CACHE.clear()
        tb_utils._MOEX_STATUS_FAIL.clear()
        tb_utils._MOEX_STATUS_INFLIGHT.clear()
        self._orig_session = tb_utils._MOEX_STATUS_SESSION

    def tearDown(self) -> None:
        tb_utils._MOEX_STATUS_CACHE.clear()
        tb_utils._MOEX_STATUS_FAIL.clear()
        tb_utils._MOEX_STATUS_INFLIGHT.clear()
        tb_utils._MOEX_STATUS_SESSION = self._orig_session

    def test_negative_cache_suppresses_repeated_errors_and_recovers(self) -> None:
        calls = []

        class _FailingSession:
            def get(self, url, timeout=None):
                calls.append((url, timeout))
                raise ConnectionError("MOEX ISS unreachable")

        tb_utils._MOEX_STATUS_SESSION = _FailingSession()

        # Первый вызов пытается сходить в ISS и запоминает ошибку на 30 с
        res1 = tb_utils.get_moex_trading_status("SBER", "TQBR")
        self.assertEqual(res1, (None, None))
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][1], (2, 3))

        # Следующие 50 вызовов в пределах 30 с не делают ни одного HTTP-запроса
        for _ in range(50):
            self.assertEqual(tb_utils.get_moex_trading_status("SBER", "TQBR"), (None, None))
        self.assertEqual(len(calls), 1)

        # После истечения TTL ошибки и восстановления ISS кэш обновляется успешно
        tb_utils._MOEX_STATUS_FAIL["SBER_tqbr"] -= 60.0

        class _OkResp:
            status_code = 200
            headers = {}

            def json(self):
                return {
                    "marketdata": {
                        "columns": ["TRADINGSTATUS", "TRADINGSESSION"],
                        "data": [["T", "1"]],
                    }
                }

        class _OkSession:
            def get(self, url, timeout=None):
                calls.append((url, timeout))
                return _OkResp()

        tb_utils._MOEX_STATUS_SESSION = _OkSession()
        res_ok = tb_utils.get_moex_trading_status("SBER", "TQBR")
        self.assertEqual(res_ok, ("T", "1"))
        self.assertEqual(len(calls), 2)
        self.assertNotIn("SBER_tqbr", tb_utils._MOEX_STATUS_FAIL)

    def test_inflight_dedup_prevents_concurrent_duplicate_requests(self) -> None:
        entered = threading.Event()
        release = threading.Event()
        call_count = 0
        lock = threading.Lock()

        class _SlowOkResp:
            status_code = 200
            headers = {}

            def json(self):
                return {
                    "marketdata": {
                        "columns": ["TRADINGSTATUS", "TRADINGSESSION"],
                        "data": [["T", "1"]],
                    }
                }

        class _SlowSession:
            def get(self, url, timeout=None):
                nonlocal call_count
                with lock:
                    call_count += 1
                entered.set()
                release.wait(timeout=2.0)
                return _SlowOkResp()

        tb_utils._MOEX_STATUS_SESSION = _SlowSession()

        results = []
        t1 = threading.Thread(target=lambda: results.append(tb_utils.get_moex_trading_status("GAZP", "TQBR")))
        t1.start()
        self.assertTrue(entered.wait(timeout=2.0))

        # Второй поток не ждёт и не шлёт дублирующий HTTP-запрос
        t0 = time.monotonic()
        r2 = tb_utils.get_moex_trading_status("GAZP", "TQBR")
        elapsed = time.monotonic() - t0
        self.assertEqual(r2, (None, None))
        self.assertLess(elapsed, 0.2)

        release.set()
        t1.join(timeout=2.0)
        self.assertEqual(call_count, 1)
        self.assertEqual(results, [("T", "1")])


class MartingaleStateSyncThrottleTest(unittest.TestCase):
    def test_internal_api_port_reads_env_safely(self) -> None:
        with patch.dict(os.environ, {"PORT": "4567"}):
            self.assertEqual(martingale_v3.LongBot._get_internal_api_port(), 4567)
        with patch.dict(os.environ, {"PORT": ""}):
            self.assertEqual(martingale_v3.LongBot._get_internal_api_port(), 3000)
        with patch.dict(os.environ, {"PORT": "99999"}):
            self.assertEqual(martingale_v3.LongBot._get_internal_api_port(), 3000)
        with patch.dict(os.environ, {"PORT": "not-a-port"}):
            self.assertEqual(martingale_v3.LongBot._get_internal_api_port(), 3000)

    def test_save_state_throttles_node_sync_to_meaningful_changes_or_15s(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            bot = martingale_v3.LongBot.__new__(martingale_v3.LongBot)
            bot.backtest_mode = False
            bot.workdir = tmpdir
            bot.bot_id = "test_bot_sync_1"
            bot.ticker = "SBER"
            bot.name = "Test SBER"
            bot.E = 50000.0
            bot.P = 1.0
            bot.Z = 0.8
            bot.C = 0.8
            bot.order_type = "market"
            bot._configured_order_type = "market"
            bot.effective_order_type = lambda: "market"
            bot.start_amount = 0.0
            bot.start_lots = 0
            bot.account_id = ""
            bot.position_open = False
            bot.current_step = 0
            bot.current_quantity = 0
            bot.average_price = 0.0
            bot.current_invested = 0.0
            bot.last_trade_price = 0.0
            bot.last_trade_quantity = 0
            bot.total_realized_profit = 0.0
            bot.cycles_completed = 0
            bot.cached_price = 300.0
            bot.price_source = "moex_iss"
            bot.bcs_ws_client = None
            bot.scale = 2
            bot.last_order_id = ""
            bot.last_trade_at = None
            bot.pending_averaging_client_order_id = None
            bot.pending_averaging_order = None
            bot.pending_tp_order = None
            bot.network_error_count = 0
            bot.broker = "paper"
            bot.adapter = None
            bot.paper_mode = True
            bot._last_schedule_reason = "Основная сессия"
            bot.preflight_passed = True
            bot.pnl_bug_20261102_fixed = True

            posted_urls = []

            class _DummyResp:
                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    return False

            def _fake_urlopen(req, timeout=None):
                posted_urls.append(req.full_url)
                return _DummyResp()

            with patch.dict(os.environ, {"PORT": "4123"}), patch(
                "urllib.request.urlopen", side_effect=_fake_urlopen
            ):
                # 1. Первый вызов отправляет состояние на порт из PORT
                bot.save_state()
                self.assertEqual(len(posted_urls), 1)
                self.assertEqual(
                    posted_urls[0],
                    "http://127.0.0.1:4123/api/internal/bots/test_bot_sync_1/state",
                )

                # 2. Изменение только last_price / market_status / price_source не шлёт HTTP в пределах 15 с
                bot.cached_price = 301.25
                bot._last_schedule_reason = "Вечерняя сессия"
                bot.price_source = "ws"
                bot.save_state()
                bot.cached_price = 302.50
                bot.save_state()
                self.assertEqual(len(posted_urls), 1)

                # 3. Изменение значимого поля (позиции) шлёт HTTP немедленно
                bot.position_open = True
                bot.current_quantity = 10
                bot.save_state()
                self.assertEqual(len(posted_urls), 2)

                # 4. Через >= 15 с при неизменных значимых полях выполняется периодическая синхронизация
                bot._last_node_sync_ts -= 16.0
                bot.save_state()
                self.assertEqual(len(posted_urls), 3)


if __name__ == "__main__":
    unittest.main()
