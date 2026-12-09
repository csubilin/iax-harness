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
- [已知限制与延期工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

通过 `@deepseek-ai/iax-platform-workspace` 与 `@deepseek-ai/dsh-algorithm-insights` 一起挂载该包。报告器的 Host 表单被服务时，该行出现。表单就绪且可写之前开关保持禁用。Host 表单命名空间是 `iax-algorithm-insights` 行 id，编辑字段是 `aggregateSignals`。

## 开发备注

该行使用 `ctx.configForms.whileServed([...])`，因此不会针对 Host 尚未挂载的表单注册。写入失败时，已接受的值保持可见；没有乐观状态，也没有 toast。

## 已知限制与延期工作

- **只暴露聚合信号。** 逐报告授权仍留在 `ask_user_question` 流程中。
- **没有保存/失败提示。** 写入被拒绝时只保留之前的开关值。
- **没有端点或 token 设置。** 它们是部署配置，不是用户偏好。
- **操作依赖可见的待回答问题。** 它读取 `userQuestions` 投影与会话中优先级最高的待处理交互；面板已被隐藏的阻塞式问题只能从它自己的工具行重新打开。
