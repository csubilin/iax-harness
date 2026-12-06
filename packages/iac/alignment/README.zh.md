---
description: "查询土木路线，并将实测点与工程路线、纵断面和地表对照。"
kind: "package-bundle"
---

# IAC 路线查询

[English](README.md) | 中文

## 概述

可以按沿线距离或显示桩号查询土木路线，也可以把平面点投影到路线。配置工程适配器后，可将实测点与附近路线、设计纵断面及指定的设计 TIN 对照。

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

工程测点和地表查询需要构建 `IacProjectTool`，并在 `IAC_PROJECT_TOOL` 或配置字段 `projectExecutable` 中填写其绝对路径。要在 Loader 测试中验证工程工具，将 `IAC_SURVEY_FIXTURE` 设为 `CivilProjectTests` 生成的 `SurveyCheck.iac` 或 `SurveyCheck.iach` 的绝对路径。

<a id="model-experience"></a>
## 模型体验

### 工具声明与结果

#### 模型可见内容

`iac_alignment_evaluate` 接受路线和最多 64 个沿线距离，可指定左偏距。结果保持查询顺序并包含断链处的后桩号。`iac_alignment_locate_station` 分页返回匹配的沿线距离，并标明断链处命中的桩号侧。`iac_alignment_project_point` 在搜索半径内返回局部最近点和圆心等距区间。`iac_check_survey_point` 返回实测标高减中线纵断面标高，以及实测标高减实测 XY 处的设计 TIN 标高。`iac_check_survey_points` 使用同一工程修订和调用者传入的容差验收最多 256 个测点。`iac_terrain_sample` 返回地表高程和 XY 坡度，并报告未覆盖位置。`iac_cut_tin_section` 按带符号偏距分页返回断面线段，保留未覆盖空档。

#### Token 影响

启用插件后提供三个路线工具。配置工程适配器后增加测点检查、地表取高和横断面查询工具。各投影列表默认每页 64 条，断面列表默认每页 256 条。

#### KV 缓存影响

工具声明与具体路线数据无关。每次查询的坐标通过调用参数和结果进入上下文。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **原生程序** — 部署方提供已启用的适配器及其运行时库。路线查询的超时为 15 秒，工程测点检查的超时为 60 秒。
- **几何范围** — 工具计算平面直线、圆弧和线性变曲率缓和曲线。路线使用同一米制坐标系，可携带断链和分段抛物线设计纵断面。

<a id="dev-note"></a>
### 开发备注

无。
