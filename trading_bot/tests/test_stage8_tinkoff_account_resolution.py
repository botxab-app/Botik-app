import os
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock

BOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BOT_DIR not in sys.path:
    sys.path.insert(0, BOT_DIR)

import adapters.tinkoff_adapter as tinkoff_adapter_mod
from adapters.tinkoff_adapter import TinkoffAdapter
import tbank_hub


class FakeGrpcClient:
    def __init__(self, accounts, portfolio_by_account=None, positions_by_account=None, orders_by_account=None):
        self.current_target = "invest-public-api.tbank.ru:443"
        self.accounts = accounts
        self.portfolio_by_account = portfolio_by_account or {}
        self.positions_by_account = positions_by_account or {}
        self.orders_by_account = orders_by_account or {}
        self.calls = []

    def get_accounts(self, timeout=10.0):
        self.calls.append(("get_accounts",))
        return {"accounts": list(self.accounts)}

    def get_portfolio(self, account_id, timeout=10.0):
        self.calls.append(("get_portfolio", account_id))
        if account_id not in self.portfolio_by_account:
            raise RuntimeError("gRPC error [50004]: Account not found")
        return self.portfolio_by_account[account_id]

    def get_positions(self, account_id, timeout=10.0):
        self.calls.append(("get_positions", account_id))
        if account_id not in self.positions_by_account:
            raise RuntimeError("gRPC error [50004]: Account not found")
        return self.positions_by_account[account_id]

    def get_orders(self, account_id, timeout=10.0):
        self.calls.append(("get_orders", account_id))
        if account_id not in self.orders_by_account:
            raise RuntimeError("gRPC error [50004]: Account not found")
        return self.orders_by_account[account_id]

    def reset_channel(self, switch_target=False):
        pass


class TestTinkoffAccountResolution(unittest.TestCase):
    def setUp(self):
        self._orig_grpc_available = tinkoff_adapter_mod.GRPC_AVAILABLE
        tinkoff_adapter_mod.GRPC_AVAILABLE = True

    def tearDown(self):
        tinkoff_adapter_mod.GRPC_AVAILABLE = self._orig_grpc_available

    def _make_adapter(self, account_id, fake_grpc):
        adapter = TinkoffAdapter(api_token="t.test_token_12345", account_id=account_id)
        adapter._grpc_client = fake_grpc
        adapter._use_grpc = True
        return adapter

    def test_stale_bcs_label_is_auto_corrected_on_authenticate_grpc(self):
        fake = FakeGrpcClient(
            accounts=[
                {
                    "id": "2035662321",
                    "name": "Брокерский счет",
                    "status": "ACCOUNT_STATUS_OPEN",
                    "accessLevel": "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
                    "type": "ACCOUNT_TYPE_TINKOFF",
                }
            ]
        )
        adapter = self._make_adapter("фьюч", fake)
        self.assertTrue(adapter.authenticate())
        self.assertEqual(adapter.account_id, "2035662321")

    def test_valid_explicit_subaccount_id_is_preserved(self):
        fake = FakeGrpcClient(
            accounts=[
                {
                    "id": "1111111111",
                    "name": "Основной",
                    "status": "ACCOUNT_STATUS_OPEN",
                    "accessLevel": "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
                    "type": "ACCOUNT_TYPE_TINKOFF",
                },
                {
                    "id": "2222222222",
                    "name": "Фьючерсы",
                    "status": "ACCOUNT_STATUS_OPEN",
                    "accessLevel": "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
                    "type": "ACCOUNT_TYPE_TINKOFF",
                },
            ]
        )
        adapter = self._make_adapter("2222222222", fake)
        self.assertTrue(adapter.authenticate())
        self.assertEqual(adapter.account_id, "2222222222")

    def test_matching_account_name_resolves_to_numeric_id(self):
        fake = FakeGrpcClient(
            accounts=[
                {
                    "id": "1111111111",
                    "name": "Основной",
                    "status": "ACCOUNT_STATUS_OPEN",
                    "accessLevel": "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
                    "type": "ACCOUNT_TYPE_TINKOFF",
                },
                {
                    "id": "2222222222",
                    "name": "Фьюч Т-Банк",
                    "status": "ACCOUNT_STATUS_OPEN",
                    "accessLevel": "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
                    "type": "ACCOUNT_TYPE_TINKOFF",
                },
            ]
        )
        adapter = self._make_adapter("фьюч т-банк", fake)
        self.assertTrue(adapter.authenticate())
        self.assertEqual(adapter.account_id, "2222222222")

    def test_preferred_account_skips_closed_and_readonly_accounts(self):
        fake = FakeGrpcClient(
            accounts=[
                {
                    "id": "1000000001",
                    "name": "Закрытый",
                    "status": "ACCOUNT_STATUS_CLOSED",
                    "accessLevel": "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
                    "type": "ACCOUNT_TYPE_TINKOFF",
                },
                {
                    "id": "1000000002",
                    "name": "Только чтение",
                    "status": "ACCOUNT_STATUS_OPEN",
                    "accessLevel": "ACCOUNT_ACCESS_LEVEL_READ_ONLY",
                    "type": "ACCOUNT_TYPE_TINKOFF",
                },
                {
                    "id": "2035662321",
                    "name": "Рабочий",
                    "status": "ACCOUNT_STATUS_OPEN",
                    "accessLevel": "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
                    "type": "ACCOUNT_TYPE_TINKOFF",
                },
            ]
        )
        adapter = self._make_adapter("фьюч", fake)
        self.assertTrue(adapter.authenticate())
        self.assertEqual(adapter.account_id, "2035662321")

    def test_get_positions_and_balance_recover_once_on_50004(self):
        fake = FakeGrpcClient(
            accounts=[
                {
                    "id": "2035662321",
                    "name": "Брокерский счет",
                    "status": "ACCOUNT_STATUS_OPEN",
                    "accessLevel": "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
                    "type": "ACCOUNT_TYPE_TINKOFF",
                }
            ],
            portfolio_by_account={
                "2035662321": {
                    "positions": [
                        {
                            "ticker": "GLDRUBF",
                            "classCode": "SPBFUT",
                            "instrumentType": "futures",
                            "quantity": {"units": 1, "nano": 0},
                            "averagePositionPricePt": {"units": 9560, "nano": 0},
                            "currentPrice": {"units": 9565, "nano": 600000000},
                            "expectedYield": {"units": 56, "nano": 0},
                        }
                    ]
                }
            },
            positions_by_account={
                "2035662321": {
                    "money": [{"currency": "rub", "units": 50000, "nano": 0}],
                    "blocked": [],
                }
            },
            orders_by_account={"2035662321": {"orders": []}},
        )
        adapter = self._make_adapter("фьюч", fake)
        # Simulate already-verified stale state to verify runtime 50004 auto-recovery path
        adapter._auth_verified = True
        positions = adapter.get_positions(force_refresh=True)
        self.assertIsNotNone(positions)
        self.assertEqual(len(positions), 1)
        self.assertEqual(positions[0].ticker, "GLDRUBF")
        self.assertEqual(adapter.account_id, "2035662321")

        # Also verify balance recovery
        adapter.account_id = "фьюч"
        adapter._auth_verified = True
        adapter._last_account_recovery_ts = 0.0
        bal = adapter.get_balance(force_refresh=True)
        self.assertIsNotNone(bal)
        self.assertEqual(bal.available, 50000.0)
        self.assertEqual(adapter.account_id, "2035662321")

        # Also verify active orders recovery
        adapter.account_id = "фьюч"
        adapter._auth_verified = True
        adapter._last_account_recovery_ts = 0.0
        orders = adapter.get_active_orders()
        self.assertEqual(orders, [])
        self.assertEqual(adapter.account_id, "2035662321")

    def test_rest_fallback_also_validates_account_id(self):
        tinkoff_adapter_mod.GRPC_AVAILABLE = False
        adapter = TinkoffAdapter(api_token="t.test_token_12345", account_id="фьюч")
        adapter._use_grpc = False
        adapter._grpc_client = None
        adapter._rest_post = MagicMock(
            return_value=(
                200,
                {
                    "accounts": [
                        {
                            "id": "2035662321",
                            "name": "Брокерский счет",
                            "status": "ACCOUNT_STATUS_OPEN",
                            "accessLevel": "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
                            "type": "ACCOUNT_TYPE_TINKOFF",
                        }
                    ]
                },
                "",
            )
        )
        self.assertTrue(adapter.authenticate())
        self.assertEqual(adapter.account_id, "2035662321")

    def test_hub_subscriber_proxy_adopts_validated_adapter_account_id(self):
        fake_grpc = FakeGrpcClient(
            accounts=[
                {
                    "id": "2035662321",
                    "name": "Брокерский счет",
                    "status": "ACCOUNT_STATUS_OPEN",
                    "accessLevel": "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
                    "type": "ACCOUNT_TYPE_TINKOFF",
                }
            ]
        )
        adapter = self._make_adapter("фьюч", fake_grpc)

        fake_md = MagicMock()
        fake_md.adapter = adapter
        fake_orders_hub = MagicMock()
        captured = {}

        class FakeRegistry:
            enabled = True
            real_cls = object

            def ensure_md_hub(self, fallback_token="", fallback_adapter=None):
                return fake_md

            def orders_hub(self, client, token, account_id, ad):
                captured["account_id"] = account_id
                return fake_orders_hub

        ProxyCls = tbank_hub.make_proxy_class(FakeRegistry())
        prev_client = getattr(tbank_hub.CTX, "client", None)
        try:
            tbank_hub.CTX.client = SimpleNamespace(id="client_1")
            proxy = ProxyCls(
                token="t.test_token_12345",
                account_id="фьюч",
                on_order_state_update=lambda ev: None,
                adapter=adapter,
            )
            proxy.start([{"ticker": "GLDRUBF", "classCode": "SPBFUT"}], time_frame="M30")
            self.assertEqual(proxy.account_id, "2035662321")
            self.assertEqual(captured.get("account_id"), "2035662321")
        finally:
            tbank_hub.CTX.client = prev_client


class TestExplicitAccountIdIsNeverSwitched(TestTinkoffAccountResolution):
    """
    Явно заданный НОМЕР счёта (или UUID песочницы), которого нет у токена, не должен молча подменяться
    другим счётом пользователя (основным, ИИС) — иначе заявки уйдут не на тот счёт. Метки («фьюч») — исправляются.
    """

    ACCOUNTS = [
        {
            "id": "2035662321",
            "name": "Брокерский счет",
            "status": "ACCOUNT_STATUS_OPEN",
            "accessLevel": "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
            "type": "ACCOUNT_TYPE_TINKOFF",
        },
        {
            "id": "2099999999",
            "name": "ИИС",
            "status": "ACCOUNT_STATUS_OPEN",
            "accessLevel": "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
            "type": "ACCOUNT_TYPE_TINKOFF_IIS",
        },
    ]

    def test_unknown_numeric_account_is_kept_and_orders_are_blocked(self):
        fake = FakeGrpcClient(accounts=self.ACCOUNTS)
        adapter = self._make_adapter("2011111111", fake)
        self.assertTrue(adapter.authenticate())
        self.assertEqual(adapter.account_id, "2011111111", "номер счёта не подменяется")
        self.assertTrue(adapter._account_mismatch)

        res = adapter.place_market_order("SBER", tinkoff_adapter_mod.OrderSide.BUY, 1)
        self.assertFalse(res.success)
        self.assertIn("не найден", res.error_message or "")

        rep = adapter.replace_order("ord-1", 1, 100.0, ticker="SBER")
        self.assertFalse(rep.success)
        self.assertIn("не найден", rep.error_message or "")

        self.assertFalse(adapter.cancel_order("ord-1"))
        # Balance/positions/orders skip gRPC calls while mismatch is active (no 50004 spam)
        calls_before = len(fake.calls)
        self.assertIsNone(adapter.get_balance(force_refresh=True))
        self.assertIsNone(adapter.get_positions(force_refresh=True))
        self.assertEqual(adapter.get_active_orders(), [])
        self.assertEqual(len(fake.calls), calls_before)

    def test_sandbox_uuid_account_is_also_never_switched(self):
        fake = FakeGrpcClient(accounts=self.ACCOUNTS)
        sandbox_id = "123e4567-e89b-12d3-a456-426614174000"
        adapter = self._make_adapter(sandbox_id, fake)
        self.assertTrue(adapter.authenticate())
        self.assertEqual(adapter.account_id, sandbox_id)
        self.assertTrue(adapter._account_mismatch)

    def test_runtime_50004_does_not_switch_numeric_account(self):
        fake = FakeGrpcClient(accounts=self.ACCOUNTS, positions_by_account={"2035662321": {"money": [], "blocked": []}})
        adapter = self._make_adapter("2011111111", fake)
        adapter._auth_verified = True
        adapter.get_balance(force_refresh=True)
        self.assertEqual(adapter.account_id, "2011111111")
        self.assertTrue(adapter._account_mismatch)

    def test_label_is_still_auto_corrected(self):
        fake = FakeGrpcClient(accounts=self.ACCOUNTS)
        adapter = self._make_adapter("фьюч", fake)
        self.assertTrue(adapter.authenticate())
        self.assertEqual(adapter.account_id, "2035662321")
        self.assertFalse(adapter._account_mismatch)

    def test_mismatch_clears_automatically_on_recheck_when_account_becomes_available(self):
        fake = FakeGrpcClient(accounts=self.ACCOUNTS)
        adapter = self._make_adapter("2011111111", fake)
        adapter.authenticate()
        self.assertTrue(adapter._account_mismatch)

        # Within throttle interval, authenticate() does not hammer GetAccounts
        calls_after_first = len(fake.calls)
        adapter.authenticate()
        self.assertEqual(len(fake.calls), calls_after_first)
        self.assertTrue(adapter._account_mismatch)

        # Once interval elapses and account appears in GetAccounts, authenticate() self-heals automatically
        fake.accounts = self.ACCOUNTS + [dict(self.ACCOUNTS[0], id="2011111111", name="Новый")]
        adapter._last_mismatch_recheck_ts = 0.0
        self.assertTrue(adapter.authenticate())
        self.assertFalse(adapter._account_mismatch)
        self.assertEqual(adapter.account_id, "2011111111")

    def test_hub_skips_orders_stream_when_account_mismatch(self):
        fake_grpc = FakeGrpcClient(accounts=self.ACCOUNTS)
        adapter = self._make_adapter("2011111111", fake_grpc)
        fake_md = MagicMock()
        fake_md.adapter = adapter
        orders_hub_called = {"called": False}

        class FakeRegistry:
            enabled = True
            real_cls = object

            def ensure_md_hub(self, fallback_token="", fallback_adapter=None):
                return fake_md

            def orders_hub(self, client, token, account_id, ad):
                orders_hub_called["called"] = True
                return MagicMock()

        ProxyCls = tbank_hub.make_proxy_class(FakeRegistry())
        prev_client = getattr(tbank_hub.CTX, "client", None)
        try:
            tbank_hub.CTX.client = SimpleNamespace(id="client_mismatch")
            proxy = ProxyCls(
                token="t.test_token_12345",
                account_id="2011111111",
                on_order_state_update=lambda ev: None,
                adapter=adapter,
            )
            proxy.start([{"ticker": "SBER", "classCode": "TQBR"}], time_frame="M30")
            self.assertFalse(orders_hub_called["called"])
            self.assertIsNone(proxy._orders_hub)
        finally:
            tbank_hub.CTX.client = prev_client


if __name__ == "__main__":
    unittest.main()
