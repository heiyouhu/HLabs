"""Gateway operations, model dependencies and per-request metrics."""

from __future__ import annotations

import logging
import os
from service.fusion import ModelLeases
import time
from typing import Optional

from service import __version__
from service.asr_engine import ASREngine, decode_asr_request
from service.cloud_client import CloudClient
from service.config import DESKFORGE_MODEL_NAME
from service.errors import VelaError
from service.llama_client import LlamaClient
from service.llama_supervisor import LlamaSupervisor
from service.metrics import Metrics
from service.planner import Planner
from service.request_validation import normalize_context, read_screenshot


class GatewayService:
    """Business logic shared by the HTTP handler; all methods are thread-safe."""

    def __init__(
        self,
        config: dict,
        *,
        mock_llama_url: Optional[str] = None,
        logger=None,
    ):
        self.config = config
        self.logger = logger or logging.getLogger("vela.gateway")
        self.metrics = Metrics()
        self.started_at = time.monotonic()
        self.asr_engine = ASREngine(config["models"]["asr_dir"], logger=self.logger)
        self.supervisor = LlamaSupervisor(config, mock_url=mock_llama_url, logger=self.logger)
        if mock_llama_url:
            base_url = mock_llama_url
        else:
            base_url = "http://%s:%s" % (
                config["llama"]["host"],
                config["llama"]["port"],
            )
        self.llama_client = LlamaClient(
            base_url,
            model=config["llama"]["alias"],
            timeout=float(config["agent"]["plan_timeout_sec"]),
            logger=self.logger,
        )
        self.cloud_client = CloudClient()
        self.planner = Planner(
            llama=self.llama_client,
            cloud_client=self.cloud_client,
            config=config,
            metrics=self.metrics,
            logger=self.logger,
        )

        self.leases = ModelLeases(self) if os.getenv("HLABS_FUSION") == "1" and not mock_llama_url else None

    def start_background(self) -> None:
        if self.leases:
            self.leases.start()
            return
        self.asr_engine.start()
        self.supervisor.start()

    def close(self) -> None:
        if self.leases:
            self.leases.stop.set()
        self.supervisor.close()
        self.asr_engine.close()

    def health(self) -> dict:
        asr_status = self.asr_engine.status()
        deskforge_status = self.supervisor.status()
        if self.leases:
            if "voice" in self.leases.asleep:
                asr_status["state"] = "sleeping"
            if "vision" in self.leases.asleep:
                deskforge_status["state"] = "sleeping"
        both_ready = asr_status.get("state") == "ready" and deskforge_status.get("state") == "ready"
        return {
            "status": "ok" if both_ready else "degraded",
            "app": "vela-gateway",
            "version": __version__,
            "models": {
                "asr": asr_status,
                "deskforge": deskforge_status,
            },
            "uptime_s": round(time.monotonic() - self.started_at, 3),
        }

    def metrics_snapshot(self) -> dict:
        return self.metrics.snapshot()

    def handle_api(self, op: str, request_id: str, payload: dict) -> dict:
        if self.leases:
            return self.leases.handle(op, request_id, payload)
        return self.dispatch(op, request_id, payload)

    def dispatch(self, op: str, request_id: str, payload: dict) -> dict:
        started = time.perf_counter()
        try:
            if op == "asr":
                result = self._handle_asr(payload)
            elif op == "quick_chat":
                result = self.planner.quick_chat(request_id, payload)
            elif op == "plan":
                result = self.planner.plan(request_id, payload)
            elif op == "ground":
                result = self._handle_ground(payload)
            elif op == "analyze":
                result = self._handle_analyze(payload)
            else:  # pragma: no cover - guarded by the route table
                raise VelaError("not_found", "未找到该端点", 404)
        except VelaError as exc:
            elapsed = (time.perf_counter() - started) * 1000.0
            self.metrics.record(op, elapsed, error=True, code=exc.code)
            self.metrics.record_error(elapsed, exc.code)
            self.logger.warning(
                "request_id=%s op=%s status=%d error_code=%s latency_ms=%.2f",
                request_id,
                op,
                exc.status,
                exc.code,
                elapsed,
            )
            raise
        except Exception as exc:  # never echo unexpected exception messages
            elapsed = (time.perf_counter() - started) * 1000.0
            self.metrics.record(op, elapsed, error=True, code="internal_error")
            self.metrics.record_error(elapsed, "internal_error")
            self.logger.error(
                "request_id=%s op=%s status=500 error_code=internal_error exception_type=%s latency_ms=%.2f",
                request_id,
                op,
                type(exc).__name__,
                elapsed,
            )
            raise VelaError("internal_error", "网关内部错误，请稍后重试。", 500) from None
        elapsed = (time.perf_counter() - started) * 1000.0
        self.metrics.record(op, elapsed, error=False)
        route = result.get("route", op) if isinstance(result, dict) else op
        self.logger.info(
            "request_id=%s route=%s status=200 latency_ms=%.2f",
            request_id,
            route,
            elapsed,
        )
        return result

    def _handle_asr(self, payload: dict) -> dict:
        limits = self.config["limits"]
        started = time.perf_counter()
        pcm, language, partial, _duration = decode_asr_request(
            payload,
            max_encoded_bytes=int(limits["max_audio_base64_bytes"]),
            min_seconds=float(limits["min_audio_seconds"]),
            max_seconds=float(limits["max_audio_seconds"]),
        )
        result = self.asr_engine.transcribe(pcm, language, partial=partial)
        result["latency_ms"] = round((time.perf_counter() - started) * 1000.0, 3)
        return result

    def _handle_ground(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise VelaError("invalid_request", "请求 JSON 顶层必须是对象", 400)
        started = time.perf_counter()
        image = read_screenshot(
            payload.get("screenshot_base64"),
            max_pixels=int(self.config["limits"]["max_screenshot_pixels"]),
            required_for="定位界面目标",
        )
        action = payload.get("action")
        grounding = self.planner.ground(
            image, payload.get("instruction"), "click" if action is None else action,
            record_metrics=False,
        )
        return {
            "type": grounding.type,
            "nx": grounding.nx,
            "ny": grounding.ny,
            "raw": grounding.raw,
            "latency_ms": round((time.perf_counter() - started) * 1000.0, 3),
            "model": DESKFORGE_MODEL_NAME,
        }

    def _handle_analyze(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise VelaError("invalid_request", "请求 JSON 顶层必须是对象", 400)
        started = time.perf_counter()
        image = read_screenshot(
            payload.get("screenshot_base64"),
            max_pixels=int(self.config["limits"]["max_screenshot_pixels"]),
            required_for="屏幕分析",
        )
        raw_question = payload.get("question")
        if raw_question is None:
            question = "屏幕上有什么？"
        elif not isinstance(raw_question, str):
            raise VelaError("invalid_request", "question 必须是字符串", 400)
        else:
            question = raw_question.strip() or "屏幕上有什么？"
        if len(question) > 4000:
            raise VelaError("invalid_request", "question 超过 4000 字符上限", 400)
        context = normalize_context(payload.get("context"))
        summary = self.planner.analyze(image, question, context, record_metrics=False)
        return {
            "summary": summary,
            "latency_ms": round((time.perf_counter() - started) * 1000.0, 3),
            "model": DESKFORGE_MODEL_NAME,
            "route": "deskforge",
        }

    def self_test(self) -> dict:
        """Run live inference checks against both local models without external files."""
        import io
        import subprocess
        import tempfile
        import wave
        from PIL import Image, ImageDraw

        checks: list[dict] = []

        # 1. Grounding on a synthetic high-contrast login button (top-left quadrant).
        image = Image.new("RGB", (800, 500), (248, 249, 252))
        draw = ImageDraw.Draw(image)
        draw.rectangle((90, 100, 330, 160), fill=(242, 244, 248), outline=(200, 204, 214), width=2)
        draw.rectangle((90, 180, 330, 236), fill=(36, 108, 238))
        draw.text((160, 202), "LOGIN", fill=(255, 255, 255))
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        ground_ok = False
        ground_ms = 0.0
        ground_point = None
        try:
            g_start = time.perf_counter()
            grounding = self.planner.ground(image, "蓝色的 Login 登录按钮", "click", record_metrics=False)
            ground_ms = (time.perf_counter() - g_start) * 1000.0
            ground_point = {"nx": grounding.nx, "ny": grounding.ny}
            ground_ok = (0.06 <= grounding.nx <= 0.48) and (0.30 <= grounding.ny <= 0.54)
        except Exception as exc:
            ground_ms = 0.0
        checks.append({
            "name": "deskforge_ground",
            "label": "视觉定位",
            "ok": ground_ok,
            "latency_ms": round(ground_ms, 1),
            "detail": "坐标落在按钮区域内" if ground_ok else "未能在预期区域定位按钮",
        })

        # 2. Local chat / text planner round-trip.
        chat_ok = False
        chat_ms = 0.0
        try:
            c_start = time.perf_counter()
            reply = self.planner._local_chat(
                text="请只回复两个字：正常",
                history=[],
                context={"app_name": "Jarvis"},
                max_tokens=32,
            )
            chat_ms = (time.perf_counter() - c_start) * 1000.0
            chat_ok = len(reply.strip()) > 0
        except Exception:
            chat_ok = False
        checks.append({
            "name": "deskforge_chat",
            "label": "本地文本推理",
            "ok": chat_ok,
            "latency_ms": round(chat_ms, 1),
            "detail": "DeskForge 已返回文本回复" if chat_ok else "DeskForge 文本推理失败",
        })

        # 3. Synthesize real Chinese speech with macOS `say` and transcribe via Qwen3-ASR.
        asr_ok = False
        asr_ms = 0.0
        asr_detail = "未找到 say 或 afconvert"
        try:
            with tempfile.TemporaryDirectory(prefix="vela-selftest-") as tmp:
                aiff = f"{tmp}/voice.aiff"
                wav = f"{tmp}/voice.wav"
                subprocess.run(["/usr/bin/say", "-v", "Tingting", "你好世界", "-o", aiff], check=True, timeout=15, capture_output=True)
                subprocess.run(["/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff, wav], check=True, timeout=15, capture_output=True)
                with wave.open(wav, "rb") as wf:
                    pcm = wf.readframes(wf.getnframes())
                a_start = time.perf_counter()
                asr_result = self.asr_engine.transcribe(pcm, "zh", partial=False)
                asr_ms = (time.perf_counter() - a_start) * 1000.0
                text = (asr_result.get("text") or "").replace(" ", "").lower()
                asr_ok = ("你好" in text and "世界" in text) or len(text) >= 2
                asr_detail = f"识别结果：{asr_result.get('text', '')}" if asr_ok else "识别结果为空"
        except Exception as exc:
            asr_detail = f"语音自检异常：{type(exc).__name__}"
        checks.append({
            "name": "qwen3_asr",
            "label": "语音识别",
            "ok": asr_ok,
            "latency_ms": round(asr_ms, 1),
            "detail": asr_detail,
        })

        return {
            "ok": all(item["ok"] for item in checks),
            "checks": checks,
            "ground_point": ground_point,
        }
