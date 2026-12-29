"""Loopback JSON transport for the Vela gateway."""

from __future__ import annotations

import json
import socket
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Optional, Tuple

from service.errors import VelaError
from service.gateway import GatewayService


def json_error(code: str, message: str) -> dict:
    return {"error": {"code": code, "message": message}}


class VelaHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64

    def __init__(self, server_address: Tuple[str, int], service: GatewayService, logger=None):
        self.service = service
        self.logger = logger
        super().__init__(server_address, VelaRequestHandler)


_ROUTE_TO_OP = {
    "/v1/asr": "asr",
    "/v1/plan": "plan",
    "/v1/quick-chat": "quick_chat",
    "/v1/ground": "ground",
    "/v1/analyze": "analyze",
}


if __import__("os").getenv("HLABS_FUSION") == "1":
    _ROUTE_TO_OP.update({"/v1/listen": "listen", "/v1/brief": "brief"})


def _reject_json_constant(value: str):
    raise ValueError("non-finite JSON number: " + value)


class VelaRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "VelaGateway/1.0"
    sys_version = ""

    def setup(self) -> None:
        super().setup()
        try:
            self.connection.settimeout(60.0)
        except OSError:
            pass

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        # Suppress default access logs: paths/bodies must not leak content.
        return

    def log_error(self, format: str, *args) -> None:  # noqa: A002
        return

    def _request_path(self) -> str:
        return self.path.split("?", 1)[0]

    def _send_json(self, status: int, payload: dict, request_id: Optional[str] = None) -> None:
        try:
            body = json.dumps(
                payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False
            ).encode("utf-8")
        except (TypeError, ValueError):
            status = 500
            body = json.dumps(
                json_error("internal_error", "网关内部错误，请稍后重试。"),
                ensure_ascii=False,
                separators=(",", ":"),
            ).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if request_id:
            self.send_header("X-Request-ID", request_id)
        close_after = self._should_close_connection(status)
        if close_after:
            self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = close_after
        try:
            self.wfile.write(body)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def _should_close_connection(self, status: int) -> bool:
        """Keep healthy 2xx responses reusable on HTTP/1.1; close error/odd cases.

        Early-rejected requests (413, 411, unsupported methods) may still have
        unread bodies on the socket, which would corrupt the next pipelined
        request if reused. Callers must send ``Connection: close`` on those.
        """
        try:
            if int(status) != 200:
                return True
        except (TypeError, ValueError):
            return True
        if self.protocol_version != "HTTP/1.1":
            return True
        connection = (self.headers.get("Connection") or "").lower()
        return "close" in connection

    def _method_not_allowed(self, allow: str, request_id: str) -> None:
        self._send_json(
            405,
            json_error("method_not_allowed", "该端点不支持此 HTTP 方法"),
            request_id,
        )

    def do_GET(self) -> None:  # noqa: N802
        request_id = str(uuid.uuid4())
        try:
            path = self._request_path()
            if path == "/health":
                self._send_json(200, self.server.service.health(), request_id)
            elif path == "/metrics":
                self._send_json(200, self.server.service.metrics_snapshot(), request_id)
            elif path == "/v1/self-test":
                self._send_json(200, self.server.service.self_test(), request_id)
            elif path in _ROUTE_TO_OP:
                self._method_not_allowed("POST", request_id)
            elif path == "/v1/shutdown":
                self._send_json(
                    404,
                    json_error("not_found", "未找到该端点（不提供远程关闭接口）"),
                    request_id,
                )
            else:
                self._send_json(404, json_error("not_found", "未找到该端点"), request_id)
        except Exception:
            self._send_json(
                500, json_error("internal_error", "网关内部错误，请稍后重试。"), request_id
            )

    def do_HEAD(self) -> None:  # noqa: N802
        request_id = str(uuid.uuid4())
        # HEAD must not carry a response body; still answer with JSON metadata.
        try:
            self.send_response(405)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", "0")
            self.send_header("X-Request-ID", request_id)
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
        # HEAD has no body; close is explicit and safe.
        except OSError:
            pass

    def do_POST(self) -> None:  # noqa: N802
        request_id = str(uuid.uuid4())
        path = self._request_path()
        service: GatewayService = self.server.service
        if path in ("/health", "/metrics"):
            self._method_not_allowed("GET", request_id)
            return
        op = _ROUTE_TO_OP.get(path)
        if op is None:
            self._send_json(404, json_error("not_found", "未找到该端点"), request_id)
            return
        read_started = time.perf_counter()
        try:
            payload = self._read_json_body()
        except VelaError as exc:
            elapsed = (time.perf_counter() - read_started) * 1000.0
            service.metrics.record_error(elapsed, exc.code)
            service.logger.warning(
                "request_id=%s op=%s status=%d error_code=%s latency_ms=%.2f",
                request_id,
                op,
                exc.status,
                exc.code,
                elapsed,
            )
            self._send_json(exc.status, json_error(exc.code, exc.message), request_id)
            return
        except Exception as exc:
            elapsed = (time.perf_counter() - read_started) * 1000.0
            service.metrics.record_error(elapsed, "invalid_request")
            service.logger.warning(
                "request_id=%s op=%s status=400 error_code=invalid_request exception_type=%s latency_ms=%.2f",
                request_id,
                op,
                type(exc).__name__,
                elapsed,
            )
            self._send_json(
                400, json_error("invalid_request", "无法读取请求体"), request_id
            )
            return
        try:
            result = service.handle_api(op, request_id, payload)
        except VelaError as exc:
            self._send_json(exc.status, json_error(exc.code, exc.message), request_id)
            return
        except Exception:
            self._send_json(
                500, json_error("internal_error", "网关内部错误，请稍后重试。"), request_id
            )
            return
        self._send_json(200, result, request_id)

    def _read_json_body(self) -> dict:
        service: GatewayService = self.server.service
        limit = int(service.config["limits"]["max_body_bytes"])
        transfer_encoding = self.headers.get("Transfer-Encoding")
        if transfer_encoding and transfer_encoding.strip().lower() != "identity":
            raise VelaError(
                "unsupported_transfer_encoding",
                "不支持分块请求体，请提供 Content-Length",
                411,
            )
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            raise VelaError("length_required", "缺少 Content-Length", 411)
        try:
            length = int(raw_length)
        except (TypeError, ValueError):
            raise VelaError("invalid_content_length", "Content-Length 无效", 400) from None
        if length < 0:
            raise VelaError("invalid_content_length", "Content-Length 无效", 400)
        if length > limit:
            raise VelaError(
                "payload_too_large", f"请求体超过 {limit} 字节上限", 413
            )
        if length == 0:
            raise VelaError("invalid_json", "请求体为空", 400)
        try:
            raw = self.rfile.read(length)
        except (socket.timeout, TimeoutError):
            raise VelaError("request_timeout", "读取请求体超时", 408) from None
        except OSError:
            raise VelaError("invalid_request", "读取请求体失败", 400) from None
        if not isinstance(raw, (bytes, bytearray)) or len(raw) != length:
            raise VelaError("invalid_request", "请求体不完整", 400)
        try:
            text = bytes(raw).decode("utf-8")
        except UnicodeDecodeError:
            raise VelaError("invalid_json", "请求体不是有效 UTF-8", 400) from None
        try:
            value = json.loads(text, parse_constant=_reject_json_constant)
        except (json.JSONDecodeError, ValueError):
            raise VelaError("invalid_json", "请求体不是有效 JSON", 400) from None
        if not isinstance(value, dict):
            raise VelaError("invalid_request", "请求 JSON 顶层必须是对象", 400)
        return value

    def _unsupported_method(self) -> None:
        request_id = str(uuid.uuid4())
        self._send_json(
            405, json_error("method_not_allowed", "不支持此 HTTP 方法"), request_id
        )

    do_PUT = _unsupported_method
    do_DELETE = _unsupported_method
    do_PATCH = _unsupported_method
    do_OPTIONS = _unsupported_method
