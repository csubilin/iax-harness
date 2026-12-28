---
description: "平台洞察管理台 Client 插件：侧栏面板用运营 token 读取管理 HTTP API，渲染概览、错误、需求与提交表，并提供评审操作。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-platform-insights

[English](README.md) | 中文

## 概述

管理台是贡献到 harness 壳层的 Client 插件。它注册一个 `main` 面板与一个 `sidebar.panellist` 条目。页面要求输入部署的管理 token，并在七个视图之间路由，只读取当前视图的管理路由；列表视图每页 50 行，报告详情在抽屉中打开，需求状态、提交评审与文件下载使用同一个 API。它不持有 Host 服务，也从不渲染原始几何内容。

## 目录

- [使用本包](#use-this-package)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

只通过 `platform-admin` bundle 挂载该包：`platform-admin` profile 单独选择它用于专门的运营部署，可选的 `web-admin` profile 在用户 Web bundle 旁选择它。默认 web 与 Desktop 模板不包含它。运营者在面板中输入 token；token 保存在当前标签页的 `sessionStorage` 中，并作为 bearer 头发送。服务端将它配置为 `IAX_INSIGHTS_ADMIN_TOKEN`。

页面在这些视图之间路由：

| 区域 | 内容 |
|---|---|
| 概览 | 结果、报告、错误簇、需求与提交计数 |
| 设置 | 生效的需求阈值、窗口、保留期、文件上限、限速与通知开关 |
| 报告 | 领域、算法、授权范围、接收时间与附件下载 |
| 错误 | 领域、算法、原因、错误码、不同用户数、次数、最近时间 |
| 需求 | 领域、请求 key、不同用户数、次数、状态、最近时间与状态操作 |
| 提交 | 领域、算法、状态、接收时间、文件下载与接受/拒绝/待评审操作 |
| 审计 | 最近的管理动作及操作者、动作、对象与时间 |

<a id="dev-note"></a>
## 开发备注

面板沿用插件管理器的 `main` keyed-slot 与 `sidebar.panellist` 注册模式。它刻意使用现有的受 token 保护 HTTP API，而不是 Typert Remote，使服务端包不携带生成的 Remote 产物。

<a id="model-experience"></a>
## 模型体验

无，因为运营管理台读取管理 API 而不提供模型输入。

#### KV 缓存影响

管理台不改变模型请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- **一次只下载一个文件。** 报告附件或提交文件通过管理路由下载；没有预览或批量归档。
- **只有两种语言有翻译。** 英文与中文文案是真实的；其余随产品交付的语言回退到英文。
- **没有搜索，也没有错误簇详情抽屉。** 列表视图支持分页，报告详情在抽屉中打开；还没有文本搜索、筛选或错误簇详情视图。
- **token 保存在 `sessionStorage`。** 无存储的隐私窗口在本页会话中仍可用，但不会记住 token。
- **页面假定 harness 源就是 API 源。** 带路径前缀的反向代理部署需要可配置的 base URL。
- **没有乐观更新。** 每次操作都会重新加载当前视图的当前页。
