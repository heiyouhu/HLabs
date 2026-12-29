"""Screenshot decoding and model-safe resizing helpers."""

from __future__ import annotations

import base64
import binascii
import io
import math
import threading
from collections import OrderedDict
from typing import Any, Optional, Tuple

from service.errors import VelaError

MODEL_IMAGE_MAX_PIXELS = 2_097_152

_MODEL_IMAGE_CACHE_MAX_ITEMS = 16
_MODEL_IMAGE_CACHE_MAX_BYTES = 64 * 1024 * 1024
_model_image_cache: "OrderedDict[Tuple[int, int, int, int, int], Tuple[bytes, Tuple[int, int]]]" = OrderedDict()
_model_image_cache_bytes = 0
_model_image_cache_lock = threading.Lock()


def _image_cache_key(image: Any) -> Optional[Tuple[int, int, int, int, int]]:
    try:
        width, height = image.size
        pixels = image.tobytes()
        if not pixels:
            return None
        return (id(image), width, height, hash(pixels), len(pixels))
    except Exception:
        return None


class ImageValidationError(ValueError):
    pass


def decode_base64_value(value: Any, *, field_name: str = "data") -> bytes:
    """Decode strict base64, tolerating ordinary line-wrapping whitespace."""

    if not isinstance(value, str) or not value.strip():
        raise ImageValidationError(f"{field_name} 必须是非空 base64 字符串")
    compact = "".join(value.split())
    try:
        encoded = compact.encode("ascii")
    except UnicodeEncodeError as exc:
        raise ImageValidationError(f"{field_name} 不是有效的 base64") from exc
    try:
        decoded = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ImageValidationError(f"{field_name} 不是有效的 base64") from exc
    if not decoded:
        raise ImageValidationError(f"{field_name} 解码后为空")
    return decoded


def decode_screenshot_base64(value: Any, *, max_pixels: int = 4_000_000):
    """Decode a PNG/JPEG base64 screenshot into an oriented RGB Pillow image.

    Raises ImageValidationError for bad base64, unsupported formats, truncated
    images, or images above ``max_pixels``. Pillow is imported lazily so a
    health-only or rules-only gateway can still start without model extras.
    """

    raw = decode_base64_value(value, field_name="screenshot_base64")
    try:
        from PIL import Image, ImageOps
    except Exception as exc:  # pragma: no cover - depends on environment
        raise VelaError(
            "image_support_unavailable",
            "缺少 Pillow，无法解码截图；请使用含 Pillow 的 Python 环境。",
            503,
        ) from exc

    try:
        with Image.open(io.BytesIO(raw)) as probe:
            if probe.format not in ("PNG", "JPEG"):
                raise ImageValidationError("截图只支持 PNG 或 JPEG")
            width, height = probe.size
            if width <= 0 or height <= 0:
                raise ImageValidationError("截图尺寸无效")
            if width * height > max_pixels:
                raise ImageValidationError(
                    f"截图超过像素上限（{width * height} > {max_pixels}）"
                )
            probe.verify()
        with Image.open(io.BytesIO(raw)) as image:
            image.load()
            if image.width * image.height > max_pixels:
                raise ImageValidationError("截图超过像素上限")
            if not getattr(image, "info", None) or "exif" not in image.info:
                rgb = image.convert("RGB") if image.mode != "RGB" else image.copy()
            else:
                image = ImageOps.exif_transpose(image)
                if image.width * image.height > max_pixels:
                    raise ImageValidationError("截图超过像素上限")
                rgb = image.convert("RGB")
    except ImageValidationError:
        raise
    except Exception as exc:
        raise ImageValidationError("无法解码截图，请提供有效的 PNG 或 JPEG") from exc
    return rgb


def fit_image_for_model(image: Any, *, max_pixels: int = MODEL_IMAGE_MAX_PIXELS):
    """Downscale while preserving aspect ratio; never upscales.

    Normalized coordinates (x/width, y/height) are invariant under this scale.
    Returns (Pillow image, (new_width, new_height)).
    """

    try:
        from PIL import Image
    except Exception as exc:  # pragma: no cover
        raise VelaError("image_support_unavailable", "缺少 Pillow，无法缩放截图。", 503) from exc

    width, height = image.size
    if width <= 0 or height <= 0:
        raise ImageValidationError("截图尺寸无效")
    if width * height <= max_pixels:
        return image, (width, height)
    scale = math.sqrt(float(max_pixels) / float(width * height))
    new_width = max(1, int(width * scale))
    new_height = max(1, int(height * scale))
    # Guard against floating point rounding just above the limit.
    while new_width * new_height > max_pixels and new_height > 1:
        new_height -= 1
    while new_width * new_height > max_pixels and new_width > 1:
        new_width -= 1
    resampling = getattr(Image, "Resampling", Image).LANCZOS
    resized = image.resize((new_width, new_height), resampling)
    return resized, (new_width, new_height)


def prepare_image_for_model(
    image: Any, *, max_pixels: int = MODEL_IMAGE_MAX_PIXELS
) -> Tuple[bytes, Tuple[int, int]]:
    """Return PNG bytes (fitted to the model pixel budget) and its new size.

    Repeats grounding/analyze passes over the same screenshot reuse a small
    bounded in-memory cache keyed by pixel content.
    """
    global _model_image_cache_bytes

    key = _image_cache_key(image)
    cache_key = (key, int(max_pixels)) if key is not None else None
    if cache_key is not None:
        with _model_image_cache_lock:
            cached = _model_image_cache.get(cache_key)
            if cached is not None:
                _model_image_cache.move_to_end(cache_key)
                return cached

    fitted, size = fit_image_for_model(image, max_pixels=max_pixels)
    if fitted.mode != "RGB":
        fitted = fitted.convert("RGB")
    buffer = io.BytesIO()
    fitted.save(buffer, format="PNG")
    result = (buffer.getvalue(), size)

    if cache_key is not None and len(result[0]) <= _MODEL_IMAGE_CACHE_MAX_BYTES // 4:
        with _model_image_cache_lock:
            old = _model_image_cache.pop(cache_key, None)
            if old is not None:
                _model_image_cache_bytes -= len(old[0])
            _model_image_cache[cache_key] = result
            _model_image_cache_bytes += len(result[0])
            while (
                len(_model_image_cache) > _MODEL_IMAGE_CACHE_MAX_ITEMS
                or _model_image_cache_bytes > _MODEL_IMAGE_CACHE_MAX_BYTES
            ):
                _, evicted = _model_image_cache.popitem(last=False)
                _model_image_cache_bytes -= len(evicted[0])
    return result


def image_size_from_base64(value: Any) -> Optional[Tuple[int, int]]:
    """Return pixel dimensions from PNG/JPEG headers without decoding pixels."""
    raw = decode_base64_value(value, field_name="screenshot_base64")
    try:
        from PIL import Image
        with Image.open(io.BytesIO(raw)) as probe:
            if probe.format not in ("PNG", "JPEG"):
                return None
            width, height = probe.size
            return (int(width), int(height)) if width > 0 and height > 0 else None
    except Exception:
        return None


def normalize_ratio(value: float, extent: int) -> float:
    """Convert an extent-relative pixel coordinate to a 0..1 ratio."""

    if extent <= 0:
        raise ValueError("extent must be positive")
    return float(value) / float(extent)


def image_to_data_url(image_png: bytes) -> str:
    return "data:image/png;base64," + base64.b64encode(image_png).decode("ascii")
