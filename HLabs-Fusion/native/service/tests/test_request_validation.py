"""Boundaries shared by planning, screen analysis and grounding."""

import unittest

from service.errors import VelaError
from service.request_validation import (
    context_for_prompt,
    normalize_context,
    read_screenshot,
    validate_plan_request,
)


class RequestValidationTests(unittest.TestCase):
    def test_shared_context(self):
        raw = {"app_name": 15, "window_title": True, "focused_role": [],
               "ax_summary": "字" * 13_000, "is_secure_field": True}
        plan = validate_plan_request({"text": "问题", "context": raw}, max_pixels=100)
        context = normalize_context(raw)
        self.assertEqual(plan["context"], context)
        self.assertEqual(context["app_name"], "15")
        self.assertEqual(context["window_title"], "true")
        self.assertEqual(context["focused_role"], "")
        self.assertEqual(len(context["ax_summary"]), 12_000)
        self.assertIn("is_secure_field: true", context_for_prompt(context, ax_limit=5))
        self.assertTrue(context_for_prompt(context, ax_limit=5).endswith("字字字字…"))

    def test_blank_screenshot_depends_on_operation(self):
        for raw in (None, "   "):
            self.assertIsNone(read_screenshot(raw, max_pixels=10))
            for purpose in ("定位界面目标", "屏幕分析"):
                with self.assertRaises(VelaError) as error:
                    read_screenshot(raw, max_pixels=10, required_for=purpose)
                self.assertEqual(error.exception.code, "missing_screenshot")
                self.assertIn(purpose, error.exception.message)

    def test_invalid_image_has_one_error_code(self):
        for purpose in ("", "定位界面目标", "屏幕分析"):
            with self.assertRaises(VelaError) as error:
                read_screenshot("?", max_pixels=10, required_for=purpose)
            self.assertEqual((error.exception.code, error.exception.status), ("invalid_screenshot", 400))

    def test_replan_context_bounds(self):
        history = [{"role": "user", "content": str(i)} for i in range(10)]
        attempts = [{"nx": i / 10} for i in range(10)]
        request = validate_plan_request(
            {"text": "  重试  ", "history": history, "attempts": attempts, "is_replan": True},
            max_pixels=100,
        )
        self.assertEqual(request["text"], "重试")
        self.assertTrue(request["is_replan"])
        self.assertEqual(request["history"], history[-8:])
        self.assertEqual(request["attempts"], attempts[:8])

    def test_invalid_capture_is_rejected_before_routing(self):
        for invalid in (True, -1, 0, float("inf"), float("nan"), 10**400):
            with self.subTest(scale=invalid), self.assertRaises(VelaError) as error:
                validate_plan_request({"text": "移动", "capture": {"scale": invalid}}, max_pixels=10)
            self.assertEqual(error.exception.code, "invalid_request")
