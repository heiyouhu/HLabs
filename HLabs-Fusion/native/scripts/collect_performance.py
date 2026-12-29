#!/usr/bin/env python3
"""Collect reproducible whole-product performance evidence on the running Mac.

Reads process CPU/RSS, system-wide GPU utilization (ioreg), gateway metrics,
and measures warm local RPC latency. Outputs Performance/results.json.
"""
from __future__ import annotations

import base64
import datetime as dt
import json
import os
import platform
import re
import statistics
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GATEWAY = "http://127.0.0.1:17870"
SAMPLES = Path(os.environ.get("VELA_TEST_SAMPLES", str(Path.home() / "skydive-local" / "samples")))


def sh(args: list[str]) -> str:
    return subprocess.run(args, check=False, capture_output=True, text=True, timeout=12).stdout.strip()


def rpc(path: str, payload=None, timeout=90):
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(GATEWAY + path, data=data, headers={"Content-Type": "application/json"} if data else {}, method="POST" if data else "GET")
    t0 = time.perf_counter()
    with urllib.request.urlopen(req, timeout=timeout) as response:
        body = json.load(response)
    return body, (time.perf_counter() - t0) * 1000.0


def find_pid(pattern: str) -> int | None:
    out = sh(["pgrep", "-f", pattern])
    pids = [int(x) for x in out.split() if x.isdigit()]
    return pids[0] if pids else None


def cpu_seconds(pid: int) -> float | None:
    out = sh(["ps", "-p", str(pid), "-o", "cputime="])
    if not out:
        return None
    parts = out.split(":")
    try:
        if len(parts) == 3:
            return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
        if len(parts) == 2:
            return int(parts[0]) * 60 + float(parts[1])
        return float(out)
    except ValueError:
        return None


def rss_mb(pid: int) -> float | None:
    out = sh(["ps", "-p", str(pid), "-o", "rss="])
    try:
        return round(int(out) / 1024.0, 1)
    except ValueError:
        return None


def gpu_stats() -> dict:
    out = sh(["ioreg", "-r", "-d", "1", "-c", "IOAccelerator"])
    result = {}
    for key in ["Device Utilization %", "Renderer Utilization %", "Tiler Utilization %", "In use system memory", "Alloc system memory"]:
        m = re.search(r'"' + re.escape(key) + r'"=(\d+)', out)
        if m:
            result[key] = int(m.group(1)) if key.endswith("%") else round(int(m.group(1)) / (1024 * 1024), 1)
    return result


def sample_processes(names: dict[str, int | None], seconds: float = 8.0, interval: float = 0.5) -> dict:
    first_cpu = {name: (cpu_seconds(pid) if pid else None) for name, pid in names.items()}
    t0 = time.monotonic()
    gpu_samples = []
    rss = {name: [] for name in names}
    while time.monotonic() - t0 < seconds:
        for name, pid in names.items():
            if pid:
                val = rss_mb(pid)
                if val is not None:
                    rss[name].append(val)
        gpu = gpu_stats()
        if gpu:
            gpu_samples.append(gpu)
        time.sleep(interval)
    wall = time.monotonic() - t0
    result = {"sample_seconds": round(wall, 2), "processes": {}}
    for name, pid in names.items():
        entry = {"pid": pid}
        if pid and first_cpu[name] is not None:
            end_cpu = cpu_seconds(pid)
            if end_cpu is not None:
                entry["average_cpu_percent_one_core"] = round(max(0.0, end_cpu - first_cpu[name]) / wall * 100.0, 1)
        entry["rss_mb_avg"] = round(statistics.mean(rss[name]), 1) if rss[name] else None
        entry["rss_mb_max"] = round(max(rss[name]), 1) if rss[name] else None
        result["processes"][name] = entry
    if gpu_samples:
        result["gpu_system_wide"] = {
            key: {
                "avg": round(statistics.mean(s[key] for s in gpu_samples if key in s), 1),
                "max": max(s[key] for s in gpu_samples if key in s),
            }
            for key in gpu_samples[0]
            if any(key in s for s in gpu_samples)
        }
        result["gpu_note"] = "ioreg IOAccelerator PerformanceStatistics is system-wide, not per-process."
    return result


def main() -> int:
    health, _ = rpc("/health")
    if health.get("app") != "vela-gateway":
        print("gateway not running", file=sys.stderr)
        return 2
    pids = {
        "app": find_pid("/dist/Vela.app/Contents/MacOS/Vela"),
        "gateway": find_pid("service/vela_daemon.py"),
        "llama_server": find_pid("llama-server.*DeskForge-Gemma4-E4B"),
    }
    result = {
        "schema": "vela-performance-v1",
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "environment": {
            "hardware": sh(["sysctl", "-n", "machdep.cpu.brand_string"]),
            "memory_bytes": int(sh(["sysctl", "-n", "hw.memsize"]) or 0),
            "macos": sh(["sw_vers", "-productVersion"]),
            "kernel": platform.release(),
            "architecture": platform.machine(),
            "python": platform.python_version(),
        },
        "health": health,
    }
    print("Sampling idle processes for 8s…", flush=True)
    result["idle_sample"] = sample_processes(pids, seconds=8.0, interval=0.5)

    # Warm local RPC latency measurements against the live gateway.
    latencies = {}
    for _ in range(2):
        rpc("/health")
        rpc("/v1/plan", {"text": "向下滚动", "context": {}}, timeout=30)
    latencies["health_ms"] = []
    for _ in range(10):
        t0 = time.perf_counter()
        rpc("/health")
        latencies["health_ms"].append((time.perf_counter() - t0) * 1000.0)
    latencies["plan_scroll_ms"] = []
    for _ in range(10):
        body, wall = rpc("/v1/plan", {"text": "向下滚动", "context": {}}, timeout=30)
        latencies["plan_scroll_ms"].append(wall)
    latencies["local_chat_ms"] = []
    for i in range(3):
        body, wall = rpc("/v1/plan", {"text": "用一句简短中文介绍你自己", "context": {}, "routing_preference": "local"}, timeout=60)
        latencies["local_chat_ms"].append(wall)
        result.setdefault("local_chat_samples", []).append({"wall_ms": round(wall, 1), "latency_ms": body.get("latency_ms"), "reply": body.get("spoken")})
    for key, values in latencies.items():
        result.setdefault("latency_summary_ms", {})[key] = {
            "n": len(values), "median": round(statistics.median(values), 2),
            "min": round(min(values), 2), "max": round(max(values), 2),
        }
    result["rpc_latencies"] = {k: [round(v, 2) for v in vals] for k, vals in latencies.items()}

    if all((SAMPLES / n).exists() for n in ["zh.wav", "en.wav", "mixed.wav", "ui_login.png"]):
        asr_results = {}
        for name, lang in [("zh.wav", "auto"), ("en.wav", "auto"), ("mixed.wav", "auto")]:
            audio = base64.b64encode((SAMPLES / name).read_bytes()).decode()
            body, wall = rpc("/v1/asr", {"audio_wav_base64": audio, "language": lang, "partial": False}, timeout=60)
            asr_results[name] = {"wall_ms": round(wall, 1), "latency_ms": body.get("latency_ms"), "text": body.get("text"), "language": body.get("language")}
        result["asr_measurements"] = asr_results
        screenshot = base64.b64encode((SAMPLES / "ui_login.png").read_bytes()).decode()
        body, wall = rpc("/v1/ground", {"screenshot_base64": screenshot, "instruction": "Login button", "action": "click"}, timeout=60)
        result["ground_measurement"] = {"wall_ms": round(wall, 1), "response": body}
        body, wall = rpc("/v1/analyze", {"screenshot_base64": screenshot, "question": "屏幕上有什么？请简明扼要。", "context": {}}, timeout=90)
        result["analyze_measurement"] = {"wall_ms": round(wall, 1), "latency_ms": body.get("latency_ms"), "summary_chars": len(body.get("summary", ""))}
    try:
        metrics, _ = rpc("/metrics")
        result["gateway_metrics"] = metrics
    except Exception as exc:
        result["gateway_metrics_error"] = str(exc)
    result["running_processes_after"] = {name: {"pid": pid, "rss_mb": rss_mb(pid) if pid else None} for name, pid in pids.items()}

    out = ROOT / "Performance" / "results.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"output": str(out), "idle_sample": result["idle_sample"], "latency_summary_ms": result["latency_summary_ms"]}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
