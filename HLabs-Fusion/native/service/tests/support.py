"""Shared test harness: loopback mocks and a managed gateway subprocess."""

from __future__ import annotations

import base64
import http.client
import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Dict, Optional

ROOT = Path(__file__).resolve().parents[2]
SERVICE_DIR = ROOT / "service"
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from service.config import deep_merge


def free_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])
    finally:
        sock.close()


def make_wav(
    seconds: float,
    *,
    rate: int = 16000,
    channels: int = 1,
    sampwidth: int = 2,
) -> bytes:
    frames = max(1, int(round(seconds * rate)))
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as writer:
        writer.setnchannels(channels)
        writer.setsampwidth(sampwidth)
        writer.setframerate(rate)
        if sampwidth == 2:
            writer.writeframes(b"\x00\x00" * frames * channels)
        elif sampwidth == 1:
            writer.writeframes(b"\x80" * frames * channels)
        else:
            writer.writeframes(b"\x00" * sampwidth * frames * channels)
    return buffer.getvalue()


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def make_png(width: int = 320, height: int = 200) -> bytes:
    from PIL import Image

    image = Image.new("RGB", (width, height), (242, 244, 248))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def message_text(message: dict) -> str:
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                parts.append(item["text"])
        return "\n".join(parts)
    return ""


def default_llama_response(payload: dict) -> str:
    messages = payload.get("messages", [])
    system = message_text(messages[0]) if messages and isinstance(messages[0], dict) else ""
    joined = "\n".join(message_text(item) for item in messages if isinstance(item, dict))
    if "屏幕理解" in system:
        return "屏幕上有登录表单和一个登录按钮。"
    if "computer-use agent" in system:
        if "无法定位" in joined or "BAD TARGET" in joined:
            return "I cannot locate a valid target."
        if "双击" in joined:
            return "pyautogui.doubleClick(x=0.7312, y=0.7357)"
        if "右键" in joined:
            return "pyautogui.rightClick(x=0.7312, y=0.7357)"
        if "将鼠标移动" in joined:
            return "pyautogui.moveTo(x=0.4, y=0.5)"
        return "pyautogui.click(x=0.7312, y=0.7357)"
    return "这是本地模型的回答。"


def default_cloud_response(payload: dict) -> str:
    return json.dumps({"spoken": "好的，我来帮你规划。", "actions": []}, ensure_ascii=False)


class _QuietHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def log_error(self, format: str, *args) -> None:  # noqa: A002
        return

    def _send(self, status: int, payload: Any) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        try:
            self.wfile.write(body)
        except OSError:
            pass

    def _read_payload(self) -> Optional[dict]:
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            value = json.loads(raw.decode("utf-8"))
            return value if isinstance(value, dict) else None
        except Exception:
            self._send(400, {"error": "invalid JSON"})
            return None


class MockLlamaState:
    def __init__(self):
        self.lock = threading.Lock()
        self.requests = []
        self.responder: Callable[[dict], Any] = default_llama_response

    def record(self, payload: dict, headers: dict) -> None:
        with self.lock:
            self.requests.append({"payload": payload, "headers": headers})

    def reset(self) -> None:
        with self.lock:
            self.requests.clear()
            self.responder = default_llama_response


class MockLlamaHandler(_QuietHandler):
    def do_GET(self) -> None:  # noqa: N802
        if self.path.split("?", 1)[0] == "/health":
            self._send(200, {"status": "ok"})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        payload = self._read_payload()
        if payload is None:
            return
        state: MockLlamaState = self.server.state
        state.record(payload, {key.lower(): value for key, value in self.headers.items()})
        try:
            result = state.responder(payload)
        except Exception as exc:  # test mock only
            self._send(599, {"error": "mock responder failed: " + type(exc).__name__})
            return
        if isinstance(result, tuple):
            status, body = result
            if isinstance(body, dict):
                self._send(int(status), body)
            else:
                self._send(int(status), {"raw": str(body)})
            return
        self._send(
            200,
            {
                "id": "chatcmpl-test",
                "object": "chat.completion",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": str(result)},
                        "finish_reason": "stop",
                    }
                ],
            },
        )


class MockCloudState:
    def __init__(self):
        self.lock = threading.Lock()
        self.requests = []
        self.responder: Callable[[dict], Any] = default_cloud_response

    def record(self, payload: dict, headers: dict) -> None:
        with self.lock:
            self.requests.append({"payload": payload, "headers": headers})

    def reset(self) -> None:
        with self.lock:
            self.requests.clear()
            self.responder = default_cloud_response


class MockCloudHandler(_QuietHandler):
    def do_POST(self) -> None:  # noqa: N802
        payload = self._read_payload()
        if payload is None:
            return
        state: MockCloudState = self.server.state
        state.record(payload, {key.lower(): value for key, value in self.headers.items()})
        try:
            result = state.responder(payload)
        except Exception as exc:  # test mock only
            self._send(599, {"error": "mock responder failed: " + type(exc).__name__})
            return
        if isinstance(result, tuple):
            status, body = result
            if isinstance(body, dict):
                self._send(int(status), body)
            else:
                self._send(int(status), {"raw": str(body)})
            return
        self._send(
            200,
            {
                "id": "chatcmpl-cloud-test",
                "object": "chat.completion",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": str(result)},
                        "finish_reason": "stop",
                    }
                ],
            },
        )


class MockHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, handler, state):
        self.state = state
        super().__init__(("127.0.0.1", 0), handler)


class MockServer:
    """Run a mock HTTP server on an ephemeral loopback port in a thread."""

    def __init__(self, kind: str):
        if kind == "llama":
            self.state = MockLlamaState()
            self.httpd = MockHTTPServer(MockLlamaHandler, self.state)
        elif kind == "cloud":
            self.state = MockCloudState()
            self.httpd = MockHTTPServer(MockCloudHandler, self.state)
        else:
            raise ValueError(kind)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        host, port = self.httpd.server_address[:2]
        return "http://%s:%s" % (host, port)

    def close(self) -> None:
        try:
            self.httpd.shutdown()
        finally:
            self.httpd.server_close()
            self.thread.join(timeout=3.0)


class GatewayProcess:
    """Launch the real CLI with a temporary merged config and clean it up."""

    def __init__(
        self,
        *,
        config_overrides: Optional[dict] = None,
        mock_llama_url: Optional[str] = None,
        port: Optional[int] = None,
        env: Optional[Dict[str, str]] = None,
        wait_http_timeout: float = 20.0,
        wait_for_ok: bool = False,
        health_timeout: float = 180.0,
    ):
        self.port = int(port or free_port())
        self.tempdir = tempfile.TemporaryDirectory(prefix="vela-gateway-test-")
        self.config_path = Path(self.tempdir.name) / "config.json"
        self.log_path = Path(self.tempdir.name) / "gateway.stderr.log"
        config = {"service": {"host": "127.0.0.1", "port": self.port}}
        if config_overrides:
            config = deep_merge(config, config_overrides)
        self.config = config
        self.config_path.write_text(json.dumps(config, ensure_ascii=False), encoding="utf-8")
        self._log_handle = open(self.log_path, "w", encoding="utf-8")
        command = [
            sys.executable,
            "-u",
            str(SERVICE_DIR / "vela_daemon.py"),
            "--config",
            str(self.config_path),
            "--host",
            "127.0.0.1",
            "--port",
            str(self.port),
        ]
        if mock_llama_url:
            command += ["--mock-llama-url", mock_llama_url]
        child_env = os.environ.copy()
        for key in list(child_env):
            if key.startswith("VELA_GATEWAY_PORT") or key == "VELA_LLAMA_PORT":
                child_env.pop(key, None)
        if env:
            child_env.update(env)
        self.started_at = time.monotonic()
        self.proc = subprocess.Popen(
            command,
            cwd=str(ROOT),
            env=child_env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=self._log_handle,
            start_new_session=True,
        )
        deadline = time.monotonic() + (health_timeout if wait_for_ok else wait_http_timeout)
        last_error = None
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                rc = self.proc.returncode
                early_logs = self.logs()
                self.stop()
                raise RuntimeError(
                    "gateway exited early rc=%s stderr=%s"
                    % (rc, early_logs[-2000:])
                )
            try:
                status, body, _headers = self.request("GET", "/health", timeout=2.0)
                if status == 200:
                    if not wait_for_ok:
                        break
                    if body.get("status") == "ok":
                        break
                last_error = body
            except Exception as exc:
                last_error = type(exc).__name__
            time.sleep(0.1)
        else:
            late_logs = self.logs()
            self.stop()
            raise TimeoutError(
                "gateway did not become ready: %r stderr=%s" % (last_error, late_logs[-2000:])
            )
        self.ready_after_s = time.monotonic() - self.started_at
        self.health_at_ready = body if "body" in locals() else None

    def request(
        self,
        method: str,
        path: str,
        payload: Any = None,
        *,
        raw_body: Optional[bytes] = None,
        headers: Optional[Dict[str, str]] = None,
        timeout: float = 30.0,
    ):
        body: Optional[bytes]
        if raw_body is not None:
            body = raw_body
        elif payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        else:
            body = None
        request_headers = {"Accept": "application/json"}
        if body is not None:
            request_headers["Content-Type"] = "application/json"
            request_headers["Content-Length"] = str(len(body))
        if headers:
            request_headers.update(headers)
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            connection.request(method, path, body=body, headers=request_headers)
            response = connection.getresponse()
            raw = response.read()
            response_headers = {key.lower(): value for key, value in response.getheaders()}
            status = response.status
        finally:
            connection.close()
        try:
            decoded = json.loads(raw.decode("utf-8")) if raw else None
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise RuntimeError(
                "gateway returned non-JSON status=%s body=%r" % (status, raw[:500])
            ) from exc
        return status, decoded, response_headers

    def logs(self) -> str:
        try:
            return self.log_path.read_text(encoding="utf-8")
        except OSError:
            return ""

    def stop(self) -> None:
        proc = self.proc
        if proc is not None:
            if proc.poll() is None:
                try:
                    proc.terminate()
                    proc.wait(timeout=12.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5.0)
            else:
                try:
                    proc.wait(timeout=0.1)
                except subprocess.TimeoutExpired:
                    pass
        try:
            self._log_handle.close()
        except OSError:
            pass
        self.proc = None

    def cleanup(self) -> None:
        self.stop()
        try:
            self.tempdir.cleanup()
        except OSError:
            pass


def socket_is_closed(port: int) -> bool:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(0.3)
    try:
        return sock.connect_ex(("127.0.0.1", port)) != 0
    finally:
        sock.close()
