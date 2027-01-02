---
kind: upgrade-guide
description: "IAX 智能体读取土木和建筑原始工程数据时会收到 IAX_MODEL_DATA_BLOCKED。"
---

# 将土木和建筑原始工程数据留在本地

[English](guide.md) | 中文

## 变更

IAX 智能体原先可以读取完整建筑工程、可编辑的土木路线与走廊定义，以及土木 TIN 数据行。现在智能体发起这些读取会收到 `IAX_MODEL_DATA_BLOCKED`，相应的算法目录 ID 和工程句柄的 `document` 操作也受此限制。本地宿主调用方仍可使用这些读取接口。

## 迁移

1. 使用 `iaa_get_project` 算量的智能体和工作流可改用 `iaa_measure` 或 `iaa_takeoff`。如需基于工程快照进行分析，使用工程句柄的 `open` 操作。
2. 将对 `iac_read_project_alignment`、`iac_read_project_corridor` 和 `iac_read_tin_page` 的调用改为任务所需的查询。用 `iac_list_project_resources` 获取 ID，用 `iac_inspect_corridor` 获取走廊信息，用 `iac_inspect_store`、`iac_terrain_sample` 或 `iac_tin_earthwork` 获取 TIN 统计、指定点高程或挖填方量。
3. 在新会话中确认替换后的工具能返回所需事实，且返回内容不含源几何。
