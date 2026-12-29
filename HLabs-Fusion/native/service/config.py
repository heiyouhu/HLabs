"""Configuration loading and validation for the Vela gateway.

Order of precedence:
  Config/default.json -> Config/local.json (if present) -> --config file (if
  supplied) -> env -> CLI. Passing --config Config/default.json (as the app
  launcher does) therefore still respects Config/local.json.
"""

from __future__ import annotations

import copy
import json
import os
from pathlib import Path
from typing import Any, Dict, Mapping, Optional

DEFAULT_PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_LLAMA_COMMAND = "/opt/homebrew/bin/llama-server"
DEFAULT_LLAMA_ALIAS = "deskforge-gemma4-e4b"
ASR_MODEL_NAME = "Qwen3-ASR-0.6B-8bit"
DESKFORGE_MODEL_NAME = "DeskForge-Gemma4-E4B"
HARD_MAX_BODY_BYTES = 16 * 1024 * 1024
HARD_MAX_AUDIO_SECONDS = 45.0
MIN_AUDIO_SECONDS = 0.25
MAX_AUDIO_BASE64_BYTES = 12 * 1024 * 1024

_MODEL_ENV = {
    "asr_dir": "VELA_ASR_DIR",
    "deskforge_model": "VELA_DESKFORGE_MODEL",
    "deskforge_mmproj": "VELA_DESKFORGE_MMPROJ",
}


class ConfigError(Exception):
    pass


def deep_merge(base: dict, override: dict) -> dict:
    """Recursively merge dictionaries; non-dict values from override win."""

    result = copy.deepcopy(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = deep_merge(result[key], value)
        else:
            result[key] = copy.deepcopy(value)
    return result


def _read_json_object(path: Path) -> dict:
    try:
        with path.open("r", encoding="utf-8") as handle:
            value = json.load(handle)
    except FileNotFoundError as exc:
        raise ConfigError(f"找不到配置文件: {path}") from exc
    except json.JSONDecodeError as exc:
        raise ConfigError(f"配置文件不是有效 JSON: {path}（第 {exc.lineno} 行）") from exc
    except OSError as exc:
        raise ConfigError(f"无法读取配置文件: {path}") from exc
    if not isinstance(value, dict):
        raise ConfigError(f"配置文件顶层必须是 JSON 对象: {path}")
    return value


def _as_port(value: Any, label: str) -> int:
    if isinstance(value, bool):
        raise ConfigError(f"{label} 必须是 1..65535 的整数")
    try:
        port = int(value)
    except (TypeError, ValueError) as exc:
        raise ConfigError(f"{label} 必须是 1..65535 的整数") from exc
    if not 1 <= port <= 65535:
        raise ConfigError(f"{label} 必须是 1..65535 的整数")
    return port


def _as_number(value: Any, label: str, *, minimum: float, maximum: float) -> float:
    if isinstance(value, bool):
        raise ConfigError(f"{label} 必须是数字")
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise ConfigError(f"{label} 必须是数字") from exc
    if number != number or number in (float("inf"), float("-inf")):
        raise ConfigError(f"{label} 必须是有限数字")
    if number < minimum or number > maximum:
        raise ConfigError(f"{label} 必须在 {minimum}..{maximum} 之间")
    return number


def _as_int(value: Any, label: str, *, minimum: int, maximum: int) -> int:
    if isinstance(value, bool):
        raise ConfigError(f"{label} 必须是整数")
    try:
        number = int(value)
    except (TypeError, ValueError) as exc:
        raise ConfigError(f"{label} 必须是整数") from exc
    if not minimum <= number <= maximum:
        raise ConfigError(f"{label} 必须在 {minimum}..{maximum} 之间")
    return number


def _validate_host(value: Any, label: str) -> str:
    if not isinstance(value, str):
        raise ConfigError(f"{label} 必须是 127.0.0.1")
    host = value.strip().lower()
    if host == "localhost":
        host = "127.0.0.1"
    if host != "127.0.0.1":
        raise ConfigError(f"{label} 只允许绑定 127.0.0.1（收到 {value!r}）")
    return "127.0.0.1"


def _env_value(env: Mapping[str, str], name: str) -> Optional[str]:
    value = env.get(name)
    if value is None:
        return None
    value = str(value).strip()
    return value or None


def load_config(
    config_path: Optional[str] = None,
    *,
    env: Optional[Mapping[str, str]] = None,
    port: Optional[int] = None,
    host: Optional[str] = None,
    project_root: Optional[Path] = None,
) -> Dict[str, Any]:
    """Load, merge and fully validate configuration.

    Relative model paths resolve against the project root. VELA_MODELS_ROOT
    remaps relative model paths (and the default "Models/..." paths) before
    the more specific model env vars are applied. The gateway body limit is
    hard-capped at 16 MiB and the audio limit at 45 seconds.
    """

    root = Path(project_root).resolve() if project_root is not None else DEFAULT_PROJECT_ROOT
    environ = os.environ if env is None else env
    defaults_file = root / "Config" / "default.json"
    base = _read_json_object(defaults_file)

    local_file = root / "Config" / "local.json"
    config = (
        deep_merge(base, _read_json_object(local_file))
        if local_file.exists()
        else copy.deepcopy(base)
    )
    if config_path is not None:
        override_path = Path(config_path).expanduser()
        if not override_path.is_absolute():
            override_path = Path.cwd() / override_path
        # The app launcher passes `--config Config/default.json`; that file is
        # already the base and must not undo Config/local.json overrides.
        if override_path.resolve() != defaults_file.resolve():
            config = deep_merge(config, _read_json_object(override_path))

    for section in ("service", "llama", "models", "agent", "limits"):
        if not isinstance(config.get(section), dict):
            raise ConfigError(f"配置项 {section} 必须是对象")

    service = config["service"]
    llama_cfg = config["llama"]
    models = config["models"]
    agent = config["agent"]
    limits = config["limits"]

    # Model paths: optional models root (env) -> individual env overrides.
    for key in _MODEL_ENV:
        if not isinstance(models.get(key), str) or not models[key].strip():
            raise ConfigError(f"models.{key} 必须是非空字符串")
        models[key] = models[key].strip()

    models_root_value = _env_value(environ, "VELA_MODELS_ROOT")
    if models_root_value:
        models_root = Path(models_root_value).expanduser()
        if not models_root.is_absolute():
            models_root = root / models_root
        for key in _MODEL_ENV:
            candidate = Path(models[key]).expanduser()
            if candidate.is_absolute():
                continue
            parts = list(candidate.parts)
            if parts and parts[0].lower() == "models":
                parts = parts[1:]
            models[key] = str(models_root.joinpath(*parts))

    for key, env_name in _MODEL_ENV.items():
        value = _env_value(environ, env_name)
        if value:
            models[key] = value

    for key in _MODEL_ENV:
        candidate = Path(models[key]).expanduser()
        if not candidate.is_absolute():
            candidate = root / candidate
        models[key] = os.path.abspath(str(candidate))

    # Environment and CLI overrides for network settings.
    gw_port_env = _env_value(environ, "VELA_GATEWAY_PORT")
    if gw_port_env:
        service["port"] = _as_port(gw_port_env, "VELA_GATEWAY_PORT")
    llama_port_env = _env_value(environ, "VELA_LLAMA_PORT")
    if llama_port_env:
        llama_cfg["port"] = _as_port(llama_port_env, "VELA_LLAMA_PORT")
    llama_server_env = _env_value(environ, "VELA_LLAMA_SERVER")
    if llama_server_env:
        llama_cfg["command"] = llama_server_env
    if port is not None:
        service["port"] = _as_port(port, "service.port")
    if host is not None:
        service["host"] = host

    service["host"] = _validate_host(service.get("host"), "service.host")
    service["port"] = _as_port(service.get("port"), "service.port")

    llama_cfg["host"] = _validate_host(llama_cfg.get("host", "127.0.0.1"), "llama.host")
    llama_cfg["port"] = _as_port(llama_cfg.get("port"), "llama.port")
    llama_cfg["ctx_size"] = _as_int(llama_cfg.get("ctx_size", 8192), "llama.ctx_size", minimum=512, maximum=262144)
    llama_cfg["gpu_layers"] = _as_int(llama_cfg.get("gpu_layers", 99), "llama.gpu_layers", minimum=0, maximum=1000)
    llama_cfg["startup_timeout_sec"] = _as_number(
        llama_cfg.get("startup_timeout_sec", 120), "llama.startup_timeout_sec", minimum=1, maximum=900
    )
    llama_cfg["command"] = _as_nonempty_str(
        llama_cfg.get("command", DEFAULT_LLAMA_COMMAND), "llama.command"
    )
    llama_cfg["alias"] = _as_nonempty_str(llama_cfg.get("alias", DEFAULT_LLAMA_ALIAS), "llama.alias")
    llama_cfg["max_restarts"] = _as_int(llama_cfg.get("max_restarts", 2), "llama.max_restarts", minimum=0, maximum=10)
    llama_cfg["restart_delay_sec"] = _as_number(
        llama_cfg.get("restart_delay_sec", 1.0), "llama.restart_delay_sec", minimum=0, maximum=60
    )
    llama_cfg["health_poll_interval_sec"] = _as_number(
        llama_cfg.get("health_poll_interval_sec", 0.25),
        "llama.health_poll_interval_sec",
        minimum=0.05,
        maximum=10,
    )

    agent["max_actions"] = _as_int(agent.get("max_actions", 8), "agent.max_actions", minimum=1, maximum=100)
    agent["max_grounding_retries"] = _as_int(
        agent.get("max_grounding_retries", 2), "agent.max_grounding_retries", minimum=0, maximum=10
    )
    agent["action_settle_ms"] = _as_int(
        agent.get("action_settle_ms", 1000), "agent.action_settle_ms", minimum=0, maximum=60000
    )
    agent["plan_timeout_sec"] = _as_number(
        agent.get("plan_timeout_sec", 90), "agent.plan_timeout_sec", minimum=0.5, maximum=600
    )

    configured_body = _as_int(
        limits.get("max_body_bytes", HARD_MAX_BODY_BYTES), "limits.max_body_bytes", minimum=1024, maximum=1 << 30
    )
    limits["max_body_bytes"] = min(configured_body, HARD_MAX_BODY_BYTES)
    configured_audio = _as_number(
        limits.get("max_audio_seconds", HARD_MAX_AUDIO_SECONDS),
        "limits.max_audio_seconds",
        minimum=MIN_AUDIO_SECONDS,
        maximum=3600,
    )
    limits["max_audio_seconds"] = min(configured_audio, HARD_MAX_AUDIO_SECONDS)
    limits["max_screenshot_pixels"] = _as_int(
        limits.get("max_screenshot_pixels", 4_000_000),
        "limits.max_screenshot_pixels",
        minimum=10_000,
        maximum=100_000_000,
    )
    limits["model_image_max_pixels"] = _as_int(
        limits.get("model_image_max_pixels", 2_097_152),
        "limits.model_image_max_pixels",
        minimum=10_000,
        maximum=limits["max_screenshot_pixels"],
    )
    limits["max_audio_base64_bytes"] = MAX_AUDIO_BASE64_BYTES
    limits["min_audio_seconds"] = MIN_AUDIO_SECONDS

    return config


def _as_nonempty_str(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ConfigError(f"{label} 必须是非空字符串")
    return value.strip()
