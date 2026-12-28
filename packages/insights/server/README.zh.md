---
description: "平台洞察 Host 插件：认证接收路由、SQLite 存储、错误簇、不同用户需求聚合、提交记录、webhook 通知与管理 JSON API。"
kind: "package-reference"
---

# @deepseek-ai/dsh-platform-insights

[English](README.md) | 中文

## 概述

服务端插件持有算法洞察的接收侧。它在 `ctx.webServer` 上注册 `/insights/v1/` 路由，把结果、报告、需求与提交存进 SQLite，每次写入后聚合错误簇与按用户计数的需求，并为管理台提供受 token 保护的 JSON API。它由 `platform-admin` bundle 挂载：专门的 `platform-admin` profile 单独运行它，可选的 `web-admin` profile 在用户 Web bundle 旁运行它。它需要 web server。

## 目录

- [使用本包](#use-this-package)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

行配置包括 `database`、`filesDir`、`demandDistinctUsers`、`demandWindowDays`、`retentionDays`、`maxFileBytes`、`maxSubmissionBytes`、`ingestRequestsPerMinute`、`adminRequestsPerMinute`、`notificationWebhook`，以及可选的 `githubOwner`/`githubRepo`/`githubTokenEnv`/`githubLabels`。接收 token 来自 `IAX_INSIGHTS_INGEST_TOKEN`；管理 token 来自 `IAX_INSIGHTS_ADMIN_TOKEN`。变量为空时两条路由都失败关闭。启动时服务端还会读取 `<DSH_HOME>/platform-insights/deployment.json`：文件中的报告器 endpoint、启用标志、聚合偏好、接收 token 与管理 token 只在对应环境变量未设置时填充。这样共享的 `web-admin` 进程无需导出任何 `IAX_INSIGHTS_*` 变量。

接收路由：

| 路由 | 请求体 |
|---|---|
| `POST /insights/v1/events` | `{ events: AlgorithmOutcomeEvent[] }` |
| `POST /insights/v1/reports` | `{ report: AlgorithmReport }` |
| `POST /insights/v1/demands` | `{ demand: AlgorithmDemand }` |
| `POST /insights/v1/submissions` | `{ submission: AlgorithmSubmission }` |
| `PUT /insights/v1/reports/files?id=&sha256=&name=` | 原始附件字节 |
| `PUT /insights/v1/submissions/files?id=&path=&sha256=` | 原始提交文件字节 |
| `GET /insights/v1/health` | 无需认证 |

管理路由，均携带管理 token：

| 路由 | 效果 |
|---|---|
| `GET /insights/v1/admin/overview` | 各表计数 |
| `GET /insights/v1/admin/reports?limit=&offset=` | 一页报告及载荷 |
| `GET /insights/v1/admin/errors?limit=&offset=` | 一页错误簇 |
| `GET /insights/v1/admin/demands?limit=&offset=` | 按不同用户排序的一页需求 |
| `GET /insights/v1/admin/submissions?limit=&offset=` | 一页提交 |
| `GET /insights/v1/admin/audit?limit=&offset=` | 一页管理动作 |
| `GET /insights/v1/admin/settings` | 生效的阈值、限制与通知开关 |
| `GET /insights/v1/admin/files?kind=&id=&sha256=&path=` | 已存储的报告附件或提交文件 |
| `POST /insights/v1/admin/demand-update?id=` | 把 `{status}` 设为 `open`、`planned`、`done` 或 `wontfix` |
| `POST /insights/v1/admin/submission-review?id=` | 把 `{status}` 设为 `accepted`、`rejected` 或 `needs-review` |
| `POST /insights/v1/admin/delete` | 删除一个 `{anonymous_id}` |

五个列表路由接受 `limit`（默认 50，最大 200）与 `offset`，返回 `{ total, <列表> }`；非法窗口返回 `400`。需求在窗口内不同匿名用户数达到 `demandDistinctUsers` 时转为 open；每个新 open 需求与每个新错误簇各尝试一次 webhook 通知，并在配置后尝试创建一个 GitHub issue。报告与提交载荷在存储前做结构校验：必填字段、安全的相对文件路径、SHA-256、字节数与总大小。用户代码永不执行。`delete` 删除该身份的行与文件目录，并重算两个不同用户计数。

每个接收与管理请求都计入按共享 token 键控的进程内一分钟窗口；超过配置上限的请求返回 `429`。

<a id="dev-note"></a>
## 开发备注

`apply` 通过 `ctx.effect` 持有数据库、每条路由与两个定时器，因此销毁该行会关闭监听与数据库。`ingestEvent` 与服务接口为测试导出；生产调用只经过路由。

<a id="model-experience"></a>
## 模型体验

无，因为服务端接收和提供洞察记录，而不提供模型输入。

#### KV 缓存影响

服务端不改变模型请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **文件只存储，不预览。** 报告附件与提交文件写入 `filesDir` 并逐个提供；没有预览、批量归档或病毒扫描。
- **SQLite 只有一个写者。** 同步驱动会在每次写入时阻塞事件循环；预期接收量很低。
- **没有 Typert Remote。** 管理台使用受 token 保护的 HTTP 管理 API，因此服务端不发布 Cordis 服务。
- **通知是尽力而为。** webhook 与可选的 GitHub issue 各尝试一次；除需求的 `notified_at` 外没有重试、回执或 issue 去重。
- **保留期删除原始结果、报告及其附件目录。** 聚合行与提交文件会保留，删除定时器每天运行一次。
- **限速是进程内固定窗口。** 它按共享 token 键控，不按用户，也不跨副本共享。
