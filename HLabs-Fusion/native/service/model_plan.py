"""Shared structured-output contract for both desktop planners."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass

from service.safety import annotate_safety, sanitize_cloud_action


def extract_json_object(text: str) -> dict:
    raw = text.strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*", "", raw, flags=re.I)
        raw = re.sub(r"\s*```$", "", raw).strip()
    try:
        document = json.loads(raw)
    except json.JSONDecodeError:
        start = raw.find("{")
        if start < 0:
            raise ValueError("计划不是 JSON 对象")
        try:
            document, end = json.JSONDecoder().raw_decode(raw[start:])
        except json.JSONDecodeError as exc:
            raise ValueError("计划不是有效 JSON") from exc
        trailing = raw[start + end :].strip().strip("`").strip()
        if trailing:
            raise ValueError("计划 JSON 后包含额外内容")
    if not isinstance(document, dict):
        raise ValueError("计划顶层必须是 JSON 对象")
    return document


@dataclass
class ValidatedActions:
    actions: list[dict]
    dropped: int
    truncated: bool
    flagged_unknown: bool


def validate_actions(raw_actions: list, *, req: dict, max_actions: int, local: bool) -> ValidatedActions:
    actions = []
    dropped = 0
    flagged = truncated = False
    for raw in raw_actions:
        action, issues = sanitize_cloud_action(raw)
        if action is None:
            dropped += 1
            continue
        if len(actions) >= max_actions:
            truncated = True
            break
        flagged |= bool(issues)
        if local and action["type"] in ("click", "double_click", "right_click"):
            action["grounding"] = {"raw": "local_deskforge_plan", "confidence": 0.8}
        actions.append(annotate_safety(action, extra_text=req["text"], context=req["context"]))

    # Removing an earlier step can change the target of every later step.
    # The first surviving action carries a mandatory plan-wide confirmation.
    if actions and (dropped or truncated):
        first = actions[0]
        first["dangerous"] = True
        note = "计划有步骤被过滤或截断，请核对剩余操作及目标"
        first["danger_reason"] = "；".join(filter(None, (note, first.get("danger_reason"))))
    return ValidatedActions(actions, dropped, truncated, flagged)
