---
description: "查找算法上报记录定义、工作区上报插件和运营服务。"
kind: "package-group"
---

# 算法用量与问题上报

[English](README.md) | 中文

## 概述

这些包支持上报算法运行结果和审核已提交的问题。工作区上报插件在本地记录报告，配置服务后通过共享记录格式提交。运营服务接收并保存报告，供运营人员审核。

## 目录

- [软件包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

<a id="packages"></a>
## 软件包

| 软件包 | 用途 |
|---|---|
| [`protocol`](protocol/README.zh.md) | 定义带版本的上报和审核记录。 |
| [`reporter`](reporter/README.zh.md) | 记录算法结果，并处理明确发起的报告、需求和提交。 |
| [`server`](server/README.zh.md) | 接收报告，提供需要身份验证的审核 API。 |

<a id="related-documentation"></a>
## 相关文档

- [运营配置组合包](../bundle/iax-platform-admin/README.zh.md)组装运营服务与控制台。

<a id="dev-note"></a>
## 开发备注

无。
