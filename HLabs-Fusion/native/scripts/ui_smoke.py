#!/usr/bin/env python3
"""Deep-link UI smoke test against a running Vela.app + gateway.

It validates the real UI→gateway→local-model→UI round trip by watching the
app's own structured event log. It does not click macOS permission prompts.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path


def health_ok() -> bool:
    try:
        with urllib.request.urlopen("http://127.0.0.1:17870/health", timeout=2) as response:
            return json.load(response).get("app") == "vela-gateway"
    except Exception:
        return False


def read_events(path: Path) -> list[dict]:
    if not path.exists():
        return []
    events = []
    for line in path.read_text(errors="replace").splitlines():
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            pass
    return events


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--app", default=str(Path(__file__).resolve().parents[1] / "dist/Vela.app"))
    parser.add_argument("--event-log", default=os.path.expanduser("~/Library/Logs/Vela/events.jsonl"))
    parser.add_argument("--text", default="你好，请用一句话介绍你自己")
    parser.add_argument("--timeout", type=float, default=25.0)
    args = parser.parse_args()

    if not health_ok():
        print("FAIL: gateway is not reachable on 127.0.0.1:17870", file=sys.stderr)
        return 2
    event_path = Path(args.event_log)
    if not event_path.exists():
        print(f"FAIL: event log not found: {event_path}", file=sys.stderr)
        return 2

    # Only consider events appended after this point.
    initial_count = len(read_events(event_path))
    command = ["open", "-a", args.app]
    url = "vela://chat?text=" + urllib.parse.quote(args.text)
    subprocess.run(command + [url], check=True)

    deadline = time.time() + args.timeout
    new_events: list[dict] = []
    while time.time() < deadline:
        time.sleep(0.4)
        all_events = read_events(event_path)
        new_events = all_events[initial_count:]
        if any(e.get("event") == "plan.completed" for e in new_events) and any(
            e.get("event") == "assistant.message" and not e.get("error") for e in new_events
        ):
            break

    kinds = [e.get("event") for e in new_events]
    success = (
        "user.submitted" in kinds
        and "plan.received" in kinds
        and "plan.completed" in kinds
        and any(e.get("event") == "assistant.message" and not e.get("error") and e.get("characters", 0) > 0 for e in new_events)
    )
    if success:
        characters = next(e["characters"] for e in new_events if e.get("event") == "assistant.message" and not e.get("error"))
        plan = next(e for e in new_events if e.get("event") == "plan.received")
        print("PASS: real UI round trip")
        print(f"  route={plan.get('route')} latency_ms={float(plan.get('latency_ms') or 0):.1f}")
        print(f"  reply_characters={characters}")
        print(f"  events={kinds}")
    else:
        print("FAIL: expected event sequence not observed", file=sys.stderr)
        print(f"  events={kinds}", file=sys.stderr)

    # Leave the UI compact again; do not stop the service the user may want.
    subprocess.run(command + ["vela://collapse"], check=False)
    return 0 if success else 1


if __name__ == "__main__":
    raise SystemExit(main())
