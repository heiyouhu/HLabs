# Jarvis 本机助手

从 HLabs 菜单打开「Jarvis → 任务中心」。语音识别与屏幕分析按需加载，默认空闲 3 分钟后释放。点击 Jarvis 图标可以取消正在准备的语音请求。若助手意外退出，先检查模型目录，再点任务中心左下角的「重新连接 Jarvis」。重连不会提交草稿或自动打开麦克风。

## 运行环境

- Swift 原生助手的内部构建目标为 `Vela`，打包时显示为 Jarvis。
- [Models](Models/) 使用本机模型的符号链接。Qwen3-ASR 与 DeskForge 需要位于同一个模型目录内。
- 网关使用模型目录同级的 `.venv/bin/python` 和 `/opt/homebrew/bin/llama-server`。构建时可通过 `VELA_PYTHON` 和 `VELA_LLAMA_SERVER` 指定其他路径。
- 应用引用本机模型和解释器。移动它们后请重新构建。不要把此包当作含模型的独立安装包分发。

## 验证

在本目录执行 `./scripts/test_all.sh` 检查 Swift、网关和真实模型。真实测试使用本地音频与示例截图，可用 `VELA_TEST_SAMPLES` 指向样例目录。仅做结构检查可执行 `VELA_SKIP_REAL_MODELS=1 ./scripts/test_all.sh`。

在项目根目录运行 `node --test HLabs-Fusion/qa/*.test.cjs` 检查任务与助手生命周期，运行 `node HLabs-Fusion/qa/desktop-smoke.cjs` 用临时用户目录验证已构建的应用。后者只停止测试实例自己的网关以验证故障恢复。

[本地网关接口](service/README.md) · [返回项目](../../README.md)
