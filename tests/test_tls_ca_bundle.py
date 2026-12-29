# -*- coding: utf-8 -*-
"""
Дополнительный корневой сертификат (НУЦ Минцифры) должен ДОБАВЛЯТЬСЯ к системному набору, а не заменять его.

Проверяет:
1. Без BROKER_CA_BUNDLE подключается только брокер с публичным («системным») сертификатом.
2. С BROKER_CA_BUNDLE (и/или certs/russian_trusted_root_ca.pem) подключаются ОБА:
   и публичный брокер, и брокер с сертификатом Минцифры (через create_broker_ssl_context,
   get_broker_ws_sslopt и http_client.get_shared_ssl_context).
3. Объединённый бандл создаётся в приватном каталоге (0o700) с правами файла 0o600.
4. Проверка сертификата и hostname включены по умолчанию (CERT_REQUIRED, check_hostname=True).
"""
import os
import shutil
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from trading_bot import tls_utils  # noqa: E402
from trading_bot import http_client  # noqa: E402


def _run(cmd):
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


@unittest.skipUnless(shutil.which("openssl"), "нужен openssl")
class TestTlsCaBundle(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix="botik-tls-")
        d = cls.dir
        for n in ("sys", "ru"):
            _run([
                "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                "-keyout", f"{d}/ca_{n}.key", "-out", f"{d}/ca_{n}.pem",
                "-days", "2", "-subj", f"/CN=Test CA {n}",
                "-addext", "basicConstraints=critical,CA:TRUE",
                "-addext", "keyUsage=critical,keyCertSign,cRLSign",
                "-addext", "subjectKeyIdentifier=hash",
            ])
            _run([
                "openssl", "req", "-newkey", "rsa:2048", "-nodes",
                "-keyout", f"{d}/srv_{n}.key", "-out", f"{d}/srv_{n}.csr",
                "-subj", "/CN=localhost",
            ])
            with open(f"{d}/ext.cnf", "w") as f:
                f.write(
                    "subjectAltName=DNS:localhost\n"
                    "keyUsage=critical,digitalSignature,keyEncipherment\n"
                    "extendedKeyUsage=serverAuth\n"
                    "authorityKeyIdentifier=keyid\n"
                )
            _run([
                "openssl", "x509", "-req", "-in", f"{d}/srv_{n}.csr",
                "-CA", f"{d}/ca_{n}.pem", "-CAkey", f"{d}/ca_{n}.key",
                "-CAcreateserial", "-out", f"{d}/srv_{n}.pem", "-days", "2",
                "-extfile", f"{d}/ext.cnf",
            ])

        cls.ports = {}
        cls.sockets = []
        for n in ("sys", "ru"):
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.load_cert_chain(f"{d}/srv_{n}.pem", f"{d}/srv_{n}.key")
            s = socket.socket()
            s.bind(("127.0.0.1", 0))
            s.listen(16)
            cls.ports[n] = s.getsockname()[1]
            cls.sockets.append(s)

            def loop(sock=s, c=ctx):
                while True:
                    try:
                        conn, _ = sock.accept()
                    except OSError:
                        return
                    try:
                        c.wrap_socket(conn, server_side=True).close()
                    except Exception:
                        pass

            threading.Thread(target=loop, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        for s in cls.sockets:
            try:
                s.close()
            except Exception:
                pass
        shutil.rmtree(cls.dir, ignore_errors=True)

    def setUp(self):
        self._cwd = os.getcwd()
        self._work = tempfile.mkdtemp(prefix="botik-tls-work-")
        os.chdir(self._work)
        self._env = {
            k: os.environ.get(k)
            for k in ("SSL_CERT_FILE", "BROKER_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "ALLOW_INSECURE_BROKER_TLS")
        }
        os.environ["SSL_CERT_FILE"] = f"{self.dir}/ca_sys.pem"
        os.environ.pop("REQUESTS_CA_BUNDLE", None)
        os.environ.pop("ALLOW_INSECURE_BROKER_TLS", None)
        tls_utils._COMBINED_CACHE.clear()
        http_client._SHARED_SSL_CONTEXT = None

    def tearDown(self):
        os.chdir(self._cwd)
        shutil.rmtree(self._work, ignore_errors=True)
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        tls_utils._COMBINED_CACHE.clear()
        http_client._SHARED_SSL_CONTEXT = None

    def _connect(self, port, mode):
        if mode == "ws":
            opt = tls_utils.get_broker_ws_sslopt("test")
            ctx = ssl.create_default_context(cafile=opt.get("ca_certs")) if opt.get("ca_certs") else ssl.create_default_context()
        elif mode == "http":
            http_client._SHARED_SSL_CONTEXT = None
            ctx = http_client.get_shared_ssl_context()
        else:
            ctx = tls_utils.create_broker_ssl_context("test")
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=3) as raw:
                with ctx.wrap_socket(raw, server_hostname="localhost"):
                    return True
        except (ssl.SSLError, OSError):
            return False

    def test_without_extra_ca_only_public_brokers(self):
        os.environ.pop("BROKER_CA_BUNDLE", None)
        for mode in ("ctx", "ws", "http"):
            self.assertTrue(self._connect(self.ports["sys"], mode), f"{mode}: публичный брокер должен подключаться")
            self.assertFalse(self._connect(self.ports["ru"], mode), f"{mode}: без доп. УЦ российский брокер отклоняется")

    def test_extra_ca_is_added_not_replacing_system(self):
        os.environ["BROKER_CA_BUNDLE"] = f"{self.dir}/ca_ru.pem"
        for mode in ("ctx", "ws", "http"):
            self.assertTrue(self._connect(self.ports["sys"], mode), f"{mode}: публичный брокер должен подключаться")
            self.assertTrue(self._connect(self.ports["ru"], mode), f"{mode}: брокер с сертификатом Минцифры должен подключаться")

    def test_combined_bundle_stored_in_private_dir_with_0600_perms(self):
        os.environ["BROKER_CA_BUNDLE"] = f"{self.dir}/ca_ru.pem"
        bundle_path = tls_utils.resolve_ca_bundle_path()
        self.assertIsNotNone(bundle_path)
        self.assertTrue(os.path.isfile(bundle_path))
        self.assertIn(os.path.join("state", ".tls-ca"), bundle_path)
        file_mode = stat.S_IMODE(os.stat(bundle_path).st_mode)
        dir_mode = stat.S_IMODE(os.stat(os.path.dirname(bundle_path)).st_mode)
        self.assertEqual(file_mode, 0o600)
        self.assertEqual(dir_mode, 0o700)

    def test_verification_is_enforced(self):
        os.environ.pop("BROKER_CA_BUNDLE", None)
        ctx = tls_utils.create_broker_ssl_context("test")
        self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(ctx.check_hostname)


if __name__ == "__main__":
    unittest.main()
