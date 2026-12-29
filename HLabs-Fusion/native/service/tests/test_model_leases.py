"""Idle Fusion should load neither local model until its first request."""
import os
import sys
import unittest
from unittest.mock import Mock, patch

from service.fusion import ModelLeases


class ModelLeaseTests(unittest.TestCase):
    def setUp(self):
        self.gateway = Mock()
        self.gateway.config = {"models": {"asr_dir": "/unused"}}
        with patch.dict(os.environ, {"HLABS_VOICE_EAGER": "0"}):
            self.leases = ModelLeases(self.gateway)

    def check_idle_once(self):
        self.leases.last["voice"] = float("-inf")
        with patch.object(self.leases.stop, "wait", side_effect=[False, True]):
            self.leases.watch()

    def test_warm_and_release(self):
        with patch("service.fusion.threading.Thread"):
            self.leases.start()
        self.gateway.asr_engine.start.assert_not_called()
        self.gateway.supervisor.start.assert_not_called()
        self.assertEqual(self.leases.asleep, {"voice", "vision"})
        engine = self.gateway.asr_engine
        self.leases.handle("listen", "id", {"active": True})
        self.leases.handle("listen", "id", {"active": True})
        engine.start.assert_called_once()
        self.check_idle_once()
        engine.close.assert_not_called()
        self.leases.handle("listen", "id", {"active": False})
        self.leases.active["voice"] = 1
        self.check_idle_once()
        engine.close.assert_not_called()
        self.leases.active["voice"] = 0
        engine.status.return_value = {"state": "loading"}
        self.check_idle_once()
        engine.close.assert_not_called()
        engine.status.return_value = {"state": "ready"}
        mlx = Mock()
        with patch.dict(sys.modules, {"mlx.core": mlx}), patch("service.fusion.ASREngine"):
            self.check_idle_once()
        engine.close.assert_called_once()
        mlx.clear_cache.assert_called_once()
        self.assertIn("voice", self.leases.asleep)
        self.leases.handle("listen", "id", {"active": True})
        self.gateway.asr_engine.start.assert_called_once()
        self.assertNotIn("voice", self.leases.asleep)

    def test_optional_prewarm(self):
        with patch.dict(os.environ, {"HLABS_VOICE_EAGER": "1"}), patch("service.fusion.threading.Thread"):
            ModelLeases(self.gateway).start()
        self.gateway.asr_engine.start.assert_called_once()
        self.gateway.supervisor.start.assert_not_called()

    def test_structured_error_needs_no_model(self):
        result = self.leases.handle("brief", "id", {
            "text": "帮我修好它，屏幕参考：main.js ReferenceError: count is not defined"
        })
        self.assertIn("main.js", result["summary"])
        self.assertIn("ReferenceError", result["summary"])
        self.gateway.supervisor.start.assert_not_called()
        self.gateway.asr_engine.start.assert_not_called()
        self.gateway.llama_client.chat.assert_not_called()
        self.assertEqual(self.leases.asleep, {"voice", "vision"})

    def test_unstructured_brief_still_uses_local_model(self):
        self.gateway.supervisor.status.return_value = {"state": "ready"}
        self.gateway.llama_client.chat.return_value = "检查当前页面的排版"
        result = self.leases.handle("brief", "id", {"text": "帮我看看这个页面"})
        self.assertEqual(result["summary"], "检查当前页面的排版")
        self.gateway.supervisor.start.assert_called_once()
        self.assertEqual(self.leases.active["vision"], 0)
