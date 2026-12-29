# 桌面版验收记录（ACCEPTANCE）

执行日期：2026-09-11。环境：macOS Apple Silicon，制品 `release/HLabs-2.3.0-arm64.{dmg,zip}`。

## 1. 自动化证据（本机实测）

| 项目                        | 命令                                                               | 结果                                                                                                                                                                                                                                                             |
| --------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 网页版回归                  | `网页版 && npm run verify`                                         | ✅ typecheck + lint + format + 全部测试通过（项数以 `npm run verify` 的实际输出为准）                                                                                                                                                                                                              |
| 桌面外壳单测                | `桌面版 && npm run verify`                                         | ✅ typecheck + lint + format + 全部测试通过（项数以 `npm run verify` 的实际输出为准）                                                                                                                                                                                                               |
| 独立运行时冒烟（全量 dsh）  | `桌面版 && npm run smoke`                                          | ✅ v2.3.0 启动；Harness `ready`；`/harness/` HTTP 303 + `dsh-auth` cookie；严格 CSP；退出零残留                                                                                                                                                                  |
| 端到端 API 验收             | `桌面版 && npm run accept`                                         | ✅ Chat HTTP 200 + SSE 完整流；Vision 先描述后对话；Memory 决策；Embeddings 双向量；Harness ready；CSP；零残留                                                                                                                                                   |
| 打包 App 独立启动           | `open -n --env PATH=/usr/bin:/bin:... HLabs.app`                   | ✅ 无 Node/npm 环境 → 16s 内 `/api/health` ok，24s 内 Harness ready；`/` 200（CSP+标题）；`/app.js` 200；IndexedDB 持久化目录生成；`~/Library/Logs/HLabs/{main,server}.log` 写入                                                                                 |
| 正常退出清理                | AppleScript `quit`                                                 | ✅ ~3s 退出；**无** HLabs/server/dsh 残留进程；`server.pid` 删除；3001 端口释放                                                                                                                                                                                  |
| 窗口状态记忆                | 退出后检查                                                         | ✅ `window-state.json` 写入（`{x,y,width:1280,height:840,maximized:false}`）；修复了 `app.exit()` 跳过 close 事件的问题                                                                                                                                          |
| DMG 安装运行                | `hdiutil attach` 后启动卷内 App                                    | ✅ 签名 `satisfies its Designated Requirement`；启动/退出正常、零残留、成功 detach                                                                                                                                                                               |
| 崩溃恢复                    | `kill -9` 服务子进程                                               | ✅ ~1.3s 自动重启并恢复 health；日志记录 `service exited`/`自动重启`                                                                                                                                                                                             |
| Harness 首启超时重试        | 单测 + 打包实机                                                    | ✅ `startup timeout retries within the crash budget, then stops`；打包后首启实测 16s 就绪；超时改为自动重试（≤3 次）而非直接错误，避免 macOS 首次扫描导致的假失败                                                                                                |
| 端口回收/冲突               | 单测（pidfile 回收、越权占用回退）                                 | ✅ `tests/server-manager.test.ts`                                                                                                                                                                                                                                |
| 剪裁实验                    | `npm run stage:prune && npm run smoke:pruned`                      | ❌ 被拒：`pnpm install --prod` 漏掉一方 workspace 运行期动态 import（实测 `@deepseek-ai/cordis`），Harness 启动 `ERR_MODULE_NOT_FOUND`；按预定策略回退**全量 dsh**                                                                                               |
| 体积排除清单                | `npm run stage && npm run smoke`                                   | ✅ 通过：默认省略 `@openai/codex` / `@anthropic-ai/claude-agent-sdk` 预编译二进制，runtime **1.6G → 1.2G**，Harness 仍能就绪（代价：Code 模式下这两个子代理后端不可用）                                                                                          |
| 网页版/桌面版 Code 数据共享 | `npm run merge:dsh-home` + 两侧启动                                | ✅ 合并后共享 home（`~/Library/Application Support/HLabs/dsh-home`）：网页版启动日志 `home: .../HLabs/dsh-home`、同步 37 模型；桌面版同样；workspace 注册表 8+5 会话、磁盘 19 个会话目录两侧一致；凭据 `OPENCODE_GO_API_KEY` 实测网关 HTTP 200                   |
| Chat 数据互通（会话/配置）  | `sync-store`/`sync-client`/`sync-route`/`sync-e2e` 测试 + 双端实机 | ✅ 17 项同步测试全绿（含 vm 双客户端经真实 HTTP 收敛：会话/`modelSettings`/删除/设备本地键隔离）；桌面版启动后将本机 2 个会话与含 API Key 的 `modelSettings` 推入共享存储（rev 7）；网页版独立启动读取到同一 rev 与同一份数据；`sync-store.json` 持久化权限 0600 |

制品：

```
release/HLabs-2.3.0-arm64.dmg   625M
release/HLabs-2.3.0-arm64.zip   673M
release/mac-arm64/HLabs.app     2.1G（含 runtime 1.7G）
```

## 2. 进程零残留断言（可重复执行）

```bash
# 应用退出后运行，应无输出
ps -ax -o pid=,command= | grep -E "HLabs.app|\.runtime/(server|dsh)" | grep -v grep

# 端口应释放
lsof -nP -iTCP:3001 -sTCP:LISTEN
```

已通过：正常退出、崩溃恢复后退出、DMG 内 App 退出，三种路径均为空输出。

## 3. 人工验收清单（需要 GUI 交互，建议逐条勾选）

| #   | 步骤                                                                                               | 预期                                                              | 结果 |
| --- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---- |
| 1   | 双击 `HLabs.app`（或 DMG 中拖入 Applications 后打开）                                              | splash → 主窗口加载现有 UI，无终端/命令窗                         | ☐    |
| 2   | 设置 → 模型设置：添加自定义供应商并发消息                                                          | 流式逐字回复；停止按钮可中止                                      | ☐    |
| 3   | 设置 → 知识库：上传 TXT/MD（可再试 PDF/DOCX）→ 挂载到会话提问                                      | 回复下方出现「检索依据」；BM25 或向量命中                         | ☐    |
| 4   | 设置 → 记忆：开启后对话并触发记忆写入 → 新会话验证                                                 | 记忆持久化于 IndexedDB，重启应用后仍在                            | ☐    |
| 5   | 发送带图片的消息（未开启多模态的模型）                                                             | 图片先被视觉模型描述再进入对话                                    | ☐    |
| 6   | 在 `~/Library/Application Support/HLabs/.env` 写入 `TAVILY_API_KEY=...` 后重启应用，询问时效性问题 | 模型自主触发搜索，回复带来源列表                                  | ☐    |
| 7   | 点击 Code 胶囊进入 Harness overlay；创建/继续会话；退出再进                                        | overlay 正常；会话与设置在 `dsh-home/` 持久化；WebSocket RPC 正常 | ☐    |
| 8   | 调整窗口大小/位置 → ⌘Q → 重新打开                                                                  | 窗口几何恢复；IndexedDB 聊天记录仍在                              | ☐    |
| 9   | 菜单：⌘Q 退出、⌘W 关闭、⌘R 刷新、⌘0/⌘± 缩放、⌘⌥R 重启服务、编辑类快捷键                            | 全部生效；关最后一个窗口即退出                                    | ☐    |
| 10  | 在干净 Mac（无 Node）首次打开未公证 App                                                            | 右键 → 打开可启动；首次下载场景无未知来源拦截（可配合 `xattr`）   | ☐    |
| 11  | 应用运行中把 `main.log` 所在目录打开、检查 server.log                                              | 日志可读、滚动正常                                                | ☐    |

## 4. 已知限制

- 仅打包 macOS arm64；x64/Windows/Linux 未构建（配置已集中，后续可扩展）。
- 首版不做 Apple 签名/公证，仅 ad-hoc 签名；分发到他人机器需右键打开或去 quarantine。
- pnpm 剪裁 dsh 仍不可用（见上）。体积已由排除清单降至 runtime 约 1.2G
  （应用约 1.6G，原 2.1G）；DMG 需重新打包后测量。
- 桌面版与网页版同用默认端口 3001；同时启动时桌面版会回退端口（数据按端口隔离）。

## 签名与公证（需要 Apple 开发者凭据）

本机 `spctl --status` = **assessments disabled**，因此上面所有验收**没有**覆盖
Gatekeeper 行为。启用签名后必须在**开启 Gatekeeper 的干净 Mac** 上重跑。

```bash
# 1. 签名（electron-builder 走正常 Developer ID 路径，不再是 ad-hoc）
export CSC_LINK=/path/to/DeveloperID.p12 CSC_KEY_PASSWORD=…
#    或用 CSC_NAME="Developer ID Application: …"
export APPLE_ID=… APPLE_APP_SPECIFIC_PASSWORD=… APPLE_TEAM_ID=…
#    或 API key：APPLE_API_KEY=… APPLE_API_KEY_ID=… APPLE_API_ISSUER=…

npm run dist:signed   # 打包 + Developer ID 签名（`npm run dist` 只做 ad-hoc 签名）
npm run notarize      # 提交公证 + staple，并校验 ticket

# 2. 断言（notarize 已自动跑前两条）
codesign -dv --verbose=4 release/mac-arm64/HLabs.app   # Authority=Developer ID Application
spctl -a -vvv -t install release/mac-arm64/HLabs.app    # accepted
xcrun stapler validate release/HLabs-*.dmg              # The validate action worked

# 3. 干净 Mac：从 DMG 安装并双击启动，必须无需右键→打开、无需 xattr -dr
```

`scripts/after-pack.cjs` 会在**只设了公证凭据、没设签名身份**时直接失败，因为那种
组合必然公证失败，却会产出一个看起来可发布、别人一打开就被拦的 DMG。
