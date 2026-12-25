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

`iac_inspect_project` 返回工程修订、坐标框架和各类资源数量。`iac_inspect_frame` 读取完整坐标框架，`iac_inspect_road` 读取单条道路设施及其分段层级。`iac_inspect_store` 返回 `.iach` 清单中的资源信息与 TIN 统计。`iac_save_project` 重写或转换工程容器。`iac_list_project_resources` 分页返回路线、纵断面、TIN 和采样线组的 ID。使用这些 ID 调用 `iac_earthwork` 按平均端面积法算量，或调用 `iac_tin_earthwork` 计算两张 TIN 共同覆盖范围内的挖填量。`iac_mass_haul` 沿线累积断面方量，返回平衡点、借弃方、运距矩和平均运距。`iac_site_topology` 返回场地内地块的面积、未覆盖空档、覆盖率以及相邻地块的共享边长。`iac_storm_analysis` 按推理公式计算汇水区峰值流量，沿树枝状管网累积并校核每根管的曼宁能力和满管状态。`iac_pressure_analysis` 求解海曾-威廉压力管网和线性泵曲线，返回节点压力、管段水头损失和泵工况点。`iac_control_adjustment` 用距离和方位角观测对平面控制网做加权最小二乘平差。`iac_pipe_measure` 返回单根重力管的水平长度、三维长度和管底落坡。`iac_pipe_hydraulics` 用曼宁公式返回满流面积、流量和流速；给定设计流量时还返回正常水深、充满度和流速，并标记满管状态。`iac_pipe_clearance` 返回三维净距小于指定值的跨管网管段对，共节点的管段不报告。`iac_pipe_headloss` 用海曾-威廉公式计算有压流的流速、沿程水头损失和水力坡降。`iac_plot_plan`、`iac_plot_profile` 和 `iac_plot_section` 生成带图框、标题栏和文字标注的 `.iaxp` 图件。`iac_inspect_plot` 校验图件并返回源工程修订、折线数和文字数。`iac_export_drawing` 把已有 `.iaxp` 导出为 `.dxf` 或 `.dwg`。`iac_export_ifc` 生成 IFC 4.3 ADD2 文件。出图和 IFC 写入提供已存在目录下的绝对路径；这些新建型写入在目标已存在时失败并保留原文件，工程和地表的写入则原子替换输出。

`iac_create_project` 使用指定的坐标框架创建修订 `1`。`iac_edit_project_alignment` 核对源工程 ID 和准确修订号后，按 ID 新增或替换路线与纵断面。整批通过校验后发布一个新修订。新建和编辑时都需显式选择 `iac` 或 `iach`，并提供新文件路径。

`iac_inspect_corridor` 返回每条基线和区段的控制点、放坡目标、渐变层厚和铺装层；`iac_set_out_corridor` 返回单个断面的工程坐标放样点，`iac_corridor_daylight` 求取一侧与地面的交点。`iac_edit_project_design` 接受路线、纵断面、断面模板和走廊的完整定义，可在一个修订中一起更新。走廊区段可用 `layer_thickness` 控制铺装层沿线的渐变厚度。两个工程编辑工具都会按依赖顺序重算受影响的设计地表、铺装层界面和拼接地表，并保留原有 TIN ID。`iac_generate_corridor_tin` 创建新地表并保存后续重算所需的参数；`iac_grid_to_tin` 和 `iac_survey_to_tin` 从格网或测量定义成网，`iac_rebuild_survey_tin` 用更新的测量工程重建地表，`iac_merge_corridor_tins` 把走廊地表拼接为场地地表。所有受影响的地表均重算成功后才发布编辑结果。

#### Token 影响

启用插件后提供三个路线工具。配置工程适配器后增加四十一项工程工具。各投影或资源列表默认每页 64 条，断面默认每页 256 条。线形和走廊读取返回指定的设计定义。设计编辑返回已重算地表的 ID。出图和 IFC 导出返回摘要与文件路径。

#### KV 缓存影响

工具声明与具体路线数据无关。每次查询的坐标通过调用参数和结果进入上下文。

## 已知限制与后续工作

本地宿主调用方可使用 `iac_read_tin_page`、`iac_read_project_alignment` 和 `iac_read_project_corridor`。智能体调用这些工具会收到 `IAX_MODEL_DATA_BLOCKED`。请按任务需要使用工程检查和测量工具。

<a id="known-limitations-and-deferred-work"></a>

- **原生程序** — 部署方提供已启用的适配器及其运行时库。路线查询的超时为 15 秒，工程操作的超时为 60 秒。
- **大型工程** — `.iach` 的资源列表、线形和走廊读取使用工程清单。设计编辑、地表生成、完整工程检查、双 TIN 算量和 IFC 导出会将工程加载到内存。
- **设计编辑** — 依赖成环或地表重算失败时，工具保留源快照并停止发布新修订。
- **几何范围** — 工具计算平面直线、圆弧和线性变曲率缓和曲线。路线使用同一米制坐标系，可携带断链和分段抛物线设计纵断面。

<a id="dev-note"></a>
### 开发备注

无。
