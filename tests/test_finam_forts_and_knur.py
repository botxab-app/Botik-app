# -*- coding: utf-8 -*-
import os
import sys
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

import trading_bot.adapters.finam_adapter as fa_mod
from trading_bot.adapters.base import OrderSide, OrderStatus, OrderType, TickerInfo
from trading_bot.adapters.finam_adapter import (
    FinamAdapter,
    _extract_finam_account_balance,
    _extract_finam_asset_obj,
    _extract_finam_position_entry,
    _extract_knur_666_checksum,
    _format_finam_order_error,
    _is_finam_knur_666_error,
    _parse_finam_asset_expiration,
    _parse_finam_asset_min_step,
    _parse_finam_status_flag,
)
from trading_bot.base_bot import BCSBaseBot as BaseBot
from trading_bot.finam_hub import FinamAccountHub as FinamHub


def _pdec(val):
    return SimpleNamespace(value=str(val))


def _pmoney(units: int = 0, nanos: int = 0, currency_code: str = "RUB"):
    return SimpleNamespace(currency_code=currency_code, units=units, nanos=nanos)


class _FakeGrpcStatusError(Exception):
    def __init__(self, msg: str):
        super().__init__(msg)
        self._msg = msg

    def details(self) -> str:
        return self._msg


class TestFinamKnur666Diagnostics(unittest.TestCase):
    REAL_666_ERR = "[666] Внимание! Может возникнуть/увеличиться непокрытая позиция. 758c21ee"

    def test_detect_checksum_and_format_knur_666(self):
        self.assertTrue(_is_finam_knur_666_error(self.REAL_666_ERR))
        self.assertEqual(_extract_knur_666_checksum(self.REAL_666_ERR), "758c21ee")

        formatted = _format_finam_order_error(self.REAL_666_ERR)
        self.assertIn("[666]", formatted)
        self.assertIn("КНУР", formatted)
        self.assertIn("КСУР", formatted)
        self.assertIn("758c21ee", formatted)
        # Идемпотентность повторного форматирования
        self.assertEqual(_format_finam_order_error(formatted), formatted)

        # Обычные ошибки не должны подменяться
        other = "[12] Недостаточно средств на счете"
        self.assertFalse(_is_finam_knur_666_error(other))
        self.assertEqual(_format_finam_order_error(other), other)

    def test_send_order_grpc_exception_and_rejected_mark_knur_666(self):
        adapter = FinamAdapter(api_token="dummy", client_id="1066979RMF7E")
        adapter._authenticated = True
        adapter._use_grpc = True
        adapter._ticker_info_cache["NRZ6"] = TickerInfo(
            ticker="NRZ6",
            lot_size=1,
            price_step=0.001,
            price_scale=3,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=0.08279,
        )

        fake_orders_stub = MagicMock()
        fake_orders_stub.PlaceOrder.side_effect = _FakeGrpcStatusError(self.REAL_666_ERR)
        adapter._grpc_client = SimpleNamespace(orders=fake_orders_stub)

        fake_side = SimpleNamespace(SIDE_BUY=1, SIDE_SELL=2)
        fake_otype = SimpleNamespace(ORDER_TYPE_LIMIT=1, ORDER_TYPE_MARKET=2)
        fake_tif = SimpleNamespace(TIME_IN_FORCE_DAY=1)

        with patch.object(adapter, "authenticate", return_value=True), \
             patch.object(fa_mod, "GRPC_AVAILABLE", True), \
             patch.object(fa_mod, "GrpcSide", fake_side, create=True), \
             patch.object(fa_mod, "GrpcOrderType", fake_otype, create=True), \
             patch.object(fa_mod, "GrpcTimeInForce", fake_tif, create=True), \
             patch.object(fa_mod, "ProtoDecimal", side_effect=lambda value: _pdec(value), create=True), \
             patch.object(fa_mod, "GrpcOrder", side_effect=lambda **kw: SimpleNamespace(**kw), create=True):
            res = adapter._send_order("NRZ6", OrderSide.SELL, OrderType.LIMIT, 1, price=3.855)

        self.assertFalse(res.success)
        self.assertEqual(res.status, OrderStatus.REJECTED)
        self.assertIn("[666]", res.error_message)
        self.assertIn("КНУР", res.error_message)
        self.assertIn("КСУР", res.error_message)
        self.assertTrue(res.raw_data.get("knur_666"))

        # Вариант 2: gRPC PlaceOrder возвращает OrderState со статусом REJECTED и текстом [666]
        fake_orders_stub.PlaceOrder.side_effect = None
        fake_orders_stub.PlaceOrder.return_value = SimpleNamespace(
            order_id="ord-666",
            status="ORDER_STATUS_REJECTED",
            executed_quantity=_pdec("0"),
            status_description=self.REAL_666_ERR,
        )
        with patch.object(adapter, "authenticate", return_value=True), \
             patch.object(fa_mod, "GRPC_AVAILABLE", True), \
             patch.object(fa_mod, "GrpcSide", fake_side, create=True), \
             patch.object(fa_mod, "GrpcOrderType", fake_otype, create=True), \
             patch.object(fa_mod, "GrpcTimeInForce", fake_tif, create=True), \
             patch.object(fa_mod, "ProtoDecimal", side_effect=lambda value: _pdec(value), create=True), \
             patch.object(fa_mod, "GrpcOrder", side_effect=lambda **kw: SimpleNamespace(**kw), create=True):
            res_rej = adapter._send_order("NRZ6", OrderSide.BUY, OrderType.LIMIT, 1, price=3.855)

        self.assertFalse(res_rej.success)
        self.assertEqual(res_rej.status, OrderStatus.REJECTED)
        self.assertIn("КНУР", res_rej.error_message)
        self.assertIn("КСУР", res_rej.error_message)
        self.assertTrue(res_rej.raw_data.get("knur_666"))

    def test_send_order_rest_400_marks_knur_666(self):
        adapter = FinamAdapter(api_token="dummy", client_id="1066979RMF7E")
        adapter._authenticated = True
        adapter._use_grpc = False
        adapter._ticker_info_cache["NRZ6"] = TickerInfo(
            ticker="NRZ6",
            lot_size=1,
            price_step=0.001,
            price_scale=3,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
        )
        fake_resp = SimpleNamespace(
            status_code=400,
            text=f'{{"message": "{self.REAL_666_ERR}"}}',
            json=lambda: {"message": self.REAL_666_ERR},
        )
        with patch.object(adapter, "authenticate", return_value=True), \
             patch.object(adapter, "_request_api", return_value=fake_resp):
            res = adapter._send_order("NRZ6", OrderSide.BUY, OrderType.LIMIT, 1, price=3.855)

        self.assertFalse(res.success)
        self.assertEqual(res.status, OrderStatus.REJECTED)
        self.assertIn("КНУР", res.error_message)
        self.assertIn("КСУР", res.error_message)
        self.assertTrue(res.raw_data.get("knur_666"))


class TestBaseBotKnurGuardAndTheoreticalPositions(unittest.TestCase):
    def _make_stub_bot(self) -> BaseBot:
        bot = BaseBot.__new__(BaseBot)
        bot.bot_id = "test_nrz6"
        bot.user_id = "u1"
        bot.name = "NRZ6 Futures Bot"
        bot.ticker = "NRZ6"
        bot.class_code = "SPBFUT"
        bot.bot_type = "futures"
        bot.broker_id = "finam"
        bot.broker_name = "Финам"
        bot.order_type = "limit"
        bot._configured_order_type = "limit"
        bot._session_limit_override = False
        bot._market_reject_count = 0
        bot._short_reject_count = 0
        bot._short_disabled = False
        bot._order_retry_cooldown_until = 0.0
        bot._clearing_cooldown_until_ts = 0.0
        bot._last_knur_alert_ts = 0.0
        bot._active_order_lock = threading.RLock()
        bot._position_lock = threading.RLock()
        bot.active_orders = {}
        bot._active_order_meta = {}
        bot.ws_positions = {}
        bot._ws_positions_by_term = {}
        bot._depo_limits = {}
        bot._zero_pos_confirm_count = 0
        bot._zero_pos_first_ts = 0.0
        bot.position_open = False
        bot.current_quantity = 0.0
        bot.average_price = 0.0
        bot.current_invested = 0.0
        bot.short_position_open = False
        bot.short_quantity = 0.0
        bot.short_average_price = 0.0
        bot.short_invested = 0.0
        bot._own_position_confirmed = True
        bot._own_position_side = "flat"
        bot._own_position_qty = 0.0
        bot._own_average_price = 0.0
        bot._open_position_commission = 0.0
        bot._ticker_info_cache = {}
        bot._compute_position_invested = lambda qty, price, side="long": abs(qty * price)
        return bot

    def test_knur_666_immediate_cooldown_without_burning_short_retries(self):
        bot = self._make_stub_bot()
        err = "[666] Внимание! Может возникнуть/увеличиться непокрытая позиция. 758c21ee"

        self.assertTrue(BaseBot._is_knur_uncovered_666_error(err))
        self.assertFalse(BaseBot._is_market_order_mode_reject(err))

        before = time.time()
        with patch("trading_bot.base_bot.emit_trading_event") as mock_emit:
            bot._handle_sync_order_reject(
                side="sell",
                qty=1,
                price=3.855,
                is_short=True,
                is_closing=False,
                err_text=err,
                is_limit=True,
            )
            # Не жжёт счётчик шортовых реджектов и не отключает шорты навсегда
            self.assertEqual(bot._short_reject_count, 0)
            self.assertFalse(bot._short_disabled)
            # Кулдаун ~1800 секунд выставлен сразу после первого отказа
            self.assertGreaterEqual(bot._order_retry_cooldown_until, before + 1790.0)
            mock_emit.assert_called_once()
            _, kw = mock_emit.call_args
            self.assertEqual(kw["category"], "risk_alerts")
            self.assertEqual(kw["details"]["reason"], "KNUR_INSIST_UNSUPPORTED")

            # Повторный вызов в пределах окна троттлинга не спамит повторным уведомлением
            bot._handle_sync_order_reject(
                side="buy",
                qty=1,
                price=3.855,
                is_short=False,
                is_closing=False,
                err_text=err,
                is_limit=True,
            )
            self.assertEqual(mock_emit.call_count, 1)

    def test_sync_position_from_ws_ignores_theoretical_shrink_when_orders_pending(self):
        bot = self._make_stub_bot()
        bot.position_open = True
        bot.current_quantity = 2.0
        bot.average_price = 3.855
        bot._own_position_side = "long"
        bot._own_position_qty = 2.0
        bot._own_average_price = 3.855
        # Активная лимитка на продажу 1 шт. -> Finam GetAccount может показать теоретические 1 шт. и avg=0
        bot.active_orders = {"ord-1": {"side": "sell"}}

        bot._get_position_settle_code = lambda: "T0"
        bot._sync_position_from_ws(1.0, 0.0, term="T0")
        # Позиция и средняя цена входа НЕ должны затираться пока есть активные ордера и avg=0
        self.assertEqual(bot.current_quantity, 2.0)
        self.assertAlmostEqual(bot.average_price, 3.855)

        # Когда активных ордеров нет — внешнее частичное закрытие применяется, но avg=0 всё равно не затирает цену входа
        bot.active_orders = {}
        bot._sync_position_from_ws(1.0, 0.0, term="T0")
        self.assertEqual(bot.current_quantity, 1.0)
        self.assertAlmostEqual(bot.average_price, 3.855)

        # То же для SHORT
        bot.position_open = False
        bot.current_quantity = 0.0
        bot.short_position_open = True
        bot.short_quantity = 3.0
        bot.short_average_price = 3.856
        bot.active_orders = {"ord-2": {"side": "buy"}}

        bot._sync_position_from_ws(-1.0, 0.0, term="T0")
        self.assertEqual(bot.short_quantity, 3.0)
        self.assertAlmostEqual(bot.short_average_price, 3.856)


class TestFinamFortsAssetAndAccountParsing(unittest.TestCase):
    def test_asset_helpers_top_level_min_step_and_expiration(self):
        # Топ-уровневый GetAssetResponse по assets_service.proto (без .asset)
        resp = SimpleNamespace(
            board="RTSX",
            decimals=3,
            min_step=1,
            lot_size=_pdec("1"),
            price_cost=82.79,
            future_details=SimpleNamespace(
                expiration_date=SimpleNamespace(seconds=1797638400)  # 2026-12-19 UTC
            ),
        )
        self.assertIs(_extract_finam_asset_obj(resp), resp)
        step, dec = _parse_finam_asset_min_step(resp)
        self.assertAlmostEqual(step, 0.001, places=6)
        self.assertEqual(dec, 3)
        self.assertEqual(_parse_finam_asset_expiration(resp), "2026-12-19")

        # Вариант с min_step == 0 -> fallback на price_step.step
        resp_ps = SimpleNamespace(
            decimals=2,
            min_step=0,
            price_step=SimpleNamespace(step=_pdec("0.05")),
            expiration_date=SimpleNamespace(year=2027, month=3, day=19),
        )
        step2, dec2 = _parse_finam_asset_min_step(resp_ps)
        self.assertAlmostEqual(step2, 0.05, places=6)
        self.assertEqual(dec2, 2)
        self.assertEqual(_parse_finam_asset_expiration(resp_ps), "2027-03-19")

        # Вариант legacy ProtoDecimal в min_step и обёртка .asset
        wrapped = SimpleNamespace(asset=SimpleNamespace(decimals=2, min_step=_pdec("0.01")))
        extracted = _extract_finam_asset_obj(wrapped)
        self.assertIs(extracted, wrapped.asset)
        step3, dec3 = _parse_finam_asset_min_step(extracted)
        self.assertAlmostEqual(step3, 0.01, places=6)
        self.assertEqual(dec3, 2)

        # Статус-флаги Longable / Shortable
        self.assertEqual(_parse_finam_status_flag(SimpleNamespace(value="ACCOUNT_NOT_APPROVED")), "ACCOUNT_NOT_APPROVED")
        self.assertEqual(_parse_finam_status_flag({"value": "available"}), "AVAILABLE")

    def test_get_asset_params_grpc_and_rest_fallback(self):
        adapter = FinamAdapter(api_token="dummy", client_id="1066979RMF7E")
        adapter._use_grpc = True

        fake_assets_stub = MagicMock()
        fake_assets_stub.GetAssetParams.return_value = SimpleNamespace(
            is_tradable=SimpleNamespace(value=True),
            longable=SimpleNamespace(value="AVAILABLE"),
            shortable=SimpleNamespace(value="ACCOUNT_NOT_APPROVED"),
            long_initial_margin=_pmoney(units=420, nanos=500_000_000),
            short_initial_margin=_pmoney(units=435, nanos=0),
            trade_lot_size=1,
        )
        adapter._grpc_client = SimpleNamespace(assets=fake_assets_stub)

        with patch.object(fa_mod, "GetAssetParamsRequest", side_effect=lambda **kw: SimpleNamespace(**kw)):
            params = adapter.get_asset_params("NRZ6", class_code="SPBFUT", force_refresh=True)

        self.assertIsNotNone(params)
        self.assertTrue(params["is_tradable"])
        self.assertEqual(params["shortable"], "ACCOUNT_NOT_APPROVED")
        self.assertFalse(params["can_short"])
        self.assertAlmostEqual(params["long_initial_margin"], 420.5)
        self.assertAlmostEqual(params["short_initial_margin"], 435.0)
        self.assertEqual(params["trade_lot_size"], 1)

        # REST fallback при отсутствии gRPC
        adapter._use_grpc = False
        rest_payload = {
            "is_tradable": True,
            "longable": {"value": "AVAILABLE"},
            "shortable": {"value": "AVAILABLE"},
            "long_initial_margin": {"units": "500", "nanos": 0, "currency_code": "RUB"},
            "short_initial_margin": {"units": "510", "nanos": 250000000, "currency_code": "RUB"},
            "trade_lot_size": 1,
        }
        fake_rest_resp = SimpleNamespace(status_code=200, text="{...}", json=lambda: rest_payload)
        with patch.object(adapter, "_request_api", return_value=fake_rest_resp):
            params_rest = adapter.get_asset_params("NRZ6", class_code="SPBFUT", force_refresh=True)

        self.assertIsNotNone(params_rest)
        self.assertTrue(params_rest["can_short"])
        self.assertAlmostEqual(params_rest["long_initial_margin"], 500.0)
        self.assertAlmostEqual(params_rest["short_initial_margin"], 510.25)

    def test_get_ticker_info_forts_combines_top_level_get_asset_and_params(self):
        adapter = FinamAdapter(api_token="dummy", client_id="1066979RMF7E")
        adapter._use_grpc = True

        fake_assets_stub = MagicMock()
        # Топ-уровневый GetAssetResponse без .asset (как в assets_service.proto v2.26.0)
        fake_assets_stub.GetAsset.return_value = SimpleNamespace(
            name="NGM-12.26",
            board="RTSX",
            decimals=3,
            min_step=1,
            lot_size=_pdec("1"),
            price_cost=82.79,
            future_details=SimpleNamespace(
                expiration_date=SimpleNamespace(seconds=1797638400)
            ),
        )
        fake_assets_stub.GetAssetParams.return_value = SimpleNamespace(
            is_tradable=SimpleNamespace(value=True),
            longable=SimpleNamespace(value="AVAILABLE"),
            shortable=SimpleNamespace(value="ACCOUNT_NOT_APPROVED"),
            long_initial_margin=_pmoney(units=410, nanos=0),
            short_initial_margin=_pmoney(units=425, nanos=500_000_000),
            trade_lot_size=1,
        )
        adapter._grpc_client = SimpleNamespace(assets=fake_assets_stub)

        with patch.object(adapter, "_load_moex_futures_spec", return_value=None), \
             patch.object(fa_mod, "GetAssetRequest", side_effect=lambda **kw: SimpleNamespace(**kw), create=True), \
             patch.object(fa_mod, "GetAssetParamsRequest", side_effect=lambda **kw: SimpleNamespace(**kw), create=True):
            info = adapter.get_ticker_info("NRZ6", class_code="SPBFUT", force_refresh=True)

        self.assertIsNotNone(info)
        self.assertEqual(info.class_code, "SPBFUT")
        self.assertEqual(info.settle_code, "T0")
        self.assertAlmostEqual(info.price_step, 0.001, places=6)
        self.assertEqual(info.price_scale, 3)
        self.assertAlmostEqual(float(info.step_price or 0.0), 0.08279, places=6)
        self.assertAlmostEqual(float(info.initial_margin_buy or 0.0), 410.0)
        self.assertAlmostEqual(float(info.initial_margin_sell or 0.0), 425.5)
        self.assertFalse(info.can_short)
        self.assertEqual(info.expiration_date, "2026-12-19")

    def test_account_balance_and_positions_for_forts_and_mc(self):
        # 1. Чистый FORTS-счёт (portfolio_forts)
        acc_forts = SimpleNamespace(
            equity=_pdec("4712.04"),
            cash=[_pmoney(units=4712, nanos=40_000_000)],
            portfolio_forts=SimpleNamespace(
                available_cash=_pdec("4200.00"),
                money_reserved=_pdec("512.04"),
            ),
            portfolio_mc=None,
        )
        avail, eq, blocked = _extract_finam_account_balance(acc_forts)
        self.assertAlmostEqual(avail, 4200.0)
        self.assertAlmostEqual(eq, 4712.04)
        self.assertAlmostEqual(blocked, 512.04)

        # 2. ЕДП (portfolio_mc) с открытой маржинальной/FORTS позицией: available_cash < cash при initial_margin > 0
        acc_mc_open = SimpleNamespace(
            equity=_pdec("4712.04"),
            cash=[_pmoney(units=4712, nanos=40_000_000)],
            portfolio_forts=None,
            portfolio_mc=SimpleNamespace(
                available_cash=_pdec("3900.00"),
                initial_margin=_pdec("812.04"),
            ),
        )
        avail2, eq2, blocked2 = _extract_finam_account_balance(acc_mc_open)
        self.assertAlmostEqual(avail2, 3900.0)
        self.assertAlmostEqual(eq2, 4712.04)
        self.assertAlmostEqual(blocked2, 812.04)

        # 3. ЕДП без открытых позиций (initial_margin == 0), где mc.available_cash завышен плечом -> берём cash
        acc_mc_flat = SimpleNamespace(
            equity=_pdec("4712.04"),
            cash=[_pmoney(units=4712, nanos=40_000_000)],
            portfolio_forts=None,
            portfolio_mc=SimpleNamespace(
                available_cash=_pdec("18000.00"),
                initial_margin=_pdec("0"),
            ),
        )
        avail3, eq3, blocked3 = _extract_finam_account_balance(acc_mc_flat)
        self.assertAlmostEqual(avail3, 4712.04)
        self.assertAlmostEqual(eq3, 4712.04)
        self.assertAlmostEqual(blocked3, 0.0)

        # 4. Разбор FORTS позиции (@RTSX, average_price=0, maintenance_margin > 0)
        raw_pos = SimpleNamespace(
            symbol="NRZ6@RTSX",
            quantity=_pdec("-1"),
            average_price=_pdec("0"),
            current_price=_pdec("3.855"),
            unrealized_pnl=_pdec("12.50"),
            daily_pnl=_pdec("0"),
            maintenance_margin=_pdec("415.0"),
        )
        parsed = _extract_finam_position_entry(raw_pos, lambda t: "TQBR", None)
        self.assertIsNotNone(parsed)
        pos_obj, pos_dict = parsed
        self.assertEqual(pos_obj.ticker, "NRZ6")
        self.assertEqual(pos_obj.class_code, "SPBFUT")
        self.assertEqual(pos_obj.term, "T0")
        self.assertAlmostEqual(pos_obj.quantity, -1.0)
        # Не подменяем average_price=0 на current_price
        self.assertAlmostEqual(pos_obj.average_price, 0.0)
        self.assertAlmostEqual(pos_obj.current_price, 3.855)
        self.assertAlmostEqual(pos_dict["maintenance_margin"], 415.0)

        # 5. Интеграция FinamHub._dispatch_grpc_account -> FinamAdapter.update_account_from_stream
        adapter = FinamAdapter(api_token="dummy", client_id="1066979RMF7E")
        hub = FinamHub.__new__(FinamHub)
        hub.adapter = adapter
        hub.client_id = "1066979RMF7E"
        hub._lock = threading.RLock()
        hub._proxies = {}
        hub._account_proxies = set()
        hub._dispatch_grpc_account(
            SimpleNamespace(
                equity=_pdec("4712.04"),
                cash=[_pmoney(units=4712, nanos=40_000_000)],
                portfolio_forts=SimpleNamespace(
                    available_cash=_pdec("4297.04"),
                    money_reserved=_pdec("415.00"),
                ),
                portfolio_mc=None,
                positions=[raw_pos],
            )
        )
        with patch.object(adapter, "authenticate", return_value=True):
            bal = adapter.get_balance()
            positions = adapter.get_positions()
        self.assertIsNotNone(bal)
        self.assertAlmostEqual(bal.available, 4297.04)
        self.assertAlmostEqual(bal.total, 4712.04)
        self.assertAlmostEqual(bal.blocked, 415.0)
        self.assertEqual(len(positions), 1)
        self.assertEqual(positions[0].ticker, "NRZ6")
        self.assertEqual(positions[0].class_code, "SPBFUT")
        self.assertEqual(positions[0].term, "T0")
        self.assertAlmostEqual(positions[0].average_price, 0.0)


if __name__ == "__main__":
    unittest.main()
