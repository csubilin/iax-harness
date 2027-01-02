---
description: "算法洞察报告器的通用设置行与工具卡片报告操作。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-algorithm-insights

[English](README.md) | 中文

## 概述

该包贡献一行 **设置 → 通用 → 数据** 与一个工具卡片操作。开关通过 `configForms` 编辑报告器的 `aggregateSignals` Host 配置字段；开启后报告器可以上传无内容的缺口与失败计数。端点、token 与附件上限仍是部署配置。

操作为“报告此问题”，在失败的 `iaa_algorithm_run`、`iac_algorithm_run` 或 `iam_algorithm_run` 结果下方显示，前提是报告器的问题仍可回答。它通过 `userQuestionPanels` 重新打开该 `ask_user_question` 面板；自身从不上传。问题本身就是授权记录，因此该操作只是回到它的入口，不是第二条上传路径。

## 目录

- [使用本包](#use-this-package)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

通过 `@deepseek-ai/iax-platform-workspace` 与 `@deepseek-ai/dsh-algorithm-insights` 一起挂载该包。报告器的 Host 表单被服务时，该行出现。表单就绪且可写之前开关保持禁用。Host 表单命名空间是 `iax-algorithm-insights` 行 id，编辑字段是 `aggregateSignals`。

### 启动并查看操作

该操作随面向用户的 `web` profile 通过共享 IAX 平台 bundle 一起提供。这些包是工作区私有的，因此从源码检出处启动：

```sh
pnpm install
pnpm run build
pnpm dsh web
```

命令会打印并打开 Web UI（默认 `http://127.0.0.1:3080`）；传入 `--no-open` 只打印 URL。当失败的 `iaa_algorithm_run`、`iac_algorithm_run` 或 `iam_algorithm_run` 结果存在，且模型的报告问题仍可回答时，操作会显示在卡片下方。先用问题面板自己的关闭按钮收起面板，再点击失败卡片下的“报告此问题”即可重新打开。该操作从不上传；答案仍经过 `algorithm_report`。

### 向运营服务端发送数据

Web UI 在本地运行；平台所有者的 `platform-admin` 服务端是另一个部署。用运营服务的接收基地址、启用标志与共享只写 token 启动用户进程；报告器读取这些环境变量覆盖值，因此不需要编辑 profile：

```sh
IAX_INSIGHTS_ENDPOINT=https://insights.example.com/insights/v1 \
IAX_INSIGHTS_ENABLED=true IAX_INSIGHTS_AGGREGATE=false \
IAX_INSIGHTS_INGEST_TOKEN=... pnpm dsh web
```

显式发送（`/algorithm-request ... --send`、`/algorithm-report --upload`、`/algorithm-submit ... --send`）在关闭 `aggregateSignals` 时也会工作；设置开关额外开启自动的无内容结果事件。没有 endpoint 时，所有内容都留在本地 outbox。接收侧见 [`platform-admin` bundle](../../bundle/iax-platform-admin/README.zh.md)。

桌面端组合相同的 `web` bundle 加自己的私有 host 行，其 profile 位于 `$DSH_HOME/profiles/desktop`。因此用当前源码构建的桌面端（`pnpm dev:desktop`，或 `pnpm package:iax` 生成的安装包）也包含报告器与该操作；旧的安装包不含这些行。桌面端构建提供 **应用 → 共享洞察主机…**：在其中填写接收基地址与 token，启用共享并重启应用即可。配置保存在 Electron userData 下并传给 Host，不需要编辑 profile 或设置环境变量。没有该菜单的纯源码 Web 组合仍可在环境中设置同一组 `IAX_INSIGHTS_*` 值。`platform-admin` 管理台是独立的运营部署，不是桌面端功能。

若采用单后端部署，可启动 `web-admin` profile（用户 web bundle 加运营 bundle），而不是拆分成两套。一次性写入 `<DSH_HOME>/platform-insights/deployment.json` 的 endpoint 与 token 后，该进程中的服务端会把它们提供给报告器，因此启动时不需要 `IAX_INSIGHTS_*` 变量。该文件、profile 与管理 token 注意事项见 [`platform-admin` bundle](../../bundle/iax-platform-admin/README.zh.md)。

<a id="dev-note"></a>
## 开发备注

该行使用 `ctx.configForms.whileServed([...])`，因此不会针对 Host 尚未挂载的表单注册。写入失败时，已接受的值保持可见；没有乐观状态，也没有 toast。

<a id="model-experience"></a>
## 模型体验

间接影响：工具卡片操作可以重新打开报告器的问题，由报告器负责模型可见行为。

#### KV 缓存影响

该操作不添加模型请求前缀；报告器负责其问题和上下文。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **只暴露聚合信号。** 逐报告授权仍留在 `ask_user_question` 流程中。
- **没有保存/失败提示。** 写入被拒绝时只保留之前的开关值。
- **没有端点或 token 设置。** 它们是部署配置，不是用户偏好。
- **操作依赖可见的待回答问题。** 它读取 `userQuestions` 投影与会话中优先级最高的待处理交互；面板已被隐藏的阻塞式问题只能从它自己的工具行重新打开。
