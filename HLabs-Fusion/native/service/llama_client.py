"""OpenAI-compatible client for the local llama-server and grounding parser."""

from __future__ import annotations

import http.client
import json
import math
import re
import socket
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

from service import http_utils
from service.errors import GroundingError, LlamaError
from service.media_utils import image_to_data_url

GROUND_SYSTEM_PROMPT = """You are a computer-use agent operating a desktop graphical interface. At each step you see the user's task, a screenshot of the current screen, and the actions you have already taken. Reply with the next action as pyautogui code and nothing else -- no explanation, no code fence, no commentary.

Coordinates are fractions of the screen, not pixels: x runs from 0.0 at the left edge to 1.0 at the right edge, y from 0.0 at the top to 1.0 at the bottom. Write both with four decimals.

These are the only actions available:
pyautogui.click(x=0.0000, y=0.0000)
pyautogui.doubleClick(x=0.0000, y=0.0000)
pyautogui.rightClick(x=0.0000, y=0.0000)
pyautogui.middleClick(x=0.0000, y=0.0000)
computer.tripleClick(x=0.0000, y=0.0000)
pyautogui.moveTo(x=0.0000, y=0.0000)
pyautogui.dragTo(x=0.0000, y=0.0000, button='left')
pyautogui.scroll(-4)
pyautogui.hscroll(4)
pyautogui.write(message='text to type')
pyautogui.press('enter')
pyautogui.hotkey(['ctrl', 'c'])
computer.wait()
computer.terminate(status='success')

To scroll at a particular place, move there first and then scroll. When the task is finished, or cannot be finished, end with computer.terminate."""

ANALYZE_SYSTEM_PROMPT = """你是 Jarvis 的屏幕理解模块。请基于截图和提供的桌面上下文，用简洁、准确、中文优先的语言回答问题。只描述你实际看到的内容；不确定时明确说明。不要输出任何代码、桌面动作、代码块或 Markdown。"""

_GROUND_ACTIONS = {
    "click": ("点击", "click"),
    "double_click": ("双击", "doubleClick"),
    "right_click": ("右键点击", "rightClick"),
    "move": ("将鼠标移动到", "moveTo"),
}

_ACTION_ALIASES = {
    "click": "click",
    "double_click": "double_click",
    "doubleclick": "double_click",
    "double-click": "double_click",
    "right_click": "right_click",
    "rightclick": "right_click",
    "right-click": "right_click",
    "move": "move",
}

_FUNCTION_TYPES = {
    "click": "click",
    "doubleclick": "double_click",
    "double_click": "double_click",
    "double-click": "double_click",
    "rightclick": "right_click",
    "right_click": "right_click",
    "right-click": "right_click",
    "moveto": "move",
    "move_to": "move",
    "move": "move",
}

_NUM = r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?"
_CALL_RE = re.compile(
    r"(?:pyautogui\s*\.\s*)?([A-Za-z_][A-Za-z0-9_-]*)\s*\(([^()]*)\)", re.IGNORECASE
)
_NAMED_RE = re.compile(r"(?<![A-Za-z0-9_])(nx|ny|x|y)\s*=\s*(" + _NUM + r")", re.IGNORECASE)
_POSITIONAL_RE = re.compile(r"^\s*(" + _NUM + r")\s*,\s*(" + _NUM + r")\s*(?:,|$)")
_QUOTED_RE = re.compile(r"'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\"")


def normalize_ground_action(action: Any) -> str:
    if not isinstance(action, str) or not action.strip():
        raise ValueError("action 只支持 click、double_click、right_click、move")
    normalized = _ACTION_ALIASES.get(action.strip().lower())
    if normalized is None:
        raise ValueError("action 只支持 click、double_click、right_click、move")
    return normalized


@dataclass(frozen=True)
class GroundingResult:
    type: str
    nx: float
    ny: float
    raw: str

    def as_dict(self) -> dict:
        return {"type": self.type, "nx": self.nx, "ny": self.ny, "raw": self.raw}


def _parse_call_args(args: str) -> Tuple[float, float]:
    cleaned = _QUOTED_RE.sub("", args)
    named_x: List[float] = []
    named_y: List[float] = []
    for match in _NAMED_RE.finditer(cleaned):
        key = match.group(1).lower()
        try:
            number = float(match.group(2))
        except ValueError as exc:
            raise GroundingError("定位结果无法解析为数字") from exc
        if key in ("x", "nx"):
            named_x.append(number)
        else:
            named_y.append(number)
    if named_x or named_y:
        if len(named_x) > 1 or len(named_y) > 1:
            raise GroundingError("定位结果包含重复坐标")
        if len(named_x) == 1 and len(named_y) == 1:
            return named_x[0], named_y[0]
        raise GroundingError("定位结果缺少有效的 x、y 坐标")
    positional = _POSITIONAL_RE.match(cleaned)
    if positional:
        return float(positional.group(1)), float(positional.group(2))
    raise GroundingError("定位结果缺少有效的 x、y 坐标")


def parse_grounding(text: str, expected_action: Optional[str] = None) -> GroundingResult:
    """Extract a pyautogui coordinate action and validate 0..1 bounds.

    Supports click/doubleClick/rightClick/moveTo (with or without the
    ``pyautogui.`` prefix), named or positional coordinates, and surrounding
    prose/code fences. Raises GroundingError for unusable output.
    """

    if not isinstance(text, str) or not text.strip():
        raise GroundingError("定位输出为空")
    expected = normalize_ground_action(expected_action) if expected_action is not None else None
    candidates: List[Tuple[str, str, str]] = []
    for match in _CALL_RE.finditer(text):
        function = match.group(1).lower()
        action_type = _FUNCTION_TYPES.get(function)
        if action_type is None:
            continue
        candidates.append((action_type, match.group(2), match.group(0).strip()))
    if not candidates:
        raise GroundingError("没有找到可识别的 pyautogui 坐标动作")

    last_error: Optional[GroundingError] = None
    for action_type, args, raw_call in reversed(candidates):
        if expected is not None and action_type != expected:
            last_error = GroundingError("模型返回的动作与请求不一致")
            continue
        try:
            nx_value, ny_value = _parse_call_args(args)
        except GroundingError as exc:
            last_error = exc
            continue
        if not math.isfinite(nx_value) or not math.isfinite(ny_value):
            last_error = GroundingError("定位坐标不是有限数字")
            continue
        if not (0.0 <= nx_value <= 1.0 and 0.0 <= ny_value <= 1.0):
            last_error = GroundingError("定位坐标超出 0..1 范围")
            continue
        nx_clean = 0.0 if nx_value == 0 else round(nx_value, 6)
        ny_clean = 0.0 if ny_value == 0 else round(ny_value, 6)
        return GroundingResult(type=action_type, nx=nx_clean, ny=ny_clean, raw=raw_call)
    raise last_error or GroundingError("无法解析定位结果")


def _normalize_base_url(base_url: str) -> str:
    raw = http_utils.validate_http_url(base_url).rstrip("/")
    lower = raw.lower()
    if lower.endswith("/v1/chat/completions"):
        raw = raw[: -len("/v1/chat/completions")]
    elif lower.endswith("/v1"):
        raw = raw[: -len("/v1")]
    return raw.rstrip("/")


def _ground_user_text(instruction: str, action: str) -> str:
    verb, _function = _GROUND_ACTIONS[action]
    target = instruction.strip()
    task = f"{verb}“{target}”"
    return (
        f"Task: {task}\n\n"
        "Actions already taken:\n"
        "(none -- this is the first step)\n\n"
        "Next action:"
    )


class LlamaClient:
    """Stateless (thread-safe) HTTP calls to the loopback llama-server."""

    def __init__(
        self,
        base_url: str,
        *,
        model: str = "deskforge-gemma4-e4b",
        timeout: float = 90.0,
        logger=None,
    ):
        try:
            self.base_url = _normalize_base_url(base_url)
        except ValueError as exc:
            raise LlamaError("llama_config_error", "本地 llama-server 地址无效。", 500) from exc
        self.model = model
        self.timeout = float(timeout)
        self._logger = logger

    @property
    def chat_url(self) -> str:
        return self.base_url + "/v1/chat/completions"

    @property
    def health_url(self) -> str:
        return self.base_url + "/health"

    def healthy(self, *, timeout: float = 1.5) -> bool:
        try:
            return http_utils.get_status(self.health_url, timeout=timeout) == 200
        except Exception:
            return False

    def chat(
        self,
        messages: List[dict],
        *,
        max_tokens: int = 512,
        temperature: float = 0.0,
    ) -> str:
        payload = {
            "model": self.model,
            "messages": messages,
            "max_tokens": int(max_tokens),
            "temperature": float(temperature),
            "stream": False,
            "chat_template_kwargs": {"enable_thinking": False},
        }
        try:
            status, raw = http_utils.post_json(
                self.chat_url,
                payload,
                timeout=self.timeout,
                max_response_bytes=8 * 1024 * 1024,
            )
        except http_utils.ResponseTooLarge as exc:
            raise LlamaError("llama_invalid_response", "本地 DeskForge 响应过大。", 502) from exc
        except (socket.timeout, TimeoutError) as exc:
            raise LlamaError("llama_timeout", "本地 DeskForge 响应超时，请稍后重试。", 504) from exc
        except (OSError, http.client.HTTPException, ValueError) as exc:
            raise LlamaError("llama_unavailable", "本地 DeskForge 服务不可用，请稍后重试。", 503) from exc
        if status == 503:
            raise LlamaError("llama_unavailable", "本地 DeskForge 服务尚未就绪，请稍后重试。", 503)
        if status == 504:
            raise LlamaError("llama_timeout", "本地 DeskForge 响应超时，请稍后重试。", 504)
        if not 200 <= status < 300:
            raise LlamaError("llama_http_error", f"本地 DeskForge 返回 HTTP {status}。", 502)
        try:
            document = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise LlamaError("llama_invalid_response", "本地 DeskForge 返回了无效的 JSON。", 502) from exc
        choices = document.get("choices") if isinstance(document, dict) else None
        if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
            raise LlamaError("llama_invalid_response", "本地 DeskForge 返回内容缺少 choices。", 502)
        message = choices[0].get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, str):
            text = content.strip()
        elif isinstance(content, list):
            parts: List[str] = []
            for item in content:
                if isinstance(item, dict) and isinstance(item.get("text"), str):
                    parts.append(item["text"])
            text = "\n".join(parts).strip()
        else:
            text = ""
        if not text:
            raise LlamaError("llama_empty_response", "本地模型没有返回有效文本。", 502)
        return text

    def ground(self, image_png: bytes, instruction: str, action: str) -> str:
        try:
            normalized_action = normalize_ground_action(action)
        except ValueError as exc:
            raise LlamaError("invalid_action", str(exc), 400) from exc
        messages = [
            {"role": "system", "content": GROUND_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": _ground_user_text(instruction, normalized_action)},
                    {
                        "type": "image_url",
                        "image_url": {"url": image_to_data_url(image_png)},
                    },
                ],
            },
        ]
        return self.chat(messages, max_tokens=96, temperature=0.0)

    def analyze(self, image_png: bytes, question: str, context_text: str = "") -> str:
        context_block = context_text.strip() or "（无）"
        text = f"桌面上下文：\n{context_block}\n\n用户问题：{question.strip()}"
        messages = [
            {"role": "system", "content": ANALYZE_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": text},
                    {
                        "type": "image_url",
                        "image_url": {"url": image_to_data_url(image_png)},
                    },
                ],
            },
        ]
        return self.chat(messages, max_tokens=384, temperature=0.0)
