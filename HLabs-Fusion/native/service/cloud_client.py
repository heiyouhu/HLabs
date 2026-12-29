"""User-configured OpenAI-compatible cloud client.

The API key is held only in a non-repr request object and an Authorization
header. It is never logged, returned in errors, or persisted by the gateway.
Redirects are not followed, so credentials cannot be forwarded to another
endpoint.
"""

from __future__ import annotations

import http.client
import json
import socket
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional
from urllib.parse import urlsplit

from service import http_utils
from service.errors import CloudError


def validate_cloud_base_url(value: Any) -> str:
    raw = http_utils.validate_http_url(value)
    parts = urlsplit(raw)
    if parts.query or parts.fragment:
        raise ValueError("云端 base_url 不允许包含 query 或 fragment")
    return raw.rstrip("/")


def cloud_chat_endpoint(base_url: str) -> str:
    base = validate_cloud_base_url(base_url)
    if base.lower().endswith("/chat/completions"):
        return base
    return base + "/chat/completions"


@dataclass
class CloudConfig:
    enabled: bool = False
    base_url: str = ""
    api_key: str = field(default="", repr=False)
    model: str = ""
    send_screenshot: bool = False

    def __repr__(self) -> str:
        return (
            "CloudConfig("
            f"enabled={self.enabled!r}, model={self.model!r}, "
            f"send_screenshot={self.send_screenshot!r}, api_key='***')"
        )

    def usability_problem(self) -> Optional[str]:
        if not self.enabled:
            return "disabled"
        try:
            validate_cloud_base_url(self.base_url)
        except ValueError:
            return "invalid_base_url"
        if not isinstance(self.model, str) or not self.model.strip():
            return "missing_model"
        return None

    @property
    def usable(self) -> bool:
        return self.usability_problem() is None


def parse_cloud_config(raw: Any) -> CloudConfig:
    if not isinstance(raw, dict):
        return CloudConfig()
    base_url = raw.get("base_url")
    api_key = raw.get("api_key")
    model = raw.get("model")
    return CloudConfig(
        enabled=raw.get("enabled") is True,
        base_url=base_url.strip() if isinstance(base_url, str) else "",
        api_key=api_key.strip() if isinstance(api_key, str) else "",
        model=model.strip() if isinstance(model, str) else "",
        send_screenshot=raw.get("send_screenshot") is True,
    )


class CloudClient:
    """Stateless OpenAI-compatible chat-completions client (no redirects)."""

    def complete(
        self,
        config: CloudConfig,
        messages: List[dict],
        *,
        timeout: float = 90.0,
        max_tokens: int = 1200,
    ) -> str:
        problem = config.usability_problem()
        if problem is not None:
            raise CloudError(problem, "云端配置不可用。", 503)
        try:
            endpoint = cloud_chat_endpoint(config.base_url)
        except ValueError as exc:
            raise CloudError("invalid_base_url", "云端 base_url 无效。", 503) from exc
        headers: Dict[str, str] = {}
        if config.api_key:
            headers["Authorization"] = "Bearer " + config.api_key
        payload = {
            "model": config.model,
            "messages": messages,
            "temperature": 0.0,
            "max_tokens": int(max_tokens),
            "stream": False,
        }
        try:
            status, raw = http_utils.post_json(
                endpoint,
                payload,
                headers=headers,
                timeout=float(timeout),
                max_response_bytes=4 * 1024 * 1024,
            )
        except http_utils.ResponseTooLarge as exc:
            raise CloudError("response_too_large", "云端响应过大。", 502) from exc
        except (socket.timeout, TimeoutError) as exc:
            raise CloudError("timeout", "云端请求超时。", 504) from exc
        except (OSError, http.client.HTTPException, ValueError) as exc:
            raise CloudError("network", "无法连接云端服务。", 502) from exc
        if not 200 <= status < 300:
            if status in (401, 403):
                raise CloudError("http_error", "云端认证失败。", 502, http_status=status)
            raise CloudError(
                "http_error", f"云端服务返回 HTTP {status}。", 502, http_status=status
            )
        try:
            document = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise CloudError("invalid_response", "云端返回了无效的 JSON。", 502) from exc
        choices = document.get("choices") if isinstance(document, dict) else None
        if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
            raise CloudError("invalid_response", "云端返回内容缺少 choices。", 502)
        message = choices[0].get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, str):
            text = content.strip()
        elif isinstance(content, list):
            parts: List[str] = []
            for item in content:
                if isinstance(item, dict) and isinstance(item.get("text"), str):
                    parts.append(item["text"])
            text = "\n".join(parts).strip()
        else:
            text = ""
        if not text:
            raise CloudError("invalid_response", "云端返回空内容。", 502)
        return text
