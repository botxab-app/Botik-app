# -*- coding: utf-8 -*-
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from trading_bot.adapters.base import OrderSide, OrderStatus, OrderType, TickerInfo
from trading_bot.adapters.tinkoff_adapter import TinkoffAdapter
from trading_bot.adapters.bcs_adapter import BcsAdapter
from trading_bot.adapters.finam_adapter import FinamAdapter
from trading_bot.adapters.alor_adapter import AlorAdapter
from trading_bot.adapters.paper_adapter import PaperAdapter
from trading_bot.tinkoff_grpc import (
    PRICE_TYPE_POINT,
    decode_future_resp,
    decode_portfolio_resp,
    decode_positions_resp,
    encode_post_order_req,
    encode_quotation,
    _encode_bytes_field,
    _encode_string_field,
    _encode_varint_field,
    _get_bool,
    _parse_proto_fields,
)
from trading_bot.bcs_hub import BcsMarketDataHub, BcsMdRegistration
from trading_bot.finam_subscriber import FinamStreamSubscriber, _format_finam_symbol
from trading_bot.finam_hub import FinamAccountHub, FinamRegistration
from trading_bot.alor_subscriber import AlorStreamSubscriber
from trading_bot.alor_hub import AlorMarketDataHub, AlorRegistration
from trading_bot.tbank_hub import Dispatcher
from trading_bot.utils import _MOEX_FUTURES_SPEC_CACHE, _MOEX_STATUS_CACHE


class _FakeResp:
    def __init__(self, status_code: int, payload: object, text: str = ""):
        self.status_code = status_code
        self._payload = payload
        self.text = text or (json.dumps(payload) if isinstance(payload, (dict, list)) else str(payload))
        self.headers = {}

    def json(self):
        return self._payload


def _encode_quotation(units: int, nano: int) -> bytes:
    return encode_quotation(units, nano)


def _encode_money(currency: str, units: int, nano: int) -> bytes:
    return _encode_string_field(1, currency) + _encode_varint_field(2, units) + _encode_varint_field(3, nano)


SAMPLE_MOEX_FORTS_PAYLOAD = {
    "securities": {
        "columns": [
            "SECID", "BOARDID", "SHORTNAME", "MINSTEP", "STEPPRICE",
            "DECIMALS", "INITIALMARGIN", "LASTTRADEDATE", "ASSETCODE", "LOTVOLUME", "PREVSETTLEPRICE"
        ],
        "data": [[
            "SiM6", "RFUD", "Si-6.26", 1.0, 1.0,
            0, 12500.0, "2026-06-18", "Si", 1, 90500.0
        ]],
    },
    "marketdata": {
        "columns": ["LAST", "TRADINGSTATUS", "TRADINGSESSION"],
        "data": [[90750.0, "T", "1"]],
    },
}


class TestFuturesStage2Adapters(unittest.TestCase):
    def setUp(self):
        _MOEX_FUTURES_SPEC_CACHE.clear()
        _MOEX_STATUS_CACHE.clear()

    # ------------------------------------------------------------------
    # 1. T-Bank
    # ------------------------------------------------------------------
    def test_tinkoff_decode_future_resp_and_shared_adapter(self):
        exp_ts = _encode_varint_field(1, int(datetime(2026, 6, 18, 15, 45, tzinfo=timezone.utc).timestamp()))
        future_msg = (
            _encode_string_field(1, "FUTFIGI001")
            + _encode_string_field(2, "SiM6")
            + _encode_string_field(3, "SPBFUT")
            + _encode_varint_field(4, 1)
            + _encode_string_field(5, "rub")
            + _encode_string_field(13, "Si-6.26")
            + _encode_string_field(14, "MOEX")
            + _encode_string_field(19, "Si")
            + _encode_bytes_field(24, exp_ts)
            + _encode_bytes_field(29, _encode_quotation(1, 0))
            + _encode_string_field(31, "FUT-UID-001")
            + _encode_bytes_field(39, _encode_money("rub", 12500, 0))
            + _encode_bytes_field(40, _encode_money("rub", 13100, 0))
            + _encode_bytes_field(41, _encode_quotation(1, 0))
        )
        decoded = decode_future_resp(_encode_bytes_field(1, future_msg))
        inst = decoded["instrument"]
        self.assertEqual(inst["ticker"], "SiM6")
        self.assertEqual(inst["classCode"], "SPBFUT")
        self.assertEqual(inst["uid"], "FUT-UID-001")
        self.assertEqual(inst["basicAsset"], "Si")
        self.assertEqual(inst["initialMarginOnBuy"]["units"], "12500")
        self.assertEqual(inst["initialMarginOnSell"]["units"], "13100")
        self.assertEqual(inst["minPriceIncrementAmount"]["units"], "1")

        adapter = TinkoffAdapter(api_token="t.test", account_id="acc1")
        adapter._use_grpc = False
        adapter._auth_verified = True

        def fake_rest(service, method, payload, timeout=10.0):
            if service == "InstrumentsService" and method == "FutureBy":
                return 200, {"instrument": inst}, {}
            if service == "InstrumentsService" and method == "GetInstrumentBy":
                return 200, {
                    "instrument": {
                        "figi": "BBG004730N88",
                        "uid": "SBER-UID-1",
                        "ticker": "SBER",
                        "classCode": "TQBR",
                        "lot": 10,
                        "minPriceIncrement": {"units": "0", "nano": 10000000},
                        "instrumentType": "share",
                        "name": "Сбер Банк",
                    }
                }, {}
            if service == "OrdersService" and method == "ReplaceOrder":
                return 200, {"orderId": "rep_1", "executionReportStatus": "EXECUTION_REPORT_STATUS_NEW"}, {}
            if service == "MarketDataService" and method == "GetTradingStatus":
                return 200, {
                    "tradingStatus": "SECURITY_TRADING_STATUS_NORMAL_TRADING",
                    "apiTradeAvailableFlag": True,
                    "limitOrderAvailableFlag": True,
                    "marketOrderAvailableFlag": True,
                }, {}
            return 404, {}, {}

        with patch.object(adapter, "_rest_post", side_effect=fake_rest) as mock_post:
            fut_info = adapter.get_ticker_info("SiM6", class_code="SPBFUT")
            eq_info = adapter.get_ticker_info("SBER", class_code="TQBR")

            self.assertIsNotNone(fut_info)
            self.assertTrue(fut_info.is_futures)
            self.assertEqual(fut_info.class_code, "SPBFUT")
            self.assertEqual(fut_info.effective_initial_margin("buy"), 12500.0)
            self.assertEqual(fut_info.step_price, 1.0)

            self.assertIsNotNone(eq_info)
            self.assertFalse(eq_info.is_futures)
            self.assertEqual(eq_info.class_code, "TQBR")
            self.assertEqual(eq_info.lot_size, 10)

            self.assertEqual(adapter.resolve_instrument_id("SiM6", class_code="SPBFUT"), "FUT-UID-001")
            self.assertEqual(adapter.resolve_instrument_id("SBER", class_code="TQBR"), "SBER-UID-1")

            adapter.replace_order("ord_fut", 2, 90500.0, ticker="SiM6")
            rep_call = [c for c in mock_post.call_args_list if c[0][1] == "ReplaceOrder"][-1]
            self.assertEqual(rep_call[0][2]["priceType"], "PRICE_TYPE_POINT")
            self.assertEqual(PRICE_TYPE_POINT, 1)

            evening_utc = datetime(2026, 12, 7, 17, 30, tzinfo=timezone.utc)
            with patch("trading_bot.adapters.tinkoff_adapter.datetime") as mock_dt:
                mock_dt.now.return_value = evening_utc
                mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)
                avail_fut = adapter.get_trading_availability("SiM6", order_type="market", class_code="SPBFUT")
                avail_eq = adapter.get_trading_availability("SBER", order_type="market", class_code="TQBR")
                self.assertTrue(avail_fut.available)
                self.assertTrue(avail_fut.market_available)
                self.assertFalse(avail_eq.available)
                self.assertFalse(avail_eq.market_available)
                self.assertTrue(avail_eq.limit_available)

    def test_tinkoff_extract_order_avg_price_futures_point_multiplier(self):
        imoexf_info = TickerInfo(
            ticker="IMOEXF",
            lot_size=1,
            price_step=0.5,
            price_scale=1,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T0",
            step_price=5.0,
            initial_margin_buy=6000.0,
            initial_margin_sell=6000.0,
        )
        sber_info = TickerInfo(
            ticker="SBER",
            lot_size=10,
            price_step=0.01,
            price_scale=2,
            can_short=True,
            class_code="TQBR",
        )
        self.assertAlmostEqual(TinkoffAdapter._get_futures_point_multiplier(imoexf_info), 10.0, places=4)
        self.assertAlmostEqual(TinkoffAdapter._get_futures_point_multiplier(sber_info), 1.0, places=4)

        raw_fut_order = {
            "orderId": "fut_fallback_1",
            "executionReportStatus": "EXECUTION_REPORT_STATUS_FILL",
            "ticker": "IMOEXF",
            "lotsExecuted": 2,
            # Total RUB notional = 2 contracts * 2772.0 pt * 10 RUB/pt = 55440 RUB
            "totalOrderAmount": {"units": "55440", "nano": 0},
        }
        avg_pt = TinkoffAdapter._extract_order_avg_price(
            raw_fut_order,
            exec_qty=2.0,
            lot_size=1,
            fallback_price=2770.0,
            point_multiplier=TinkoffAdapter._get_futures_point_multiplier(imoexf_info),
        )
        self.assertAlmostEqual(avg_pt, 2772.0, places=4)

        raw_eq_order = {
            "orderId": "eq_fallback_1",
            "lotsExecuted": 2,
            "totalOrderAmount": {"units": "6000", "nano": 0},
        }
        avg_eq = TinkoffAdapter._extract_order_avg_price(
            raw_eq_order,
            exec_qty=20.0,
            lot_size=10,
            fallback_price=300.0,
            point_multiplier=TinkoffAdapter._get_futures_point_multiplier(sber_info),
        )
        self.assertAlmostEqual(avg_eq, 300.0, places=4)

        adapter = TinkoffAdapter(api_token="t.test", account_id="acc1")
        adapter._use_grpc = False
        adapter._auth_verified = True
        with patch.object(adapter, "get_ticker_info", return_value=imoexf_info), \
             patch.object(adapter, "_rest_post", return_value=(200, raw_fut_order, "")):
            st = adapter.get_order_status("fut_fallback_1")
        self.assertIsNotNone(st)
        self.assertAlmostEqual(st.avg_price, 2772.0, places=4)

    def test_tinkoff_post_order_confirm_margin_trade(self):
        # 1. Protobuf encoding: field 11 (confirm_margin_trade) is True by default and False when disabled
        buf_default = encode_post_order_req(
            instrument_id="FUT-UID-NRZ6",
            quantity=1,
            direction="ORDER_DIRECTION_SELL",
            account_id="2035662321",
            order_type="ORDER_TYPE_MARKET",
            order_id="cid-1234",
        )
        fields_default = _parse_proto_fields(buf_default)
        self.assertTrue(_get_bool(fields_default, 11, False))

        buf_disabled = encode_post_order_req(
            instrument_id="FUT-UID-NRZ6",
            quantity=1,
            direction="ORDER_DIRECTION_SELL",
            account_id="2035662321",
            order_type="ORDER_TYPE_MARKET",
            order_id="cid-1234",
            confirm_margin_trade=False,
        )
        fields_disabled = _parse_proto_fields(buf_disabled)
        self.assertNotIn(11, fields_disabled)

        # 2. Adapter gRPC path passes confirm_margin_trade=True
        nrz6_info = TickerInfo(
            ticker="NRZ6",
            lot_size=1,
            price_step=0.001,
            price_scale=3,
            can_short=True,
            class_code="SPBFUT",
            settle_code="T1",
            step_price=0.08,
            initial_margin_buy=79.0,
            initial_margin_sell=79.0,
        )
        adapter = TinkoffAdapter(api_token="t.test", account_id="2035662321")
        adapter._auth_verified = True
        fake_grpc = MagicMock()
        fake_grpc.last_tracking_id = "trk-1"
        fake_grpc.post_order.return_value = {
            "orderId": "ord-grpc-1",
            "executionReportStatus": "EXECUTION_REPORT_STATUS_FILL",
            "lotsExecuted": 1,
            "executedOrderPrice": {"units": "3", "nano": 966000000},
        }
        adapter._use_grpc = True
        adapter._grpc_client = fake_grpc

        with patch.object(adapter, "resolve_instrument_id", return_value="FUT-UID-NRZ6"), \
             patch.object(adapter, "get_ticker_info", return_value=nrz6_info):
            res_grpc = adapter.place_market_order("NRZ6", OrderSide.SELL, 1, client_order_id="cid-grpc-1")

        self.assertTrue(res_grpc.success)
        self.assertTrue(fake_grpc.post_order.called)
        self.assertTrue(fake_grpc.post_order.call_args.kwargs.get("confirm_margin_trade"))

        # 3. Adapter REST fallback passes confirmMarginTrade=True
        adapter._use_grpc = False
        adapter._grpc_client = None
        rest_resp = {
            "orderId": "ord-rest-1",
            "executionReportStatus": "EXECUTION_REPORT_STATUS_FILL",
            "lotsExecuted": 1,
            "executedOrderPrice": {"units": "3", "nano": 966000000},
        }
        with patch.object(adapter, "resolve_instrument_id", return_value="FUT-UID-NRZ6"), \
             patch.object(adapter, "get_ticker_info", return_value=nrz6_info), \
             patch.object(adapter, "_rest_post", return_value=(200, rest_resp, "")) as mock_rest:
            res_rest = adapter.place_market_order("NRZ6", OrderSide.SELL, 1, client_order_id="cid-rest-1")

        self.assertTrue(res_rest.success)
        self.assertTrue(mock_rest.called)
        payload = mock_rest.call_args[0][2]
        self.assertTrue(payload.get("confirmMarginTrade"))

    # ------------------------------------------------------------------
    # 2. BCS
    # ------------------------------------------------------------------
    def test_bcs_adapter_and_hub_forts(self):
        adapter = BcsAdapter(refresh_token="ref_tok")
        adapter.access_token = "jwt_tok"
        adapter.token_expiry = 9999999999.0

        mixed_items = [
            {
                "ticker": "SBER",
                "classCode": "TQBR",
                "boards": [{"classCode": "TQBR", "exchange": "MOEX"}],
                "lotSize": 10,
                "minimumStep": 0.01,
                "scale": 2,
            },
            {
                "ticker": "SiM6",
                "classCode": "SPBFUT",
                "boards": [{"classCode": "SPBFUT", "exchange": "FORTS"}],
                "lotSize": 1,
                "minimumStep": 1.0,
                "scale": 0,
            },
        ]
        self.assertEqual(adapter._select_moex_instrument(mixed_items, preferred_class_code="SPBFUT")["ticker"], "SiM6")
        self.assertEqual(adapter._select_moex_instrument(mixed_items, preferred_class_code="TQBR")["ticker"], "SBER")

        def fake_post(url, headers=None, json=None, timeout=10):
            if url == adapter.INSTRUMENTS_URL:
                t = str(json["tickers"][0]).upper()
                if t == "SIM6":
                    return _FakeResp(200, [{
                        "ticker": "SIM6",
                        "classCode": "SPBFUT",
                        "boards": [{"classCode": "SPBFUT", "exchange": "FORTS"}],
                        "lotSize": 1,
                        "minimumStep": 1.0,
                        "scale": 0,
                        "displayName": "Si-6.26",
                    }])
                if t == "IMOEXF":
                    return _FakeResp(200, [{
                        "ticker": "IMOEXF",
                        "classCode": "SPBFUT",
                        "boards": [{"classCode": "SPBFUT", "exchange": "FORTS"}],
                        "lotSize": 10,  # БКС возвращает LOTVOLUME=10 в поле lotSize
                        "minimumStep": 0.5,
                        "scale": 1,
                        "displayName": "IMOEX Вечный фьючерс",
                    }])
                return _FakeResp(200, [{
                    "ticker": "SBER",
                    "classCode": "TQBR",
                    "boards": [{"classCode": "TQBR", "exchange": "MOEX"}],
                    "lotSize": 10,
                    "minimumStep": 0.01,
                    "scale": 2,
                    "displayName": "Сбербанк",
                }])
            if url in (adapter.OPERATIONS_SYNC_URL, adapter.OPERATIONS_URL):
                return _FakeResp(200, {"orderId": f"bcs_{json['ticker']}", "status": 0})
            return _FakeResp(200, {})

        with patch.object(adapter.session, "post", side_effect=fake_post) as mock_post, \
             patch("trading_bot.utils.requests.get", return_value=_FakeResp(200, SAMPLE_MOEX_FORTS_PAYLOAD)):
            fut_info = adapter.get_ticker_info("SiM6", class_code="SPBFUT")
            imoexf_info = adapter.get_ticker_info("IMOEXF", class_code="SPBFUT")
            eq_info = adapter.get_ticker_info("SBER", class_code="TQBR")
            self.assertEqual(fut_info.class_code, "SPBFUT")
            self.assertEqual(fut_info.lot_size, 1)
            self.assertEqual(fut_info.step_price, 1.0)
            # Этап 2: для реальных брокеров ГО берётся строго от брокера (без подстановки MOEX ISS INITIALMARGIN)
            self.assertIsNone(fut_info.initial_margin_buy)
            self.assertEqual(imoexf_info.class_code, "SPBFUT")
            self.assertEqual(imoexf_info.lot_size, 1)
            self.assertEqual(eq_info.class_code, "TQBR")
            self.assertEqual(eq_info.lot_size, 10)

            res_fut = adapter.place_limit_order("SiM6", OrderSide.BUY, 2, 90500.0)
            res_imoexf = adapter.place_limit_order("IMOEXF", OrderSide.SELL, 5, 2275.0)
            res_eq = adapter.place_limit_order("SBER", OrderSide.BUY, 10, 300.0)
            self.assertTrue(res_fut.success)
            self.assertTrue(res_imoexf.success)
            self.assertTrue(res_eq.success)

            order_payloads = [
                c.kwargs["json"]
                for c in mock_post.call_args_list
                if c.args[0] in (adapter.OPERATIONS_SYNC_URL, adapter.OPERATIONS_URL)
            ]
            self.assertEqual(order_payloads[0]["classCode"], "SPBFUT")
            self.assertEqual(order_payloads[0]["orderQuantity"], 2)
            self.assertEqual(order_payloads[1]["classCode"], "SPBFUT")
            self.assertEqual(order_payloads[1]["orderQuantity"], 5)
            self.assertEqual(order_payloads[2]["classCode"], "TQBR")
            self.assertEqual(order_payloads[2]["orderQuantity"], 10)

        # Verify BCS Hub parses futures candles and orderbooks with SPBFUT class_code
        dispatcher = Dispatcher(workers=1, max_queue=100)
        try:
            hub = BcsMarketDataHub("cli1", lambda: "jwt", adapter, dispatcher)
            received = []
            proxy = MagicMock()
            proxy.key = "p1"
            proxy.label = "SiM6_fut"
            proxy.client = MagicMock()
            proxy.bot_id = 1
            proxy.user_id = 1
            proxy.bot_log_path = None
            proxy.on_candle_update = lambda c: received.append(c)
            proxy.on_price_update = None
            proxy.on_orderbook_update = None

            hub.register(BcsMdRegistration(
                proxy=proxy,
                ticker="SiM6",
                class_code="SPBFUT",
                timeframe="M5",
                candles=True,
                price=False,
                orderbook=False,
            ))
            candle, tf_parsed = hub._parse_candle({
                "ticker": "SiM6",
                "timeFrame": "M5",
                "open": 90400,
                "high": 90800,
                "low": 90300,
                "close": 90750,
                "volume": 50,
                "dateTime": "2026-12-07T10:05:00Z",
            })
            self.assertIsNotNone(candle)
            self.assertEqual(tf_parsed, "M5")
            self.assertEqual(candle.class_code, "SPBFUT")
        finally:
            dispatcher.stop()

    # ------------------------------------------------------------------
    # 3. Finam
    # ------------------------------------------------------------------
    def test_finam_adapter_subscriber_and_hub(self):
        adapter = FinamAdapter(api_token="fin_tok", client_id="ACC_FIN")
        adapter.jwt_token = "jwt_tok"
        adapter.jwt_expiry = 9999999999.0
        adapter._auth_verified = True
        adapter.last_clock_sync_time = 9999999999.0
        adapter._use_grpc = False

        self.assertEqual(adapter.resolve_symbol("SiM6", class_code="SPBFUT"), "SIM6@RTSX")
        self.assertEqual(adapter.resolve_symbol("SBER"), "SBER@MISX")

        adapter.update_account_from_stream(
            50000.0,
            60000.0,
            positions_data=[{"symbol": "RIM6@RTSX", "ticker": "RIM6", "quantity": 2.0, "average_price": 112000.0}],
        )
        self.assertEqual(adapter.resolve_symbol("RIM6"), "RIM6@RTSX")
        self.assertEqual(adapter._resolve_class_code("RIM6"), "SPBFUT")

        def fake_rest_req(method, url, json=None, params=None, headers=None, timeout=10):
            if "/bars" in url:
                return _FakeResp(200, {
                    "bars": [{
                        "timestamp": "2026-12-07T10:00:00Z",
                        "open": {"value": "90500"},
                        "high": {"value": "90700"},
                        "low": {"value": "90400"},
                        "close": {"value": "90650"},
                        "volume": {"value": "120"},
                    }]
                })
            if "/orders" in url and method == "POST":
                return _FakeResp(200, {"orderId": "fin_ord_1", "status": "NEW"})
            return _FakeResp(404, {})

        with patch.object(adapter.session, "request", side_effect=fake_rest_req) as mock_req, \
             patch("trading_bot.utils.requests.get", return_value=_FakeResp(200, SAMPLE_MOEX_FORTS_PAYLOAD)):
            fut_info = adapter.get_ticker_info("SiM6", class_code="SPBFUT")
            self.assertEqual(fut_info.class_code, "SPBFUT")
            self.assertEqual(fut_info.step_price, 1.0)
            # Этап 2: для реальных брокеров ГО берётся строго от брокера (без подстановки MOEX ISS INITIALMARGIN)
            self.assertIsNone(fut_info.initial_margin_buy)

            candles = adapter.get_candles("SiM6", interval_minutes=5, count=10)
            self.assertEqual(len(candles), 1)
            bars_urls = [c.args[1] for c in mock_req.call_args_list if "/bars" in c.args[1]]
            self.assertIn("SIM6@RTSX", bars_urls[-1])

            ord_res = adapter.place_limit_order("SiM6", OrderSide.BUY, 1, 90500.0)
            self.assertTrue(ord_res.success)
            order_calls = [c for c in mock_req.call_args_list if "/orders" in c.args[1]]
            self.assertEqual(order_calls[-1].kwargs["json"]["symbol"], "SIM6@RTSX")

        # Subscriber & Hub @RTSX symbol resolution
        sub = FinamStreamSubscriber(token_provider=lambda: "jwt", adapter=adapter)
        sub._ticker_class_codes["SIM6"] = "SPBFUT"
        self.assertEqual(_format_finam_symbol("SiM6", adapter=adapter), "SIM6@RTSX")
        self.assertEqual(_format_finam_symbol("SBER", class_code="TQBR"), "SBER@MISX")

        candles_out = []
        sub.on_candle_update = lambda c: candles_out.append(c)
        ws_frame = json.dumps({
            "subscription_type": "BARS",
            "payload": {
                "symbol": "SIM6@RTSX",
                "bars": [{
                    "close": {"value": "90700"},
                    "open": {"value": "90500"},
                    "high": {"value": "90750"},
                    "low": {"value": "90480"},
                    "volume": {"value": "10"},
                }],
            },
        })
        sub._handle_frame(ws_frame, MagicMock())
        self.assertEqual(len(candles_out), 1)
        self.assertEqual(candles_out[0].class_code, "SPBFUT")

        dispatcher = Dispatcher(workers=1, max_queue=100)
        try:
            fhub = FinamAccountHub("cli_fin", lambda: "jwt", "ACC_FIN", adapter, dispatcher)
            fhub._ticker_class_codes["SIM6"] = "SPBFUT"
            self.assertEqual(fhub._resolve_finam_symbol("SiM6"), "SIM6@RTSX")
            self.assertEqual(fhub._resolve_ticker_class_code("SiM6"), "SPBFUT")
            self.assertEqual(fhub._resolve_finam_symbol("SBER"), "SBER@MISX")
        finally:
            dispatcher.stop()

    # ------------------------------------------------------------------
    # 4. Alor
    # ------------------------------------------------------------------
    def test_alor_adapter_subscriber_and_hub(self):
        adapter = AlorAdapter(refresh_token="alor_ref", portfolio="D12345")
        adapter.jwt_token = "alor_jwt"
        adapter.jwt_expiry = 9999999999.0

        def fake_get(url, headers=None, params=None, timeout=10):
            if "/Securities/MOEX/RIM6" in url:
                return _FakeResp(200, {
                    "symbol": "RIM6",
                    "board": "RFUD",
                    "lotsize": 1,
                    "minstep": 10.0,
                    "decimals": 0,
                    "pricestep": 18.45,
                    "marginbuy": 24500.0,
                    "marginsell": 25100.0,
                    "endExpiration": "2026-06-18T18:45:00Z",
                    "underlyingSymbol": "RTS",
                    "shortname": "RTS-6.26",
                    "lastPrice": 113200.0,
                })
            if "/Securities/MOEX/SBER" in url:
                return _FakeResp(200, {
                    "symbol": "SBER",
                    "board": "TQBR",
                    "lotsize": 10,
                    "minstep": 0.01,
                    "decimals": 2,
                    "lastPrice": 300.5,
                })
            if "/md/v2/history" in url:
                return _FakeResp(200, {
                    "history": [{"time": 1765101600, "open": 113000, "high": 113400, "low": 112900, "close": 113200, "volume": 42}]
                })
            return _FakeResp(404, {})

        with patch.object(adapter.session, "get", side_effect=fake_get) as mock_get, \
             patch.object(adapter.session, "post", return_value=_FakeResp(200, {"orderNumber": "998877"})) as mock_post:
            fut_info = adapter.get_ticker_info("RIM6", class_code="SPBFUT")
            eq_info = adapter.get_ticker_info("SBER", class_code="TQBR")
            self.assertEqual(fut_info.class_code, "SPBFUT")
            self.assertEqual(fut_info.step_price, 18.45)
            self.assertEqual(fut_info.initial_margin_buy, 24500.0)
            self.assertEqual(fut_info.initial_margin_sell, 25100.0)
            self.assertEqual(fut_info.basic_asset, "RTS")
            self.assertEqual(eq_info.class_code, "TQBR")

            adapter.get_candles("RIM6", interval_minutes=5, count=10)
            hist_calls = [c for c in mock_get.call_args_list if "/md/v2/history" in c.args[0]]
            self.assertEqual(hist_calls[-1].kwargs["params"].get("instrumentGroup"), "RFUD")

            adapter.get_candles("SBER", interval_minutes=5, count=10)
            hist_calls = [c for c in mock_get.call_args_list if "/md/v2/history" in c.args[0]]
            self.assertNotIn("instrumentGroup", hist_calls[-1].kwargs["params"])

            adapter.place_limit_order("RIM6", OrderSide.BUY, 1, 113200.0)
            self.assertEqual(mock_post.call_args.kwargs["json"]["instrument"]["instrumentGroup"], "RFUD")
            adapter.place_limit_order("SBER", OrderSide.BUY, 10, 300.0)
            self.assertEqual(mock_post.call_args.kwargs["json"]["instrument"]["instrumentGroup"], "TQBR")

        # Stream subscriber emits SPBFUT and sends instrumentGroup="RFUD"
        received_sub = []
        sub = AlorStreamSubscriber(token_provider=lambda: "jwt", on_candle_update=lambda c: received_sub.append(c))
        sub._subscriptions = [{"ticker": "RIM6", "classCode": "SPBFUT"}, {"ticker": "SBER", "classCode": "TQBR"}]
        fake_ws = MagicMock()
        sub._send_subscriptions(fake_ws, "jwt")
        sent_msgs = [json.loads(c.args[0]) for c in fake_ws.send.call_args_list]
        rim_bars = [m for m in sent_msgs if m.get("code") == "RIM6" and m.get("opcode") == "BarsGetAndSubscribe"][0]
        sber_bars = [m for m in sent_msgs if m.get("code") == "SBER" and m.get("opcode") == "BarsGetAndSubscribe"][0]
        self.assertEqual(rim_bars.get("instrumentGroup"), "RFUD")
        self.assertNotIn("instrumentGroup", sber_bars)
        sub._handle_bar_data({"open": 113000, "high": 113300, "low": 112900, "close": 113200, "volume": 10, "time": 1765101600}, "RIM6", "SPBFUT")
        self.assertEqual(received_sub[0].class_code, "SPBFUT")

        # Alor Hub resolves instrumentGroup="RFUD" for futures registrations
        dispatcher = Dispatcher(workers=1, max_queue=100)
        try:
            ahub = AlorMarketDataHub("cli_alor", lambda: "jwt", adapter, dispatcher)
            ahub._ticker_class_codes["RIM6"] = "SPBFUT"
            hub_ws = MagicMock()
            ahub._send_bar_subscribe(hub_ws, "jwt", "RIM6", "M5")
            hub_req = json.loads(hub_ws.send.call_args.args[0])
            self.assertEqual(hub_req.get("instrumentGroup"), "RFUD")
        finally:
            dispatcher.stop()

    # ------------------------------------------------------------------
    # 5. Paper Adapter
    # ------------------------------------------------------------------
    def test_paper_adapter_futures_margin_and_pnl(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            adapter = PaperAdapter(initial_balance=100000.0, workdir=tmpdir)

            with patch("trading_bot.utils.requests.get", return_value=_FakeResp(200, SAMPLE_MOEX_FORTS_PAYLOAD)), \
                 patch.object(adapter.session, "get", return_value=_FakeResp(200, SAMPLE_MOEX_FORTS_PAYLOAD)) as mock_sess_get:
                fut_info = adapter.get_ticker_info("SiM6", class_code="SPBFUT")
                self.assertTrue(fut_info.is_futures)
                self.assertEqual(fut_info.class_code, "SPBFUT")
                self.assertEqual(fut_info.initial_margin_buy, 12500.0)
                self.assertEqual(fut_info.step_price, 1.0)

                price = adapter.get_ticker_price("SiM6", class_code="SPBFUT")
                self.assertEqual(price, 90750.0)
                self.assertIn("/forts/boards/rfud/", mock_sess_get.call_args.args[0])

                # Open 2 contracts LONG at 90000: uses initial_margin (2 * 12500 = 25000 + comm), NOT 180000 notional
                buy_res = adapter.place_limit_order("SiM6", OrderSide.BUY, 2, 90000.0)
                self.assertTrue(buy_res.success)
                self.assertEqual(buy_res.status, OrderStatus.FILLED)
                bal_after_open = adapter.get_balance().available
                expected_comm_open = 2 * 90000.0 * 0.0004
                self.assertAlmostEqual(bal_after_open, 100000.0 - 25000.0 - expected_comm_open, places=2)

                # Mark-to-market unrealized P&L via step_price: (90750 - 90000) / 1.0 * 1.0 * 2 = +1500
                positions = adapter.get_positions()
                self.assertEqual(len(positions), 1)
                self.assertEqual(positions[0].ticker, "SIM6")
                self.assertAlmostEqual(positions[0].unrealized_pnl, 1500.0, places=2)

                # Close 2 contracts at 90500: releases 25000 GO + 1000 realized profit - close comm
                sell_res = adapter.place_limit_order("SiM6", OrderSide.SELL, 2, 90500.0)
                self.assertTrue(sell_res.success)
                expected_comm_close = 2 * 90500.0 * 0.0004
                self.assertAlmostEqual(
                    adapter.get_balance().available,
                    100000.0 + 1000.0 - expected_comm_open - expected_comm_close,
                    places=2,
                )

                # Stock trades on same PaperAdapter still use normal notional cash rules
                with patch.object(adapter, "get_ticker_info", return_value=TickerInfo(ticker="SBER", lot_size=10, price_step=0.01, class_code="TQBR")):
                    stock_res = adapter.place_limit_order("SBER", OrderSide.BUY, 10, 300.0)
                    self.assertTrue(stock_res.success)
                    self.assertEqual(len([p for p in adapter.get_positions() if p.ticker == "SBER"]), 1)

                # Verify FORTS day clearing (14:02 MSK) blocks orders while main session allows
                with patch("trading_bot.adapters.paper_adapter.datetime") as mock_dt:
                    mock_dt.now.return_value = datetime(2026, 12, 7, 11, 2, tzinfo=timezone.utc)
                    mock_dt.side_effect = lambda *a, **kw: datetime(*a, **kw)
                    avail_clearing = adapter.get_trading_availability("SiM6", order_type="limit", class_code="SPBFUT")
                    self.assertFalse(avail_clearing.available)

    # ------------------------------------------------------------------
    # 6. Stage 5: Alor get_order_status & FORTS balance, Finam portfolio_forts,
    #    T-Bank futures positions & varMargin, and force_refresh across adapters
    # ------------------------------------------------------------------
    def test_stage5_adapters_force_refresh_alor_order_status_and_forts_balances(self):
        # 1. Alor: get_order_status (direct endpoint + list fallback), get_positions class_code=SPBFUT,
        #    get_balance with initialMargin / fortsrisk fallback and T0 settle_terms, and force_refresh
        alor = AlorAdapter(refresh_token="alor_rt", portfolio="7500001")
        alor.jwt_token = "alor_jwt"
        alor.jwt_expiry = 9999999999.0

        step_price_holder = {"val": 18.45, "margin": 24500.0}

        def alor_fake_get(url, params=None, headers=None, timeout=None):
            if "/orders/555111" in url:
                return _FakeResp(200, {
                    "id": "555111",
                    "symbol": "RIM6",
                    "side": "buy",
                    "status": "filled",
                    "qtyBatch": 3,
                    "filledQtyBatch": 3,
                    "avgPrice": 113250.0,
                    "commission": 4.5,
                })
            if "/orders/555222" in url:
                return _FakeResp(404, {})
            if url.endswith("/orders"):
                return _FakeResp(200, [
                    {
                        "id": "555222",
                        "symbol": "RIM6",
                        "side": "sell",
                        "status": "working",
                        "qtyBatch": 2,
                        "filledQtyBatch": 1,
                        "price": 113500.0,
                    }
                ])
            if "/summary" in url:
                return _FakeResp(200, {
                    "portfolioEvaluation": 150000.0,
                    "buyingPower": 110000.0,
                    "initialMargin": 40000.0,
                    "profit": 1250.0,
                })
            if "/positions" in url:
                return _FakeResp(200, [
                    {
                        "symbol": "RIM6",
                        "board": "RFUD",
                        "qtyUnits": 2,
                        "avgPrice": 113000.0,
                        "currentPrice": 113250.0,
                        "unrealisedPl": 922.5,
                        "isCurrency": False,
                    }
                ])
            if "/Securities/MOEX/RIM6" in url:
                return _FakeResp(200, {
                    "symbol": "RIM6",
                    "board": "RFUD",
                    "lotsize": 1,
                    "minstep": 10.0,
                    "decimals": 0,
                    "pricestep": step_price_holder["val"],
                    "marginbuy": step_price_holder["margin"],
                    "marginsell": step_price_holder["margin"],
                })
            return _FakeResp(404, {})

        with patch.object(alor.session, "get", side_effect=alor_fake_get):
            ord1 = alor.get_order_status("555111")
            self.assertIsNotNone(ord1)
            self.assertEqual(ord1.status, OrderStatus.FILLED)
            self.assertEqual(ord1.executed_qty, 3.0)
            self.assertEqual(ord1.avg_price, 113250.0)

            ord2 = alor.get_order_status("555222")
            self.assertIsNotNone(ord2)
            self.assertEqual(ord2.status, OrderStatus.PARTIALLY_FILLED)
            self.assertEqual(ord2.executed_qty, 1.0)

            alor_bal = alor.get_balance(force_refresh=True)
            self.assertIsNotNone(alor_bal)
            self.assertEqual(alor_bal.available, 110000.0)
            self.assertEqual(alor_bal.total, 150000.0)
            self.assertEqual(alor_bal.settle_terms.get("T0"), 110000.0)

            alor_positions = alor.get_positions(force_refresh=True)
            self.assertEqual(len(alor_positions), 1)
            self.assertEqual(alor_positions[0].class_code, "SPBFUT")

            info_v1 = alor.get_ticker_info("RIM6", class_code="SPBFUT")
            self.assertEqual(info_v1.step_price, 18.45)
            step_price_holder["val"] = 19.20
            step_price_holder["margin"] = 26000.0
            # Without force_refresh returns cached 18.45; with force_refresh=True fetches 19.20
            self.assertEqual(alor.get_ticker_info("RIM6", class_code="SPBFUT", force_refresh=False).step_price, 18.45)
            info_v2 = alor.get_ticker_info("RIM6", class_code="SPBFUT", force_refresh=True)
            self.assertEqual(info_v2.step_price, 19.20)
            self.assertEqual(info_v2.initial_margin_buy, 26000.0)

        # 2. Finam: portfolio_forts available_cash + money_reserved when cash[] is empty
        finam = FinamAdapter(api_token="finam_tok", client_id="F777")
        finam.jwt_token = "finam_jwt"
        finam.jwt_expiry = 9999999999.0
        finam._auth_verified = True
        finam.last_clock_sync_time = 9999999999.0
        finam._use_grpc = False
        with patch.object(
            finam.session,
            "request",
            return_value=_FakeResp(
                200,
                {
                    "equity": {"value": "60000.0"},
                    "unrealized_pnl": {"value": "500.0"},
                    "cash": [],
                    "positions": [],
                    "portfolio_forts": {
                        "available_cash": {"value": "20000.0"},
                        "money_reserved": {"value": "40000.0"},
                    },
                },
            ),
        ):
            f_bal = finam.get_balance(force_refresh=True)
            self.assertIsNotNone(f_bal)
            # Доступно именно 20000 (за вычетом 40000 заблокированного ГО), а НЕ полные 60000 equity!
            self.assertEqual(f_bal.available, 20000.0)
            self.assertEqual(f_bal.total, 60000.0)
            self.assertEqual(f_bal.settle_terms.get("T0"), 20000.0)

        # 3. T-Bank gRPC: decode_positions_resp field 5 (futures) and decode_portfolio_resp varMargin (field 26)
        fut_pos_item = (
            _encode_string_field(1, "FUTFIGI001")
            + _encode_varint_field(2, 0)
            + _encode_varint_field(3, 4)
            + _encode_string_field(5, "FUT-UID-001")
            + _encode_string_field(6, "SiM6")
            + _encode_string_field(7, "SPBFUT")
        )
        pos_resp = decode_positions_resp(_encode_bytes_field(5, fut_pos_item))
        self.assertEqual(len(pos_resp["futures"]), 1)
        self.assertEqual(pos_resp["futures"][0]["ticker"], "SiM6")
        self.assertEqual(pos_resp["futures"][0]["balance"], 4)

        port_pos_item = (
            _encode_string_field(1, "FUTFIGI001")
            + _encode_string_field(2, "futures")
            + _encode_bytes_field(3, _encode_quotation(4, 0))
            + _encode_bytes_field(4, _encode_money("rub", 90000, 0))
            + _encode_bytes_field(8, _encode_money("rub", 90500, 0))
            + _encode_string_field(25, "FUT-UID-001")
            + _encode_bytes_field(26, _encode_money("rub", 2000, 0))
            + _encode_string_field(32, "SiM6")
            + _encode_string_field(33, "SPBFUT")
        )
        port_payload = (
            _encode_bytes_field(5, _encode_money("rub", 85000, 0))
            + _encode_bytes_field(6, _encode_money("rub", 110000, 0))
            + _encode_bytes_field(7, port_pos_item)
            + _encode_bytes_field(10, _encode_money("rub", 25000, 0))
        )
        port_resp = decode_portfolio_resp(port_payload)
        self.assertEqual(port_resp["totalAmountFutures"]["units"], "25000")
        self.assertEqual(port_resp["positions"][0]["varMargin"]["units"], "2000")
        self.assertEqual(port_resp["positions"][0]["classCode"], "SPBFUT")


if __name__ == "__main__":
    unittest.main()

