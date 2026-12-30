<p align="center">
  <img src="images/kunlunmeta-logo.png" alt="昆仑元 KunlunMeta" width="400">
</p>

<p align="center">
  <strong>昆仑元（KunlunMeta）</strong><br>
  围绕人工智能基础设施、大模型与智能体，研发面向实际工作场景的产品和服务。<br>
  KCoder 由昆仑元人工智能技术（上海）有限公司开发。<br>
  <a href="https://www.kunlunmeta.net/">公司官网</a>
</p>

# KCoder

**用 KCoder 写代码、处理资料，让多个会话按分工协作。**

当前版本：2.0.72。在 Studio 中选择编程或办公模式，也可以在终端直接运行 `kcoder`。本机和远程运行目标分别管理模型、工具、工作区与会话历史。

[开始使用](#开始使用) · [团队项目](#团队项目) · [服务器知识库](#服务器知识库) · [终端版](#终端版) · [升级与恢复](#升级与恢复)

[下载与发布记录](https://github.com/KunlunMeta-dev/Kcoder/releases) · [GitHub](https://github.com/KunlunMeta-dev/Kcoder) · [Gitee](https://gitee.com/kunlun-meta/Kcoder) · [反馈问题](https://github.com/KunlunMeta-dev/Kcoder/issues)

![KCoder Studio 首页](images/readme-studio-home.png)

*截图来自隔离演示环境，使用示例资料、模型和专家配置。*

## 能做什么

| 你想完成的事 | 从这里开始 |
| --- | --- |
| 修改代码、运行测试，或整理文档和表格 | 在 [KCoder 与 KWorker](#kcoder-与-kworker) 中选择模式，提交要求并预览交付文件 |
| 让几个助手分头做事 | 用[子代理](#工具与子代理)在当前会话内分工，或用[团队项目](#团队项目)安排多个会话按依赖执行 |
| 比较方案，向其他会话追问进展 | 用[群聊](#群聊)组织讨论，用[会话通讯](#跨会话通讯)联系已有会话 |
| 查资料并核对出处 | [联网查资料](#联网查资料)，检索[服务器知识库](#服务器知识库)，或在[个人Wiki](#个人wiki-与记忆)中整理原始资料 |
| 把常用方法留给下次使用 | 创建[专家](#专家)、保存[工作流](#工作流与定时任务)，或用[自进化](#自进化)审阅改进建议 |
| 开口提问或听取回复 | 配置[语音对话与朗读](#语音对话与朗读)，按需朗读一段文字或直接开始通话 |
| 从其他设备继续工作 | 用[连接器](#连接器)绑定聊天，或[远程连接自己的主机](#从外网连接自己的主机) |
| 接着之前的对话工作 | [迁入 Claude Code 或 Codex 会话](#迁入-claude-code-或-codex-会话)，核对历史后再继续 |
| 在自己的设备上运行模型 | [检测硬件并安装推理引擎](#本地推理引擎管理beta)，下载或导入 GGUF 权重 |

具体可用的模型、工具、文件和桌面能力取决于所选运行目标及其权限。原始资料和迁入历史不会因为查看而自动执行。

## KCoder 与 KWorker

在 Studio 左侧栏选择 **编程**（KCoder）或 **办公**（KWorker）。两种首页各有四张任务卡。点开卡片并选择一个示例，提示词会填入下方输入框，方便你修改后发送。

| 模式 | 适合的任务 | 示例 |
| --- | --- | --- |
| **KCoder** | 编程、代码审查、项目维护和问题排查 | “检查这次改动，运行相关测试并解释失败原因。” |
| **KWorker** | 文档、表格、资料研究和日常工作 | “根据会议纪要整理行动项，未确认的责任人标为待确认。” |

![KWorker 首页](images/readme-kworker-home.png)

任务成功后，点击回答末尾的文件卡片即可预览成果。文件较多时，点击 **显示另外 N 个** 展开。HTML 可在桌面端内置浏览器中交互，支持预览的文件可从工具栏 **另存为**。继续聊天后，卡片仍保留在原回答下，打开时读取文件的当前内容。

### 工具与子代理

可以直接要求助手“先找出影响登录的代码，再让另一名代理审查修改，最后汇总测试结果”。主会话通过 `Agent` 分派工作，常用角色包括通用执行 `general-purpose`、只读探索 `explore`、规划 `plan`、审查 `review` 和验证 `verifier`。打开子代理会话可查看进度或补充要求。

在 **设置 → 工具** 中分别为编程和办公模式选择新会话可用的工具。启用按需加载后，助手可用 `ToolSearch` 查找允许使用的工具，再按搜索结果直接调用或通过 `ToolExecute` 执行。也可以通过插件、技能和 MCP 扩展能力。Windows 桌面控制需要单独授权。

### 语音对话与朗读

在 **设置 → 通用 → 语音与对话** 中分别配置「语音输入」和「语音朗读」。普通聊天模型的地址只有在服务同时提供对应音频接口时才能复用。

- 点击输入栏的麦克风，把语音转为文字。点击耳机并选择 **开始通话**，可直接在新任务中提问，无需先发一条文字消息。通话过程中可以插话。
- 点击已完成回复旁的扬声器，或选中一段文字后选择朗读。需要连续收听时，开启 **自动朗读新回复**。

## 专家

专家保存一套身份说明、任务指令、技能与可选配置。你可以在“我的专家”里新建、编辑，也可以从内置专家或市场中选择模板。

![我的专家](images/readme-experts.png)

自建专家或团队时，填写「灵魂设定」并选择「首个版本号」。回到会话，点击输入栏的 **专家选择**，选中专家及已保存版本并确认。已有任务的专家变更从下一轮生效，原历史继续保留。选择「不使用专家」可恢复普通任务。

![先选择专家，再选择版本](images/readme-expert-selection.png)

专家配置不会自动授予额外工具或权限。模型、工具设置和执行授权仍由原任务及运行目标管理。

## 连接器

连接器页面提供飞书、QQ、微信、企业微信、钉钉和 GitHub 等入口。先添加并认证连接，再按平台核对识别到的聊天或事件。需要让聊天进入已有任务时，从任务中选择对应聊天并完成绑定。

连接成功不会自动创建任务。绑定后沿用原任务的运行配置、工具权限和历史。各平台的登录方式和支持范围以实际版本与页面提示为准。

![连接器](images/readme-connectors.png)

## 群聊

在 Studio 中右键现有会话，选择 **拉群讨论**。以原会话为来源设置议题，再为群聊成员选择模型和角色。你可以查看各成员的发言和讨论结论，将定稿方案转为普通任务执行。

Studio 保持连接时，切出房间或切换工作区后，讨论会继续推进。返回原房间可接着查看进度。连接中断导致房间暂停时，重连后点击 **继续** 即可恢复。

![Studio 群聊房间与最终计划](images/readme-group-chat.png)

## 跨会话通讯

在 Studio 打开 **会话通讯**，按标题查找目标会话，发送补充材料、请求对方反馈，或查看允许读取的对话。获授权时，可唤醒空闲目标处理来信。

发送后可以查看回执。状态为 `applied` 表示消息已写入对方会话历史。要确认任务是否完成，请查看后续回复、交付物或获准读取的会话记录。

默认读取范围是同一 KCoder 账户。通过已连接且支持该功能的运行目标，可以跨工作区和设备通信。目标账户的权限设置决定实际可读取的范围。

![接收会话显示跨会话消息及来源入口](images/readme-session-messages.png)

## 本地推理引擎管理（Beta）

在 Studio 完整桌面端选择 **当前计算机**，打开 **设置 → 模型与 API → 本地模型**。在这里可以安装 llama.cpp 推理引擎、管理 GGUF 权重，并在会话的模型选择器中使用已登记的本地模型。

- **检测硬件并选择引擎**。在「推理引擎」卡片打开 **检测详情**，查看 CPU、系统内存、独立显存和统一内存。NVIDIA 硬件优先推荐驱动支持的 CUDA 版本，也可以根据检测结果选择 Vulkan 或 CPU 等可用后端。
- **获取和管理模型**。从模型市场按下载量浏览或搜索 Hugging Face 的公开 GGUF，查看量化版本和文件大小后直接下载。也可以填写 Hugging Face 或魔搭的模型链接、导入已有 GGUF，或更改模型目录。市场查询优先访问 Hugging Face 官方，遇到可重试的网络错误时使用 HF Mirror。
- **调整推理参数**。根据可用显存或统一内存估算上下文长度。可以在模型详情中调整上下文、CPU 线程和 GPU 卸载层数，再点击 **保存并重启** 应用设置。使用本地模型时请保持 Studio 桌面端运行。

![Studio 模型市场中的 GGUF 搜索结果与量化文件下载](images/readme-model-market.png)

## 任务与工作流

在 **任务看板 → 任务列表** 查找已有任务。默认显示最近 7 天的记录，每页 10 项。可按标题搜索，按更新时间和状态筛选，点击任务回到原会话。

### 团队项目

打开 **任务看板 → 团队项目 → 新建项目**，选好工作区，填写每项任务要交付的结果。在「任务依赖图」中先点前置任务，再点编号更大的后续任务即可连线。保存只登记分工，不调用模型，也不会创建空白成员会话。

![在任务看板中新建登录流程验收项目，任务 2 等待任务 1 的复现步骤](images/readme-task-board.png)

**箭头决定先后顺序。** 上图中，任务 2 要等任务 1 给出复现步骤。如果改成并行开发登录页面和接口，可以这样连线。

| 任务 | 直接前置任务 | 何时可以开始 |
| --- | --- | --- |
| 1 · 修改登录页面 | 无 | 可与任务 2 同时开始 |
| 2 · 修改登录接口 | 无 | 可与任务 1 同时开始 |
| 3 · 测试登录接口 | 2 | 接口完成后即可开始，无需等页面 |
| 4 · 联调页面和接口 | 1、2 | 两项都完成后即可开始，无需等任务 3 |

保存后，按交付目标选择启动方式。

| 启动方式 | 适合的工作 | 如何查看结果 |
| --- | --- | --- |
| **在工作区执行** | 开发、编辑文件、运行测试。轮到任务时才创建或复用独立成员会话 | 在「成员执行」打开会话，查看工具调用、处理审批或引导成员。首次启动时可在「按成员验收交付」指定文件和检查命令，核验通过后再派发后续任务 |
| **仅生成报告** | 按提供的资料分析、对比和汇总。只生成文本，不执行命令或新建成员会话 | 在「核对成果」查看单项报告。某项失败时仍能查看已返回的成果，确认输出无效后可单独重新生成 |

在工作区执行时，同一项目最多同时运行 **4 项**，有空位时自动安排满足依赖的任务。报告模式默认最多并行生成 **4 份**，单项最多输出 8,192 个 token。模型或运行目标的额度更低时，以较低值为准。

成员会收到分工和会话编号，可用内置 `session-coordination` 技能协调接口。项目的「知识库」可共享需求、接口约定和参考资料。并行修改文件时，可选 **目录保护** 让重叠目录的写入依次执行，或使用 **独立工作树** 分开修改同一 Git 仓库，审阅差异后再应用到原目录。

- 原工作区后台在线且授权有效时，离开看板后仍可继续派发。用 **需要我处理** 筛选待办，打开项目后点「去处理」进入成员会话。
- 一项明确失败时，默认继续未受影响的独立任务。希望遇错就暂停后续派发时，可在首次启动时选择严格模式。
- **暂停后续派发** 会保留已启动的任务。等这些任务结束后，可调整尚未派发且未锁定的分工，再点「继续未提交任务」。
- **停止项目** 会阻止新任务启动，并请求中断项目正在执行的回合。已完成的报告和文件改动会保留。可以复制为新草稿，或归档后在「已归档」中找回。

### 工作流与定时任务

需要反复执行同一套步骤时，在工作流画布中编排步骤并保存版本。保存不会自动执行。需要定时运行时，创建定时任务并选择已保存的版本，也可以直接描述要定时执行的任务。运行目标需要在线并具备相应权限。

![工作流画布](images/readme-workflow.png)

## 联网查资料

在普通会话里试着问“查找 Python asyncio 任务取消的官方说明，解释取消如何传递，并附来源。”搜索会自动选择允许的内置来源。网络或某个来源暂时不可用时，会尝试其他可用来源，无需另行配置搜索服务。

来源卡片会标注“仅摘要”“已读取”“部分读取”或“无法读取”，还会显示抓取时间、网页提供的发布日期和缓存状态。HTML 链接带有章节锚点时，会读取对应的可见章节。重要信息请打开原网页核对。

WebSearch 和 WebFetch 的开关仍在 **设置 → 工具** 中，按 KCoder/KWorker 分别管理，修改只影响新会话。网页不会自动存入 Wiki 或记忆。

## 服务器知识库

如果团队已经部署了 Kunlun KB，在 Studio 侧边栏打开 **服务器知识库 → 连接服务器**，用团队账号登录。选中一个知识库，就可以浏览文档、预览分块、测试检索效果或直接提问。「详情」页会列出当前账号的权限。

![团队出差手册详情，包含文档与分块数量、检索设置及当前账号的读写权限](images/readme-knowledge-hub.png)

要在桌面端的普通会话里使用这些资料，打开输入框的上下文菜单，选择 **服务器知识库**，勾选一个或多个库并确认。第一条消息发出前就可以选库。选好后，模型会直接获得只读检索工具 `LocalKnowledgeSearch`，无需先调用 `ToolSearch`。配置和权限规则中的注册名仍是 `local_knowledge_search`。

例如，选中「团队出差手册」后问“出差回来后，需要留哪些报销凭证？最晚什么时候提交？”点击回答中的引用编号，可以在原会话内查看对应的文档分块。回答末尾按知识库汇总实际引用的分块数。

![普通会话分别引用《差旅报销指引》的两个分块，回答凭证要求和提交期限](images/readme-knowledge-hub-chat.png)

## 个人Wiki 与记忆

**个人Wiki** 保存自己的原始资料、整理后的知识页面及引用，适合在任务中查找和引用文档。可以上传文件或从目标文件夹添加资料，分别开启检索和整理。

**记忆** 保存用户确认的长期偏好和约定。导入资料和模型建议先进入候选，确认并启用后再使用。个人资料与记忆在「个人Wiki」页面中分别管理。

![Wiki 知识库](images/readme-wiki.png)

## 自进化

在 Studio 打开 **设置 → 自进化**，或在会话中输入 `/evolution`。自进化默认关闭，可按运行目标开启。开启后，可以选择从产出修改、命令与任务结果、对话纠正或评分中学习，改进技能、个人偏好和项目知识。工具使用经验、工作流与子代理模板也可以单独启用。

在 **运行方式** 中可选择只记录反馈、提出修改并等待确认，或自动应用。默认模式会先提出修改供你确认。技能改进支持评测、灰度和回滚，项目知识始终需要确认。

打开 **学习对象 → 查看对象**，可以核对各工具、技能或模板的进度和上次归纳结果。低频、标准、高频分别需要 20、10、5 次有效使用。同一轮反复调用同一工具只记一次。也可以展开 **查看经验与提案**，手动整理反馈。

支持 **空闲时复盘今日会话** 的目标可单独开启此项。空闲 5 分钟后，运行中的工作区会把当天已保存会话里的新增问答片段脱敏后发给自进化模型，使用额外模型额度。复盘线索需要进一步验证。工具经验生效后随工具结果提供给模型，工具源码保持不变。

![Studio 自进化设置，包括运行方式、学习对象与反馈采集](images/readme-self-evolution.png)

## 开始使用

### 安装 Studio

从[发布页面](https://github.com/KunlunMeta-dev/Kcoder/releases)或团队分发渠道获取对应平台的安装包，核对文件名、构建号和 SHA-256。公开下载以发布页面实际列出的文件为准。

| 平台 | 安装包 | 如何启动 |
| --- | --- | --- |
| Windows x64 | `.exe` | 运行安装程序并按提示完成安装。完整安装版会把内置 CLI 加入 `PATH`，重新打开终端后可用 `where.exe kcoder` 核对路径 |
| macOS Apple Silicon | `.dmg` | 打开磁盘映像，将 KCoder Studio 拖到「应用程序」后启动 |
| Linux x64 | `.AppImage` | 给文件添加执行权限后直接运行 |

1. 选择运行目标和工作区。默认使用 **当前计算机**。需要远程执行时，切换到已配置的远程目标。
2. 打开 **设置 → 模型与 API**，填写服务地址和凭证。可以拉取模型列表，也可以手动填写模型名。保存后查看连通性检测结果，或按[本地模型说明](#本地推理引擎管理beta)加载 GGUF。
3. 选择 **编程** 或 **办公**，发送第一条要求。试试“先读项目的 README，列出启动步骤和测试命令，暂时不要修改文件。”

### 升级与恢复

2.0.72 有多个构建。本文介绍的团队项目、任务授权扩容和终端显示改进均包含在 **`e2e8e583f`** 构建中。该批 Windows 包使用自签名证书，macOS 包使用临时签名且未经 Apple 公证。安装前请核对来源和校验值。

保存正在进行的工作并退出旧进程。Windows 可覆盖安装，macOS 可替换原应用，Linux 改用新的 AppImage。**独立安装的 CLI 和 SSH 运行目标需要分别更新**。已经打开的终端会话请退出后重新运行 `kcoder`。

<details>
<summary>遇到“运行目标的任务授权记录已满”怎么办？</summary>

旧版可能在同一进程累计 256 条绑定、同一工作区累计 512 条绑定或连接器累计 1,024 条注册回执时停止。新版会释放已结束任务的执行对象，磁盘索引按需分页，取消了这三项累计条数上限。更新实际执行任务的目标并重新连接后即可发送新消息，无需删除会话、清理目录或重置权限。

升级不会自动重发失败消息。对于因绑定容量不足而未发到模型的最后一轮，Studio 能核对完整的本地文字时，可点击 **重新发送原消息**，用当前模型发送一次。原文未保留、无法核对或带有附件时，如需重做，请重新提交原问题和附件。

</details>

### 终端版

运行 `kcoder` 进入 TUI。输入 `/help` 查看交互命令，或在 Shell 中运行 `kcoder --help`。终端默认只在状态栏显示思考进度，正文不留占位行。连续工具调用在同一组内更新，警告和失败仍可见。按 `Alt+T` 展开或收起工具记录和可用的思考预览。

![KCoder 2.0.72 终端启动界面，显示示例工作区、模型及输入框](images/kcoder-tui.png)

**从源码安装**需要 Rust 1.95 及构建依赖。Linux 的 Secret Service 支持还需要相应开发库，例如 Debian/Ubuntu 的 `libdbus-1-dev`。在 Linux 或 macOS 终端中运行以下命令。

```bash
git clone https://github.com/KunlunMeta-dev/Kcoder.git
cd Kcoder
scripts/install/installers/cli-release.sh
export PATH="$HOME/.local/bin:$PATH"
kcoder --version
```

在 Windows 上，从 PowerShell 运行以下命令安装终端版。

```powershell
git clone https://github.com/KunlunMeta-dev/Kcoder.git
Set-Location Kcoder
.\scripts\install\installers\cli-release.ps1
$env:Path += ";$env:LOCALAPPDATA\Programs\KCoder\bin"
kcoder.exe --version
```

#### 配置模型服务

运行 `kcoder config path --scope user` 查看用户配置文件位置。下面以 OpenAI 兼容服务为例。请按实际服务替换地址、模型名和额度。已有配置时，将 `my-provider` 合并到现有的 `providers` 中，保留其他服务与设置。

```json
{
  "active_provider": "my-provider",
  "providers": {
    "my-provider": {
      "api_format": "openai_chat_completions",
      "endpoint": "https://your-provider.example/v1",
      "default_model": "your-model",
      "context_window_tokens": 131072,
      "max_output_tokens": 8192,
      "output_headroom_tokens": 8192
    }
  }
}
```

保存后运行 `kcoder config validate` 检查配置，再用 `kcoder auth login --provider my-provider` 输入密钥。运行 `kcoder doctor` 检查环境，最后用 `kcoder` 开始对话。连接测试只验证基本请求，请按服务端实际支持的上下文窗口和输出上限设置额度。

### 从外网连接自己的主机

Gateway 接收 Studio、浏览器和手机的请求并验证身份，实际模型和工具运行在选定目标。Relay 帮助无法直接连接的设备穿过网络到达 Gateway，不承担模型执行。

多 Gateway Relay 按身份自动派生独立 HTTPS 子域，并保留 `/g/<id>/` 挂载路径。部署管理员需一次性配置通配 DNS，并满足证书签发的公网 443 条件。普通设备使用生成的配对链接或二维码。旧共享域名的浏览器凭据不会自动迁入新域，需要时重新配对。云端 Relay 需要单独部署。

### 迁入 Claude Code 或 Codex 会话

在 Studio 的迁移入口选择来源，核对可迁入的历史后确认保存。受支持的完整历史可创建接续会话，使用目标当前的模型、工具和权限继续工作。历史中的工具调用作为记录保留，不会因为迁移而自动重放。遇到无法识别或不完整的内容时，Studio 会提示检查。

## 开发 Rust 工具插件

在 `crates/kcoder_plugin_sdk/src/lib.rs`（Rust SDK）中，`ToolPlugin::register_tool` 接收带有 `Deserialize` 和 `JsonSchema` 的 Rust 输入类型及异步处理函数。SDK 负责工具 Schema 和 stdio MCP 通讯。最小实现见 `crates/kcoder_plugin_sdk/examples/word_count.rs`。

在运行 KCoder 的目标机器上，从源码目录编译并安装示例。

```bash
cargo install --path crates/kcoder_plugin_sdk --example kcoder-word-count --locked
kcoder plugin install --path crates/kcoder_plugin_sdk/example-plugin
```

使目标端 KCoder 进程的 `PATH` 能找到 `kcoder-word-count`。新建会话后，请助手用 `word_count` 统计 `Rust plugin tools` 的词数，结果为 `3`。开发自己的工具时，复制 `crates/kcoder_plugin_sdk/example-plugin/plugin.json` 和 `crates/kcoder_plugin_sdk/example-plugin/mcp.json`，再填入你的插件名、版本和可执行文件名。工具调用使用目标端的正常权限检查。

安装开发工具即可生成一个独立的 Cargo 项目。模板包含可调用的 `echo` 工具、插件清单和 MCP 配置。

```bash
cargo install --path crates/kcoder_plugins --features authoring --bin kcoder-plugin --locked
kcoder-plugin new ./echo-plugin --name echo-plugin --sdk-path crates/kcoder_plugin_sdk
kcoder-plugin check ./echo-plugin/plugin
cargo generate-lockfile --manifest-path ./echo-plugin/Cargo.toml
cargo build --release --locked --manifest-path ./echo-plugin/Cargo.toml --target x86_64-unknown-linux-gnu
kcoder-plugin pack ./echo-plugin/plugin --platform linux-x64 \
  --binary ./echo-plugin/target/x86_64-unknown-linux-gnu/release/kcoder-plugin-tool \
  --output ./echo-plugin-linux-x64.zip
```

`pack` 支持 Linux x64、Windows x64 和 macOS arm64，输出安装 ZIP 和 SHA-256。解压后用 `kcoder plugin install --path <解压目录>` 安装。Windows 使用 `x86_64-pc-windows-msvc` 或 `x86_64-pc-windows-gnu` 产物 `kcoder-plugin-tool.exe`，macOS arm64 使用 `aarch64-apple-darwin`。

### 向社区目录提交插件

将各平台 ZIP 解压到你自己的 HTTPS Git 仓库下的 `releases/<版本>/<平台>`，保留 Unix 可执行权限。提交并推送后，在 `crates/kcoder_plugins/community/registry.json`（社区目录）添加插件名称、说明、仓库 URL 和包含完整提交 SHA 的版本记录。版本号与模板的 `Cargo.toml`、`plugin.json` 一致。

```json
{
  "name": "echo-plugin",
  "description": "Return text using a Rust tool.",
  "repository": "https://example.invalid/developer/echo-plugin.git",
  "releases": [
    {
      "version": "0.1.0",
      "commit": "1234567890123456789012345678901234567890",
      "platforms": ["linux-x64", "windows-x64", "macos-arm64"]
    }
  ]
}
```

运行以下命令刷新三个平台的市场清单，连同目录变更一起提交 PR。后续发布追加更高的 SemVer 版本。校验会保留已收录的仓库地址、提交和版本历史，各平台注册到它支持的最新版本。

```bash
community=crates/kcoder_plugins/community
kcoder-plugin catalog check "$community/registry.json"
for platform in linux-x64 windows-x64 macos-arm64; do
  kcoder-plugin catalog export "$community/registry.json" --platform "$platform" \
    --output-dir "$community/$platform"
done
```

用户可在运行目标上用 `kcoder marketplace add kcoder-community --path crates/kcoder_plugins/community/linux-x64` 添加市场。将 `linux-x64` 换成该目标的平台，再到 Studio 插件市场安装。社区插件由维护者审核后收录。跨平台构建和目录校验见 `.github/workflows/community-plugins.yml`

## 配置与使用边界

- 模型服务需要有效的地址、凭证和模型。请将凭证存入配置支持的安全存储，不要粘贴到聊天或提交到仓库。
- 本机和远程目标拥有各自的文件、配置、凭证与历史，远端路径不会自动变成本机路径。
- 模型输出、工具执行、文件生成和业务验收是不同步骤。对关键数据、引用和最终文件请实际核对。
- 详细的源码、配置、运行与恢复说明见完整仓库的 `docs/README.md`。公开快照可能不包含内部文档。

## 许可与反馈

代码许可见 [LICENSE](LICENSE)。第三方组件保留各自的许可和归属。

反馈问题时，请说明版本、运行目标和复现步骤，并移除密钥、账号凭证与私人材料。
