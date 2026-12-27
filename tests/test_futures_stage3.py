# -*- coding: utf-8 -*-
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, date, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple
from unittest.mock import patch

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from trading_bot import FuturesBot, MABot
from trading_bot.adapters.base import (
    AccountBalance,
    BaseExchangeAdapter,
    MSK_TZ,
    OrderResult,
    OrderSide,
    OrderStatus,
    Position,
    TickerInfo,
    TradingSessionAvailability,
)


class FakeFuturesAdapter(BaseExchangeAdapter):
    """Детерминированный in-memory адаптер срочного рынка FORTS для тестов Stage 3."""

    def __init__(
        self,
        ticker: str = "RIM6",
        class_code: str = "SPBFUT",
        price: float = 110000.0,
        price_step: float = 10.0,
        step_price: Optional[float] = 18.45,
        price_scale: int = 0,
        lot_size: int = 1,
        initial_margin_buy: Optional[float] = 12500.0,
        initial_margin_sell: Optional[float] = 14000.0,
        expiration_date: Optional[str] = None,
        basic_asset: Optional[str] = "RTS",
        cash: float = 100000.0,
    ):
        if expiration_date is None and ticker != "SBER":
            expiration_date = (datetime.now(timezone.utc).date() + timedelta(days=30)).isoformat()
        self._broker_id = "bcs"
        self.ticker = ticker
        self.class_code = class_code
        self.price = price
        self.price_step = price_step
        self.step_price = step_price
        self.price_scale = price_scale
        self.lot_size = lot_size
        self.initial_margin_buy = initial_margin_buy
        self.initial_margin_sell = initial_margin_sell
        self.expiration_date = expiration_date
        self.basic_asset = basic_asset
        self.balance_available = cash
        self.pos_qty = 0.0
        self.pos_avg = 0.0
        self.availability = TradingSessionAvailability(
            available=True,
            reason="FORTS основная сессия",
            market_available=True,
            limit_available=True,
            session_key="2026-06-01:FORTS_MAIN",
        )
        self.sent_orders: List[Dict[str, Any]] = []
        self.order_statuses: Dict[str, OrderResult] = {}
        self.active_orders: List[OrderResult] = []
        self.candles: List[Dict[str, Any]] = self._make_default_candles(price, count=40)
        self.recorded_calls: List[Tuple[str, Any]] = []

    @staticmethod
    def _make_default_candles(base_price: float, count: int = 40) -> List[Dict[str, Any]]:
        start = datetime(2026, 6, 1, 7, 0, tzinfo=timezone.utc)
        out = []
        for i in range(count):
            t = start + timedelta(minutes=5 * i)
            c = base_price + (i % 3) * 10.0
            out.append({
                "time": t.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "open": c - 5.0,
                "high": c + 15.0,
                "low": c - 15.0,
                "close": c,
                "volume": 100 + i,
            })
        return out

    @property
    def broker_id(self) -> str:
        return self._broker_id

    @property
    def broker_name(self) -> str:
        return "FakeFutures"

    def authenticate(self) -> bool:
        return True

    def get_balance(self, force_refresh: bool = False) -> Optional[AccountBalance]:
        return AccountBalance(available=self.balance_available, total=self.balance_available, broker=self._broker_id)

    def get_position(self, ticker: str, force_refresh: bool = False) -> Tuple[float, float]:
        return self.pos_qty, self.pos_avg

    def get_positions(self, force_refresh: bool = False) -> List[Position]:
        if self.pos_qty == 0:
            return []
        return [
            Position(
                ticker=ticker,
                quantity=self.pos_qty,
                average_price=self.pos_avg,
                current_price=self.price,
                class_code=self.class_code,
            )
        ]

    def place_market_order(self, ticker: str, side: OrderSide, quantity: int, client_order_id: Optional[str] = None) -> OrderResult:
        return self._place("market", ticker, side, quantity, self.price, client_order_id)

    def place_limit_order(self, ticker: str, side: OrderSide, quantity: int, price: float, client_order_id: Optional[str] = None) -> OrderResult:
        return self._place("limit", ticker, side, quantity, price, client_order_id)

    def _place(self, otype: str, ticker: str, side: OrderSide, quantity: int, price: float, cid: Optional[str]) -> OrderResult:
        oid = f"fut_ord_{len(self.sent_orders) + 1}"
        cid_val = cid or f"cid_{oid}"
        self.sent_orders.append({
            "order_id": oid,
            "client_order_id": cid_val,
            "order_type": otype,
            "ticker": ticker,
            "side": side.value,
            "quantity": quantity,
            "price": price,
        })
        if side == OrderSide.BUY:
            self.pos_qty += float(quantity)
            if self.pos_qty > 0 and self.pos_avg <= 0:
                self.pos_avg = price
        else:
            self.pos_qty -= float(quantity)
            if self.pos_qty < 0 and self.pos_avg <= 0:
                self.pos_avg = price
        if abs(self.pos_qty) < 1e-9:
            self.pos_qty = 0.0
            self.pos_avg = 0.0
        res = OrderResult(
            success=True,
            order_id=oid,
            client_order_id=cid_val,
            status=OrderStatus.FILLED,
            executed_qty=float(quantity),
            avg_price=float(price),
            broker=self._broker_id,
        )
        self.order_statuses[oid] = res
        self.order_statuses[cid_val] = res
        return res

    def cancel_order(self, order_id: str) -> bool:
        return True

    def get_order_status(self, order_id: str, client_order_id: Optional[str] = None) -> Optional[OrderResult]:
        return self.order_statuses.get(order_id) or (self.order_statuses.get(client_order_id) if client_order_id else None)

    def get_active_orders(self, ticker: Optional[str] = None) -> List[OrderResult]:
        return list(self.active_orders)

    def get_ticker_price(self, ticker: str, class_code: Optional[str] = None) -> Optional[float]:
        self.recorded_calls.append(("get_ticker_price", class_code))
        return self.price

    def get_ticker_info(self, ticker: str, class_code: Optional[str] = None, force_refresh: bool = False) -> Optional[TickerInfo]:
        self.recorded_calls.append(("get_ticker_info", class_code))
        self.recorded_calls.append(("get_ticker_info_force", force_refresh))
        return TickerInfo(
            ticker=ticker,
            class_code=class_code or self.class_code,
            lot_size=self.lot_size,
            price_step=self.price_step,
            price_scale=self.price_scale,
            can_short=True,
            settle_code="T0",
            step_price=self.step_price,
            initial_margin_buy=self.initial_margin_buy,
            initial_margin_sell=self.initial_margin_sell,
            expiration_date=self.expiration_date,
            basic_asset=self.basic_asset,
        )

    def get_candles(self, ticker: str, interval_minutes: int = 5, count: int = 100, class_code: Optional[str] = None) -> Optional[List[Dict[str, Any]]]:
        self.recorded_calls.append(("get_candles", class_code))
        return list(self.candles)

    def get_trading_availability(self, ticker: Optional[str] = None, order_type: str = "market", class_code: Optional[str] = None) -> TradingSessionAvailability:
        self.recorded_calls.append(("get_trading_availability", class_code))
        return self.availability

    def get_orderbook(self, ticker: str, depth: int = 20, class_code: Optional[str] = None) -> Optional[Dict[str, Any]]:
        return {
            "bids": [{"price": self.price - self.price_step, "quantity": 50}],
            "asks": [{"price": self.price + self.price_step, "quantity": 50}],
        }


def _make_futures_bot(tmpdir: str, adapter: FakeFuturesAdapter, **kwargs) -> FuturesBot:
    defaults = dict(
        refresh_token="",
        ticker=adapter.ticker,
        adapter=adapter,
        workdir=tmpdir,
        clear_console=False,
        use_candle_subscription=False,
        class_code=adapter.class_code,
        trade_mode="both",
        order_type="limit",
        max_position_percent=100,
    )
    defaults.update(kwargs)
    bot = FuturesBot(**defaults)
    bot.access_token = "test_access_token"
    bot.token_expiry = datetime.now(timezone.utc) + timedelta(hours=1)
    return bot


class TestFuturesStage3Bot(unittest.TestCase):
    def test_export_inheritance_and_class_code_propagation(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(ticker="RIM6", class_code="SPBFUT", expiration_date="2026-12-28")
            bot = _make_futures_bot(tmpdir, adapter)
            self.assertIsInstance(bot, MABot)
            self.assertEqual(bot.bot_type, "futures")
            self.assertEqual(bot.class_code, "SPBFUT")
            self.assertEqual(bot._get_bot_label(), "Futures")
            self.assertEqual(bot.step_price, 18.45)
            self.assertEqual(bot.initial_margin_buy, 12500.0)
            self.assertEqual(bot.initial_margin_sell, 14000.0)
            self.assertEqual(bot.expiration_date, "2026-12-28")
            self.assertEqual(bot.basic_asset, "RTS")

            bot.get_current_price(force_update=True)
            bot.is_market_open()

            recorded = dict(adapter.recorded_calls)
            self.assertEqual(recorded.get("get_ticker_info"), "SPBFUT")
            self.assertEqual(recorded.get("get_candles"), "SPBFUT")
            self.assertEqual(recorded.get("get_ticker_price"), "SPBFUT")
            self.assertEqual(recorded.get("get_trading_availability"), "SPBFUT")

    def test_margin_based_contract_sizing_and_max_contracts(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(
                ticker="RIM6",
                price=110000.0,
                price_step=10.0,
                step_price=18.45,
                initial_margin_buy=12500.0,
                initial_margin_sell=14000.0,
                cash=50000.0,
            )
            bot = _make_futures_bot(tmpdir, adapter, max_position_percent=100)
            self.assertEqual(bot.calculate_quantity(110000.0, 100, side="buy"), 4)
            self.assertEqual(bot.calculate_quantity(110000.0, 100, side="sell"), 3)
            self.assertEqual(bot.calculate_quantity(110000.0, 50, side="buy"), 2)

            # Ограничение max_contracts=2 режет заявку и блокирует докупку при достижении лимита
            bot.max_contracts = 2
            self.assertEqual(bot.calculate_quantity(110000.0, 100, side="buy"), 2)
            bot.position_open = True
            bot.current_quantity = 2.0
            self.assertEqual(bot.calculate_quantity(110000.0, 100, side="buy"), 0)
            self.assertFalse(bot.can_open_new_position(is_short=False))

            # При нехватке свободных средств на ГО 1 контракта возвращается 0 и open_long отклоняется
            bot.position_open = False
            bot.current_quantity = 0.0
            bot.max_contracts = None
            adapter.balance_available = 10000.0
            bot.free_cash = 10000.0
            bot.available_cash = 10000.0
            self.assertEqual(bot.calculate_quantity(110000.0, 100, side="buy"), 0)
            self.assertFalse(bot.open_long(100, limit_price=110000.0))

            # Кейс IMOEXF (LOTVOLUME=10): даже если адаптер отдал lot_size=10 для SPBFUT,
            # FuturesBot.get_instrument_info фиксирует lot_size=1 и при max_contracts=5 рассчитывает 5 контрактов
            imoexf_adapter = FakeFuturesAdapter(
                ticker="IMOEXF",
                class_code="SPBFUT",
                lot_size=10,
                price=2275.0,
                price_step=0.5,
                step_price=5.0,
                initial_margin_buy=5600.0,
                initial_margin_sell=5600.0,
                cash=190990.66,
            )
            imoexf_bot = _make_futures_bot(tmpdir, imoexf_adapter, max_position_percent=50, max_contracts=5)
            info_res = imoexf_bot.get_instrument_info("IMOEXF", class_code="SPBFUT")
            self.assertEqual(imoexf_bot.lot_size, 1)
            self.assertEqual(info_res["lotSize"], 1)
            self.assertEqual(imoexf_bot.calculate_quantity(2275.0, 50, side="sell"), 5)

    def test_variation_margin_ruble_pnl_roe_and_equity(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            # 1. Индексный контракт RIM6: price_step=10, step_price=18.45, +200 пт * 2 контр. = +738 ₽
            adapter = FakeFuturesAdapter(
                ticker="RIM6",
                price=110200.0,
                price_step=10.0,
                step_price=18.45,
                initial_margin_buy=20000.0,
                initial_margin_sell=22000.0,
                cash=60000.0,
            )
            bot = _make_futures_bot(tmpdir, adapter)

            bot._apply_local_execution("1", 2.0, 110000.0)
            self.assertTrue(bot.position_open)
            self.assertEqual(bot.current_quantity, 2.0)
            self.assertEqual(bot.current_invested, 40000.0)  # 2 * 20000 ГО
            self.assertAlmostEqual(bot.get_unrealized_pnl_rub(110200.0), 738.0, places=2)
            # ROE % = 738 / 40000 * 100 = 1.845 -> 1.85%
            self.assertAlmostEqual(bot.get_unrealized_pnl_pct(110200.0), 1.85, places=2)
            # Эквити = free_cash (60000) + blocked_margin (40000) + unrealized (738)
            bot.cached_price = 110200.0
            self.assertAlmostEqual(bot._calculate_total_equity(), 100738.0, places=2)

            # Закрытие LONG -> realized_pl = 738 - 10 = 728 ₽, capital = 40000 ₽, ROE = 1.82%
            bot._update_realized_pl_from_execution(
                {
                    "orderId": "close_rim6_1",
                    "ticker": "RIM6",
                    "side": "2",
                    "executedQuantity": 2.0,
                    "price": 110200.0,
                    "commission": 10.0,
                },
                meta={"side": "sell", "prev_pos_side": "long", "prev_qty": 2.0, "prev_avg_price": 110000.0},
            )
            self.assertAlmostEqual(bot.realized_pl, 728.0, places=2)
            self.assertEqual(bot.execution_history[-1]["capital"], 40000.0)
            self.assertEqual(bot.get_effective_capital(), 40000.0)
            self.assertAlmostEqual(bot.get_realized_pnl_pct(), 1.82, places=2)

        with tempfile.TemporaryDirectory() as tmpdir2:
            # 2. Нефть BRM6 в USD (82.50 -> 81.50 SHORT, price_step=0.01, step_price=7.85 ₽, 3 контр.)
            adapter_br = FakeFuturesAdapter(
                ticker="BRM6",
                price=81.50,
                price_step=0.01,
                step_price=7.85,
                price_scale=2,
                initial_margin_buy=15000.0,
                initial_margin_sell=16000.0,
                cash=100000.0,
            )
            bot_br = _make_futures_bot(tmpdir2, adapter_br)
            bot_br._apply_local_execution("2", 3.0, 82.50)
            self.assertEqual(bot_br.short_invested, 48000.0)  # 3 * 16000
            self.assertAlmostEqual(bot_br.get_unrealized_pnl_rub(81.50), 2355.0, places=2)

            bot_br._update_realized_pl_from_execution(
                {
                    "orderId": "close_brm6_1",
                    "ticker": "BRM6",
                    "side": "1",
                    "executedQuantity": 3.0,
                    "price": 81.50,
                    "commission": 5.0,
                },
                meta={"side": "buy", "prev_pos_side": "short", "prev_qty": 3.0, "prev_avg_price": 82.50},
            )
            self.assertAlmostEqual(bot_br.realized_pl, 2350.0, places=2)
            self.assertEqual(bot_br.get_effective_capital(), 48000.0)
            # ROE от ГО = 2350 / 48000 * 100 = 4.90% (а не 2350 / (3*82.50) = 949%!)
            self.assertAlmostEqual(bot_br.get_realized_pnl_pct(), 4.90, places=2)

    def test_restart_preserves_futures_pl_history_and_sanitizes_phantom(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            pl_file = os.path.join(tmpdir, "realized_pl_state.json")
            with open(pl_file, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "realized_pl": 728.0,
                        "trades_count": 1,
                        "execution_history": [
                            {
                                "timestamp": "2026-06-01T10:00:00+00:00",
                                "order_id": "valid_rim6",
                                "side": "2",
                                "quantity": 2.0,
                                "entry_price": 110000.0,
                                "price": 110200.0,
                                "capital": 40000.0,
                                "pl": 728.0,
                                "commission": 10.0,
                            }
                        ],
                        "own_position_confirmed": True,
                        "own_position_side": "long",
                        "own_position_qty": 2.0,
                        "own_average_price": 110200.0,
                    },
                    f,
                    ensure_ascii=False,
                    indent=2,
                )

            adapter = FakeFuturesAdapter(
                ticker="RIM6",
                price=110200.0,
                price_step=10.0,
                step_price=18.45,
                initial_margin_buy=20000.0,
                initial_margin_sell=22000.0,
            )
            adapter.pos_qty = 2.0
            adapter.pos_avg = 110200.0
            bot = _make_futures_bot(tmpdir, adapter)
            # Валидная фьючерсная сделка (728 ₽ при разнице 200 пт) не должна удалиться санатором
            self.assertEqual(len(bot.execution_history), 1)
            self.assertAlmostEqual(bot.realized_pl, 728.0, places=2)
            # Восстановленная позиция должна считать current_invested по ГО (40000), а не 2 * 110200
            self.assertEqual(bot.current_invested, 40000.0)

            # Теперь добавим заведомо фантомную запись (pl=99999 вместо 738) -> санатор обязан её удалить
            with open(pl_file, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "realized_pl": 100727.0,
                        "trades_count": 2,
                        "execution_history": [
                            {
                                "timestamp": "2026-06-01T10:00:00+00:00",
                                "order_id": "valid_rim6",
                                "side": "2",
                                "quantity": 2.0,
                                "entry_price": 110000.0,
                                "price": 110200.0,
                                "capital": 40000.0,
                                "pl": 728.0,
                                "commission": 10.0,
                            },
                            {
                                "timestamp": "2026-06-01T10:15:00+00:00",
                                "order_id": "phantom_rim6",
                                "side": "2",
                                "quantity": 2.0,
                                "entry_price": 110000.0,
                                "price": 110200.0,
                                "capital": 40000.0,
                                "pl": 99999.0,
                                "commission": 10.0,
                            },
                        ],
                    },
                    f,
                    ensure_ascii=False,
                    indent=2,
                )
            bot2 = _make_futures_bot(tmpdir, adapter)
            self.assertEqual(len(bot2.execution_history), 1)
            self.assertEqual(bot2.execution_history[0]["order_id"], "valid_rim6")
            self.assertAlmostEqual(bot2.realized_pl, 728.0, places=2)

    def test_state_json_schema_and_config_signature_reset(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(ticker="SiM6", price=90500.0, price_step=1.0, step_price=1.0)
            bot = _make_futures_bot(
                tmpdir,
                adapter,
                max_contracts=5,
                close_before_expiration_days=2,
                auto_close_on_expiration=True,
                avoid_clearing_minutes=3,
            )
            bot.deferred_order = {
                "side": "buy",
                "price": 90500.0,
                "signal_price": 90500.0,
                "created_at": datetime.now(timezone.utc).timestamp(),
                "reason": "SIGNAL_OUTSIDE_SESSION",
            }
            bot.save_state()

            state_path = os.path.join(tmpdir, "state.json")
            self.assertTrue(os.path.exists(state_path))
            with open(state_path, "r", encoding="utf-8") as f:
                st = json.load(f)

            self.assertEqual(st["bot_type"], "futures")
            self.assertEqual(st["class_code"], "SPBFUT")
            self.assertIn("multik_state", st)
            self.assertIn("futures_state", st)
            self.assertEqual(st["futures_state"]["step_price"], 1.0)
            self.assertEqual(st["futures_state"]["max_contracts"], 5)
            self.assertEqual(st["futures_state"]["avoid_clearing_minutes"], 3)
            self.assertTrue(st["futures_state"]["auto_close_on_expiration"])

            # При тех же настройках deferred_order восстанавливается
            bot_same = _make_futures_bot(
                tmpdir,
                adapter,
                max_contracts=5,
                close_before_expiration_days=2,
                auto_close_on_expiration=True,
                avoid_clearing_minutes=3,
            )
            self.assertIsNotNone(bot_same.deferred_order)

            # При изменении max_contracts config_signature меняется и deferred_order сбрасывается
            bot_changed = _make_futures_bot(
                tmpdir,
                adapter,
                max_contracts=10,
                close_before_expiration_days=2,
                auto_close_on_expiration=True,
                avoid_clearing_minutes=3,
            )
            self.assertIsNone(bot_changed.deferred_order)

    def test_clearing_buffer_blocks_entries_only_and_clearing_defers_signal(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(ticker="SiM6", price=90500.0, price_step=1.0, step_price=1.0)
            bot = _make_futures_bot(tmpdir, adapter, avoid_clearing_minutes=2)

            # 12:00 MSK (09:00 UTC) -> торговое окно без клиринга
            t_main = datetime(2026, 6, 1, 9, 0, tzinfo=timezone.utc)
            in_clr, _ = bot.is_in_clearing_or_buffer(t_main)
            self.assertFalse(in_clr)

            # 13:59 MSK (10:59 UTC) -> буфер перед дневным клирингом (14:00)
            t_buf_day = datetime(2026, 6, 1, 10, 59, tzinfo=timezone.utc)
            in_clr_day, reason_day = bot.is_in_clearing_or_buffer(t_buf_day)
            self.assertTrue(in_clr_day)
            self.assertIn("pre_day_clearing_buffer", reason_day)

            # 18:49 MSK (15:49 UTC) -> буфер перед вечерним клирингом (18:50)
            t_buf_evn = datetime(2026, 6, 1, 15, 49, tzinfo=timezone.utc)
            in_clr_evn, reason_evn = bot.is_in_clearing_or_buffer(t_buf_evn)
            self.assertTrue(in_clr_evn)
            self.assertIn("pre_evening_clearing_buffer", reason_evn)

            # Во время буфера входы в LONG/SHORT заблокированы, но close_long остается разрешен
            with patch.object(bot, "is_in_clearing_or_buffer", return_value=(True, "pre_day_clearing_buffer_2m")):
                self.assertFalse(bot.can_open_new_position(is_short=False))
                self.assertFalse(bot.can_open_new_position(is_short=True))
                bot.position_open = True
                bot.current_quantity = 2.0
                adapter.pos_qty = 2.0
                adapter.pos_avg = 90500.0
                self.assertTrue(bot.close_long())
                self.assertEqual(adapter.sent_orders[-1]["side"].lower(), "sell")
                self.assertEqual(adapter.sent_orders[-1]["quantity"], 2)

            # Во время самого клиринга (market_open=False) индикаторный сигнал ставится в очередь deferred_order
            bot.position_open = False
            bot.current_quantity = 0.0
            bot.short_position_open = False
            bot.short_quantity = 0.0
            adapter.sent_orders.clear()
            adapter.availability = TradingSessionAvailability(
                available=False,
                reason="Дневной клиринг FORTS (14:00–14:05 МСК)",
                market_available=False,
                limit_available=False,
                session_key="2026-06-01:FORTS_DAY_CLEARING",
            )
            with patch.object(bot, "check_signal", return_value="BUY"):
                bot.run_tick()
            self.assertEqual(len(adapter.sent_orders), 0)
            self.assertIsNotNone(bot.deferred_order)
            self.assertEqual(bot.deferred_order["reason"], "SIGNAL_OUTSIDE_SESSION")
            self.assertEqual(bot.deferred_order["side"], "buy")

    def test_expiration_guard_blocks_entry_and_auto_closes_position(self):
        today_msk = datetime.now(timezone.utc).astimezone(MSK_TZ).date()
        exp_today = today_msk.isoformat()
        exp_future = (today_msk + timedelta(days=10)).isoformat()

        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(
                ticker="SiM6",
                price=90500.0,
                price_step=1.0,
                step_price=1.0,
                expiration_date=exp_today,
            )
            bot = _make_futures_bot(
                tmpdir,
                adapter,
                close_before_expiration_days=1,
                auto_close_on_expiration=True,
            )
            with patch.object(bot, "is_in_clearing_or_buffer", return_value=(False, "")):
                self.assertTrue(bot.is_expiration_entry_blocked())
                self.assertFalse(bot.can_open_new_position(is_short=False))
                self.assertFalse(bot.can_open_new_position(is_short=True))

            # Открыта LONG позиция в день экспирации при auto_close_on_expiration=True -> _pre_tick_guard закрывает её
            bot.position_open = True
            bot.current_quantity = 2.0
            bot.average_price = 90000.0
            adapter.pos_qty = 2.0
            adapter.pos_avg = 90000.0
            sleep_sec = bot._pre_tick_guard(1000.0, 90500.0, True)
            self.assertEqual(sleep_sec, 2.0)
            self.assertEqual(bot._last_close_reason, "expiration")
            self.assertEqual(len(adapter.sent_orders), 1)
            self.assertEqual(adapter.sent_orders[0]["side"].lower(), "sell")
            self.assertEqual(adapter.sent_orders[0]["quantity"], 2)

            # При далёкой экспирации (+10 дней) входы разрешены
            bot.expiration_date = exp_future
            bot.position_open = False
            bot.current_quantity = 0.0
            with patch.object(bot, "is_in_clearing_or_buffer", return_value=(False, "")):
                self.assertFalse(bot.is_expiration_entry_blocked())
                self.assertTrue(bot.can_open_new_position(is_short=False))

    def test_multik_backwards_compatibility_unchanged(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(
                ticker="SBER",
                class_code="TQBR",
                price=300.0,
                price_step=0.01,
                step_price=None,
                price_scale=2,
                lot_size=10,
                initial_margin_buy=None,
                initial_margin_sell=None,
                expiration_date=None,
                cash=30000.0,
            )
            bot = MABot(
                refresh_token="",
                ticker="SBER",
                adapter=adapter,
                workdir=tmpdir,
                clear_console=False,
                use_candle_subscription=False,
            )
            self.assertEqual(bot.bot_type, "multik")
            self.assertEqual(bot.class_code, "TQBR")
            self.assertEqual(bot._get_bot_label(), "Multik")
            self.assertEqual(bot.calculate_quantity(300.0, 100), 100)
            self.assertEqual(bot._calculate_raw_trade_pl("2", 10, 300.0, 310.0), 100.0)

    def test_finam_trades_stream_and_partial_fill_timeout_use_futures_hooks(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(
                ticker="RIM6",
                price=110200.0,
                price_step=10.0,
                step_price=18.45,
                initial_margin_buy=15000.0,
                initial_margin_sell=16000.0,
                cash=100000.0,
            )
            bot = _make_futures_bot(tmpdir, adapter)

            # 1. Финам SubscribeTrades уточняет цену закрытия ордера (110150 -> 110200) через _calculate_raw_trade_pl (step_price)
            bot._placed_order_ids.add("finam_close_1")
            bot.execution_history.append({
                "timestamp": "2026-06-01T10:00:00+00:00",
                "order_id": "finam_close_1",
                "side": "2",
                "quantity": 2.0,
                "entry_price": 110000.0,
                "price": 110150.0,
                "capital": 30000.0,
                "pl": 548.5,  # ((150 / 10) * 18.45 * 2) - 5.0
                "commission": 5.0,
            })
            bot.realized_pl = 548.5
            bot.daily_realized_pl = 548.5

            bot._on_finam_order_trade({
                "ticker": "RIM6@RTSX",
                "trade_id": "tr_1001",
                "order_id": "finam_close_1",
                "price": 110200.0,
                "quantity": 2.0,
                "commission": 5.0,
                "side": "SELL",
            })
            # При уточненной цене 110200 (+200 пт): (200 / 10) * 18.45 * 2 - 5.0 = 733.0 ₽
            self.assertAlmostEqual(bot.realized_pl, 733.0, places=2)
            self.assertAlmostEqual(bot.execution_history[-1]["pl"], 733.0, places=2)

            # 2. Финам SubscribeTrades уточняет цену открывающего ордера -> current_invested остаётся заблокированным ГО (2 * 15000 = 30000 ₽)
            bot.position_open = True
            bot.current_quantity = 2.0
            bot.average_price = 110000.0
            bot.current_invested = 30000.0
            bot._placed_order_ids.add("finam_open_1")
            bot._finam_recent_filled_orders = {
                "finam_open_1": {
                    "used_fallback_price": True,
                    "is_closing": False,
                    "applied_price": 110000.0,
                    "side_code": "1",
                }
            }
            bot._on_finam_order_trade({
                "ticker": "RIM6@RTSX",
                "trade_id": "tr_1002",
                "order_id": "finam_open_1",
                "price": 110050.0,
                "quantity": 2.0,
                "commission": 5.0,
                "side": "BUY",
            })
            self.assertEqual(bot.average_price, 110050.0)
            self.assertEqual(bot.current_invested, 30000.0)

    def test_missing_exchange_spec_blocks_entry_without_synthetic_defaults_and_recovers(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(
                ticker="XXZ9",
                price=110000.0,
                price_step=0.0,
                step_price=None,
                initial_margin_buy=None,
                initial_margin_sell=None,
                cash=100000.0,
            )
            with patch("trading_bot.futures_bot.get_futures_spec_moex", return_value=None), \
                 patch("trading_bot.base_bot.get_futures_spec_moex", return_value=None):
                bot = _make_futures_bot(tmpdir, adapter)
                # Никаких искусственных 1.0 или 25% от номинала не подставляется
                self.assertIsNone(bot.price_step)
                self.assertEqual(bot.get_effective_step_price(), 0.0)
                self.assertEqual(bot.get_effective_initial_margin("buy", ref_price=110000.0), 0.0)
                self.assertFalse(bot.has_valid_futures_spec("buy"))
                self.assertEqual(bot.calculate_quantity(110000.0, 100, side="buy"), 0)
                with patch.object(bot, "is_in_clearing_or_buffer", return_value=(False, "")):
                    self.assertFalse(bot.can_open_new_position(is_short=False))
                    self.assertFalse(bot.open_long(100, limit_price=110000.0))
                self.assertEqual(len(adapter.sent_orders), 0)

                # Как только биржа/брокер отдает реальную спецификацию контракта, робот автоматически подхватывает её
                adapter.price_step = 10.0
                adapter.step_price = 18.45
                adapter.initial_margin_buy = 25000.0
                adapter.initial_margin_sell = 25000.0
                bot._last_spec_retry_ts = 0.0
                with patch.object(bot, "is_in_clearing_or_buffer", return_value=(False, "")):
                    self.assertTrue(bot.can_open_new_position(is_short=False))
                    self.assertEqual(bot.calculate_quantity(110000.0, 100, side="buy"), 4)
                    self.assertEqual(bot.price_step, 10.0)
                    self.assertEqual(bot.get_effective_step_price(), 18.45)
                    self.assertEqual(bot.get_effective_initial_margin("buy"), 25000.0)

    def test_position_sizing_skips_when_budget_below_single_contract_margin_unless_opted_in(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(
                ticker="SIM6",
                price=90000.0,
                price_step=1.0,
                step_price=1.0,
                initial_margin_buy=30000.0,
                initial_margin_sell=30000.0,
                cash=100000.0,
            )
            bot = _make_futures_bot(tmpdir, adapter)
            self.assertFalse(bot.allow_min_one_contract)
            # Депозит 100k, ГО = 30k: 10% (10k) и 29% (29k) < 30k -> вход пропущен (0)
            self.assertEqual(bot.calculate_quantity(90000.0, 10, side="buy"), 0)
            self.assertEqual(bot.calculate_quantity(90000.0, 29, side="buy"), 0)
            # 30% (30k) -> 1 контракт; 100% (100k) -> 3 контракта
            self.assertEqual(bot.calculate_quantity(90000.0, 30, side="buy"), 1)
            self.assertEqual(bot.calculate_quantity(90000.0, 100, side="buy"), 3)
            with patch.object(bot, "is_in_clearing_or_buffer", return_value=(False, "")):
                self.assertFalse(bot.open_long(10, limit_price=90000.0))
            self.assertEqual(len(adapter.sent_orders), 0)

            # При явном opt-in allow_min_one_contract=True при нехватке % лимита берется 1 контракт
            bot_opt = _make_futures_bot(tmpdir, adapter, allow_min_one_contract=True)
            self.assertTrue(bot_opt.allow_min_one_contract)
            self.assertEqual(bot_opt.calculate_quantity(90000.0, 10, side="buy"), 1)
            self.assertEqual(bot_opt.calculate_quantity(90000.0, 100, side="buy"), 3)

    def test_auto_close_on_expiration_defaults_true_and_triggers_at_threshold_days(self):
        today_msk = datetime.now(timezone.utc).astimezone(MSK_TZ).date()
        exp_in_2d = (today_msk + timedelta(days=2)).isoformat()

        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(
                ticker="SIM6",
                price=90500.0,
                price_step=1.0,
                step_price=1.0,
                expiration_date=exp_in_2d,
            )
            # По умолчанию auto_close_on_expiration=True
            bot = _make_futures_bot(
                tmpdir,
                adapter,
                close_before_expiration_days=2,
            )
            self.assertTrue(bot.auto_close_on_expiration)
            bot.position_open = True
            bot.current_quantity = 2.0
            bot.average_price = 90000.0
            adapter.pos_qty = 2.0
            adapter.pos_avg = 90000.0

            # За 2 дня до экспирации при close_before_expiration_days=2 позиция автозакрывается
            sleep_sec = bot._pre_tick_guard(1000.0, 90500.0, True)
            self.assertEqual(sleep_sec, 2.0)
            self.assertEqual(bot._last_close_reason, "expiration")
            self.assertEqual(len(adapter.sent_orders), 1)
            self.assertEqual(adapter.sent_orders[0]["side"].lower(), "sell")
            self.assertEqual(adapter.sent_orders[0]["quantity"], 2)

            # При явном auto_close_on_expiration=False позиция не закрывается
            adapter.sent_orders.clear()
            bot_off = _make_futures_bot(
                tmpdir,
                adapter,
                close_before_expiration_days=2,
                auto_close_on_expiration=False,
            )
            self.assertFalse(bot_off.auto_close_on_expiration)
            bot_off.position_open = True
            bot_off.current_quantity = 2.0
            bot_off.average_price = 90000.0
            self.assertIsNone(bot_off._pre_tick_guard(1000.0, 90500.0, True))
            self.assertEqual(len(adapter.sent_orders), 0)

    def test_partial_fill_on_close_long_and_close_short_no_desync_or_phantom_flip(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(
                ticker="RIM6",
                price=110200.0,
                price_step=10.0,
                step_price=18.45,
                initial_margin_buy=15000.0,
                initial_margin_sell=16000.0,
                cash=100000.0,
            )
            # Проверяем режим market-заявок, где раньше close_long() преждевременно обнулял current_quantity = 0
            bot = _make_futures_bot(tmpdir, adapter, order_type="market", trade_mode="both")
            bot.position_open = True
            bot.current_quantity = 5.0
            bot.average_price = 110000.0
            bot.current_invested = 75000.0
            bot._peak_position_price = 110300.0
            adapter.pos_qty = 5.0
            adapter.pos_avg = 110000.0

            # Моделируем частичное исполнение закрывающего ордера (по Варианту 2 штатный выход фьючерса идёт лимитным Maker-ордером): 2 из 5 контрактов исполнены сразу
            def _partial_close_limit(ticker, side, quantity, price, client_order_id=None):
                oid = "ord_partial_close_1"
                cid_val = client_order_id or "cid_partial_close_1"
                adapter.sent_orders.append({
                    "order_id": oid,
                    "client_order_id": cid_val,
                    "order_type": "limit",
                    "ticker": ticker,
                    "side": side.value,
                    "quantity": quantity,
                    "price": price,
                })
                adapter.pos_qty = 3.0
                res = OrderResult(
                    success=True,
                    order_id=oid,
                    client_order_id=cid_val,
                    status=OrderStatus.PARTIALLY_FILLED,
                    executed_qty=2.0,
                    avg_price=110200.0,
                    commission=4.0,
                    broker="bcs",
                )
                adapter.order_statuses[oid] = res
                adapter.order_statuses[cid_val] = res
                return res

            with patch.object(adapter, "place_limit_order", side_effect=_partial_close_limit):
                closed = bot.close_long()
            self.assertTrue(closed)
            # Позиция НЕ должна сброситься в 0 и НЕ должна перевернуться в фантомный SHORT: остаток = 3 контракта
            self.assertTrue(bot.position_open)
            self.assertFalse(bot.short_position_open)
            self.assertEqual(bot.current_quantity, 3.0)
            self.assertEqual(bot.short_quantity, 0.0)
            self.assertEqual(bot._peak_position_price, 110300.0)
            # Частичный P&L за 2 исполненных контракта (+200 пт -> 20 * 18.45 * 2 - 4 = 734.0 ₽) учтён сразу
            self.assertAlmostEqual(bot.realized_pl, 734.0, places=2)

            # Если в очереди стоял разворот REVERSE_TO_SHORT, а по частично исполненному закрытию наступил таймаут 120 с,
            # бот отменяет остаток, создаёт PARTIAL_FILL_REMAINDER на 3 контракта и сохраняет pending_reverse_order
            bot._register_deferred_order(
                {
                    "side": "sell",
                    "price": 110200.0,
                    "signal_price": 110200.0,
                    "is_short": True,
                    "is_closing": False,
                    "signal_reason": "reverse",
                },
                reason="REVERSE_TO_SHORT",
            )
            active_cid = bot.active_orders[0]
            bot._active_order_meta[active_cid]["partial_fill_at"] = datetime.now(timezone.utc).timestamp() - 130.0
            bot.reconcile_active_orders(force=True)

            self.assertIsNotNone(bot.deferred_order)
            self.assertEqual(bot.deferred_order["reason"], "PARTIAL_FILL_REMAINDER")
            self.assertTrue(bot.deferred_order["is_closing"])
            self.assertEqual(bot.deferred_order["quantity"], 3)
            self.assertIn("pending_reverse_order", bot.deferred_order)
            self.assertEqual(bot.deferred_order["pending_reverse_order"]["reason"], "REVERSE_TO_SHORT")
            # P&L не задвоился при отмене частично исполненного ордера
            self.assertAlmostEqual(bot.realized_pl, 734.0, places=2)

            # Дозакрываем оставшиеся 3 контракта: позиция полностью закрывается, а REVERSE_TO_SHORT восстанавливается
            bot.close_long()
            self.assertFalse(bot.position_open)
            self.assertFalse(bot.short_position_open)
            self.assertEqual(bot.current_quantity, 0.0)
            # Итоговый P&L за все 5 контрактов: 734.0 + (20 * 18.45 * 3) = 734.0 + 1107.0 = 1841.0 ₽
            self.assertAlmostEqual(bot.realized_pl, 1841.0, places=2)
            self.assertIsNotNone(bot.deferred_order)
            self.assertEqual(bot.deferred_order["reason"], "REVERSE_TO_SHORT")
            self.assertFalse(bot.deferred_order["is_closing"])

            # Дополнительная проверка защиты _apply_local_execution(..., is_closing=True):
            # даже если придёт дублирующий пакет закрытия сверх остатка, позиция не уйдёт в противоположный знак
            bot._apply_local_execution("2", 5.0, 110200.0, is_closing=True)
            self.assertFalse(bot.position_open)
            self.assertFalse(bot.short_position_open)
            self.assertEqual(bot.current_quantity, 0.0)
            self.assertEqual(bot.short_quantity, 0.0)

    def test_exchange_clock_offset_synchronization_for_clearing_windows(self):
        from trading_bot.utils import (
            get_exchange_clock_offset_sec,
            set_exchange_clock_offset_sec,
            update_exchange_clock_offset_from_response,
        )

        class _FakeResp:
            def __init__(self, headers):
                self.headers = headers

        prev_offset = get_exchange_clock_offset_sec()
        try:
            set_exchange_clock_offset_sec(0.0)
            with tempfile.TemporaryDirectory() as tmpdir:
                adapter = FakeFuturesAdapter(ticker="RIM6", price=110000.0, price_step=10.0, step_price=18.45)
                adapter.server_time_utc = None
                bot = _make_futures_bot(tmpdir, adapter, avoid_clearing_minutes=1)

                # Локальные часы показывают 13:58:20 МСК (10:58:20 UTC) — еще вне 1-минутного буфера до 14:00,
                # но сервер биржи опережает локальные часы на +105 секунд (на бирже уже 14:00:05 МСК — идет дневной клиринг!)
                local_fake_utc = datetime(2026, 6, 1, 10, 58, 20, tzinfo=timezone.utc)
                server_systime_msk = "2026-06-01 14:00:05"

                with patch("trading_bot.utils.datetime") as mock_dt:
                    mock_dt.now.return_value = local_fake_utc
                    mock_dt.strptime = datetime.strptime
                    mock_dt.fromisoformat = datetime.fromisoformat
                    update_exchange_clock_offset_from_response(
                        _FakeResp({}),
                        local_now_utc=local_fake_utc,
                        payload={
                            "marketdata": {
                                "columns": ["SECID", "SYSTIME"],
                                "data": [["RIM6", server_systime_msk]],
                            }
                        },
                    )
                    self.assertAlmostEqual(get_exchange_clock_offset_sec(), 105.0, places=1)
                    exch_now = bot.get_exchange_now_utc()
                    self.assertEqual(exch_now, datetime(2026, 6, 1, 11, 0, 5, tzinfo=timezone.utc))
                    in_clr, reason = bot.is_in_clearing_or_buffer()
                    self.assertTrue(in_clr)
                    self.assertEqual(reason, "day_clearing")
                    in_actual, act_reason, clr_end = bot.is_in_actual_clearing()
                    self.assertTrue(in_actual)
                    self.assertEqual(act_reason, "day_clearing")
                    self.assertEqual(clr_end, datetime(2026, 6, 1, 11, 5, 0, tzinfo=timezone.utc))
        finally:
            set_exchange_clock_offset_sec(prev_offset)

    def test_protective_exits_and_broker_reject_during_forts_clearing_defer_without_spam(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(
                ticker="RIM6",
                price=109000.0,
                price_step=10.0,
                step_price=18.45,
                initial_margin_buy=15000.0,
                initial_margin_sell=16000.0,
                cash=100000.0,
            )
            bot = _make_futures_bot(
                tmpdir,
                adapter,
                order_type="market",
                adverse_exit_percent=1.0,
                use_breakeven=True,
                breakeven_percent=2.0,
            )
            bot.position_open = True
            bot.current_quantity = 2.0
            bot.average_price = 110000.0
            bot.current_invested = 30000.0
            adapter.pos_qty = 2.0
            adapter.pos_avg = 110000.0

            # 1. Во время дневного клиринга (14:02 МСК = 11:02 UTC) цена пробивает Adverse Exit (109000 при входе 110000):
            # бот НЕ отправляет заявку в закрытую клиринговую сессию, а ставит CLEARING_DEFERRED_EXIT и кулдаун до 14:05:05 МСК
            clearing_utc = datetime(2026, 6, 1, 11, 2, 0, tzinfo=timezone.utc)
            clearing_end_utc = datetime(2026, 6, 1, 11, 5, 0, tzinfo=timezone.utc)
            adapter.availability = TradingSessionAvailability(
                available=False,
                reason="Дневной клиринг FORTS (14:00–14:05 МСК)",
                market_available=False,
                limit_available=False,
                session_key="2026-06-01:FORTS_DAY_CLEARING",
            )
            with patch.object(bot, "get_exchange_now_utc", return_value=clearing_utc), \
                 patch.object(bot, "is_in_actual_clearing", return_value=(True, "day_clearing", clearing_end_utc)):
                bot.run_tick()

            self.assertEqual(len(adapter.sent_orders), 0)
            self.assertTrue(bot.position_open)
            self.assertIsNotNone(bot.deferred_order)
            self.assertEqual(bot.deferred_order["reason"], "CLEARING_DEFERRED_EXIT")
            self.assertTrue(bot.deferred_order["is_closing"])
            self.assertEqual(bot.deferred_order["side"], "sell")
            self.assertEqual(bot.deferred_order["signal_reason"], "adverse_exit")
            self.assertEqual(bot.deferred_order["chases_count"], 0)

            # 2. Если ордер был отправлен на самой границе 14:00:00 МСК и получил синхронный реджект клиринга от брокера:
            # он НЕ должен увеличивать _market_reject_count и обязан поставить кулдаун до конца клиринга (~185 с)
            bot.deferred_order = None
            bot._clearing_cooldown_until_ts = 0.0
            bot._order_retry_cooldown_until = 0.0
            with patch("trading_bot.base_bot.get_exchange_now_utc", return_value=clearing_utc):
                bot._handle_sync_order_reject(
                    side="sell",
                    qty=2,
                    price=109000.0,
                    is_short=False,
                    is_closing=True,
                    err_text="Биржа не принимает заявки: приостановлен режим торгов (клиринг FORTS)",
                    is_limit=False,
                )
            self.assertEqual(getattr(bot, "_market_reject_count", 0), 0)
            self.assertIsNotNone(bot.deferred_order)
            self.assertEqual(bot.deferred_order["reason"], "CLEARING_DEFERRED_EXIT")
            self.assertTrue(bot.deferred_order["is_closing"])
            rem_cd = bot._order_retry_cooldown_until - time_module_now()
            self.assertGreaterEqual(rem_cd, 175.0)

            # 3. После окончания клиринга (14:05:10 МСК) рынок открывается и отложенный защитный выход закрывает позицию
            post_clearing_utc = datetime(2026, 6, 1, 11, 5, 10, tzinfo=timezone.utc)
            bot._clearing_cooldown_until_ts = 0.0
            bot._order_retry_cooldown_until = 0.0
            bot._last_adverse_exit_attempt_ts = 0.0
            adapter.availability = TradingSessionAvailability(
                available=True,
                reason="FORTS основная сессия",
                market_available=True,
                limit_available=True,
                session_key="2026-06-01:FORTS_MAIN",
            )
            with patch.object(bot, "get_exchange_now_utc", return_value=post_clearing_utc), \
                 patch.object(bot, "is_in_actual_clearing", return_value=(False, "", None)):
                bot.run_tick()

            self.assertEqual(len(adapter.sent_orders), 1)
            self.assertEqual(adapter.sent_orders[0]["side"].lower(), "sell")
            self.assertEqual(adapter.sent_orders[0]["quantity"], 2)
            self.assertFalse(bot.position_open)
            self.assertEqual(bot.current_quantity, 0.0)

    def test_trading_days_to_expiration_skips_weekends(self):
        # Пятница 2026-06-12 МСК, экспирация в понедельник 2026-06-15:
        # календарных дней = 3 (пт -> сб -> вс -> пн), но торговых дней (Пн-Пт) = 1!
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(
                ticker="SIM6",
                price=90500.0,
                price_step=1.0,
                step_price=1.0,
                expiration_date="2026-06-15",
            )
            bot = _make_futures_bot(
                tmpdir,
                adapter,
                close_before_expiration_days=1,
                auto_close_on_expiration=True,
            )
            friday_noon_utc = datetime(2026, 6, 12, 9, 0, 0, tzinfo=timezone.utc)  # 12:00 MSK Friday
            thursday_noon_utc = datetime(2026, 6, 11, 9, 0, 0, tzinfo=timezone.utc)  # 12:00 MSK Thursday

            with patch.object(bot, "get_exchange_now_utc", return_value=thursday_noon_utc), \
                 patch.object(bot, "is_in_clearing_or_buffer", return_value=(False, "")):
                self.assertEqual(bot.get_days_to_expiration(), 2)
                self.assertEqual(bot.get_calendar_days_to_expiration(), 4)
                self.assertFalse(bot.is_expiration_entry_blocked())
                self.assertTrue(bot.can_open_new_position(is_short=False))

            with patch.object(bot, "get_exchange_now_utc", return_value=friday_noon_utc), \
                 patch.object(bot, "is_in_clearing_or_buffer", return_value=(False, "")):
                self.assertEqual(bot.get_days_to_expiration(), 1)
                self.assertEqual(bot.get_calendar_days_to_expiration(), 3)
                # При close_before_expiration_days=1 уже в пятницу перед понедельничной экспирацией
                # новые входы блокируются, а открытая позиция автоматически закрывается
                self.assertTrue(bot.is_expiration_entry_blocked())
                self.assertFalse(bot.can_open_new_position(is_short=False))

                bot.position_open = True
                bot.current_quantity = 2.0
                bot.average_price = 90000.0
                adapter.pos_qty = 2.0
                adapter.pos_avg = 90000.0
                sleep_sec = bot._pre_tick_guard(1000.0, 90500.0, True)
                self.assertEqual(sleep_sec, 2.0)
                self.assertEqual(bot._last_close_reason, "expiration")
                self.assertEqual(len(adapter.sent_orders), 1)
                self.assertEqual(adapter.sent_orders[0]["side"].lower(), "sell")

    def test_daily_and_post_clearing_futures_spec_refresh(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = FakeFuturesAdapter(
                ticker="RIM6",
                price=110000.0,
                price_step=10.0,
                step_price=18.45,
                initial_margin_buy=12500.0,
                initial_margin_sell=14000.0,
                cash=100000.0,
            )
            morning_utc = datetime(2026, 6, 1, 7, 10, 0, tzinfo=timezone.utc)  # 10:10 MSK
            with patch("trading_bot.futures_bot.get_exchange_now_utc", return_value=morning_utc):
                bot = _make_futures_bot(tmpdir, adapter)

            self.assertEqual(bot._last_spec_refresh_slot, "2026-06-01:morning")
            bot.position_open = True
            bot.current_quantity = 2.0
            bot.current_invested = 25000.0  # 2 * 12500

            # Повторный вызов в том же утреннем слоте не делает лишний force_refresh
            self.assertFalse(bot.refresh_futures_spec(force=False, now_utc=morning_utc))

            # После дневного клиринга (14:06 МСК = 11:06 UTC) НКЦ/MOEX обновили step_price и ГО:
            adapter.step_price = 19.10
            adapter.initial_margin_buy = 13500.0
            adapter.initial_margin_sell = 15000.0
            post_day_clearing_utc = datetime(2026, 6, 1, 11, 6, 0, tzinfo=timezone.utc)  # 14:06 MSK
            refreshed = bot.refresh_futures_spec(force=False, now_utc=post_day_clearing_utc)
            self.assertTrue(refreshed)
            self.assertEqual(bot._last_spec_refresh_slot, "2026-06-01:post_day_clearing")
            self.assertEqual(bot.step_price, 19.10)
            self.assertEqual(bot.initial_margin_buy, 13500.0)
            self.assertEqual(bot.initial_margin_sell, 15000.0)
            # current_invested открытой LONG-позиции автоматически пересчитан по новому ГО (2 * 13500 = 27000)
            self.assertEqual(bot.current_invested, 27000.0)

            # После вечернего клиринга (19:06 МСК = 16:06 UTC) снова меняется step_price и ГО
            adapter.step_price = 19.50
            adapter.initial_margin_buy = 14200.0
            post_evn_clearing_utc = datetime(2026, 6, 1, 16, 6, 0, tzinfo=timezone.utc)  # 19:06 MSK
            refreshed_evn = bot.refresh_futures_spec(force=False, now_utc=post_evn_clearing_utc)
            self.assertTrue(refreshed_evn)
            self.assertEqual(bot._last_spec_refresh_slot, "2026-06-01:post_evening_clearing")
            self.assertEqual(bot.step_price, 19.50)
            self.assertEqual(bot.current_invested, 28400.0)


def time_module_now() -> float:
    import time
    return time.time()


if __name__ == "__main__":
    unittest.main()


