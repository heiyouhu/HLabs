#!/usr/bin/env python3
"""Real-model integration tests.

Skipped unless VELA_REAL_MODEL_TESTS=1. VELA_TEST_SAMPLES must point to a
directory containing zh.wav, en.wav, mixed.wav and ui_login.png.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from service.tests.support import (
    GatewayProcess,
    MockServer,
    b64,
    free_port,
    socket_is_closed,
)

REAL_ENABLED = os.environ.get("VELA_REAL_MODEL_TESTS") == "1"


def _process_rows():
    output = subprocess.check_output(
        ["ps", "-axo", "pid=,ppid=,rss=,comm="], text=True, stderr=subprocess.DEVNULL
    )
    rows = []
    for line in output.splitlines():
        parts = line.strip().split(None, 3)
        if len(parts) < 4:
            continue
        try:
            rows.append({"pid": int(parts[0]), "ppid": int(parts[1]), "rss_kb": int(parts[2]), "command": parts[3]})
        except ValueError:
            continue
    return rows


def process_tree_memory(root_pid: int) -> dict:
    rows = _process_rows()
    by_parent = {}
    by_pid = {}
    for row in rows:
        by_parent.setdefault(row["ppid"], []).append(row)
        by_pid[row["pid"]] = row
    selected = []
    queue = [root_pid]
    seen = set()
    while queue:
        pid = queue.pop(0)
        if pid in seen:
            continue
        seen.add(pid)
        row = by_pid.get(pid)
        if row is None:
            continue
        selected.append(row)
        for child in by_parent.get(pid, []):
            queue.append(child["pid"])
    llama_rows = [
        row for row in selected if row["pid"] != root_pid and "llama-server" in row["command"]
    ]
    total_kb = sum(row["rss_kb"] for row in selected)
    return {
        "gateway_pid": root_pid,
        "processes": [
            {
                "pid": row["pid"],
                "rss_mb": round(row["rss_kb"] / 1024.0, 1),
                "command": Path(row["command"]).name,
            }
            for row in selected
        ],
        "llama_server_rss_mb": round(sum(row["rss_kb"] for row in llama_rows) / 1024.0, 1),
        "combined_rss_mb": round(total_kb / 1024.0, 1),
    }


@unittest.skipUnless(REAL_ENABLED, "设置 VELA_REAL_MODEL_TESTS=1 后才运行真实模型测试")
class RealModelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        samples_value = os.environ.get("VELA_TEST_SAMPLES", "").strip()
        if not samples_value:
            raise unittest.SkipTest("设置 VELA_TEST_SAMPLES 指向真实样例目录")
        cls.samples = Path(samples_value).expanduser().resolve()
        missing = [
            name
            for name in ("zh.wav", "en.wav", "mixed.wav", "ui_login.png")
            if not (cls.samples / name).is_file()
        ]
        if missing:
            raise unittest.SkipTest("样例缺失: " + ", ".join(missing))
        cls.results = {
            "health": {},
            "asr": {},
            "ground": {},
            "plans": {},
            "analyze": {},
            "chat": {},
            "cloud": {},
        }
        cls.cloud = MockServer("cloud")
        cls.cloud_secret = "sk-real-cloud-mock-SECRET-a8b627"
        cls.llama_port = free_port()
        cls.gateway_port = free_port()
        cls.gateway = GatewayProcess(
            port=cls.gateway_port,
            config_overrides={
                "service": {"host": "127.0.0.1", "port": cls.gateway_port},
                "llama": {
                    "host": "127.0.0.1",
                    "port": cls.llama_port,
                    "startup_timeout_sec": 120,
                },
                "agent": {"plan_timeout_sec": 90, "max_grounding_retries": 1, "max_actions": 8},
            },
            wait_for_ok=True,
            health_timeout=200.0,
        )
        cls.started_at = time.time()
        cls.startup_s = cls.gateway.ready_after_s
        cls.results["startup_s"] = round(cls.startup_s, 3)
        cls.results["health_at_ready"] = cls.gateway.health_at_ready
        cls.shot_b64 = b64((cls.samples / "ui_login.png").read_bytes())
        cls.capture = {
            "origin_x": 0,
            "origin_y": 0,
            "width_points": 1280,
            "height_points": 800,
            "scale": 1,
        }
        cls.results["memory_after_startup"] = process_tree_memory(cls.gateway.proc.pid)

    @classmethod
    def tearDownClass(cls):
        gateway = getattr(cls, "gateway", None)
        if gateway is None:
            return
        summary = None
        try:
            if gateway.proc is not None and gateway.proc.poll() is None:
                cls.results["memory_before_shutdown"] = process_tree_memory(gateway.proc.pid)
            try:
                cls.cloud.close()
            except Exception:
                pass
            gateway.stop()
            cleanup = {
                "gateway_port": cls.gateway_port,
                "llama_port": cls.llama_port,
                "gateway_port_closed": socket_is_closed(cls.gateway_port),
                "llama_port_closed": socket_is_closed(cls.llama_port),
            }
            cls.results["cleanup"] = cleanup
            cls.results["cloud_mock_passed"] = bool(getattr(cls, "cloud_mock_passed", False))
            cls.results["total_test_elapsed_s"] = round(time.time() - cls.started_at, 3)
            summary = cls.results
        finally:
            gateway.cleanup()
            print("REAL_TEST_METRICS_JSON=" + json.dumps(summary or cls.results, ensure_ascii=False), flush=True)
        cleanup = cls.results.get("cleanup", {})
        if not cleanup.get("gateway_port_closed", False) or not cleanup.get("llama_port_closed", False):
            raise AssertionError("真实测试结束后端口/子进程未清理干净: %r" % cleanup)

    def setUp(self):
        self.cloud.state.reset()

    def cloud_cfg(self, **overrides):
        config = {
            "enabled": True,
            "base_url": self.cloud.url + "/v1",
            "api_key": self.cloud_secret,
            "model": "cloud-mock-model",
            "send_screenshot": False,
        }
        config.update(overrides)
        return config

    def _record(self, bucket, name, value):
        self.results[bucket][name] = value

    def test_01_health_is_fully_ready(self):
        status, body, _ = self.gateway.request("GET", "/health")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["status"], "ok", body)
        self.assertEqual(body["app"], "vela-gateway")
        self.assertEqual(body["version"], "1.0.0")
        self.assertEqual(body["models"]["asr"]["state"], "ready")
        self.assertEqual(body["models"]["asr"]["model"], "Qwen3-ASR-0.6B-8bit")
        self.assertEqual(body["models"]["deskforge"]["state"], "ready")
        self.assertEqual(body["models"]["deskforge"]["model"], "DeskForge-Gemma4-E4B")
        self.assertIsInstance(body["uptime_s"], (int, float))
        self._record("health", "ready", body)
        print("REAL_HEALTH_READY startup_s=%.2f" % self.startup_s, flush=True)

    def test_02_real_asr_zh_en_mixed(self):
        expectations = {
            "zh": {
                "language": "zh",
                "contains_any": ("语音识别", "今天天气", "本地"),
                "ascii_words": False,
                "cjk": True,
            },
            "en": {
                "language": "en",
                "contains_any": ("speech recognition", "apple silicon", "local speech"),
                "ascii_words": True,
                "cjk": False,
            },
            "mixed": {
                "language": "zh",
                "contains_any": ("Finder", "Settings"),
                "ascii_words": True,
                "cjk": True,
            },
        }
        for name, expected in expectations.items():
            with self.subTest(sample=name):
                payload = {
                    "audio_wav_base64": b64((self.samples / (name + ".wav")).read_bytes()),
                    "language": "auto",
                    "partial": False,
                }
                started = time.perf_counter()
                status, body, _ = self.gateway.request("POST", "/v1/asr", payload, timeout=120)
                wall_ms = round((time.perf_counter() - started) * 1000.0, 2)
                self.assertEqual(status, 200, body)
                text = body["text"]
                self.assertTrue(text.strip())
                self.assertEqual(body["language"], expected["language"], body)
                self.assertEqual(body["model"], "Qwen3-ASR-0.6B-8bit")
                lower = text.lower()
                self.assertTrue(
                    any(token.lower() in lower for token in expected["contains_any"]),
                    "unexpected transcription: %r" % text,
                )
                if expected["cjk"]:
                    self.assertRegex(text, r"[\u3400-\u9fff]")
                if expected["ascii_words"]:
                    self.assertRegex(text, r"[A-Za-z]{3,}")
                self._record(
                    "asr",
                    name,
                    {
                        "text": text,
                        "language": body["language"],
                        "latency_ms": body["latency_ms"],
                        "wall_ms": wall_ms,
                    },
                )
                print(
                    "REAL_ASR %s latency_ms=%.2f language=%s text=%s"
                    % (name, body["latency_ms"], body["language"], json.dumps(text, ensure_ascii=False)),
                    flush=True,
                )

    def test_03_real_ground_login_button(self):
        payload = {
            "screenshot_base64": self.shot_b64,
            "instruction": "登录按钮",
            "action": "click",
        }
        started = time.perf_counter()
        status, body, _ = self.gateway.request("POST", "/v1/ground", payload, timeout=120)
        wall_ms = round((time.perf_counter() - started) * 1000.0, 2)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["type"], "click")
        self.assertEqual(body["model"], "DeskForge-Gemma4-E4B")
        self.assertGreaterEqual(body["nx"], 0.63)
        self.assertLessEqual(body["nx"], 0.87)
        self.assertGreaterEqual(body["ny"], 0.61)
        self.assertLessEqual(body["ny"], 0.80)
        self.assertIn("click", body["raw"])
        self.assertRegex(body["raw"], r"x\s*=\s*[0-9.]+")
        self.assertIsInstance(body["latency_ms"], (int, float))
        self._record(
            "ground",
            "login_button",
            {
                "nx": body["nx"],
                "ny": body["ny"],
                "raw": body["raw"],
                "latency_ms": body["latency_ms"],
                "wall_ms": wall_ms,
            },
        )
        print(
            "REAL_GROUND login_button nx=%.4f ny=%.4f latency_ms=%.2f raw=%s"
            % (body["nx"], body["ny"], body["latency_ms"], json.dumps(body["raw"], ensure_ascii=False)),
            flush=True,
        )

    def test_04_real_plan_rules_and_ground_click(self):
        status, body, _ = self.gateway.request(
            "POST", "/v1/plan", {"text": "向下滚动五行"}, timeout=30
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "rules")
        self.assertEqual(body["actions"][0]["type"], "scroll")
        self.assertEqual(body["actions"][0]["params"], {"delta_y": -5})
        self.assertFalse(body["requires_confirmation"])
        self._record("plans", "scroll_rule", body)
        status, body, _ = self.gateway.request(
            "POST", "/v1/plan", {"text": "打开 Safari"}, timeout=30
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "rules")
        self.assertEqual(body["actions"][0]["type"], "open_app")
        self.assertEqual(body["actions"][0]["params"], {"name": "Safari"})
        self.assertTrue(body["requires_confirmation"])
        self._record("plans", "open_app_rule", body)

        payload = {
            "text": "点击登录按钮",
            "screenshot_base64": self.shot_b64,
            "capture": self.capture,
        }
        started = time.perf_counter()
        status, body, _ = self.gateway.request("POST", "/v1/plan", payload, timeout=120)
        wall_ms = round((time.perf_counter() - started) * 1000.0, 2)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "rules")
        self.assertEqual(body["intent"], "ground_click")
        self.assertEqual(body["model"], "DeskForge-Gemma4-E4B")
        self.assertTrue(body["requires_confirmation"])
        self.assertTrue(body["actions"])
        action = body["actions"][0]
        self.assertEqual(action["type"], "click")
        self.assertGreaterEqual(action["params"]["nx"], 0.63)
        self.assertLessEqual(action["params"]["nx"], 0.87)
        self.assertGreaterEqual(action["params"]["ny"], 0.61)
        self.assertLessEqual(action["params"]["ny"], 0.80)
        self.assertIn("pyautogui.", action["grounding"]["raw"])
        self._record("plans", "ground_click_rule", {**body, "wall_ms": wall_ms})
        print(
            "REAL_PLAN ground_click latency_ms=%.2f nx=%.4f ny=%.4f raw=%s"
            % (
                body["latency_ms"],
                action["params"]["nx"],
                action["params"]["ny"],
                json.dumps(action["grounding"]["raw"], ensure_ascii=False),
            ),
            flush=True,
        )

        status, body, _ = self.gateway.request(
            "POST", "/v1/plan", {"text": "隐藏界面"}, timeout=30
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["actions"][0]["type"], "hide_ui")
        self.assertFalse(body["requires_confirmation"])
        self._record("plans", "hide_rule", {"route": body["route"], "actions": body["actions"]})

    def test_05_real_analyze_and_read_screen_plan(self):
        context = {
            "app_name": "Vela Test",
            "window_title": "Login",
            "ax_summary": "text “Sign in”; button “Login”; button “Cancel”",
        }
        analyze_payload = {
            "screenshot_base64": self.shot_b64,
            "question": "屏幕上有什么？",
            "context": context,
        }
        started = time.perf_counter()
        status, body, _ = self.gateway.request("POST", "/v1/analyze", analyze_payload, timeout=120)
        wall_ms = round((time.perf_counter() - started) * 1000.0, 2)
        self.assertEqual(status, 200, body)
        summary = body["summary"]
        self.assertTrue(summary.strip())
        self.assertIn("登录", summary)
        self.assertEqual(body["route"], "deskforge")
        self.assertEqual(body["model"], "DeskForge-Gemma4-E4B")
        self._record(
            "analyze",
            "endpoint",
            {"summary": summary, "latency_ms": body["latency_ms"], "wall_ms": wall_ms},
        )
        print(
            "REAL_ANALYZE latency_ms=%.2f summary=%s"
            % (body["latency_ms"], json.dumps(summary, ensure_ascii=False)),
            flush=True,
        )

        read_payload = {
            "text": "读屏",
            "screenshot_base64": self.shot_b64,
            "context": context,
        }
        started = time.perf_counter()
        status, body, _ = self.gateway.request("POST", "/v1/plan", read_payload, timeout=120)
        wall_ms = round((time.perf_counter() - started) * 1000.0, 2)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["intent"], "read_screen")
        self.assertEqual(body["route"], "deskforge")
        self.assertEqual(body["actions"], [])
        self.assertFalse(body["requires_confirmation"])
        self.assertIn("登录", body["spoken"])
        self._record("plans", "read_screen", {**body, "wall_ms": wall_ms})
        print(
            "REAL_PLAN read_screen latency_ms=%.2f spoken=%s"
            % (body["latency_ms"], json.dumps(body["spoken"], ensure_ascii=False)),
            flush=True,
        )

    def test_06_real_local_chat_and_cloud_mock(self):
        started = time.perf_counter()
        status, body, _ = self.gateway.request(
            "POST", "/v1/plan", {"text": "你好，请用一句话介绍你自己。"}, timeout=120
        )
        wall_ms = round((time.perf_counter() - started) * 1000.0, 2)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "deskforge")
        self.assertEqual(body["actions"], [])
        self.assertTrue(body["spoken"].strip())
        self.assertFalse(body["requires_confirmation"])
        self._record(
            "chat",
            "local_simple",
            {
                "spoken": body["spoken"],
                "latency_ms": body["latency_ms"],
                "wall_ms": wall_ms,
            },
        )
        print(
            "REAL_CHAT latency_ms=%.2f spoken=%s"
            % (body["latency_ms"], json.dumps(body["spoken"], ensure_ascii=False)),
            flush=True,
        )

        # Mock cloud success: no real network, a structured action comes back.
        cloud_plan = {
            "spoken": "云端 mock 已生成计划。",
            "actions": [
                {
                    "type": "move",
                    "description": "将鼠标移到屏幕中间",
                    "params": {"nx": 0.5, "ny": 0.5},
                    "dangerous": False,
                }
            ],
        }
        self.cloud.state.responder = lambda payload: json.dumps(cloud_plan, ensure_ascii=False)
        complex_text = "请帮我规划一下接下来的步骤，然后整理成计划。"
        status, body, _ = self.gateway.request(
            "POST",
            "/v1/plan",
            {"text": complex_text, "cloud": self.cloud_cfg()},
            timeout=30,
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "cloud", body)
        self.assertEqual(body["model"], "cloud-mock-model")
        self.assertEqual(body["spoken"], "云端 mock 已生成计划。")
        self.assertEqual(len(body["actions"]), 1)
        self.assertEqual(body["actions"][0]["type"], "move")
        self.assertFalse(body["requires_confirmation"])
        self.assertEqual(len(self.cloud.state.requests), 1)
        self.assertEqual(
            self.cloud.state.requests[0]["headers"].get("authorization"),
            "Bearer " + self.cloud_secret,
        )
        cloud_payload_text = json.dumps(self.cloud.state.requests[0]["payload"], ensure_ascii=False)
        self.assertNotIn(self.cloud_secret, cloud_payload_text)
        self.assertNotIn(self.cloud_secret, json.dumps(body, ensure_ascii=False))
        self._record(
            "cloud",
            "mock_success",
            {"route": body["route"], "actions": body["actions"], "latency_ms": body["latency_ms"]},
        )

        # routing_preference=local must never reach the mock cloud.
        before_cloud = len(self.cloud.state.requests)
        local_text = "请帮我规划一下今天的任务，然后整理成步骤。"
        status, body, _ = self.gateway.request(
            "POST",
            "/v1/plan",
            {"text": local_text, "cloud": self.cloud_cfg(), "routing_preference": "local"},
            timeout=120,
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "deskforge")
        self.assertTrue(body["spoken"].strip())
        self.assertEqual(len(self.cloud.state.requests), before_cloud)
        self._record(
            "chat",
            "local_complex_preference",
            {"spoken": body["spoken"], "latency_ms": body["latency_ms"]},
        )

        # Force the mock cloud to fail: the real local model must answer and say so.
        self.cloud.state.responder = lambda payload: (500, {"error": {"message": "mock cloud down"}})
        started = time.perf_counter()
        status, body, _ = self.gateway.request(
            "POST",
            "/v1/plan",
            {"text": complex_text, "cloud": self.cloud_cfg()},
            timeout=120,
        )
        wall_ms = round((time.perf_counter() - started) * 1000.0, 2)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "fallback")
        self.assertTrue(body["spoken"].startswith("云端暂不可用，已改用本地模型回答。"), body["spoken"])
        self.assertEqual(body["actions"], [])
        self.assertEqual(body["model"], "DeskForge-Gemma4-E4B")
        self.assertTrue(body["spoken"].strip())
        self.assertGreater(len(body["spoken"]), len("云端暂不可用，已改用本地模型回答。"))
        self.assertEqual(len(self.cloud.state.requests), before_cloud + 1)
        self.assertNotIn(self.cloud_secret, json.dumps(body, ensure_ascii=False))
        self._record(
            "cloud",
            "mock_fallback_local",
            {
                "route": body["route"],
                "spoken": body["spoken"],
                "latency_ms": body["latency_ms"],
                "wall_ms": wall_ms,
            },
        )
        print(
            "REAL_CLOUD_FALLBACK route=%s latency_ms=%.2f spoken=%s"
            % (body["route"], body["latency_ms"], json.dumps(body["spoken"], ensure_ascii=False)),
            flush=True,
        )
        type(self).cloud_mock_passed = True


if __name__ == "__main__":
    unittest.main(verbosity=2)
