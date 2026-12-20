---
description: "IAX 共享插件：视图宿主、侧栏品牌、能力工坊、发布器、固化功能库，以及各领域桥接共用的目录库。"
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
| `视图` | 共享视图宿主、`.iaxp` 二维预览，以及领域注册服务。 |
| `品牌` | 平台在侧栏单占位品牌槽中的图标与名称。 |
| `能力工坊` | 面向工作流能力的候选发现、脚手架、资料提炼、校验、冻结与审计。 |
| `发布器` | 把选中的已发布固化功能连同对应领域原生程序复制成一个可移植应用，并提供侧栏发布桌面APP对话框的路由。 |
| `固化功能` | 把冻结流程发布为公有或工作区私有的 Harness 固化功能，支持离线罗列与运行，显示在会话对话框上方，并打开发布桌面APP对话框。 |
| `算法目录` | 库：按领域的 Python 算法包提供检索、描述与运行工具；不注册任何 row。 |
| [`IAM`](iam/README.md) | 矿山与图件领域组。 |
| [`IAC`](iac/README.zh.md) | 土木领域组。 |
| [`IAA`](iaa/README.zh.md) | 建筑领域组。 |

<a id="related-documentation"></a>
## 相关文档

- [矿山插件](iam/README.md) 贡献 `.iam`/`.iamh` 领域。
- [土木插件](iac/README.zh.md) 贡献 `.iac`/`.iach` 领域。
- [建筑插件](iaa/README.zh.md) 贡献 `.iaa`/`.iaah` 领域。
- [共享平台组合包](../bundle/iax/README.zh.md) 在任一领域旁边一次性安装 `brand`、`capability-forge`、`app-publisher` 与 `frozen-functions`。

<a id="dev-note"></a>
## 开发备注

共享 `views` 包没有自己的 README，因为它不是叶子插件：它的契约是两个注册服务（`iaxViewHost` 与 `iaxViewClient`）以及 `host/domains.ts`、`client/domains.ts` 中的描述符结构。

共享二维领域从 `views` 的 row 读取 `nativeBinDir`/`fontsDir`；Mining、Civil 与 Architecture 包读各自的 row。profile 可以分别配置每个视图 row，也可以一次性设置 `IAM_NATIVE_DIR`/`IAM_FONTS_DIR`。

`algorithm-catalog` 同样没有 row：土木与建筑桥接包依赖它并传入解释器、包目录与 schema 关联，因此目录库既不复制 schema，也不新增注册点。
