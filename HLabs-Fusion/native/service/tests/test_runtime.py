"""Regression tests for model routing, inference admission and local HTTP reuse."""

import http.client
import json
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest import mock

from service import http_utils
from service.asr_queue import ASRQueue
from service.cloud_client import CloudConfig
from service.cloud_plan import parse_cloud_plan
from service.errors import CloudError, VelaError
from service.local_plan import parse_local_plan
from service.planner import Planner
from service.request_validation import validate_plan_request
from service.safety import sanitize_cloud_action


class PlanChecks(unittest.TestCase):
    def setUp(self):
        self.req = validate_plan_request({"text": "继续"}, max_pixels=100)
        self.click = {"type": "click", "params": {"nx": 0.3, "ny": 0.2}}

    def parse_both(self, steps, limit=8):
        doc = {"spoken": "准备操作", "actions": steps}
        yield parse_local_plan(doc, req=self.req, max_actions=limit)
        yield parse_cloud_plan(doc, req=self.req, max_actions=limit, config=CloudConfig())

    def test_partial_plans_never_bypass_confirmation(self):
        steps = [{"type": "invalid"}, {"type": "wait", "params": {"seconds": 1}}]
        for _, actions, dropped in self.parse_both(steps):
            self.assertEqual(dropped, 1)
            self.assertTrue(actions[0]["dangerous"])
            self.assertIn("过滤", actions[0]["danger_reason"])

    def test_truncation_is_visible_and_requires_confirmation(self):
        for spoken, actions, _ in self.parse_both([self.click, self.click], limit=1):
            self.assertEqual(len(actions), 1)
            self.assertTrue(actions[0]["dangerous"])
            self.assertIn("截断", spoken)

    def test_grounding_provenance_stays_local(self):
        self.click["grounding"] = {"raw": "fake"}
        local, cloud = list(self.parse_both([self.click]))
        self.assertEqual(local[1][0]["grounding"]["raw"], "local_deskforge_plan")
        self.assertIsNone(cloud[1][0]["grounding"])
        self.assertNotEqual(local[1][0]["id"], cloud[1][0]["id"])

    def test_number_is_not_a_boolean_risk_flag(self):
        for _, actions, _ in self.parse_both([dict(self.click, dangerous=0)]):
            self.assertTrue(actions[0]["dangerous"])

    def test_huge_numbers_are_rejected_without_conversion_overflow(self):
        huge = 10 ** 500
        for step in [
            {"type": "move", "params": {"nx": huge, "ny": 0}},
            {"type": "wait", "params": {"seconds": huge}},
            {"type": "drag", "params": dict(nx=0, ny=0, nx2=1, ny2=1, duration_ms=huge)},
        ]:
            self.assertIsNone(sanitize_cloud_action(step)[0])

    def planner(self, model, cloud=None):
        return Planner(llama=model, cloud_client=cloud, config={
            "agent": dict(max_actions=8, max_grounding_retries=2, plan_timeout_sec=30),
            "limits": dict(max_screenshot_pixels=100),
        })

    def test_structured_fallback_always_identifies_the_local_model(self):
        model, cloud = mock.Mock(), mock.Mock()
        cloud.complete.side_effect = CloudError("unavailable", "offline")
        planner = self.planner(model, cloud)
        for steps in ([], [self.click]):
            model.chat.return_value = json.dumps({"spoken": "本地结果", "actions": steps})
            result = planner.plan("fallback", {
                "text": "请规划步骤然后整理内容", "routing_preference": "cloud",
                "cloud": {"enabled": True, "base_url": "https://example.org", "model": "test"},
            })
            self.assertEqual(result["route"], "fallback")
            self.assertEqual(result["spoken"], "云端暂不可用，已改用本地模型回答。本地结果")
            self.assertEqual(len(result["actions"]), len(steps))
        self.assertEqual(cloud.complete.call_count, 2)

    def test_retry_skips_rule_and_supplies_bounded_attempts(self):
        model = mock.Mock()
        model.chat.return_value = json.dumps({"spoken": "换一种方式", "actions": [self.click]})
        planner = self.planner(model)
        payload = {"text": "打开 Safari", "routing_preference": "local"}
        self.assertEqual(planner.plan("initial", payload)["route"], "rules")
        payload.update(is_replan=True, attempts=[
            {"nx": 0.4421, "ny": 0.5811, "description": "上次", "hidden": "do_not_send"},
            {"nx": True, "ny": 999}, None,
        ])
        retry = planner.plan("retry", payload)
        self.assertEqual(retry["intent"], "local_agent_plan")
        model.chat.assert_called_once()
        prompt = model.chat.call_args.args[0][-1]["content"]
        self.assertIn("0.4421", prompt)
        self.assertNotIn("do_not_send", prompt)
        self.assertNotIn("999", prompt)


class AdmissionChecks(unittest.TestCase):
    def wait_for_queue(self, queue, count):
        deadline = time.monotonic() + 2
        while queue.pending_count != count and time.monotonic() < deadline:
            time.sleep(0.002)
        self.assertEqual(queue.pending_count, count)

    def test_final_supersedes_partial_before_running_inference_finishes(self):
        queue = ASRQueue(timeout=3)
        order = []

        def work(label, partial):
            with queue.turn(partial=partial):
                order.append(label)

        with ThreadPoolExecutor(max_workers=4) as workers:
            with queue.turn(partial=True):
                old = workers.submit(work, "old", True)
                self.wait_for_queue(queue, 1)
                first = workers.submit(work, "first", False)
                with self.assertRaises(VelaError) as stale:
                    old.result(timeout=1)
                self.assertEqual(stale.exception.code, "partial_superseded")
                second = workers.submit(work, "second", False)
                self.wait_for_queue(queue, 2)
                fresh = workers.submit(work, "fresh", True)
                self.wait_for_queue(queue, 3)
                self.assertFalse(order)
            for job in (first, second, fresh):
                job.result(timeout=1)
        self.assertEqual(order, ["first", "second", "fresh"])
        self.assertEqual(queue.pending_count, 0)

    def test_timeout_applies_to_the_first_waiter_and_frees_ticket(self):
        queue = ASRQueue(timeout=0.02)
        with queue.turn(partial=False):
            with self.assertRaises(VelaError) as busy:
                with queue.turn(partial=False):
                    self.fail("two concurrent model owners")
            self.assertEqual(busy.exception.code, "asr_busy")
            self.assertEqual(queue.pending_count, 0)
        with queue.turn(partial=False):
            self.assertEqual(queue.pending_count, 0)

    def test_shutdown_wakes_waiters_and_refuses_new_work(self):
        queue = ASRQueue(timeout=3)

        def run():
            with queue.turn(partial=False):
                self.fail("unexpected admission")

        with ThreadPoolExecutor(max_workers=1) as workers:
            with queue.turn(partial=False):
                waiter = workers.submit(run)
                self.wait_for_queue(queue, 1)
                queue.close()
                with self.assertRaises(VelaError) as closed:
                    waiter.result(timeout=1)
                self.assertEqual(closed.exception.code, "model_unavailable")
        with self.assertRaises(VelaError):
            run()
        self.assertEqual(queue.pending_count, 0)


class PoolChecks(unittest.TestCase):
    def setUp(self):
        self.pool = http_utils._LoopbackConnectionPool(max_idle=2)
        patch = mock.patch.object(http_utils, "_LOOPBACK_POOL", self.pool)
        patch.start()
        self.addCleanup(patch.stop)
        self.url = "http://127.0.0.1:8890/test"

    def test_actual_loopback_addresses_only(self):
        for host in ("127.0.0.1", "127.0.0.2", "localhost", "::1"):
            self.assertTrue(http_utils._is_loopback(host))
        for host in ("127.example.org", "127.0.0.1.invalid", "192.168.0.1"):
            self.assertFalse(http_utils._is_loopback(host))

    def test_idle_capacity_is_global_and_reused_timeout_is_updated(self):
        clients = [mock.Mock() for _ in range(3)]
        for port, client in enumerate(clients):
            self.pool._give(("localhost", port), client)
        clients[0].close.assert_called_once()
        self.assertIsNone(self.pool._take(("localhost", 0), 1))
        self.assertIs(self.pool._take(("localhost", 2), 3.5), clients[2])
        clients[2].sock.settimeout.assert_called_once_with(3.5)

    @mock.patch("service.http_utils.http.client.HTTPConnection")
    def test_fresh_post_is_not_replayed(self, connect):
        connect.return_value.getresponse.side_effect = http.client.RemoteDisconnected()
        with self.assertRaises(http.client.RemoteDisconnected):
            http_utils.post_json(self.url, {})
        connect.assert_called_once()
        connect.return_value.close.assert_called_once()

    @mock.patch("service.http_utils.http.client.HTTPConnection")
    def test_stale_socket_retries_once(self, connect):
        stale = mock.Mock()
        stale.request.side_effect = BrokenPipeError()
        self.pool._give(("127.0.0.1", 8890), stale)
        response = connect.return_value.getresponse.return_value
        response.status, response.length, response.will_close = 200, 0, False
        response.read.return_value = b"{}"
        self.assertEqual(http_utils.post_json(self.url, {}), (200, b"{}"))
        connect.assert_called_once()
        stale.close.assert_called_once()

    @mock.patch("service.http_utils.http.client.HTTPConnection")
    def test_truncated_response_is_not_pooled(self, connect):
        response = connect.return_value.getresponse.return_value
        response.read.return_value, response.length = b"{", 1
        with self.assertRaises(http.client.IncompleteRead):
            http_utils.post_json(self.url, {})
        connect.return_value.close.assert_called_once()
        self.assertIsNone(self.pool._take(("127.0.0.1", 8890), 1))


class StartupChecks(unittest.TestCase):
    def test_partial_models_are_not_ready(self):
        from scripts.wait_ready import states_for
        for payload in ({"status": "ok"}, {"models": "invalid"},
                        {"models": {"deskforge": {"state": "ready"}}},
                        {"models": {"deskforge": {"state": "starting"}, "asr": {"state": "ready"}}}):
            self.assertNotEqual(states_for(payload), ("ready", "ready"))

    def test_launcher_waits_for_both_models_and_ok_status(self):
        from scripts import wait_ready
        ready = {"asr": {"state": "ready"}, "deskforge": {"state": "ready"}}
        sequence = [None, {"status": "ok", "models": {}},
                    {"status": "degraded", "models": ready}, {"status": "ok", "models": ready}]
        with mock.patch.object(wait_ready, "probe", side_effect=sequence) as probe, \
                mock.patch.object(wait_ready.time, "sleep"), mock.patch("builtins.print"):
            self.assertEqual(wait_ready.wait(17870), 0)
            self.assertEqual(probe.call_count, len(sequence))

    def test_missing_model_produces_nonzero_exit(self):
        from scripts import wait_ready
        response = {"status": "degraded", "models": {"asr": {"state": "unavailable"}}}
        with mock.patch.object(wait_ready, "probe", return_value=response), mock.patch("builtins.print"):
            self.assertEqual(wait_ready.wait(17870), 1)
