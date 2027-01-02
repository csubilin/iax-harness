---
description: "算法洞察报告器、服务端与管理台共用的版本化线上与存储记录：结果、报告、需求、提交、授权标签与工具族判定。"
kind: "package-reference"
---

# @deepseek-ai/dsh-insights-protocol

[English](README.md) | 中文

## 概述

协议包持有报告器、服务端与管理台共同遵守的记录词汇：`AlgorithmOutcomeEvent`、`AlgorithmReport`、`AlgorithmDemand`、`AlgorithmSubmission`、固定的授权标签，以及区分 run、search 与 describe 的工具名判定。它没有 Cordis 生命周期，不注册任何东西，也不做 I/O。

## 目录

- [使用本包](#use-this-package)
- [开发备注](#dev-note)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

从 `@deepseek-ai/dsh-insights-protocol` 导入类型与常量。`INSIGHTS_SCHEMA_VERSION` 是线上代次；每条记录都携带它。`algorithmDomain()` 把工具名映射为 `iam`、`iac` 或 `iaa`，`isAlgorithmRunTool()`、`isAlgorithmSearchTool()` 与 `isAlgorithmDescribeTool()` 决定结果如何分类。`normalizeDemandKey()` 转小写、排序单词并连接，使重复请求只有一个 key。`labelMatchesScope()` 识别模型通过 `ask_user_question` 提供的英文与中文授权标签。

该包没有依赖，因此宿主插件与管理台都可以导入它，而不必引入运行时服务。

<a id="dev-note"></a>
## 开发备注

该包是库而不是插件，因为它没有生命周期、配置或路由。`algorithm-catalog` 库遵循同一条规则。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **目前只有 schema 1。** 后续字段变更需要升版本并迁移；读取方会拒绝未知的 `schema_version`。
- **没有运行时校验器。** 服务端只校验自己的入站记录；这里的类型会被擦除。
- **标签匹配基于关键词。** 模型若把标签改写到列出的中英文关键词之外，不会被识别为授权。
- **需求 key 在规范化后仍是精确值。** 同义词与拼写错误会产生不同的 key；只有显式请求命令携带语义文本。
