---
description: "在一个 profile 组合包中安装建筑工具及其三维视图。"
kind: "package-bundle"
---

# IAA 建筑工作区

[English](README.md) | 中文

## 概述

该组合包把 `iaa-architecture` 工具行和 `iaa-views` 领域行插入 Harness profile。它依赖共享的 `iax-views` 宿主，并随包携带建筑 wasm 页面。

## 目录

- [使用此包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用此包

把该组合包安装进 profile，配置 `IAA_PROJECT_TOOL`（或行上的 `executable`），再从 profile 工作区打开 `.iaa` 或 `.iaah` 文档。直接安装路径见[建筑工具包](../../iax/iaa/architecture/README.zh.md)；视图描述见 [IAA 视图包](../../iax/iaa/views/package.json)。

<a id="model-experience"></a>
## 模型体验

组合包提供十四个 `iaa_*` 工具 schema 和建筑三维预览领域。工具仅在宿主侧运行；预览是带浏览器半边的视图行。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- 浏览器中的 `.iaah` 需要构建时链接 wasm HDF5 归档；没有它预览只打开 `.iaa`。
- 原生工具和 HDF5 运行时库由部署提供。

<a id="dev-note"></a>
### 开发备注

无。
