---
description: "platform-admin profile 组合包：把洞察服务端与管理台两行作为一次运营组合插入。"
kind: "package-bundle"
---

# @deepseek-ai/iax-platform-admin-workspace

[English](README.md) | 中文

## 概述

该 bundle 自身没有运行时代码。它的 `cordis.patch.yml` 插入 `iax-platform-insights`（Host 服务端）与 `iax-platform-insights-console`（Client 面板）。随产品交付的 `platform-admin` profile 选择 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app` 与本 bundle；任何面向用户的 web 或 Desktop 模板都不包含它。

## 目录

- [使用本包](#use-this-package)
- [开发备注](#dev-note)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

用 `dsh --profile platform-admin` 启动运营组合。启动前在进程环境中设置 `IAX_INSIGHTS_INGEST_TOKEN` 与 `IAX_INSIGHTS_ADMIN_TOKEN`。服务端的行配置可以覆盖数据库路径、需求阈值、保留期与 webhook URL。管理台在侧栏中出现，并要求输入管理 token。

bundle 依赖两个包，因此 profile 安装会从工作区解析它们。服务端行需要 web server；profile 通过 `dsh-web-app` 提供。

<a id="dev-note"></a>
## 开发备注

这些行由本 bundle 插入，而不是由共享平台 bundle 插入，因此终端用户 profile 永远不会挂载接收监听器或运营面板。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **bundle 只能在源码检出处安装。** 依赖使用 `workspace:*`；发布版需要版本化依赖。
- **服务端与管理台共用同一个 web 应用。** 没有独立的管理可执行文件或端口。
- **token 只来自环境。** bundle 不保存 token，也没有轮换界面。
- **没有 Desktop 模板。** 管理 profile 是 `dsh` web 组合；不加入 Desktop 产品。
