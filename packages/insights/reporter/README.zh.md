---
description: "用户侧算法洞察插件：分类失败的算法调用、保留本地 outbox、要求已记录的 ask_user_question 回答，并提供报告、需求与提交命令。"
kind: "package-reference"
---

# @deepseek-ai/dsh-algorithm-insights

[English](README.md) | 中文

## 概述

报告器观察 `tools/result`，不解析渲染文本就分类算法结果，并为每个工作区写入一个 JSONL outbox。输入错误与未知 id 永远不会被当成失败上报。面向模型的 `algorithm_report` 工具只有在会话中存在与请求范围匹配的用户回答时才构建脱敏报告。三个用户命令覆盖不需要模型参与的情况：保存或上传报告、记录显式算法需求、打包用户自己写的算法目录。

## 目录

- [使用本包](#use-this-package)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

在带工具的 profile 中挂载该插件。部署在行配置中设置 `endpoint` 与 `enabled`；只写 token 在发送时从 `IAX_INSIGHTS_INGEST_TOKEN` 读取，绝不会写进 profile。`aggregateSignals: true` 开启无内容事件队列；不开启时事件只留在本地。`maxAttachmentBytes` 限制单次报告里用户选择的文件。

接收侧是 `platform-admin` profile 的洞察服务端；服务端启动、共享接收 token 与读取已存需求的管理台见 [`platform-admin` bundle](../../bundle/iax-platform-admin/README.zh.md)。

外壳也可通过 `IAX_INSIGHTS_ENDPOINT`、`IAX_INSIGHTS_ENABLED`、`IAX_INSIGHTS_INGEST_TOKEN` 与 `IAX_INSIGHTS_AGGREGATE` 提供部署配置；它们覆盖行配置，因此无需编辑 profile。报告器与洞察服务端在同一进程时（`web-admin` profile），由服务端从 `<DSH_HOME>/platform-insights/deployment.json` 填充这些变量，报告器在发送时读取。桌面端的 **应用 → 共享洞察主机…** 表单使用同一组变量。

会话有工作区时，outbox 位于 `<workspace>/.iax/insights/outbox/`；否则位于 `<DSH_HOME>/algorithm-insights/`。报告是 JSON 文件；事件每行一个 JSON 对象；提交目录包含复制的文件与 `submission.json`。

将该行与 `@deepseek-ai/dsh-client-ui-algorithm-insights` 配对，可获得“设置 → 通用 → 数据”行与工具卡片上的“报告此问题”操作。这两个包是工作区私有的；随产品交付的 `web` profile 通过共享 IAX 平台 bundle 获得它们，因此从源码检出处执行 `pnpm install && pnpm run build`，再运行 `pnpm dsh web`。

命令：

| 命令 | 效果 |
|---|---|
| `/algorithm-report` | 为最后一次失败保存本地报告；`--upload` 发送最小范围；`--attach <path>` 增加一个文件 |
| `/algorithm-request <text>` | 保存需求；`--send` 上传；`--domain iam\|iac\|iaa` 选择领域 |
| `/algorithm-submit <dir>` | 预览文件；`--confirm` 打包；`--send` 上传清单 |

<a id="dev-note"></a>
## 开发备注

工具通过 `Session.readEvents()` 解析最后一次失败与授权回答，不维护插件私有缓存。这保留单一事实源，也避开已弃用的同步读取器。`tools/result` 只是观察者，那里的失败不会让算法调用失败。

<a id="model-experience"></a>
## 模型体验

### 算法报告工具

#### 模型看到什么

`algorithm_report`，以及追加到三个领域 run 工具描述后的失败报告段落。描述要求先调用 `ask_user_question` 并列出四个范围；没有匹配的已记录回答时工具会拒绝。

#### Token 影响

工具 schema、其描述与 run 工具段落会给请求前缀增加固定数量的 token。工具结果是只携带报告 id 与路径的短 JSON 对象，绝不返回报告正文。

#### KV Cache 影响

工具定义与描述稳定，因此前缀仍可缓存。报告调用及其结果只增长会话尾部。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **工具卡片操作位于 Client 包。** `@deepseek-ai/dsh-client-ui-algorithm-insights` 渲染设置行与“报告此问题”操作；本 Host 包持有工具、命令与 outbox。
- **每条记录的上传是整体成功或整体失败。** 报告或提交清单先发送；某个文件失败会让整条记录留在 outbox 中等待重试。
- **聚合信号关闭时本地事件会累积。** JSONL 文件目前没有轮转。
- **没有插件记录会话事件。** 该插件不追加 `algorithm/outcome` 事件，因为 `packages/experimental/` 之外的生产代码不得写插件记录；工具改为扫描规范的 `tool/call` 与 `tool/result` 对。
- **授权匹配基于关键词。** 中英文关键词之外的改写标签不会被识别。
- **本地路径以绝对路径上报。** 运营者会在工具结果中看到用户的 outbox 位置。
