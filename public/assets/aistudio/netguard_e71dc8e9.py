# Пример: запрет внешних сетевых соединений в тестах. Использование: положить как conftest.py
# (или подключить: PYTHONPATH=<папка> pytest -p netguard). Внешнее соединение -> ConnectionRefusedError,
# список попыток пишется в /tmp/netguard.txt.
import socket, os, collections, pytest
_hits = collections.Counter(); _cur = {"id": "<collect>"}
_orig = socket.socket.connect
def _guard(self, addr):
    host = addr[0] if isinstance(addr, tuple) else str(addr)
    if not str(host).startswith(("127.", "::1", "localhost")) and not str(host).startswith("/"):
        _hits[(_cur["id"], str(host))] += 1
        raise ConnectionRefusedError("netguard: внешнее соединение из теста запрещено")
    return _orig(self, addr)
socket.socket.connect = _guard
_orig_gai = socket.getaddrinfo
def _gai(host, *a, **k):
    if host and not str(host).startswith(("127.", "localhost", "::1")):
        _hits[(_cur["id"], "DNS:" + str(host))] += 1
    return _orig_gai(host, *a, **k)
socket.getaddrinfo = _gai
@pytest.hookimpl(tryfirst=True)
def pytest_runtest_setup(item): _cur["id"] = item.nodeid
def pytest_sessionfinish(session):
    per = collections.Counter()
    for (tid, host), n in _hits.items(): per[(tid.split("::")[0] + "::" + tid.split("::")[1] if "::" in tid else tid, host)] += n
    with open("/tmp/netguard.txt", "w") as f:
        for (t, h), n in sorted(per.items()): f.write(f"{n:5d} {h:30s} {t}\n")
