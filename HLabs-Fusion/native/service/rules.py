"""Deterministic desktop commands. No model or network calls."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

from service.coordinates import (
    CoordinateError,
    chinese_to_number,
    looks_like_coordinates,
    parse_point,
)
from service.desktop_shortcuts import EDIT_KEYS, known_folder, local_clock, web_search, website
from service.errors import VelaError
from service.http_utils import validate_http_url


_POLITE_TOKENS = sorted(
    [
        "请你帮我",
        "请帮我",
        "请帮忙",
        "麻烦帮我",
        "麻烦你",
        "麻烦",
        "请你",
        "请",
        "帮我",
        "帮忙",
        "你可以帮我",
        "你可以",
        "你能帮我",
        "你能不能",
        "能否帮我",
        "能否",
        "可以帮我",
        "可以",
        "我想请你",
        "我想",
        "我要",
        "我想要",
        "给我",
        "替我",
        "劳驾",
    ],
    key=len,
    reverse=True,
)


@dataclass
class RuleMatch:
    kind: str  # "action" | "ground" | "analyze" | "clarify"
    intent: str
    spoken: str
    action_type: Optional[str] = None
    params: Optional[Dict[str, Any]] = None
    description: str = ""
    target: Optional[str] = None


def _strip_outer_quotes(value: str) -> str:
    text = value.strip()
    pairs = {
        '"': '"',
        "'": "'",
        "“": "”",
        "‘": "’",
        "「": "」",
        "『": "』",
        "`": "`",
    }
    if len(text) >= 2 and text[0] in pairs and text[-1] == pairs[text[0]]:
        return text[1:-1].strip()
    return text


def _strip_polite(text: str) -> str:
    value = text.strip()
    for _ in range(6):
        changed = False
        for token in _POLITE_TOKENS:
            if value.startswith(token):
                remainder = value[len(token) :].lstrip(" \t,，:：")
                if remainder:
                    value = remainder
                    changed = True
                    break
        if changed:
            continue
        match = re.match(r"^(?:please|can you|could you|would you|help me|let me|could u)\b[\s,]*(?:please[\s,]+)?", value, re.I)
        if match:
            remainder = value[match.end() :].lstrip()
            if remainder:
                value = remainder
                changed = True
        if not changed:
            break
    return value.strip()


def _strip_end_particles(text: str) -> str:
    value = text.strip()
    for _ in range(6):
        before = value
        value = re.sub(r"[。.!！?？，,、\s]+$", "", value).strip()
        value = re.sub(
            r"[，,\s]*(?:好吗|可以吗|好不好|谢谢你?|谢谢|please|吧)$",
            "",
            value,
            flags=re.I,
        ).strip()
        if value == before:
            break
    return value


def _clean_target(text: str) -> str:
    value = _strip_outer_quotes(_strip_end_particles(text))
    value = re.sub(r"^一下\s*", "", value).strip()
    return value


def is_complex_request(text: str) -> bool:
    stripped = text.strip()
    if len(stripped) > 45:
        return True
    for term in (
        "然后",
        "接着",
        "并且",
        "而且",
        "同时",
        "顺便",
        "帮我规划",
        "规划一下",
        "计划一下",
        "制定计划",
        "分析一下",
        "整理",
        "总结",
        "步骤",
        "分步",
        "第一步",
        "一步一步",
    ):
        if term in stripped:
            return True
    if re.search(r"先.{0,30}(?:再|然后|接着)", stripped):
        return True
    if re.search(
        r"\b(?:then|and then|after that|step by step|plan|organize|summari[sz]e|analy[sz]e)\b",
        stripped,
        re.I,
    ):
        return True
    return False


_HIDE_PATTERNS = [
    re.compile(r"^(?:把)?(?:界面|窗口|它)?\s*(?:隐藏|收起)(?:起来|掉|一下|界面|窗口)?$"),
    re.compile(r"^(?:隐藏|收起)\s*(?:界面|窗口|起来|一下)?$"),
    re.compile(r"^(?:hide|dismiss)(?:\s+(?:the\s+)?(?:ui|interface|window|it))?$", re.I),
]

_OPEN_URL_RE = re.compile(
    r"^(?:(?:打开|访问|前往)\s*(?:网址|链接|网页|url)?\s*[:：]?\s*|"
    r"(?:open|go to|visit)\s+(?:the\s+)?(?:url|link|website)?\s*[:：]?\s*)"
    r"([A-Za-z][A-Za-z0-9+.-]*:\S+)$",
    re.I,
)
_OPEN_APP_RE = re.compile(
    r"^(?:(?:打开|启动|开启|运行)\s*(?:应用\s+)?|(?:open|launch|start|run)\s+)(.+)$",
    re.I,
)
_CLOSE_APP_RE = re.compile(
    r"^(?:"
    r"(?:关闭|关掉|退出|关掉应用)\s*(?:应用\s*|程序\s*)?(.+)|"
    r"(?:close|quit|exit|kill)\s+(?:the\s+)?(?:app(?:lication)?\s+)?(.+)"
    r")$",
    re.I,
)
_SWITCH_APP_RE = re.compile(
    r"^(?:(?:切换|切|换|转)(?:到|至)?\s*(?:应用\s+)?|(?:switch|change)(?:\s+to)?\s+(?:app\s+)?)(.+)$",
    re.I,
)
_SCROLL_CN_RE = re.compile(
    r"^(?:(?:把|将)?(?:当前)?(?:屏幕|页面|网页|窗口|内容)?\s*)?"
    r"(?P<pre>向上|往上|向下|往下|向左|往左|向右|往右|上|下|左|右)?\s*"
    r"(?P<verb>滚动|滚|滑|翻)\s*(?:屏幕|页面|网页|内容|页|一下)?\s*"
    r"(?:(?P<post>上|下|左|右)(?:去|来))?\s*"
    r"(?:(?:大约|大概|约)?\s*(?P<num>\d+|[零〇一二两三四五六七八九十百千]+)\s*"
    r"(?:行|格|下|个单位|单位|次))?\s*$"
)
_SCROLL_EN_RE = re.compile(
    r"^scroll\s*(?P<direction>up|down|left|right)?\s*(?:by\s+)?"
    r"(?P<num>\d+)?\s*(?:lines?|rows?|units?)?\s*$",
    re.I,
)
_MOVE_PATTERNS = [
    re.compile(
        r"^(?:(?:把|将)\s*)?(?:鼠标|光标|指针)(?:\s*指针)?\s*"
        r"(?:移动|移|放|挪|滑)?\s*(?:到|至|去)\s*(.+)$"
    ),
    re.compile(r"^(?:移动|挪动|移动一下)\s*(?:鼠标|光标|指针)?\s*(?:到|至)\s*(.+)$"),
    re.compile(r"^(?:move|moving)\s+(?:the\s+)?(?:mouse|cursor|pointer)\s+(?:to\s+)?(.+)$", re.I),
]
_KEY_RE = re.compile(r"^(?:按下|按一下|按键|按|press|hit|tap)\s*(.+)$", re.I)
_TYPE_RE = re.compile(
    r"^(?:(?:输入|键入|打字输入|打字|录入)(?!框|法)\s*[:：]?\s*|"
    r"(?:type|write|enter)\s+)(?P<content>.+)$",
    re.I,
)
_CLICK_PATTERNS = [
    (
        "right_click",
        re.compile(r"^(?:右键点击|右键单击|右击|点右键|点击右键|右键|right[- ]?click)\s*(.*)$", re.I),
    ),
    (
        "double_click",
        re.compile(r"^(?:双击|连击两下|double[- ]?click)\s*(.*)$", re.I),
    ),
    (
        "click",
        re.compile(r"^(?:点击|单击|点一下|点下|点开|click|tap)\s*(.*)$", re.I),
    ),
]
_DRAG_PATTERNS = [
    re.compile(
        r"^(?:把|将)?(?:鼠标|光标)?\s*从\s*(.+?)\s*(?:拖拽|拖动|拖|drag)\s*(?:到|至|to)?\s*(.+)$",
        re.I,
    ),
    re.compile(
        r"^(?:拖动|拖拽|拖|drag)(?:\s*(?:鼠标|光标))?\s*(?:从)?\s*(.+?)\s*(?:到|至|\bto\b)\s*(.+)$",
        re.I,
    ),
]
_ANALYZE_CN_RE = re.compile(
    r"读屏|读取屏幕|识别屏幕|屏幕识别|屏幕内容|当前屏幕|"
    r"(?:看看|看一下|看下|查看|描述|分析|识别|读)(?:一下)?(?:我的?|当前|这个)?(?:电脑)?(?:屏幕|界面)"
    r"|屏幕(?:上|里|中)?(?:有|显示|是)(?:什么|啥|哪些)"
)
_ANALYZE_EN_RE = re.compile(
    r"\b(?:read|check|look at|analyze|describe)\s+(?:the\s+)?(?:current\s+)?screen\b"
    r"|\bwhat(?:'s| is) on\s+(?:the\s+)?screen\b",
    re.I,
)


def _format_key(key: str, modifiers: List[str]) -> str:
    parts = []
    for modifier in modifiers:
        parts.append({"cmd": "Cmd", "ctrl": "Ctrl", "alt": "Option", "shift": "Shift"}[modifier])
    if len(key) == 1:
        parts.append(key.upper())
    elif key in ("return", "space", "escape", "tab", "delete"):
        parts.append({"return": "Return", "space": "Space", "escape": "Esc", "tab": "Tab", "delete": "Delete"}[key])
    else:
        parts.append(key.capitalize() if not key.startswith("f") else key.upper())
    return "+".join(parts)


def _parse_key_combo(raw: str):
    from service.safety import normalize_key_name, normalize_modifier, _MODIFIER_ORDER

    value = raw.strip()
    value = re.sub(r"\s*键$", "", value).strip()
    value = re.sub(r"\s*一下$", "", value).strip()
    if not value:
        return None
    if "+" in value:
        tokens = [token.strip() for token in value.split("+") if token.strip()]
    elif re.search(r"\s", value):
        tokens = value.split()
    elif "-" in value:
        tokens = [token.strip() for token in value.split("-") if token.strip()]
    else:
        tokens = [value]
    if not tokens:
        return None
    key = normalize_key_name(tokens[-1])
    if key is None:
        return None
    found = set()
    for token in tokens[:-1]:
        canonical = normalize_modifier(token)
        if canonical is None:
            return None
        found.add(canonical)
    modifiers = [item for item in _MODIFIER_ORDER if item in found]
    return key, modifiers


def _match_scroll(cmd: str) -> Optional[RuleMatch]:
    if re.match(r"^(?:滚动|滚|滑|翻)(?:到|至)", cmd):
        return None
    match = _SCROLL_CN_RE.match(cmd)
    if match:
        direction_text = match.group("pre") or match.group("post") or ""
    else:
        match = _SCROLL_EN_RE.match(cmd)
        if not match:
            return None
        direction_text = (match.group("direction") or "down").lower()
    if "上" in direction_text or direction_text == "up":
        direction = "up"
    elif "左" in direction_text or direction_text == "left":
        direction = "left"
    elif "右" in direction_text or direction_text == "right":
        direction = "right"
    else:
        direction = "down"
    raw_number = match.group("num")
    amount = 5
    if raw_number:
        parsed = chinese_to_number(raw_number)
        if parsed is not None:
            amount = int(parsed)
    # Swift's final SafetyPolicy accepts scroll magnitudes up to 60 lines.
    amount = max(1, min(60, amount))
    if direction in ("up", "down"):
        params = {"delta_y": amount if direction == "up" else -amount}
        direction_label = "向上" if direction == "up" else "向下"
    else:
        params = {"delta_x": amount if direction == "right" else -amount}
        direction_label = "向右" if direction == "right" else "向左"
    return RuleMatch(
        kind="action",
        intent="scroll",
        action_type="scroll",
        params=params,
        description=f"{direction_label}滚动 {amount} 行",
        spoken=f"好的，准备{direction_label}滚动 {amount} 行。",
    )


def clock_reply(text: str) -> Optional[str]:
    return local_clock(_strip_end_particles(_strip_polite(text)))


def navigation_sequence(text: str) -> List[RuleMatch]:
    """Only chain independent navigation commands, never clicks or keystrokes."""
    cmd = _strip_polite(text).removeprefix("先").strip()
    if len(cmd) > 240:
        return []
    parts = re.split(r"(?:然后|接着|再)(?=\s*(?:打开|启动|切换到|切换至))", cmd)
    if not 2 <= len(parts) <= 4:
        return []
    rules = []
    for part in parts:
        if not re.match(r"^(?:打开|启动|切换到|切换至)", part.strip()) or is_complex_request(part):
            return []
        rule = match_rule(part)
        if not rule or rule.action_type not in ("open_app", "switch_app", "open_folder"):
            return []
        if re.search(r"[/\\:：，,。！？；;]|输入|点击|关闭|删除|退出", (rule.params or {}).get("name", "")):
            return []
        rules.append(rule)
    return rules


_APP_BOUNDARY = re.compile(r"[。！？；;，,\n]+|[.!?](?=\s)")
_REPEATED_VERB = re.compile(
    r"(?<=\S)\s*(?:请)?(?:帮我)?(?=打开|启动|切换到)|\s+(?:please\s+)?(?=(?:open|launch|switch to)\s+)", re.I
)
_GREETING = re.compile(r"hello|hi|hey|thanks|thank you|你好|哈喽|嗨|谢谢你?", re.I)


def _spoken_app_command(text: str) -> Optional[RuleMatch]:
    """Fold repeated launches only when every clause agrees. Never split dictation."""
    if len(text) > 512 or _TYPE_RE.match(_strip_polite(text)):
        return None
    if re.search(r"://|[/\\]|然后|接着|再打开|并且|顺便|同时|\bthen\b", text, re.I):
        return None
    parts = []
    for phrase in _APP_BOUNDARY.split(text.strip(" \t。.!！?？")):
        clause = _strip_polite(phrase)
        if _OPEN_APP_RE.match(clause) or _SWITCH_APP_RE.match(clause):
            parts.extend(p.strip() for p in _REPEATED_VERB.split(clause) if p.strip())
        elif clause:
            parts.append(clause)
    if len(parts) < 2:
        return None
    parts = [p for p in parts if not _GREETING.fullmatch(p)]
    if not parts:
        return None
    first = _strip_polite(parts[0])
    if not any(p.match(first) for p in (_OPEN_APP_RE, _SWITCH_APP_RE, _CLOSE_APP_RE)):
        return None
    rule = match_rule(parts[0])
    if not rule or rule.action_type not in ("open_app", "switch_app", "close_app"):
        return None

    def identity(step: RuleMatch) -> str:
        return "".join(step.params["name"].casefold().split()).removesuffix(".app")

    unclear = RuleMatch("clarify", "app_clarification", "请一次只说一个应用和一个操作。")
    if rule.action_type == "close_app":
        return unclear
    for part in parts[1:]:
        clause = _strip_polite(part)
        if not (_OPEN_APP_RE.match(clause) or _SWITCH_APP_RE.match(clause)):
            return unclear
        other = match_rule(part)
        if not other or other.action_type != rule.action_type or identity(other) != identity(rule):
            return unclear
    return rule


def single_command(text: str, *, complex_request: bool, **kwargs) -> Optional[RuleMatch]:
    """Long literals may contain planner keywords. Keep their content as data."""
    spoken_app = _spoken_app_command(text)
    if spoken_app:
        return spoken_app
    if not complex_request:
        return match_rule(text, **kwargs)
    cmd = _strip_polite(text)
    typing = _TYPE_RE.fullmatch(cmd)
    if typing:
        content = typing["content"].strip()
        if _strip_outer_quotes(content) != content and content[1:-1].find(content[-1]) == -1:
            return match_rule(text, **kwargs)
        return None
    if re.search(r"然后|接着|再打开|并且|顺便|同时|\bthen\b", cmd, re.I):
        return None
    if not re.match(r"(?:打开|访问|前往|用|在|去|使用|open |visit |go to )", cmd, re.I):
        return None
    rule = match_rule(text, **kwargs)
    return rule if rule and rule.action_type == "open_url" else None


def match_rule(
    text: str,
    *,
    capture: Optional[dict] = None,
    image_size: Optional[Tuple[int, int]] = None,
) -> Optional[RuleMatch]:
    """Deterministic, Chinese-first local rules. Returns None if no rule matches.

    Raises CoordinateError for an explicit coordinate-like click phrase that
    cannot be normalized.
    """

    polite_cmd = _strip_polite(text)
    if not polite_cmd:
        return None

    # Type first: its text payload must not be stripped of punctuation.
    type_match = _TYPE_RE.match(polite_cmd)
    if type_match:
        content = type_match.group("content").strip()
        content = re.sub(r"^一下\s*", "", content)
        content = _strip_outer_quotes(content)
        if not content:
            return None
        if len(content) > 2000:
            raise VelaError("invalid_request", "要输入的文本过长（最多 2000 字符）", 400)
        return RuleMatch(
            kind="action",
            intent="type",
            action_type="type",
            params={"text": content},
            description="输入文字",
            spoken="好的，准备输入这段文字。",
        )

    cmd = _strip_end_particles(polite_cmd)
    if not cmd:
        return None

    for pattern in _HIDE_PATTERNS:
        if pattern.match(cmd):
            return RuleMatch(
                kind="action",
                intent="hide_ui",
                action_type="hide_ui",
                params={},
                description="隐藏 Vela 界面",
                spoken="好的，准备隐藏界面。",
            )

    shortcut = EDIT_KEYS.get(cmd.casefold())
    if shortcut:
        key, modifiers = _parse_key_combo(shortcut)
        label = f"{cmd}（{_format_key(key, modifiers)}）"
        return RuleMatch("action", "key", f"准备{label}。", "key",
                         {"key": key, "modifiers": modifiers}, label)

    search = web_search(cmd)
    if search:
        url, label = search
        return RuleMatch("action", "web_search", f"准备{label}。", "open_url", {"url": url}, label)

    destination = re.fullmatch(r"(?:打开|前往|访问|open\s+|go to\s+|visit\s+)\s*(?:一下)?(.+)", cmd, re.I)
    if destination:
        target = _strip_outer_quotes(destination[1])
        folder = known_folder(target)
        if folder:
            label = f"在访达中打开“{target}”"
            return RuleMatch("action", "open_folder", f"准备{label}。", "open_folder",
                             {"folder": folder}, label)
        url = website(re.sub(r"^(?:网址|链接|网页|网站)\s*[:：]?\s*", "", target))
        if url and len(url) > 2048:
            raise VelaError("invalid_request", "链接过长，请使用更短的网址。", 400)
        if url:
            return RuleMatch("action", "open_url", "准备在浏览器中打开这个网站。",
                             "open_url", {"url": url}, f"打开链接 {url}")

    # Preserve ASCII punctuation in copied URLs, including signed query strings.
    url_match = _OPEN_URL_RE.match(polite_cmd.rstrip("。！？，”")) or _OPEN_URL_RE.match(cmd)
    if url_match:
        raw_url = url_match.group(1).strip()
        try:
            url = validate_http_url(raw_url)
        except ValueError:
            return None
        if len(url) > 2048:
            raise VelaError("invalid_request", "链接过长，请使用更短的网址。", 400)
        return RuleMatch(
            kind="action",
            intent="open_url",
            action_type="open_url",
            params={"url": url},
            description=f"打开链接 {url}",
            spoken="好的，准备打开这个链接。",
        )

    # Avoid routing window-hiding phrases like "隐藏窗口" here.
    close_match = _CLOSE_APP_RE.match(cmd)
    if close_match:
        target = _clean_target(close_match.group(1) or close_match.group(2) or "")
        target = re.sub(r"^(?:应用|程序)\s*", "", target).strip()
        if target and target.lower() not in ("电脑", "系统", "计算机", "computer", "mac", "窗口", "window") and len(target) <= 120:
            return RuleMatch(
                kind="action",
                intent="close_app",
                action_type="close_app",
                params={"name": target},
                description=f"退出应用“{target}”",
                spoken=f"好的，准备退出 {target}。",
            )

    if not re.match(r"^(?:运行脚本|运行代码|执行脚本|执行代码|运行命令)", cmd):
        open_match = _OPEN_APP_RE.match(cmd)
        if open_match:
            target = _clean_target(open_match.group(1))
            if target and len(target) <= 120:
                return RuleMatch(
                    kind="action",
                    intent="open_app",
                    action_type="open_app",
                    params={"name": target},
                    description=f"打开应用“{target}”",
                    spoken=f"好的，准备打开 {target}。",
                )

    switch_match = _SWITCH_APP_RE.match(cmd)
    if switch_match:
        target = _clean_target(switch_match.group(1))
        if target and len(target) <= 120:
            return RuleMatch(
                kind="action",
                intent="switch_app",
                action_type="switch_app",
                params={"name": target},
                description=f"切换到应用“{target}”",
                spoken=f"好的，准备切换到 {target}。",
            )

    scroll_match = _match_scroll(cmd)
    if scroll_match is not None:
        return scroll_match

    for move_pattern in _MOVE_PATTERNS:
        move_match = move_pattern.match(cmd)
        if move_match:
            target = _clean_target(move_match.group(1))
            if not target:
                return None
            point = parse_point(target, capture=capture, image_size=image_size)
            if point is not None:
                return RuleMatch(
                    kind="action",
                    intent="move",
                    action_type="move",
                    params={"nx": point[0], "ny": point[1]},
                    description=f"移动鼠标到 ({point[0]:.4f}, {point[1]:.4f})",
                    spoken="好的，准备移动鼠标。",
                )
            if looks_like_coordinates(target):
                raise CoordinateError("无法解析鼠标移动的坐标")
            return None

    key_match = _KEY_RE.match(cmd)
    if key_match:
        combo = _parse_key_combo(key_match.group(1))
        if combo is None:
            return None
        key_name, modifiers = combo
        label = _format_key(key_name, modifiers)
        return RuleMatch(
            kind="action",
            intent="key",
            action_type="key",
            params={"key": key_name, "modifiers": modifiers},
            description=f"按下 {label}",
            spoken=f"好的，准备按下 {label}。",
        )

    for drag_pattern in _DRAG_PATTERNS:
        drag_match = drag_pattern.match(cmd)
        if drag_match:
            first = _clean_target(drag_match.group(1))
            second = _clean_target(drag_match.group(2))
            start_point = parse_point(first, capture=capture, image_size=image_size)
            end_point = parse_point(second, capture=capture, image_size=image_size)
            if start_point is not None and end_point is not None:
                return RuleMatch(
                    kind="action",
                    intent="drag",
                    action_type="drag",
                    params={
                        "nx": start_point[0],
                        "ny": start_point[1],
                        "nx2": end_point[0],
                        "ny2": end_point[1],
                    },
                    description="拖动到指定位置",
                    spoken="好的，准备拖动到目标位置。",
                )
            if looks_like_coordinates(first) or looks_like_coordinates(second):
                raise CoordinateError("无法解析拖动操作的坐标")
            return None

    for action_type, click_pattern in _CLICK_PATTERNS:
        click_match = click_pattern.match(cmd)
        if not click_match:
            continue
        rest = click_match.group(1).strip()
        if not rest:
            return None
        rest = re.sub(r"^一下\s*", "", rest)
        candidate = re.sub(r"^(?:on|at)\s+", "", rest, flags=re.I)
        point = parse_point(candidate, capture=capture, image_size=image_size)
        if point is not None:
            verb = {
                "click": "点击",
                "double_click": "双击",
                "right_click": "右键点击",
            }[action_type]
            return RuleMatch(
                kind="action",
                intent=action_type,
                action_type=action_type,
                params={"nx": point[0], "ny": point[1]},
                description=f"{verb}坐标 ({point[0]:.4f}, {point[1]:.4f})",
                spoken=f"好的，准备{verb}该位置。",
            )
        if looks_like_coordinates(candidate):
            raise CoordinateError("无法解析点击坐标")
        target = _clean_target(candidate)
        if not target:
            return None
        if len(target) > 500:
            return None
        verb = {"click": "点击", "double_click": "双击", "right_click": "右键点击"}[action_type]
        return RuleMatch(
            kind="ground",
            intent="ground_click",
            action_type=action_type,
            target=target,
            description=f"{verb}“{target}”",
            spoken=f"已定位到“{target}”，需要你确认后{verb}。",
        )

    if _ANALYZE_CN_RE.search(cmd) or _ANALYZE_EN_RE.search(cmd):
        return RuleMatch(
            kind="analyze",
            intent="read_screen",
            target=text.strip(),
            spoken="",
            description="读屏",
        )

    return None
