"""Single inference slot, FIFO finals and cancellable pending partials."""

from __future__ import annotations

import threading
from collections import deque
from contextlib import contextmanager

from service.errors import VelaError


class ASRQueue:
    """Decide priority and reserve the model under the same condition lock."""

    def __init__(self, timeout: float = 30.0):
        self._condition = threading.Condition()
        self._timeout = timeout
        self._pending = deque()
        self._active = False
        self._closed = False
        self._generation = 0

    @property
    def pending_count(self) -> int:
        with self._condition:
            return len(self._pending)

    def close(self) -> None:
        with self._condition:
            self._closed = True
            self._condition.notify_all()

    @contextmanager
    def turn(self, *, partial: bool):
        ticket = object()
        with self._condition:
            if self._closed:
                raise VelaError("model_unavailable", "语音服务已关闭。", 503)
            if not partial:
                # All previous partials expire, while finals keep FIFO order.
                self._generation += 1
                self._condition.notify_all()
            generation = self._generation
            self._pending.append(ticket)

            def ready():
                return (
                    self._closed
                    or (partial and generation != self._generation)
                    or (not self._active and self._pending[0] is ticket)
                )

            try:
                if not self._condition.wait_for(ready, timeout=self._timeout):
                    raise VelaError("asr_busy", "语音识别排队超时，请稍后重试。", 503)
                if self._closed:
                    raise VelaError("model_unavailable", "语音服务已关闭。", 503)
                if partial and generation != self._generation:
                    raise VelaError("partial_superseded", "已有更新的语音片段正在识别。", 409)
                self._active = True
            finally:
                self._pending.remove(ticket)
                self._condition.notify_all()
        try:
            yield
        finally:
            with self._condition:
                self._active = False
                self._condition.notify_all()
