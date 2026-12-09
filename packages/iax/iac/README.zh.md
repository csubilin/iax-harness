---
description: "用于土木工程查询、计算和交付的 Harness 工具。"
kind: "package-group"
---

# IAC 插件

[English](README.md) | 中文

## 概述

可在 Harness 配置中启用土木路线和工程查询、测点验收、土方计算、出图及 IFC 导出。随产品交付的 `web` profile 通过 [`@deepseek-ai/iac-civil-workspace`](../../bundle/iac/README.zh.md) 组合包安装该工具面；机器可读的包清单见 [manifest.json](manifest.json)。算法桥接在相同的原生操作定义之上提供检索、描述与运行。

## 目录

- [软件包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

<a id="packages"></a>
## 软件包

| 软件包 | 用途 |
| --- | --- |
| [路线与工程工具](alignment/README.zh.md) | 调用原生路线和工程操作。 |
| [算法桥接](algorithm-bridge/README.md) | 在路线包的定义之上提供 `iac_algorithm_search`、`iac_algorithm_describe`、`iac_algorithm_run` 与 `iac_algorithm_handle`。 |
| `视图` | `.iac`/`.iach` 土木三维预览；向共享的 `iax-views` 宿主注册领域。 |

<a id="related-documentation"></a>
## 相关文档

- [Harness 工具](../../../docs/subsystems/tools.zh.md) 说明工具的注册和执行。
- [矿山插件](../iam/README.md) 是同级领域：`iam_*` 工具与 `.iam`/`.iamh` 视图。
- [共享视图](../README.zh.md) 同时承载两个领域，并负责 `.iaxp` 二维预览。

<a id="dev-note"></a>
## 开发备注

无。
