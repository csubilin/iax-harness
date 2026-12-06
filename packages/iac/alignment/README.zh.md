---
description: "通过 IAX 原生适配器计算土木路线平面位置、显示桩号与设计纵断面。"
kind: "package-reference"
---

# IAC 路线查询

[English](README.md) | 中文

## 概述

在 Harness 配置中启用此可选组合包，可按水平距离查询土木路线，也可按显示桩号反查沿线距离。位置结果包含切线和桩号，落在纵断面范围内时还包含设计标高与坡度。

## 目录

- [启用插件](#enable-the-plugin)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="enable-the-plugin"></a>
## 启用插件

在 IAX 工作区启用 CMake 选项 `IAC_BUILD=ON` 并构建 `IacAlignmentTool`。在 Harness 工作区执行 `pnpm --filter @deepseek-ai/dsh-iac-alignment run build`。将本地包链接到目标配置。启动 Harness 前，将 `IAC_ALIGNMENT_TOOL` 设为原生程序的绝对路径，也可在 `iac-alignment` 配置条目设置 `executable`。条目配置优先于环境变量。

```sh
dsh plugin --profile headless add link:D:/dev/Flatform/iax-harness/packages/iac/alignment
```

设置同一环境变量后，执行 `pnpm --filter @deepseek-ai/dsh-iac-alignment test`，通过 Loader 和原生程序验证已构建的插件。

<a id="model-experience"></a>
## 模型体验

### 工具声明与结果

#### 模型可见内容

`iac_alignment_evaluate` 接受路线和最多 64 个沿线距离，可指定左偏距，结果保持原查询顺序并包含断链处的后桩号。`iac_alignment_locate_station` 分页返回所有匹配的沿线距离，每页最多 64 条，并标明是否位于断链及命中的桩号侧。沿用同一路线和桩号，通过 `next_after_distance_m` 继续查询。断链跳过的桩号返回空列表。

#### Token 影响

启用插件的配置增加两个工具 schema。每次成功调用增加一份大小受限的 JSON 结果。插件本身没有额外的系统提示词。

#### KV 缓存影响

工具声明与具体路线数据无关。每次查询的坐标通过调用参数和结果进入上下文。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- **原生程序** — 部署方提供 `IacAlignmentTool` 及其运行时库。调用超过 15 秒时，查询失败且子进程将终止。
- **几何范围** — 工具计算平面直线、圆弧和线性变曲率缓和曲线。路线使用同一米制坐标系，可携带断链和分段抛物线设计纵断面。
