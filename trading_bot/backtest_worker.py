# -*- coding: utf-8 -*-
"""
trading_bot/backtest_worker.py
Долгоживущий «тёплый» воркер бэктеста (Stage 6 scale-up).

Устраняет накладные расходы на запуск Python и импорт модулей (~150-350 мс на каждый
запрос), а также сохраняет в RAM тёплый префикс-кеш индикаторов (MACD/RSI/TEMA)
между последовательными прогонами.

Протокол обмена с Node.js — строчный NDJSON через stdin / stdout:
  worker -> node: {"type":"ready","pid":12345}
  node -> worker: {"type":"run","jobId":"...","config":{...}}
  worker -> node: {"type":"progress","jobId":"...","stage":"...","percent":55}
  worker -> node: {"type":"result","jobId":"...","report":{...}}
  worker -> node: {"type":"error","jobId":"...","error":"..."}
  worker -> node: {"type":"retiring","reason":"max_jobs"|"max_rss"}
  node -> worker: {"type":"shutdown"}

Безопасность и изоляция:
  - При старте применяет те же Linux-защиты, что и одноразовый движок
    (PR_SET_PDEATHSIG, BACKTEST_PARENT_PID, oom_score_adj=1000, BACKTEST_CPU_AFFINITY,
     опциональный RLIMIT_AS), но без одноразового RLIMIT_CPU (таймаут на задачу
     жёстко контролируется со стороны Node.js с немедленным убийством воркера).
  - Перенаправляет sys.stdout -> sys.stderr во время расчёта, чтобы ни один
    посторонний print() не мог нарушить протокол NDJSON.
  - Автоматически завершает себя для ротации после max_jobs задач или при
    превышении порога VmRSS (max_rss_mb).
"""

from __future__ import annotations

import gc
import json
import os
import sys
import time as time_module
from typing import Any, Callable, Dict, Optional

try:
    from .backtest_engine import _apply_linux_process_guards, run_backtest
except ImportError:
    from trading_bot.backtest_engine import _apply_linux_process_guards, run_backtest


def _parse_bounded_int(raw: Optional[str], default_val: int, lo: int, hi: int) -> int:
    s = str(raw or "").strip()
    if not s.isdigit():
        return default_val
    return max(lo, min(hi, int(s)))


def _read_linux_rss_mb() -> float:
    """Читает текущий VmRSS процесса в мегабайтах из /proc/self/status (Linux)."""
    if not sys.platform.startswith("linux"):
        return 0.0
    try:
        with open("/proc/self/status", "r", encoding="ascii", errors="ignore") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].isdigit():
                        return int(parts[1]) / 1024.0
    except OSError:
        return 0.0
    return 0.0


def _write_proto_line(proto_out: Any, payload: Dict[str, Any]) -> None:
    proto_out.write(json.dumps(payload, ensure_ascii=False, default=str) + "\n")
    proto_out.flush()


def _make_worker_progress_cb(
    proto_out: Any,
    job_id: str,
    min_interval_sec: float = 0.5,
) -> Callable[[str, int], None]:
    last_ts = 0.0
    last_stage = ""
    last_pct = -1

    def _emit(stage: str, percent: int) -> None:
        nonlocal last_ts, last_stage, last_pct
        pct = max(0, min(100, int(percent)))
        if pct < last_pct:
            pct = last_pct
        now = time_module.monotonic()
        is_important = (pct >= 100) or (pct <= 10 and last_pct < 0) or (stage != last_stage and pct >= last_pct + 5)
        if not is_important and (now - last_ts) < min_interval_sec and pct < last_pct + 8:
            return
        last_ts = now
        last_stage = stage
        last_pct = pct
        try:
            _write_proto_line(
                proto_out,
                {
                    "type": "progress",
                    "jobId": job_id,
                    "stage": str(stage),
                    "percent": pct,
                },
            )
        except Exception:
            pass

    return _emit


def main() -> int:
    # Сохраняем исходный поток stdout исключительно для NDJSON-протокола
    proto_out = sys.stdout
    sys.stdout = sys.stderr

    # Применяем Linux-защиты без одноразового RLIMIT_CPU (воркер переиспользуется между задачами)
    guard_env = dict(os.environ)
    guard_env.pop("BACKTEST_RLIMIT_CPU_SEC", None)
    _apply_linux_process_guards(guard_env)

    max_jobs = _parse_bounded_int(os.environ.get("BACKTEST_WORKER_MAX_JOBS"), 50, 1, 500)
    max_rss_mb = _parse_bounded_int(os.environ.get("BACKTEST_WORKER_MAX_RSS_MB"), 768, 256, 8192)

    _write_proto_line(proto_out, {"type": "ready", "pid": os.getpid()})

    jobs_completed = 0

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue

        try:
            msg = json.loads(line)
        except Exception as exc:
            _write_proto_line(
                proto_out,
                {"type": "error", "jobId": "", "error": f"Некорректный JSON команды воркера: {exc}"},
            )
            continue

        if not isinstance(msg, dict):
            continue

        msg_type = str(msg.get("type") or "").strip().lower()
        if msg_type == "shutdown":
            break

        if msg_type != "run":
            continue

        job_id = str(msg.get("jobId") or "")
        config = msg.get("config")
        if not isinstance(config, dict):
            _write_proto_line(
                proto_out,
                {"type": "error", "jobId": job_id, "error": "Отсутствует config для расчёта бэктеста."},
            )
            continue

        if str(config.get("alor_jwt_token") or "").strip():
            config.pop("alor_jwt_token", None)
            _write_proto_line(
                proto_out,
                {
                    "type": "error",
                    "jobId": job_id,
                    "error": "Запросы с персональным токеном брокера должны выполняться в изолированном процессе.",
                },
            )
            continue

        progress_cb = _make_worker_progress_cb(proto_out, job_id=job_id, min_interval_sec=0.5)
        try:
            report = run_backtest(config, progress_cb=progress_cb)
            _write_proto_line(
                proto_out,
                {"type": "result", "jobId": job_id, "report": report},
            )
        except SystemExit:
            raise
        except Exception as exc:
            _write_proto_line(
                proto_out,
                {"type": "error", "jobId": job_id, "error": str(exc)},
            )

        jobs_completed += 1
        if jobs_completed % 5 == 0:
            gc.collect()

        rss_mb = _read_linux_rss_mb()
        if jobs_completed >= max_jobs:
            _write_proto_line(proto_out, {"type": "retiring", "reason": "max_jobs", "jobs": jobs_completed})
            break
        if rss_mb > float(max_rss_mb):
            _write_proto_line(
                proto_out,
                {"type": "retiring", "reason": "max_rss", "rss_mb": round(rss_mb, 1)},
            )
            break

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
