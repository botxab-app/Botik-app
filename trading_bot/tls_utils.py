"""
Centralized TLS verification helpers for all broker WebSocket and HTTPS connections.

Security standard (FinTech):
- Always enforce certificate verification (ssl.CERT_REQUIRED) and hostname checking (TLS 1.2+)
  by default. Never silently downgrade to CERT_NONE on verification failure.
- Support custom CA bundles (including Russian Ministry of Digital Development / НУЦ Минцифры)
  via BROKER_CA_BUNDLE, SSL_CERT_FILE, REQUESTS_CA_BUNDLE, GRPC_DEFAULT_SSL_ROOTS_FILE_PATH,
  project-local certs/russian_trusted_root_ca.pem, or system /etc/ssl/certs/ca-certificates.crt.
- Insecure TLS bypass requires explicit opt-in via ALLOW_INSECURE_BROKER_TLS=true.
"""

import logging
import os
import ssl
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)

_INSECURE_WARNED = False


def is_insecure_tls_allowed() -> bool:
    return os.environ.get("ALLOW_INSECURE_BROKER_TLS", "").strip().lower() in ("1", "true", "yes")


def _system_ca_bundle() -> Optional[str]:
    """Полный набор доверенных корневых сертификатов (системный или certifi)."""
    for candidate in (
        os.environ.get("SSL_CERT_FILE", "").strip(),
        os.environ.get("REQUESTS_CA_BUNDLE", "").strip(),
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/pki/tls/certs/ca-bundle.crt",
    ):
        if candidate and os.path.isfile(candidate):
            return candidate
    try:
        import certifi  # type: ignore

        ca_file = certifi.where()
        if ca_file and os.path.isfile(ca_file):
            return ca_file
    except Exception:
        pass
    return None


def _extra_ca_files() -> list:
    """
    ДОПОЛНИТЕЛЬНЫЕ корневые сертификаты (например, НУЦ Минцифры). Они добавляются к системному набору,
    а не заменяют его: раньше первый найденный файл (BROKER_CA_BUNDLE или certs/russian_trusted_root_ca.pem)
    использовался ВМЕСТО системного набора, и брокеры с обычными публичными сертификатами переставали
    подключаться.
    """
    out = []
    raw = os.environ.get("BROKER_CA_BUNDLE", "").strip()
    for part in [x.strip() for x in raw.split(os.pathsep) if x.strip()] if raw else []:
        if os.path.isfile(part):
            if part not in out:
                out.append(part)
        else:
            logger.warning("[TLS] BROKER_CA_BUNDLE: файл не найден: %s", part)
    certs_dir = os.path.join(os.getcwd(), "certs")
    for name in ("russian_trusted_root_ca.pem", "russian_trusted_sub_ca.pem"):
        path = os.path.join(certs_dir, name)
        if os.path.isfile(path) and path not in out:
            out.append(path)
    return out


_COMBINED_CACHE: Dict[str, str] = {}


def _resolve_private_ca_cache_dir() -> str:
    """
    Возвращает приватный каталог (0o700) для объединённого CA-бандла.
    Предпочитаем state/.tls-ca внутри рабочего каталога приложения, чтобы не полагаться
    на предсказуемое имя в общем /tmp. При невозможности записи — UID-изолированный каталог в tempdir.
    """
    import tempfile

    state_ca_dir = os.path.join(os.getcwd(), "state", ".tls-ca")
    try:
        os.makedirs(state_ca_dir, mode=0o700, exist_ok=True)
        try:
            os.chmod(state_ca_dir, 0o700)
        except OSError:
            pass
        if os.access(state_ca_dir, os.W_OK):
            return state_ca_dir
    except OSError:
        pass

    uid_suffix = str(os.getuid()) if hasattr(os, "getuid") else "user"
    fallback_dir = os.path.join(tempfile.gettempdir(), f"botik-ca-{uid_suffix}")
    os.makedirs(fallback_dir, mode=0o700, exist_ok=True)
    if hasattr(os, "getuid"):
        st = os.lstat(fallback_dir)
        if st.st_uid != os.getuid() or os.path.islink(fallback_dir):
            fallback_dir = tempfile.mkdtemp(prefix=f"botik-ca-{uid_suffix}-")
    try:
        os.chmod(fallback_dir, 0o700)
    except OSError:
        pass
    return fallback_dir


def resolve_ca_bundle_path() -> Optional[str]:
    """
    Путь к единому файлу сертификатов (системный набор + дополнительные) для клиентов,
    принимающих один CA-файл (websocket-client, gRPC). Без дополнительных — системный набор.
    """
    system = _system_ca_bundle()
    extras = _extra_ca_files()
    if not extras:
        return system
    parts = ([system] if system else []) + extras
    key = "|".join(f"{p}:{os.path.getmtime(p)}" for p in parts)
    cached = _COMBINED_CACHE.get(key)
    if cached and os.path.isfile(cached):
        return cached
    try:
        import hashlib

        blob = b""
        for p in parts:
            with open(p, "rb") as f:
                data = f.read()
            blob += data if data.endswith(b"\n") else data + b"\n"
        digest = hashlib.sha256(blob).hexdigest()[:16]
        target_dir = _resolve_private_ca_cache_dir()
        target = os.path.join(target_dir, f"combined-{digest}.pem")
        if not os.path.isfile(target):
            tmp = target + f".{os.getpid()}.tmp"
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(blob)
            except Exception:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
            os.replace(tmp, target)
            try:
                os.chmod(target, 0o600)
            except OSError:
                pass
        _COMBINED_CACHE[key] = target
        return target
    except Exception as e:
        logger.error("[TLS] не удалось собрать общий набор сертификатов: %s", e)
        return system


def create_broker_ssl_context(broker_name: str = "broker") -> ssl.SSLContext:
    """
    Create a verified TLS 1.2+ SSLContext for broker connections.
    Only disables verification when ALLOW_INSECURE_BROKER_TLS=true is explicitly set.
    """
    global _INSECURE_WARNED
    if is_insecure_tls_allowed():
        if not _INSECURE_WARNED:
            _INSECURE_WARNED = True
            logger.warning(
                "[TLS SECURITY WARNING] ALLOW_INSECURE_BROKER_TLS=true is enabled for %s. "
                "TLS certificate verification is DISABLED; do NOT use this in production.",
                broker_name,
            )
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        return ctx

    system = _system_ca_bundle()
    ctx = ssl.create_default_context(cafile=system) if system else ssl.create_default_context()
    for extra in _extra_ca_files():
        try:
            ctx.load_verify_locations(cafile=extra)
        except Exception as e:
            logger.error("[TLS] не удалось загрузить дополнительный сертификат %s: %s", extra, e)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    return ctx


def get_broker_ws_sslopt(broker_name: str = "broker") -> Dict[str, Any]:
    """
    Return sslopt dictionary compatible with websocket-client (websocket.WebSocket(sslopt=...)).
    """
    if is_insecure_tls_allowed():
        # Log warning once through create_broker_ssl_context
        create_broker_ssl_context(broker_name)
        return {"cert_reqs": ssl.CERT_NONE, "check_hostname": False}

    sslopt: Dict[str, Any] = {
        "cert_reqs": ssl.CERT_REQUIRED,
        "check_hostname": True,
    }
    ca_bundle = resolve_ca_bundle_path()
    if ca_bundle:
        sslopt["ca_certs"] = ca_bundle
    return sslopt
