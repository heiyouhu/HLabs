"""Small, dependency-free HTTP helpers for loopback and cloud JSON calls."""

from __future__ import annotations

import http.client
import ipaddress
import json
import ssl
import threading
from typing import Any, Dict, Mapping, Optional, Tuple
from urllib.parse import urlsplit


class ResponseTooLarge(Exception):
    pass


class _LoopbackConnectionPool:
    """Shared idle limit across all local ports, including temporary servers."""

    def __init__(self, max_idle: int = 4):
        self._lock = threading.Lock()
        self._max_idle = max_idle
        self._idle: list[tuple[Tuple[str, int], http.client.HTTPConnection]] = []

    def _take(self, key: Tuple[str, int], timeout: float) -> Optional[http.client.HTTPConnection]:
        with self._lock:
            for i in range(len(self._idle) - 1, -1, -1):
                if self._idle[i][0] == key:
                    _, conn = self._idle.pop(i)
                    break
            else:
                return None
        conn.timeout = timeout
        if conn.sock is not None:
            try:
                conn.sock.settimeout(timeout)
            except OSError:
                conn.close()
                return None
        return conn

    def _give(self, key: Tuple[str, int], conn: http.client.HTTPConnection) -> None:
        with self._lock:
            self._idle.append((key, conn))
            if len(self._idle) <= self._max_idle:
                return
            _, oldest = self._idle.pop(0)
        oldest.close()


_LOOPBACK_POOL = _LoopbackConnectionPool()


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def validate_http_url(url: object) -> str:
    """Return a stripped http(s) URL or raise ValueError.

    Credentials in the URL (userinfo), whitespace/control characters, missing
    hosts, and non-http(s) schemes are rejected. No DNS lookup is performed.
    """

    if not isinstance(url, str):
        raise ValueError("URL 必须是字符串")
    raw = url.strip()
    if not raw:
        raise ValueError("URL 不能为空")
    if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw):
        raise ValueError("URL 包含空白或控制字符")
    try:
        parts = urlsplit(raw)
        hostname = parts.hostname
        port = parts.port
    except ValueError as exc:
        raise ValueError("URL 格式无效") from exc
    if parts.scheme.lower() not in ("http", "https"):
        raise ValueError("URL 只允许 http 或 https")
    if not hostname or not parts.netloc:
        raise ValueError("URL 缺少主机名")
    if parts.username is not None or parts.password is not None:
        raise ValueError("URL 不允许包含用户名或密码")
    if port is not None and not (1 <= port <= 65535):
        raise ValueError("URL 端口无效")
    return raw


def _split_url(url: str) -> Tuple[str, str, int, str]:
    raw = validate_http_url(url)
    parts = urlsplit(raw)
    scheme = parts.scheme.lower()
    host = parts.hostname or ""
    port = parts.port or (443 if scheme == "https" else 80)
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    return scheme, host, port, path


def post_json(
    url: str,
    payload: Any,
    *,
    headers: Optional[Mapping[str, str]] = None,
    timeout: float = 30.0,
    max_response_bytes: int = 4 * 1024 * 1024,
) -> Tuple[int, bytes]:
    """POST a JSON document. Redirects are never followed.

    Raises ResponseTooLarge if the response exceeds ``max_response_bytes``.
    Transport errors (OSError, http.client.HTTPException) propagate to callers.
    """

    scheme, host, port, path = _split_url(url)
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    request_headers: Dict[str, str] = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "vela-gateway/1.0",
    }
    if headers:
        request_headers.update(headers)
    use_pool = scheme == "http" and _is_loopback(host)
    key = (host, port)
    connection = _LOOPBACK_POOL._take(key, timeout) if use_pool else None
    # Retry only a stale reused socket, never a failed fresh POST.
    reused = connection is not None
    while True:
        if connection is None:
            if scheme == "https":
                connection = http.client.HTTPSConnection(
                    host, port, timeout=timeout, context=ssl.create_default_context()
                )
            else:
                connection = http.client.HTTPConnection(host, port, timeout=timeout)
        reusable = False
        try:
            connection.request("POST", path, body=body, headers=request_headers)
            response = connection.getresponse()
            data = response.read(max_response_bytes + 1)
            if len(data) > max_response_bytes:
                raise ResponseTooLarge("response exceeds limit")
            if response.length:
                raise http.client.IncompleteRead(data, response.length)
            reusable = use_pool and not response.will_close
            return response.status, data
        except (http.client.RemoteDisconnected, ConnectionResetError, BrokenPipeError):
            if not reused:
                raise
            reused = False
        finally:
            if reusable:
                _LOOPBACK_POOL._give(key, connection)
            else:
                connection.close()
        connection = None


def get_status(url: str, *, timeout: float = 1.5, max_response_bytes: int = 65536) -> int:
    """GET a URL and return its HTTP status. The body is discarded."""

    scheme, host, port, path = _split_url(url)
    if scheme == "https":
        connection: http.client.HTTPConnection = http.client.HTTPSConnection(
            host, port, timeout=timeout, context=ssl.create_default_context()
        )
    else:
        connection = http.client.HTTPConnection(host, port, timeout=timeout)
    try:
        connection.request("GET", path, headers={"Accept": "application/json"})
        response = connection.getresponse()
        response.read(max_response_bytes)
        return response.status
    finally:
        connection.close()
