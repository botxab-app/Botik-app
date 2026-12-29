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


def resolve_ca_bundle_path() -> Optional[str]:
    candidates = [
        os.environ.get("BROKER_CA_BUNDLE", "").strip(),
        os.environ.get("SSL_CERT_FILE", "").strip(),
        os.environ.get("REQUESTS_CA_BUNDLE", "").strip(),
        os.environ.get("GRPC_DEFAULT_SSL_ROOTS_FILE_PATH", "").strip(),
        os.path.join(os.getcwd(), "certs", "russian_trusted_root_ca.pem"),
        "/etc/ssl/certs/ca-certificates.crt",
    ]
    for candidate in candidates:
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

    ca_bundle = resolve_ca_bundle_path()
    ctx = ssl.create_default_context(cafile=ca_bundle) if ca_bundle else ssl.create_default_context()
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
