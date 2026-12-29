"""Wait for both local models. Do not count a listening socket as readiness."""
import http.client
import json
import sys
import time


def probe(port):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=1.5)
    try:
        client.request("GET", "/health")
        response = client.getresponse()
        health = json.loads(response.read(65536))
        if response.status == 200 and isinstance(health, dict) and health.get("app") == "vela-gateway":
            return health
    except (OSError, http.client.HTTPException, ValueError):
        pass
    finally:
        client.close()
    return None


def states_for(health):
    models = health.get("models")
    if not isinstance(models, dict):
        return ("unknown", "unknown")
    return tuple(models[key].get("state", "unknown") if isinstance(models.get(key), dict) else "unknown"
                 for key in ("asr", "deskforge"))


def wait(port, timeout=125):
    started = time.monotonic()
    previous = None
    while time.monotonic() - started < timeout:
        health = probe(port)
        if health:
            states = states_for(health)
            if health.get("status") == "ok" and states == ("ready", "ready"):
                print(f"▸ 语音识别和对话模型均已就绪（{time.monotonic() - started:.1f} 秒）")
                return 0
            if states != previous:
                print(f"▸ 语音识别 {states[0]} · 对话模型 {states[1]}", flush=True)
                previous = states
            if "unavailable" in states:
                break
        elif previous is None and time.monotonic() - started > 20:
            break
        time.sleep(0.35)
    print("模型尚未全部就绪。请在 Vela 的“设置与权限 → 本地模型”查看状态。", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(wait(int(sys.argv[1])))
