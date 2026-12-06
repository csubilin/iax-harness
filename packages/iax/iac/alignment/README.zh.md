---
description: "查询土木工程、验收测点、计算土方，并交付图件和 IFC 文件。"
kind: "package-bundle"
---

# IAC 路线查询

[English](README.md) | 中文

## 概述

可以按沿线距离或显示桩号查询路线，也可以把平面点投影到路线。配置工程适配器后，可检查土木工程、验收测点、计算土方，并生成图件和 IFC 文件。

## 目录

- [启用插件](#enable-the-plugin)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="enable-the-plugin"></a>
## 启用插件

在 IAX 工作区启用 CMake 选项 `IAC_BUILD=ON` 并构建 `IacAlignmentTool`。在 Harness 工作区执行 `pnpm --filter @deepseek-ai/iac-alignment run build`。将本地包链接到目标配置，或安装会插入本行的 `@deepseek-ai/iac-civil-workspace` 组合包。启动 Harness 前，将 `IAC_ALIGNMENT_TOOL` 设为原生程序的绝对路径，也可在 `iac-alignment` 配置条目设置 `executable`。条目配置优先于环境变量。

```sh
dsh plugin --profile headless add link:D:/dev/Flatform/iax-harness/packages/iax/iac/alignment
```

设置同一环境变量后，执行 `pnpm --filter @deepseek-ai/iac-alignment test`，通过 Loader 和原生程序验证已构建的插件。

工程操作需要构建 `IacProjectTool`。构建时启用 IAX Drawing 以使用出图工具。在 `IAC_PROJECT_TOOL` 或配置字段 `projectExecutable` 中填写其绝对路径。运行 Loader 测试时，将 `IAC_SURVEY_FIXTURE` 设为生成的 `SurveyCheck.iac` 或 `SurveyCheck.iach`。测试使用同一个 `CivilProjectTests` 输出目录中的配套工程验证算量和交付。

<a id="model-experience"></a>
## 模型体验

### 工具声明与结果

#### 模型可见内容

`iac_alignment_evaluate` 接受路线和最多 64 个沿线距离，可指定左偏距。结果保持查询顺序并包含断链处的后桩号。`iac_alignment_locate_station` 分页返回匹配的沿线距离，并标明断链处命中的桩号侧。`iac_alignment_project_point` 在搜索半径内返回局部最近点和圆心等距区间。`iac_check_survey_point` 返回实测标高减中线纵断面标高，以及实测标高减实测 XY 处的设计 TIN 标高。`iac_check_survey_points` 使用同一工程修订和调用者传入的容差验收最多 256 个测点。`iac_terrain_sample` 返回地表高程和 XY 坡度，并报告未覆盖位置。`iac_cut_tin_section` 按带符号偏距分页返回断面线段，保留未覆盖空档。

`iac_inspect_project` 返回工程修订、坐标框架和各类资源数量。`iac_list_project_resources` 分页返回路线、纵断面、TIN 和采样线组的 ID。使用这些 ID 调用 `iac_earthwork` 按平均端面积法算量，或调用 `iac_tin_earthwork` 计算两张 TIN 共同覆盖范围内的挖填量。`iac_plot_plan`、`iac_plot_profile` 和 `iac_plot_section` 生成 `.iaxp` 图件。`iac_inspect_plot` 校验图件并返回源工程修订。`iac_export_ifc` 生成 IFC 4.3 ADD2 文件。写入时提供已存在目录下的绝对路径。目标文件已存在时，写入失败并保留原文件。

`iac_create_project` 使用指定的坐标框架创建修订 `1`。`iac_read_project_alignment` 返回平面线形、断链和指定的设计纵断面。`iac_edit_project_alignment` 核对源工程 ID 和准确修订号后，按 ID 新增或替换路线与纵断面。整批通过校验后发布一个新修订。新建和编辑时都需显式选择 `iac` 或 `iach`，并提供新文件路径。

`iac_read_project_corridor` 返回走廊及其引用的断面模板。`iac_edit_project_design` 接受路线、纵断面、断面模板和走廊的完整定义，可在一个修订中一起更新。两个工程编辑工具都会按依赖顺序重算受影响的设计地表、铺装层界面和拼接地表，并保留原有 TIN ID。`iac_generate_corridor_tin` 创建新地表并保存后续重算所需的参数。所有受影响的地表均重算成功后才发布编辑结果。

#### Token 影响

启用插件后提供三个路线工具。配置工程适配器后增加十九项工程工具。各投影或资源列表默认每页 64 条，断面默认每页 256 条。线形和走廊读取返回指定的设计定义。设计编辑返回已重算地表的 ID。出图和 IFC 导出返回摘要与文件路径。

#### KV 缓存影响

工具声明与具体路线数据无关。每次查询的坐标通过调用参数和结果进入上下文。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **原生程序** — 部署方提供已启用的适配器及其运行时库。路线查询的超时为 15 秒，工程操作的超时为 60 秒。
- **大型工程** — `.iach` 的资源列表、线形和走廊读取使用工程清单。设计编辑、地表生成、完整工程检查、双 TIN 算量和 IFC 导出会将工程加载到内存。
- **设计编辑** — 依赖成环或地表重算失败时，工具保留源快照并停止发布新修订。
- **几何范围** — 工具计算平面直线、圆弧和线性变曲率缓和曲线。路线使用同一米制坐标系，可携带断链和分段抛物线设计纵断面。

<a id="dev-note"></a>
### 开发备注

无。
