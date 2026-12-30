# -*- coding: utf-8 -*-
import os
import struct
import sys
import unittest
from unittest.mock import MagicMock

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))

from trading_bot import tinkoff_grpc as tg
from trading_bot.adapters.tinkoff_adapter import TinkoffAdapter
from trading_bot import tbank_hub


def _encode_quotation_msg(units: int, nano: int) -> bytes:
    out = b""
    if units:
        out += tg._encode_varint_field(1, units)
    if nano:
        out += tg._encode_varint_field(2, nano)
    return out


def _encode_money_msg(currency: str, units: int, nano: int) -> bytes:
    out = b""
    if currency:
        out += tg._encode_string_field(1, currency)
    if units:
        out += tg._encode_varint_field(2, units)
    if nano:
        out += tg._encode_varint_field(3, nano)
    return out


def _encode_double_field(field_number: int, value: float) -> bytes:
    return tg._encode_tag(field_number, tg.WIRE_64BIT) + struct.pack("<d", float(value))


class TestTinkoffGrpcContracts(unittest.TestCase):
    def test_decode_future_resp_official_proto_tags(self):
        future_msg = (
            tg._encode_string_field(1, "FUTGLDRUBF00")
            + tg._encode_string_field(2, "GLDRUBF")
            + tg._encode_string_field(3, "SPBFUT")
            + tg._encode_varint_field(4, 1)
            + tg._encode_string_field(5, "rub")
            + tg._encode_bool_field(12, True)
            + tg._encode_string_field(13, "Золото вечный фьючерс")
            + tg._encode_string_field(19, "GLDRUB_TOM")
            + tg._encode_bytes_field(29, _encode_quotation_msg(0, 100_000_000))
            + tg._encode_string_field(31, "uid-gldrubf-123")
            + tg._encode_bool_field(41, False)  # for_iis_flag
            + tg._encode_bool_field(42, True)   # for_qual_investor_flag
            + tg._encode_bool_field(43, True)   # weekend_flag
            + tg._encode_bytes_field(61, _encode_money_msg("rub", 1425, 500_000_000))  # initial_margin_on_buy
            + tg._encode_bytes_field(62, _encode_money_msg("rub", 1480, 0))            # initial_margin_on_sell
            + tg._encode_bytes_field(63, _encode_quotation_msg(0, 100_000_000))        # min_price_increment_amount
            + tg._encode_bytes_field(90, _encode_quotation_msg(0, 200_000_000))        # dlong_client
            + tg._encode_bytes_field(91, _encode_quotation_msg(0, 250_000_000))        # dshort_client
        )
        resp_buf = tg._encode_bytes_field(1, future_msg)
        decoded = tg.decode_future_resp(resp_buf)["instrument"]

        self.assertEqual(decoded["ticker"], "GLDRUBF")
        self.assertEqual(decoded["uid"], "uid-gldrubf-123")
        self.assertTrue(decoded["forQualInvestorFlag"])
        self.assertTrue(decoded["weekendFlag"])
        self.assertAlmostEqual(tg.quotation_to_float(decoded["initialMarginOnBuy"]), 1425.5, places=6)
        self.assertAlmostEqual(tg.quotation_to_float(decoded["initialMarginOnSell"]), 1480.0, places=6)
        self.assertAlmostEqual(tg.quotation_to_float(decoded["minPriceIncrement"]), 0.1, places=6)
        self.assertAlmostEqual(tg.quotation_to_float(decoded["minPriceIncrementAmount"]), 0.1, places=6)
        self.assertAlmostEqual(tg.quotation_to_float(decoded["dlongClient"]), 0.2, places=6)
        self.assertAlmostEqual(tg.quotation_to_float(decoded["dshortClient"]), 0.25, places=6)

    def test_decode_instrument_resp_asset_uid_and_client_risk_rates(self):
        inst_msg = (
            tg._encode_string_field(1, "BBG004730N88")
            + tg._encode_string_field(2, "SBER")
            + tg._encode_string_field(3, "TQBR")
            + tg._encode_varint_field(5, 10)
            + tg._encode_string_field(25, "uid-sber-1")
            + tg._encode_string_field(28, "asset-uid-sber")
            + tg._encode_bytes_field(490, _encode_quotation_msg(0, 220_000_000))
            + tg._encode_bytes_field(491, _encode_quotation_msg(0, 280_000_000))
        )
        decoded = tg.decode_instrument_resp(tg._encode_bytes_field(1, inst_msg))["instrument"]
        self.assertEqual(decoded["assetUid"], "asset-uid-sber")
        self.assertAlmostEqual(tg.quotation_to_float(decoded["dlongClient"]), 0.22, places=6)
        self.assertAlmostEqual(tg.quotation_to_float(decoded["dshortClient"]), 0.28, places=6)

    def test_get_futures_margin_codec(self):
        req_buf = tg.encode_get_futures_margin_req("uid-gldrubf-123")
        parsed_req = tg._parse_proto_fields(req_buf)
        self.assertEqual(tg._get_str(parsed_req, 4), "uid-gldrubf-123")

        resp_buf = (
            tg._encode_bytes_field(1, _encode_money_msg("rub", 1510, 250_000_000))
            + tg._encode_bytes_field(2, _encode_money_msg("rub", 1590, 750_000_000))
            + tg._encode_bytes_field(3, _encode_quotation_msg(0, 100_000_000))
            + tg._encode_bytes_field(4, _encode_quotation_msg(0, 100_000_000))
        )
        decoded = tg.decode_get_futures_margin_resp(resp_buf)
        self.assertAlmostEqual(tg.quotation_to_float(decoded["initialMarginOnBuy"]), 1510.25, places=6)
        self.assertAlmostEqual(tg.quotation_to_float(decoded["initialMarginOnSell"]), 1590.75, places=6)
        self.assertAlmostEqual(tg.quotation_to_float(decoded["minPriceIncrement"]), 0.1, places=6)
        self.assertAlmostEqual(tg.quotation_to_float(decoded["minPriceIncrementAmount"]), 0.1, places=6)

    def test_get_risk_rates_and_asset_fundamentals_codecs(self):
        rr_req = tg.encode_get_risk_rates_req(["uid-1", "uid-2"])
        self.assertEqual(tg._get_str_list(tg._parse_proto_fields(rr_req), 1), ["uid-1", "uid-2"])

        rate_long = tg._encode_string_field(2, "KSUR") + tg._encode_bytes_field(5, _encode_quotation_msg(0, 300_000_000))
        rate_short = tg._encode_string_field(2, "KSUR") + tg._encode_bytes_field(5, _encode_quotation_msg(0, 350_000_000))
        rr_item = (
            tg._encode_string_field(1, "uid-1")
            + tg._encode_bytes_field(2, rate_short)
            + tg._encode_bytes_field(3, rate_long)
        )
        rr_resp = tg.decode_get_risk_rates_resp(tg._encode_bytes_field(1, rr_item))
        self.assertEqual(len(rr_resp["instrumentRiskRates"]), 1)
        self.assertEqual(rr_resp["instrumentRiskRates"][0]["longRiskRate"]["riskLevelCode"], "KSUR")
        self.assertAlmostEqual(tg.quotation_to_float(rr_resp["instrumentRiskRates"][0]["longRiskRate"]["value"]), 0.3, places=6)

        af_req = tg.encode_get_asset_fundamentals_req(["asset-uid-sber"])
        self.assertEqual(tg._get_str_list(tg._parse_proto_fields(af_req), 1), ["asset-uid-sber"])

        stat_msg = (
            tg._encode_string_field(1, "asset-uid-sber")
            + tg._encode_string_field(2, "rub")
            + _encode_double_field(3, 6_500_000_000_000.0)
            + _encode_double_field(20, 4.75)
            + _encode_double_field(28, 24.5)
        )
        af_resp = tg.decode_get_asset_fundamentals_resp(tg._encode_bytes_field(1, stat_msg))
        self.assertEqual(af_resp["fundamentals"][0]["assetUid"], "asset-uid-sber")
        self.assertAlmostEqual(af_resp["fundamentals"][0]["peRatioTtm"], 4.75, places=6)
        self.assertAlmostEqual(af_resp["fundamentals"][0]["roe"], 24.5, places=6)


class TestTinkoffAdapterFuturesMargin(unittest.TestCase):
    def test_adapter_populates_margin_via_get_futures_margin_when_future_by_returns_zero(self):
        adapter = TinkoffAdapter(api_token="t.test_token_1234567890")
        fake_grpc = MagicMock()
        fake_grpc.get_future_by.return_value = {
            "instrument": {
                "figi": "FUTGLDRUBF00",
                "ticker": "GLDRUBF",
                "classCode": "SPBFUT",
                "lot": 1,
                "currency": "rub",
                "uid": "uid-gldrubf",
                "minPriceIncrement": {"units": "0", "nano": 100_000_000},
                "initialMarginOnBuy": {"currency": "", "units": "0", "nano": 0},
                "initialMarginOnSell": {"currency": "", "units": "0", "nano": 0},
                "minPriceIncrementAmount": {"units": "0", "nano": 0},
                "expirationDate": "2100-01-01T00:00:00Z",
                "instrumentType": "futures",
            }
        }
        fake_grpc.get_futures_margin.return_value = {
            "initialMarginOnBuy": {"currency": "rub", "units": "1430", "nano": 500_000_000},
            "initialMarginOnSell": {"currency": "rub", "units": "1460", "nano": 0},
            "minPriceIncrement": {"units": "0", "nano": 100_000_000},
            "minPriceIncrementAmount": {"units": "0", "nano": 100_000_000},
        }
        adapter._use_grpc = True
        adapter._grpc_client = fake_grpc

        info = adapter.get_ticker_info("GLDRUBF", class_code="SPBFUT", force_refresh=True)
        self.assertIsNotNone(info)
        self.assertAlmostEqual(info.initial_margin_buy, 1430.5, places=4)
        self.assertAlmostEqual(info.initial_margin_sell, 1460.0, places=4)
        self.assertAlmostEqual(info.step_price, 0.1, places=6)
        self.assertAlmostEqual(info.price_step, 0.1, places=6)
        fake_grpc.get_futures_margin.assert_called_with("uid-gldrubf", timeout=6.0)


class TestTBankHubTokenIsolation(unittest.TestCase):
    def test_orders_hub_keyed_by_token_and_account(self):
        class DummyStream:
            def __init__(self, token="", adapter=None, account_id=None, **kwargs):
                self.token = token
                self.account_id = account_id
                self.orders_stream_connected = False
                self.trades_stream_connected = False
                self.stopped = False

            def start(self, instruments, tf):
                pass

            def stop(self):
                self.stopped = True

        dispatcher = tbank_hub.Dispatcher(workers=1)
        try:
            reg = tbank_hub.HubRegistry(real_cls=DummyStream, md_hub=None, dispatcher=dispatcher)
            client = MagicMock()
            client.id = "user1:tinkoff:key-1"
            client.shared_adapter.return_value = None

            hub_a = reg.orders_hub(client, "t.token_old_111111", "2035662321", None)
            hub_b = reg.orders_hub(client, "t.token_new_222222", "2035662321", None)
            self.assertIsNot(hub_a, hub_b)
            self.assertNotEqual(hub_a.hub_key, hub_b.hub_key)
            self.assertEqual(hub_a.token, "t.token_old_111111")
            self.assertEqual(hub_b.token, "t.token_new_222222")
        finally:
            dispatcher.stop()


if __name__ == "__main__":
    unittest.main()
