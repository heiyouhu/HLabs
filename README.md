# HLabs 3.0

HLabs 是一款本地优先的 AI 工作台。浏览器里可以对比模型回答、带着引用做研究、授权 Code 处理项目。macOS 桌面端还集成了 Jarvis，支持语音输入和屏幕分析。

## 3.0 更新

- **对比答案**　让 2–3 个模型回答同一个文字问题，选一个答案继续聊，或从某条消息创建独立分支。
- **核对来源**　在 Bing 和 Tavily 之间切换，查看研究进度和查询记录，按来源筛选结果。
- **按需加载**　先进入聊天，打开 Code 时再启动编程服务。Jarvis 可单独重连，历史任务可载入草稿。
- **升级提示**　网页端已移到 `网页版/`。知识库和提示词库已下线，升级前请备份会话并另存需要保留的内容。

[查看完整更新记录](网页版/CHANGELOG.md) · [网页端配置](网页版/README.md) · [Jarvis 所需模型](HLabs-Fusion/native/Models/README.md)

## 快速启动网页版

使用 Node.js 22.19 或更高版本，在仓库根目录运行以下命令。

```bash
npm --prefix 网页版 ci
npm --prefix 网页版 run dev
```

打开 <http://localhost:3001>，在「设置 → 模型设置」连接兼容 OpenAI 接口的服务，或发现本机运行的 Ollama、LM Studio 模型。

## macOS 桌面端

| 我想做什么 | 入口 |
| --- | --- |
| 聊天、切换模型、联网搜索 | 主窗口，模型和搜索可在「设置」里配置 |
| 编写或修改代码 | 工作区菜单 → Code |
| 语音对话 | 点击 Jarvis 图标，再次点击可取消唤醒或停止聆听 |
| 查看任务、管理项目授权、重新连接助手 | 菜单栏 → Jarvis → 任务中心（⌘⇧J） |
| 检查内存和 CPU | 帮助 → 查看资源占用 |

首次让 Code 读取项目时需确认授权。历史任务可载入草稿，确认后再提交。语音和屏幕识别在本机运行，使用云端模型时可能发送任务内容和项目片段。

## 打开应用

已在本机构建 3.0 时，在项目根目录执行以下命令。切换版本前先退出旧版。3.0 沿用原来的聊天记录、端口偏好和项目授权。

```bash
node scripts/open.mjs
```

## 开发与构建

| 目录 | 维护内容 |
| --- | --- |
| [网页版](网页版/) | 聊天、Code 界面和本地服务 |
| [桌面版](桌面版/) | Electron 外壳、进程管理、运行时与测试 |
| [HLabs-Fusion](HLabs-Fusion/) | Jarvis 原生助手、模型网关、任务中心和桌面集成 |
| [scripts](scripts/) | 构建、启动和性能复测 |

完整构建需要 Apple Silicon Mac、Node.js 22.19+、Swift 工具链、已准备好的 [Harness](网页版/README.md) 和 [本机模型](HLabs-Fusion/native/README.md)。首次运行先执行 `npm --prefix 网页版 ci` 和 `npm --prefix 桌面版 ci`。

```bash
npm --prefix 网页版 run dev          # 仅启动网页，默认端口 3001
node scripts/build-fusion.mjs       # 构建并验证本机版，成功后更新当前版本指针
node scripts/build-fusion.mjs --check
node HLabs-Fusion/qa/desktop-smoke.cjs
```

应用存放在 `~/Applications/HLabs-Builds/`。加 `--preview` 可构建独立预览包，保留当前版本指针。默认桌面端口为 3002，数据目录为 `~/Library/Application Support/HLabs/`。请勿在运行中覆盖应用或让两个版本同时写入数据。

[版本记录](网页版/CHANGELOG.md) · [架构说明](网页版/docs/ARCHITECTURE.md) · [桌面验收](桌面版/docs/ACCEPTANCE.md) · [许可](LICENSE)
