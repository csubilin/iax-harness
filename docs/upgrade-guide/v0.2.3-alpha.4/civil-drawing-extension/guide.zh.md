---
kind: upgrade-guide
description: "Mining 和 Civil 出图工具现使用共用的 IAXP 格式和 .iaxp 扩展名。"
---

# Mining 和 Civil 图纸使用 .iaxp

[English](guide.md) | 中文

## 变更

Mining 和 Civil 出图工具现生成和检查扩展名为 `.iaxp` 的 Drawing 图纸。使用 `.iamp` 或 `.iacp` 路径的工作流需要更新图纸路径。新生成的图纸均在 Drawing 2D 中打开。

## 迁移

1. 启用 Drawing 并构建 `IacProjectTool`。将 `IAC_PROJECT_TOOL` 或插件的 `projectExecutable` 指向新的可执行文件。
2. 将 `iac_plot_plan`、`iac_plot_profile` 和 `iac_plot_section` 的输出路径改为以 `.iaxp` 结尾，将 Mining 导入和出图工作流的图纸路径也改为以 `.iaxp` 结尾，并从源数据重新出图。
3. 使用 `iac_inspect_plot` 检查重新生成的图纸，核对源工程和修订号。在 Drawing 2D 中打开图纸查看几何。
