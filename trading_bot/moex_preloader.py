# -*- coding: utf-8 -*-
"""
trading_bot/moex_preloader.py
Ночной/фоновый прогрев исторических свечей популярных тикеров MOEX в общую БД (PostgreSQL / SQLite).

Запускается через systemd timer (scripts/systemd/botik-moex-preloader.timer) с низким приоритетом
(Slice=botik-backtest.slice, Nice=15, IOSchedulingClass=idle) или вручную:

    python3 -m trading_bot.moex_preloader --json
"""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import json
import os
import re
import sys
import time
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

try:
    from .backtest_data import (
        BacktestDataProvider,
        TIMEFRAME_TO_MOEX_SOURCE,
        resolve_timeframe_minutes,
    )
except ImportError:
    from trading_bot.backtest_data import (
        BacktestDataProvider,
        TIMEFRAME_TO_MOEX_SOURCE,
        resolve_timeframe_minutes,
    )


DEFAULT_PRELOAD_TICKERS: Tuple[str, ...] = (
    "SBER",
    "GAZP",
    "LKOH",
    "ROSN",
    "NVTK",
    "YDEX",
    "TCSG",
    "GMKN",
    "PLZL",
    "VTBR",
    "TATN",
    "CHMF",
    "MOEX",
    "NLMK",
    "ALRS",
)
DEFAULT_PRELOAD_TIMEFRAMES: Tuple[str, ...] = ("H1", "D", "M10")
DEFAULT_PRELOAD_DAYS = 180
DEFAULT_PRELOAD_PAUSE_MS = 250
MAX_M1_SOURCE_PRELOAD_DAYS = 14

_TICKER_RE = re.compile(r"^[A-Z0-9._-]{1,20}$")
_CLASS_CODE_RE = re.compile(r"^[A-Z0-9]{2,12}$")


def _split_tokens(raw: Optional[str | Iterable[str]]) -> List[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        parts = re.split(r"[\s,;]+", raw.strip())
        return [p.strip() for p in parts if p.strip()]
    out: List[str] = []
    for item in raw:
        s = str(item or "").strip()
        if s:
            out.append(s)
    return out


def parse_tickers(raw: Optional[str | Iterable[str]]) -> List[str]:
    """Валидирует и дедуплицирует список тикеров по строгому allowlist-паттерну."""
    tokens = _split_tokens(raw)
    if not tokens:
        return list(DEFAULT_PRELOAD_TICKERS)
    seen = set()
    valid: List[str] = []
    for tok in tokens:
        clean = tok.upper()
        if not _TICKER_RE.match(clean):
            continue
        if clean not in seen:
            seen.add(clean)
            valid.append(clean)
    return valid


def parse_timeframes(raw: Optional[str | Iterable[str]]) -> List[str]:
    """Валидирует и дедуплицирует список таймфреймов против поддерживаемых интервалов MOEX ISS."""
    tokens = _split_tokens(raw)
    if not tokens:
        return list(DEFAULT_PRELOAD_TIMEFRAMES)
    seen = set()
    valid: List[str] = []
    for tok in tokens:
        canon, _ = resolve_timeframe_minutes(tok.upper())
        # Убеждаемся, что исходный токен действительно распознан (не упал в fallback M5 для мусора)
        if tok.upper() not in ("M5", "5M", "5") and canon == "M5":
            continue
        if canon not in TIMEFRAME_TO_MOEX_SOURCE:
            continue
        if canon not in seen:
            seen.add(canon)
            valid.append(canon)
    return valid


def sanitize_class_code(raw: Optional[str]) -> str:
    clean = str(raw or "TQBR").strip().upper()
    if not _CLASS_CODE_RE.match(clean):
        return "TQBR"
    return clean


def resolve_effective_days(timeframe: str, requested_days: int) -> int:
    """
    Ограничивает глубину предзагрузки:
    - общий диапазон: 1..730 дней;
    - для таймфреймов с минутным источником MOEX ISS (M1/M5/M15) не более 14 дней,
      чтобы не перегружать API биржи и БД.
    """
    bounded = max(1, min(730, int(requested_days)))
    canon, _ = resolve_timeframe_minutes(timeframe)
    source_tf, _, _ = TIMEFRAME_TO_MOEX_SOURCE.get(canon, ("M1", 1, 14))
    if source_tf == "M1":
        return min(bounded, MAX_M1_SOURCE_PRELOAD_DAYS)
    return bounded


def _apply_preloader_linux_guards() -> None:
    """Понижает CPU-приоритет и ставит oom_score_adj=1000 на Linux (вызывается только из CLI main)."""
    if sys.platform != "linux":
        return
    try:
        os.nice(15)
    except Exception:
        pass
    try:
        with open("/proc/self/oom_score_adj", "w", encoding="utf-8") as f:
            f.write("1000")
    except Exception:
        pass


def preload_moex_candles(
    tickers: Optional[str | Iterable[str]] = None,
    timeframes: Optional[str | Iterable[str]] = None,
    days: int = DEFAULT_PRELOAD_DAYS,
    pause_ms: int = DEFAULT_PRELOAD_PAUSE_MS,
    class_code: str = "TQBR",
    provider: Optional[BacktestDataProvider] = None,
    now_utc: Optional[datetime] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> Dict[str, Any]:
    """
    Последовательно прогревает метаданные и свечи MOEX ISS для указанных тикеров и таймфреймов.
    Опирается на BacktestDataProvider (общая БД PostgreSQL/SQLite + advisory locks).
    Ошибка по отдельному тикеру/ТФ логируется в отчёт и не прерывает остальные загрузки.
    """
    t0 = time.perf_counter()
    clean_tickers = parse_tickers(tickers)
    clean_tfs = parse_timeframes(timeframes)
    clean_board = sanitize_class_code(class_code)
    clamped_pause_ms = max(0, min(10_000, int(pause_ms)))
    pause_sec = clamped_pause_ms / 1000.0

    end_dt_utc = now_utc.astimezone(timezone.utc) if now_utc is not None else datetime.now(timezone.utc)
    data_provider = provider if provider is not None else BacktestDataProvider()

    results: List[Dict[str, Any]] = []
    errors: List[Dict[str, str]] = []
    requests_total = 0
    requests_succeeded = 0
    requests_failed = 0
    bars_total = 0
    downloaded_days_total = 0

    for t_idx, ticker in enumerate(clean_tickers):
        try:
            data_provider.get_ticker_info(ticker, class_code=clean_board)
        except Exception as exc:
            errors.append(
                {
                    "ticker": ticker,
                    "timeframe": "META",
                    "error": str(exc)[:240],
                }
            )

        for tf_idx, tf in enumerate(clean_tfs):
            requests_total += 1
            eff_days = resolve_effective_days(tf, days)
            start_dt_utc = end_dt_utc - timedelta(days=eff_days)
            try:
                candles, stats = data_provider.fetch_timeframe_candles(
                    ticker,
                    tf,
                    start_dt_utc,
                    end_dt_utc,
                    class_code=clean_board,
                    use_cache=True,
                )
                bar_count = len(candles) if candles else 0
                dl_days = int((stats or {}).get("downloaded", 0) or 0)
                db_days = int((stats or {}).get("from_db", 0) or 0)
                bars_total += bar_count
                downloaded_days_total += dl_days
                requests_succeeded += 1
                results.append(
                    {
                        "ticker": ticker,
                        "timeframe": tf,
                        "days": eff_days,
                        "bars": bar_count,
                        "from_db": db_days,
                        "downloaded": dl_days,
                        "ok": True,
                    }
                )
            except Exception as exc:
                requests_failed += 1
                err_text = str(exc)[:240]
                errors.append({"ticker": ticker, "timeframe": tf, "error": err_text})
                results.append(
                    {
                        "ticker": ticker,
                        "timeframe": tf,
                        "days": eff_days,
                        "bars": 0,
                        "from_db": 0,
                        "downloaded": 0,
                        "ok": False,
                        "error": err_text,
                    }
                )

            is_last = (t_idx == len(clean_tickers) - 1) and (tf_idx == len(clean_tfs) - 1)
            if pause_sec > 0 and not is_last:
                sleep_fn(pause_sec)

    duration_sec = round(time.perf_counter() - t0, 3)
    return {
        "ok": requests_failed == 0,
        "class_code": clean_board,
        "tickers": clean_tickers,
        "timeframes": clean_tfs,
        "tickers_processed": len(clean_tickers),
        "requests_total": requests_total,
        "requests_succeeded": requests_succeeded,
        "requests_failed": requests_failed,
        "bars_total": bars_total,
        "downloaded_days_total": downloaded_days_total,
        "duration_sec": duration_sec,
        "results": results,
        "errors": errors,
    }


def _parse_int_env(name: str, default_val: int) -> int:
    raw = os.environ.get(name, "").strip()
    if raw.isdigit():
        return int(raw)
    return default_val


def main(argv: Optional[List[str]] = None) -> int:
    _apply_preloader_linux_guards()

    parser = argparse.ArgumentParser(
        description="Предзагрузка свечей популярных тикеров MOEX в общую БД бэктеста."
    )
    parser.add_argument(
        "--tickers",
        default=os.environ.get("BACKTEST_PRELOAD_TICKERS", ",".join(DEFAULT_PRELOAD_TICKERS)),
        help="Список тикеров через запятую (по умолчанию 15 голубых фишек MOEX)",
    )
    parser.add_argument(
        "--timeframes",
        default=os.environ.get("BACKTEST_PRELOAD_TIMEFRAMES", ",".join(DEFAULT_PRELOAD_TIMEFRAMES)),
        help="Список таймфреймов через запятую (по умолчанию H1,D,M10)",
    )
    parser.add_argument(
        "--days",
        type=int,
        default=_parse_int_env("BACKTEST_PRELOAD_DAYS", DEFAULT_PRELOAD_DAYS),
        help="Глубина предзагрузки в календарных днях (по умолчанию 180; для M1/M5/M15 ограничено 14)",
    )
    parser.add_argument(
        "--pause-ms",
        type=int,
        default=_parse_int_env("BACKTEST_PRELOAD_PAUSE_MS", DEFAULT_PRELOAD_PAUSE_MS),
        help="Пауза между запросами к MOEX ISS в мс (по умолчанию 250)",
    )
    parser.add_argument(
        "--class-code",
        default=os.environ.get("BACKTEST_PRELOAD_CLASS_CODE", "TQBR"),
        help="Код режима торгов MOEX (по умолчанию TQBR)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Вывести итоговый отчёт в формате JSON",
    )
    args = parser.parse_args(argv)

    summary = preload_moex_candles(
        tickers=args.tickers,
        timeframes=args.timeframes,
        days=args.days,
        pause_ms=args.pause_ms,
        class_code=args.class_code,
    )

    if args.json:
        print(json.dumps(summary, ensure_ascii=False))
    else:
        print(
            f"[MOEX Preloader] tickers={summary['tickers_processed']} "
            f"ok={summary['requests_succeeded']}/{summary['requests_total']} "
            f"bars={summary['bars_total']} downloaded_days={summary['downloaded_days_total']} "
            f"duration={summary['duration_sec']}s"
        )
        for err in summary["errors"]:
            print(
                f"  WARN {err['ticker']} {err['timeframe']}: {err['error']}",
                file=sys.stderr,
            )

    return 0 if summary["requests_succeeded"] > 0 or summary["requests_total"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
