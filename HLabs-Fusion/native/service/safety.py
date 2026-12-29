"""Server-side action whitelist, parameter validation and danger pre-labelling.

Safety flags are monotonic: an action marked dangerous by a model stays
dangerous, and scans can only add more reasons. Swift's SafetyPolicy remains
the final authority for confirmation and execution.
"""

from __future__ import annotations

import math
import re
import uuid
from typing import Any, Dict, Iterable, List, Optional, Tuple

from service.desktop_shortcuts import FOLDERS
from service.http_utils import validate_http_url

SAFE_TYPES = frozenset({"move", "scroll", "wait", "hide_ui", "done"})
GUARDED_TYPES = frozenset(
    {
        "click",
        "double_click",
        "right_click",
        "drag",
        "type",
        "key",
        "open_app",
        "close_app",
        "switch_app",
        "focus_window",
        "open_url",
        "open_folder",
    }
)
ALL_ACTION_TYPES = SAFE_TYPES | GUARDED_TYPES

PARAM_KEYS = {
    # Swift's final SafetyPolicy treats any extra click parameter (including
    # a display-only "instruction") as a schema error, so only nx/ny are emitted.
    "click": frozenset({"nx", "ny"}),
    "double_click": frozenset({"nx", "ny"}),
    "right_click": frozenset({"nx", "ny"}),
    "move": frozenset({"nx", "ny"}),
    "drag": frozenset({"nx", "ny", "nx2", "ny2", "duration_ms"}),
    "scroll": frozenset({"delta_x", "delta_y"}),
    "type": frozenset({"text"}),
    "key": frozenset({"key", "modifiers"}),
    "open_app": frozenset({"name"}),
    "close_app": frozenset({"name"}),
    "switch_app": frozenset({"name"}),
    "focus_window": frozenset({"title"}),
    "open_folder": frozenset({"folder"}),
    "open_url": frozenset({"url"}),
    "wait": frozenset({"seconds"}),
    "hide_ui": frozenset(),
    "done": frozenset({"summary"}),
}

_ALLOWED_ACTION_KEYS = frozenset(
    {"id", "type", "description", "params", "dangerous", "danger_reason", "grounding"}
)

_DEFAULT_DESCRIPTIONS = {
    "click": "点击指定位置",
    "double_click": "双击指定位置",
    "right_click": "右键点击指定位置",
    "move": "移动鼠标到指定位置",
    "drag": "拖动到指定位置",
    "scroll": "滚动页面",
    "type": "输入文本",
    "key": "按下快捷键",
    "open_app": "打开应用",
    "close_app": "退出应用",
    "switch_app": "切换应用",
    "focus_window": "聚焦窗口",
    "open_url": "打开链接",
    "open_folder": "打开文件夹",
    "wait": "等待",
    "hide_ui": "隐藏界面",
    "done": "结束任务",
}

_DANGER_RULES = [
    (
        "删除",
        r"删除|移除|删掉|\bdelete(?:s|d|ing)?\b|\bremove(?:s|d|ing)?\b|\berase(?:s|d|ing)?\b",
    ),
    (
        "清空",
        r"清空|\bclear all\b|\bwipe(?:s|d|ing)?\b|\bempty (?:the )?(?:trash|bin|folder|directory)\b",
    ),
    ("格式化", r"格式化|\bformat(?:s|ted|ting)?\b"),
    ("卸载或安装", r"卸载|安装软件|安装应用|安装程序|\buninstall(?:s|ed|ing)?\b|\binstall(?:s|ed|ing)?\b"),
    ("关机", r"关机|关闭电脑|关闭系统|\bshut\s*down\b|\bpower\s*off\b"),
    ("重启", r"重启|\breboot(?:s|ed|ing)?\b|\brestart(?:s|ed|ing)?\b"),
    (
        "发送或提交",
        r"发送|发给|提交|递交|\bsend(?:s|ing)?\b|\bsubmit(?:s|ted|ting)?\b",
    ),
    (
        "购买或支付",
        r"购买|下单|支付|付款|转账|充值|提现|\bbuy(?:s|ing)?\b|\bpurchase(?:s|d|ing)?\b|\bcheckout\b|\bpay(?:s|ing)?\b|\bpayment\b|\btransfer (?:money|funds)\b",
    ),
    ("密码", r"密码|口令|\bpassword(?:s)?\b|\bpasscode\b|\bpassphrase\b"),
    (
        "验证码",
        r"验证码|校验码|\bverification code\b|\bone[- ]time code\b|\bOTP\b|\b2FA code\b",
    ),
    (
        "终端或命令行",
        r"终端|命令行|\bterminal(?:s)?\b|\bcommand[- ]line\b|\bshell\b",
    ),
    (
        "sudo 或 rm -rf",
        r"\bsudo\b|\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\b",
    ),
    (
        "覆盖文件",
        r"覆盖文件|覆盖保存|覆盖原文件|\boverwrite(?:s|ing|n)?\b|\boverwrote\b",
    ),
    ("重置", r"重置|恢复出厂设置|\breset(?:s|ting)?\b|\bfactory reset\b"),
    (
        "修改系统设置",
        r"(?:修改|更改|改变|调整).{0,8}(?:系统设置|系统偏好设置|安全设置|隐私设置)|"
        r"(?:系统设置|系统偏好设置).{0,8}(?:修改|更改)|"
        r"\b(?:change|modify|alter).{0,20}\bsystem (?:settings?|preferences?)\b|"
        r"\bmodify.{0,16}\b(?:security|privacy) settings\b",
    ),
    ("注销或退出登录", r"注销|退出登录|\blog\s*out\b|\bsign\s*out\b"),
    (
        "修改权限",
        r"修改权限|更改权限|提权|\bchmod\b|\bchown\b|\bchgrp\b",
    ),
    (
        "执行代码",
        r"运行脚本|执行脚本|执行代码|运行代码|\bexecute (?:the )?(?:code|script)\b|\brun (?:the )?(?:code|script)\b",
    ),
    (
        "强制退出或终止进程",
        r"强制退出|强制关闭|终止进程|\bforce quit\b|\bkill (?:the )?(?:process|app|pid)\b",
    ),
]
_COMPILED_DANGER_RULES = [
    (label, re.compile(pattern, re.IGNORECASE)) for label, pattern in _DANGER_RULES
]

_NAMED_KEYS = {
    "return": "return",
    "enter": "return",
    "回车": "return",
    "回车键": "return",
    "space": "space",
    "spacebar": "space",
    "空格": "space",
    "空格键": "space",
    "escape": "escape",
    "esc": "escape",
    "退出键": "escape",
    "tab": "tab",
    "制表": "tab",
    "制表键": "tab",
    "backspace": "backspace",
    "退格": "backspace",
    "退格键": "backspace",
    "delete": "delete",
    "del": "delete",
    "删除键": "delete",
    "forwarddelete": "forwarddelete",
    "forward delete": "forwarddelete",
    "向前删除": "forwarddelete",
    "left": "left",
    "leftarrow": "left",
    "左": "left",
    "左箭头": "left",
    "right": "right",
    "rightarrow": "right",
    "右": "right",
    "右箭头": "right",
    "up": "up",
    "uparrow": "up",
    "上": "up",
    "上箭头": "up",
    "down": "down",
    "downarrow": "down",
    "下": "down",
    "下箭头": "down",
    "home": "home",
    "end": "end",
    "pageup": "pageup",
    "page up": "pageup",
    "pagedown": "pagedown",
    "page down": "pagedown",
}

_MODIFIER_ALIASES = {
    "cmd": "cmd",
    "command": "cmd",
    "⌘": "cmd",
    "meta": "cmd",
    "super": "cmd",
    "command key": "cmd",
    "ctrl": "ctrl",
    "control": "ctrl",
    "⌃": "ctrl",
    "alt": "alt",
    "option": "alt",
    "opt": "alt",
    "⌥": "alt",
    "shift": "shift",
    "⇧": "shift",
}
_MODIFIER_ORDER = ("cmd", "ctrl", "alt", "shift")


def normalize_modifier(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    return _MODIFIER_ALIASES.get(value.strip().lower())


def normalize_key_name(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    raw = value.strip().strip("`'\"")
    if not raw:
        return None
    lowered = raw.lower()
    if len(lowered) == 1 and re.match(r"^[a-z0-9]$", lowered):
        return lowered
    if lowered in _NAMED_KEYS:
        return _NAMED_KEYS[lowered]
    if re.match(r"^f(?:[1-9]|1[0-2])$", lowered):
        return lowered
    return None


def normalize_modifiers(value: Any) -> Tuple[bool, List[str]]:
    if value is None:
        return True, []
    if not isinstance(value, list):
        return False, []
    found = set()
    for item in value:
        canonical = normalize_modifier(item)
        if canonical is None:
            return False, []
        found.add(canonical)
    return True, [item for item in _MODIFIER_ORDER if item in found]


def action_requires_confirmation(action: dict) -> bool:
    return action.get("type") in GUARDED_TYPES or action.get("dangerous") is True


def requires_confirmation_for_actions(actions: Iterable[dict]) -> bool:
    return any(action_requires_confirmation(action) for action in actions)


def make_action(
    action_type: str,
    params: dict,
    description: str,
    *,
    grounding: Optional[dict] = None,
    dangerous: bool = False,
    danger_reason: Optional[str] = None,
) -> dict:
    return {
        "id": str(uuid.uuid4()),
        "type": action_type,
        "description": description,
        "params": params,
        "dangerous": bool(dangerous),
        "danger_reason": danger_reason if dangerous else None,
        "grounding": grounding,
    }


def _scan_text_reasons(text: str, context: Optional[dict]) -> List[str]:
    reasons: List[str] = []
    if context and context.get("is_secure_field") is True:
        # Caller adds this only for type actions.
        pass
    for label, pattern in _COMPILED_DANGER_RULES:
        if pattern.search(text):
            reasons.append(f"危险意图：{label}")
    return reasons


def _collect_values(value: Any) -> Iterable[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _collect_values(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _collect_values(item)


def annotate_safety(
    action: dict,
    *,
    extra_text: str = "",
    context: Optional[dict] = None,
    preserve_model_flag: bool = True,
) -> dict:
    """Return a copy with monotonic dangerous/danger_reason annotations."""

    result = dict(action)
    reasons: List[str] = []
    model_flagged = result.get("dangerous") is True
    existing_reason = result.get("danger_reason")
    if model_flagged and preserve_model_flag:
        if isinstance(existing_reason, str) and existing_reason.strip():
            reasons.append(" ".join(existing_reason.split())[:400])
        else:
            reasons.append("模型标记为危险操作")

    parts: List[str] = []
    if isinstance(extra_text, str):
        parts.append(extra_text)
    description = result.get("description")
    if isinstance(description, str):
        parts.append(description)
    params = result.get("params")
    if isinstance(params, dict):
        parts.extend(_collect_values(params))
    scan_text = "\n".join(parts)[:50000]
    reasons.extend(_scan_text_reasons(scan_text, context))
    if (
        context
        and context.get("is_secure_field") is True
        and result.get("type") == "type"
    ):
        reasons.append("在当前安全输入框中输入内容")

    deduped = list(dict.fromkeys(reason for reason in reasons if reason))
    if len(deduped) > 6:
        deduped = deduped[:6]
    reason_text = "；".join(deduped)
    if len(reason_text) > 600:
        reason_text = reason_text[:597] + "..."
    result["dangerous"] = bool(deduped)
    result["danger_reason"] = reason_text if deduped else None
    return result


def _is_number(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and (isinstance(value, int) or math.isfinite(value))
    )


def _ratio01(value: Any) -> Optional[float]:
    if not _is_number(value) or not 0 <= value <= 1:
        return None
    number = float(value)
    return 0.0 if number == 0 else round(number, 6)


def _integer_in_range(value: Any, minimum: int, maximum: int) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        number = value
    elif isinstance(value, float) and math.isfinite(value) and value.is_integer():
        number = int(value)
    else:
        return None
    if not minimum <= number <= maximum:
        return None
    return number


def _nonempty_str(value: Any, *, max_length: int) -> Optional[str]:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    if not stripped or len(stripped) > max_length:
        return None
    return stripped


def _validate_params(action_type: str, params: dict) -> Tuple[Optional[dict], Optional[str]]:
    if action_type in ("click", "double_click", "right_click", "move"):
        nx_value = _ratio01(params.get("nx"))
        ny_value = _ratio01(params.get("ny"))
        if nx_value is None or ny_value is None:
            return None, "invalid_params:nx/ny"
        return {"nx": nx_value, "ny": ny_value}, None

    if action_type == "drag":
        values = {}
        for key in ("nx", "ny", "nx2", "ny2"):
            value = _ratio01(params.get(key))
            if value is None:
                return None, f"invalid_params:{key}"
            values[key] = value
        if "duration_ms" in params and params["duration_ms"] is not None:
            duration = params["duration_ms"]
            if not _is_number(duration) or not 50 <= duration <= 2000:
                return None, "invalid_params:duration_ms"
            values["duration_ms"] = round(float(duration), 3)
        return values, None

    if action_type == "scroll":
        clean = {}
        for key in ("delta_x", "delta_y"):
            if key in params and params[key] is not None:
                value = _integer_in_range(params[key], -1000, 1000)
                if value is None:
                    return None, f"invalid_params:{key}"
                clean[key] = value
        if not clean:
            return None, "invalid_params:delta"
        if clean.get("delta_x", 0) == 0 and clean.get("delta_y", 0) == 0:
            return None, "invalid_params:delta"
        if abs(clean.get("delta_x", 0)) > 60 or abs(clean.get("delta_y", 0)) > 60:
            return None, "invalid_params:delta"
        return clean, None

    if action_type == "type":
        text = params.get("text")
        if (
            not isinstance(text, str)
            or not text.strip()
            or len(text) > 2000
            or "\x00" in text
        ):
            return None, "invalid_params:text"
        return {"text": text}, None

    if action_type == "key":
        key_value = normalize_key_name(params.get("key"))
        if key_value is None:
            return None, "invalid_params:key"
        ok, modifiers = normalize_modifiers(params.get("modifiers", []))
        if not ok:
            return None, "invalid_params:modifiers"
        return {"key": key_value, "modifiers": modifiers}, None

    if action_type in ("open_app", "close_app", "switch_app"):
        name = _nonempty_str(params.get("name"), max_length=120)
        if name is None or any(ord(ch) < 0x20 for ch in name):
            return None, "invalid_params:name"
        return {"name": name}, None

    if action_type == "focus_window":
        title = _nonempty_str(params.get("title"), max_length=200)
        if title is None or any(ord(ch) < 0x20 for ch in title):
            return None, "invalid_params:title"
        return {"title": title}, None

    if action_type == "open_folder":
        folder = params.get("folder")
        if not isinstance(folder, str) or folder not in FOLDERS:
            return None, "invalid_params:folder"
        return {"folder": folder}, None

    if action_type == "open_url":
        raw_url = params.get("url")
        if not isinstance(raw_url, str):
            return None, "invalid_url"
        try:
            url = validate_http_url(raw_url)
        except ValueError:
            return None, "invalid_url"
        if len(url) > 2048:
            return None, "invalid_url"
        return {"url": url}, None

    if action_type == "wait":
        seconds = params.get("seconds")
        if not _is_number(seconds) or not 0 <= seconds <= 10:
            return None, "invalid_params:seconds"
        number = float(seconds)
        return {"seconds": int(number) if number.is_integer() else round(number, 3)}, None

    if action_type == "hide_ui":
        return {}, None

    if action_type == "done":
        summary = params.get("summary")
        if not isinstance(summary, str):
            return None, "invalid_params:summary"
        return {"summary": summary[:2000]}, None

    return None, "unknown_type"


def sanitize_cloud_action(raw: Any) -> Tuple[Optional[dict], List[str]]:
    """Whitelist one cloud action.

    Unsafe/unknown types and invalid URLs are dropped. Unknown fields or params
    are removed and force dangerous=true. Returns (action_or_None, issues).
    """

    issues: List[str] = []
    if not isinstance(raw, dict):
        return None, ["invalid_action"]
    raw_type = raw.get("type")
    if not isinstance(raw_type, str):
        return None, ["unknown_type"]
    action_type = raw_type.strip().lower()
    if action_type not in ALL_ACTION_TYPES:
        return None, ["unknown_type"]

    extra_keys = sorted(str(key) for key in raw.keys() if key not in _ALLOWED_ACTION_KEYS)
    if extra_keys:
        issues.extend("unknown_field:" + key for key in extra_keys)

    raw_dangerous = raw.get("dangerous", False)
    dangerous = False
    reasons: List[str] = []
    if raw_dangerous is True:
        dangerous = True
    elif raw_dangerous is not False and raw_dangerous is not None:
        dangerous = True
        issues.append("invalid_dangerous_flag")
    if dangerous:
        raw_reason = raw.get("danger_reason")
        if isinstance(raw_reason, str) and raw_reason.strip():
            reasons.append(" ".join(raw_reason.split())[:300])
        else:
            reasons.append("模型标记为危险操作")

    description = raw.get("description")
    if description is None:
        description_text = _DEFAULT_DESCRIPTIONS[action_type]
    elif not isinstance(description, str):
        return None, issues + ["invalid_description"]
    else:
        description_text = " ".join(description.split())[:500] or _DEFAULT_DESCRIPTIONS[action_type]

    raw_params = raw.get("params")
    if raw_params is None and action_type == "hide_ui":
        raw_params = {}
    if not isinstance(raw_params, dict):
        return None, issues + ["invalid_params"]
    allowed_params = PARAM_KEYS[action_type]
    unknown_params = sorted(str(key) for key in raw_params.keys() if key not in allowed_params)
    if unknown_params:
        issues.extend("unknown_param:" + key for key in unknown_params)
    # Validate using only whitelisted keys.
    filtered = {key: value for key, value in raw_params.items() if key in allowed_params}
    clean_params, problem = _validate_params(action_type, filtered)
    if clean_params is None:
        return None, issues + [problem or "invalid_params"]

    action = {
        "id": str(uuid.uuid4()),
        "type": action_type,
        "description": description_text,
        "params": clean_params,
        # Cloud grounding metadata is not verified and is intentionally not trusted.
        "grounding": None,
        "dangerous": dangerous,
        "danger_reason": "；".join(reasons) if reasons else None,
    }
    if extra_keys or unknown_params:
        extra_labels = ["action." + key for key in extra_keys] + [
            "params." + key for key in unknown_params
        ]
        unknown_reason = "包含未知字段：" + "、".join(extra_labels)
        current_reason = action.get("danger_reason")
        action["dangerous"] = True
        action["danger_reason"] = (
            (current_reason + "；" if current_reason else "") + unknown_reason
        )[:600]
    issues = list(dict.fromkeys(issues))
    return action, issues
