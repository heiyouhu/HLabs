"""Shared validation for gateway requests and desktop context."""

from __future__ import annotations

import math
from typing import Any, Optional

from service.cloud_client import parse_cloud_config
from service.errors import VelaError
from service.media_utils import (
    ImageValidationError,
    decode_screenshot_base64,
    image_size_from_base64,
)


MAX_TEXT_CHARS = 20_000
MAX_HISTORY_MESSAGES = 8


def clip(value: Any, limit: int) -> str:
    if value is None:
        return ""
    text = str(value)
    if len(text) > limit:
        return text[: limit - 1] + "…"
    return text


def context_for_prompt(context: dict, *, ax_limit: int) -> str:
    parts = []
    for key in ("app_name", "bundle_id", "window_title", "focused_role"):
        value = context.get(key)
        if value:
            parts.append(f"{key}: {clip(value, 300)}")
    if context.get("is_secure_field") is True:
        parts.append("is_secure_field: true")
    ax_summary = context.get("ax_summary")
    if ax_summary:
        parts.append("ax_summary:\n" + clip(ax_summary, ax_limit))
    return "\n".join(parts)


def normalize_context(raw: Any) -> dict:
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise VelaError("invalid_request", "context 必须是对象", 400)

    def read_string(key: str, limit: int) -> str:
        value = raw.get(key)
        if value is None:
            return ""
        if isinstance(value, (str, int, float)) and not isinstance(value, bool):
            return clip(value, limit)
        if isinstance(value, bool):
            return "true" if value else "false"
        return ""

    return {
        "app_name": read_string("app_name", 200),
        "bundle_id": read_string("bundle_id", 200),
        "window_title": read_string("window_title", 300),
        "focused_role": read_string("focused_role", 100),
        "is_secure_field": raw.get("is_secure_field") is True,
        "ax_summary": read_string("ax_summary", 12_000),
    }


def read_screenshot(raw: Any, *, max_pixels: int, required_for: str = ""):
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        if required_for:
            raise VelaError("missing_screenshot", f"{required_for}需要 screenshot_base64", 400)
        return None
    try:
        return decode_screenshot_base64(raw, max_pixels=max_pixels)
    except ImageValidationError as exc:
        raise VelaError("invalid_screenshot", str(exc), 400) from exc


class LazyScreenshot:
    """Defer screenshot base64/PNG decoding until a route actually needs pixels."""

    def __init__(self, raw: Any, max_pixels: int):
        self.raw = raw
        self.max_pixels = max_pixels
        self.present = not (raw is None or (isinstance(raw, str) and not raw.strip()))
        self._loaded = False
        self._image: Any = None
        self._size: Optional[tuple] = None

    @property
    def size(self) -> Optional[tuple]:
        if self._size is None and self.present:
            if self._loaded and self._image is not None:
                self._size = self._image.size
            else:
                try:
                    self._size = image_size_from_base64(self.raw)
                except ImageValidationError:
                    self._size = None
        return self._size

    def load(self, *, required_for: str = ""):
        if not self.present:
            if required_for:
                raise VelaError("missing_screenshot", f"{required_for}需要 screenshot_base64", 400)
            return None
        if not self._loaded:
            self._image = read_screenshot(self.raw, max_pixels=self.max_pixels)
            self._loaded = True
        return self._image


def _normalize_attempts(raw: Any) -> list[dict]:
    if not isinstance(raw, list):
        return []
    result = []
    for item in raw[:8]:
        if not isinstance(item, dict):
            continue
        attempt = {}
        for key in ("nx", "ny"):
            value = item.get(key)
            if type(value) in (int, float) and 0 <= value <= 1:
                attempt[key] = value
        if isinstance(item.get("description"), str):
            attempt["description"] = clip(item["description"], 300)
        if isinstance(item.get("observed_change"), bool):
            attempt["observed_change"] = item["observed_change"]
        if attempt:
            result.append(attempt)
    return result


def validate_plan_request(payload: Any, *, max_pixels: int) -> dict:
    if not isinstance(payload, dict):
        raise VelaError("invalid_request", "请求 JSON 顶层必须是对象", 400)
    raw_text = payload.get("text")
    if not isinstance(raw_text, str) or not raw_text.strip():
        raise VelaError("invalid_request", "text 不能为空", 400)
    text = raw_text.strip()
    if len(text) > MAX_TEXT_CHARS:
        raise VelaError("invalid_request", "text 超过 20000 字符上限", 400)

    preference = payload.get("routing_preference", "auto")
    if preference is None:
        preference = "auto"
    if not isinstance(preference, str) or preference.strip().lower() not in (
        "auto",
        "local",
        "cloud",
    ):
        raise VelaError("invalid_request", "routing_preference 只支持 auto、local、cloud", 400)
    preference = preference.strip().lower()

    context = normalize_context(payload.get("context"))

    raw_history = payload.get("history", [])
    if raw_history is None:
        raw_history = []
    if not isinstance(raw_history, list):
        raise VelaError("invalid_request", "history 必须是数组", 400)
    if len(raw_history) > 100:
        raise VelaError("invalid_request", "history 消息数量过多", 400)
    history: list[dict] = []
    for item in raw_history:
        if not isinstance(item, dict) or item.get("role") not in ("user", "assistant"):
            raise VelaError("invalid_request", "history 每条必须包含 user/assistant role", 400)
        content = item.get("content")
        if not isinstance(content, str):
            raise VelaError("invalid_request", "history.content 必须是字符串", 400)
        history.append({"role": item["role"], "content": clip(content, 2000)})
    history = history[-MAX_HISTORY_MESSAGES:]

    raw_screenshot = payload.get("screenshot_base64")
    screenshot = (
        LazyScreenshot(raw_screenshot, max_pixels)
        if raw_screenshot is not None and not (isinstance(raw_screenshot, str) and not raw_screenshot.strip())
        else None
    )
    capture = _normalize_capture(payload.get("capture"))

    return {
        "text": text,
        "context": context,
        "history": history,
        "screenshot": screenshot,
        "capture": capture,
        "cloud": parse_cloud_config(payload.get("cloud")),
        "routing_preference": preference,
        "is_replan": payload.get("is_replan") is True,
        "attempts": _normalize_attempts(payload.get("attempts")),
    }


def _normalize_capture(raw: Any) -> Optional[dict]:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise VelaError("invalid_request", "capture 必须是对象", 400)
    result: dict[str, float] = {}
    for key in ("origin_x", "origin_y", "width_points", "height_points", "scale"):
        if key not in raw:
            continue
        value = raw[key]
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise VelaError("invalid_request", f"capture.{key} 必须是有限数字", 400)
        try:
            number = float(value)
        except OverflowError:
            number = math.inf
        if not math.isfinite(number):
            raise VelaError("invalid_request", f"capture.{key} 必须是有限数字", 400)
        result[key] = number
    if "width_points" in result and result["width_points"] <= 0:
        raise VelaError("invalid_request", "capture.width_points 必须大于 0", 400)
    if "height_points" in result and result["height_points"] <= 0:
        raise VelaError("invalid_request", "capture.height_points 必须大于 0", 400)
    if "scale" in result and result["scale"] <= 0:
        raise VelaError("invalid_request", "capture.scale 必须大于 0", 400)
    return result
