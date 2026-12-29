"""Thread-safe in-process metrics without prompts, screenshots or secrets."""

from __future__ import annotations

import math
import threading
import time
from collections import deque
from typing import Deque, Dict, List, Optional


def _percentile(sorted_values: List[float], q: float) -> Optional[float]:
    if not sorted_values:
        return None
    index = max(0, min(len(sorted_values) - 1, int(math.ceil(q / 100.0 * len(sorted_values))) - 1))
    return round(sorted_values[index], 3)


def _latency_summary(samples: List[float]) -> Dict[str, Optional[float]]:
    if not samples:
        return {
            "min": None,
            "avg": None,
            "p50": None,
            "p95": None,
            "p99": None,
            "max": None,
        }
    ordered = sorted(samples)
    return {
        "min": round(ordered[0], 3),
        "avg": round(sum(ordered) / len(ordered), 3),
        "p50": _percentile(ordered, 50),
        "p95": _percentile(ordered, 95),
        "p99": _percentile(ordered, 99),
        "max": round(ordered[-1], 3),
    }


class Metrics:
    """Fixed-window latency samples plus monotonic counters for this process."""

    CHANNELS = ("asr", "ground", "chat", "cloud", "plan", "analyze", "quick_chat")

    def __init__(self, max_samples: int = 2048):
        self._lock = threading.Lock()
        self._started = time.monotonic()
        self._max_samples = max(16, int(max_samples))
        self._samples: Dict[str, Deque[float]] = {
            channel: deque(maxlen=self._max_samples) for channel in self.CHANNELS
        }
        self._counts: Dict[str, int] = {channel: 0 for channel in self.CHANNELS}
        self._channel_errors: Dict[str, int] = {channel: 0 for channel in self.CHANNELS}
        self._error_samples: Deque[float] = deque(maxlen=self._max_samples)
        self._error_count = 0
        self._error_codes: Dict[str, int] = {}
        self._requests_total = 0
        self._requests_by_route: Dict[str, int] = {}

    def record(
        self,
        channel: str,
        latency_ms: float,
        *,
        error: bool = False,
        code: Optional[str] = None,
    ) -> None:
        if channel not in self._counts:
            channel = "plan"
        value = max(0.0, float(latency_ms))
        with self._lock:
            self._counts[channel] += 1
            self._samples[channel].append(value)
            if error:
                self._channel_errors[channel] += 1

    def record_error(self, latency_ms: float, code: str) -> None:
        """Record one failed API request (category only, never the message)."""

        safe_code = str(code) if code else "error"
        with self._lock:
            self._error_count += 1
            self._error_samples.append(max(0.0, float(latency_ms)))
            self._error_codes[safe_code] = self._error_codes.get(safe_code, 0) + 1

    def record_request(self, route: str) -> None:
        safe_route = str(route) if route in ("rules", "deskforge", "cloud", "fallback") else "other"
        with self._lock:
            self._requests_total += 1
            self._requests_by_route[safe_route] = self._requests_by_route.get(safe_route, 0) + 1

    def snapshot(self) -> dict:
        with self._lock:
            channels = {}
            for channel in self.CHANNELS:
                channels[channel] = {
                    "count": self._counts[channel],
                    "errors": self._channel_errors[channel],
                    "latency_ms": _latency_summary(list(self._samples[channel])),
                }
            channels["errors"] = {
                "count": self._error_count,
                "by_code": dict(sorted(self._error_codes.items())),
                "latency_ms": _latency_summary(list(self._error_samples)),
            }
            return {
                "uptime_s": round(time.monotonic() - self._started, 3),
                "requests": {
                    "total": self._requests_total,
                    "by_route": dict(sorted(self._requests_by_route.items())),
                },
                **channels,
            }
