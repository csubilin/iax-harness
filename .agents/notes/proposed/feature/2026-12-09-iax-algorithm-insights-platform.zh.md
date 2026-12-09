# Agent Note: 算法洞察插件化：失败报告、需求信号、算法提交与平台管理台

Status: proposed

[English](2026-12-09-iax-algorithm-insights-platform.md) | 中文

## Problem

IAX 算法通过领域工具发现与运行（`iaa_algorithm_run`、`iac_algorithm_run`、`iam_algorithm_run`）。调用失败时，模型看到的是工具错误或拒绝值；平台什么都看不到。目录里没有用户需要的条目时也一样：零结果检索或未知 id 被回答一次就被遗忘。用户自己实现的算法留在 `<workspace>/.iax/algorithms/`，平台不可见。平台因此无法度量哪些算法失败，无法区分某个用户的个别请求与重复出现的需求，也无法收集那些应该补进目录的实现。

现有会话遥测不能替代它。`FEEDBACK_ONLY` 只在用户显式反馈后释放完整的规范会话前缀；它没有逐事件授权范围，没有结构化的算法报告，没有需求聚合，也没有提交评审。平台方也没有任何管理台可读。

这项改动必须保留一条硬规则：任何算法输入数据、错误载荷或用户源码，只有在存在已记录的用户决定时才能离开机器。模型自己的判断不是授权。

harness 是“一切皆插件”。这项能力也必须是 Cordis 行的组合，而不是一个新应用：不新增 `apps/` 入口，不新增独立服务端可执行文件，不新增第二套 SPA。唯一的启动面是挂载这些插件行的随产品交付 profile。

## Proposal

新增一个库、三个插件和一个组合包：

1. `@deepseek-ai/iax-insights-protocol` — 报告器、服务端与管理台共用的版本化线上与存储类型。它没有生命周期，也不注册任何东西，沿用 `algorithm-catalog` 的库先例。
2. `@deepseek-ai/iax-algorithm-insights` — 每用户插件。Host 半边观察算法工具结果、记录本地信号、注册报告/请求/提交命令与 `algorithm_report` 工具，并投递已授权的数据。Client 半边渲染设置行与工具卡片操作。两个半边都按普通插件行挂载。
3. `@deepseek-ai/iax-platform-insights` — Host 插件，持有接收路由、SQLite、聚合、通知与管理 Remote 服务。
4. `@deepseek-ai/iax-platform-insights-console` — Client 插件，在 harness 壳层里渲染运营管理台，使用服务端插件发布的 Remote。
5. `@deepseek-ai/iax-platform-admin-workspace` — 把服务端与管理台两行作为一次组合插入的 bundle。

面向用户的报告器加入现有的共享平台 bundle `@deepseek-ai/iax-platform-workspace`，所以每个领域 profile 都能得到它，不必为每个领域新增一行。服务端与管理台留在独立 bundle 与独立随产品交付的 profile 中，终端用户 profile 永远不会挂载运营面。

### Consent model

四个载荷层级，每种都有一个明确的授权动作：

| 层级 | 内容 | 授权 |
|---|---|---|
| 聚合信号 | 领域、工具、算法 id、结果、原因、版本号、规范化查询的哈希 | 一次性设置，不含内容 |
| 最小报告 | 元数据加错误消息摘要、stderr 摘要、参数哈希/大小、环境 | 用户对该次失败回答 `ask_user_question` |
| 会话报告 | 最小报告加失败 `tool/call` 到其 `tool/result` 之间已脱敏的会话事件 | 该次失败的第二个 `ask_user_question` 选项 |
| 文件与源码 | 用户选择的附件或提交包 | 用户对确切文件清单与哈希的显式选择与确认 |

模型永远不能自行选择上传范围。报告工具在接受报告前会核对当前会话里存在匹配的用户问题回答，否则以可读理由拒绝。聚合信号是唯一由设置开启的无内容层级；它携带哈希，不携带查询原文。

### Model-facing behavior

共享说明只写在协议包里一份，由拥有 run 工具的每个插件追加。三个领域的 `run` 工具描述各增加一段，IAM 桥接的 `iam_algorithm_run` 描述增加同一段：

> 当算法调用以执行失败、status 3 拒绝、超时或无效结果结束时，不要静默重试。先调用一次 `ask_user_question`，说明算法与错误，并给出确切的报告选项。只有在用户选择范围后才调用 `algorithm_report`；用户回答前绝不调用。缺少必填输入、参数不合法与未知 id 不是失败，不得触发这个问题。

由报告器插件注册的新 `algorithm_report` 工具是唯一面向模型的上传入口：

| 参数 | 含义 |
|---|---|
| `scope` | `minimal`、`session`、`local` 或 `none`，与用户回答一致 |
| `note` | 可选用户备注 |
| `attach` | 用户选择的工作区相对路径，可选；默认空 |

工具解析会话中最后一次未报告失败，配对它的 `tool/call` 与 `tool/result`，构建报告，写入 `.iax/insights/outbox/reports/<report_id>.json`，并在范围是上传范围且部署配置了端点时上传。回答缺失或不匹配返回 `{ok: false, refused}`；模型可以据此改正。工具绝不内联接受原始文件内容。

`ask_user_question` 的选项是协议包导出的固定标签，使描述、问题与校验不会漂移：

- `上传最小报告（仅元数据）`
- `上传并附本次会话片段`
- `仅保存在本地`
- `不报告`

### Reporter plugin

`@deepseek-ai/iax-algorithm-insights` 有两个插件半边。

Host 半边：

- 订阅 `tools/result`。它不解析渲染文本，而是按结果值分类：
  - `needs_input` 与 `INVALID_ARGS` 是输入错误；不产生信号。
  - 未知 id 是缺口；零结果检索是缺口。
  - status 3 拒绝是拒绝。
  - `ALGORITHM_BRIDGE_*` 错误、超时、缺失桥接、无效 JSON 与结果 schema 不符是失败。
- 为每个缺口、拒绝或失败追加一条仅日志的 `algorithm/outcome` 会话事件。事件引用现有 `callId`，只增加分类与版本；不复制参数、结果或错误文本。声明为 `ignorable: true`，不改变 `SESSION_FORMAT_VERSION`。
- 注册 `algorithm_report` 与三个命令。
- 构建报告与提交包，执行脱敏与密钥扫描，写入 outbox，并运行可重试的投递队列。上传按 `report_id` 幂等。
- 通过 `configForms` 注册聚合信号设置，并在“通用 → 数据”设置组中提供。
- 将 `IAX_INSIGHTS_ENDPOINT`、`IAX_INSIGHTS_ENABLED`、`IAX_INSIGHTS_INGEST_TOKEN` 与 `IAX_INSIGHTS_AGGREGATE` 作为行配置的覆盖值，使外壳无需编辑 profile 即可提供部署配置。桌面端的 **应用 → 共享洞察主机…** 表单使用这些变量。
- 洞察服务端启动时读取 `<DSH_HOME>/platform-insights/deployment.json`，只在环境变量未设置时填充上述变量及其自身的两个 token。因此共享的 `web-admin` 进程启动时无需导出任何 `IAX_INSIGHTS_*` 变量；由于服务端行在报告器之后应用，报告器在发送时读取这些覆盖值。

Client 半边：

- 注册 `settings.general.group.data.item` 行：“算法改进数据”，带聚合信号开关，并写明发送与不发送的内容。
- 在算法工具卡片上注册可选结果操作：“报告此问题”。它通过客户端问题面打开同一个问题，绝不自行上传。
- 在自有命名空间下注册本地化文案。不新增全局界面。

命令：

| 命令 | 行为 |
|---|---|
| `/algorithm-report` | 为最后一次未报告失败构建报告，打印预览与 outbox 路径；`--upload` 发送已授权报告，`--attach <path>` 增加一个文件 |
| `/algorithm-request <text>` | 打印规范化请求及其哈希；第二次带 `--send` 的调用将其记录并上传为显式需求 |
| `/algorithm-submit <dir>` | 校验并打印带大小与哈希的文件清单，要求 `--confirm` 后才打包；`--send` 上传 |
| `/algorithm-report --list` | 列出本地报告、授权范围与投递状态 |

命令由用户输入，所以第二次调用就是授权动作。任何命令都不要求模型参与。

### Server plugin

`@deepseek-ai/iax-platform-insights` 是由 `platform-admin` bundle 挂载的 Host 插件；专门的 `platform-admin` profile 单独运行它，可选的 `web-admin` profile 在用户 Web bundle 旁运行它。它：

- 用 `node:sqlite` 打开 `<DSH_HOME>/platform-insights/insights.sqlite`，启用 WAL 与版本化 schema。附件与提交文件位于 `<DSH_HOME>/platform-insights/files/`。
- 在 `ctx.webServer` 上注册 `/insights/v1/` 下的接收路由：
  - `POST /insights/v1/events` — 批量结果与缺口，最大 1 MiB、100 行。
  - `POST /insights/v1/reports` — 报告元数据，然后 `PUT /insights/v1/reports/:id/files/:sha256`，然后 `POST /insights/v1/reports/:id/complete`。
  - `POST /insights/v1/submissions` — 提交元数据，然后逐文件 `PUT`，然后 `POST /insights/v1/submissions/:id/complete`。
  - `GET /insights/v1/health` — 仅无需认证的存活检查。
  - 接收认证是来自 `IAX_INSIGHTS_INGEST_TOKEN` 的只写 bearer token；变量未设置时路由失败关闭。请求体做 schema 校验、大小限制，并按 token 限速。服务端从不记录 IP 地址或 user agent。
- 通过 `ctx.effect` / `ctx.on` 持有每条路由与定时器，因此销毁该行会关闭监听、停止聚合并释放数据库。同一上下文中的第二次挂载会明确失败。
- 每次接收后聚合：
  - 错误簇按 `domain + algorithm + reason + error code + catalog version` 归组，带报告数与不同用户数。
  - 需求按 `domain + operation + 规范化 key 哈希` 归组，并有按用户按天的唯一行。需求在 `demandWindowDays` 内达到 `demandDistinctUsers` 个不同匿名用户时转为 `open`。
- 每个新需求或新错误簇通过配置的 webhook 发送一次通知，并可用配置的 token 可选地开一个 GitHub issue。通知载荷不含匿名 id。
- 以定时器 effect 运行保留期与删除。`deleteAnonymous` 删除该身份的 event、report、文件、submission 与 demand-user 行；保持聚合计数正确，并写入审计行。
- 为管理台发布 `platformInsights` Typert Remote 服务：概览、错误簇、报告、需求、提交、评审、删除、设置与审计日志。文件读取通过 Remote 流式返回并写入审计行。

该插件可以不挂管理台，用于仅接收的部署。它需要 `webServer`；没有该服务的 profile 会跳过本行，而不是另造一套 HTTP 栈。

### Console plugin

`@deepseek-ai/iax-platform-insights-console` 是 Client 插件，只由 `platform-admin` bundle 挂载；可选的 `web-admin` profile 把该 bundle 与用户 Web bundle 一起挂载：

- 按插件管理页模式，在 `main` keyed slot 注册 `platform-insights` 面板，并注册一个 `sidebar.panellist` 条目。未挂载该 bundle 的 profile 都没有它。
- 在七个视图之间路由：概览、报告、错误、需求、提交、设置、审计。列表视图每次读取一页 `limit`/`offset`，报告载荷在抽屉中打开。
- 通过 `ctx.remoteAccess.whenAccess` 注入 `remote.platformInsights`；服务端行缺失或当前 Peer 无权限时，面板显示明确的不可用状态，而不是空数据。
- 复用现有客户端 primitives、本地化字典与主题；没有第二套 SPA 或构建系统。
- 列表绝不渲染原始几何内容。附件与提交文件需要显式下载操作，并写入审计。
- 提交评审是决定加备注；“接受”只记录平台将集成该算法。管理台没有发布动作，服务端也没有写目录的路径。

### Data model

协议包导出这些版本化记录。服务端将它们存进以下表：

| 表 | 关键内容 |
|---|---|
| `outcomes` | event id、匿名 id、领域、工具、算法、操作、结果、原因、错误 name/code/hash、版本、查询哈希、可选的已授权原文 |
| `reports` | report id、outcome id、匿名 id、授权范围、载荷 JSON、cluster id、状态 |
| `attachments` | report id、文件名、sha256、字节数、存储路径 |
| `error_clusters` | cluster id、领域、算法、原因、错误码、目录版本、计数、状态、issue 链接 |
| `demands` | demand id、领域、操作、key 哈希、可选原文、计数、窗口、状态、issue 链接、通知时间 |
| `demand_users` | demand id、匿名 id、日期 — 去重后的身份集合 |
| `submissions` | submission id、匿名 id、领域、算法 id、manifest JSON、license JSON、consent JSON、files JSON、bundle sha256、状态、校验 JSON、评审 JSON |
| `audit_log` | 时间、操作者、动作、对象类型、对象 id、详情 JSON |

`SCHEMA_VERSION` 单调递增。接收时拒绝未知载荷字段，而不是存下来留给以后解释。

### Submission formats

一次提交是一个目录，三种形式之一：

| 形式 | 内容 | 用途 |
|---|---|---|
| `workspace-python` | `manifest.json` + 带 `run(**kwargs)` 的 `algorithm.py` + 可选测试与样例 | 现有 `<workspace>/.iax/algorithms/<dir>` 格式；平台可以采用为工作区算法或 provider |
| `workflow` | 已冻结能力目录：manifest、`workflow.py`、lock、验收证据 | 用户已经跑过并认可的工作流 |
| `native-source` | 源码树、构建说明、许可证与元数据 manifest | 仅供评审；服务端绝不自动构建或运行它 |

校验拒绝绝对路径、`..` 逃逸、离开目录的符号链接、缺失 manifest、缺失许可声明以及超过配置大小的文件。打包前与接收时各执行一次密钥扫描；发现即阻止上传，直到用户移除该文件。manifest 与每个文件都被哈希；`submission.json` 记录授权声明、匿名 id、可选联系方式与确切文件清单。

### Configuration

报告器（`@deepseek-ai/iax-algorithm-insights`）：

```yaml
config:
  endpoint: https://insights.example.com/insights/v1
  enabled: true
  aggregateSignals: false
  maxAttachmentBytes: 52428800
```

服务端（`@deepseek-ai/iax-platform-insights`）：

```yaml
config:
  demandDistinctUsers: 3
  demandWindowDays: 30
  retentionDays: 180
  notification:
    webhookUrl: https://hooks.example.com/...
```

接收 token 来自环境变量，绝不来自 profile 文件。报告器的端点与 token 是部署配置；没有它们的客户端仍然记录本地信号与本地报告，且从不尝试网络调用。

### Plugin topology and registration

```
packages/insights/protocol/           @deepseek-ai/dsh-insights-protocol           library
packages/insights/reporter/           @deepseek-ai/dsh-algorithm-insights          Host plugin
packages/insights/server/             @deepseek-ai/dsh-platform-insights           Host plugin
packages/client/ui-platform-insights/ @deepseek-ai/dsh-client-ui-platform-insights Client plugin
packages/bundle/iax-platform-admin/   @deepseek-ai/iax-platform-admin-workspace    bundle
```

报告器行加入 `packages/bundle/iax/cordis.patch.yml`。管理台 bundle 的 patch 插入服务端与管理台两行。`PROFILE_TEMPLATES['platform-admin']` 选择 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app` 与 `@deepseek-ai/iax-platform-admin-workspace`。这些包登记在 `packages/iax/manifest.json`、bundle 清单与相关测试包清单中。`platform-admin` profile 用 `dsh --profile platform-admin` 启动；不加入默认 web 或 Desktop 模板。另有一个 `web-admin` 模板，选择完整的 `web` bundle 列表加上 `@deepseek-ai/iax-platform-admin-workspace`，用于单后端部署；此时管理台对每个用户可见，管理 token 仍保护其数据。

### Testing

单元测试覆盖分类、脱敏、密钥扫描、授权校验、报告与提交包构建、投递重试、SQLite schema 与聚合、需求阈值与按天去重、接收认证与限制、提交校验与隔离、删除与审计写入。客户端测试覆盖报告器的设置行与工具卡片操作的报告问题选择，以及管理台的路由、分页、报告抽屉与未授权状态。桌面端设置存储、其环境变量映射与报告器的环境投递有单元测试。通过随产品交付的 Web 组合驱动 `/algorithm-report`、并针对临时数据库启动 `platform-admin` 的端到端覆盖仍是仓库后续工作。快照测试在同一次变更中更新模型可见的工具描述、新的 `algorithm_report` schema 以及 TypeScript/Python SDK 的预期输出。

### 落地状态

第一版实现交付 `packages/insights/protocol`、`packages/insights/reporter`、`packages/insights/server`、`packages/client/ui-platform-insights` 与 `packages/bundle/iax-platform-admin`。共享平台 bundle 挂载报告器；`platform-admin` profile 挂载服务端与管理台，可选的 `web-admin` profile 为单后端部署同时挂载用户 web bundle 与管理 bundle。

报告器写入本地 JSONL outbox，并从规范的 `tool/call`/`tool/result` 对解析失败与授权，而不是追加插件记录会话事件；`packages/experimental/` 之外的生产代码不得写插件记录。管理台读取受 token 保护的 HTTP 管理 API，而不是 Typert Remote，因此服务端包不携带生成的 Remote 产物。报告器的设置行编辑 `aggregateSignals`；报告附件与提交文件通过接收路由传输，并通过管理路由下载。限速、可选的 GitHub issue 创建、提交结构校验、随身份删除文件以及管理台的设置/审计视图已实现。报告器的 Client 面注册了工具卡片报告操作：它重新打开仍可回答的报告问题，自身从不上传；管理台在七个视图之间路由，每个列表通过 `limit`/`offset` 分页，并在抽屉中打开报告载荷。桌面端的“应用”菜单提供 **共享洞察主机…**，把 endpoint 与只写 token 存在 Harness profile 之外，并以 `IAX_INSIGHTS_*` 注入其 Host。

## Alternatives considered

**只复用会话遥测的 `FEEDBACK_ONLY` 作为传输。** 它已有授权、脱敏、身份与重试。它也会释放完整会话前缀，无法表达逐事件最小报告，没有需求聚合或提交评审，也不给运营者管理台。独立服务端插件让每种授权范围彼此分离，并存储结构化记录。

**构建独立管理台 SPA 及其自有服务端与构建。** 它能干净地隔离运营面。代价是第二套 UI 栈、第二套认证、第二套部署，以及重复的主题与本地化工作，还违反一切皆插件的启动规则。admin-only profile 中的 Client 插件复用 harness 壳层、认证与 primitives，同时仍然不出现在用户 profile 中。

**把服务端与管理台放进同一个包行。** 一个包文件更少。它也让仅接收的部署携带浏览器 bundle，并把管理台的发布与服务端耦合。分离的 Host 与 Client 插件可以独立组合；bundle 为运营者把它们放在一起。

**在客户端聚合需求。** 客户端只能看到一个 harness home。“多人”规则无法在那里计算，尝试计算的客户端要么把单个用户的重试算多，要么漏掉其他安装。聚合属于服务端插件。

**分类器判定后自动上传失败。** 它能产生更多数据。它也会在没有用户决定的情况下发送错误文本甚至文件引用，违反平台自己的保密边界。模型发问，宿主校验回答。

**让模型在 `ask_user_question` 之后直接上传，不增加后续工具。** 宿主只能把用户回答看作一条用户消息；自由文本不是可靠的授权记录，被提示注入的模型可以伪造。专用工具解析最后一次失败并核对已记录回答，使上传路径只有一个可验证入口。

**报告存成 JSON 文件，跳过 SQLite。** 文件易于查看。聚类、不同用户计数、阈值与评审状态需要查询与事务；SQLite 已是仓库的嵌入式存储。Outbox 仍然是 JSON 文件。

**用 multipart 上传报告与提交。** 它只需一个请求。它也需要 multipart 解析器，并让部分重试变得别扭。元数据请求加按 SHA-256 的逐文件 `PUT` 是幂等、可续传且无依赖的。

**自动发布已接受的提交。** 管理台可以在评审通过时翻转目录行。用户代码不可信，许可也是人的判断。服务端在沙箱中校验并记录接受决定；把算法集成进领域包仍然是一次经过评审的仓库变更。

## Acceptance criteria

- `iaa_algorithm_run`、`iac_algorithm_run` 或 `iam_algorithm_run` 失败时产生一条 `algorithm/outcome` 事件与一次问题提示；没有匹配的已记录回答，任何报告都不离开机器。
- `algorithm_report` 把脱敏报告写入 `.iax/insights/outbox/reports/`；配置了端点且范围为上传时到达服务端，重复 `report_id` 只接受一次。
- 零结果检索与未知 id 各产生一个缺口信号。开启聚合信号后，三十天内三个不同匿名用户创建一个 open 需求并发送一次通知；两个用户不创建。
- `/algorithm-submit` 预览确切文件，并拒绝逃逸路径、缺失许可声明或密钥发现；服务端存储提交包，在服务端进程之外校验，管理台可以评审。
- `platform-admin` profile 显示概览、报告、错误、需求、提交、设置与审计；默认 web 与 Desktop profile 都不显示，而可选的 `web-admin` profile 在用户 Web UI 旁显示它们。删除匿名 id 会移除其行与文件，并保持聚合计数正确。
- 协议、报告器、服务端、管理台、bundle 与 profile 包都能构建、类型检查、lint，并通过单元、客户端与端到端测试；工具描述快照与 SDK 预期输出同步更新。
- 完整能力通过 `dsh --profile platform-admin` 启动，且不存在新的 `apps/` 入口或独立服务端可执行文件。

## Risks

- 授权摩擦会抑制数据。问题只对真正的失败出现，提供仅本地选项，且从不阻止重试算法。
- 模型可能忽略描述。宿主工具在没有已记录回答时仍会拒绝；失败变成可见的工具错误，而不是静默上传。
- 用户选择的附件仍可能包含机密几何或凭据。预览、哈希清单、密钥扫描与逐文件选择降低风险，但不能消除；平台必须把提交当作不可信且受访问控制的数据。
- 聚合信号设置按 harness home 生效，一个人可能有多个 home。不同用户计数是近似值，不能用作计费或合同指标。
- 后端是新的网络监听器与运营面。只写 token 限制损害，但部署必须使用 HTTPS、限制网络访问、轮换 token，并让管理 profile 不落到用户机器上。
- SQLite 的单写者限制接收吞吐。预期量很低；超出时应换存储，而不是加大队列。
- 按哈希规范化需求会漏掉同义词与拼写错误。显式请求命令与可选原文是平台唯一能按语义聚类的内容；自动信号仍按精确 key。
- 提交评审是人的流程。管理台缩短流程，但不能验证作者身份、专利权或领域适用性；这些仍是明确的评审步骤。
