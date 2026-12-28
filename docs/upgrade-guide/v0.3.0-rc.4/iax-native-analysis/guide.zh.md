---
kind: upgrade-guide
description: "IAX 块段查询、图纸统计和 PNG 渲染需要更新原生组件。"
---

# 更新 Harness 使用的 IAX 原生工具

[English](guide.md) | 中文

## 变更

Harness 通过 `IamC` 分析块段模型，通过 `IaxDrawingQuery` 统计图纸，通过 `IamNativeHeadlessMining` 编码 PNG。无论源网格采用什么长度单位，块段体积均以立方米表示，按密度计算吨位时也使用立方米。渲染工具返回的 `command` 会直接在指定路径写入 PNG。

## 迁移

1. 同步更新 IAX 和 Harness。若使用 `IAM_C_LIBRARY`、`IAM_NATIVE_HEADLESS_TOOL` 或 import 插件的 `toolsDir` 指向自定义安装，也要更新对应组件。
2. 在已知的项目和图纸上运行 `iam_block_model_query` 和 `iam_drawing_stats`。对以非米制长度单位存储的项目，重新计算此前的块段体积和吨位。
3. 运行 `iam_render_document`。确认返回的 PNG 可打开，并能用返回的 `command` 重新生成。
