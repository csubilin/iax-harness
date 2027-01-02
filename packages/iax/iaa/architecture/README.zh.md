---
description: "在 Harness 配置中查询、编辑、算量和交付建筑模型。"
kind: "package-bundle"
---

# IAA 建筑工具

[English](README.md) | 中文

## 概述

读取建筑楼层、资源和算量，检查属性集与分类，从墙派生空间，创建或更新 `.iaa`/`.iaah` 工程，并导出 IFC 4.3。这些工具仅在宿主侧运行，调用原生 `IaaProjectTool`。

## 目录

- [启用插件](#enable-the-plugin)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="enable-the-plugin"></a>
## 启用插件

在 IAX 仓库用 CMake 选项 `IAA_BUILD=ON` 构建 `IaaProjectTool`。在 Harness 仓库执行 `pnpm --filter @deepseek-ai/iaa-architecture run build` 构建插件。把本地包链接到目标 profile，或安装 `@deepseek-ai/iaa-architecture-workspace` 组合包来插入这一行。启动 Harness 前把 `IAA_PROJECT_TOOL` 设为原生可执行文件的绝对路径，或在 `iaa-architecture` 行上设置 `executable`；行配置优先于环境变量。

```sh
dsh plugin --profile headless add link:D:/dev/Flatform/iax-harness/packages/iax/iaa/architecture
```

设置同一环境变量后运行 `pnpm --filter @deepseek-ai/iaa-architecture test`，通过 Loader 和原生可执行文件验证插件。

<a id="model-experience"></a>
## 模型体验

### 工具声明与结果

#### 模型看到什么

`iaa_describe` 校验工程并返回修订号、坐标系、楼层和各类资源数量。`iaa_list_resources` 分页列出任意资源类型，可按楼层、宿主墙或柱网过滤。`iaa_measure` 返回单个墙、洞口、楼板、屋面、楼梯、栏杆、空间、分区、构件、柱网、幕墙或网格装配的算量。`iaa_check_openings` 检查已保存工程或候选工程数据中越界、重叠或相切的洞口。

`iaa_takeoff` 按类型、楼层和材质汇总算量。`iaa_grid_nodes` 分页返回柱网节点。`iaa_derive_spaces` 根据墙体中心线或内表面派生闭合平面，并返回每个面的楼层和面积。当前原生适配器还返回孔洞、含曲线的边界段，以及边界采用请求的偏移还是回退到中心线。`iaa_get_properties` 和 `iaa_get_classifications` 读取单个元素的元数据，`iaa_schedule` 运行已保存的元素明细表。

`iaa_get_project` 向本地宿主调用方返回完整文档。智能体调用会收到 `IAX_MODEL_DATA_BLOCKED`。算量请使用 `iaa_measure` 或 `iaa_takeoff`。`iaa_create_project` 校验并发布新的 `.iaa` 或 `.iaah`；`iaa_update_project` 替换已有工程。两者都以原子方式拒绝无效写入，失败时保留原文件。`iaa_export_ifc` 把楼层、建筑元素、材质、属性集和分类写入新的 `.ifc` 文件（IFC4X3_ADD2）。

#### Token 影响

启用后提供十四个宿主工具 schema。列表和明细表默认每页 64 条，最多 1024 条。

#### KV Cache 影响

声明与工程数据无关；参数和结果按调用进入上下文。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **原生可执行文件** — 部署时需提供 `IaaProjectTool` 及其运行时库。工具调用超时 60 秒，请求 JSON 最大 1 MiB。
- **容器** — `.iaa` 是可移植的 FlatBuffers 快照；`.iaah` 需要原生 HDF5 构建，未启用 HDF5 的构建会拒绝 `.iaah`。
- **几何覆盖** — 多坡屋面按每边平面求解凸、凹边界；圆弧墙和曲面幕墙按弦段近似，IFC 洞口使用外接矩形。
- **明细表** — 已保存的明细表提供属性列；数量列来自 `iaa_takeoff` 或工程作者写入的属性值。

<a id="dev-note"></a>
### 开发备注

无。
