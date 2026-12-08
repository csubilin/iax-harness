---
description: "IAX 共享视图：二维图件窗格，以及 Mining 与 Civil 领域包注册所用的视图宿主。"
kind: "package-group"
---

# IAX 共享视图

[English](README.md) | 中文

## 概述

IAX 总目录。共享包直接放在 `iax/` 下；三个领域组分别位于 `iax/iam/`（矿山与图件工具、视图、桥接、能力锻造、发布、仓库）、`iax/iac/`（土木工具与预览）和 `iax/iaa/`（建筑工具与预览）。共享 `views` 包负责路由表、事件存储、面向模型的视图工具、原生桥接和 `.iaxp` 二维窗格；各领域包只提供一个描述符，并只 vendor 自己的 wasm 页面。

## 目录

- [软件包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

<a id="packages"></a>
## 软件包

| 软件包 | 用途 |
| --- | --- |
| `视图` | 共享视图宿主、`.iaxp` 二维预览，以及领域注册服务。 |
| [`IAM`](iam/README.md) | 矿山与图件领域组。 |
| [`IAC`](iac/README.zh.md) | 土木领域组。 |
| [`IAA`](iaa/README.zh.md) | 建筑领域组。 |

<a id="related-documentation"></a>
## 相关文档

- [矿山插件](iam/README.md) 贡献 `.iam`/`.iamh` 领域。
- [土木插件](iac/README.zh.md) 贡献 `.iac`/`.iach` 领域。
- [建筑插件](iaa/README.zh.md) 贡献 `.iaa`/`.iaah` 领域。

<a id="dev-note"></a>
## 开发备注

本包没有自己的 README，因为它不是叶子插件：它的契约是两个注册服务（`iaxViewHost` 与 `iaxViewClient`）以及 `host/domains.ts`、`client/domains.ts` 中的描述符结构。

共享二维领域从本包的 row 读取 `nativeBinDir`/`fontsDir`；Mining、Civil 与 Architecture 包读各自的 row。profile 可以分别配置每个视图 row，也可以一次性设置 `IAM_NATIVE_DIR`/`IAM_FONTS_DIR`。
