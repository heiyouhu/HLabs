"""Lifecycle management for the local llama-server subprocess."""

from __future__ import annotations

import logging
import os
import signal
import subprocess
import threading
import time
from typing import Optional

from service.config import DESKFORGE_MODEL_NAME
from service.llama_client import LlamaClient


class LlamaSupervisor:
    """Supervise one llama-server child, with bounded restarts and clean shutdown."""

    def __init__(self, config: dict, *, mock_url: Optional[str] = None, logger=None):
        self.config = config
        self.llama_cfg = config["llama"]
        self.models = config["models"]
        self.mock_url = mock_url
        self._logger = logger or logging.getLogger("vela.gateway")
        self._state_lock = threading.RLock()
        self._state = "ready" if mock_url else "starting"
        self._error: Optional[str] = None
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._proc: Optional[subprocess.Popen] = None
        self._max_restarts = int(self.llama_cfg.get("max_restarts", 2))
        self._restart_delay = float(self.llama_cfg.get("restart_delay_sec", 1.0))
        self._poll_interval = float(self.llama_cfg.get("health_poll_interval_sec", 0.25))
        self._client = LlamaClient(
            "http://%s:%s" % (self.llama_cfg["host"], self.llama_cfg["port"]),
            model=self.llama_cfg["alias"],
            timeout=3.0,
            logger=self._logger,
        )
        self._command = self._build_command()

    def _build_command(self) -> list:
        return [
            self.llama_cfg["command"],
            "-m",
            self.models["deskforge_model"],
            "--mmproj",
            self.models["deskforge_mmproj"],
            "-ngl",
            str(self.llama_cfg["gpu_layers"]),
            "-c",
            str(self.llama_cfg["ctx_size"]),
            "--jinja",
            "--temp",
            "0",
            "--reasoning",
            "off",
            "--host",
            "127.0.0.1",
            "--port",
            str(self.llama_cfg["port"]),
            "--alias",
            self.llama_cfg["alias"],
            "--no-webui",
        ]

    def _missing_prerequisite(self) -> Optional[str]:
        command = self.llama_cfg["command"]
        if not os.path.isfile(command) or not os.access(command, os.X_OK):
            return "找不到可执行的 llama-server"
        if not os.path.isfile(self.models["deskforge_model"]):
            return "DeskForge 模型文件不存在"
        if not os.path.isfile(self.models["deskforge_mmproj"]):
            return "DeskForge mmproj 文件不存在"
        return None

    def _set_state(self, state: str, error: Optional[str] = None) -> None:
        with self._state_lock:
            self._state = state
            self._error = error

    def status(self) -> dict:
        with self._state_lock:
            result = {"state": self._state, "model": DESKFORGE_MODEL_NAME}
            if self._error:
                result["error"] = self._error
            return result

    def start(self) -> None:
        if self.mock_url:
            self._set_state("ready")
            self._log("info", "llama_mock_configured")
            return
        with self._state_lock:
            if self._thread is not None and self._thread.is_alive():
                return
            if self.mock_url:
                return
            reason = self._missing_prerequisite()
            if reason is not None:
                self._state = "unavailable"
                self._error = reason
                self._log("warning", "llama_unavailable reason=missing_prerequisite")
                return
            self._state = "starting"
            self._error = None
            self._thread = threading.Thread(
                target=self._run, name="llama-supervisor", daemon=True
            )
            self._thread.start()

    def _run(self) -> None:
        restarts = 0
        while not self._stop.is_set():
            reason = self._missing_prerequisite()
            if reason is not None:
                self._set_state("unavailable", reason)
                self._log("warning", "llama_unavailable reason=missing_prerequisite")
                return
            self._set_state("starting")
            try:
                proc = subprocess.Popen(
                    self._command,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                    close_fds=True,
                )
            except OSError as exc:
                self._set_state("error", "无法启动 llama-server（%s）" % type(exc).__name__)
                self._log(
                    "warning",
                    "llama_spawn_failed error_type=%s errno=%s"
                    % (type(exc).__name__, getattr(exc, "errno", None)),
                )
                return
            with self._state_lock:
                self._proc = proc
            self._log("info", "llama_started pid=%s" % proc.pid)
            started = time.monotonic()
            if self._wait_until_ready(proc):
                self._set_state("ready")
                self._log(
                    "info",
                    "llama_ready pid=%s startup_s=%.2f" % (proc.pid, time.monotonic() - started),
                )
                while not self._stop.is_set() and proc.poll() is None:
                    self._stop.wait(0.25)
                if self._stop.is_set():
                    self._terminate(proc)
                    self._clear_proc(proc)
                    return
                exit_code = proc.poll()
                self._clear_proc(proc)
                self._log("warning", "llama_exited pid=%s exit_code=%s" % (proc.pid, exit_code))
                restarts += 1
                if restarts > self._max_restarts:
                    self._set_state("error", "llama-server 意外退出，重启次数已用尽")
                    self._log("error", "llama_restart_limit_reached restarts=%s" % restarts)
                    return
                self._set_state("error", "llama-server 意外退出，正在重启")
                if self._stop.wait(self._restart_delay):
                    return
                continue

            # Startup failed: process exited or health-poll timed out.
            if self._stop.is_set():
                self._terminate(proc)
                self._clear_proc(proc)
                return
            exit_code = proc.poll()
            self._terminate(proc)
            self._clear_proc(proc)
            restarts += 1
            detail = "exit=%s" % exit_code if exit_code is not None else "startup_timeout"
            self._log(
                "warning",
                "llama_start_failed pid=%s reason=%s restarts=%s" % (proc.pid, detail, restarts),
            )
            if restarts > self._max_restarts:
                self._set_state("error", "llama-server 启动失败，重启次数已用尽")
                return
            self._set_state("error", "llama-server 启动失败，正在重试")
            if self._stop.wait(self._restart_delay):
                return

    def _wait_until_ready(self, proc: subprocess.Popen) -> bool:
        deadline = time.monotonic() + float(self.llama_cfg["startup_timeout_sec"])
        while not self._stop.is_set():
            if proc.poll() is not None:
                return False
            if self._client.healthy(timeout=1.0):
                return proc.poll() is None
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            self._stop.wait(min(self._poll_interval, remaining))
        return False

    def _clear_proc(self, proc: subprocess.Popen) -> None:
        with self._state_lock:
            if self._proc is proc:
                self._proc = None

    def _terminate(self, proc: subprocess.Popen) -> None:
        if proc.poll() is not None:
            return
        try:
            if hasattr(os, "killpg") and os.getpgid(proc.pid) == proc.pid:
                os.killpg(proc.pid, signal.SIGTERM)
            else:
                proc.terminate()
        except (ProcessLookupError, OSError):
            try:
                proc.terminate()
            except OSError:
                pass
        try:
            proc.wait(timeout=8.0)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
            except OSError:
                pass
            try:
                proc.wait(timeout=3.0)
            except subprocess.TimeoutExpired:
                pass

    def close(self) -> None:
        self._stop.set()
        with self._state_lock:
            proc = self._proc
            thread = self._thread
        if proc is not None and proc.poll() is None:
            self._terminate(proc)
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=12.0)
        with self._state_lock:
            proc = self._proc
        if proc is not None and proc.poll() is None:
            self._terminate(proc)
        if proc is not None:
            self._clear_proc(proc)

    def _log(self, level: str, message: str) -> None:
        getattr(self._logger, level)(message)
