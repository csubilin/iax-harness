---
kind: upgrade-guide
description: "IAX 几何补丁仅向模型开放已准备的任务和当前会话中的图纸。"
---

# IAX 模型数据保护

[English](guide.md) | 中文

## 变更

IAX 几何补丁允许模型运行已准备的本地任务，并分页统计图元。受保护会话的模型不再执行通用算法、Python 程序、工作流或按文件描述的工具。补丁关闭反馈和会话日志上传。普通 IAX 会话向模型提供的算法和工作流摘要只保留指定计数。按文件描述时，路径必须位于会话工作区内。

## 迁移

1. 重启普通 IAX 应用，打开已有会话继续日常工作。此前手动加入的模型限制配置应放在专用几何 profile 中。
2. 应用[模型数据保护补丁](../../../../packages/bundle/iax/model-protection.patch.yml)并开启新会话。在本地视图打开图纸，让模型概述图纸或选区，确认结果包含图元类别统计。参见 [IAX 组合包指南](../../../../packages/bundle/iax/README.zh.md#use-model-data-protection-for-geometry)。
3. 将输入放在工作区并准备[本地任务清单](../../../../packages/iax/iam/algorithm-bridge/README.md#local-geometry-jobs)。输入 `/iax-geometry mesh-check` 或 `/iax-geometry contour-reconstruction` 直接运行，无需调用模型。检查 `.iax/geometry-results/` 下生成的 `report.json`。
4. 选择**学习近期操作**从视图学习。在工作区草稿中查看完整证据。
