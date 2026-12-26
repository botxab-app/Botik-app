import unittest
from unittest.mock import MagicMock, patch

from trading_bot.adapters.base import OrderResult, OrderSide, OrderStatus, TickerInfo
from trading_bot.adapters.tinkoff_adapter import TinkoffAdapter
from trading_bot.base_bot import BCSBaseBot
from trading_bot.tinkoff_grpc import (
    PRICE_TYPE_POINT,
    _encode_bytes_field,
    _encode_string_field,
    _encode_varint_field,
    decode_order_state,
    decode_portfolio_resp,
    encode_quotation_from_float,
)


def _encode_money(currency: str, units: int, nano: int) -> bytes:
    out = b""
    if currency:
        out += _encode_string_field(1, currency)
    if units:
        out += _encode_varint_field(2, units)
    if nano:
        out += _encode_varint_field(3, nano)
    return out


def _make_nrz6_info(step_price: float = 0.0832) -> TickerInfo:
    return TickerInfo(
        ticker="NRZ6",
        lot_size=1,
        price_step=0.001,
        price_scale=3,
        can_short=True,
        class_code="SPBFUT",
        settle_code="T1",
        step_price=step_price,
        initial_margin_buy=67.77,
        initial_margin_sell=67.77,
    )


def _make_sber_info() -> TickerInfo:
    return TickerInfo(
        ticker="SBER",
        lot_size=10,
        price_step=0.01,
        price_scale=2,
        can_short=True,
        class_code="TQBR",
    )


class TestTBankFuturesPnLAndPositions(unittest.TestCase):
    def test_extract_order_avg_price_converts_rub_money_values_to_points(self):
        """Регрессия бага 22.12.2026: GetOrderState вернул 294.5634 RUB вместо 3.540 пт. для NRZ6."""
        nrz6 = _make_nrz6_info(step_price=0.08321)
        mult = TinkoffAdapter._get_futures_point_multiplier(nrz6)
        self.assertAlmostEqual(mult, 83.21, places=4)

        raw_rub_state = {
            "orderId": "2041008200391636030",
            "orderRequestId": "289b8ad1-ec9f-4c1a-8d10-f4fa95e59cb8",
            "executionReportStatus": "EXECUTION_REPORT_STATUS_FILL",
            "ticker": "NRZ6",
            "lotsRequested": 1,
            "lotsExecuted": 1,
            "initialSecurityPrice": {"currency": "rub", "units": "294", "nano": 563400000},
            "averagePositionPrice": {"currency": "rub", "units": "294", "nano": 563400000},
            "executedOrderPrice": {"currency": "rub", "units": "294", "nano": 563400000},
            "totalOrderAmount": {"currency": "rub", "units": "294", "nano": 563400000},
        }

        # Даже без fallback_price рублёвые MoneyValue обязаны пересчитываться в пункты
        avg_pt = TinkoffAdapter._extract_order_avg_price(
            raw_rub_state,
            exec_qty=1.0,
            lot_size=1,
            fallback_price=None,
            point_multiplier=mult,
        )
        self.assertAlmostEqual(avg_pt, 3.540, places=3)

        # Если T-Bank вернул цены уже в пунктах (currency="pt"), деление на mult НЕ применяется
        raw_pt_state = {
            "orderId": "2041008200391636030",
            "executionReportStatus": "EXECUTION_REPORT_STATUS_FILL",
            "ticker": "NRZ6",
            "lotsExecuted": 1,
            "initialSecurityPrice": {"currency": "pt", "units": "3", "nano": 540000000},
            "averagePositionPrice": {"currency": "pt", "units": "3", "nano": 540000000},
            "executedOrderPrice": {"currency": "pt", "units": "3", "nano": 540000000},
        }
        avg_already_pt = TinkoffAdapter._extract_order_avg_price(
            raw_pt_state,
            exec_qty=1.0,
            lot_size=1,
            fallback_price=None,
            point_multiplier=mult,
        )
        self.assertAlmostEqual(avg_already_pt, 3.540, places=4)

    def test_decode_order_state_stages_and_priority(self):
        """Проверка корректного декодирования OrderStage (поле 14 в OrderState) и его приоритета."""
        stage_buf = (
            _encode_bytes_field(1, _encode_money("rub", 294, 563400000))
            + _encode_varint_field(2, 1)
            + _encode_string_field(3, "2041008200391594926")
        )
        order_state_buf = (
            _encode_string_field(1, "2041008200391636030")
            + _encode_varint_field(2, 1)  # EXECUTION_REPORT_STATUS_FILL
            + _encode_varint_field(3, 1)
            + _encode_varint_field(4, 1)
            + _encode_bytes_field(14, stage_buf)
            + _encode_string_field(21, "NRZ6")
            + _encode_string_field(22, "SPBFUT")
        )
        decoded = decode_order_state(order_state_buf)
        self.assertEqual(len(decoded["stages"]), 1)
        self.assertEqual(decoded["stages"][0]["tradeId"], "2041008200391594926")
        self.assertEqual(decoded["stages"][0]["quantity"], 1)
        self.assertEqual(decoded["stages"][0]["price"]["currency"], "rub")
        self.assertEqual(decoded["stages"][0]["price"]["units"], "294")

        nrz6 = _make_nrz6_info(step_price=0.08321)
        avg_pt = TinkoffAdapter._extract_order_avg_price(
            decoded,
            exec_qty=1.0,
            lot_size=1,
            point_multiplier=TinkoffAdapter._get_futures_point_multiplier(nrz6),
        )
        self.assertAlmostEqual(avg_pt, 3.540, places=3)

    def test_get_order_status_passes_price_type_point_for_futures(self):
        """Для фьючерсов get_order_status запрашивает GetOrderState с PRICE_TYPE_POINT, для акций — 0."""
        nrz6 = _make_nrz6_info(step_price=0.0832)
        sber = _make_sber_info()

        adapter = TinkoffAdapter(api_token="t.test", account_id="2035662321")
        adapter._auth_verified = True
        adapter._use_grpc = True
        adapter._ticker_info_cache["NRZ6"] = nrz6
        adapter._ticker_class_cache["NRZ6"] = "SPBFUT"
        adapter._ticker_info_cache["SBER"] = sber
        adapter._ticker_class_cache["SBER"] = "TQBR"
        adapter._remember_order_ticker("2041008200391636030", "req-fut-1", "NRZ6")
        adapter._remember_order_ticker("2041008200391636999", "req-eq-1", "SBER")

        fake_grpc = MagicMock()
        fake_grpc.get_order_state.return_value = {
            "orderId": "2041008200391636030",
            "orderRequestId": "req-fut-1",
            "executionReportStatus": "EXECUTION_REPORT_STATUS_FILL",
            "ticker": "NRZ6",
            "lotsExecuted": 1,
            "averagePositionPrice": {"currency": "rub", "units": "294", "nano": 528000000},
            "initialSecurityPrice": {"currency": "rub", "units": "294", "nano": 528000000},
        }
        adapter._grpc_client = fake_grpc

        st_fut = adapter.get_order_status("2041008200391636030", client_order_id="req-fut-1")
        self.assertIsNotNone(st_fut)
        self.assertAlmostEqual(st_fut.avg_price, 3.540, places=3)
        _, kwargs = fake_grpc.get_order_state.call_args
        self.assertEqual(kwargs.get("price_type"), PRICE_TYPE_POINT)

        fake_grpc.get_order_state.reset_mock()
        fake_grpc.get_order_state.return_value = {
            "orderId": "2041008200391636999",
            "orderRequestId": "req-eq-1",
            "executionReportStatus": "EXECUTION_REPORT_STATUS_FILL",
            "ticker": "SBER",
            "lotsExecuted": 1,
            "averagePositionPrice": {"currency": "rub", "units": "305", "nano": 500000000},
            "initialSecurityPrice": {"currency": "rub", "units": "305", "nano": 500000000},
        }
        st_eq = adapter.get_order_status("2041008200391636999", client_order_id="req-eq-1")
        self.assertIsNotNone(st_eq)
        self.assertAlmostEqual(st_eq.avg_price, 305.5, places=3)
        _, kwargs_eq = fake_grpc.get_order_state.call_args
        self.assertEqual(kwargs_eq.get("price_type"), 0)

    def test_decode_portfolio_average_position_price_pt_and_get_positions(self):
        """PortfolioPosition поле 7 (averagePositionPricePt) используется для фьючерсов в get_positions."""
        pos_buf = (
            _encode_string_field(1, "FUT-FIGI-NRZ6")
            + _encode_string_field(2, "futures")
            + _encode_bytes_field(3, encode_quotation_from_float(-1.0))
            + _encode_bytes_field(4, _encode_money("rub", 325, 811200000))
            + _encode_bytes_field(7, encode_quotation_from_float(3.916))
            + _encode_bytes_field(8, _encode_money("rub", 303, 347200000))
            + _encode_string_field(25, "FUT-UID-NRZ6")
            + _encode_string_field(32, "NRZ6")
            + _encode_string_field(33, "SPBFUT")
        )
        port_resp = decode_portfolio_resp(_encode_bytes_field(7, pos_buf))
        self.assertEqual(len(port_resp["positions"]), 1)
        self.assertEqual(port_resp["positions"][0]["averagePositionPricePt"]["units"], "3")
        self.assertEqual(port_resp["positions"][0]["averagePositionPricePt"]["nano"], 916000000)

        adapter = TinkoffAdapter(api_token="t.test", account_id="2035662321")
        adapter._auth_verified = True
        adapter._use_grpc = True
        adapter._ticker_info_cache["NRZ6"] = _make_nrz6_info(step_price=0.0832)
        fake_grpc = MagicMock()
        fake_grpc.get_portfolio.return_value = port_resp
        adapter._grpc_client = fake_grpc

        positions = adapter.get_positions(force_refresh=True)
        self.assertIsNotNone(positions)
        self.assertEqual(len(positions), 1)
        self.assertAlmostEqual(positions[0].quantity, -1.0, places=4)
        self.assertAlmostEqual(positions[0].average_price, 3.916, places=4)
        self.assertAlmostEqual(positions[0].current_price, 3.646, places=3)

    def test_get_positions_api_error_returns_none_and_preserves_open_position(self):
        """Регрессия бага 15.12.2026: gRPC INTERNAL 70001 НЕ должен сбрасывать открытую позицию через Position Guard."""
        adapter = TinkoffAdapter(api_token="t.test", account_id="2035662321")
        adapter._auth_verified = True
        adapter._use_grpc = True
        adapter._uid_cache["NRZ6"] = "FUT-UID-NRZ6"
        fake_grpc = MagicMock()
        fake_grpc.get_portfolio.side_effect = RuntimeError("gRPC INTERNAL: [70001] Internal error")
        adapter._grpc_client = fake_grpc

        self.assertIsNone(adapter.get_positions(force_refresh=True))
        qty, avg = adapter.get_position("NRZ6", force_refresh=True)
        self.assertIsNone(qty)
        self.assertIsNone(avg)

        # Проверяем интеграцию с BCSBaseBot.sync_position_reliable: 5 сбоев подряд не сбрасывают LONG
        bot = BCSBaseBot.__new__(BCSBaseBot)
        bot.ticker = "NRZ6"
        bot.class_code = "SPBFUT"
        bot.bot_type = "futures"
        bot.adapter = adapter
        bot.position_open = True
        bot.current_quantity = 1.0
        bot.average_price = 3.907
        bot.short_position_open = False
        bot.short_quantity = 0.0
        bot._last_local_fill_ts = 0.0
        bot._connection_state = {"position_frozen": False}
        bot._zero_pos_confirm_count = 0
        bot._zero_pos_first_ts = 0.0

        for _ in range(5):
            ok = bot.sync_position_reliable(force_rest=True)
            self.assertFalse(ok)
            self.assertTrue(bot._connection_state["position_frozen"])
            self.assertTrue(bot.position_open)
            self.assertEqual(bot.current_quantity, 1.0)
            self.assertEqual(bot.average_price, 3.907)
            self.assertEqual(bot._zero_pos_confirm_count, 0)

    def test_base_bot_price_guard_blocks_rub_price_anomaly_in_reconciliation(self):
        """Защитный эшелон в BCSBaseBot: аномальная цена 294.5634 при ордере 3.540 никогда не попадёт в average_price."""
        bot = BCSBaseBot.__new__(BCSBaseBot)
        bot.ticker = "NRZ6"
        bot.class_code = "SPBFUT"
        bot.bot_type = "futures"
        bot.price_step = 0.001
        bot.minimum_step = 0.001
        bot.step_price = 0.08321
        bot.cached_price = 3.540

        # 1. Рублёвая цена 294.5634 пересчитывается в 3.540 пт.
        fixed_fut = bot._sanitize_execution_price(294.5634, meta={"price": 3.540}, source="REST Reconciliation")
        self.assertAlmostEqual(fixed_fut, 3.540, places=3)

        # 2. Совершенно несопоставимый выброс (9999.0) откатывается к ориентиру 3.540
        fallback_fut = bot._sanitize_execution_price(9999.0, meta={"price": 3.540}, source="REST Reconciliation")
        self.assertAlmostEqual(fallback_fut, 3.540, places=4)

        # 3. Обычное рыночное проскальзывание (3.545 при лимите 3.540) сохраняется без изменений
        normal_fut = bot._sanitize_execution_price(3.545, meta={"price": 3.540}, source="REST Reconciliation")
        self.assertAlmostEqual(normal_fut, 3.545, places=4)


if __name__ == "__main__":
    unittest.main()
