---
kind: upgrade-guide
description: "IAX 算法结果、工作流列表和软件包清单分别使用各自的来源分类字段。"
---

# IAX 来源分类字段

[English](guide.md) | 中文

## 变更

IAM 桥接和 IAX 软件包清单过去共用一个来源分类字段。算法搜索和执行响应、工作流列表及软件包清单现在各有自己的来源字段。`builtin` 仍表示随产品发布的条目，`workspace` 仍表示在当前工作区发现的条目。

## 迁移

1. 将算法搜索和执行结果的调用方改为读取 `algorithm_source`。
2. 将工作流列表的调用方改为从工作流条目及 `workflow_roots` 的每一项读取 `workflow_source`。该字段由桥接提供，提交固化的清单应省略它。
3. 将 IAX 软件包清单的调用方改为从 `packages/iax/manifest.json` 和各领域清单的条目读取 `package_source`。
4. 对支持两种来源的工具，分别使用一个内置条目和一个工作区条目验证更新后的调用方。
