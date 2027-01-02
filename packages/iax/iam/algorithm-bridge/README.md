# AlgorithmBridge — 算法库的检索面与按 id 运行入口

<a id="local-geometry-jobs"></a>

## 本地几何任务

在工作区创建下表中的任务清单，文件路径使用工作区相对路径。无需把内容粘贴到会话。可以在受保护会话中描述要执行的任务，也可输入表中的命令直接执行。命令通过 Harness 的本地命令注册表运行，不产生模型调用。

| 命令 | 工作区清单 | 清单内容 |
|---|---|---|
| `/iax-geometry contour-reconstruction` | `.iax/geometry-jobs/contour-reconstruction.json` | `input_path` 与 `section_groups` 描述 IAM 或 IAMH 文件及剖面。也可填写 `sections`、`coordinate_frame`、`length_unit`、`unit_to_meters`。可选 `method` 为 `ordinary` 或 `variational`，`quality_profile` 为 `balanced` 或 `strict`。 |
| `/iax-geometry mesh-check` | `.iax/geometry-jobs/mesh-check.json` | `meshes` 为通过 IAM `Mesh.save()` 保存的文件路径列表，每批最多 128 个。 |
| `/iax-geometry surface-change-check` | `.iax/geometry-jobs/surface-change-check.json` | 填写保存的 `input_path`、`project_id`、`project_revision`、两个地表 ID `from_id` 和 `to_id`、`max_cut_m3`、`max_fill_m3` 和 `minimum_coverage_ratio`（`(0, 1]`）。`method` 默认为 `sampled`，可设置 `resolution`（每轴 8 至 128 个样点，默认 64）。将 `method` 设为 `exact-tin` 时，两项 ID 须为三角网地表几何 ID，并省略 `resolution`。 |
| `/iax-geometry spatial-collision-check` | `.iax/geometry-jobs/spatial-collision-check.json` | 填写保存的 `input_path`、`project_id`、`project_revision`，以及 `left` 和 `right` 两组地表 ID。两组共用 `geometry_kind`（`surface_mesh` 或 `solid_mesh`）、`space`（`xy` 或 `xyz`）和 `tolerance_m`（米）。 |
| `/iax-geometry spatial-clearance-check` | `.iax/geometry-jobs/spatial-clearance-check.json` | 填写同一保存修订的 `input_path`、`project_id`、`project_revision`、开放三维折线 `centerline_id` 和点集 `obstacle_point_set_id`。填写 `clearance_m`、`tolerance_m`、正值 `station_error_m` 以及按折线顺序为每个线段设置的布尔 `coverage`。 |
| `/iax-geometry regional-resource-check` | `.iax/geometry-jobs/regional-resource-check.json` | 填写保存的 `input_path`、`project_id`、`project_revision`、`block_model_id`、模型 U/V/W 原点相对偏移 `region_min` 和 `region_max`、`grade_column_id`、`density_column_id` 或 `density_t_m3`、递增的 `cutoffs`。用从零开始的 `decision_cutoff_index` 和正值 `minimum_tonnes` 设定本地判定。 |

每次运行在工作区暂存结果，再发布 `.iax/geometry-results/<运行编号>/report.json`。轮廓重建成功时，报告与通过原生回读验证的 `model.iam`、保留运行诊断的 `native-report.json` 一同发布。主报告通过相对路径链接这两个文件。重建失败时，已发布的目录包含失败报告。网格检查逐个判断网格是否为闭合流形、是否包含三角形、是否存在退化三角形。模型调用 `iax_geometry_run` 时获得状态、运行编号和固定的问题或判定类别。通过命令打开报告所在目录即可查看对象级详情。受保护配置要求能定位当前会话的工作区。

地表变化检查在同一已定位工程坐标系中运行。`from_id` 的高程高于 `to_id` 时计入挖方。采样模式用两张地表在 XY 包围盒交集内共同命中的样点比例评估覆盖。精确模式调用 `mine.surface.tin_earthwork`，对无垂直面和内部投影重叠的 TIN 积分，以共同覆盖面积除以两张地表投影的并集面积。达到覆盖阈值后，模型收到 `within_limits`、`cut_exceeds_limit`、`fill_exceeds_limit` 或 `both_exceed_limits`。覆盖不足时返回 `insufficient_coverage`，项目 ID 或修订号不符时返回 `needs_input`。报告保存项目修订、阈值、方量、覆盖率、方法与诊断。

空间碰撞检查使用 IAX 原生 `iam.spatial.collisions`，从同一已保存修订分批读取两组网格。项目须有已定位坐标系和已定义的垂直基准。两组共可选择 2 至 512 个地表，总顶点数和总三角形数分别最多 250,000。`xyz` 检查三维关系，`xy` 检查平面投影。两组可以重叠，同一对几何只检查一次。只有完成全部有效对象对检查且无问题时才返回 `no_issues`。无法判定或超过计算预算时返回 `undetermined`，完整诊断保留在本地报告。

连续净空检查用 IAX 原生 `iam.spatial.clearance` 检查每条已声明覆盖的中心线线段与最多 511 个点障碍的距离，包含采样桩号之间的冲突。`coverage=true` 表示用户确认该线段具备相应障碍物调查覆盖。覆盖有缺口或计算未完成时返回 `undetermined`。完成时可得到 `meets_clearance`、`critical` 或 `conflict`。报告保留里程范围、距离界和点集 ID。证据中的 `obstacle:N` 对应点集中从零开始的第 N 行。该能力适用于中心线与点障碍；设备外形、实体障碍及实际通行包络需要单独验算。

首次空间检查结果携带总体判定和 `run_id`。模型可调用 `iax_geometry_run`，使用 `operation=spatial-findings` 和该 `run_id` 获取每个问题类别的一条证据引用。下钻读取已生成的摘要，要求同一活动会话和工作区，最多可续查最近八次运行。引用对应 `report.json` 的 `evidence` 字段。对象 ID、项目修订、坐标、完整明细、精确几何和诊断留在报告中。

区域资源检查调用 `mine.block_model.regional_resources` 量测模型轴对齐区域。若清单提供 `mined_regions`，填入 1–128 个包含 `min`、`max` 的模型轴坐标盒。Harness 通过同一个 Python 基础接口量测原始区域、与盒并集的交集、扣除盒并集后的差集，并在指定截点按剩余吨位判定。重叠盒只扣减一次。模型获得 `run_id`、状态及阈值结论。修订不符、缺少必需属性或检测到项目文件变化时返回 `needs_input`。三套曲线、坐标、版本和诊断留在本地报告。调整核定区域和比较条件须编辑本地预制清单。

一个 host-only `tool` 插件。它把 `IAX/IAM/Algorithms` 的算法目录交给模型，并按 id
运行内置或工作区算法。生成程序的执行、workflow 的 list/run/freeze 由同目录的
[`iam-algorithm-runtime`](../algorithm-runtime/README.md) 注册；本文后半描述共享
Python half 的执行能力，那些工具属于 runtime 包。

挂载 [IAX 共享算法目录](../../algorithm-catalog/README.zh.md)后，`domain: iam` 可在共享工具中检索、描述和运行内置算法，并返回有界摘要。工作区算法继续由 IAM 自己的运行入口提供。

`iax_geometry_measure` 提供 IAM 对象间最小距离和两张地表的挖填方量。共享入口返回量测值与方法，详细工作区结果仍可通过领域量测入口生成。

<a id="project-jobs"></a>

## 工作区预制的跨专业工程查询

在受保护会话中，`iax_project_run` 只执行工作区清单 `.iax/project-jobs/project.json` 授权的只读工程查询。清单使用 `iax.project-authorization/1` 格式，文件路径均为工作区相对路径：

```json
{
  "schema": "iax.project-authorization/1",
  "manifest": "project/pinned.json",
  "placements": "project/placements.json",
  "vertical_datum": "site-local-z",
  "documents": ["building", "terrain", "road"],
  "resources": [{"document": "building", "kind": "slab", "resource": "slab-ground"}]
}
```

`manifest` 必须是已固定版本的 `iax.project-manifest/1` 清单。可选的 `documents` 限定授权的文档；可选的 `resources` 进一步把访问范围限定到具体对象；可选的 `placements` 与 `vertical_datum` 供关系与距离操作使用。模型只能调用以下固定操作并引用清单中已固定的文档、种类、对象 ID 与修订号，不能传入路径：

| operation | 参数 | 返回的有界事实 |
|---|---|---|
| `inventory` | 无 | 授权文档、所属专业及固定版本号（用于构造带版本的引用） |
| `objects` | `document`、`kind`、可选 `limit`（1–16）；偏移式文档用 `offset`，Drawing 实体用返回的不透明 `cursor` | 原生对象 ID 分页与下一偏移或 `next_cursor` |
| `attribute` | `document`、`kind`、`resource`、`revision` | 最多 16 个标量属性字段（不含几何载荷） |
| `relation` | `left`、`right`（各含 document/kind/resource/revision）、可选 `tolerance_m` | 一对跨专业对象的空间关系类别 |
| `distance` | `left`、`right` | 场景米制最小距离与是否相交 |
| `measure` | `document`、`kind`、`resource`、`revision` | 面积（平方米），实体网格另含体积（立方米） |
| `surface-difference` | `existing`、`design`（各含 document/kind/resource/revision）、可选 `resolution`（8–128） | 挖方、填方、净方量、重叠面积与覆盖率 |
| `section` | `references`（1–8 个引用）、`origin`、`normal`（各三个数）、可选 `tolerance_m` | 线段数、总长、环数、闭合环数、面积与相交标记 |

本地命令 `/iax-project <operation> [JSON 参数]` 可在不产生模型调用的情况下执行同一组查询，例如 `/iax-project inventory` 或 `/iax-project objects {"document":"terrain","kind":"grid_surface"}`。

每次执行在工作区暂存完整报告，再发布到 `.iax/project-results/<运行编号>/report.json`。模型只收到状态、运行编号与上表列出的封闭事实字段；坐标、网格、文件路径和详细诊断留在本地。修订过期、对象或文档未授权、参数非法、未知对象路径以及取消请求都返回 `needs_input` 或中止。授权清单与已固定清单由用户在工作区维护；写操作不在可调用范围内。

<a id="protected-mode"></a>

## 受保护模式

受保护配置只通过 `iax_geometry_run` 与 `iax_project_run` 执行上表固定的本地任务。`iam_algorithm_search` 和 `iam_algorithm_describe` 提供内置目录的有界说明；目录覆盖范围和受保护配置可执行的任务范围不同。普通 IAX 会话可运行通用算法及工作流。其模型语料保留指定计数和集合总数，程序诊断细节保存在本地结果中。

Harness 的[功能插件](../../frozen-functions/README.zh.md)共享本包的 Python 运行器和取消协议。`workflow-run --published-function --directory <store> --name <name>` 只读取该名称的发布目录，并执行源代码检查、输入验证和隔离运行。

平行轮廓建模现有原生流程入口 `geometry.surface.build_contour_model`：整理轮廓 → 普通/变分重建 → 保轮廓联合减面 → 单个 IAM 保存及全量几何回读验证。通过 search → describe → program_run 调用，默认使用版本化的 balanced 参数，也可显式调整。全矿体运行设置 `timeoutSeconds=3600`；打印简明 diagnostics，完整过程写入侧车报告。已有网格可分别调用 `geometry.surface.simplify_contour_models` 和 `geometry.surface.save_contour_model`。详细参数、输入映射和例子见[原生流程说明](../../Algorithms/docs/contour_model_native_pipeline_20261106.zh-CN.md)。

| 工具 | 读什么 | 做什么 |
|---|---|---|
| `iam_algorithm_search` | 编译进库的算法目录 | 按 operation 族返回**短条目**，不返回散条目 |
| `iam_algorithm_describe` | 同上 | 取选中那一条的完整契约：输入、前置条件、限制、结果 schema；未知 id 返回 `{ok:false, refused}` |
| `iam_algorithm_run` | 内置或工作区算法 | 按 id 运行：内置算法在 Python 进程内直接调用，工作区算法在受限执行器中运行；缺必填输入返回 `needs_input` |
| `iam_mine_describe` | 一个 `.iam` / `.iamh` | 列出坐标系、语义元素与名字、几何引用、面的三角形数、块段模型与它的列 |

## 项目查询、对象测量与结果下钻

普通 IAX 会话通过三个按需加载工具把项目对象变成可迭代的有界语料：

| 工具 | 做什么 |
|---|---|
| `iam_project_query` | `mode=overview` 返回坐标系/元数据、对象计数与字段；`mode=elements` 按类型、名称、metadata、字段值、包围盒或球体筛选对象并分页返回稳定 ID；`mode=profile` 对指定字段（含块段模型列）计算数值分位数/直方图或文本取值统计。 |
| `iam_geometry_measure` | `operation=distance` 用精确几何图元与包围盒树计算两个对象（点/折线/线集/网络/三角面/网格面及 feature 引用）的最小距离和相交标记；`operation=surface-difference` 对两张三角面或网格高度面在 XY 重叠区做垂直采样，返回挖方/填方/净体积、厚度分位数、覆盖率和 `approximate` 质量标记。距离、净空、表面差、剖切与走廊内核由 IAM Algorithms C++（`IamAnalysisAlgorithms.h`）实现，缺少原生实现时自动回退到等价的本地 Python 实现。 |
| `iam_result_query` | 按结果 ID 查询本地 `.iax/results/<id>.json`：对记录做子串/字段条件过滤、排序、分页、`group_by` 与 `aggregate_field` 统计，避免重跑算法或把全量数据送回模型。 |

这三个工具的结果均为 `iax.model-corpus/1`，并在 `context` 中携带算法名、参数摘要、坐标参考/单位、覆盖度、质量标记和 `result_id`（同时出现在 `artifacts` 中）。`result_id` 可继续交给 `iam_result_query` 下钻；原始坐标和对象几何只留在本地。工具默认在 IAX bundle 中按需加载。

P1 追加能力同样以按需工具提供：

| 工具 | 做什么 |
|---|---|
| `iam_block_model_query` | IAX 的 `IamC` 在已打开的 `.iam` 或 `.iamh` 上计算。`aggregate` 按字段和空间条件过滤叶单元，返回分组体积（m³）、可选吨位与金属量、分位数、直方图和 top-K。`diff` 比对两个修订中布局对齐的叶单元。 |
| `iam_drillhole_query` | `mode=summary` 汇总孔/样品/岩性区间；`mode=qa` 检查重叠、间隙、非法区间、超出轨迹、重复样号、缺失品位及轨迹/区间偏差；`mode=intervals` 按孔、类型、深度、品位区间或岩性过滤；`mode=composite` 按长度加权生成综合样并支持岩性域与截止品位。 |
| `iam_geometry_measure` 新操作 | `clearance` 汇总目标对象与候选对象的最小间距/相交/最近距离；`section-summary` 求网格或表面与平面的交线长度、闭环数与面积；`corridor-summary` 汇总中心线长度、截面面积、估算体积及可选障碍物最小净空/冲突采样比例；均在 IAM Algorithms C++ 中计算，缺失原生实现时回退到等价的本地 Python 实现。 |
| `iam_drawing_stats`（import 插件） | 通过 `IaxDrawingQuery --stats` 或 `--diff` 在 IAX 内统计 `.iaxp` 图元和比较签名。每张图最多分析 100,000 个实体，返回有界摘要。 |

P2 追加能力：

- **点集配准**：`iam_geometry_measure` 的 `registration` 操作支持 `ordered` 与 `icp` 对应、`rigid`/`similarity` 变换，返回配准尺度、旋转角、平移量、RMSE、最大残差与收敛信息；IAM Algorithms C++（`IamAnalysisAlgorithms.h`）提供 `register_points`/`primitive_distance`/`surface_difference`/`section_summary`/`corridor_summary` 内核，原生包可用时优先调用，缺少原生实现时使用等价的 Python 回退。
- **容差敏感性分析**：`iam_geometry_measure` 的 `sensitivity` 操作对 `surface-difference` 的 `resolution`/`tolerance`、`section-summary` 的 `tolerance`、`corridor-summary` 的 `step`/`tolerance` 做多值扫描，输出版本化相对波动、敏感标记与每次运行的指标记录。
- **增量缓存**：分析工具按项目 ID、revision、文件状态、工具与参数计算键，在工作区 `.iax/cache/` 缓存有界结果；命中时在 `context.cache` 返回 `{hit:true,key}`，项目或参数变化自动失效，缓存最多保留 200 个结果文件。
- **工程规则库与验收模板**：`iam_acceptance_check` 支持内置模板 `roadway-corridor`（净空/冲突/坡度）、`equipment-clearance`、`block-model-volume`、`surface-difference`、`drillhole-qa`，并可通过工作区 `.iax/rules/engineering-rules.json` 覆盖规则阈值、通过 `.iax/acceptance/templates.json` 添加或覆盖模板；`template="list"` 可枚举模板。每个规则返回 `pass` 与实际/期望值，整体输出 `passed_all` 等指标。

`iam_program_run`、`iam_workflow_list`、`iam_workflow_run` 与 `iam_workflow_freeze`
在 [`iam-algorithm-runtime`](../algorithm-runtime/README.md)；不安装它，profile 就没有
代码执行面。内置算法的输入必须是 JSON 可表达的；需要原生对象、或返回原生对象的算法，
仍从 `iam_program_run` 里组合。

检索按**词**匹配：查询按空白切分，每个词都必须出现在条目中，命中位置决定排序——id、标题、
摘要里的命中排在仅在前置条件里被提及之前；整条 id 精确命中排第一，`geometry.boolean` 这样的
前缀当作族请求。所以 `interpolate contours` 能找到 `geometry.section.interpolate_contours`；
旧规则要求整串连续出现，同样的查询返回 0 条。一个词都匹配不到就是目录在回答「没有」，
不做近似匹配。

每个条目都带一行中文 `route`（名称与同义词），检索结果里与 `brief` 并列返回；中文问题靠它
命中英文条目（`体积`、`布尔`、`块段模型`、`品位`、`巷道`、`变差函数` 都有回归用例）。
`gen_catalog.py` 拒绝没有 `route` 的声明，所以新增算法必须同时写这一行。

空查询且不给 `operation` 时返回 **operation 族索引**：一行一个族，带条目数和后端。
全量清单约 100 KB，索引约 14 KB，所以「平台能做什么」从索引开始；`operation` 精确列出
一个族，`operation: "*"` 才返回全量。带 query 时族按相关度排序，空查询按字母序。

短条目还带 `select`：`exact` 与 `fails_silently` 各一个词。`unknown` 是**已声明的事实**——
还没人测过或定过，不是"安全值"；目前 27 条有取值（实体/平面布尔、体积、断面/放样、
隐式差集与等值面、自交扫描、三角化、网格处理变换），其余 151 条保持 `unknown`。
`fails_silently: true` 目前只有 `geometry.mesh.implicit_difference` 和
`geometry.surface.loft_contours`：前者会丢掉低于采样分辨率的特征，后者不认证自交。
两个词的含义和取值依据写在 `IAX/IAM/Algorithms/README.md`。

## 为什么是这两个族，而不是一条算法一个工具

目录有几十条，还会长到几百条。一条算法一个工具意味着**每一轮 prompt 组装**里都有几十个
schema，而模型是在一个看不全的清单里按名字挑。检索（search → describe）加一个执行入口，
把 prompt 成本压成常数，同时每一条都够得着。

`iam_algorithm_invoke` 曾经是预留名，现在由 `iam_algorithm_run` 承担：内置算法按 id
直接调用（`call_kind=direct` 走 `python_direct`，`invoke` 走 `Library.invoke`），工作区
算法仍走受限执行器。需要在同一个进程里串联多个原生对象、或读取原生对象结果时，用
`iam_program_run`；单独取一个 JSON 值不必再写程序。

用户算法放在 `<工作区>/.iax/algorithms/<目录>/`，包含 `algorithm.py` 和 `manifest.json`。
清单至少声明 `id`、`operation`、`title`、`inputs`、`result_schema`；程序提供
`WorkflowError` 异常类和 `run(**kwargs)`。检索同时返回内置与工作区算法，并标出来源；
工作区算法通过 `iam_algorithm_run` 执行，不能覆盖内置 id。单个 manifest 坏了
不会让整个目录不可用：合法算法照常检索/执行，坏文件与重复 id 在结果的
`workspace_errors` 里点名。

内置算法的首选 Python 调用方式由 `call_kind` 指定：`call_kind: direct` 时导入
`python_direct` 指定的函数，例如 `iam_algorithms.geometry.point_distance` 或
`iam_algorithms.direct.geometry__mesh__inspect`；`call_kind: invoke` 时调用
`Library.invoke(id, **arguments)`，该入口可按配置选择用户 Provider，再尝试内置实现和
其他 Provider。直接函数跳过 Provider 配置，不能被 Provider 覆盖。Harness 只根据目录
生成代码，不需要检查当前安装了哪些 Provider。

个别 invoke 条目在完整描述中仍保留 `python_direct` 兼容别名，但不能据此覆盖
`call_kind` 指定的首选路径；检索结果只展示 direct 条目的 `python_direct`，防止
同时出现两个入口而诱发误调用。

生成参数前，还必须读 `iam_algorithm_describe` 的 `entry.doc`，其中给出实际数组层级、
单位、返回值访问方法、结果再次输入的单位和拒绝条件。不要从 `python_name` 或
`c_symbol` 猜导入函数，也不要把相邻算法的参数套过来。几何输入需要特别核对：

- 平面环布尔用 `geometry.polygon.boolean`；`geometry.boolean.*` 接收 3D 实体句柄。
- 环是 `[[x,y,z], ...]`，一个布尔操作数是 `[外环, 洞环, ...]` 或 `[]`。独立外环
  不能混成同一操作数；LineSet 要先按段连接重建闭环，不能直接按顶点存储顺序取环。
- `coordinate_frame/length_unit` 标签不变换数据；输出 `PolygonRegionSet` 已是米，
  再次调用用 `length_unit="m", unit_to_meters=1`，保留洞并遍历全部区域。
- `clean(keep_nested=true)` 的重叠外环仍做并集，且不能在一次调用中恢复洞里的岛，
  岛要作为独立区域保留；它不等于全局偶奇/XOR。XY 面积、点分类和索引
  三角化不能直接接收垂直断面，也没有通用 `plane_normal` 或容差参数。
- 多材料断面直接使用 `iam_algorithms.section.tidy_contours`，保留显式孔洞与来源，
  不要先将全部材料压平交给 clean。clean 只处理无材料填充集合；tidy 内部复用它
  修复自交外环。tidy 的 `contact_tolerance` 不能照抄为 clean 的 `merge_tolerance`。
- tidy 的 `certified=True` 允许异材料包含及完全重合，不自动从外层材料扣洞；
  认证不等于互斥材料分区，嵌套材料面积不能直接相加。详见
  [职责边界与示例](../../Algorithms/SECTION_TIDY_CONTOURS.zh-CN.md#clean-与-tidy-的职责边界)。
- 几何拒绝要报告缺陷及当前参数，不能自动换单位、放大容差、丢洞、把失败当空集，
  或把实验中的材料优先级、断面分组、采样阈值当作算法默认规则。

### 断面建模与建模内核：先看 call_kind，再核对单位

这一组实验里最容易错的不是几何，而是**入口和单位**。目录条目已经带 `entry.doc`，
其中有完整输入结构、默认值、拒绝条件和可执行示例；下表只列最容易混的结论。

| 目录 ID | Python 入口 | 输入 | 输出单位 |
|---|---|---|---|
| `geometry.section.tidy_contours` | `section.tidy_contours(...)`（direct） | 带材料、显式孔洞和各自平面的断面 | **输入长度单位**；`*_m2` 为 m² |
| `geometry.section.interpolate_contours` | `modeling.interpolate_contours(...)`（direct；`Library.invoke` 抛 TypeError） | 2–64 张有序剖面，3D 世界坐标 | **输入长度单位**；面积为输入单位平方 |
| `geometry.surface.reconstruct_contours` | `library.invoke(...)`，返回 owned `LabelSurfaces` | `rings` + 每环一个 `section_index` 和一个 int32 `material`；**一次调用传入全部材料** | 默认 `"shared"` 导出规范共享界面，不记录体积变化，无体积目标与补偿，失败原子拒绝；显式 `"independent"` 保留旧逐材质语义；`field_smooth_sigma` 为 0..4、默认 0，正值仅 shared；读取 `diagnostics`、`smoothing_topology_changes` 和法向质量警示；Mesh 为输入单位，体积为 m³ |
| `geometry.surface.reconstruct_contours_variational` | `library.invoke(...)`，返回 owned `LabelSurfaces` | 与原重建入口相同的全部材料轮廓、标签和坐标元数据 | 独立三维变分算法：轴向加密、固定观测样本、梯度与完整 Hessian 求解，再共用共享界面提取和认证；读取收敛/拓扑/法向诊断；原入口与 pipeline 选择不变；无体积记录 |
| `geometry.contour.match_rings` | `modeling.match_rings(...)`（direct） | 2D 环 `[[x,y],...]` | `cost` 为输入单位平方 |
| `geometry.curve.periodic_heat` | `modeling.periodic_heat(...)`（direct） | 2D 环 + `time` | 坐标输入单位；`time` 为输入单位平方 |
| `geometry.mesh.build_distance_index` / `query_distances` | `modeling.*`（direct） | 3D 网格 / 走索引的查询点 | 距离为索引长度单位 |
| `geometry.polygon.boolean` / `clean` | `Library.invoke(...)` | 3D 共面环 | **米**；面积为 m² |

整断面插值（语义版本 9）允许同一材料有多个区域，区域间可以相离、点相切或共边：
共边是分支/复合处的缝合边，输入和输出都保留为两条闭合轮廓，`interfaces` 中
`left == right` 指向同一条共享边。包含、重合和正面积相交拒收，不自动取并集。
不要改成 `A#0/A#1` 绕过检查；`plane_tolerance` 和 `resolution` 不是最小间距。
该限制专属于 `modeling.interpolate_contours`，不限制通用布尔算法。归属拒绝的
`IamError.diagnostics` 带原始材料标签、断面内输入区域下标、交集面积和断面偏移；
应检索 `geometry.section.interpolate_contours` 并使用其 direct Python 入口。

`interpolate_contours` 与 `polygon.boolean` 的输出单位不同是刻意的：前者沿用输入
坐标系，后者转成米。把前者的结果当米再乘一次比例，会把 4 m 的剖面写成 400 m。

| 常见误调用 | 正确做法 |
|---|---|
| 对 `interpolate_contours` 用 `Library.invoke` | 它是 direct 条目：`from iam_algorithms import modeling`，再调同名函数。两个重建入口 `reconstruct_contours` 和 `reconstruct_contours_variational` 均走 invoke。 |
| 把 `interpolate_contours` 输出当米、或再乘 `unit_to_meters` | 输出坐标就是输入单位；`areas` 是输入单位平方。只有 `polygon.boolean/clean` 输出米。要把区域重建为实体，直接把同一单位的环交给 `reconstruct_contours`；单材料就是同一个 label。 |
| `plane_tolerance=0`，或拒绝后自动放大 | 必须有限且 **> 0**，默认 0.01 输入单位。`NONPLANAR_CONTOUR`、`SECTION_ORDER_OR_CROSSING` 要报出来，不能靠调大容差“跑通”。 |
| 同时传 `insert_count` 和 `fractions` | 二者互斥。`fractions` 是 1–32 个严格递增的 `(0,1)` 值，作用于每个区间。总插入数 ≤128，所以默认 3 时最多 43 张观测剖面。 |
| 剖面按任意顺序传入 | 必须沿第一剖面法向有序，且相邻分离大于 `plane_tolerance`；法向偏差 ≤ `maximum_angle_degrees`（默认 10，最大 30）。`id` 只是返回标签，不参与匹配。 |
| 把独立外环塞进同一轮廓的 `holes` | 独立区域是独立 contour；`holes` 只放严格内含、互不相交、不接触的孔。LineSet 先按线段连接重建闭环。 |
| `background_material` 等于某个输入材料 | 必须不同。整数 `7` 和字符串 `"7"` 是两种材料；输出保留原标签和类型。 |
| 给 `reconstruct_contours` 传部分重叠/不等长共边的不同材料 | 不同材料可以精确共边（含部分共线接边）或共点；正面积重叠、横穿仍拒收。同材料的共边和点接触是合法分支，按偶奇并集填充。嵌套 B 时 A 必须把 B 的边界作为自己的孔环，或依赖 inner override。材料标签只收 int32，字符串材料先映射成整数。 |
| 给 `reconstruct_contours` 传 `distance_method`/`interpolation`/`joint_materials`/`insert_count`/`narrow_band`/`termination_fraction` | 这些旧参数仍是 `TypeError`。一次传入全部材料，默认 `interface_mode="shared"` 构造统一界面，耦合失败整次拒绝；显式 `"independent"` 才顺序提取并在 `solids.failures` 报告逐材质失败。 |
| 把 `section_index` 当数组下标或要求 0,1,2 连续 | 它是 int32 标签；**升序即叠放顺序**，可跳号。站距必须沿轴向严格递增，反向会拒绝。 |
| 推断轴和 id 顺序相反 | 推断轴的方向由最大环的绕向决定。显式传 `section_axis`（z 向叠放用 `[0,0,1]`），或让 id 顺序与轴一致。 |
| 用 `reconstruct_contours` 的 `resolution` 加密轴向 | 它只控制横向 U/V 节点；轴向节点就是剖面位置。减小它只增加节点数，过多会触发预算拒绝（status 3）：默认共享模式与显式独立模式均最多 1 亿节点，且共享模式另受分数、活跃四面体和面片预算约束。 |
| 给 `reconstruct_contours_variational` 传旧平滑或模式开关 | 新入口始终共享；不接受 `interface_mode`、`field_smooth_sigma` 或 `require_section_continuity`。用 `axial_resolution` 加密轴向，`smooth_length`、`bending_weight` 和 `prior_weight` 控制变分目标；查看收敛与拓扑诊断，不能把平滑当作连通性保证。 |
| 把嵌套环当布尔并集 | `reconstruct_contours` 用偶奇：同材料的嵌套环是空腔，绕向不声明孔。`interpolate_contours` 的 `holes` 才是“该区域排除的孔”。 |
| 给 `reconstruct_contours` 传 `holes`、`closed`、`merge_tolerance`、`snap_tolerance` | 都不是它的参数。孔由嵌套或 inner override 表达；共面容差用 `plane_tolerance`，默认 `1e-7 × 面内跨度 + 64 ULP`。 |
| 给 `match_rings`/`periodic_heat` 传 3D 点 | 只收 2D `[[x,y],...]`。`periodic_heat` 的 `time` 是输入长度单位平方，不是秒；cm 输入的 m² 值要乘 10000。 |
| 比较两种 `objective` 的 `cost`，或把 `feasible=false` 当异常 | `length_integrated` 与 `bounded_fan` 的代价不可比；不可行是正常候选结果，数值溢出才是 `IamError`。 |
| 每次查询都重建距离索引，或跨 `iam_program_run` 传索引 | 索引是进程内快照：同一程序内建一次、查多次；源 Mesh 可以随后释放。 |
| 把布尔/clean 的 `merge_tolerance`、`snap_tolerance` 套到断面算法 | 参数名不同：插值和重建都用 `plane_tolerance`，重建另有 `contact_tolerance`。照抄会把单位或语义弄错。 |

拒绝时读取 `IamError.status`（1 输入错误、2 拒绝、3 资源上限）和消息里的
`interval=i->j`、`fraction=t`、`section=`、`region=`。插值条目没有 `.code` 属性
（只有 `polygon.boolean` 会附 `code`）；不要把 `feasible=false`、空 region set 或
拒绝都当成同一件事。

这些约定随当前编译目录返回，不依赖 harness 能否读取源码仓库。运行时没有相应条目时，
应报告当前构建不提供该算法；不要仅凭这份文档绕过目录调用旧库。

新算法的预算与约束见[使用说明](../../Algorithms/VARIATIONAL_CONTOUR_RECONSTRUCTION.zh-CN.md)。

`result_schema` 是**执行**的，但只执行两条规则：`type`，以及对象上的 `required`。
其余关键字（`properties`、`items`、`enum`、`$ref`、`format`）会被搬运、经
`iam_algorithm_describe` 公布给调用方，**但不校验**。这条边界是刻意的：本插件没有 JSON
Schema 校验器依赖，也不该自带半份标准实现——一份看起来完整的部分校验，比一份说清楚自己
停在哪的小校验更危险。两条规则抓的是真正会犯的错：声明对象却返回数组，或者改字段名之后
没改清单。`type: number` 不接受 `true`（Python 里 `bool` 是 `int` 的子类）。

## 为什么是 Python 而不是 TypeScript

`host/` 定位解释器、传递额外的 `PYTHONPATH`、spawn 并读回一个 JSON 对象。
普通构建只复制内置工作流；打包时临时放入 Python 绑定。所有的实质工作都在 `python/bridge.py`，因为每一次调用都要**一个 Python 库**——
算法的 nanobind 绑定、Mining port、流程模块——它们在 Node 侧没有等价物。搬到这边来
就是把绑定重写一遍；留在这边，这一半就只是一个进程启动器。

### 两个 Python 目录的关系

- `IAX/IAM/Host/Python/Source/` 是 nanobind 绑定源码；CMake 从 catalog 和加载模板生成 `<build>/IAX/IAM/Host/Python/iam_algorithms/`，不维护源码运行时包。
- `packages/iax/iam/algorithm-bridge/python/bridge.py` 是工具协议与程序执行入口，调用 `iam_algorithms`，不再维护一套算法绑定。
- `scripts/build.mjs host` 只构建插件 host，删除旧的 `python/vendor/`。`npm pack` 的 `prepack` 临时复制已通过独立导入验证的 `iam_algorithms` 二进制包、`iam`、共享 `iax` 和 schema，`postpack` 随即清理。打出的包仍可脱离源码树运行。

开发工作区使用 CMake 生成的包；bridge 和它启动的程序导入同一构建产物。可以用 `IAM_PYTHON_PACKAGE_DIR` 指定生成包或部署包的父目录。安装打包产物后，则从包内的 `python/vendor/` 导入。两者使用 `bridge.py` 中同一份路径顺序。

**而且它是个子进程**，理由和 `Import` 的一样：`iam_program_run` 执行的是**本仓库之外
的人写的代码**，它崩掉应该让这次工具调用失败，而不是让 agent 的会话失败。

### stdout 是协议

bridge 往 stdout 写**恰好一个 JSON 对象**，进度与拒绝写 stderr。这不是约定，是契约，
而且第一版就违反了它——流程自己的进度日志走到了 stdout，症状是一个 JSON 解析错误，
而那份文档除了开头两行中文之外完全合法。`host/python.ts` 的头注释记着这件事。

## 在 harness 里跑

```sh
cd <iax-harness 仓库>
pnpm dsh plugin --profile web add <iax-harness 仓库>/packages/iax/iam/algorithm-bridge
pnpm dsh --profile web --no-open --port 8899
```

若 profile 已安装 `@deepseek-ai/iam-mining-workspace`，它已经包含本插件的 bundle；
不要再单独添加 `@deepseek-ai/iam-algorithm-bridge`。重复 bundle 会产生两个同 ID 的
插件实例，profile 的 `config:` 可能只应用到其中一个，使 `iam_program_run`
仍被未配置的实例拒绝。移除重复的直接依赖后重启 Harness，并用
`pnpm dsh --profile web --dump-config` 确认只有一条 `iam-algorithm-bridge`
记录及其执行配置。

装完**要重启** `dsh web`：profile 的 bundle 列表是启动时读的。这个包没有 `dsh.client`，
所以没有 HMR——500ms 的轮询盯的是 `lib/client.js`，而它不存在。

`pnpm run dev:desktop` 使用独立的开发版 Desktop profile，默认位于
`iam-harness/apps/desktop/.desktop-build/development/home/profiles/desktop/`（若设置
`DSH_HOME`，则为 `$DSH_HOME/profiles/desktop/`）。Web profile 的修改不会传到
Desktop。该 profile 的 `package.json` 若已启用 `@deepseek-ai/iam-mining-workspace`，
应避免再次将 `@deepseek-ai/iam-algorithm-bridge` 列入 `dsh.profile.bundles`；在
`cordis.patch.yml` 给唯一的 `iam-algorithm-bridge` 条目配置 `programRunner`
或可信本地调试用的 `allowUnsafeExecution: true`。改完后完全退出并重新运行
`pnpm run dev:desktop`，不是重启 Web 服务。

配置项（`cordis.patch.yml` 里的 `config:`）：

```yaml
config:
  python: /usr/bin/python3            # 否则 $IAX_PYTHON，否则 python / python3
  timeoutSeconds: 300                 # 一次 iam_program_run 的上限
  pythonPath: [/extra/site-packages]  # 追加依赖路径；源码或打包绑定优先
  platformRoot: /opt/iax              # 独立安装时含 IAX/IAM/ 和 Mining/ 的目录
  programRunner: [/opt/iax/bin/iam-sandbox] # 生产环境执行用户代码的受限执行器
  workspace: /data/workspaces         # 无会话目录时的工作区根
```

## 用户流程：发现、隔离、能力封装

默认没有内置流程。`packages/iax/iam/algorithm-bridge/workflows/` 里只剩 `Examples/ByProductOre`（样板与
回归夹具，放在 `*/manifest.json` 扫不到的一层），所以一个全新工作区的
`iam_workflow_list` 是空的；第一个能力由用户在工作区封装成能力包得到。这条线决定三件事。

**发现。** 两个根，先仓库后工作区：

```
packages/iax/iam/algorithm-bridge/workflows/<名>/          workflow_source: builtin（默认没有；Examples/ 是夹具）
<工作区>/.iax/workflows/<名>/       workflow_source: workspace
```

**工作区是问出来的，不是配出来的。** harness 有 `ctx.workingDirectory`：按会话回答
这个会话在哪个目录里工作。插件的 host 半边通过一个可选接缝拿到它，`execute` 拿到的
`exec.agent` 就是那个会话：

```ts
const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
```

会话工作目录是首选边界，其次是 `config.workspace`。调用方给的 `workspace` 必须位于该边界内；
没有边界时，生产配置拒绝任意路径。`allowUnsafeExecution` 仅供可信本地调试。

`workingDirectory` 是**可选接缝而不是加载闸门**：写进静态 `inject` 就会让整个插件在
不挂会话目录的 profile 里装不上，而那正是 `headless` / `acp` 这两个最需要这些工具的 profile。
拿不到服务就退回配置，没有配置就只剩工作区里已经封装的能力包；内置根默认不发现任何东西。

**来源由「在哪儿找到的」决定，不由 manifest 自己声明**——声明的东西可以被写错或写假，
位置不能。一个流程 = 一个目录 + `manifest.json`，加一个不需要构建、不需要装包、
不需要重启 harness。

两个根里同名，或同一个根下的两个目录同名 = **拒绝，不是覆盖**。事后没人分得清哪一份
在跑；悄悄选一个就是悄悄藏掉另一个。两个都该被说出来。

**隔离。** `workspace` 来源的流程进**孙进程**跑，`builtin`（`--directory` 指向的
测试夹具）在 bridge 进程里跑：

| 来源 | 在哪跑 | 为什么 |
|---|---|---|
| builtin | bridge 进程内 | 仓库代码/夹具，有契约有测试；拒绝就是异常，直接变成值交回去 |
| workspace | 外部受限执行器中的孙进程 | 用户代码不能仅凭子进程获得文件权限隔离 |

生产环境须配置 `programRunner: ["<sandbox-wrapper>"]`。执行器收到 Python 可执行文件和参数，
并通过 `IAX_EXECUTION_WORKSPACE` 得到本次会话已校验的工作区路径；须限制文件系统、网络、
进程与资源用量。未配置时生成程序及工作区工作流默认拒绝运行。
`allowUnsafeExecution: true` 仅用于可信本地开发。桥接进程还会剔除非必要环境变量、限制输出量，
并在取消或超时时终止进程树。

测试 `a workflow found in the workspace is run in a child, not in the bridge` 就是拿一个
`raise SystemExit(7)` 的用户流程去证明这条线还在。

**程序是一个文件，不是一个目录。** 这是被实测逼出来的一条形状。在 desktop harness 的
`workspace-write` 沙箱里（用 harness 自己的 runner 复现），被限制的子进程能建目录、能往里写，
随后**删不掉**：文件删不掉（`PermissionError`），目录也删不掉（`WinError 5 拒绝访问`），
而直接在授权根里建的文件删得掉。第一版每条程序建一个目录、交给 `TemporaryDirectory` 收尾，
于是「收拾房间失败」把一次**已经跑完、输出已经拿到**的运行变成了工具调用失败——一个实现细节
吃掉了答案。现在每条程序就是临时目录里的一个文件，跑完删掉；删不掉时结果里带一个
`leftover`（`{path, reason}`），把残留说出来而不是吞掉。

受沙箱限制的会话遇到别的拒绝（写不进工作区、列不出目录）时，harness 自带
`diagnose-windows-sandbox-acl` 技能可以诊断：那是沙箱的 ACL，不是这个插件的。

**能力封装。** 两步，刻意的：

1. **留痕**：`iam_program_run` 带工作区时，把程序与退出码写进
   `<工作区>/.iax/runs/<id>/`。不这么做，程序文本只活在对话记录里，「能力封装」就等于
   「再要一次」。留痕是**尽力而为**的：写不进去时结果里是 `recorded: false` 加原因，
   运行本身照常返回——实测受沙箱限制的会话写不进 `.iax/runs` 下**新建的**目录，
   而封装需要一次留痕成功的运行。`run.json` 写好后还会向
   `<工作区>/.iax/runs/index.jsonl` 追加一行摘要，供候选发现避免全量解析。
   算法实现映射格式错误时，记录保留该诊断，即使目录库也无法初始化。
2. **封装**：`iam_workflow_freeze` 把一次成功留痕的运行 + 一份 manifest 写成
   `.iax/workflows/<名>/`。源码取自**实际跑过的那次运行**，不是调用方现在给的文本。
   `confirmed: true` 表示运行结果与验收规则已确认。`inputs` / `steps` / `acceptance` 缺一样就拒绝——一份由程序填出来的 manifest
   是一份没人意思过的 manifest（`Workflows/README.md` 立的门槛）。
   manifest 除这五节外还接受 `version` / `status` / `supersedes` / `requires_catalog` / `derived` / `consumes` /
   `produces` / `specs` / `acceptance_checks` / `acceptance_params` / `known_limits` / `deliverable`
   （含义见 `Workflows/README.md`）。**不认识的字段会被拒绝**并给出最接近的拼写：拼错的
   `acceptance_checks` 曾经能封装成功，而那条断言从未存在——"验收通过"于是成了一句没人测过的话。
   `specs.*.default` 是相对流程目录的文件；bridge 只写 `workflow.py` 与
   `manifest.json`，`capability_freeze` 会把这些默认规范一起搬进封装目录。
   工作区里从用户资料提炼出的 `.iax/specs/<domain>.report.json` 即使 manifest
   没有声明也会被搬进封装目录并写成 `specs.report.default`；lock 的
   `spec_files` 记录它的 sha256，生成的调用 SKILL 指向它，所以下一次运行读的是
   同一条要求。
   **带 `acceptance_checks` 的 manifest 必须附一份结果才能封装。** bridge 在写任何
   文件之前，用与运行时相同的受限求值器执行每条断言；任一失败即拒绝并点名 check id。
   结果默认取 `result.json`（先看运行目录，再看这次 run 记录里最新的
   `result.json` 产物），也可以用 `--result` 指定；结果须在 workspace 内，若声明了
   `capability` / `version` 还须与本次封装一致。通过后，封装的 manifest 写下
   `acceptance_evidence: {result: {path, sha256}, passed, checks}`，lock 同字段记录
   同一份证据——验收不是一句「已确认」，而是可复核的结果与哈希。
   同名替换时，整个能力目录（含规范默认文件）与旧 lock 一起归档到
   `versions/<旧版本>/`；一个停在 draft、源码哈希与版本都相同的失败封装可以在
   原版本重试，不必为了补写 lock 而升版本。封装全程持有
   `<工作区>/.iax/locks/workspace.lock`；forge 持有它时以 `--lock-held` 调用
   bridge，两者不会互相等待。

**草稿列得出来，跑不起来。** manifest 可以带 `status: "draft" | "active"`：
`iam_workflow_list` 每项返回 `status`，draft 排在 active 之后；`iam_workflow_run`
拒绝 draft，并提示「填好、先跑一次、再 freeze」。缺 `status` 的 manifest 一律按
active 处理，这是向后兼容——旧的流程与 `Examples/ByProductOre` 原样工作。
freeze 本身**保留**调用方给的状态：直接封装一份 draft manifest，结果仍是 draft；
`CapabilityForge` 的 `capability_freeze` 先以 draft 交给 bridge，锁写好后最后写
active。状态不由封装层替调用方猜。

### 发布包的完整性检查与隔离

发布出的 `python/bridge.py` 旁若存在 `publish.json`，原生运行端会以
`workflow-run --verify-package --isolate --trusted-package` 调用：

- `--verify-package` 按回执核对每个能力的 `manifestSha256` / `entrySha256`，
  并拒绝回执未列出的目录；这是完整性记录，不是签名，能发现损坏或发布后改动，
  不能阻止同时改写两侧的人。声明了 `acceptance_checks` 的流程还要求 manifest 的
  `acceptance_evidence` 通过，且与 `publish.json` 的 `workflows[].acceptanceEvidence`
  完全相同；随包的 `lock.json` 若存在，其 `acceptance` 也必须一致。结果文件不随包
  发布，所以这里复核的是证据链，不是结果字节。
- `--isolate` 让 `--directory` 找到的能力也进子进程，而不是在 bridge 进程内 `import`。
- `--trusted-package` 与 `--verify-package` 绑定：已校验的包允许没有
  `programRunner` 的子进程（进程隔离，不是文件系统沙箱）；两者缺一即拒绝。

运行前还会按 manifest 的 `requires_catalog` 与当前目录版本比较：当前版本更低时
拒绝并点名版本，而不是让一个需要新算法的能力在旧构建上碰运气。

### 验收断言在运行时执行

`iam_workflow_run` 拿到成功的 `report` 后，会执行 manifest 里的
`acceptance_checks`，把每条 verdict 追加到 `report.verdicts`，并在结果顶部给出
`acceptance: {passed, checks}`。表达式是受限方言：只允许字面量、比较、集合、
推导式、属性/下标读取，以及 `all/any/len/sorted/set/sum/min/max/abs/bool/int/float/str/isinstance`
这些名字；属性调用、导入和 `__` 名字被拒绝。检查失败是 verdict，不是工具错误——
工作流已经跑完，失败的是验收。同一条断言也是封装的门控：见上面第 2 步。

工坊封装报告规范时，manifest 的 `specs.report` 记录相对路径、版本和 SHA-256。运行器在启动工作流之前读取相应文件，校验哈希和版本。缺失、损坏或修改后的规范会拒绝启动，需要修复文件或重新封装。

显式配置 [DOCX 章节检查](../../capability-forge/README.md#校验-docx-的章节顺序) 的工作流，每次运行需返回恰好一个指定角色的工作区内 DOCX。运行器按顺序读取正文直属段落中的一级标题，识别内置 `Heading1` 样式以及在段落或段落样式中显式设置的大纲级别 0，并折叠标题中的空白。DOCX 上限为 64 MiB，正文和样式 XML 各限 8 MiB。

启用 DOCX 检查时，结果顶层的 `delivery` 给出封装规范、逐项结果与总判定。成品检查或 `acceptance_checks` 失败都会返回 `ok: false` 和 `delivery.passed: false`，并保留工作流报告与文件供排查。工作流可用独立的报告阶段执行这类检查。其他流程继续在 `acceptance` 查看 JSON 断言的结果。

## 推不出来的参数：问，不要猜

这是这一层最容易被做错的地方，所以工具说明里写死了。
平台记的是**字段名与值类型**，不记「这些数是什么意思」。参考模型里每一个字段声明的单位
都是 `1`、描述为空——包括 CU。所以「哪一列是品位」「它的数是比例还是百分数」**推不出来**，
而没有一样能猜对：把百分数列按比例读，金属量高一百倍，而表看上去毫无异样。

harness 已经有 `ask_user_question`（`packages/interaction/tool-ask-user`，走 `ctx.userQuestions`，
已经装在 web profile 里），所以链条是：

```
iam_mine_describe   →  每个列的 field_name / value_type / numeric   ← 用户能选的选项
iam_workflow_run    →  拒绝，并说清缺什么                          ← 要问什么
ask_user_question   →  带着上面的真实选项问用户                     ← 谁回答
iam_workflow_run    →  用答案重跑
```

`iam_mine_describe` 的返回里还有一条 `field_names_are_not_semantics`，把这个边界直接写在
数据里，省得模型去找不存在的语义。

**为什么不在这里替模型问**：`ask_user_question` 是**面向模型**的（它拿得到对话上下文、
用户的语言、以及该给出哪些选项），而 bridge 跑在子进程里，本来也问不了。工具能做的是
**让问题问得出来**——给出字段名，和一句「推不出来就问」。

## 工具的返回契约：值是值，不是信封

`execute` 返回**值本身**，`output.render(args, value)` 把它变成卡片上的文本块。
**不要返回 `{ content, isError }`**——那是 MCP 的信封，第一版就是这么写的，
harness 在 `content.some is not a function` 上炸了：它看见一个带 `content` 成员的对象，
当成信封收下，然后对里面的东西调了数组方法。

失败分两种，这个包按 `Import` 的成法分开：

| 情况 | 怎么走 |
|---|---|
| 流程拒绝（数据问题） | **值**：bridge 以 0 退出并给出 `{ok:false, refused:"..."}`，模型读得到、能自己纠正 |
| 答不出来（库没装、id 不存在、动词不认识） | **抛 Error**：bridge 非 0 退出，harness 把消息当成工具错误显示 |
| 退出码 0 但 stdout 不是 JSON | 也抛——那是 bridge 的缺陷，不是调用方的 |

测试同时驱动 `execute` 与 `render` 两半，就是为了这个：只读 `result.content[0].text`
的测试会把上面那个 bug **固定**成契约，而不是抓住它。

## 四个刻意的取舍

1. **不用 `defineTool`。** 它在 `@deepseek-ai/dsh-tools` 里，而这个 host 半边在运行期
   不能 import 任何 `@deepseek-ai/*` 的值：`dsh plugin add` 把包软链进一个
   `node_modules` 里只有被链插件的 profile。代价是工具自己负责入参校验——`tools.ts`
   里的 `requireString` 就是那个。
2. **没有 `Config` schema。** 同理，`@deepseek-ai/schemastery` 也 import 不了。Cordis 在
   没有 schema 时把 row 的 `config:` 原样传下去，所以字段带兜底读，类型错误在调用点
   是 TS 错误而不是加载期拒绝。
3. **没有 client 半边**，所以没有 `vendor/`、没有 `package.json` 的 `dsh.client`。
   这正是它能在 `headless` / `sdk` / `acp` 下加载的原因——那三个 profile 不挂浏览器，
   而 `Views` 那样的包在那里根本装不上。
4. **`python/bridge.py` 不编译。** 它按源码发布；构建阶段复制匹配的 Python 绑定和内置工作流。
   原生动态库仍由 `platformRoot` 下的构建产物或 `IAM_ALGORITHMS_LIBRARY`、
   `IAM_C_LIBRARY` 指定，不会凭空随 npm 包产生。

## 测试

多材料闭合轮廓插值的直接入口为
`iam_algorithms.modeling.interpolate_contours`，可通过
`iam_algorithm_search` / `iam_algorithm_describe` 查找
`geometry.section.interpolate_contours`。该入口不使用 `Library.invoke`。
输入契约、分辨率限制及实测拒绝案例见
[`SECTION_CONTOUR_INTERPOLATION.zh-CN.md`](../../Algorithms/SECTION_CONTOUR_INTERPOLATION.zh-CN.md)。

轮廓对应、周期曲线正则、
距离索引及批量查询均由正式目录暴露，目录声明 `call_kind: direct` 与
`iam_algorithms.modeling` 下的具名函数。距离查询也支持 `index.query_distances(points)`。
索引仅在当前 Python 进程有效，建树与多次查询应放在同一次程序执行内。
算法前置条件、资源限制和实测见
[`MODELING_KERNELS.zh-CN.md`](../../Algorithms/MODELING_KERNELS.zh-CN.md)。

上述六个条目（断面插值、断面重建、四个建模内核）的 `entry.doc` 已按
`geometry.polygon.boolean` 的格式写明：入口、输入结构、坐标系与单位、容差、默认值、
结果访问方式、限制和拒绝消息，并各带一段可执行 Python 示例。`iam_algorithm_describe`
直接返回这段文本，所以生成参数前先读它；不要从 `python_name`、`c_symbol` 或实验脚本
里的调用片段反推参数和单位。

```sh
node packages/iax/iam/tests/run.mjs          # 全套，含本包的 12 项
node --test packages/iax/iam/tests/bridge-tools.test.mjs
```

测试把插件挂在一个 `fakeTools()` 上，然后**调用**它的定义（含 `execute`），
所以验的是 profile 真正加载的那份产物。需要已构建的平台与
样例工作区里的 `test1.iam` 的那几项会 skip 而不是失败——
一个因为读者没编 C++ 就变红的测试，会训练人忽略红色。

### 全栈高分辨率与无损分文件

普通原生建模入口 `geometry.surface.build_contour_model` 可显式设置
`resource_profile="large"`，用临时文件映射保存全栈 binary64 分数，
保留全部迁移站点、公共界面和精确几何认证。支持 `padding=0..64`（整数，默认 2，0 也表示 2）；
large 的完整迁移表上限为 10 亿节点、80 亿分数，最多约 64 GB 分数临时文件。直接 `reconstruct_contours`
和变分求解器仍保持原预算。需要原始面片时传 `simplify=False`；
`output_layout="bundle"` 配合新的 `.iamset` 输出目录，可在整体验证通过后
按材质无损分文件：每种材质恰好一个完整 IAM，保留跨全部剖面的完整网格及原始索引，不按剖面、空间或面数再切分。
每个完整材质 IAM 现支持最多 2000 万顶点/4000 万三角形，未压缩载荷上限 1536 MiB；读写和完整回读验证使用同一计数预算。
资源边界、调用及格式见[高分辨率说明](../../Algorithms/docs/large_contour_models_20261116.zh-CN.md)。
内存布局、分页分配及完整重放测量见[内存优化记录](../../Algorithms/docs/contour_memory_optimization_20261116.zh-CN.md)。
