---
kind: upgrade-guide
description: "IAX 几何任务通过专用补丁启用模型限制。"
---

# IAX 模型数据保护

[English](guide.md) | 中文

## 变更

普通 IAX 会话使用常规智能体预设、工具和模型上下文机制。视图操作默认在本地记录，主动学习时才发送精简证据。几何任务的模型数据保护由专用配置补丁提供，启用后会限制模型工具和请求大小，并需要新建会话。

## 迁移

1. 重启普通 IAX 应用，打开已有会话继续日常工作。此前手动加入的模型限制配置应放在专用几何 profile 中。
2. 应用[模型数据保护补丁](../../../../packages/bundle/iax/model-protection.patch.yml)，开启新会话进行受保护的模型辅助几何操作。参见 [IAX 组合包指南](../../../../packages/bundle/iax/README.zh.md#use-model-data-protection-for-geometry)。
3. 将输入放在工作区并准备[本地任务清单](../../../../packages/iax/iam/algorithm-bridge/README.md#local-geometry-jobs)。输入 `/iax-geometry mesh-check` 或 `/iax-geometry contour-reconstruction` 直接运行，无需调用模型。检查 `.iax/geometry-results/` 下生成的 `report.json`。
4. 选择**学习近期操作**从视图学习。在工作区草稿中查看完整证据。
