# -*- coding: utf-8 -*-
"""
trading_bot/http_client.py
Универсальный HTTP-клиент с прозрачным fallback на urllib при отсутствии пакета requests.
Обеспечивает автономную работу роботов и адаптеров в минимальных окружениях (без pip / requests).
"""

import io
import json
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Optional

# Глобальный SSL контекст для предотвращения утечек дескрипторов
_SHARED_SSL_CONTEXT: Optional[ssl.SSLContext] = None

def get_shared_ssl_context() -> ssl.SSLContext:
    global _SHARED_SSL_CONTEXT
    if _SHARED_SSL_CONTEXT is None:
        try:
            try:
                from .tls_utils import create_broker_ssl_context
            except ImportError:
                from tls_utils import create_broker_ssl_context
            _SHARED_SSL_CONTEXT = create_broker_ssl_context("http_client")
        except Exception:
            _SHARED_SSL_CONTEXT = ssl.create_default_context()
    return _SHARED_SSL_CONTEXT

try:
    import requests
    from requests.adapters import HTTPAdapter
    HAS_REAL_REQUESTS = True
except ImportError:
    HAS_REAL_REQUESTS = False

    class MockResponse:
        def __init__(self, status_code: int, content: bytes):
            self.status_code = status_code
            self._content = content
            self.text = content.decode('utf-8', errors='replace') if isinstance(content, (bytes, bytearray)) else str(content)

        def json(self) -> Any:
            return json.loads(self.text)

        @property
        def content(self) -> bytes:
            return self._content if isinstance(self._content, bytes) else self._content.encode('utf-8', errors='replace')

    class HTTPAdapter:
        def __init__(self, *args: Any, **kwargs: Any):
            pass

    class UrllibRequestsShim:
        def __init__(self):
            self.headers: Dict[str, str] = {}

        def mount(self, prefix: str, adapter: Any) -> None:
            pass

        def get(self, url: str, headers: Optional[Dict[str, str]] = None, params: Optional[Dict[str, Any]] = None, timeout: float = 10) -> MockResponse:
            return self._request('GET', url, headers=headers, params=params, timeout=timeout)

        def post(self, url: str, json: Optional[Any] = None, data: Optional[Any] = None, headers: Optional[Dict[str, str]] = None, params: Optional[Dict[str, Any]] = None, timeout: float = 10) -> MockResponse:
            return self._request('POST', url, data=data, json_body=json, headers=headers, params=params, timeout=timeout)

        def delete(self, url: str, headers: Optional[Dict[str, str]] = None, timeout: float = 10) -> MockResponse:
            return self._request('DELETE', url, headers=headers, timeout=timeout)

        def request(self, method: str, url: str, data: Optional[Any] = None, json: Optional[Any] = None, headers: Optional[Dict[str, str]] = None, params: Optional[Dict[str, Any]] = None, timeout: float = 10) -> MockResponse:
            return self._request(method, url, data=data, json_body=json, headers=headers, params=params, timeout=timeout)

        def _request(self, method: str, url: str, data: Optional[Any] = None, json_body: Optional[Any] = None, headers: Optional[Dict[str, str]] = None, params: Optional[Dict[str, Any]] = None, timeout: float = 10) -> MockResponse:
            req_headers = dict(self.headers)
            if headers:
                req_headers.update(headers)
            if params:
                query_string = urllib.parse.urlencode(params)
                url = f"{url}?{query_string}" if '?' not in url else f"{url}&{query_string}"

            body: Optional[bytes] = None
            if json_body is not None:
                body = json.dumps(json_body).encode('utf-8')
                req_headers['Content-Type'] = 'application/json'
            elif data is not None:
                if isinstance(data, dict):
                    body = urllib.parse.urlencode(data).encode('utf-8')
                    req_headers['Content-Type'] = 'application/x-www-form-urlencoded'
                elif isinstance(data, str):
                    body = data.encode('utf-8')
                elif isinstance(data, (bytes, bytearray)):
                    body = bytes(data)

            req = urllib.request.Request(url, data=body, headers=req_headers, method=method)
            ssl_ctx = get_shared_ssl_context()
            try:
                with urllib.request.urlopen(req, timeout=timeout, context=ssl_ctx) as resp:
                    resp_data = resp.read()
                    return MockResponse(resp.status, resp_data)
            except urllib.error.HTTPError as e:
                resp_data = e.read()
                return MockResponse(e.code, resp_data)
            except Exception as e:
                raise e

    class RequestsModuleShim:
        Session = UrllibRequestsShim
        Response = MockResponse

        @staticmethod
        def get(url: str, **kwargs: Any) -> MockResponse:
            return UrllibRequestsShim().get(url, **kwargs)

        @staticmethod
        def post(url: str, **kwargs: Any) -> MockResponse:
            return UrllibRequestsShim().post(url, **kwargs)

        @staticmethod
        def delete(url: str, **kwargs: Any) -> MockResponse:
            return UrllibRequestsShim().delete(url, **kwargs)

    requests = RequestsModuleShim()

__all__ = ['requests', 'HTTPAdapter', 'HAS_REAL_REQUESTS', 'get_shared_ssl_context']
