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

    def get_ticker_info(self, ticker: str, class_code: Optional[str] = None) -> Optional[TickerInfo]:
        self.recorded_calls.append(("get_ticker_info", class_code))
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


if __name__ == "__main__":
    unittest.main()
