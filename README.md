# HLabs 3.2

在 Mac 上使用聊天和 Code。启动后先进入聊天，首次使用 Code 时加载编程服务。

| 我想做什么 | 入口 |
| --- | --- |
| 聊天、切换模型、联网搜索 | 主窗口，模型和搜索可在「设置」里配置 |
| 编写或修改代码 | 工作区菜单 → Code |
| 按任务自动组队 | Code → 输入框下方的模型名称 → 智能体团队协作 |
| 查看任务、管理项目授权 | 菜单栏 → 工作区任务 → 任务中心（⌘⇧J） |
| 检查内存和 CPU | 帮助 → 查看资源占用 |

首次让 Code 读取项目时需确认授权。历史任务可载入草稿，确认后再提交。使用云端模型时可能发送任务内容和项目片段。

开启团队后，直接描述目标即可。负责人 Leo 先拆分任务，根据需要创建专家，并把上游产出交给后续成员。右侧栏的「智能体团队」标签可查看分工、进度和任务依赖。成员加入后，顶部会显示头像和名字。点名字切换工作对话，点 Leo 返回主会话。收起右栏也能切换，空间不足时可用左右箭头查看更多成员。在右栏点头像可更换形象，点姓名或职位可打开成员会话。收起后，从右上角展开侧栏，在「＋」里选择「智能体团队」即可找回。多成员协作会增加模型用量，关闭开关不会取消已经启动的工作。

## Chat 模型设置

进入「设置 → 模型」，编辑模型或在添加模型时展开「高级配置」。勾选支持的思考等级、图片和视频输入。未配置等级时隐藏滑块，每个模型在本机单独记住上次选择。视频输入要求模型接口接受 `video_url`，每轮最多一个 MP4 或 WebM 文件，大小不超过 10 MB。

## 打开应用

已安装桌面版时，打开 `~/Applications/HLabs.app`，或在项目根目录运行以下命令。首次下载源码请先按下方「开发与构建」安装依赖。

```bash
node scripts/open.mjs
```

## 开发与构建

| 目录 | 维护内容 |
| --- | --- |
| [网页版](网页版/) | 聊天、Code 界面和本地服务 |
| [桌面版](桌面版/) | Electron 外壳、进程管理、运行时与测试 |
| [HLabs-Fusion](HLabs-Fusion/) | Code 任务中心和桌面集成 |
| [scripts](scripts/) | 构建、启动和性能复测 |

完整构建需要 Apple Silicon Mac、Node.js 22.19+、Swift 工具链、已准备好的 [Harness](网页版/README.md)。首次运行先执行 `npm --prefix 网页版 ci` 和 `npm --prefix 桌面版 ci`。

```bash
npm --prefix 网页版 run dev          # 仅启动网页，默认端口 3001
node scripts/build-fusion.mjs       # 退出 HLabs 后原位更新，源码未变就跳过打包
node scripts/build-fusion.mjs --check
node HLabs-Fusion/qa/desktop-smoke.cjs
```

只安装一份 `~/Applications/HLabs.app`。首次构建使用登录钥匙串中的 `HLabs Local Code Signing` 身份，也可以用 `HLABS_SIGN_IDENTITY` 指定代码签名证书指纹。后续更新沿用已安装应用的签名身份，密钥不可用时停止更新。加 `--preview` 只在临时目录验证，退出后清理。默认桌面端口为 3002，数据目录为 `~/Library/Application Support/HLabs/`。

[版本记录](网页版/CHANGELOG.md) · [架构说明](网页版/docs/ARCHITECTURE.md) · [桌面验收](桌面版/docs/ACCEPTANCE.md) · [许可](LICENSE)
