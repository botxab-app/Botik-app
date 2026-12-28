# -*- coding: utf-8 -*-
"""
Тесты Linux-самозащиты дочернего процесса бэктеста (trading_bot/backtest_engine.py):
  - парсер BACKTEST_CPU_AFFINITY
  - повышение /proc/self/oom_score_adj до 1000
  - установка prctl(PR_SET_PDEATHSIG, SIGTERM)
  - немедленный выход (exit 143) при расхождении BACKTEST_PARENT_PID (защита от сирот)
  - применение RLIMIT_CPU
  - отсутствие побочных эффектов при обычном импорте модуля
"""

import json
import os
import subprocess
import sys
import unittest

_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from trading_bot.backtest_engine import _parse_cpu_affinity_spec


class TestBacktestLinuxGuards(unittest.TestCase):
    def test_parse_cpu_affinity_spec(self):
        self.assertEqual(_parse_cpu_affinity_spec("2,3"), {2, 3})
        self.assertEqual(_parse_cpu_affinity_spec("0,2-4"), {0, 2, 3, 4})
        self.assertEqual(_parse_cpu_affinity_spec("  1 - 1 "), set())
        self.assertEqual(_parse_cpu_affinity_spec("bad,5-2,abc"), set())
        self.assertEqual(_parse_cpu_affinity_spec(""), set())

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux-only process guard test")
    def test_apply_linux_guards_in_subprocess(self):
        code = (
            "import json, os, resource; "
            "from trading_bot.backtest_engine import _apply_linux_process_guards; "
            "st = _apply_linux_process_guards(); "
            "oom = open('/proc/self/oom_score_adj').read().strip(); "
            "cpu_soft, cpu_hard = resource.getrlimit(resource.RLIMIT_CPU); "
            "print(json.dumps({'status': st, 'oom': oom, 'cpu_soft': cpu_soft, 'cpu_hard': cpu_hard}))"
        )
        env = dict(os.environ)
        env["PYTHONPATH"] = _REPO_ROOT
        env["BACKTEST_OOM_SCORE_ADJ"] = "1000"
        env["BACKTEST_RLIMIT_CPU_SEC"] = "45"
        env.pop("BACKTEST_PARENT_PID", None)
        env.pop("BACKTEST_RLIMIT_AS_MB", None)

        proc = subprocess.run(
            [sys.executable, "-c", code],
            cwd=_REPO_ROOT,
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        )
        data = json.loads(proc.stdout.strip())
        self.assertTrue(data["status"]["pdeathsig_set"])
        self.assertEqual(data["status"]["oom_score_adj"], 1000)
        self.assertEqual(data["oom"], "1000")
        self.assertEqual(data["cpu_soft"], 45)
        self.assertIsNone(data["status"]["rlimit_as_mb"])

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux-only orphan detection test")
    def test_parent_pid_mismatch_triggers_immediate_exit_143(self):
        code = (
            "from trading_bot.backtest_engine import _apply_linux_process_guards; "
            "_apply_linux_process_guards(); "
            "print('SHOULD_NOT_REACH')"
        )
        env = dict(os.environ)
        env["PYTHONPATH"] = _REPO_ROOT
        # Заведомо неверный PID родителя имитирует ситуацию, когда родитель умер до prctl
        env["BACKTEST_PARENT_PID"] = "9999999"

        proc = subprocess.run(
            [sys.executable, "-c", code],
            cwd=_REPO_ROOT,
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        self.assertEqual(proc.returncode, 143)
        self.assertNotIn("SHOULD_NOT_REACH", proc.stdout)

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux-only import isolation test")
    def test_importing_backtest_engine_does_not_mutate_caller_oom_or_rlimit(self):
        code = (
            "import json, resource; "
            "oom_before = open('/proc/self/oom_score_adj').read().strip(); "
            "cpu_before = resource.getrlimit(resource.RLIMIT_CPU); "
            "import trading_bot.backtest_engine; "
            "oom_after = open('/proc/self/oom_score_adj').read().strip(); "
            "cpu_after = resource.getrlimit(resource.RLIMIT_CPU); "
            "print(json.dumps({'oom_same': oom_before == oom_after, 'cpu_same': list(cpu_before) == list(cpu_after)}))"
        )
        env = dict(os.environ)
        env["PYTHONPATH"] = _REPO_ROOT
        env["BACKTEST_OOM_SCORE_ADJ"] = "1000"
        env["BACKTEST_RLIMIT_CPU_SEC"] = "45"

        proc = subprocess.run(
            [sys.executable, "-c", code],
            cwd=_REPO_ROOT,
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        )
        data = json.loads(proc.stdout.strip())
        self.assertTrue(data["oom_same"])
        self.assertTrue(data["cpu_same"])

    def test_cli_progress_callback_throttles_and_emits_json_lines(self):
        import io
        from contextlib import redirect_stderr
        from trading_bot.backtest_engine import _make_cli_progress_cb

        buf = io.StringIO()
        cb = _make_cli_progress_cb(min_interval_sec=10.0)
        with redirect_stderr(buf):
            cb("Загрузка свечей...", 10.0)
            cb("Промежуточный шаг", 30.0)  # throttled because < 10s
            cb("Симуляция...", 60.0)       # throttled because < 10s
            cb("Готово", 100.0)            # always flushed at 100%

        lines = [line for line in buf.getvalue().splitlines() if line.strip()]
        self.assertEqual(len(lines), 2)
        first = json.loads(lines[0])
        last = json.loads(lines[1])
        self.assertEqual(first["type"], "progress")
        self.assertEqual(first["percent"], 10.0)
        self.assertEqual(last["type"], "progress")
        self.assertEqual(last["percent"], 100.0)


if __name__ == "__main__":
    unittest.main()

