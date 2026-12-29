"""Chinese percentages and screen-space coordinate parsing."""

from __future__ import annotations

import math
import re
from typing import Optional, Tuple


_CN_DIGITS = {
    "零": 0,
    "〇": 0,
    "一": 1,
    "二": 2,
    "两": 2,
    "三": 3,
    "四": 4,
    "五": 5,
    "六": 6,
    "七": 7,
    "八": 8,
    "九": 9,
}
_CN_UNITS = {"十": 10, "百": 100, "千": 1000}
_NUM = r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?"


class CoordinateError(ValueError):
    pass


def chinese_to_number(text: str) -> Optional[float]:
    """Parse a basic Chinese numeral (supports 五/十五/二十五/一百零五/点)."""

    if not isinstance(text, str) or not text:
        return None
    value = text.strip()
    if re.fullmatch(r"[-+]?\d+(?:\.\d+)?", value):
        return float(value)
    if "点" in value:
        integer_part, _, decimal_part = value.partition("点")
        base = chinese_to_number(integer_part) if integer_part else 0
        if base is None or not decimal_part:
            return None
        digits = []
        for ch in decimal_part:
            if ch not in _CN_DIGITS:
                return None
            digits.append(str(_CN_DIGITS[ch]))
        return float(str(int(base)) + "." + "".join(digits))
    total = 0
    current = 0
    seen = False
    for ch in value:
        if ch in _CN_DIGITS:
            current = _CN_DIGITS[ch]
            seen = True
        elif ch == "万":
            total = (total + current) * 10000
            current = 0
            seen = True
        elif ch in _CN_UNITS:
            unit = _CN_UNITS[ch]
            if current == 0:
                current = 1
            total += current * unit
            current = 0
            seen = True
        else:
            return None
    if not seen:
        return None
    return float(total + current)


def _number_to_string(number: float) -> str:
    if float(number).is_integer():
        return str(int(number))
    return format(number, "g")


def _replace_chinese_percentages(text: str) -> str:
    pattern = re.compile(r"百分之\s*([零〇一二两三四五六七八九十百千点]+|\d+(?:\.\d+)?)")

    def replace(match: "re.Match[str]") -> str:
        raw = match.group(1)
        if re.fullmatch(r"\d+(?:\.\d+)?", raw):
            return raw + "%"
        parsed = chinese_to_number(raw)
        if parsed is None:
            return match.group(0)
        return _number_to_string(parsed) + "%"

    return pattern.sub(replace, text)


def _capture_frame(capture: Optional[dict]) -> Optional[Tuple[float, float, float, float]]:
    if not isinstance(capture, dict):
        return None
    try:
        width = float(capture.get("width_points"))
        height = float(capture.get("height_points"))
        origin_x = float(capture.get("origin_x", 0.0) or 0.0)
        origin_y = float(capture.get("origin_y", 0.0) or 0.0)
    except (TypeError, ValueError):
        return None
    if not all(math.isfinite(value) for value in (width, height, origin_x, origin_y)):
        return None
    if width <= 0 or height <= 0:
        return None
    return origin_x, origin_y, width, height


def _finish_point(nx: float, ny: float) -> Tuple[float, float]:
    if not math.isfinite(nx) or not math.isfinite(ny):
        raise CoordinateError("坐标不是有限数字")
    if not (0.0 <= nx <= 1.0 and 0.0 <= ny <= 1.0):
        raise CoordinateError("坐标超出屏幕/capture 范围（归一化后必须在 0..1）")
    return (0.0 if nx == 0 else round(nx, 6), 0.0 if ny == 0 else round(ny, 6))


def _pixels_to_ratio(
    x_pixel: float, y_pixel: float, capture: Optional[dict], image_size: Optional[Tuple[int, int]]
) -> Tuple[float, float]:
    frame = _capture_frame(capture)
    if frame is not None:
        origin_x, origin_y, width, height = frame
        return _finish_point((x_pixel - origin_x) / width, (y_pixel - origin_y) / height)
    if image_size is not None and image_size[0] > 0 and image_size[1] > 0:
        return _finish_point(x_pixel / float(image_size[0]), y_pixel / float(image_size[1]))
    raise CoordinateError("无法把像素坐标转换为比例：请求中缺少有效的 capture 或截图尺寸")


_CENTER_RE = re.compile(
    r"^(?:在)?(?:屏幕|画面|桌面|显示器|网页|窗口|正)?(?:的)?(?:正)?(?:中央|中心|中间)(?:位置|处|点)?$"
)
_LABEL_X_RE = re.compile(
    r"(?<![A-Za-z0-9_])(?:nx|x)\s*[=:：]\s*(" + _NUM + r")\s*([%％]?)", re.I
)
_LABEL_Y_RE = re.compile(
    r"(?<![A-Za-z0-9_])(?:ny|y)\s*[=:：]\s*(" + _NUM + r")\s*([%％]?)", re.I
)
_PAIR_RE = re.compile(
    r"^\s*(?:(?:屏幕|画面|桌面)?(?:坐标|位置|点)|coordinates?|at)?\s*[:：=]?\s*"
    r"[\(\[（]?\s*(?P<x>" + _NUM + r")\s*(?P<xp>[%％]?)\s*[,，]\s*"
    r"(?P<y>" + _NUM + r")\s*(?P<yp>[%％]?)\s*[\)\]）]?\s*"
    r"(?:的位置|位置|处|地方)?\s*$",
    re.I,
)
_SPACE_PAIR_RE = re.compile(
    r"^\s*[\(\[（]?\s*(?P<x>" + _NUM + r")\s+(?P<y>" + _NUM + r")\s*[\)\]）]?\s*$"
)
_PERCENT_TOKEN_RE = re.compile(r"(" + _NUM + r")\s*[%％]")


def looks_like_coordinates(text: str) -> bool:
    cleaned = _replace_chinese_percentages(text.strip()).replace("％", "%")
    if "坐标" in cleaned:
        return True
    if _LABEL_X_RE.search(cleaned) or _LABEL_Y_RE.search(cleaned):
        return True
    if "%" in cleaned:
        return True
    if re.match(r"^[\(（\[]\s*" + _NUM, cleaned) and re.search(r"\d", cleaned):
        return True
    if (
        re.match(r"^[\(（\[]\s*[^\(\)（）\[\]]*[,，][^\(\)（）\[\]]*[\)\]）]\s*$", cleaned)
        and re.search(r"\d", cleaned)
    ):
        return True
    return False


def _parse_ratio_pair(
    x_text: str,
    y_text: str,
    x_percent: bool,
    y_percent: bool,
    capture: Optional[dict],
    image_size: Optional[Tuple[int, int]],
) -> Tuple[float, float]:
    x_value = float(x_text)
    y_value = float(y_text)
    if x_percent or y_percent:
        if x_percent != y_percent:
            raise CoordinateError("横纵坐标需同时使用百分比，或同时不使用百分比")
        return _finish_point(x_value / 100.0, y_value / 100.0)
    if 0.0 <= x_value <= 1.0 and 0.0 <= y_value <= 1.0:
        return _finish_point(x_value, y_value)
    return _pixels_to_ratio(x_value, y_value, capture, image_size)


def parse_point(
    target: str,
    *,
    capture: Optional[dict] = None,
    image_size: Optional[Tuple[int, int]] = None,
) -> Optional[Tuple[float, float]]:
    """Parse a position phrase into normalized (nx, ny).

    Supports 屏幕中央, 50%, 30% / 百分之五十, x=0.5 y=0.3, normalized x/y pairs,
    and pixel coordinates when capture or a screenshot size is available.
    Returns None when the text has no coordinate shape.
    """

    cleaned = _replace_chinese_percentages(target.strip()).replace("％", "%").strip()
    if not cleaned:
        return None
    if _CENTER_RE.match(cleaned):
        return 0.5, 0.5

    x_match = _LABEL_X_RE.search(cleaned)
    y_match = _LABEL_Y_RE.search(cleaned)
    if x_match or y_match:
        if not (x_match and y_match):
            raise CoordinateError("坐标需要同时提供 x 和 y")
        return _parse_ratio_pair(
            x_match.group(1),
            y_match.group(1),
            bool(x_match.group(2)),
            bool(y_match.group(2)),
            capture,
            image_size,
        )

    percent_matches = _PERCENT_TOKEN_RE.findall(cleaned)
    if len(percent_matches) >= 2:
        return _finish_point(float(percent_matches[0]) / 100.0, float(percent_matches[1]) / 100.0)
    if len(percent_matches) == 1:
        raise CoordinateError("坐标需要同时提供横向和纵向百分比")

    pair = _PAIR_RE.match(cleaned)
    if pair:
        return _parse_ratio_pair(
            pair.group("x"),
            pair.group("y"),
            bool(pair.group("xp")),
            bool(pair.group("yp")),
            capture,
            image_size,
        )
    space_pair = _SPACE_PAIR_RE.match(cleaned)
    if space_pair:
        return _parse_ratio_pair(
            space_pair.group("x"), space_pair.group("y"), False, False, capture, image_size
        )
    return None
