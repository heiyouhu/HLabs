# Vela local model gateway (HTTP v1)

本目录实现 Jarvis 的 Python 本地模型网关：只绑定 `127.0.0.1`，标准库
`ThreadingHTTPServer` 提供 `/health`、`/v1/asr`、`/v1/quick-chat`、`/v1/plan`、`/v1/ground`、`/v1/analyze`、
`/metrics`。不提供远程关闭接口。

## 依赖与启动

- Python 3.12（本项目实测复用旧项目只读环境 `.venv`，含 `mlx`、`mlx_audio 0.6.13`、
  `numpy`、`Pillow`、`soundfile`）；HTTP/规则/安全层只用标准库，不需要 FastAPI/Uvicorn。
- `/opt/homebrew/bin/llama-server`（llama.cpp 1.2.0）与现有只读模型（通过 `Models/` 符号链接）。
- 不下载依赖、不复制权重、不写旧项目。纯文字快速问答仅使用本地模型。普通规划会按用户配置决定是否访问云端。

在项目根目录运行（`PY` 换成本机含 mlx/Pillow 的 Python）：

```bash
PY="${HOME}/skydive-local/.venv/bin/python"
"$PY" service/vela_daemon.py                 # 127.0.0.1:17870, llama:18081
"$PY" service/vela_daemon.py --port 17871 --config /abs/override.json
"$PY" service/vela_daemon.py --mock-llama-url http://127.0.0.1:19999   # 仅测试
```

`--host` 只接受回环地址（`localhost` 归一为 `127.0.0.1`）；其他值报配置错误。模型
在后台加载，HTTP 先可用，`/health` 在两项都 ready 前返回 `degraded`。
SIGTERM/SIGINT 只终止本进程组内自己启动的 llama-server，并关闭监听端口。

## 配置顺序

1. `Config/default.json`
2. `Config/local.json`（存在则深度覆盖）
3. `--config` 指定的文件（存在时再深度合并；`scripts/service_ctl.sh` 传入
   `Config/default.json` 时仍会先应用 `Config/local.json`）
4. 环境变量：`VELA_ASR_DIR`、`VELA_DESKFORGE_MODEL`、`VELA_DESKFORGE_MMPROJ`、
   `VELA_GATEWAY_PORT`、`VELA_LLAMA_PORT`、`VELA_MODELS_ROOT`；另支持启动脚本的
   `VELA_LLAMA_SERVER` 覆盖 `llama.command`
5. CLI：`--port`、`--host`、`--mock-llama-url`

相对模型路径按项目根目录解析；`VELA_MODELS_ROOT` 重映射相对模型路径（去掉开头的
`Models/`），更具体的 `VELA_ASR_DIR` 等仍优先。body 上限硬性封顶 16 MiB，音频硬性
限制为 PCM16 / 16 kHz / 单声道 / 0.25–45 秒 / base64 ≤ 12 MiB。可选配置：
`llama.command`、`llama.alias`、`llama.max_restarts`、`llama.restart_delay_sec`、
`limits.model_image_max_pixels`。

## 规划路由与动作

- `/v1/quick-chat` 只接受文字与历史。日期时间用 `clock` 和 `rules` 返回无动作计划。需要操作时只返回 `needs_observation` 提示。附带 `observation=focus` 时，新客户端读取前台与焦点后再调用 `/v1/plan`，跳过截图和控件树，仍由 Swift 审核动作。旧版客户端可按完整观察处理动作提示。
- `desktop_shortcuts.py` 定义本机时钟、编辑快捷键、网站及搜索链接和常用目录。目录动作 `open_folder` 的唯一参数 `folder` 为 downloads、desktop、documents、pictures、movies、music 或 applications。Swift 按系统目录映射，禁止传入路径。连续导航只接受 2 至 4 个应用打开、切换或目录打开动作。
- 规则优先（中文优先，带基本中文数字）：打开/启动 App、切换 App、上/下（及左右）滚动、
  移动鼠标到百分比/屏幕中央/坐标、输入文本、单键或组合键、点击/双击/右键/拖拽坐标、
  点击 UI 目标（先转 DeskForge grounding）、读屏（Vision analyze）、隐藏/收起、http(s) 链接。
- 未命中规则的组合命令/长度 >45/规划词且非 `routing_preference:"local"` → 配置有效的云端
  `/chat/completions` 生成严格 `spoken + actions` JSON；云端失败/结构无效回退本地，并在
  `spoken` 写明“云端暂不可用”；`routing_preference:"cloud"` 但配置缺失也回退并说明。
  其他对话 → 本地 DeskForge 文本回答。`routing_preference` 可选 `auto`（默认）/`local`/`cloud`。
- 纯本地规则计划的 `model` 为 `"rules"`；grounding/读屏/本地对话为
  `"DeskForge-Gemma4-E4B"`；云端成功为请求里的 `cloud.model`；回退成功为本地模型名。
  `route` 取 `rules|deskforge|cloud|fallback`。
- 规范化坐标 `nx,ny` 均为 `0..1`：显式小数按归一化坐标、带 `%`/“百分之”按百分比；
  其余数字对按 capture 的屏幕点（减 `origin_x/origin_y` 后除以 `width_points/height_points`），
  没有 capture 时按截图尺寸，二者都无则返回 422。`parse_point` 对坐标形状的短语返回比例，
  不依赖图像缩放。
- `key` 使用小写单字符或 `return/space/escape/tab/delete/backspace/left/right/up/down/home/end/pageup/pagedown/f1..f12`；
  `modifiers` 只保留 `cmd/ctrl/alt/shift`（输入别名 `command/control/option` 会归一）。
- 参数边界与 Swift 最终 `SafetyPolicy` 对齐：click/double_click/right_click 的 `params` 只含
  `nx,ny`（目标文案放 `description` 与 `grounding.raw`，不放 `instruction`）；scroll
  `delta_x/delta_y` 各在 -60..60 且至少一项非零；drag 可选 `duration_ms` 在 50..2000；
  type 文本 ≤2000 字符；open_app/switch_app 的 name ≤120；focus_window title ≤200；
  open_url ≤2048 字符。云端输出若夹带额外字段会被剥离并标记危险，不会被 Swift 再拒绝。
- 所有 guarded 或 dangerous 动作使 `requires_confirmation=true`；安全动作
  （`move/scroll/wait/hide_ui/done`）在未被标危险时不需要确认。服务端危险标记只增不减，
  扫描请求文本、动作说明和参数；安全输入框中输入也会标危险。
- 云端动作只保留白名单类型和参数字段；未知类型、非法/非 http(s) URL、越界参数直接丢弃；
  未知字段/参数被剥离并强制 `dangerous=true`；数量按 `agent.max_actions` 截断。
  `cloud.api_key` 只进入 Authorization 头，不持久化、不写日志/metrics；不跟随重定向。
  `cloud.send_screenshot` 默认 false，只在为 true 且有截图时附 PNG data URL；`ax_summary`
  等上下文总以数据形式放进提示。
- 日志只含 request_id、route、HTTP 状态、错误类别、耗时；不含正文、截图、密钥。

## 文件

- `vela_daemon.py`：入口、CLI 与优雅退出。
- `http_server.py` 负责 HTTP 路由与请求体解析。`gateway.py` 管理依赖、操作分发与指标。
- `llama_supervisor.py` 管理模型子进程、超时与重启。
- `planner.py` 负责路由、模型调用、回退和计划组装。
- `request_validation.py` 负责请求校验与桌面上下文归一化。
- `rules.py` 和 `coordinates.py` 负责指令匹配与中文数字、坐标解析。
- `model_plan.py` 统一解析模型 JSON 和筛选动作。部分计划需要用户重新核对。
- `cloud_plan.py` 与 `local_plan.py` 负责各自的提示和结果处理，重试时只使用校验过的尝试记录。
- `asr_queue.py` 负责推理排队、过期片段、等待超时与关闭通知。
- `safety.py`：白名单动作、参数校验、危险预标注与只增不减规则。
- `llama_client.py`：loopback OpenAI 兼容调用、ground 输出正则解析。
- `cloud_client.py`：OpenAI 兼容云端 HTTP 客户端、base_url 校验、密钥隐藏。
- `asr_engine.py`：WAV 校验、后台 Qwen 加载、串行推理、语言映射。
- `config.py`、`http_utils.py`、`media_utils.py`、`metrics.py`、`errors.py`、`__init__.py`。
- `tests/support.py`、`tests/test_unit.py`、`tests/test_request_validation.py`、`tests/test_runtime.py`、`tests/test_real_models.py`。
- `benchmark_models.py`：启动临时端口真实网关，输出原始测量 JSON 到 stdout。

## 测试与测量

```bash
PY="${HOME}/skydive-local/.venv/bin/python"
"$PY" -m unittest service.tests.test_unit service.tests.test_request_validation service.tests.test_runtime -v

VELA_REAL_MODEL_TESTS=1 \
VELA_TEST_SAMPLES="${HOME}/skydive-local/samples" \
"$PY" -m unittest service.tests.test_real_models -v

VELA_TEST_SAMPLES=".../samples" "$PY" service/benchmark_models.py > /tmp/vela_benchmark.json
```

单元测试使用进程内 mock llama/cloud HTTP server 和真实子进程 CLI（不加载模型、不下载），
覆盖纯解析/安全/校验、路由回退、密钥不落日志/metrics、16 MiB 上限、异常 JSON、端口占用、
llama-server 有限重启、SIGTERM 清理。真实测试打印 `REAL_TEST_METRICS_JSON=...` 的启动、
ASR/ground/视觉/规则/云端回退耗时和 RSS 基础数据；`benchmark_models.py` 的 stdout 只有原始
JSON（stderr 只放错误），不写 `Docs/Performance.md`。真实测试/benchmark 使用临时端口，
结束会验证端口已关闭；默认端口实测输出记录在 `TEST_OUTPUT.md`。

## 已知边界

- ASR 目前不提供分片流式返回（`partial` 只做布尔校验）；Qwen 推理全局串行，单次请求
  不会被打断。`mlx`/`mlx_audio` 仅 Apple Silicon macOS 可用。
- 规则是确定性的有限集，不覆盖任意自然语言；未命中且非复杂请求会走本地文本，不会
  猜造动作。本地纯文本对话不附截图（读屏/目标 grounding 才走 image_url）。
- 云端模型实际是否严格按提示输出 JSON 取决于用户配置的服务商；非法/不安全工作
  仍会过滤并在规则下回退本地。`--mock-llama-url` 假设 mock 可用，不主动探测其健康。
- `/metrics` 延迟为固定窗口（2048 样本）分位，不持久化；模型不支持热重载，重启网关即重新加载。
