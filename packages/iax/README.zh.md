---
description: "IAX 共享插件：视图宿主、侧栏品牌、能力工坊、发布器、功能库，以及各领域桥接共用的目录库。"
kind: "package-group"
---

# IAX 共享插件

[English](README.md) | 中文

## 概述

IAX 总目录。平台级共享包直接放在 `iax/` 下；三个领域组分别位于 `iax/iam/`（矿山与图件工具、视图、算法桥接与仓库）、`iax/iac/`（土木工具、算法桥接与视图）和 `iax/iaa/`（建筑工具、算法桥接与视图）。共享 `views` 包负责路由表、事件存储、面向模型的视图工具、原生桥接和 `.iaxp` 二维窗格；各领域包只提供一个描述符，并只 vendor 自己的 wasm 页面。`brand`、`capability-forge`、`app-publisher` 与 `frozen-functions` 服务所有领域，`algorithm-catalog` 是土木与建筑桥接用来暴露各自 Python 算法包目录的共享库。

## 目录

- [软件包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

<a id="packages"></a>
## 软件包

| 软件包 | 用途 |
| --- | --- |
| [视图](views/README.md) | 共享视图宿主、`.iaxp` 二维预览，以及领域注册服务。 |
| [品牌](brand/README.md) | 平台在侧栏单占位品牌槽中的图标与名称。 |
| [能力工坊](capability-forge/README.md) | 面向工作流能力的候选发现、脚手架、资料提炼、校验、能力封装与审计。 |
| [发布器](app-publisher/README.md) | 把选中的已发布功能连同对应领域原生程序发布成一个可移植桌面应用，并提供侧栏发布应用对话框的路由。 |
| [功能](frozen-functions/README.zh.md) | 把能力包发布为公有或工作区私有的 Harness 功能，支持离线罗列与运行，显示在会话对话框上方，并打开发布应用对话框。 |
| [算法目录](algorithm-catalog/README.md) | 按领域的 Python 算法包提供检索、描述与运行工具。 |

<a id="related-documentation"></a>
## 相关文档

- [矿山组合包](../bundle/iam/README.zh.md)提供 `.iam`/`.iamh` 支持。
- [土木组合包](../bundle/iac/README.zh.md)提供 `.iac`/`.iach` 支持。
- [建筑组合包](../bundle/iaa/README.zh.md)提供 `.iaa`/`.iaah` 支持。
- [共享平台组合包](../bundle/iax/README.zh.md) 在任一领域旁边一次性安装 `brand`、`capability-forge`、`app-publisher` 与 `frozen-functions`。

<a id="dev-note"></a>
## 开发备注

共享二维领域从 `views` 的 row 读取 `nativeBinDir`/`fontsDir`；Mining、Civil 与 Architecture 包读各自的 row。profile 可以分别配置每个视图 row，也可以一次性设置 `IAM_NATIVE_DIR`/`IAM_FONTS_DIR`。

`algorithm-catalog` 同样没有 row：土木与建筑桥接包依赖它并传入解释器、包目录与 schema 关联，因此目录库既不复制 schema，也不新增注册点。
