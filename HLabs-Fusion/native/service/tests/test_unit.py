#!/usr/bin/env python3
"""Pure unit tests plus mock-llama/mock-cloud gateway HTTP tests (no models)."""

from __future__ import annotations

import base64
import io
import json
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SERVICE_DIR = ROOT / "service"
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from service.asr_engine import (
    ASREngine,
    decode_asr_request,
    normalize_language,
    validate_wav_bytes,
)
from service.cloud_client import (
    CloudClient,
    CloudConfig,
    cloud_chat_endpoint,
    parse_cloud_config,
    validate_cloud_base_url,
)
from service.config import ConfigError, load_config
from service.errors import CloudError, GroundingError, LlamaError, VelaError
from service.llama_client import (
    LlamaClient,
    parse_grounding,
)
from service.media_utils import (
    ImageValidationError,
    decode_screenshot_base64,
    fit_image_for_model,
    prepare_image_for_model,
)
from service.planner import (
    CoordinateError,
    chinese_to_number,
    is_complex_request,
    match_rule,
    parse_point,
)
from service.safety import (
    annotate_safety,
    requires_confirmation_for_actions,
    sanitize_cloud_action,
)
from service.tests.support import (
    GatewayProcess,
    MockServer,
    b64,
    free_port,
    make_png,
    make_wav,
    message_text,
    socket_is_closed,
)


class GroundingParserTests(unittest.TestCase):
    def test_accepts_supported_functions_and_formats(self):
        cases = [
            ("pyautogui.click(x=0.7312, y=0.7357)", "click", 0.7312, 0.7357),
            ("doubleClick(0.2, 0.3)", "double_click", 0.2, 0.3),
            ("pyautogui.rightClick(x=0.4, y=0.5, button='right')", "right_click", 0.4, 0.5),
            ("pyautogui.moveTo(y=0.9, x=0.1)", "move", 0.1, 0.9),
            ("click(x=0.50, y=0.25)", "click", 0.5, 0.25),
            ("```python\npyautogui.doubleClick(1, 0)\n```", "double_click", 1.0, 0.0),
            ("I will click it.\npyautogui.click(x=0.25, y=0.75)", "click", 0.25, 0.75),
        ]
        for raw, expected_type, nx, ny in cases:
            with self.subTest(raw=raw):
                result = parse_grounding(raw)
                self.assertEqual(result.type, expected_type)
                self.assertAlmostEqual(result.nx, nx, places=6)
                self.assertAlmostEqual(result.ny, ny, places=6)

    def test_raw_is_the_matched_call_and_expected_action_is_enforced(self):
        result = parse_grounding(
            "pyautogui.click(x=0.7312, y=0.7357)", expected_action="click"
        )
        self.assertEqual(result.raw, "pyautogui.click(x=0.7312, y=0.7357)")
        with self.assertRaises(GroundingError):
            parse_grounding("pyautogui.click(x=0.1, y=0.2)", expected_action="move")
        with self.assertRaises(GroundingError):
            parse_grounding("pyautogui.doubleClick(x=0.1, y=0.2)", expected_action="click")

    def test_rejects_bad_or_out_of_range_output(self):
        invalid = [
            "",
            "pyautogui.click()",
            "pyautogui.click(x=0.5)",
            "pyautogui.click(x=1.01, y=0.2)",
            "pyautogui.click(x=-0.1, y=0.2)",
            "pyautogui.click(x=nan, y=0.2)",
            '{"x": 0.5, "y": 0.5}',
            "I would click there",
            "pyautogui.click(x=0.5, y=0.5, z=0.1, x=0.99)",
        ]
        for raw in invalid:
            with self.subTest(raw=raw):
                with self.assertRaises(GroundingError):
                    parse_grounding(raw, expected_action="click")

    def test_keyword_with_quotes_does_not_steal_x_or_y(self):
        result = parse_grounding("pyautogui.click(x=0.2, y=0.4, label='x=0.9, y=0.9')")
        self.assertEqual((result.nx, result.ny), (0.2, 0.4))


class MediaUtilityTests(unittest.TestCase):
    def test_fit_image_respects_pixel_budget_and_aspect(self):
        from PIL import Image

        image = Image.new("RGB", (2400, 1600), (100, 120, 140))
        fitted, size = fit_image_for_model(image, max_pixels=2_097_152)
        self.assertLessEqual(size[0] * size[1], 2_097_152)
        self.assertGreater(size[0] * size[1], int(2_097_152 * 0.9))
        self.assertAlmostEqual(size[0] / size[1], 2400 / 1600, places=2)
        png, png_size = prepare_image_for_model(image, max_pixels=2_097_152)
        self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
        reopened = Image.open(io.BytesIO(png))
        self.assertEqual(reopened.size, png_size)
        self.assertLessEqual(reopened.width * reopened.height, 2_097_152)
        # Normalized coordinates are invariant under the fit: no pixel-based
        # translation is applied by the gateway.
        nx_original = 0.7312
        nx_fitted = (nx_original * 2400) * (size[0] / 2400) / size[0]
        self.assertAlmostEqual(nx_original, nx_fitted, places=9)

    def test_small_image_is_not_upscaled(self):
        from PIL import Image

        image = Image.new("RGB", (320, 200), (250, 250, 250))
        fitted, size = fit_image_for_model(image, max_pixels=2_097_152)
        self.assertEqual(size, (320, 200))
        self.assertEqual(fitted.size, image.size)

    def test_screenshot_decode_accepts_png_and_rejects_bad_input(self):
        png = make_png(320, 200)
        decoded = decode_screenshot_base64(b64(png), max_pixels=4_000_000)
        self.assertEqual(decoded.size, (320, 200))
        self.assertEqual(decoded.mode, "RGB")
        with self.assertRaises(ImageValidationError):
            decode_screenshot_base64(b64(png), max_pixels=20_000)
        with self.assertRaises(ImageValidationError):
            decode_screenshot_base64("@@@not-base64")
        with self.assertRaises(ImageValidationError):
            decode_screenshot_base64(b64(b"hello, not an image"))
        with self.assertRaises(ImageValidationError):
            decode_screenshot_base64(b64(png[:-20]))
        gif = io.BytesIO()
        from PIL import Image

        Image.new("RGB", (10, 10)).save(gif, format="GIF")
        with self.assertRaises(ImageValidationError):
            decode_screenshot_base64(b64(gif.getvalue()))


class ASRValidationTests(unittest.TestCase):
    def test_valid_wav_is_canonicalized_and_metadata_returned(self):
        pcm, language, partial, duration = decode_asr_request(
            {"audio_wav_base64": b64(make_wav(0.5)), "language": "zh"}
        )
        self.assertEqual(len(pcm), 16000)
        self.assertEqual(language, "zh")
        self.assertFalse(partial)
        self.assertAlmostEqual(duration, 0.5, places=3)
        self.assertEqual(normalize_language("auto"), "auto")
        self.assertEqual(normalize_language("en"), "en")
        with self.assertRaises(VelaError):
            normalize_language("fr")

    def test_audio_constraints(self):
        valid = {"audio_wav_base64": b64(make_wav(0.5))}
        self.assertTrue(decode_asr_request(valid)[0])
        bad = [
            {},
            {"audio_wav_base64": "not-base64!!!"},
            {"audio_wav_base64": b64(b"hello world")},
            {"audio_wav_base64": b64(make_wav(0.1))},
            {"audio_wav_base64": b64(make_wav(45.1))},
            {"audio_wav_base64": b64(make_wav(0.5, rate=8000))},
            {"audio_wav_base64": b64(make_wav(0.5, channels=2))},
            {"audio_wav_base64": b64(make_wav(0.5, sampwidth=1))},
            {"audio_wav_base64": b64(make_wav(0.5)), "partial": "yes"},
            {"audio_wav_base64": b64(make_wav(0.5)), "language": "fr"},
        ]
        for payload in bad:
            with self.subTest(payload=list(payload)):
                with self.assertRaises(VelaError):
                    decode_asr_request(payload)
        with self.assertRaises(VelaError) as context:
            decode_asr_request({"audio_wav_base64": "A" * (12 * 1024 * 1024 + 8)})
        self.assertEqual(context.exception.code, "audio_too_large")
        with self.assertRaises(VelaError) as context:
            decode_asr_request({"audio_wav_base64": b64(make_wav(0.1))})
        self.assertEqual(context.exception.code, "invalid_audio")

    def test_wav_edge_accepts_exact_limits(self):
        pcm, duration = validate_wav_bytes(make_wav(0.25), min_seconds=0.25, max_seconds=45)
        self.assertEqual(duration, 0.25)
        self.assertEqual(len(pcm), 8000)
        pcm, duration = validate_wav_bytes(make_wav(45), min_seconds=0.25, max_seconds=45)
        self.assertEqual(duration, 45.0)
        self.assertEqual(len(pcm), 45 * 32000)

    def test_engine_missing_model_is_unavailable_not_fatal(self):
        with tempfile.TemporaryDirectory() as td:
            engine = ASREngine(Path(td) / "missing-asr")
            engine.start()
            self.assertEqual(engine.status()["state"], "unavailable")
            self.assertIn("error", engine.status())
            with self.assertRaises(VelaError) as context:
                engine.transcribe(b"\x00\x00" * 8000, "auto")
            self.assertEqual(context.exception.code, "model_unavailable")
            self.assertEqual(context.exception.status, 503)


class SafetyTests(unittest.TestCase):
    def test_whitelist_drops_unknown_types_and_invalid_urls(self):
        action, issues = sanitize_cloud_action(
            {"type": "shell", "description": "run", "params": {"command": "ls"}}
        )
        self.assertIsNone(action)
        self.assertIn("unknown_type", issues)
        for url in ("javascript:alert(1)", "file:///etc/passwd", "ftp://example.com/x", "www.example.com", "https://"):
            with self.subTest(url=url):
                action, issues = sanitize_cloud_action(
                    {"type": "open_url", "params": {"url": url}}
                )
                self.assertIsNone(action)
                self.assertIn("invalid_url", issues)
        action, issues = sanitize_cloud_action(
            {"type": "open_url", "description": "打开文档", "params": {"url": "https://example.com/docs"}}
        )
        self.assertIsNotNone(action)
        self.assertEqual(action["params"]["url"], "https://example.com/docs")
        self.assertEqual(issues, [])

    def test_unknown_fields_are_removed_and_force_dangerous(self):
        action, issues = sanitize_cloud_action(
            {
                "type": "click",
                "description": "点击继续",
                "params": {"nx": 0.2, "ny": 0.3, "extra": "drop-me"},
                "dangerous": False,
                "script": "os.system('bad')",
            }
        )
        self.assertIsNotNone(action)
        self.assertTrue(action["dangerous"])
        self.assertIn("未知字段", action["danger_reason"])
        self.assertEqual(set(action["params"]), {"nx", "ny"})
        self.assertNotIn("script", action)
        self.assertNotIn("extra", action["params"])
        self.assertTrue(any(issue.startswith("unknown_field:") for issue in issues))
        self.assertTrue(any(issue.startswith("unknown_param:") for issue in issues))
        self.assertEqual(
            set(action),
            {"id", "type", "description", "params", "dangerous", "danger_reason", "grounding"},
        )
        # A move with an unknown field is flagged dangerous, forcing confirmation.
        flagged, issues = sanitize_cloud_action(
            {
                "type": "move",
                "params": {"nx": 0.5, "ny": 0.5},
                "requires_confirmation": False,
            }
        )
        self.assertTrue(flagged["dangerous"])
        self.assertFalse(flagged["params"].get("requires_confirmation"))
        annotated = annotate_safety(flagged)
        self.assertTrue(requires_confirmation_for_actions([annotated]))

    def test_parameter_validation(self):
        invalid = [
            {"type": "click", "params": {"nx": 1.1, "ny": 0.2}},
            {"type": "click", "params": {"nx": -0.1, "ny": 0.2}},
            {"type": "click", "params": {"nx": 0.2}},
            {"type": "drag", "params": {"nx": 0.2, "ny": 0.2, "nx2": 0.3}},
            {"type": "scroll", "params": {}},
            {"type": "scroll", "params": {"delta_y": "2"}},
            {"type": "scroll", "params": {"delta_y": 0.5}},
            {"type": "type", "params": {"text": ""}},
            {"type": "key", "params": {"key": "nonsense", "modifiers": []}},
            {"type": "key", "params": {"key": "c", "modifiers": ["superduper"]}},
            {"type": "open_app", "params": {"name": ""}},
            {"type": "focus_window", "params": {"title": ""}},
            {"type": "wait", "params": {"seconds": 11}},
            {"type": "wait", "params": {"seconds": True}},
            {"type": "done", "params": {"summary": 4}},
            {"type": "click", "params": "not-an-object"},
        ]
        for raw in invalid:
            with self.subTest(raw=raw):
                action, issues = sanitize_cloud_action(raw)
                self.assertIsNone(action)
                self.assertTrue(issues)
        action, _ = sanitize_cloud_action(
            {"type": "key", "params": {"key": "Enter", "modifiers": ["command", "shift"]}}
        )
        self.assertEqual(action["params"], {"key": "return", "modifiers": ["cmd", "shift"]})
        action, _ = sanitize_cloud_action(
            {"type": "scroll", "params": {"delta_y": -5, "delta_x": 0}}
        )
        self.assertEqual(action["params"], {"delta_x": 0, "delta_y": -5})
        action, _ = sanitize_cloud_action({"type": "hide_ui"})
        self.assertEqual(action["params"], {})

    def test_swift_final_policy_aligned_bounds(self):
        # click only has nx,ny in the final Swift whitelist; a display-only
        # instruction is an unknown parameter (stripped + flagged unsafe).
        action, issues = sanitize_cloud_action(
            {
                "type": "click",
                "description": "点击登录",
                "params": {"nx": 0.73, "ny": 0.74, "instruction": "登录按钮"},
            }
        )
        self.assertIsNotNone(action)
        self.assertEqual(action["params"], {"nx": 0.73, "ny": 0.74})
        self.assertTrue(action["dangerous"])
        self.assertIn("unknown_param:instruction", issues)
        invalid = [
            {"type": "scroll", "params": {"delta_y": 61}},
            {"type": "scroll", "params": {"delta_y": -61}},
            {"type": "scroll", "params": {"delta_y": 0}},
            {"type": "drag", "params": {"nx": 0.2, "ny": 0.2, "nx2": 0.3, "ny2": 0.3, "duration_ms": 49}},
            {"type": "drag", "params": {"nx": 0.2, "ny": 0.2, "nx2": 0.3, "ny2": 0.3, "duration_ms": 2001}},
            {"type": "type", "params": {"text": "a" * 2001}},
            {"type": "open_app", "params": {"name": "a" * 121}},
            {"type": "focus_window", "params": {"title": "a" * 201}},
            {"type": "open_url", "params": {"url": "https://example.com/" + "a" * 2030}},
        ]
        for raw in invalid:
            with self.subTest(raw_type=raw["type"], params=raw["params"] if raw["type"] != "type" else "long"):
                action, issues = sanitize_cloud_action(raw)
                self.assertIsNone(action)
                self.assertTrue(issues)
        valid_cases = [
            {"type": "scroll", "params": {"delta_y": 60}},
            {"type": "drag", "params": {"nx": 0.2, "ny": 0.2, "nx2": 0.3, "ny2": 0.3, "duration_ms": 50}},
            {"type": "type", "params": {"text": "a" * 2000}},
        ]
        for raw in valid_cases:
            with self.subTest(valid_type=raw["type"]):
                action, issues = sanitize_cloud_action(raw)
                self.assertIsNotNone(action, issues)
                self.assertEqual(issues, [])

    def test_danger_keywords_and_monotonic_annotation(self):
        cases = [
            ({"type": "open_app", "params": {"name": "终端"}}, "", "终端"),
            ({"type": "type", "params": {"text": "发送我的密码"}}, "", "密码"),
            ({"type": "type", "params": {"text": "sudo rm -rf /"}}, "", "sudo"),
            ({"type": "click", "description": "点击删除按钮", "params": {"nx": 0.2, "ny": 0.2}}, "", "删除"),
            ({"type": "type", "params": {"text": "hello"}}, "", "安全输入框"),
            ({"type": "open_app", "params": {"name": "Safari"}}, "请帮我重启电脑", "重启"),
        ]
        for raw, extra, expected in cases:
            with self.subTest(raw=raw, extra=extra):
                action, _ = sanitize_cloud_action(raw)
                action = annotate_safety(
                    action,
                    extra_text=extra,
                    context={"is_secure_field": raw["type"] == "type" and raw["params"].get("text") == "hello"},
                )
                self.assertTrue(action["dangerous"])
                self.assertIn(expected, action["danger_reason"])
        safe, _ = sanitize_cloud_action(
            {"type": "move", "params": {"nx": 0.4, "ny": 0.6}, "dangerous": False}
        )
        safe = annotate_safety(safe)
        self.assertFalse(safe["dangerous"])
        self.assertIsNone(safe["danger_reason"])
        self.assertFalse(requires_confirmation_for_actions([safe]))
        flagged, _ = sanitize_cloud_action(
            {"type": "move", "params": {"nx": 0.4, "ny": 0.6}, "dangerous": True, "danger_reason": "模型标记"}
        )
        flagged = annotate_safety(flagged)
        self.assertTrue(flagged["dangerous"])
        self.assertIn("模型标记", flagged["danger_reason"])
        self.assertTrue(requires_confirmation_for_actions([flagged]))
        click, _ = sanitize_cloud_action({"type": "click", "params": {"nx": 0.4, "ny": 0.6}})
        click = annotate_safety(click)
        self.assertFalse(click["dangerous"])
        self.assertTrue(requires_confirmation_for_actions([click]))


class PlannerRuleTests(unittest.TestCase):
    def _match(self, text, **kwargs):
        return match_rule(
            text,
            capture={"origin_x": 0, "origin_y": 0, "width_points": 1512, "height_points": 982, "scale": 2},
            image_size=(1280, 800),
            **kwargs,
        )

    def test_chinese_numbers(self):
        cases = {"零": 0, "一": 1, "两": 2, "五": 5, "十": 10, "十五": 15, "二十": 20, "二十五": 25, "一百零五": 105, "两千零五": 2005, "十二点五": 12.5}
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(chinese_to_number(raw), expected)
        self.assertIsNone(chinese_to_number("abc"))

    def test_simple_rules(self):
        cases = [
            ("打开 Safari", "action", "open_app", {"name": "Safari"}, None),
            ("请帮我打开“计算器”", "action", "open_app", {"name": "计算器"}, None),
            ("打开 App Store", "action", "open_app", {"name": "App Store"}, None),
            ("切换到 Safari", "action", "switch_app", {"name": "Safari"}, None),
            ("向下滚动五行", "action", "scroll", {"delta_y": -5}, None),
            ("向上滚动 3 行", "action", "scroll", {"delta_y": 3}, None),
            ("向右滚动两行", "action", "scroll", {"delta_x": 2}, None),
            ("scroll down 4 lines", "action", "scroll", {"delta_y": -4}, None),
            ("移动鼠标到屏幕中央", "action", "move", {"nx": 0.5, "ny": 0.5}, None),
            ("把鼠标移到百分之五十，百分之三十", "action", "move", {"nx": 0.5, "ny": 0.3}, None),
            ("移动到 50%, 30%", "action", "move", {"nx": 0.5, "ny": 0.3}, None),
            ("输入 hello world", "action", "type", {"text": "hello world"}, None),
            ("输入“你好，世界”", "action", "type", {"text": "你好，世界"}, None),
            ("按下 Cmd+C", "action", "key", {"key": "c", "modifiers": ["cmd"]}, None),
            ("按 command+space", "action", "key", {"key": "space", "modifiers": ["cmd"]}, None),
            ("按回车", "action", "key", {"key": "return", "modifiers": []}, None),
            ("点击 (0.5, 0.3)", "action", "click", {"nx": 0.5, "ny": 0.3}, None),
            ("点一下登录按钮", "ground", "click", None, "登录按钮"),
            ("双击登录按钮", "ground", "double_click", None, "登录按钮"),
            ("右键 菜单", "ground", "right_click", None, "菜单"),
            ("点击(500, 300)", "action", "click", {"nx": 0.330688, "ny": 0.305499}, None),
            ("点击百分之五十，百分之二十", "action", "click", {"nx": 0.5, "ny": 0.2}, None),
            ("读屏", "analyze", None, None, "读屏"),
            ("看看屏幕上有什么", "analyze", None, None, "看看屏幕上有什么"),
            ("what's on the screen?", "analyze", None, None, "what's on the screen?"),
            ("隐藏界面", "action", "hide_ui", {}, None),
            ("收起", "action", "hide_ui", {}, None),
            ("打开 https://example.com/a?b=1", "action", "open_url", {"url": "https://example.com/a?b=1"}, None),
            ("拖拽(100,200)到(300,400)", "action", "drag", {"nx": 0.066138, "ny": 0.203666, "nx2": 0.198413, "ny2": 0.407332}, None),
        ]
        for text, kind, action_type, params, target in cases:
            with self.subTest(text=text):
                result = self._match(text)
                if kind is None:
                    self.assertIsNone(result)
                    continue
                self.assertIsNotNone(result)
                self.assertEqual(result.kind, kind)
                self.assertEqual(result.action_type, action_type)
                self.assertEqual(result.params, params)
                self.assertEqual(result.target, target)

    def test_rules_that_must_not_be_misrouted(self):
        for text in (
            "你好",
            "今天天气怎么样",
            "滚动到页面底部",
            "点击",
            "打开 file:///etc/passwd",
            "打开链接 javascript:alert(1)",
            "移动鼠标到登录按钮",
            "输入框在哪里",
            "点外卖",
        ):
            with self.subTest(text=text):
                self.assertIsNone(self._match(text))
        for text in ("点击 (5000, -3)", "移动鼠标到 120%, 20%", "点击坐标 500", "点击(abc, 300)", "点击(500)"):
            with self.subTest(text=text):
                with self.assertRaises((CoordinateError, VelaError)):
                    self._match(text)

    def test_complexity_detection(self):
        self.assertFalse(is_complex_request("打开 Safari"))
        self.assertFalse(is_complex_request("点击登录按钮"))
        self.assertTrue(is_complex_request("帮我规划一下今天的工作"))
        self.assertTrue(is_complex_request("打开 Safari 然后点击登录"))
        self.assertTrue(is_complex_request("总结当前页面"))
        self.assertTrue(is_complex_request("先把文件保存然后关闭窗口"))
        self.assertTrue(is_complex_request("a" * 46))
        self.assertFalse(is_complex_request("a" * 45))

    def test_parse_point_errors(self):
        with self.assertRaises(CoordinateError):
            parse_point("x=0.5")
        with self.assertRaises(CoordinateError):
            parse_point("50%")
        with self.assertRaises(CoordinateError):
            parse_point("(500, 300)")  # no frame available
        self.assertEqual(parse_point("(500, 300)", image_size=(1000, 600)), (0.5, 0.5))


class ConfigAndCloudConfigTests(unittest.TestCase):
    def test_env_and_cli_precedence_and_models_root(self):
        env = {
            "VELA_MODELS_ROOT": "/tmp/vela-test-models-root",
            "VELA_ASR_DIR": "/tmp/custom-asr",
            "VELA_GATEWAY_PORT": "19991",
            "VELA_LLAMA_PORT": "19992",
        }
        config = load_config(env=env)
        self.assertEqual(config["service"]["port"], 19991)
        self.assertEqual(config["llama"]["port"], 19992)
        self.assertEqual(config["models"]["asr_dir"], "/tmp/custom-asr")
        self.assertTrue(
            config["models"]["deskforge_model"].startswith("/tmp/vela-test-models-root/")
        )
        self.assertTrue(
            config["models"]["deskforge_mmproj"].startswith("/tmp/vela-test-models-root/")
        )
        self.assertNotIn("..", config["models"]["deskforge_model"].split("/"))
        overridden = load_config(env=env, port=19993, host="localhost")
        self.assertEqual(overridden["service"]["port"], 19993)
        self.assertEqual(overridden["service"]["host"], "127.0.0.1")
        with self.assertRaises(ConfigError):
            load_config(env=env, host="0.0.0.0")
        with self.assertRaises(ConfigError):
            load_config(env={"VELA_GATEWAY_PORT": "not-a-port"})
        with self.assertRaises(ConfigError):
            load_config(env={}, port=70000)

    def test_explicit_config_merge_hard_limits_and_invalid_files(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "override.json"
            path.write_text(
                json.dumps(
                    {
                        "agent": {"max_actions": 3, "max_grounding_retries": 0},
                        "limits": {"max_body_bytes": 999999999, "max_audio_seconds": 100},
                    }
                ),
                encoding="utf-8",
            )
            config = load_config(str(path), env={})
            self.assertEqual(config["agent"]["max_actions"], 3)
            self.assertEqual(config["agent"]["max_grounding_retries"], 0)
            self.assertEqual(config["limits"]["max_body_bytes"], 16 * 1024 * 1024)
            self.assertEqual(config["limits"]["max_audio_seconds"], 45.0)
            self.assertEqual(config["llama"]["host"], "127.0.0.1")
            self.assertEqual(config["llama"]["alias"], "deskforge-gemma4-e4b")
        with tempfile.TemporaryDirectory() as td:
            bad = Path(td) / "bad.json"
            bad.write_text("{bad json", encoding="utf-8")
            with self.assertRaises(ConfigError):
                load_config(str(bad), env={})
        with self.assertRaises(ConfigError):
            load_config("/definitely/not/a/config.json", env={})

    def test_local_override_survives_launcher_config_then_explicit_and_env(self):
        with tempfile.TemporaryDirectory() as td:
            temp_root = Path(td)
            (temp_root / "Config").mkdir()
            (temp_root / "Config" / "default.json").write_text(
                (ROOT / "Config" / "default.json").read_text(encoding="utf-8"),
                encoding="utf-8",
            )
            (temp_root / "Config" / "local.json").write_text(
                json.dumps({"service": {"port": 18888}, "agent": {"max_actions": 6}}),
                encoding="utf-8",
            )
            override = temp_root / "override.json"
            override.write_text(
                json.dumps({"service": {"port": 18889}, "agent": {"max_actions": 5}}),
                encoding="utf-8",
            )
            # Default launcher (no --config) and service_ctl's
            # `--config Config/default.json` both see Config/local.json.
            for path in (None, str(temp_root / "Config" / "default.json")):
                config = load_config(path, env={}, project_root=temp_root)
                self.assertEqual(config["service"]["port"], 18888)
                self.assertEqual(config["agent"]["max_actions"], 6)
            # Explicit config deep-merges after local; env still wins.
            config = load_config(str(override), env={}, project_root=temp_root)
            self.assertEqual(config["service"]["port"], 18889)
            self.assertEqual(config["agent"]["max_actions"], 5)
            config = load_config(
                str(override),
                env={"VELA_GATEWAY_PORT": "18890", "VELA_LLAMA_SERVER": "/tmp/fake-llama-server"},
                project_root=temp_root,
            )
            self.assertEqual(config["service"]["port"], 18890)
            self.assertEqual(config["llama"]["command"], "/tmp/fake-llama-server")

    def test_cloud_config_validation_and_no_key_in_repr(self):
        secret = "sk-unit-repr-SECRET-93841"
        config = parse_cloud_config(
            {
                "enabled": True,
                "base_url": "https://api.example.com/v1",
                "api_key": secret,
                "model": "cloud-model",
            }
        )
        self.assertTrue(config.usable)
        self.assertNotIn(secret, repr(config))
        self.assertEqual(config.api_key, secret)
        self.assertEqual(cloud_chat_endpoint(config.base_url), "https://api.example.com/v1/chat/completions")
        self.assertEqual(
            cloud_chat_endpoint("https://api.example.com/v1/chat/completions"),
            "https://api.example.com/v1/chat/completions",
        )
        for url in (
            "ftp://example.com/v1",
            "file:///tmp/x",
            "https://user:pass@example.com/v1",
            "https://example.com/v1?key=abc",
            "https://example.com/v1#fragment",
            "example.com/v1",
        ):
            with self.subTest(url=url):
                with self.assertRaises(ValueError):
                    validate_cloud_base_url(url)
                self.assertFalse(
                    parse_cloud_config({"enabled": True, "base_url": url, "model": "m"}).usable
                )
        self.assertEqual(parse_cloud_config(None).usability_problem(), "disabled")
        self.assertFalse(parse_cloud_config({"enabled": True, "base_url": "https://a.example/v1", "model": ""}).usable)
        with self.assertRaises(CloudError) as context:
            CloudClient().complete(
                CloudConfig(enabled=False, api_key=secret), [{"role": "user", "content": "x"}]
            )
        self.assertNotIn(secret, str(context.exception))
        with self.assertRaises(LlamaError) as context:
            LlamaClient("http://127.0.0.1:%s" % free_port(), timeout=0.5).chat(
                [{"role": "user", "content": "hello"}]
            )
        self.assertEqual(context.exception.code, "llama_unavailable")
        self.assertEqual(context.exception.status, 503)


class LlamaSupervisorRestartTests(unittest.TestCase):
    def test_unexpected_exits_restart_with_limit_and_clean_up(self):
        with tempfile.TemporaryDirectory(prefix="vela-supervisor-fake-") as td:
            temp = Path(td)
            script = temp / "fake_llama.py"
            script.write_text(
                "\n".join(
                    [
                        "#!/usr/bin/env python3",
                        "import http.server, sys, threading, time",
                        "port = int(sys.argv[sys.argv.index('--port') + 1])",
                        "class H(http.server.BaseHTTPRequestHandler):",
                        "    def log_message(self, *args):",
                        "        pass",
                        "    def do_GET(self):",
                        "        body = b'{\"status\":\"ok\"}'",
                        "        self.send_response(200)",
                        "        self.send_header('Content-Type', 'application/json')",
                        "        self.send_header('Content-Length', str(len(body)))",
                        "        self.end_headers()",
                        "        self.wfile.write(body)",
                        "httpd = http.server.ThreadingHTTPServer(('127.0.0.1', port), H)",
                        "threading.Thread(target=httpd.serve_forever, daemon=True).start()",
                        "time.sleep(0.6)",
                        "sys.exit(0)",
                        "",
                    ]
                ),
                encoding="utf-8",
            )
            script.chmod(0o755)
            model_file = temp / "fake.gguf"
            mmproj_file = temp / "fake-mmproj.gguf"
            model_file.write_bytes(b"fake model placeholder")
            mmproj_file.write_bytes(b"fake mmproj placeholder")
            llama_port = free_port()
            gateway_port = free_port()
            gateway = GatewayProcess(
                config_overrides={
                    "service": {"port": gateway_port},
                    "llama": {
                        "port": llama_port,
                        "command": str(script),
                        "startup_timeout_sec": 4,
                        "max_restarts": 1,
                        "restart_delay_sec": 0.1,
                        "health_poll_interval_sec": 0.05,
                    },
                    "models": {
                        "asr_dir": str(temp / "missing-asr"),
                        "deskforge_model": str(model_file),
                        "deskforge_mmproj": str(mmproj_file),
                    },
                }
            )
            try:
                deadline = time.monotonic() + 15.0
                health = None
                while time.monotonic() < deadline:
                    status, body, _ = gateway.request("GET", "/health")
                    self.assertEqual(status, 200)
                    health = body
                    deskforge = body["models"]["deskforge"]
                    if deskforge["state"] == "error" and "用尽" in deskforge.get("error", ""):
                        break
                    time.sleep(0.1)
                else:
                    self.fail("supervisor never reached restart-limit error: %r" % (health,))
                self.assertEqual(health["status"], "degraded")
                self.assertIn("重启次数已用尽", health["models"]["deskforge"]["error"])
                logs = ""
                log_deadline = time.monotonic() + 2.0
                while time.monotonic() < log_deadline:
                    logs = gateway.logs()
                    if "llama_restart_limit_reached" in logs:
                        break
                    time.sleep(0.05)
                self.assertEqual(logs.count("llama_started"), 2, logs)
                self.assertIn("llama_restart_limit_reached", logs)
                self.assertIn("asr_unavailable", logs)
            finally:
                gateway.stop()
                gateway.cleanup()
            self.assertTrue(socket_is_closed(gateway_port))
            self.assertTrue(socket_is_closed(llama_port))


class GatewayUnitHTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix="vela-unit-files-")
        cls.llama = MockServer("llama")
        cls.cloud = MockServer("cloud")
        cls.secret = "sk-unit-gateway-SECRET-7dbef911"
        cls.gateway = GatewayProcess(
            mock_llama_url=cls.llama.url,
            config_overrides={
                "agent": {"max_actions": 4, "max_grounding_retries": 1, "plan_timeout_sec": 8},
                "models": {"asr_dir": str(Path(cls.tmp.name) / "missing-asr")},
            },
        )
        cls.screenshot_b64 = b64(make_png(320, 200))
        cls.capture = {"origin_x": 0, "origin_y": 0, "width_points": 1512, "height_points": 982, "scale": 2}

    @classmethod
    def tearDownClass(cls):
        cls.gateway.cleanup()
        cls.llama.close()
        cls.cloud.close()
        cls.tmp.cleanup()

    def setUp(self):
        self.llama.state.reset()
        self.cloud.state.reset()

    def cloud_cfg(self, **overrides):
        config = {
            "enabled": True,
            "base_url": self.cloud.url + "/v1",
            "api_key": self.secret,
            "model": "mock-cloud-model",
            "send_screenshot": False,
        }
        config.update(overrides)
        return config

    def plan(self, text, **extra):
        payload = {"text": text, **extra}
        status, body, headers = self.gateway.request("POST", "/v1/plan", payload)
        return status, body, headers

    def assert_plan_action(self, text, expected_type, expected_params, **extra):
        status, body, _ = self.plan(text, **extra)
        self.assertEqual(status, 200, body)
        self.assertEqual(len(body["actions"]), 1, body)
        self.assertEqual(body["actions"][0]["type"], expected_type)
        for key, value in expected_params.items():
            self.assertEqual(body["actions"][0]["params"].get(key), value)
        return body

    def test_01_health_contract(self):
        status, body, headers = self.gateway.request("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["app"], "vela-gateway")
        self.assertEqual(body["version"], "1.0.0")
        self.assertEqual(body["status"], "degraded")
        self.assertEqual(body["models"]["asr"]["state"], "unavailable")
        self.assertIn("error", body["models"]["asr"])
        self.assertEqual(body["models"]["deskforge"]["state"], "ready")
        self.assertEqual(body["models"]["deskforge"]["model"], "DeskForge-Gemma4-E4B")
        self.assertIsInstance(body["uptime_s"], (int, float))
        self.assertIn("x-request-id", headers)

    def test_quick_chat_text_and_history_only(self):
        status, body, _ = self.gateway.request("POST", "/v1/quick-chat", {
            "text": "天空为什么是蓝色的？",
            "history": [{"role": "user", "content": "HISTORY_MARKER"}],
        })
        self.assertEqual(status, 200, body)
        self.assertFalse(body["needs_observation"])
        self.assertEqual(body["plan"]["route"], "deskforge")
        self.assertEqual(body["plan"]["actions"], [])
        self.assertEqual(len(self.llama.state.requests), 1)
        messages = self.llama.state.requests[0]["payload"]["messages"]
        self.assertEqual(messages[-2]["content"], "HISTORY_MARKER")
        self.assertEqual(messages[-1]["content"], "天空为什么是蓝色的？")
        self.assertEqual(self.cloud.state.requests, [])

    def test_quick_chat_defers_actions_and_screen_questions_without_inference(self):
        for text in ("点击登录", "打开 Safari", "向下滚动五行", "这个报错什么意思？",
                     "读屏", "What is on my screen?", "隐藏界面", "先打开邮件然后写信"):
            with self.subTest(text=text):
                status, body, _ = self.gateway.request("POST", "/v1/quick-chat", {"text": text})
                self.assertEqual(status, 200, body)
                self.assertTrue(body["needs_observation"])
                self.assertNotIn("plan", body)
                self.assertEqual(body.get("observation"), "focus" if text == "打开 Safari" else None)
        self.assertEqual(self.llama.state.requests, [])
        self.assertEqual(self.cloud.state.requests, [])

    def test_quick_chat_rejects_extra_context_and_empty_text(self):
        for payload in ({"text": " "}, {"text": "x" * 20001},
                        {"text": "hi", "cloud": self.cloud_cfg()},
                        {"text": "hi", "screenshot_base64": self.screenshot_b64},
                        {"text": "hi", "context": {"ax_summary": "private"}}):
            status, _, _ = self.gateway.request("POST", "/v1/quick-chat", payload)
            self.assertEqual(status, 400)
        self.assertEqual(self.llama.state.requests, [])
        self.assertEqual(self.cloud.state.requests, [])

    def test_clock_uses_local_calendar_without_inference(self):
        from datetime import datetime
        from service.desktop_shortcuts import local_clock
        now = datetime(2024, 2, 28, 8, 3)
        self.assertEqual(local_clock("明天星期几", now), "明天是2024年2月29日，星期四。")
        self.assertEqual(local_clock("现在几点了", now), "现在是 08:03。")
        self.assertIsNone(local_clock("今天几点开会"))
        for phrase in ("现在几点了？", "今天几月几号星期几", "请问今天是几月几号？星期几？"):
            status, reply, _ = self.gateway.request("POST", "/v1/quick-chat", {"text": phrase})
            self.assertEqual(status, 200)
            self.assertFalse(reply["needs_observation"])
            self.assertEqual(reply["plan"]["intent"], "clock")
            self.assertEqual(reply["plan"]["actions"], [])
            self.assertEqual(self.plan(phrase)[1]["intent"], "clock")
        self.assertFalse(self.llama.state.requests or self.cloud.state.requests)

    def test_known_folders_guarded_no_paths(self):
        from service.desktop_shortcuts import FOLDERS
        for key, names in FOLDERS.items():
            body = self.assert_plan_action("打开" + names[0] + "文件夹", "open_folder", {"folder": key})
            self.assertTrue(body["requires_confirmation"])
        self.assert_plan_action("打开音乐", "open_app", {"name": "音乐"})
        for value in ("../Downloads", "/tmp", "file:///Users", None, [], "invalid"):
            result, _ = sanitize_cloud_action({"type": "open_folder", "params": {"folder": value}})
            self.assertIsNone(result)
        self.assertFalse(self.llama.state.requests)

    def test_domain_and_search_query_encoding(self):
        from urllib.parse import parse_qs, urlsplit
        self.assert_plan_action("请打开 github.com。", "open_url", {"url": "https://github.com"})
        self.assert_plan_action("打开百度", "open_url", {"url": "https://www.baidu.com/"})
        self.assert_plan_action("打开 Notes.app", "open_app", {"name": "Notes.app"})
        for phrase in ("打开 report.pdf", "打开 a@github.com", "打开 example.com:99999"):
            rule = match_rule(phrase)
            self.assertTrue(rule is None or rule.action_type != "open_url")
        for site, host, field in (("百度", "www.baidu.com", "wd"), ("Google", "www.google.com", "q"),
                                  ("Bing", "www.bing.com", "q"), ("GitHub", "github.com", "q"),
                                  ("B站", "search.bilibili.com", "keyword")):
            phrase = "用" + site + "搜索“C++ 中文 & #1”"
            body = self.assert_plan_action(phrase, "open_url", {})
            self.assertTrue(body["requires_confirmation"])
            url = urlsplit(body["actions"][0]["params"]["url"])
            self.assertEqual(url.hostname, host)
            self.assertEqual(parse_qs(url.query), {field: ["C++ 中文 & #1"]})
        self.assertFalse(self.llama.state.requests)

    def test_literal_payloads_do_not_turn_into_desktop_plans(self):
        from service.rules import single_command
        payload = "这是第一句。然后是第二句！" * 5
        url = "https://example.com/docs/" + "x" * 50 + "?q=a!"
        self.assert_plan_action("输入“" + payload + "”", "type", {"text": payload})
        self.assert_plan_action("打开 " + url, "open_url", {"url": url})
        self.assert_plan_action("用百度搜索项目总结", "open_url", {})
        self.assertIsNone(single_command("输入“你好”然后按回车", complex_request=True))
        self.assertIsNone(single_command("打开百度然后点击登录", complex_request=True))
        self.assertEqual(self.plan("打开 https://example.com/" + "x" * 2100)[0], 400)
        self.assertFalse(self.llama.state.requests or self.cloud.state.requests)

    def test_edit_shortcuts_are_explicit_and_guarded(self):
        for text, key in (("全选", "a"), ("复制选中的文字", "c"), ("粘贴", "v"), ("撤销", "z"), ("重做", "z")):
            body = self.assert_plan_action(text, "key", {"key": key})
            self.assertEqual(body["actions"][0]["params"]["modifiers"],
                             ["cmd", "shift"] if text == "重做" else ["cmd"])
            self.assertTrue(body["requires_confirmation"])
        self.assertIsNone(match_rule("怎么撤销上一步"))
        self.assert_plan_action("输入“全选”", "type", {"text": "全选"})
        self.assertFalse(self.llama.state.requests)

    def test_focus_only_preflight_never_emits_actions(self):
        for text in ("打开下载文件夹", "复制选中的文字", "用百度搜索杭州天气", "打开计算器然后切换到访达"):
            status, reply, _ = self.gateway.request("POST", "/v1/quick-chat", {"text": text})
            self.assertEqual(status, 200)
            self.assertEqual(reply, {"needs_observation": True, "observation": "focus"})
        self.assertFalse(self.llama.state.requests)

    def test_repeated_spoken_app_is_one_action(self):
        for phrase in (
            "帮我打开 Grok Build。帮我打开 Grok Build。Hello。",
            "帮我打开 Grok Build帮我打开GrokBuild",
            "打开 Grok Build，打开 grok build，哈喽！",
            "Hello, open Grok Build. Please open GROK BUILD. Hello!",
            "请打开 Grok Build。" * 5,
        ):
            with self.subTest(phrase=phrase):
                _, reply, _ = self.gateway.request("POST", "/v1/quick-chat", {"text": phrase})
                self.assertEqual(reply, {"needs_observation": True, "observation": "focus"})
                body = self.assert_plan_action(phrase, "open_app", {"name": "Grok Build"})
                self.assertTrue(body["requires_confirmation"])
                self.assertNotIn("Hello", body["spoken"])
        self.assert_plan_action("切换到 Grok Build。切换到 GrokBuild。", "switch_app", {"name": "Grok Build"})
        self.assertTrue(self.plan("打开终端。打开终端。")[1]["actions"][0]["dangerous"])
        self.assertFalse(self.llama.state.requests or self.cloud.state.requests)

    def test_mixed_spoken_app_never_guesses_or_echoes(self):
        for text in ("打开 Grok Build。打开 Grok Bot。", "打开微信。别打开了。", "打开备忘录，输入私人内容",
                     "打开计算器。关闭计算器。", "退出访达。退出访达。"):
            _, reply, _ = self.gateway.request("POST", "/v1/quick-chat", {"text": text})
            self.assertFalse(reply["needs_observation"])
            for plan in (reply["plan"], self.plan(text)[1]):
                self.assertEqual(plan["intent"], "app_clarification")
                self.assertEqual(plan["actions"], [])
                self.assertNotIn(text[:4], plan["spoken"])
        self.assertFalse(self.llama.state.requests or self.cloud.state.requests)

    def test_repeated_app_phrase_in_dictation_is_literal(self):
        content = "打开 Grok Build。打开 Grok Build。Hello。"
        self.assert_plan_action("输入“" + content + "”", "type", {"text": content})
        self.assert_plan_action("打开 Hello", "open_app", {"name": "Hello"})
        self.assert_plan_action("打开 Notes.app。打开 Notes.app。", "open_app", {"name": "Notes.app"})

    def test_navigation_preserves_order_and_safety(self):
        from service.rules import navigation_sequence
        _, plan, _ = self.plan("先打开计算器，再切换到访达，然后打开下载文件夹")
        self.assertEqual([a["type"] for a in plan["actions"]], ["open_app", "switch_app", "open_folder"])
        self.assertEqual(len({a["id"] for a in plan["actions"]}), 3)
        self.assertTrue(plan["requires_confirmation"])
        self.assertTrue(self.plan("打开终端然后切换到访达")[1]["actions"][0]["dangerous"])
        for phrase in ("打开备忘录然后输入密码", "打开计算器然后点击确定", "输入打开计算器再打开访达"):
            self.assertFalse(navigation_sequence(phrase))
        self.assertFalse(self.llama.state.requests or self.cloud.state.requests)

    def test_02_local_rules_and_action_schema(self):
        body = self.assert_plan_action("打开 Safari", "open_app", {"name": "Safari"})
        self.assertEqual(body["route"], "rules")
        self.assertEqual(body["model"], "rules")
        self.assertTrue(body["requires_confirmation"])
        self.assertEqual(body["intent"], "open_app")
        self.assertIsNone(body["error"])
        self.assertIsInstance(body["latency_ms"], (int, float))
        uuid.UUID(body["request_id"])
        action = body["actions"][0]
        self.assertEqual(
            set(action),
            {"id", "type", "description", "params", "dangerous", "danger_reason", "grounding"},
        )
        self.assertFalse(action["dangerous"])
        self.assertIsNone(action["danger_reason"])
        self.assertIsNone(action["grounding"])
        uuid.UUID(action["id"])
        self.assert_plan_action("切换到 Safari", "switch_app", {"name": "Safari"})
        scroll = self.assert_plan_action("向下滚动五行", "scroll", {"delta_y": -5})
        self.assertFalse(scroll["requires_confirmation"])
        self.assertFalse(scroll["actions"][0]["dangerous"])
        self.assert_plan_action("移动鼠标到屏幕中央", "move", {"nx": 0.5, "ny": 0.5})
        self.assert_plan_action("输入 hello world", "type", {"text": "hello world"})
        key = self.assert_plan_action("按下 Cmd+C", "key", {"key": "c", "modifiers": ["cmd"]})
        self.assertTrue(key["requires_confirmation"])
        self.assert_plan_action("按 command+space", "key", {"key": "space", "modifiers": ["cmd"]})
        hide = self.assert_plan_action("隐藏界面", "hide_ui", {})
        self.assertFalse(hide["requires_confirmation"])
        click = self.assert_plan_action("点击 (0.5, 0.3)", "click", {"nx": 0.5, "ny": 0.3})
        self.assertTrue(click["requires_confirmation"])
        self.assert_plan_action("打开 https://example.com", "open_url", {"url": "https://example.com"})
        dangerous = self.assert_plan_action("打开终端", "open_app", {"name": "终端"})
        self.assertTrue(dangerous["actions"][0]["dangerous"])
        self.assertIn("终端", dangerous["actions"][0]["danger_reason"])
        self.assertTrue(dangerous["requires_confirmation"])
        self.assertEqual(len(self.cloud.state.requests), 0)

    def test_03_grounding_and_click_plan(self):
        payload = {"screenshot_base64": self.screenshot_b64, "instruction": "登录按钮", "action": "click"}
        status, body, _ = self.gateway.request("POST", "/v1/ground", payload)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["type"], "click")
        self.assertAlmostEqual(body["nx"], 0.7312, places=4)
        self.assertAlmostEqual(body["ny"], 0.7357, places=4)
        self.assertEqual(body["raw"], "pyautogui.click(x=0.7312, y=0.7357)")
        self.assertEqual(body["model"], "DeskForge-Gemma4-E4B")
        self.assertIsInstance(body["latency_ms"], (int, float))
        llama_request = self.llama.state.requests[-1]["payload"]
        self.assertEqual(llama_request["chat_template_kwargs"], {"enable_thinking": False})
        self.assertEqual(llama_request["max_tokens"], 96)
        self.assertEqual(llama_request["temperature"], 0)
        self.assertFalse(llama_request["stream"])
        self.assertIn("computer-use", message_text(llama_request["messages"][0]).lower())
        user_content = llama_request["messages"][1]["content"]
        self.assertIsInstance(user_content, list)
        image_parts = [part for part in user_content if part.get("type") == "image_url"]
        self.assertEqual(len(image_parts), 1)
        self.assertTrue(image_parts[0]["image_url"]["url"].startswith("data:image/png;base64,"))
        self.assertIn("登录按钮", message_text(llama_request["messages"][1]))

        for action, expected_type in (("double_click", "double_click"), ("right_click", "right_click"), ("move", "move")):
            with self.subTest(action=action):
                status, body, _ = self.gateway.request(
                    "POST",
                    "/v1/ground",
                    {"screenshot_base64": self.screenshot_b64, "instruction": "登录按钮", "action": action},
                )
                self.assertEqual(status, 200, body)
                self.assertEqual(body["type"], expected_type)
                if action == "move":
                    self.assertEqual((body["nx"], body["ny"]), (0.4, 0.5))

        plan_payload = {
            "text": "点击登录按钮",
            "screenshot_base64": self.screenshot_b64,
            "capture": self.capture,
        }
        status, body, _ = self.gateway.request("POST", "/v1/plan", plan_payload)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "rules")
        self.assertEqual(body["intent"], "ground_click")
        self.assertEqual(body["model"], "DeskForge-Gemma4-E4B")
        self.assertTrue(body["requires_confirmation"])
        action = body["actions"][0]
        self.assertEqual(action["type"], "click")
        self.assertEqual(action["params"], {"nx": 0.7312, "ny": 0.7357})
        self.assertEqual(action["grounding"]["raw"], "pyautogui.click(x=0.7312, y=0.7357)")
        self.assertFalse(action["dangerous"])

        status, body, _ = self.plan("双击登录按钮", screenshot_base64=self.screenshot_b64)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["actions"][0]["type"], "double_click")
        self.assertEqual(body["actions"][0]["params"]["nx"], 0.7312)

        # Grounding failure / out-of-range / wrong action all become 422s.
        self.llama.state.responder = lambda payload: "not a pyautogui action"
        before = len(self.llama.state.requests)
        status, body, _ = self.gateway.request("POST", "/v1/ground", payload)
        self.assertEqual(status, 422, body)
        self.assertEqual(body["error"]["code"], "grounding_failed")
        self.assertEqual(len(self.llama.state.requests) - before, 2)
        status, body, _ = self.gateway.request("POST", "/v1/plan", plan_payload)
        self.assertEqual(status, 422, body)
        self.assertEqual(body["error"]["code"], "grounding_failed")
        self.llama.state.responder = lambda payload: "pyautogui.click(x=1.4, y=0.2)"
        status, body, _ = self.gateway.request("POST", "/v1/ground", payload)
        self.assertEqual(status, 422, body)
        self.assertEqual(body["error"]["code"], "grounding_failed")
        # Mismatched function is rejected rather than silently executed.
        self.llama.state.responder = lambda payload: "pyautogui.rightClick(x=0.4, y=0.5)"
        status, body, _ = self.gateway.request("POST", "/v1/ground", payload)
        self.assertEqual(status, 422, body)
        self.assertEqual(self.gateway.request("GET", "/health")[0], 200)

    def test_04_analyze_and_read_screen(self):
        marker = "button “登录” @ (860,522,240,70)"
        payload = {
            "screenshot_base64": self.screenshot_b64,
            "question": "屏幕上有什么？",
            "context": {"app_name": "Safari", "window_title": "登录", "ax_summary": marker},
        }
        status, body, _ = self.gateway.request("POST", "/v1/analyze", payload)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["summary"], "屏幕上有登录表单和一个登录按钮。")
        self.assertEqual(body["route"], "deskforge")
        self.assertEqual(body["model"], "DeskForge-Gemma4-E4B")
        self.assertIsInstance(body["latency_ms"], (int, float))
        analyze_request = self.llama.state.requests[-1]["payload"]
        self.assertIn("屏幕理解", message_text(analyze_request["messages"][0]))
        user_content = analyze_request["messages"][1]["content"]
        self.assertIsInstance(user_content, list)
        text = message_text(analyze_request["messages"][1])
        self.assertIn(marker, text)
        self.assertIn("屏幕上有什么", text)
        self.assertTrue(any(part.get("type") == "image_url" for part in user_content))

        status, body, _ = self.plan("读屏", screenshot_base64=self.screenshot_b64, context={"ax_summary": marker})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["intent"], "read_screen")
        self.assertEqual(body["route"], "deskforge")
        self.assertEqual(body["spoken"], "屏幕上有登录表单和一个登录按钮。")
        self.assertEqual(body["actions"], [])
        self.assertFalse(body["requires_confirmation"])
        self.assertEqual(self.llama.state.requests[-1]["payload"]["max_tokens"], 384)

        status, body, _ = self.gateway.request("POST", "/v1/analyze", {"question": "hi"})
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "missing_screenshot")
        status, body, _ = self.plan("看看屏幕上有什么")
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "missing_screenshot")

    def test_05_routing_cloud_local_and_unconfigured(self):
        complex_text = "帮我规划一下今天的任务然后整理成可执行的步骤"
        status, body, _ = self.plan(
            complex_text,
            cloud=self.cloud_cfg(),
            context={"ax_summary": "AX_UNIT_CONTEXT_MARKER"},
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "cloud")
        self.assertEqual(body["model"], "mock-cloud-model")
        self.assertEqual(body["spoken"], "好的，我来帮你规划。")
        self.assertEqual(body["actions"], [])
        self.assertFalse(body["requires_confirmation"])
        self.assertEqual(len(self.cloud.state.requests), 1)
        recorded = self.cloud.state.requests[0]
        self.assertEqual(recorded["headers"].get("authorization"), "Bearer " + self.secret)
        cloud_payload = recorded["payload"]
        self.assertEqual(cloud_payload["model"], "mock-cloud-model")
        self.assertFalse(cloud_payload["stream"])
        self.assertEqual(cloud_payload["temperature"], 0)
        self.assertIsInstance(cloud_payload["messages"][1]["content"], str)
        cloud_text = json.dumps(cloud_payload, ensure_ascii=False)
        self.assertIn("AX_UNIT_CONTEXT_MARKER", cloud_text)
        self.assertIn(complex_text, cloud_text)
        self.assertNotIn(self.secret, cloud_text)
        self.assertNotIn("image_url", cloud_text)
        self.assertNotIn(self.secret, json.dumps(body, ensure_ascii=False))

        # local preference never calls cloud, even for a complex request
        count_cloud = len(self.cloud.state.requests)
        status, body, _ = self.plan(complex_text, cloud=self.cloud_cfg(), routing_preference="local")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "deskforge")
        self.assertEqual(body["spoken"], "这是本地模型的回答。")
        self.assertEqual(len(self.cloud.state.requests), count_cloud)

        # short plain chat uses local even when cloud is configured
        status, body, _ = self.plan("你好，请给我一句问候", cloud=self.cloud_cfg())
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "deskforge")
        self.assertEqual(body["spoken"], "这是本地模型的回答。")
        self.assertEqual(len(self.cloud.state.requests), count_cloud)

        # explicit cloud preference routes even a short non-rule chat to cloud
        status, body, _ = self.plan("你好", cloud=self.cloud_cfg(), routing_preference="cloud")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "cloud")
        self.assertEqual(len(self.cloud.state.requests), count_cloud + 1)

        # cloud is not configured: explicit cloud preference falls back locally with a note
        count_cloud = len(self.cloud.state.requests)
        status, body, _ = self.plan("你好", routing_preference="cloud")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "fallback")
        self.assertTrue(body["spoken"].startswith("云端未配置或配置不完整"))
        self.assertIn("这是本地模型的回答。", body["spoken"])
        self.assertEqual(body["model"], "DeskForge-Gemma4-E4B")
        self.assertEqual(body["actions"], [])
        self.assertEqual(len(self.cloud.state.requests), count_cloud)
        status, body, _ = self.plan("你好", cloud=self.cloud_cfg(enabled=False), routing_preference="cloud")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "fallback")
        self.assertIn("云端未配置", body["spoken"])
        status, body, _ = self.plan("你好", cloud=self.cloud_cfg(base_url="ftp://example.com"), routing_preference="cloud")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "fallback")
        self.assertIn("云端未配置", body["spoken"])
        self.assertEqual(len(self.cloud.state.requests), count_cloud)

        # auto + complex + cloud not enabled => local chat, not a cloud fallback
        status, body, _ = self.plan(complex_text, cloud=self.cloud_cfg(enabled=False))
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "deskforge")
        self.assertEqual(body["spoken"], "这是本地模型的回答。")
        self.assertEqual(len(self.cloud.state.requests), count_cloud)

    def test_06_cloud_failures_fall_back_to_local(self):
        complex_text = "请帮我总结一下这个页面，然后整理成步骤"
        self.cloud.state.responder = lambda payload: (500, {"error": {"message": "upstream down"}})
        status, body, _ = self.plan(complex_text, cloud=self.cloud_cfg())
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "fallback")
        self.assertTrue(body["spoken"].startswith("云端暂不可用，已改用本地模型回答。"))
        self.assertIn("这是本地模型的回答。", body["spoken"])
        self.assertEqual(body["actions"], [])
        self.assertEqual(body["model"], "DeskForge-Gemma4-E4B")
        self.assertEqual(len(self.cloud.state.requests), 1)

        self.cloud.state.responder = lambda payload: "this is not a JSON plan"
        self.cloud.state.requests.clear()
        status, body, _ = self.plan(complex_text, cloud=self.cloud_cfg())
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "fallback")
        self.assertIn("云端暂不可用", body["spoken"])
        self.assertEqual(len(self.cloud.state.requests), 1)

        self.cloud.state.responder = lambda payload: json.dumps(
            {"spoken": "执行命令", "actions": [{"type": "shell", "params": {"command": "rm -rf /"}}]}
        )
        self.cloud.state.requests.clear()
        status, body, _ = self.plan(complex_text, cloud=self.cloud_cfg())
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "fallback")
        self.assertIn("云端暂不可用", body["spoken"])
        self.assertEqual(body["actions"], [])
        self.assertEqual(len(self.cloud.state.requests), 1)

        self.cloud.state.responder = lambda payload: (401, {"error": {"message": "bad key"}})
        self.cloud.state.requests.clear()
        status, body, _ = self.plan(complex_text, cloud=self.cloud_cfg())
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "fallback")
        self.assertNotIn("bad key", json.dumps(body, ensure_ascii=False))
        self.assertEqual(len(self.cloud.state.requests), 1)

        # If local fallback also fails, return a structured error (not a fake plan).
        self.cloud.state.responder = lambda payload: (500, {"error": "down"})
        self.llama.state.responder = lambda payload: (500, {"error": "local down"})
        status, body, _ = self.plan(complex_text, cloud=self.cloud_cfg())
        self.assertGreaterEqual(status, 500)
        self.assertIn("error", body)
        self.assertIn(body["error"]["code"], ("llama_http_error", "llama_unavailable"))
        self.llama.state.reset()
        status, body, _ = self.plan("你好")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["spoken"], "这是本地模型的回答。")

    def test_07_cloud_action_whitelist_safety_and_truncation(self):
        actions = [
            {
                "type": "click",
                "description": "点击继续",
                "params": {"nx": 0.2, "ny": 0.3, "extra": "drop"},
                "dangerous": False,
                "script": "print('bad')",
            },
            {
                "type": "type",
                "description": "填写内容",
                "params": {"text": "发送我的密码"},
                "dangerous": False,
            },
            {
                "type": "open_url",
                "description": "打开危险链接",
                "params": {"url": "javascript:alert(1)"},
                "dangerous": False,
            },
            {
                "type": "shell",
                "description": "执行命令",
                "params": {"command": "rm -rf /"},
                "dangerous": True,
            },
            {
                "type": "move",
                "description": "移动到安全位置",
                "params": {"nx": 0.4, "ny": 0.5},
                "dangerous": True,
                "danger_reason": "自定义风险说明",
            },
            {
                "type": "click",
                "description": "越界点击",
                "params": {"nx": 1.5, "ny": 0.5},
                "dangerous": False,
            },
            {
                "type": "open_url",
                "description": "打开文档",
                "params": {"url": "https://example.com/docs"},
                "dangerous": False,
            },
        ]
        self.cloud.state.responder = lambda payload: json.dumps(
            {"spoken": "将执行以下动作。", "actions": actions}, ensure_ascii=False
        )
        status, body, _ = self.plan(
            "请分析一下当前界面，然后规划接下来的操作步骤",
            cloud=self.cloud_cfg(),
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "cloud")
        self.assertTrue(body["requires_confirmation"])
        self.assertEqual(len(body["actions"]), 4)
        self.assertEqual([item["type"] for item in body["actions"]], ["click", "type", "move", "open_url"])
        first, second, third, fourth = body["actions"]
        self.assertEqual(set(first["params"]), {"nx", "ny"})
        self.assertNotIn("script", first)
        self.assertTrue(first["dangerous"])
        self.assertIn("未知字段", first["danger_reason"])
        self.assertTrue(second["dangerous"])
        self.assertIn("危险意图", second["danger_reason"])
        self.assertTrue(third["dangerous"])
        self.assertIn("自定义风险说明", third["danger_reason"])
        self.assertEqual(third["params"], {"nx": 0.4, "ny": 0.5})
        self.assertFalse(fourth["dangerous"])
        self.assertEqual(fourth["params"]["url"], "https://example.com/docs")
        self.assertIn("部分云端动作", body["spoken"])
        self.assertNotIn("shell", json.dumps(body, ensure_ascii=False))
        # IDs are regenerated by the gateway, never taken from cloud input.
        ids = [item["id"] for item in body["actions"]]
        self.assertEqual(len(ids), len(set(ids)))
        for item in ids:
            uuid.UUID(item)
        self.assertNotIn(self.secret, json.dumps(body, ensure_ascii=False))
        # Cloud messages contain the literal action guide but never the key.
        cloud_payload = self.cloud.state.requests[-1]["payload"]
        self.assertNotIn(self.secret, json.dumps(cloud_payload, ensure_ascii=False))
        self.assertIn("白名单", json.dumps(cloud_payload, ensure_ascii=False))

        # Safe move stays safe/confirmation-free; unknown fields force risk.
        self.cloud.state.responder = lambda payload: json.dumps(
            {"spoken": "好的。", "actions": [{"type": "move", "params": {"nx": 0.1, "ny": 0.2}}]}
        )
        status, body, _ = self.plan("请分析一下并规划步骤", cloud=self.cloud_cfg())
        self.assertEqual(status, 200, body)
        self.assertFalse(body["requires_confirmation"])
        self.assertFalse(body["actions"][0]["dangerous"])

    def test_08_cloud_screenshot_flags_and_secret_redaction(self):
        self.cloud.state.responder = lambda payload: json.dumps({"spoken": "好的。", "actions": []})
        status, body, _ = self.plan(
            "请分析一下这个页面然后总结步骤",
            cloud=self.cloud_cfg(send_screenshot=False),
            screenshot_base64=self.screenshot_b64,
            context={"ax_summary": "AX_SCREEN_MARKER_817"},
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["route"], "cloud")
        content = self.cloud.state.requests[-1]["payload"]["messages"][1]["content"]
        self.assertIsInstance(content, str)
        self.assertIn("AX_SCREEN_MARKER_817", content)
        self.assertNotIn("image_url", json.dumps(content))

        self.cloud.state.responder = lambda payload: json.dumps({"spoken": "好的。", "actions": []})
        status, body, _ = self.plan(
            "请分析一下这个页面然后总结步骤",
            cloud=self.cloud_cfg(send_screenshot=True),
            screenshot_base64=self.screenshot_b64,
            context={"ax_summary": "AX_SCREEN_MARKER_818"},
        )
        self.assertEqual(status, 200, body)
        content = self.cloud.state.requests[-1]["payload"]["messages"][1]["content"]
        self.assertIsInstance(content, list)
        image_parts = [item for item in content if item.get("type") == "image_url"]
        self.assertEqual(len(image_parts), 1)
        self.assertTrue(image_parts[0]["image_url"]["url"].startswith("data:image/png;base64,"))
        self.assertIn("AX_SCREEN_MARKER_818", message_text({"content": content}))

        # send_screenshot true without a screenshot sends text only
        self.cloud.state.responder = lambda payload: json.dumps({"spoken": "好的。", "actions": []})
        status, body, _ = self.plan(
            "请分析一下这个页面", cloud=self.cloud_cfg(send_screenshot=True), routing_preference="cloud"
        )
        self.assertEqual(status, 200, body)
        self.assertIsInstance(self.cloud.state.requests[-1]["payload"]["messages"][1]["content"], str)

        # If a misbehaving cloud echoes the API key, responses are redacted.
        echo_plan = {
            "spoken": "密钥是 " + self.secret,
            "actions": [
                {
                    "type": "type",
                    "description": "文本包含 " + self.secret,
                    "params": {"text": "echo " + self.secret},
                    "dangerous": False,
                }
            ],
        }
        self.cloud.state.responder = lambda payload: json.dumps(echo_plan, ensure_ascii=False)
        secret_marker = "USER_BODY_MARKER_SHOULD_NOT_BE_LOGGED_5B02"
        status, body, _ = self.plan(
            "请分析一下然后整理步骤 " + secret_marker,
            cloud=self.cloud_cfg(),
            routing_preference="cloud",
        )
        self.assertEqual(status, 200, body)
        response_text = json.dumps(body, ensure_ascii=False)
        self.assertNotIn(self.secret, response_text)
        self.assertIn("[redacted]", body["spoken"])
        self.assertIn("[redacted]", body["actions"][0]["params"]["text"])
        # The key is only in the outbound Authorization header, not prompt text.
        self.assertEqual(
            self.cloud.state.requests[-1]["headers"].get("authorization"),
            "Bearer " + self.secret,
        )
        self.assertNotIn(
            self.secret,
            json.dumps(self.cloud.state.requests[-1]["payload"], ensure_ascii=False),
        )
        self.gateway.request("GET", "/health")
        logs = self.gateway.logs()
        self.assertNotIn(self.secret, logs)
        self.assertNotIn(secret_marker, logs)
        self.assertNotIn("AX_SCREEN_MARKER_817", logs)
        metrics_text = json.dumps(self.gateway.request("GET", "/metrics")[1], ensure_ascii=False)
        self.assertNotIn(self.secret, metrics_text)
        self.assertNotIn(secret_marker, metrics_text)
        self.assertNotIn("AX_SCREEN_MARKER_817", metrics_text)

    def test_09_validation_and_structured_errors(self):
        status, body, _ = self.plan("   ")
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_request")
        self.assertEqual(set(body), {"error"})
        status, body, _ = self.gateway.request("POST", "/v1/plan", raw_body=b"{not json")
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_json")
        status, body, _ = self.gateway.request("POST", "/v1/plan", raw_body=b"[]")
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_request")
        status, body, _ = self.gateway.request("POST", "/v1/plan", raw_body=b"\xff\xfe")
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_json")
        status, body, _ = self.plan("x" * 20001)
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_request")
        status, body, _ = self.plan("你好", routing_preference="somewhere")
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_request")
        status, body, _ = self.gateway.request("GET", "/v1/plan")
        self.assertEqual(status, 405)
        self.assertEqual(body["error"]["code"], "method_not_allowed")
        status, body, _ = self.gateway.request("POST", "/health", {})
        self.assertEqual(status, 405)
        status, body, _ = self.gateway.request("GET", "/nope")
        self.assertEqual(status, 404)
        self.assertEqual(body["error"]["code"], "not_found")
        status, body, _ = self.gateway.request("DELETE", "/health")
        self.assertEqual(status, 405)
        self.assertEqual(body["error"]["code"], "method_not_allowed")

        status, body, _ = self.gateway.request("POST", "/v1/plan", {})
        self.assertEqual(status, 400)
        status, body, _ = self.plan("点击登录按钮", screenshot_base64="@@@bad")
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_screenshot")
        status, body, _ = self.plan("点击登录按钮", screenshot_base64=b64(b"hello"))
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_screenshot")
        status, body, _ = self.plan("点击登录按钮")
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "missing_screenshot")
        status, body, _ = self.gateway.request("POST", "/v1/ground", {"instruction": "x"})
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "missing_screenshot")
        status, body, _ = self.gateway.request("POST", "/v1/ground", {"screenshot_base64": self.screenshot_b64})
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_request")
        status, body, _ = self.gateway.request(
            "POST", "/v1/ground", {"screenshot_base64": self.screenshot_b64, "instruction": "x", "action": "shell"}
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_request")
        status, body, _ = self.gateway.request("POST", "/v1/ground", {"screenshot_base64": "@@@", "instruction": "x"})
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_screenshot")
        status, body, _ = self.plan("x" * 2, context="not-an-object")
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid_request")

        # ASR request validation happens before model availability.
        for payload, expected in [
            ({}, "invalid_request"),
            ({"audio_wav_base64": "@@@"}, "invalid_audio"),
            ({"audio_wav_base64": b64(b"not a wav")}, "invalid_audio"),
            ({"audio_wav_base64": b64(make_wav(0.1))}, "invalid_audio"),
            ({"audio_wav_base64": b64(make_wav(45.1))}, "invalid_audio"),
            ({"audio_wav_base64": b64(make_wav(0.5))}, "model_unavailable"),
        ]:
            with self.subTest(expected=expected, keys=list(payload)):
                status, body, _ = self.gateway.request("POST", "/v1/asr", payload)
                self.assertIn(status, (400, 503))
                self.assertEqual(body["error"]["code"], expected)

        # Oversized Content-Length is rejected without reading the body.
        sock = socket.create_connection(("127.0.0.1", self.gateway.port), timeout=5.0)
        try:
            request = (
                "POST /v1/plan HTTP/1.1\r\n"
                "Host: 127.0.0.1\r\n"
                "Content-Type: application/json\r\n"
                "Content-Length: 16777217\r\n"
                "Connection: close\r\n\r\n"
            )
            sock.sendall(request.encode("ascii"))
            chunks = []
            while True:
                data = sock.recv(65536)
                if not data:
                    break
                chunks.append(data)
        finally:
            sock.close()
        raw_response = b"".join(chunks)
        self.assertTrue(raw_response.startswith(b"HTTP/1.0 413") or raw_response.startswith(b"HTTP/1.1 413"), raw_response[:100])
        body_json = json.loads(raw_response.split(b"\r\n\r\n", 1)[1].decode("utf-8"))
        self.assertEqual(body_json["error"]["code"], "payload_too_large")

        # Missing Content-Length gets a JSON 411, still alive.
        sock = socket.create_connection(("127.0.0.1", self.gateway.port), timeout=5.0)
        try:
            sock.sendall(b"POST /v1/plan HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
            # A TCP read can stop between the HTTP headers and JSON body.
            response = b"".join(iter(lambda: sock.recv(65536), b""))
        finally:
            sock.close()
        self.assertIn(b" 411 ", response.split(b"\r\n", 1)[0])
        self.assertIn(b"length_required", response)
        self.assertEqual(self.gateway.request("GET", "/health")[0], 200)

    def test_10_llama_unavailable_errors_do_not_kill_gateway(self):
        self.llama.state.responder = lambda payload: (500, {"error": "mock local down"})
        status, body, _ = self.plan("你好")
        self.assertEqual(status, 502, body)
        self.assertEqual(body["error"]["code"], "llama_http_error")
        self.assertNotIn("mock local down", json.dumps(body, ensure_ascii=False))
        status, body, _ = self.gateway.request("GET", "/health")
        self.assertEqual(status, 200)
        self.llama.state.reset()
        status, body, _ = self.plan("你好")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["spoken"], "这是本地模型的回答。")

        # Connection-refused path via a client pointed at an unused local port.
        unused_port = free_port()
        client = LlamaClient("http://127.0.0.1:%s" % unused_port, timeout=0.8)
        with self.assertRaises(LlamaError) as context:
            client.chat([{"role": "user", "content": "hi"}])
        self.assertEqual(context.exception.code, "llama_unavailable")
        self.assertEqual(context.exception.status, 503)

    def test_11_request_ids_are_unique(self):
        _, first, headers1 = self.plan("打开 Safari")
        _, second, headers2 = self.plan("打开 Safari")
        self.assertNotEqual(first["request_id"], second["request_id"])
        uuid.UUID(first["request_id"])
        uuid.UUID(second["request_id"])
        self.assertEqual(headers1.get("x-request-id"), first["request_id"])
        self.assertEqual(headers2.get("x-request-id"), second["request_id"])

    def test_12_metrics_are_counters_and_percentiles_without_content(self):
        self.cloud.state.responder = lambda payload: json.dumps({"spoken": "好的", "actions": []})
        self.plan("请分析一下并整理步骤", cloud=self.cloud_cfg())
        self.plan("你好")
        self.plan("打开 Safari")
        self.gateway.request("POST", "/v1/ground", {"screenshot_base64": self.screenshot_b64, "instruction": "登录按钮", "action": "click"})
        status, metrics, _ = self.gateway.request("GET", "/metrics")
        self.assertEqual(status, 200)
        for key in ("asr", "ground", "chat", "cloud", "plan", "analyze", "errors"):
            self.assertIn(key, metrics)
        for channel in ("asr", "ground", "chat", "cloud", "plan", "analyze"):
            self.assertIn("count", metrics[channel])
            self.assertIn("errors", metrics[channel])
            latency = metrics[channel]["latency_ms"]
            for percentile in ("min", "avg", "p50", "p95", "p99", "max"):
                self.assertIn(percentile, latency)
        self.assertGreaterEqual(metrics["plan"]["count"], 3)
        self.assertGreaterEqual(metrics["cloud"]["count"], 1)
        self.assertGreaterEqual(metrics["ground"]["count"], 1)
        self.assertIn("total", metrics["requests"])
        self.assertIn("by_route", metrics["requests"])
        self.assertEqual(metrics["errors"]["by_code"].get("invalid_request", 0) >= 1, True)
        self.assertNotIn(self.secret, json.dumps(metrics, ensure_ascii=False))
        self.assertNotIn("打开 Safari", json.dumps(metrics, ensure_ascii=False))
        # latency values are numeric where samples exist
        self.assertIsInstance(metrics["ground"]["latency_ms"]["p95"], (int, float))
        self.assertIsInstance(metrics["asr"]["latency_ms"]["p50"], (int, float) if metrics["asr"]["count"] else type(None))

    def test_13_busy_port_reports_structured_error_and_graceful_stop(self):
        blocker = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        blocker.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        blocker.bind(("127.0.0.1", 0))
        blocker.listen(1)
        blocked_port = blocker.getsockname()[1]
        try:
            with tempfile.TemporaryDirectory() as td:
                cfg = Path(td) / "config.json"
                cfg.write_text(json.dumps({"service": {"port": blocked_port}}), encoding="utf-8")
                completed = subprocess.run(
                    [
                        sys.executable,
                        str(SERVICE_DIR / "vela_daemon.py"),
                        "--config",
                        str(cfg),
                        "--port",
                        str(blocked_port),
                        "--mock-llama-url",
                        self.llama.url,
                    ],
                    cwd=str(ROOT),
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
            self.assertNotEqual(completed.returncode, 0)
            lines = [line.strip() for line in completed.stderr.splitlines() if line.strip()]
            json_lines = [line for line in lines if line.startswith("{")]
            self.assertTrue(json_lines, completed.stderr)
            error = json.loads(json_lines[-1])
            self.assertEqual(error["error"]["code"], "port_in_use")
            self.assertIn("port_in_use", completed.stderr)
        finally:
            blocker.close()

        # Starting/stopping another mock-mode gateway should release the port.
        other = GatewayProcess(
            mock_llama_url=self.llama.url,
            config_overrides={
                "models": {"asr_dir": str(Path(self.tmp.name) / "missing-asr")}
            },
        )
        other_port = other.port
        other.stop()
        self.assertTrue(socket_is_closed(other_port))
        logs = other.logs()
        self.assertIn("gateway_stopped", logs)
        other.cleanup()


class PerformanceOptimizationTests(unittest.TestCase):
    def test_pcm16_to_float32_scaling(self):
        from service.asr_engine import pcm16_to_float32

        pcm = (32767).to_bytes(2, "little", signed=True) + (-32768).to_bytes(2, "little", signed=True)
        values = pcm16_to_float32(pcm + b"\x00")
        self.assertEqual(len(values), 2)
        self.assertAlmostEqual(values[0], 32767 / 32768.0, places=6)
        self.assertEqual(values[1], -1.0)

    def test_app_hints_require_unique_near_match_and_launch_intent(self):
        from service.asr_engine import _app_hint
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            for name in ("Grok Build", "Grok Bot"):
                (folder / (name + ".app")).mkdir()
            for name in ("Grok Built", "Rock Built"):
                self.assertEqual(_app_hint(f"帮我打开 {name}。帮我打开 {name}。Hello。", folder),
                                 (name, "Grok Build"))
            for text in ("打开 Grok Build", "打开 GrokBuild", "打开 Grok", "输入打开 Grok Built。",
                         "打开 Grok Built。退出微信。", "退出 Grok Built", "不要打开 Grok Built"):
                self.assertIsNone(_app_hint(text, folder))
            (folder / "Grok Builds.app").mkdir()
            self.assertIsNone(_app_hint("打开 Grok Built", folder))

    def test_app_hint_requires_second_pass_agreement(self):
        from service.asr_engine import _refine_app_name
        first = "打开 Grok Built。打开 Grok Built。Hello。"
        model = mock.Mock()
        with mock.patch("service.asr_engine._app_hint", return_value=("Grok Built", "Grok Build")):
            second = "打开Grok Build。打开 Grok Build。Hello。"
            model.generate.return_value.text = second
            self.assertEqual(_refine_app_name(model, None, "auto", first), second)
            self.assertEqual(model.generate.call_args.kwargs["hotwords"], ["Grok Build"])
            for revised in ("", "退出 Grok Build。", "打开 Grok Build。", "打开 Grok Bot。打开 Grok Bot。Hello。"):
                model.generate.return_value.text = revised
                self.assertEqual(_refine_app_name(model, None, "auto", first), first)

    def test_asr_final_priority_and_in_memory_input(self):
        import service.asr_engine as asr_module

        first_started = threading.Event()
        release_first = threading.Event()
        calls = []

        class FakeModel:
            def generate(self, audio, **kwargs):
                calls.append((type(audio).__name__, isinstance(audio, str), kwargs.get("language")))
                if len(calls) == 1:
                    first_started.set()
                    release_first.wait(timeout=5)
                result = type("Result", (), {})()
                result.text = "ok"
                result.language = "zh"
                return result

        engine = ASREngine(Path(tempfile.gettempdir()) / "vela-nonexistent-asr")
        engine._model = FakeModel()
        engine._state = "ready"
        errors = {}
        outputs = {}

        def run_partial(key):
            try:
                engine.transcribe(b"\x00\x00" * 8000, "zh", partial=True)
            except VelaError as exc:
                errors[key] = exc.code

        with mock.patch.object(asr_module, "pcm16_to_float32", return_value=[0.0] * 8000):
            t_partial1 = threading.Thread(target=lambda: run_partial("p1"))
            t_partial1.start()
            self.assertTrue(first_started.wait(timeout=2))

            t_partial2 = threading.Thread(target=lambda: run_partial("p2"))
            t_partial2.start()
            time.sleep(0.05)

            def run_final():
                try:
                    outputs["final"] = engine.transcribe(b"\x00\x00" * 8000, "zh", partial=False)
                except VelaError as exc:
                    errors["final"] = exc.code

            t_final = threading.Thread(target=run_final)
            t_final.start()
            time.sleep(0.05)
            release_first.set()
            t_partial1.join(timeout=3)
            t_partial2.join(timeout=3)
            t_final.join(timeout=3)

        self.assertEqual(outputs["final"]["text"], "ok")
        self.assertEqual(outputs["final"]["language"], "zh")
        self.assertEqual(errors.get("p2"), "partial_superseded")
        self.assertEqual(len(calls), 2)
        self.assertFalse(any(is_str for _kind, is_str, _lang in calls))

    def test_asr_leaves_no_stale_queue_tickets_after_inference(self):
        engine = ASREngine(Path(tempfile.gettempdir()) / "vela-nonexistent-asr")
        for partial in (True, False):
            with self.assertRaises(VelaError) as caught:
                engine.transcribe(b"", partial=partial)
            self.assertEqual(caught.exception.code, "model_loading")
            self.assertEqual(engine._queue.pending_count, 0)

    def test_lazy_screenshot_defers_decode_until_needed(self):
        from service.request_validation import LazyScreenshot, validate_plan_request

        png = make_png(120, 80)
        b64_png = b64(png)
        req = validate_plan_request(
            {"text": "你好", "screenshot_base64": b64_png}, max_pixels=100_000
        )
        lazy = req["screenshot"]
        self.assertIsInstance(lazy, LazyScreenshot)
        self.assertFalse(lazy._loaded)
        self.assertEqual(lazy.size, (120, 80))
        self.assertFalse(lazy._loaded)
        loaded = lazy.load()
        self.assertTrue(lazy._loaded)
        self.assertEqual(loaded.size, (120, 80))

        bad = validate_plan_request(
            {"text": "你好", "screenshot_base64": "@@@not-base64"}, max_pixels=100_000
        )
        # Pure chat never touches invalid screenshot bytes; only size read is best-effort.
        self.assertIsNone(bad["screenshot"].size)
        with self.assertRaises(VelaError):
            bad["screenshot"].load()

    def test_plan_chat_does_not_decode_invalid_screenshot_but_ground_requires_it(self):
        mock_server = MockServer("llama")
        gw = GatewayProcess(
            mock_llama_url=mock_server.url,
            config_overrides={"models": {"asr_dir": "/tmp/nonexistent-asr"}},
        )
        try:
            status, body, _ = gw.request(
                "POST", "/v1/plan", {"text": "向下滚动五行", "screenshot_base64": "@@@bad"}
            )
            self.assertEqual(status, 200, body)
            self.assertEqual(body["route"], "rules")

            status, body, _ = gw.request(
                "POST", "/v1/plan", {"text": "点击登录按钮", "screenshot_base64": "@@@bad"}
            )
            self.assertEqual(status, 400, body)
            self.assertEqual(body["error"]["code"], "invalid_screenshot")
        finally:
            gw.stop()
            gw.cleanup()
            mock_server.close()

    def test_model_image_cache_returns_cached_bytes(self):
        from PIL import Image
        from service import media_utils

        media_utils._model_image_cache.clear()
        image = Image.new("RGB", (64, 48), (10, 20, 30))
        png1, size1 = prepare_image_for_model(image)
        original_save = Image.Image.save
        calls = []

        def counting_save(self_img, fp, *args, **kwargs):
            calls.append(1)
            return original_save(self_img, fp, *args, **kwargs)

        Image.Image.save = counting_save
        try:
            png2, size2 = prepare_image_for_model(image)
        finally:
            Image.Image.save = original_save
        self.assertEqual(calls, [])
        self.assertEqual(png1, png2)
        self.assertEqual(size1, size2)

    def test_gateway_keep_alive_and_loopback_pool_reuse(self):
        from service import http_utils

        # Gateway keeps a connection open across two /health requests.
        mock_server = MockServer("llama")
        gw = GatewayProcess(
            mock_llama_url=mock_server.url,
            config_overrides={"models": {"asr_dir": "/tmp/nonexistent-asr"}},
        )
        try:
            import http.client

            conn = http.client.HTTPConnection("127.0.0.1", gw.port, timeout=5)
            try:
                for _ in range(2):
                    conn.request("GET", "/health")
                    resp = conn.getresponse()
                    payload = resp.read()
                    self.assertEqual(resp.status, 200)
                    self.assertFalse(resp.will_close)
                    self.assertEqual(json.loads(payload)["app"], "vela-gateway")
            finally:
                conn.close()

            # Loopback POST pool reuses TCP connection to llama-server mock.
            # Mock server itself closes connections; pool must recover cleanly.
            http_utils._LOOPBACK_POOL = http_utils._LoopbackConnectionPool()
            status, _ = http_utils.post_json(mock_server.url + "/v1/chat/completions", {"model": "m", "messages": []})
            self.assertEqual(status, 200)
            status, _ = http_utils.post_json(mock_server.url + "/v1/chat/completions", {"model": "m", "messages": []})
            self.assertEqual(status, 200)
        finally:
            gw.stop()
            gw.cleanup()
            mock_server.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
