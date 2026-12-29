#!/usr/bin/env python3
"""Measure real Vela model operations and print one raw JSON report to stdout.

Requires VELA_TEST_SAMPLES to point at a directory containing zh.wav, en.wav,
mixed.wav and ui_login.png. This script starts an ephemeral-port gateway,
loads the real local models and always stops the processes it started.
Diagnostics go to stderr; no Docs/Performance.md is written here.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import platform
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from service.tests.support import GatewayProcess, b64, free_port, socket_is_closed


def _rows():
    output = subprocess.check_output(
        ["ps", "-axo", "pid=,ppid=,rss=,comm="], text=True, stderr=subprocess.DEVNULL
    )
    result = []
    for line in output.splitlines():
        parts = line.strip().split(None, 3)
        if len(parts) < 4:
            continue
        try:
            result.append(
                {
                    "pid": int(parts[0]),
                    "ppid": int(parts[1]),
                    "rss_kb": int(parts[2]),
                    "command": parts[3],
                }
            )
        except ValueError:
            continue
    return result


def process_tree_memory(root_pid: int) -> dict:
    rows = _rows()
    by_parent = {}
    by_pid = {}
    for row in rows:
        by_parent.setdefault(row["ppid"], []).append(row)
        by_pid[row["pid"]] = row
    queue = [root_pid]
    seen = set()
    selected = []
    while queue:
        pid = queue.pop(0)
        if pid in seen:
            continue
        seen.add(pid)
        row = by_pid.get(pid)
        if row is None:
            continue
        selected.append(row)
        queue.extend(item["pid"] for item in by_parent.get(pid, []))
    llama = [row for row in selected if "llama-server" in row["command"]]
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
        "gateway_rss_mb": round(
            sum(row["rss_kb"] for row in selected if row["pid"] == root_pid) / 1024.0, 1
        ),
        "llama_server_rss_mb": round(sum(row["rss_kb"] for row in llama) / 1024.0, 1),
        "combined_rss_mb": round(sum(row["rss_kb"] for row in selected) / 1024.0, 1),
    }


def _sysctl(name: str) -> str:
    try:
        return subprocess.check_output(["sysctl", "-n", name], text=True).strip()
    except Exception:
        return ""


def _call(gateway, path, payload, timeout=120):
    started = time.perf_counter()
    status, body, _headers = gateway.request("POST", path, payload, timeout=timeout)
    wall_ms = round((time.perf_counter() - started) * 1000.0, 2)
    if status != 200:
        raise RuntimeError("%s returned status %s: %r" % (path, status, body))
    return body, wall_ms


def _brief_error(message: str) -> None:
    print("benchmark_models: " + message, file=sys.stderr)


def run(args) -> dict:
    samples_value = (args.samples or os.environ.get("VELA_TEST_SAMPLES", "")).strip()
    if not samples_value:
        raise ValueError("需要 --samples 或 VELA_TEST_SAMPLES 指向真实样例目录")
    samples = Path(samples_value).expanduser().resolve()
    missing = [
        name
        for name in ("zh.wav", "en.wav", "mixed.wav", "ui_login.png")
        if not (samples / name).is_file()
    ]
    if missing:
        raise ValueError("样例缺失: " + ", ".join(missing))
    runs = max(1, int(args.runs))
    shot = b64((samples / "ui_login.png").read_bytes())
    capture = {
        "origin_x": 0,
        "origin_y": 0,
        "width_points": 1280,
        "height_points": 800,
        "scale": 1,
    }
    report = {
        "schema": "vela-benchmark-v1",
        "generated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "environment": {
            "platform": platform.platform(),
            "machine": platform.machine(),
            "python": platform.python_version(),
            "cpu": _sysctl("machdep.cpu.brand_string"),
            "memory_bytes": int(_sysctl("hw.memsize") or 0),
        },
        "gateway_config": {"runs": runs, "warmup": bool(args.warmup)},
        "operations": {},
        "memory": {},
        "cleanup": {},
        "errors": [],
    }
    gateway = None
    llama_port = None
    try:
        llama_port = free_port()
        gateway = GatewayProcess(
            config_overrides={
                "llama": {"port": llama_port, "startup_timeout_sec": 120},
                "agent": {
                    "plan_timeout_sec": 90,
                    "max_grounding_retries": 1,
                    "max_actions": 8,
                }
            },
            wait_for_ok=True,
            health_timeout=200.0,
        )
        report["ports"] = {"gateway": gateway.port, "llama": llama_port}
        report["startup_s"] = round(gateway.ready_after_s, 3)
        report["health_at_ready"] = gateway.health_at_ready
        report["memory"]["after_startup"] = process_tree_memory(gateway.proc.pid)

        if args.warmup:
            _call(
                gateway,
                "/v1/asr",
                {"audio_wav_base64": b64((samples / "zh.wav").read_bytes()), "language": "auto"},
            )
            _call(
                gateway,
                "/v1/ground",
                {"screenshot_base64": shot, "instruction": "登录按钮", "action": "click"},
            )
            _call(gateway, "/v1/plan", {"text": "你好，请用一句话介绍你自己。"})
            report["warmup_done"] = True

        asr_results = {}
        for name in ("zh", "en", "mixed"):
            audio = b64((samples / (name + ".wav")).read_bytes())
            samples_out = []
            for _ in range(runs):
                body, wall = _call(
                    gateway,
                    "/v1/asr",
                    {"audio_wav_base64": audio, "language": "auto", "partial": False},
                )
                samples_out.append(
                    {
                        "latency_ms": body.get("latency_ms"),
                        "wall_ms": wall,
                        "text": body.get("text"),
                        "language": body.get("language"),
                    }
                )
            asr_results[name] = samples_out
        report["operations"]["asr"] = asr_results

        grounds = []
        for _ in range(runs):
            body, wall = _call(
                gateway,
                "/v1/ground",
                {"screenshot_base64": shot, "instruction": "登录按钮", "action": "click"},
            )
            grounds.append(
                {
                    "latency_ms": body.get("latency_ms"),
                    "wall_ms": wall,
                    "nx": body.get("nx"),
                    "ny": body.get("ny"),
                    "raw": body.get("raw"),
                }
            )
        report["operations"]["ground_login_button"] = grounds

        analyze_results = []
        for _ in range(runs):
            body, wall = _call(
                gateway,
                "/v1/analyze",
                {
                    "screenshot_base64": shot,
                    "question": "屏幕上有什么？",
                    "context": {"app_name": "Vela Benchmark", "window_title": "Login"},
                },
            )
            analyze_results.append(
                {"latency_ms": body.get("latency_ms"), "wall_ms": wall, "summary": body.get("summary")}
            )
        report["operations"]["analyze"] = analyze_results

        read_plans = []
        for _ in range(runs):
            body, wall = _call(
                gateway,
                "/v1/plan",
                {"text": "读屏", "screenshot_base64": shot, "context": {"app_name": "Vela Benchmark"}},
            )
            read_plans.append(
                {"latency_ms": body.get("latency_ms"), "wall_ms": wall, "spoken": body.get("spoken")}
            )
        report["operations"]["plan_read_screen"] = read_plans

        click_plans = []
        for _ in range(runs):
            body, wall = _call(
                gateway,
                "/v1/plan",
                {
                    "text": "点击登录按钮",
                    "screenshot_base64": shot,
                    "capture": capture,
                },
            )
            action = (body.get("actions") or [{}])[0]
            click_plans.append(
                {
                    "latency_ms": body.get("latency_ms"),
                    "wall_ms": wall,
                    "route": body.get("route"),
                    "type": action.get("type"),
                    "params": action.get("params"),
                    "grounding": action.get("grounding"),
                }
            )
        report["operations"]["plan_click_login"] = click_plans

        chats = []
        for _ in range(runs):
            body, wall = _call(gateway, "/v1/plan", {"text": "你好，请用一句话介绍你自己。"})
            chats.append(
                {"latency_ms": body.get("latency_ms"), "wall_ms": wall, "spoken": body.get("spoken")}
            )
        report["operations"]["local_chat"] = chats

        rule_times = []
        for text in ("向下滚动五行", "打开 Safari", "隐藏界面"):
            body, wall = _call(gateway, "/v1/plan", {"text": text})
            rule_times.append(
                {
                    "text": text,
                    "wall_ms": wall,
                    "latency_ms": body.get("latency_ms"),
                    "type": (body.get("actions") or [{}])[0].get("type"),
                }
            )
        report["operations"]["rules"] = rule_times

        report["memory"]["after_operations"] = process_tree_memory(gateway.proc.pid)
        report["uptime_at_end_s"] = round(time.monotonic() - gateway.started_at, 3)
    finally:
        if gateway is not None:
            memory_before = None
            if gateway.proc is not None and gateway.proc.poll() is None:
                try:
                    memory_before = process_tree_memory(gateway.proc.pid)
                except Exception:
                    memory_before = None
            gateway.stop()
            report["cleanup"] = {
                "gateway_port_closed": socket_is_closed(gateway.port),
                "llama_port_closed": socket_is_closed(llama_port) if llama_port else False,
            }
            if memory_before is not None:
                report["memory"]["before_shutdown"] = memory_before
            gateway.cleanup()
    return report


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Vela 本地模型网关性能测量（原始 JSON 输出到 stdout）")
    parser.add_argument("--samples", help="样例目录；缺省取 VELA_TEST_SAMPLES")
    parser.add_argument("--runs", type=int, default=1, help="每项测量的重复次数（默认 1）")
    parser.add_argument("--no-warmup", dest="warmup", action="store_false", help="跳过预热")
    parser.set_defaults(warmup=True)
    args = parser.parse_args(argv)
    try:
        report = run(args)
    except Exception as exc:
        _brief_error("%s: %s" % (type(exc).__name__, exc))
        return 1
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
