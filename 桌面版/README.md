# HLabs 桌面版（Electron + TypeScript）

本目录维护共用的 Electron 外壳、服务管理和构建工具。默认启动聊天服务，首次使用 Code 时启动 Harness。
包含 Jarvis 的 HLabs 3.0 请通过[根目录构建入口](../README.md)生成。本目录也可单独构建不带助手的桌面端。

## 前置条件（仅从源码构建时需要）

- macOS（Apple Silicon 优先；`arm64`）
- Node.js 22.19+（开发/构建用；**打包产物不需要**）
- Xcode Command Line Tools（`iconutil`、`codesign`）
- 网络：首次 staging 会下载官方 Node Runtime（校验 SHA256）与生产 npm 依赖

## 命令

```bash
npm install
npm run stage       # 构建网页版 + 拼装 .runtime/{node,server,dsh}
npm run smoke       # 不依赖 Electron 的独立启动冒烟（health→dsh ready→/harness→零残留）
npm run accept      # 端到端 API 验收（Chat/SSE、Vision、Memory、Embeddings、Harness）
npm run dev         # 开发模式（先构建网页版，再启动 Electron）
npm run start       # 先编译 electron/ → lib/，再启动 Electron
npm run verify      # typecheck + lint + format + lib/ 新鲜度 + 单元测试
npm run dist        # 产出 release/HLabs-<version>-arm64.{dmg,zip}（ad-hoc 签名）
npm run dist:signed # 同上，但用 CSC_NAME/CSC_LINK 做 Developer ID 签名（可公证）
npm run dist:dir    # 只产出 .app（release/mac-arm64/HLabs.app，便于快速验证）
npm run sync:server # 只把网页版的 dist/ + public/ 热同步进已打包应用（改完服务端/前端后免重新打包）
```

`lib/` 是 `electron/` 的编译产物且不入版本库，所以 `start`/`dist` 都会先 `npm run build`；
`npm run verify` 里的 `check:lib-fresh` 会在 `lib/` 比源码旧时报错（避免启动到旧代码）。

`sync:server` 用于"改一行服务端/前端代码却要跑一遍完整 `dist`"的场景：它把
`网页版/dist` 与 `网页版/public` 覆盖到 `.app` 内置 runtime（以及 `.runtime/server`），
保留已 staged 的 `node_modules`，覆盖前把旧目录备份为 `dist.bak-<时间戳>` /
`public.bak-<时间戳>`（回滚即 `mv` 回去），并重新应用 ad-hoc 签名。重启应用后生效；
前端资源带内容哈希，页面刷新即可。可选 `--target=app|dev|all`、`--dry-run`。

实验性剪裁（默认不采用）：

```bash
npm run stage:prune   # 额外生成 .runtime/dsh-pruned（pnpm --prod 安装）
npm run smoke:pruned  # 冒烟；失败则保持全量 dsh
npm run adopt:pruned  # 冒烟通过后把剪裁版采纳为 runtime/dsh
```

> 现状：`dsh-pruned` 冒烟**仍然失败**——`pnpm install --prod` 会漏掉一方 workspace
> 包在运行期被动态 import 的依赖（实测缺 `@deepseek-ai/cordis`），Harness 启动即报
> 缺模块。因此**不采用** pnpm 剪裁；脚本保留以便后续继续研究。
>
> 体积改由 `stage` 的**排除清单**控制：默认省略两个可选子代理后端的预编译二进制
> （`@openai/codex` ≈275M、`@anthropic-ai/claude-agent-sdk` ≈190M），实测 runtime
> 1.6G → 1.2G，`npm run smoke` 仍 PASS（Harness 能就绪）。代价：若在 Code 模式里选择
> Codex / Claude-Code 子代理后端，会报缺包。需要时用 `HLABS_STAGE_KEEP_AGENT_SDKS=1`
> 保留完整依赖。
>
> 另外 `stage` 会剔除 server 端的 source map（原发布包携带 12222 个）。

## 运行时布局（打包后）

```
HLabs.app/Contents/Resources/
├── app.asar                 # Electron main / preload
└── runtime/
    ├── node/bin/node        # 指向 dsh/node/bin/node 的相对链接，或独立 Node
    ├── server/              # 编译后的 Express 服务 + public/ + 生产依赖
    ├── dsh/                 # vendored DeepSeek Harness
    └── versions.json
```

macOS arm64 原生完整构建会校验 Harness 自带的 Node 24.24.0 的 SHA-256 和实际版本。
匹配时复用可执行文件，`versions.json` 记录 `sharedNode: true`。跳过或剪裁 Harness、
校验不匹配、设置 `HLABS_SEPARATE_NODE=1` 时沿用独立 Node 22.22.3。

用户数据（首次启动自动创建）：

| 用途          | 路径                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------ |
| 端口偏好      | `~/Library/Application Support/HLabs/server-port.json`（仅在用户点「改用首选端口」时写入） |
| 窗口状态      | `~/Library/Application Support/HLabs/window-state.json`                                    |
| 服务 pid      | `~/Library/Application Support/HLabs/server.pid`（运行期）                                 |
| Harness home  | `~/Library/Application Support/HLabs/dsh-home/`                                            |
| Chat 共享数据 | `~/Library/Application Support/HLabs/data/`（会话/记忆/供应商配置，见下节）         |
| 可选 env      | `~/Library/Application Support/HLabs/.env`（`KEY=VALUE`，注入服务子进程）                  |
| 日志          | `~/Library/Logs/HLabs/{main,server}.log`（5MB 滚动）                                       |
| IndexedDB     | Electron 默认 session（origin = `http://127.0.0.1:<端口>`）                                |
| 默认工作区    | `~/Library/Application Support/HLabs/workspace/`（Code 模式工作目录，可写）                |

> 默认工作区**不是** `~/HLabs/`：在用户家目录里静默建目录、或把整个 `$HOME` 当模型可读
> 工作区（`~/.ssh`、`~/.aws`、`~/.env` 都在里面）都不该是应用替用户做的决定，所以默认值
> 落在应用自己的数据目录里。

## 关键行为

- **端口稳定性**：网页版默认使用 3001，桌面版默认使用 3002。保留自定义首选端口。
  首选端口被占用时，桌面版会尝试回收自身遗留的服务，再尝试 3002 或系统分配的空闲端口。
  备用端口不会覆盖偏好。主窗口自动跟随就绪的服务，仅在服务确实启动失败时显示恢复操作。
- **就绪门控**：每 250ms 轮询 `/api/health`（≤30s），就绪后才关闭 splash 打开主窗口；
  Harness 由服务端 eager 启动，UI 里沿用现有「启动中/重试」状态。
- **崩溃恢复**：服务子进程意外退出后自动重启（5 分钟窗口内 ≤3 次）；子进程启动即崩溃
  也会等待有界恢复而不是直接失败。Harness 启动超时（打包后首启可能受 macOS 文件扫描
  影响）同样按预算自动重试，状态保持「启动中」；预算耗尽弹窗提供「重启服务 / 打开日志 / 退出」。
- **退出清理**：关最后一个窗口即退出 → `before-quit` 中 SIGTERM 服务进程组 → ≤8s 后
  SIGKILL → 再按 `dsh-home/hlabs-dsh.pid` 兜底清理 Harness。托盘无后台常驻。
- **单实例**：`requestSingleInstanceLock()`，重复启动聚焦已有窗口。
- **安全**：`contextIsolation:true`、`sandbox:true`、`nodeIntegration:false`、
  `webSecurity:true`；preload 仅暴露 `hlabsDesktop`（状态/重启/打开日志/打开数据目录）；
  导航与新窗口白名单；权限默认拒绝（仅本地源允许剪贴板与全屏）；CSP 原样保留。

## 与网页版共享 Chat 数据

macOS 默认回环地址下，网页版和桌面版使用 `~/Library/Application Support/HLabs/data`。自定义 `HLABS_DATA_HOME` 时请核对两端实际目录。不要把该目录加入代码仓库或对外分发。

- 各端使用自己的 IndexedDB，通过本机 `sync-store.json` 同步会话、项目、记忆及部分设置。旧文档记录保留兼容。知识库和提示词库入口已下线。
- 模型配置通过独立的 `local-models-v1.json` 同步，该文件含本机明文凭据。2.8 使用已确认的版本作为合并基准。不同字段可以合并，同一字段以最后成功提交的改动为准，删除已有项目优先于旧快照编辑。
- 启动和聚焦时触发同步，页面隐藏时暂停定时轮询。请先退出 2.7 再启动 2.8，避免旧版整份写回。
- 重置数据可能同时影响其他端。切换版本前可以在「设置 → 数据管理」导出备份。

## 与网页版共享 Code 模式数据

Code 模式（Harness）的会话、工作区、设置与凭据都存放在 `HLABS_DSH_HOME`。桌面版默认
使用 `~/Library/Application Support/HLabs/dsh-home`；让网页版指向同一目录，即可让两个
版本读写同一份 Code 模式数据：

```bash
# 网页版/.env
HLABS_DSH_HOME=/Users/<you>/Library/Application Support/HLabs/dsh-home
```

Code 模式的**团队（Agent Teams）**开关同样由服务端读取：默认开启，启动时会在
共享 home 里生成 `hlabs-dsh-team.patch.yml`，并把 harness 自带的 5 个实验包链接进
`profiles/web/node_modules`，然后用 `dsh web --patch` 叠加团队层。想关闭就在
`~/Library/Application Support/HLabs/.env` 写 `HLABS_DSH_AGENT_TEAM=0`
（与网页版同一个变量）。细节见 [`网页版/README.md`](../网页版/README.md) 的
Code Mode → Teams 一节。

两份数据都已存在时，先做一次性合并（目标文件自动备份，增量追加，不删除源数据）：

```bash
npm run merge:dsh-home -- --dry-run   # 预演
npm run merge:dsh-home                # 网页版/.dsh-home → 共享 home
```

合并规则：会话目录按 `rsync --ignore-existing` 追加；workspace 注册表按项目路径取并集
（同路径的会话 id 合并）；`llm-pi-ai` 与 `agent-default-model` 以网页版（`opencode-go`
目录，模型元数据更准确）为准；凭据 `refs` 取并集。

注意：

- 同一时间建议只运行一个版本（共享 home 没有跨进程锁），避免并发写入。
- 主 Chat 与 Code 使用不同的存储和同步方式。合并 Harness 工作目录不会迁移主 Chat 的本地缓存。

## 打包与签名

两条路径都由 `electron-builder.yml` 的 `mac.identity` 决定（`scripts/after-pack.cjs`
读的是 electron-builder 合并后的配置，不是环境变量猜测）：

- **无凭据（默认）**：`identity: null` 让 electron-builder 完全跳过签名，`after-pack.cjs`
  对 `.app` 做快速 ad-hoc 签名 —— Apple Silicon 上未签名 bundle 根本无法启动。
  ```bash
  npm run dist        # 或 npm run dist:dir
  codesign -dv --verbose=4 release/mac-arm64/HLabs.app   # flags=0x2(adhoc)
  ```
- **Developer ID（可公证）**：`npm run dist:signed` 用命令行覆盖 yml ——
  `-c.mac.identity=$CSC_NAME -c.mac.hardenedRuntime=true`。没有硬化运行时的 Developer ID
  签名会被公证服务拒绝，所以这一项是显式传入的；未设凭据时该命令会直接报错退出
  （`-c.mac.identity=` 空值会退化成"自动发现钥匙串身份"，可能签成别的证书）。
  ```bash
  CSC_NAME="Developer ID Application: Your Name (TEAMID)" npm run dist:signed
  # 或：CSC_LINK=/path/to/DeveloperID.p12 CSC_KEY_PASSWORD=… npm run dist:signed

  codesign -dv --verbose=4 release/mac-arm64/HLabs.app
  #   期望：Authority=Developer ID Application: …，且 flags=0x10000(runtime)
  npm run notarize                                     # 需要 APPLE_ID/APPLE_API_KEY
  xcrun stapler validate release/HLabs-<version>-arm64.dmg
  spctl -a -vvv -t install release/mac-arm64/HLabs.app # accepted
  ```
- **验证状态**：本机没有 Developer ID 凭据（`spctl --status` = assessments disabled），
  因此只实测了 ad-hoc 路径；Developer ID + 公证需要在启用 Gatekeeper 的 Mac 上按
  [`docs/ACCEPTANCE.md`](docs/ACCEPTANCE.md) 复验。
- `after-pack.cjs` 在签名前会检查 bundle 内的悬空符号链接（`codesign --verify --strict`
  对它的报错是误导性的 "No such file or directory"），并在 `mac.identity` 指定了一个
  钥匙串里不存在的身份时直接让构建失败——那种情况下 electron-builder 只打一行 warning
  就跳过签名，产物装不上。
- 首次打开未公证的应用：右键 → 打开；或 `xattr -dr com.apple.quarantine HLabs.app`。

## 排障

| 现象                                               | 处理                                                                                                                                                                                                                  |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 启动停在「正在启动本地服务」                       | 菜单「文件 → 打开日志文件夹」，查看 `main.log` / `server.log`                                                                                                                                                         |
| Code 模式显示未启用/启动失败                       | 查看 `server.log` 中 `[dsh]`；菜单「重启本地服务」（⌘⌥R）                                                                                                                                                             |
| 桌面端口被占用                                     | 自动改用可用端口。若本地服务无法启动，请检查日志。                                                                                                                                                                    |
| 聊天提示 `MissingSessionID`/`Insufficient balance` | 前者在 `~/Library/Application Support/HLabs/.env` 配置 `HLABS_PROVIDER_HEADERS`（opencode 网关需要 `x-opencode-session`）；后者说明供应商 key 余额不足，换用有余额的 key（Harness 使用的 `OPENCODE_GO_API_KEY` 可用） |
| 与网页版同时运行                                   | 网页版使用 3001，桌面版使用 3002。同一台 Mac 的默认本机配置通过共享目录同步聊天数据。                                                                                                                                 |
| 构建时 electron-builder 报 EMFILE                  | 关闭占用大量文件句柄的进程后重试；本项目改用 afterPack 快速签名后已规避                                                                                                                                               |

## 测试

- `npm run verify`：typecheck + lint + prettier + `lib/` 新鲜度 + 单元测试（端口选择/回收与
  端口偏好回读、重启后窗口导航、spawn 环境、就绪/崩溃恢复边界、退出杀进程组、窗口状态
  钳制、路径解析、env 解析、签名决策表、桌面状态浮层的 i18n 与端口恢复）。
- `npm run smoke`：真实 staged 运行时闭环（含 Harness 就绪与退出零残留）。
- `npm run accept`：mock 供应商穿透 Chat/SSE、Vision、Memory、Embeddings 与 Harness。
- 人工清单见 [`docs/ACCEPTANCE.md`](docs/ACCEPTANCE.md)。
