#!/usr/bin/env python3
"""Vela local model gateway (v1). Run with --help for options."""

from __future__ import annotations

import argparse
import json
import logging
import os
import signal
import sys
import threading
from pathlib import Path
from typing import Optional

_ROOT = Path(__file__).resolve().parent.parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from service.config import ConfigError, load_config
from service.errors import VelaError
from service.gateway import GatewayService
from service.http_server import VelaHTTPServer, json_error
from service.http_utils import validate_http_url


def _configure_logging(level: int = logging.INFO) -> logging.Logger:
    logging.basicConfig(
        stream=sys.stderr,
        level=level,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        force=True,
    )
    return logging.getLogger("vela.gateway")


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Vela 本地模型网关（127.0.0.1，HTTP v1）"
    )
    parser.add_argument(
        "--config",
        help="额外配置 JSON（深度合并到内置 Config/default.json；相对路径按当前目录解析）",
    )
    parser.add_argument(
        "--host",
        help="监听地址；只允许 127.0.0.1（默认来自 service.host）",
    )
    parser.add_argument(
        "--port",
        type=int,
        help="网关端口（覆盖配置与 VELA_GATEWAY_PORT）",
    )
    parser.add_argument(
        "--mock-llama-url",
        help="只用于测试：使用这个 OpenAI 兼容 mock 根地址，不启动 llama-server",
    )
    return parser


def _mock_url_problem(url: str) -> Optional[str]:
    try:
        validate_http_url(url)
    except ValueError as exc:
        return str(exc)
    return None


def main(argv=None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    logger = _configure_logging()
    try:
        config = load_config(args.config, port=args.port, host=args.host)
    except ConfigError as exc:
        print(
            json.dumps(json_error("invalid_config", str(exc)), ensure_ascii=False),
            file=sys.stderr,
        )
        return 2
    if args.mock_llama_url:
        problem = _mock_url_problem(args.mock_llama_url)
        if problem is not None:
            print(
                json.dumps(
                    json_error("invalid_mock_llama_url", "mock llama 地址无效：" + problem),
                    ensure_ascii=False,
                ),
                file=sys.stderr,
            )
            return 2
    try:
        service = GatewayService(
            config, mock_llama_url=args.mock_llama_url, logger=logger
        )
    except VelaError as exc:
        print(
            json.dumps(json_error(exc.code, exc.message), ensure_ascii=False),
            file=sys.stderr,
        )
        return 2
    except Exception as exc:
        logger.error("gateway_setup_failed exception_type=%s", type(exc).__name__)
        print(
            json.dumps(
                json_error("gateway_setup_failed", "网关初始化失败，请检查配置和依赖。"),
                ensure_ascii=False,
            ),
            file=sys.stderr,
        )
        return 2
    host = config["service"]["host"]
    port = int(config["service"]["port"])
    try:
        httpd = VelaHTTPServer((host, port), service, logger=logger)
    except OSError as exc:
        message = f"无法绑定 {host}:{port}：端口已被占用或其他绑定错误"
        print(
            json.dumps(json_error("port_in_use", message), ensure_ascii=False),
            file=sys.stderr,
        )
        logger.error(
            "gateway_bind_failed host=%s port=%s errno=%s",
            host,
            port,
            getattr(exc, "errno", None),
        )
        service.close()
        return 1

    stop_event = threading.Event()

    def request_stop(signum, _frame) -> None:
        if stop_event.is_set():
            return
        stop_event.set()
        try:
            signal_name = signal.Signals(signum).name
        except ValueError:
            signal_name = str(signum)
        logger.info("gateway_stopping signal=%s", signal_name)
        threading.Thread(
            target=httpd.shutdown, name="gateway-shutdown", daemon=True
        ).start()

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    logger.info("gateway_listening host=%s port=%s pid=%s", host, port, os.getpid())
    try:
        service.start_background()
        httpd.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        stop_event.set()
    finally:
        stop_event.set()
        try:
            httpd.server_close()
        except Exception:
            pass
        service.close()
        logger.info("gateway_stopped pid=%s", os.getpid())
    return 0


if __name__ == "__main__":
    sys.exit(main())
