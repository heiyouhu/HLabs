# HLabs 架构说明（V3.2.0）

## 1. 总览

```
┌─────────────────────────── Browser (public/) ───────────────────────────┐
│  app.js (Chat UI)   storage.js (IndexedDB)   dsh-frame.js (Code overlay) │
│  · 模型/供应商配置存 IndexedDB，密钥仅随请求发给本机服务                  │
└──────────────┬───────────────────────────────────────────────────────────┘
               │ HTTP + SSE（同源，服务端校验 Host 头）
┌──────────────▼───────────────────────── src/ ────────────────────────────┐
│ routes/   薄路由：校验入参 → 委派服务；SSE 在校验通过后才建立            │
│ services/ chat-pipeline · search-agent · vision · title · memory · dsh   │
│            · code-usage（Code 模式用量投影读取 + 计价）                   │
│ providers/ openai-compatible（唯一上游客户端）· sse-stream · credentials │
│ utils/    sse · abort · validation · logger · text                       │
└──────────────┬───────────────────────────────────────────────────────────┘
               │ fetch (AbortSignal 全链路贯通)
        OpenAI-compatible APIs · Bing / Tavily
```

## 2. 关键设计决策

### 2.0 聊天前端与请求排队

- `public/app.js` 管理会话状态和发送流程。`public/js/history-list.js` 负责历史读取、
  分页和侧栏渲染，项目切换后丢弃过期的查询结果。`process-timeline.js` 同时服务流式
  回答和历史回放。
- `public/js/search-modal.js` 管理搜索弹窗和查询生命周期。输入改变或关闭弹窗时，
  取消待执行的查询并中止旧的 IndexedDB 扫描，防止过期结果覆盖当前列表。
- 这些模块由 `index.html` 在 `app.js` 之前加载。常规发送会核对页面上已有的消息，
  保留仍在显示范围内的节点。切换会话和重试继续重建消息列表。
- `middleware/chat-admission.ts` 在每个应用实例中为匹配聊天路由的请求提供有界 FIFO
  队列。排队请求断开后释放队列位置，超时或队列已满时返回 429。

### 2.1 凭证解析（providers/credentials.ts）

模型目录完全由前端"自定义供应商"驱动；服务端不再内置模型列表。
所有模型调用（聊天、标题、记忆判断、搜索规划、图片描述、Agent）遵循同一优先级：

1. 请求携带的 `baseUrl`/`apiKey`/`model`（前端自定义供应商）；
2. `.env` 中的默认供应商（可选，供后台辅助调用兜底）。

重构前 title/memory/search 决策只会使用 env 凭证，在"纯前端供应商"模式下静默失效；
现在这些辅助端点接受并透传请求凭证。`apiKey` 允许为空以支持本地无鉴权服务（Ollama 等），
此时省略 `Authorization` 头。

### 2.2 统一上游客户端（providers/openai-compatible.ts）

重构前 `chatJson` / `streamChat` / `streamChatWithTools` / vision / test-connection
五处各自实现 fetch、超时、错误读取与 SSE 解析（约 70% 重复）。现在收敛为：

- `chatComplete()` —— 非流式；`chatStream()` —— 流式（可带 tools）；
- 共享 `postChatWithReasoningFallback`（部分供应商对 `reasoning_effort` 返回 400，自动去参重试一次）；
- SSE 解析与 tool_call 组装抽为 **纯函数** `sse-stream.ts`（SSEDataParser / ChatStreamAssembler），可离线单测。

`streamChat` 原有的 9 个位置参数（含 `_unused` 占位）全部改为 options 对象。

### 2.3 Chat 管线（services/chat-pipeline.ts）

- 修复：附件上下文消息在计算"最后一条用户消息"之前入列，导致 **图片描述被拼接到附件消息**
  而不是用户问题上（图片+附件同传时模型看到的问题脱离图片上下文）。现在先定位问题消息再追加附件。
- 新版客户端通过 searchProvider 选择 auto、bing 或 tavily。自动引擎在有密钥时使用 Tavily，否则解析 Bing 结果页。普通联网和单次研究共用 web-retrieval.ts。POST /api/research/probe 仅测试固定搜索词，不读取会话。
- 移除 `search: 'on'|'off'` 请求字段：自 v1.5 起服务端已忽略它，属于死 API。
- 外部内容（附件、搜索结果）统一经 `wrapUntrusted()` 加注入边界。
- **空回答恢复**（`chatStream({ retryOnEmpty })`）：推理模型会把 `max_tokens` 大量花在
  `reasoning_content` 上（实测 `deepseek-v4.1-flash` + `reasoning_effort:'max'`：8192 上限里
  7185 花在思考），联网作答这类更难的请求会用尽预算、以 `finish_reason:'stop'` + **空
  content** 结束。此前该结果被当作"成功"落库，UI 只留一条已完成的思考时间线、没有任何回答。
  现在：流为空时先缓冲、在**没有任何 token 外发**的前提下重试一次（避免重复/交错输出）；
  仍为空则把该次思考文本作为回答回退（会先过 `LEAKED_SEARCH_META_THOUGHT` 泄漏闸门，
  命中系统提示词/搜索元讨论时不回退）；完全没有可回退文本时抛错，由前端显示明确失败，
  不再出现"空白但已完成"。思考深度的输出上限同时上调（high 16k / max 32k）。

### 2.4 安全

- **Host 头白名单**（app.ts）：默认仅接受 `localhost/127.0.0.1/[::1]`；只有显式
  `HLABS_ALLOW_REMOTE=1` 且请求 Host 等于配置的 `HOST` 时才放行自定义 host，
  防御 DNS rebinding（远程页面把自己域名解析到 127.0.0.1 绕过同源限制）。
- **远程端点鉴权**：`HLABS_ALLOW_REMOTE=1` 的远程部署下，agent 与
  chat/title/memory/providers-test 端点共用 `HLABS_AGENT_TOKEN` bearer 令牌
  （回环请求免鉴权，local-first 零摩擦）。
- **供应商 URL 校验**：请求携带的 `baseUrl` 必须是 http(s)，杜绝 `javascript:`/`file:` 等协议。
- **备份导出脱敏**（storage.js）：递归剥离所有 secret 形态字段。原实现只按顶层
  setting key 名过滤，`modelSettings.customProviders[].apiKey` 会随备份明文导出。
- **HTML 消毒**：仅信任本地打包的 DOMPurify；移除自研白名单消毒器
  （其允许 `<button>`/`<input>` 且随 marked 升级易漏）。加载失败时降级为纯文本转义。
- SPA fallback 仅响应 `/` 与 `/c/:id`，不再对任意路径回源 index.html。
- **hostGuard**：回环 **或** RFC1918/link-local Host 放行；`HLABS_ALLOW_REMOTE` 时仅匹配配置 bind host（拒绝裸 `0.0.0.0`/`::`/`*`）；公网域名 Host 仍 403。
- **出站 SSRF**：更广 private IP 矩阵；DNS 负缓存 only（降低 rebinding TOCTOU）；Code 模式全局 `fetch` 禁自动 redirect。
- **启动与重启 Code** 均要求本机回环请求和 `confirm: true`，对应
  `POST /api/dsh/start` 和 `POST /api/dsh/restart`。历史上 Work Agent 的 Git 面板（`checkout`/`commit`/`push`）用的是同一约定，
  但它随 `src/agent/*` + `routes/agent.ts` 一并移除，**代码中已不存在**——不要据此认为
  当前有 Git 写能力。

### 2.5 配置与可观测性

本机默认按需启动 Harness。健康检查返回成功时，Code 仍可处于 `idle`。
进入 `/harness/` 时，启动页通过受保护的 POST 发起启动，仅在等待期间查询
`GET /api/dsh/status`。状态变为 `ready` 后进入代理页面，失败时显示重试入口。
静态资源和状态查询不触发启动。远程模式或 `HLABS_DSH_EAGER=1` 会提前启动，
已禁用的 Code 保持 `disabled`。

- `config.ts` 只保留真实使用的变量（Work 模式移除后，`HLABS_WORK_AGENT_ENABLED`/
  `HLABS_WORKSPACE_ROOT` 及 workspaceRoot 请求字段已一并删除）。
- 版本号单一来源：`package.json` → `config.version` → `/api/health`。
- 日志：等级 + ISO 时间戳 + Error 栈序列化，`LOG_LEVEL` 过滤；服务器优雅停机
  （SIGINT/SIGTERM + 5s 兜底）。
- 移除死配置：`OPENROUTER_*`（OpenRouter 就是一个普通自定义供应商）、
  `DEEPSEEK_DISPLAY_NAME` 等展示字段、恒空的 `/api/models` 目录端点。

### 2.6 项目、全文搜索与用量

**项目（文件夹）**：`projects` 表本来就带 `instructions` 字段，但全仓零调用——
`listProjects()` 只有导出/同步在用，`init()` 每次启动还把 `activeProjectId` 硬写回默认值。
现在补齐了链路：侧栏原生 `<select>` 切换（键盘/读屏免费可用）、设置里的项目面板编辑
名称和系统提示词、`listConversationHeaders(projectId)` 真正按文件夹过滤历史。
项目指令随请求的 `personalization.projectInstructions` 上行，由 `prompts.ts` 插在
语调与自定义指令之间，与后者共用 10k 上限（两者都是自由文本，不能让其中一个绕过另一个的上限）。
净化规则在 `public/js/project.js`（纯函数、可单测），`storage.js` 的 `normalizeProjectRecord`
对同步/导入来的行施加同一套钳制。

**全文搜索**：IndexedDB 没有子串索引，而 `conversations` 记录带 base64 图片——直接扫会按
每次按键拉取数 MB。因此消息正文镜像进派生表 `messageSearch`（v11），由
`saveConversation` / `deleteConversation` / `importAll` / `applySyncChanges` 内联维护，
v11 之前的库由 `repairMessageSearch()` 一次性回填。查询走 `updatedAt` 降序游标，凑够
`limit` 个会话即停，命中不足时可能扫完整个范围。`[projectId, updatedAt]` 复合索引用于按文件夹过滤。
该表**不导出、不同步**（派生数据），但 `clearAll` 会一并清空。

**用量与成本**：流式请求带 `stream_options.include_usage`；网关不认这个字段会回 400，
`postChatWithFieldFallbacks` 去掉它重试一次（与 `reasoning_effort` 的降级同一机制，顺序固定）。
usage 只出现在最后一个空 `choices` 分片上，因此捕获必须发生在
`ChatStreamAssembler.consume()` 的 `if (!delta) return` **之前**——`truncated` 当年就是在
转发层被丢成死字段的，`streamForwarding` 同样必须显式透传。
数值一律经 `sanitizeUsage` 收敛（`Number(null)==0` 会把"没上报"变成"0 tokens"）。
单价来自 `GET /api/pricing` → models.dev 目录（与 Code 模式共用一份缓存）。
⚠️ **运维须知**：默认 fake-IP 段（`198.18.0.0/15`）会被 SSRF 门识别并钉扎放行，Clash / Surge /
mihomo 下 `models.dev` 目录可以正常拉取。目录仍可能因断网、或代理改用了别的保留地址段而拿不到——
此时 Code 模式的模型元数据同样静默降级。用量面板因此提供**手动单价**兜底（`customPrices`，
device-local），成本列不会因网络环境而撒谎。

**Code 模式用量与成本**：Chat 面板旁边，Code 模式（嵌入式 Harness）另有一份用量。
Harness 自己直连 provider（settings.yaml 里就是 OpenAI 兼容客户端），LLM 流量不
经过 HLabs，没有可旁听的流。但它把每个会话的投影持久化在
`<DSH_HOME>/storages/session_projcache/`：`tokenUsage`（provider 上报的
`uncachedInputTokens / outputTokens / cacheReadTokens / cacheWriteTokens`，
计费级）与 `modelSelection.lastUsed`（会话末次调用的 provider/model）。
`services/code-usage.ts` 读取这份缓存（现行 `sessions/<id>.json` 与遗留单体
`session_projcache.json` 两种格式都认，同 id 以目录格式为准），按 provider/model
聚合成行，经同一份 models.dev 目录（`extractModelPrices`）计价 —— 三个输入侧桶
（未命中/缓存读/缓存写）一律按 input 单价计：models.dev 不发布缓存折扣价，按
原价只会高报不会低报，与 `estimateCost` 宁可显示"未知"也不显示 $0 同一方向。
`modelSelection.lastUsed` 是会话**末次**模型，中途换模型的会话整份归属最后一个
（逐次归属需要解多帧 zstd 会话日志，Node 解不了，明确不做）。入口是
`GET /api/dsh/usage?days=7|30|90`（5s TTL 缓存**按范围分键**，读盘不读进程）：
`days` 把 `models`/`totals`/`series` 一并裁剪到最后 N 个本地日历日（非法值一律退化
为全量而非报错）；`series` 按会话**最后活动日**归桶出每日费用/ tokens 趋势（投影缓存
只有会话级时间戳，跨天会话整份记入最后一天；无时间戳的会话留在 `totals` 但不进
`series`，也不进任何有限范围）。界面由 `public/harness-usage-panel.js` 注入 harness
自己的**设置对话框**（外部脚本拿不到 cordis slot 账本，只能 DOM 注入：实测注入的
导航行/面板在 React 重渲染后存活，类名复制兄弟按钮，颜色挂载时从对话框计算样式
复制以适配明暗主题）。面板是复刻版仪表盘：范围 tab + 四张统计卡 + **手写 SVG 面积图**
（CSP 只放行 'self'、public/ 无构建步骤，不引图表库）+ 按模型条形分解 + 明细表。

**Chat 知识库（本地文件夹）**：侧栏「知识库」打开 `public/js/chat-kb.js` 管理的弹窗：
列表保存在本机 localStorage（`hlabs_chat_knowledge_bases_v1`），选文件夹时调用
`POST /api/kb/directories` 由服务端列举目录，确认后调用 `POST /api/kb/retrieve`
校验并预热索引。文件夹登记后先成为欢迎页的待发知识库草稿（`enterKnowledgeBaseWelcome`），
不提前创建空会话，因此欢迎页的 Chat 原版布局、问候和推荐问题保持不变；直到首条消息
发送时 `doSend` 才创建普通 Chat 会话并保存 `knowledgeBase = { id, name, path }`（随
IndexedDB 会话持久化，刷新可恢复）。输入框上方与输入框同宽的中性色上下文条显示当前知识库，
可点击更换或退出；旧版自动创建的空知识库会话在启动时迁移回这一待发流程。
每轮发送前，`retrieveKnowledgeBaseForTurn` 先向 `/api/kb/retrieve` 取相关片段，
通过 Chat 既有的 `retrieved` 字段进入 `chat-pipeline` 的 `untrusted_retrieved`
边界；`effectivePersonalization` 附加“依据片段作答并注明来源”的指令。模型、供应商、
流式过程与消息渲染均复用 Chat 原链路。服务端 `services/knowledge-base.ts` 仅按需
遍历文本/代码文件（不跟随符号链接，忽略隐藏目录、node_modules 等依赖目录、二进制
与不支持扩展名；上限 500 文件、单文件 512KB、总量 4MB、4000 片段、10s 内存缓存），
用英文词 + CJK 二元组的 BM25 排序返回 top-k 并保留无命中时的首段兜底。文件不上传、
不复制、不建立 IndexedDB 向量库；退出只解除当前会话绑定，移除列表项不删文件或对话。

## 3. 测试策略

原套件混有大量"对源码文本做正则断言"的测试（断言 CSS 选择器、app.js 源码片段），
锁死实现细节且不验证行为，已全部删除。现套件按层组织：

- `sse-stream` / `credentials` / `validation` / `memory` / `personalization`：纯函数单测；
- `token-budget` / `model-limits`：上下文预算换算与 models.dev 窗口提取（含"未知窗口
  回落固定值"与"客户端值优先、不触网"的回归用例）；
- `local-models` / `local-providers` / `provider-models`：本机 Ollama / LM Studio 探测（真实 loopback HTTP
  服务、拒绝/超时/重定向路径）、发现结果并入供应商列表的纯函数规则，以及用户自配供应商的
  `GET {baseUrl}/models` 拉取（同一 SSRF 闸、重定向拒跟、元数据多形状解析与 models.dev 补缺）；
- `chat-pipeline`：mock fetch 的行为测试（含"图片描述归属"回归用例），以及按上下文窗口
  裁剪历史、窗口回传的三条用例；
- `sync-store` / `sync-client` / `sync-e2e` / `sync-idle` / `sync-route`：同步协议、
  LWW 与"晚到的删除"回归用例；
- `dsh-service` / `harness-proxy` / `ws-proxy` / `shell-status`：Harness 生命周期与代理；
- `knowledge-base`：Chat 本地知识库的目录浏览、文本/代码索引、跳过隐藏/依赖/二进制/
  符号链接、CJK/英文检索排序、分块边界和 HTTP 路由校验；浏览器流程另见
  `e2e/chat-knowledge-base.spec.ts`；
- `code-usage`：投影缓存两种格式解析、聚合与计价（含坏文件/缺 home/目录未知单价的
  降级路径、TTL 缓存按范围分键的命中与失效、`?days` 范围裁剪与按日 `series` 分桶
  ——含"无时间戳会话留在 totals 不进 series"与"切范围不串缓存"的回归用例）；
- `app` / `server-boot` / `origin-guard` / `route-validation`：真实 HTTP 层——校验错误、404、
  Host 防护、SPA fallback、健康检查、启动失败路径；
- `storage`：IndexedDB 仓库（fake-indexeddb），含备份脱敏回归用例；
- `frontend-utils`：以 `node:vm` 沙箱装载 `public/` 纯函数模块
- `docs-check`：文档门禁自身的可证伪测试（版本漂移、DB_VERSION、i18n 死键与缺失键、
  文档点名的测试套件是否存在）。

## 4. 版本兼容

3.0 延续 2.9 的 IndexedDB `DB_VERSION = 11`，无需手工迁移。
桌面端使用相同的数据目录和本地端口。切换版本前请退出旧应用。
