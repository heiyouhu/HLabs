"""Qwen3-ASR MLX engine and strict WAV request validation.

The MLX/Pillow dependencies are imported lazily. Model loading happens in a
background thread and inference is serialized with a priority queue.
"""

from __future__ import annotations

import array
import base64
import binascii
import io
import re
import sys
import threading
import time
import wave
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any, Optional, Tuple

from service.asr_queue import ASRQueue
from service.config import ASR_MODEL_NAME, MAX_AUDIO_BASE64_BYTES
from service.errors import VelaError


def _app_hint(text: str, directory: Path = Path("/Applications")) -> tuple[str, str] | None:
    """Offer one installed name for a second acoustic pass, never replace by similarity."""
    if len(text) > 240 or not re.search(r"打开|启动|切换到|\b(?:open|launch|switch to)\b", text, re.I):
        return None
    from service.rules import is_complex_request, single_command

    rule = single_command(text, complex_request=is_complex_request(text))
    if not rule or rule.action_type not in ("open_app", "switch_app"):
        return None
    name = rule.params["name"]
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9 ]{6,31}", name):
        return None
    key = name.lower().replace(" ", "")
    candidates = []
    for path in directory.glob("*.app"):
        if not re.fullmatch(r"[A-Za-z][A-Za-z0-9 ]{6,31}", path.stem):
            continue
        other = path.stem.lower().replace(" ", "")
        if key == other:
            return None
        if " " in path.stem and SequenceMatcher(None, key, other).ratio() >= 0.77:
            candidates.append(path.stem)
    return (name, candidates[0]) if len(candidates) == 1 else None


def _refine_app_name(model, audio, language: str, text: str) -> str:
    hint = _app_hint(text)
    if not hint:
        return text
    original, installed = hint
    result = model.generate(audio, language=_qwen_language(language), hotwords=[installed], verbose=False)
    revised = getattr(result, "text", "").strip()
    # Both passes must agree on everything except the app name, including
    # command count, negations and other spoken content.
    def compact(value: str) -> str:
        return "".join(value.casefold().split())
    expected = compact(text).replace(compact(original), compact(installed))
    return revised if compact(revised) == expected else text


class AudioValidationError(ValueError):
    pass


def normalize_language(value: Any) -> str:
    if value is None:
        return "auto"
    if not isinstance(value, str):
        raise VelaError("invalid_request", "language 只支持 auto、zh、en", 400)
    lowered = value.strip().lower()
    if lowered in ("", "auto"):
        return "auto"
    if lowered in ("zh", "zh-cn", "zh_cn", "chinese", "中文"):
        return "zh"
    if lowered in ("en", "en-us", "en_us", "english"):
        return "en"
    raise VelaError("invalid_request", "language 只支持 auto、zh、en", 400)


def _qwen_language(language: str) -> Optional[str]:
    if language == "zh":
        return "Chinese"
    if language == "en":
        return "English"
    return None


def _detected_to_code(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    lowered = value.strip().lower()
    if not lowered:
        return None
    if "chinese" in lowered or "mandarin" in lowered or lowered in ("zh", "zh-cn", "zh_cn"):
        return "zh"
    if "english" in lowered or lowered in ("en", "en-us", "en_us"):
        return "en"
    return None


def _infer_language(text: str) -> str:
    if re.search(r"[\u3400-\u4dbf\u4e00-\u9fff]", text):
        return "zh"
    return "en"


def validate_wav_bytes(
    raw: bytes,
    *,
    min_seconds: float = 0.25,
    max_seconds: float = 45.0,
) -> Tuple[bytes, float]:
    """Validate PCM16 / 16 kHz / mono WAV and return (canonical PCM data, duration)."""

    if not isinstance(raw, (bytes, bytearray)) or not raw:
        raise AudioValidationError("WAV 数据为空")
    if len(raw) < 12 or raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        raise AudioValidationError("音频不是有效的 RIFF/WAVE 文件")
    try:
        with wave.open(io.BytesIO(bytes(raw)), "rb") as reader:
            if reader.getcomptype() != "NONE":
                raise AudioValidationError("WAV 必须是无压缩 PCM")
            if reader.getnchannels() != 1:
                raise AudioValidationError("WAV 必须是单声道")
            if reader.getsampwidth() != 2:
                raise AudioValidationError("WAV 必须是 16-bit PCM")
            if reader.getframerate() != 16000:
                raise AudioValidationError("WAV 采样率必须是 16 kHz")
            frame_count = reader.getnframes()
            if frame_count <= 0:
                raise AudioValidationError("WAV 没有音频帧")
            duration = float(frame_count) / 16000.0
            if duration < min_seconds:
                raise AudioValidationError(
                    f"音频过短（{duration:.2f} 秒），要求 {min_seconds:.2f}–{max_seconds:g} 秒"
                )
            if duration > max_seconds:
                raise AudioValidationError(
                    f"音频过长（{duration:.2f} 秒），要求 {min_seconds:.2f}–{max_seconds:g} 秒"
                )
            pcm = reader.readframes(frame_count)
    except AudioValidationError:
        raise
    except (wave.Error, EOFError, OSError, ValueError) as exc:
        raise AudioValidationError("WAV 文件损坏或格式不受支持") from exc
    if len(pcm) != frame_count * 2:
        raise AudioValidationError("WAV 音频帧不完整")
    return pcm, round(duration, 4)


def pcm16_to_float32(pcm_bytes: bytes):
    """Convert little-endian PCM16 bytes to a mono float32 array in [-1, 1].

    Uses stdlib ``array`` so no numpy/mlx import is needed on non-model paths;
    mlx_audio's load_audio-equivalent scaling (1/32768) is applied here.
    """
    samples = array.array("h")
    samples.frombytes(bytes(pcm_bytes[: len(pcm_bytes) - (len(pcm_bytes) % 2)]))
    if sys.byteorder != "little":
        samples.byteswap()
    scale = 1.0 / 32768.0
    return [sample * scale for sample in samples]


def decode_audio_base64(value: Any, *, max_encoded_bytes: int = MAX_AUDIO_BASE64_BYTES) -> bytes:
    if not isinstance(value, str) or not value.strip():
        raise VelaError("invalid_audio", "audio_wav_base64 必须是非空 base64 字符串", 400)
    compact = "".join(value.split())
    if len(compact) > max_encoded_bytes:
        raise VelaError("audio_too_large", "音频 base64 超过 12 MiB 上限", 413)
    try:
        encoded = compact.encode("ascii")
        raw = base64.b64decode(encoded, validate=True)
    except (UnicodeEncodeError, binascii.Error, ValueError) as exc:
        raise VelaError("invalid_audio", "audio_wav_base64 不是有效的 base64", 400) from exc
    if not raw:
        raise VelaError("invalid_audio", "音频解码后为空", 400)
    return raw


def decode_asr_request(
    payload: Any,
    *,
    max_encoded_bytes: int = MAX_AUDIO_BASE64_BYTES,
    min_seconds: float = 0.25,
    max_seconds: float = 45.0,
) -> Tuple[bytes, str, bool, float]:
    """Validate a /v1/asr payload without touching the model.

    Returns (pcm16_bytes, language, partial, duration_seconds).
    """

    if not isinstance(payload, dict):
        raise VelaError("invalid_request", "请求 JSON 顶层必须是对象", 400)
    if "audio_wav_base64" not in payload:
        raise VelaError("invalid_request", "缺少 audio_wav_base64 字段", 400)
    language = normalize_language(payload.get("language", "auto"))
    partial = payload.get("partial", False)
    if not isinstance(partial, bool):
        raise VelaError("invalid_request", "partial 必须是布尔值", 400)
    raw = decode_audio_base64(payload.get("audio_wav_base64"), max_encoded_bytes=max_encoded_bytes)
    try:
        pcm, duration = validate_wav_bytes(
            raw, min_seconds=min_seconds, max_seconds=max_seconds
        )
    except AudioValidationError as exc:
        raise VelaError("invalid_audio", str(exc), 400) from exc
    return pcm, language, partial, duration


class ASREngine:
    """Background Qwen3-ASR loader with serialized MLX inference."""

    def __init__(self, model_dir: Any, *, model_name: str = ASR_MODEL_NAME, logger=None):
        self.model_dir = Path(model_dir)
        self.model_name = model_name
        self._logger = logger
        self._state_lock = threading.RLock()
        self._queue = ASRQueue()
        self._state = "loading"
        self._error: Optional[str] = None
        self._model: Any = None
        self._thread: Optional[threading.Thread] = None
        self._load_seconds: Optional[float] = None
        self._closed = False

    @property
    def load_time_s(self) -> Optional[float]:
        return self._load_seconds

    def _set_state(self, state: str, error: Optional[str] = None) -> None:
        with self._state_lock:
            if self._closed:
                return
            self._state = state
            self._error = error

    def status(self) -> dict:
        with self._state_lock:
            result = {"state": self._state, "model": self.model_name}
            if self._error:
                result["error"] = self._error
            return result

    def start(self) -> None:
        """Kick off background loading; returns immediately."""

        with self._state_lock:
            if self._thread is not None and self._thread.is_alive():
                return
            if self._state == "ready" or self._closed:
                return
            if not self.model_dir.is_dir():
                self._state = "unavailable"
                self._error = "ASR 模型目录不存在"
                self._log("warning", "asr_unavailable reason=missing_directory")
                return
            if not (self.model_dir / "config.json").is_file() or not any(
                self.model_dir.glob("*.safetensors")
            ):
                self._state = "unavailable"
                self._error = "ASR 模型文件不完整（缺少 config.json 或权重）"
                self._log("warning", "asr_unavailable reason=incomplete_model_files")
                return
            self._state = "loading"
            self._error = None
            self._thread = threading.Thread(
                target=self._load_worker, name="asr-loader", daemon=True
            )
            self._thread.start()

    def _load_worker(self) -> None:
        started = time.perf_counter()
        try:
            from mlx_audio.stt import load as load_stt  # type: ignore

            model = load_stt(str(self.model_dir))
            if model is None:
                raise RuntimeError("loader returned no model")
        except ImportError as exc:
            message = f"缺少 ASR 依赖：{type(exc).__name__}: {exc}"
            self._set_state("unavailable", _safe_error(message))
            self._log("warning", f"asr_unavailable reason=missing_dependency type={type(exc).__name__}")
            return
        except Exception as exc:  # model load must never crash the gateway
            message = f"ASR 模型加载失败：{type(exc).__name__}: {exc}"
            self._set_state("error", _safe_error(message))
            self._log("warning", f"asr_load_failed error_type={type(exc).__name__}")
            return
        with self._state_lock:
            if self._closed:
                return
            self._model = model
            self._state = "ready"
            self._error = None
            self._load_seconds = round(time.perf_counter() - started, 3)
        self._log("info", f"asr_ready load_s={self._load_seconds:.3f}")

    def transcribe(
        self,
        pcm_bytes: bytes,
        language: str = "auto",
        *,
        partial: bool = False,
    ) -> dict:
        """Transcribe already-validated PCM16 data.

        Final utterances (``partial=False``) are queued ahead of pending partial
        requests so speaking pauses never wait behind stale partial snapshots.
        Audio is passed to mlx_audio as an in-memory float32 array, avoiding a
        temporary WAV file and disk round-trip per utterance.
        """

        language = normalize_language(language)
        with self._queue.turn(partial=partial):
            return self._infer(pcm_bytes, language, partial=partial)

    def _infer(self, pcm_bytes: bytes, language: str, *, partial: bool = False) -> dict:
        with self._state_lock:
            state = self._state
            error = self._error
            model = self._model
        if state == "loading":
            raise VelaError("model_loading", "ASR 模型正在加载，请稍后重试。", 503)
        if state != "ready" or model is None:
            detail = f"：{error}" if error else ""
            raise VelaError("model_unavailable", f"ASR 模型不可用{detail}", 503)

        started = time.perf_counter()
        try:
            audio = pcm16_to_float32(pcm_bytes)
            try:
                import mlx.core as mx  # type: ignore

                audio_input: Any = mx.array(audio, dtype=mx.float32)
            except Exception:
                audio_input = audio
            try:
                result = model.generate(
                    audio_input, language=_qwen_language(language), verbose=False
                )
            except TypeError:
                # Some mlx_audio versions do not accept language=None.
                if language != "auto":
                    raise
                result = model.generate(audio_input, verbose=False)
        except VelaError:
            raise
        except Exception as exc:
            self._log("warning", f"asr_inference_failed error_type={type(exc).__name__}")
            raise VelaError("asr_inference_failed", "语音识别失败，请稍后重试。", 500) from exc

        text_value = getattr(result, "text", None)
        if text_value is None and isinstance(result, dict):
            text_value = result.get("text")
        text = str(text_value).strip() if text_value is not None else ""
        if not text:
            raise VelaError("no_speech", "未识别到有效语音内容，请靠近麦克风重试。", 422)
        if not partial:
            try:
                text = _refine_app_name(model, audio_input, language, text)
            except Exception as exc:
                # A missing app directory or older MLX without hotwords must
                # never invalidate a completed first pass.
                self._log("debug", f"asr_app_hint_unavailable error_type={type(exc).__name__}")
        detected_raw = getattr(result, "language", None)
        if language != "auto":
            returned_language = language
        else:
            returned_language = _detected_to_code(detected_raw) or _infer_language(text)
        return {
            "text": text,
            "language": returned_language,
            "latency_ms": round((time.perf_counter() - started) * 1000.0, 3),
            "model": self.model_name,
        }

    def close(self) -> None:
        with self._state_lock:
            self._closed = True
            self._state = "unavailable"
            self._error = "语音服务已关闭"
            self._model = None
        self._queue.close()

    def _log(self, level: str, message: str) -> None:
        if self._logger is not None:
            getattr(self._logger, level)(message)


def _safe_error(message: str) -> str:
    text = " ".join(str(message).split())
    if len(text) > 240:
        text = text[:237] + "..."
    return text
