---
description: "用于建筑模型查询、编辑、算量与交付的 Harness 工具。"
kind: "package-group"
---

# IAA 插件

[English](README.md) | 中文

## 概述

可在 Harness 配置中启用建筑模型查询、算量、属性集、分类、IFC 导出及 `.iaa`/`.iaah` 三维预览。机器可读的包清单见 [manifest.json](manifest.json)。算法桥接在相同的原生操作定义之上提供检索、描述与运行。

## 目录

- [软件包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

<a id="packages"></a>
## 软件包

| 软件包 | 用途 |
| --- | --- |
| [建筑工具](architecture/README.zh.md) | 通过 `IaaProjectTool` 调用原生建筑模型操作。 |
| [算法桥接](algorithm-bridge/README.md) | 在建筑包的定义之上提供 `iaa_algorithm_search`、`iaa_algorithm_describe`、`iaa_algorithm_run` 与 `iaa_algorithm_handle`。 |
| `视图` | `.iaa`/`.iaah` 建筑三维预览；向共享的 `iax-views` 宿主注册领域。 |

<a id="related-documentation"></a>
## 相关文档

- [Harness 工具](../../../docs/subsystems/tools.zh.md) 说明工具的注册和执行。
- [土木插件](../iac/README.zh.md) 是同级领域：`iac_*` 工具与 `.iac`/`.iach` 视图。
- [共享视图](../README.zh.md) 承载各领域的视图描述。

<a id="dev-note"></a>
## 开发备注

无。
