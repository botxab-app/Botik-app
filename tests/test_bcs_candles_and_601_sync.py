# -*- coding: utf-8 -*-
import logging
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional
from unittest.mock import MagicMock, patch

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from trading_bot.adapters.base import (
    AccountBalance,
    BaseExchangeAdapter,
    OrderResult,
    OrderSide,
    OrderStatus,
    Position,
    TickerInfo,
    TradingSessionAvailability,
)
from trading_bot.adapters.bcs_adapter import BcsAdapter
from trading_bot.base_bot import BCSBaseBot
from trading_bot.candle_store import CandleStore
from trading_bot.ma_bot import MABot


class _Resp:
    def __init__(self, status_code: int, payload: Any, text: str = ""):
        self.status_code = status_code
        self._payload = payload
        self.text = text or (str(payload) if payload is not None else "")

    def json(self) -> Any:
        return self._payload


def _gen_bars(
    count: int,
    step_minutes: int = 60,
    start_dt: Optional[datetime] = None,
    base_price: float = 100.0,
) -> List[Dict[str, Any]]:
    base = start_dt or datetime(2026, 1, 1, 7, 0, tzinfo=timezone.utc)
    out: List[Dict[str, Any]] = []
    for i in range(count):
        dt = base + timedelta(minutes=i * step_minutes)
        p = round(base_price + (i % 20) * 0.25, 4)
        out.append(
            {
                "time": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "open": p,
                "high": round(p + 0.5, 4),
                "low": round(p - 0.5, 4),
                "close": round(p + 0.1, 4),
                "volume": 1000 + i,
            }
        )
    return out


class _MockBcsLiveAdapter(BaseExchangeAdapter):
    """Lightweight mock BCS adapter recording get_candles calls."""

    def __init__(self, candles_provider):
        self._broker_id = "bcs"
        self._candles_provider = candles_provider
        self.candle_calls: List[Dict[str, Any]] = []

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return "BCS Mock"

    def authenticate(self) -> bool:
        return True

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        return AccountBalance(available=100000.0, total=100000.0, broker="bcs")

    def get_position(self, ticker: str, force_refresh: bool = False):
        return 0.0, 0.0

    def get_positions(self, force_refresh: bool = False) -> List[Position]:
        return []

    def place_market_order(self, ticker: str, side: OrderSide, quantity: int, client_order_id=None) -> OrderResult:
        return OrderResult(success=True, order_id="1", status=OrderStatus.FILLED)

    def place_limit_order(self, ticker: str, side: OrderSide, quantity: int, price: float, client_order_id=None) -> OrderResult:
        return OrderResult(success=True, order_id="1", status=OrderStatus.NEW)

    def cancel_order(self, order_id: str, ticker=None) -> bool:
        return True

    def get_order_status(self, order_id: str, client_order_id=None, ticker=None) -> Optional[OrderResult]:
        return None

    def get_active_orders(self, ticker=None) -> List[OrderResult]:
        return []

    def get_ticker_price(self, ticker: str) -> Optional[float]:
        return 100.0

    def get_ticker_info(self, ticker: str) -> Optional[TickerInfo]:
        return TickerInfo(ticker=ticker, lot_size=1, price_step=0.01, price_scale=2)

    def get_candles(self, ticker: str, interval_minutes: int = 60, count: int = 100):
        self.candle_calls.append(
            {"ticker": ticker, "interval_minutes": interval_minutes, "count": count}
        )
        return self._candles_provider(ticker, interval_minutes, count)

    def get_trading_availability(self, ticker=None, order_type: str = "market") -> TradingSessionAvailability:
        return TradingSessionAvailability(
            available=True, reason="OK", market_available=True, limit_available=True
        )


class TestBcsChunkingAndLogging(unittest.TestCase):
    def test_bcs_adapter_strict_1440_bar_limit_all_timeframes_and_single_req_tail(self):
        """
        Simulate real BCS Trade API rule:
        any request with (endDate - startDate) / interval > 1440 bars returns HTTP 400!
        Verify BcsAdapter succeeds for 601 bars (400 for W) across ALL timeframes
        and uses a single request for 51-bar tail syncs on M5..W.
        """
        adapter = BcsAdapter(refresh_token="dummy_bcs_refresh_token")
        adapter.authenticate = MagicMock(return_value=True)
        adapter.access_token = "tok"

        now_utc = datetime.now(timezone.utc).replace(second=0, microsecond=0)

        cases = [
            # (interval_minutes, expected_full, max_tail_reqs)
            (1, 601, 2),
            (5, 601, 1),
            (15, 601, 1),
            (30, 601, 1),
            (60, 601, 1),
            (240, 601, 1),
            (1440, 601, 1),
            (10080, 400, 1),
        ]

        for iv_min, expected_full, max_tail_reqs in cases:
            with self.subTest(interval_minutes=iv_min):
                # Build synthetic continuous history ending near now_utc (700 bars)
                total_bars = 700
                start_dt = now_utc - timedelta(minutes=(total_bars - 1) * iv_min)
                dataset = _gen_bars(total_bars, step_minutes=iv_min, start_dt=start_dt)

                requests_log: List[Dict[str, Any]] = []

                def make_fake_get(bars_src, eff_iv, log_list):
                    def fake_get(url, headers=None, params=None, timeout=15):
                        s_dt = datetime.fromisoformat(params["startDate"].replace("Z", "+00:00"))
                        e_dt = datetime.fromisoformat(params["endDate"].replace("Z", "+00:00"))
                        span_bars = (e_dt - s_dt).total_seconds() / 60.0 / float(eff_iv)
                        log_list.append({"span_bars": span_bars, "params": dict(params)})
                        # Strictly enforce BCS 1440-bar limit (weekly uses D/W window)
                        if eff_iv < 10080 and span_bars > 1440.0 + 1e-6:
                            return _Resp(400, {"error": "Range exceeds 1440 bars"})
                        if eff_iv >= 10080 and (e_dt - s_dt).days > 3650:
                            return _Resp(400, {"error": "Weekly range too wide"})
                        s_iso = params["startDate"]
                        e_iso = params["endDate"]
                        matched = [b for b in bars_src if s_iso <= b["time"] <= e_iso]
                        # Simulate BCS 500-bar response cap
                        return _Resp(200, {"bars": matched[:500]})

                    return fake_get

                # 1) Full warmup fetch (601 bars, or 400 for W)
                adapter.session.get = make_fake_get(dataset, iv_min, requests_log)
                got_full = adapter.get_candles("MOEX", interval_minutes=iv_min, count=601)
                self.assertIsNotNone(got_full)
                self.assertEqual(len(got_full), expected_full)
                self.assertEqual(got_full[-1]["time"], dataset[-1]["time"])
                self.assertGreater(len(requests_log), 0)
                if iv_min < 10080:
                    for req in requests_log:
                        self.assertLessEqual(
                            req["span_bars"],
                            1201.0,
                            f"TF {iv_min} exceeded safe 1200-bar chunk: {req['span_bars']}",
                        )

                # 2) Tail 51-bar sync must be lightweight (1 HTTP request for M5..W)
                tail_log: List[Dict[str, Any]] = []
                adapter.session.get = make_fake_get(dataset, iv_min, tail_log)
                got_tail = adapter.get_candles("MOEX", interval_minutes=iv_min, count=51)
                self.assertIsNotNone(got_tail)
                self.assertEqual(len(got_tail), 51)
                self.assertEqual(got_tail[-1]["time"], dataset[-1]["time"])
                self.assertLessEqual(
                    len(tail_log),
                    max_tail_reqs,
                    f"TF {iv_min} tail sync used too many requests: {len(tail_log)}",
                )

    def test_bcs_adapter_logs_warning_on_http_400_and_stops_cleanly(self):
        adapter = BcsAdapter(refresh_token="dummy_bcs_refresh_token")
        adapter.authenticate = MagicMock(return_value=True)
        adapter.access_token = "tok"

        calls = {"n": 0}

        def fake_400(url, headers=None, params=None, timeout=15):
            calls["n"] += 1
            return _Resp(400, {"message": "Bad Request: range too wide"}, text="Bad Request: range too wide")

        adapter.session.get = fake_400
        with self.assertLogs("BCSAdapter", level=logging.WARNING) as cm:
            res = adapter.get_candles("MOEX", interval_minutes=60, count=601)

        self.assertIsNone(res)
        self.assertEqual(calls["n"], 1)
        self.assertTrue(any("HTTP 400" in line and "MOEX" in line for line in cm.output))

    def test_bcs_base_bot_fallback_get_candles_chunks_under_1200_bars(self):
        bot = BCSBaseBot.__new__(BCSBaseBot)
        bot.base_url = "https://be.broker.ru"
        bot.class_code = "TQBR"
        bot.access_token = "tok"
        bot.token_expiry = datetime.now(timezone.utc) + timedelta(hours=1)
        bot.logger = logging.getLogger("test_bcs_base_bot_fallback")
        bot.authenticate = MagicMock(return_value=True)

        now_utc = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        dataset = _gen_bars(660, step_minutes=60, start_dt=now_utc - timedelta(hours=659))
        spans: List[float] = []

        def fake_req_get(url, headers=None, params=None, timeout=15):
            s_dt = datetime.fromisoformat(params["startDate"].replace("Z", "+00:00"))
            e_dt = datetime.fromisoformat(params["endDate"].replace("Z", "+00:00"))
            span_bars = (e_dt - s_dt).total_seconds() / 3600.0
            spans.append(span_bars)
            if span_bars > 1440.0:
                return _Resp(400, {"error": "Too wide"})
            matched = [b for b in dataset if params["startDate"] <= b["time"] <= params["endDate"]]
            return _Resp(200, {"bars": matched[:500]})

        bot.session = MagicMock()
        bot.session.get = fake_req_get
        got = bot.get_candles("MOEX", interval_minutes=60, count=601)

        self.assertIsNotNone(got)
        self.assertEqual(len(got), 601)
        self.assertTrue(all(s <= 1201.0 for s in spans))

    def test_bcs_schedule_deduplicates_closed_logs_per_instrument(self):
        """Two tickers sharing one BcsAdapter should NOT ping-pong [BCS Schedule] logs."""
        adapter = BcsAdapter(refresh_token="dummy_bcs_refresh_token")
        adapter.authenticate = MagicMock(return_value=True)
        adapter.access_token = "tok"

        def fake_schedule(ticker, class_code=None):
            return {
                "isWorkDay": True,
                "sessions": [
                    {
                        "tradingSessionType": "Закрытая фаза",
                        "tradingSessionStatus": "CLOSED",
                        "startDate": "2026-12-14T07:00:00Z",
                        "endDate": "2026-12-14T15:00:00Z",
                    }
                ],
            }

        adapter.get_trading_schedule = fake_schedule
        # Monday 10:00 UTC (13:00 MSK) — inside regular trading window so schedule CLOSED branch logs once per instrument
        fixed_now = datetime(2026, 12, 14, 10, 0, 0, tzinfo=timezone.utc)

        class _FixedDateTime(datetime):
            @classmethod
            def now(cls, tz=None):
                return fixed_now if tz else fixed_now.replace(tzinfo=None)

        with patch("trading_bot.adapters.bcs_adapter.datetime", _FixedDateTime), \
             self.assertLogs("BCSAdapter", level=logging.INFO) as cm:
            for _ in range(4):
                av1 = adapter.get_trading_availability("MOEX")
                av2 = adapter.get_trading_availability("IMOEXF")
                self.assertFalse(av1.available)
                self.assertFalse(av2.available)

        schedule_logs = [line for line in cm.output if "[BCS Schedule]" in line]
        self.assertEqual(
            len(schedule_logs),
            2,
            f"Expected exactly 1 log per instrument (2 total), got {len(schedule_logs)}: {schedule_logs}",
        )


class TestCandleStore600Plus1Model(unittest.TestCase):
    def test_600_closed_plus_1_open_lifecycle_and_exact_single_eviction(self):
        store = CandleStore(max_candles=600, allow_live_extra=True)
        bars_605 = _gen_bars(605, step_minutes=60)
        bar1 = bars_605[0]
        bar2 = bars_605[1]
        bar601 = bars_605[600]
        bar602 = bars_605[601]

        # 1) Load 600 closed + 601st open
        store.bulk_load(bars_605[:601], open_bar_key=bar601["time"])
        st = store.stats()
        self.assertEqual(st["valid"], 601)
        self.assertEqual(st["closed"], 600)
        self.assertEqual(st["has_open"], 1)
        self.assertEqual(store.valid_candles()[0]["time"], bar1["time"])
        self.assertEqual(len(store.closed_candles()), 600)
        self.assertEqual(store.closed_candles()[-1]["time"], bars_605[599]["time"])

        # 2) Multiple WS updates to open bar #601 keep bar #1 and 600 closed + 1 open
        for c_price in (105.5, 106.2, 105.9):
            upd = dict(bar601, close=c_price, high=max(bar601["high"], c_price))
            store.upsert(upd, is_open=True)
            st = store.stats()
            self.assertEqual(st["valid"], 601)
            self.assertEqual(st["closed"], 600)
            self.assertEqual(st["has_open"], 1)
            self.assertEqual(store.valid_candles()[0]["time"], bar1["time"])

        # 3) Bar #601 finishes and bar #602 opens via WS -> bar #1 evicted ONCE, bar #2 becomes #1
        store.upsert(bar602, is_open=True)
        st = store.stats()
        self.assertEqual(st["valid"], 601)
        self.assertEqual(st["closed"], 600)
        self.assertEqual(st["has_open"], 1)
        self.assertEqual(store.valid_candles()[0]["time"], bar2["time"])
        self.assertEqual(store.closed_candles()[0]["time"], bar2["time"])
        self.assertEqual(store.closed_candles()[-1]["time"], bar601["time"])
        self.assertEqual(store.open_bar_key(), bar602["time"])

        # 4) REST 50-bar tail sync refines #601 and includes #602 -> NO double eviction, bar #2 stays #1!
        tail_50_plus_open = [dict(b) for b in bars_605[551:602]]  # 50 closed (552..601) + 602 open
        tail_50_plus_open[-2]["close"] = 107.77  # REST refined closed 601st bar
        store.replace_with_history(tail_50_plus_open, open_bar_key=bar602["time"])

        st = store.stats()
        self.assertEqual(st["valid"], 601)
        self.assertEqual(st["closed"], 600)
        self.assertEqual(st["has_open"], 1)
        self.assertEqual(store.valid_candles()[0]["time"], bar2["time"])
        self.assertEqual(store.get_candle(bar601["time"])["close"], 107.77)
        self.assertEqual(store.open_bar_key(), bar602["time"])

    def test_mark_open_bar_closed_evicts_bar1_and_tail_sync_does_not_double_evict(self):
        store = CandleStore(max_candles=600, allow_live_extra=True)
        bars_601 = _gen_bars(601, step_minutes=60)
        bar1, bar2, bar601 = bars_601[0], bars_601[1], bars_601[600]

        store.bulk_load(bars_601, open_bar_key=bar601["time"])
        self.assertEqual(store.stats()["valid"], 601)

        # Timer closes bar #601 before #602 arrives -> bar #1 evicted, 600 closed remain (bar2..bar601)
        did_close = store.mark_open_bar_closed()
        self.assertTrue(did_close)
        self.assertIsNone(store.open_bar_key())
        st = store.stats()
        self.assertEqual(st["valid"], 600)
        self.assertEqual(st["closed"], 600)
        self.assertEqual(st["has_open"], 0)
        self.assertEqual(store.valid_candles()[0]["time"], bar2["time"])
        self.assertEqual(store.valid_candles()[-1]["time"], bar601["time"])

        # Tail 50 REST sync arrives (50 closed bars ending at #601) -> stays 600 closed, bar #2 is still #1
        tail_50 = [dict(b) for b in bars_601[-50:]]
        tail_50[-1]["close"] = 111.11
        store.replace_with_history(tail_50, open_bar_key=None)
        st = store.stats()
        self.assertEqual(st["valid"], 600)
        self.assertEqual(st["closed"], 600)
        self.assertEqual(st["has_open"], 0)
        self.assertEqual(store.valid_candles()[0]["time"], bar2["time"])
        self.assertEqual(store.get_candle(bar601["time"])["close"], 111.11)

    def test_has_overlap_with_detects_gap_exceeding_50_bars(self):
        store = CandleStore(max_candles=600, allow_live_extra=True)
        bars_700 = _gen_bars(700, step_minutes=60)
        store.bulk_load(bars_700[:600])

        # Overlapping tail (bars 560..610)
        self.assertTrue(store.has_overlap_with(bars_700[560:610]))
        # Disjoint tail after >50-bar outage (bars 650..700)
        self.assertFalse(store.has_overlap_with(bars_700[650:700]))


class TestMABot601AndTail50SyncLifecycle(unittest.TestCase):
    def _make_bot(self, tmpdir: str, adapter: _MockBcsLiveAdapter, **extra_kwargs) -> MABot:
        with patch.object(MABot, "start_candle_subscription", return_value=None):
            return MABot(
                refresh_token="dummy_refresh_token_over_20_chars",
                ticker="MOEX",
                interval_minutes=60,
                candle_timeframe="H1",
                strategies=["ma_cross", "elliott_wave", "tema"],
                use_ma=True,
                use_elliott=True,
                use_tema=True,
                use_candle_subscription=False,
                clear_console=False,
                workdir=tmpdir,
                adapter=adapter,
                broker="bcs",
                **extra_kwargs,
            )

    def test_startup_601_ws_close_triggers_50_bar_tail_sync_and_evicts_first_bar(self):
        # Build 602 hourly bars where bar #601 is the currently open hour
        now_hour = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        bars_602 = _gen_bars(602, step_minutes=60, start_dt=now_hour - timedelta(hours=600))
        bar1 = bars_602[0]
        bar2 = bars_602[1]
        bar601 = bars_602[600]
        bar602 = bars_602[601]  # future hour (next bar)

        # Provider initially serves 601 bars (600 closed + 601 open)
        state = {"bars": [dict(b) for b in bars_602[:601]]}

        def provider(ticker, iv, count):
            return [dict(b) for b in state["bars"][-count:]]

        adapter = _MockBcsLiveAdapter(provider)

        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._make_bot(tmpdir, adapter)
            # 1) Startup must request 601 bars (600 closed + 1 open)
            self.assertEqual(adapter.candle_calls[0]["count"], 601)
            st = bot.store.stats()
            self.assertEqual(st["valid"], 601)
            self.assertEqual(st["closed"], 600)
            self.assertEqual(st["has_open"], 1)
            self.assertEqual(bot.store.valid_candles()[0]["time"], bar1["time"])
            self.assertEqual(bot.store.open_bar_key(), bar601["time"])

            # 2) WS updates the currently open bar #601 -> no bar_close sync scheduled
            bot._on_candle_received(dict(bar601, close=123.45, high=124.0))
            self.assertIsNone(bot._pending_bar_close_sync_key)
            self.assertEqual(bot.store.stats()["valid"], 601)
            self.assertEqual(bot.store.valid_candles()[0]["time"], bar1["time"])

            # Record Elliott & TEMA eval keys as if evaluated on WS #601 close
            bot._last_elliott_eval_bar_key = bar601["time"]
            bot._tema_last_eval_bar_key = bar601["time"]

            # 3) WS sends new bar #602 -> #601 is now closed!
            #    Bar #1 is evicted (bar #2 becomes #1), and 50-bar sync is scheduled for #601.
            bot._on_candle_received(dict(bar602))
            self.assertEqual(bot._pending_bar_close_sync_key, bar601["time"])
            st = bot.store.stats()
            self.assertEqual(st["valid"], 601)
            self.assertEqual(st["closed"], 600)
            self.assertEqual(st["has_open"], 1)
            self.assertEqual(bot.store.valid_candles()[0]["time"], bar2["time"])
            self.assertEqual(bot.store.open_bar_key(), bar602["time"])

            # 4) Broker REST now has refined #601 OHLCV + open #602
            refined_601 = dict(bar601, close=129.99, high=130.50)
            state["bars"] = [dict(b) for b in bars_602[:600]] + [refined_601, dict(bar602)]

            # Simulate sync delay elapsed and execute bar_close tail sync
            bot._pending_bar_close_detected_ts = time.time() - 10.0
            eval_keys_at_update: Dict[str, Any] = {}
            orig_update_indicators = bot.update_indicators

            def spy_update_indicators():
                eval_keys_at_update["elliott"] = bot._last_elliott_eval_bar_key
                eval_keys_at_update["tema"] = bot._tema_last_eval_bar_key
                return orig_update_indicators()

            with patch.object(bot, "_is_bar_key_open", side_effect=lambda k: k == bar602["time"]), \
                 patch.object(bot, "update_indicators", side_effect=spy_update_indicators):
                ok = bot._sync_bcs_historical_candles(
                    reason="bar_close",
                    tail_count=50,
                    expected_closed_key=bar601["time"],
                )

            self.assertTrue(ok)
            # Must have fetched only 51 bars (50 closed + 1 open), NOT 600!
            self.assertEqual(adapter.candle_calls[-1]["count"], 51)
            st = bot.store.stats()
            self.assertEqual(st["valid"], 601)
            self.assertEqual(st["closed"], 600)
            self.assertEqual(st["has_open"], 1)
            self.assertEqual(bot.store.valid_candles()[0]["time"], bar2["time"])
            self.assertEqual(bot.store.get_candle(bar601["time"])["close"], 129.99)
            # Because REST refined closed #601's OHLCV, Elliott and TEMA eval keys were reset BEFORE
            # update_indicators() so both indicators immediately re-evaluated on the refined bar!
            self.assertIsNone(eval_keys_at_update["elliott"])
            self.assertIsNone(eval_keys_at_update["tema"])

    def test_gap_exceeding_50_bars_upgrades_tail_sync_to_full_601(self):
        now_hour = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        bars_700 = _gen_bars(700, step_minutes=60, start_dt=now_hour - timedelta(hours=699))

        # Initial load: bars 0..600 (601 bars)
        state = {"bars": [dict(b) for b in bars_700[:601]]}

        def provider(ticker, iv, count):
            return [dict(b) for b in state["bars"][-count:]]

        adapter = _MockBcsLiveAdapter(provider)

        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._make_bot(tmpdir, adapter)
            self.assertEqual(len(adapter.candle_calls), 1)

            # Simulate 99-hour outage: REST now has bars up to 700, so tail 51 (649..700) does NOT overlap 0..600!
            state["bars"] = [dict(b) for b in bars_700]
            ok = bot._sync_bcs_historical_candles(reason="ws_reconnect", tail_count=50)
            self.assertTrue(ok)
            # First tried tail 51, detected no overlap, automatically upgraded to full 601!
            self.assertEqual([c["count"] for c in adapter.candle_calls[-2:]], [51, 601])
            st = bot.store.stats()
            self.assertEqual(st["closed"], 600)
            self.assertEqual(bot.store.valid_candles()[-1]["time"], bars_700[-1]["time"])

    def test_failed_startup_sync_respects_60s_backoff_instead_of_5s_spam(self):
        def failing_provider(ticker, iv, count):
            return None

        adapter = _MockBcsLiveAdapter(failing_provider)

        with tempfile.TemporaryDirectory() as tmpdir:
            bot = self._make_bot(tmpdir, adapter)
            bot.ensure_valid_token = MagicMock(return_value=True)
            # Startup made 1 attempt and failed
            self.assertEqual(len(adapter.candle_calls), 1)
            self.assertEqual(bot.store.stats()["valid"], 0)
            self.assertGreater(bot._last_bcs_candles_sync_attempt_ts, 0.0)

            # Run 3 ticks immediately within 60s -> must NOT hammer REST
            for _ in range(3):
                bot.run_tick()
            self.assertEqual(
                len(adapter.candle_calls),
                1,
                "Failed startup recovery should wait 60s backoff before retrying",
            )

            # Advance attempt timestamp past 60s -> next tick retries once
            bot._last_bcs_candles_sync_attempt_ts = time.time() - 65.0
            bot.run_tick()
            self.assertEqual(len(adapter.candle_calls), 2)

    def test_open_candle_stays_open_outside_market_hours(self):
        # Simulate starting/restarting outside MOEX session while the current weekly/hourly bucket is still active.
        now_hour = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        bars_30 = _gen_bars(30, step_minutes=60, start_dt=now_hour - timedelta(hours=29))
        current_open_bar = bars_30[-1]
        prev_closed_bar = bars_30[-2]

        adapter = _MockBcsLiveAdapter(lambda ticker, iv, count: [dict(b) for b in bars_30[-count:]])

        with tempfile.TemporaryDirectory() as tmpdir:
            with patch.object(MABot, "is_market_open", return_value=False):
                bot = self._make_bot(tmpdir, adapter)
                st = bot.store.stats()
                self.assertEqual(st["closed"], 29)
                self.assertEqual(st["has_open"], 1)
                self.assertEqual(bot.store.open_bar_key(), current_open_bar["time"])
                self.assertEqual(bot._tracked_open_bar_key, current_open_bar["time"])
                self.assertEqual(bot._last_synced_closed_bar_key, prev_closed_bar["time"])

                # Off-hours sync (e.g. ws_reconnect) must also keep the current bucket bar open
                ok = bot._sync_bcs_historical_candles(reason="ws_reconnect", tail_count=30)
                self.assertTrue(ok)
                st_after = bot.store.stats()
                self.assertEqual(st_after["closed"], 29)
                self.assertEqual(st_after["has_open"], 1)
                self.assertEqual(bot._tracked_open_bar_key, current_open_bar["time"])

                # An older bar strictly before the current bucket must still be treated as closed
                self.assertFalse(bot._is_bar_key_open(prev_closed_bar["time"]))
                self.assertTrue(bot._is_bar_key_open(current_open_bar["time"]))

    def test_per_bot_log_handler_routes_extra_bot_log_paths_from_hub_thread(self):
        import logging
        import robot_host
        from trading_bot.bcs_hub import BcsMarketDataHub, BcsMdRegistration, BcsTradingStreamsHub

        with tempfile.TemporaryDirectory() as tmpdir:
            log1 = os.path.join(tmpdir, "bot1", "bot.log")
            log2 = os.path.join(tmpdir, "bot2", "bot.log")
            handler = robot_host.PerBotFileLogHandler()
            test_logger = logging.getLogger("test.bcs_hub_routing")
            test_logger.setLevel(logging.INFO)
            test_logger.propagate = False
            test_logger.addHandler(handler)
            try:
                class _DummyProxy:
                    def __init__(self, path):
                        self.bot_log_path = path

                md_hub = BcsMarketDataHub(
                    client_id="client-1",
                    token_provider=lambda: None,
                    adapter=None,
                    dispatcher=MagicMock(),
                )
                p1, p2 = _DummyProxy(log1), _DummyProxy(log2)
                md_hub._proxy_regs[p1] = [
                    BcsMdRegistration(proxy=p1, ticker="IMOEXF", class_code="SPBFUT", timeframe="W", candles=True, price=True, orderbook=False)
                ]
                md_hub._proxy_regs[p2] = [
                    BcsMdRegistration(proxy=p2, ticker="SBER", class_code="TQBR", timeframe="H1", candles=True, price=True, orderbook=False)
                ]
                self.assertEqual(set(md_hub._bot_log_paths()), {log1, log2})

                tr_hub = BcsTradingStreamsHub(
                    client_id="client-1",
                    token_provider=lambda: None,
                    adapter=None,
                    dispatcher=MagicMock(),
                )
                tr_hub._proxies.add(p1)
                tr_hub._proxies.add(p2)
                self.assertEqual(set(tr_hub._bot_log_paths()), {log1, log2})

                # Emit from a thread without CTX.bot_log_path, passing extra={"bot_log_paths": ...}
                test_logger.warning(
                    "[client-1] разрыв Market Data WS БКС: connection lost",
                    extra={"bot_log_paths": md_hub._bot_log_paths()},
                )
            finally:
                test_logger.removeHandler(handler)
                handler.close()

            with open(log1, "r", encoding="utf-8") as f1, open(log2, "r", encoding="utf-8") as f2:
                c1, c2 = f1.read(), f2.read()
            self.assertIn("разрыв Market Data WS БКС: connection lost", c1)
            self.assertIn("разрыв Market Data WS БКС: connection lost", c2)


if __name__ == "__main__":
    unittest.main()

