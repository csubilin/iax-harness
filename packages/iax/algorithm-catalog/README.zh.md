---
description: "通过共享工具查找和运行本地 IAM、IAC 和 IAA 算法。"
kind: "package-reference"
---

# IAX 算法目录

[English](README.md) | 中文

## 概述

通过同一组工具查找、描述和运行本地平台算法。每次调用选择矿山、土木或建筑领域。各领域分别控制模型可用的操作和量测字段。

## 目录

- [使用本包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制和后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用本包

[IAX 平台组合包](../../bundle/iax/README.zh.md)将本插件和领域桥接一起挂载。自定义 profile 可配置 `@deepseek-ai/iax-algorithm-catalog` 的 Cordis 行，并挂载所需的领域桥接。领域桥接缺失时，目录会报告该领域不可用。

任务级分析先调用 `iax_analysis_discover`，用一句工程目标或工程类型匹配直接接口；只有返回的接口才会被 `iax_analysis_run` 接受。没有直接接口时，发现结果改为返回少量可组合基础算法说明，并创建只允许这些算法的 compose 任务；任务绑定调用 Agent、工程文件和文件版本，过期或工程变化后失效。共享执行工具在默认配置下同样要求先完成任务匹配；`requireTaskGrant: false` 可用于只验证低层共享工具的测试配置。

### 量测工程几何

`iax_geometry_measure` 接收会话工作区内的一份工程和该工程中的对象 ID。工程文件扩展名决定使用哪个领域的算法。结果包含标量、单位和计算方法。IAM 通过高程采样估算地表方量，并报告样本覆盖率。IAC 在两张 TIN 的共同覆盖范围内积分。两个领域都用 `cut_m3`、`fill_m3` 和 `common_m2` 返回挖方量、填方量和共同覆盖面积。

| 量测 | 工程类型 | 对象引用 |
| --- | --- | --- |
| `distance` | `.iam`、`.iamh` | 两个对象 ID。可选 `tolerance_m` 会影响 `within_tolerance` 判定。 |
| `surface-difference` | `.iam`、`.iamh`、`.iac`、`.iach` | 现状和设计地表 ID。 |
| `pipe-quantities` | `.iac`、`.iach` | 管网和管段 ID。 |
| `resource-quantities` | `.iaa`、`.iaah` | 构件类别和 ID。 |

<a id="compose-local-algorithms-in-python"></a>
### 用 Python 组合本地算法

单项目录算法无法回答分析任务时，可调用 `iax_program_run`。提供 Python 源码、会话工作区内的一份现有工程，以及需要返回的数值或布尔量测名称。工程扩展名决定所属领域。程序可以使用 `project_path`、`scratch_dir` 和绑定到 `algorithms` 的领域模块，并将所需标量赋给 `metrics`。

在 `iax-algorithm-catalog` 配置行设置 `isolatedProgramRunner` 来启用执行。该值是以可信本地启动器绝对路径开头的参数列表。可选的 `programTimeoutMs` 和 `programTerminationMs` 控制执行和终止期限。启动器须以只读方式挂载所选工程，只额外提供受信任的解释器和平台文件，将写入限制在专用临时目录，禁用网络，并负责终止整个 Python 进程范围。已有 IAM ACL 启动器只限制写入。配置未指定隔离启动器时，工具拒绝运行 Python。

启动器从标准输入读取一个 `iax.program-run/1` JSON 对象，其字段为 `schema`、`domain`、`project_path`、`workspace_path`、`code` 和 `metrics`。在已安装所选领域绑定的沙箱中运行包内的 [Python 执行脚本](python/program.py)。将 `project_path` 改为沙箱内文件路径，移除 `workspace_path`，并从专用临时目录启动脚本。成功时返回零状态码，并在标准输出写入一个包含 `schema` 和 `metrics` 的 JSON 对象。失败时返回非零状态码。工具丢弃子进程诊断，只接收请求中指定的有限数值和布尔值。

<a id="linux-bubblewrap"></a>
### Linux Bubblewrap 启动器

包内的 [Bubblewrap 启动器](python/bubblewrap_runner.py)使用专用的只读运行时根目录、单份工程的只读副本、私有临时目录、独立网络命名空间，以及阻止创建套接字的系统调用过滤。将 `isolatedProgramRunner` 配置为 `[/usr/bin/python3, /absolute/path/to/bubblewrap_runner.py, --bwrap, /usr/bin/bwrap, --runtime-root, /absolute/path/to/iax-runtime]`。使用非特权账户、支持 `--disable-userns` 的 Bubblewrap，以及安装了 libseccomp 并允许使用用户命名空间的 Linux 主机。运行时根目录须包含 `/usr/bin/python3` 及其系统库、安装在 Python 标准导入路径上的所需 IAM、IAC 或 IAA 绑定，以及空的 `dev`、`proc`、`input` 和 `scratch` 目录。运行时根目录不得包含宿主挂载、套接字或凭据。

默认单份工程上限是 256 MiB，临时空间上限是 64 MiB。可通过 `--project-bytes` 和 `--scratch-bytes` 调整。工程的附属文件留在沙箱外。在 Linux 上运行 `IAX_BWRAP_TEST_RUNTIME=/absolute/path/to/iax-runtime python3 -B packages/iax/algorithm-catalog/tests/bubblewrap_runner_test.py`，可验证已安装三个领域绑定的运行时。Windows 和 macOS 需要另行配置启动器。

<a id="model-experience"></a>
## 模型体验

### 工具声明和结果

#### 模型看到的内容

任务分析先调用 `iax_analysis_discover` 获取匹配的接口、参数 schema 或基础算法说明，再在同一对话轮内通过 `iax_analysis_run` 执行匹配接口或为所选领域组合 Python 程序。执行成功后返回 `iax.model-corpus/1` 摘要。默认配置会将模型对旧分析执行工具的调用引导至任务发现。可信的兼容配置可设置 `requireTaskGrant: false` 直接使用旧入口。

#### Token 影响

每次搜索限定在一个领域。执行和量测返回有界指标，程序响应省略 Python 标准输出和标准错误中的诊断。

#### KV 缓存影响

工具声明在调用之间保持稳定。返回结果取决于所选领域和操作。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制和后续工作

- **共享操作。** 矿山提供能返回摘要的内置算法。土木提供平均端面积土方、双 TIN 土方和管段量测。建筑提供单项资源量测。土木和建筑共享调用读取会话工作区内的工程文件，并返回允许披露的标量。
- **受保护的配置。** 专用模型保护补丁沿用已有的受限工具集。
- **算法包负责目录。** 缺少构建产物或解释器不匹配时，桥接会报告失败。
- **程序结果。** 公共程序工具只返回量测值，临时文件不保留。IAM 运行记录和工作流冻结由 IAM 运行层负责。
- **Python 隔离。** 启动器负责限制文件访问和网络。组合程序的执行脚本按目录匹配结果提供 Python 算法绑定。Python 包装层不负责执行操作系统权限限制。公共执行器不读取 IAM 启动器或非隔离执行的环境变量。
- **原始工程数据留在本地。** 智能体搜索省略标记为 `localOnly` 的操作，描述和执行会按实际目录条目拒绝这些操作。智能体也不能调用句柄的 `document`。本地宿主调用方仍可执行这些操作。
- **关键词按字面匹配。** 查询中的每个词都需要出现在目录条目中。
- **每次调用都读取目录。** 当前 Python 进程响应查询，下一次调用可看到目录变化。
- **进程重启后重新打开句柄。** 超时、取消或崩溃后，桥接从原路径或文档重新打开已有句柄。无法重新打开时提示调用方重开。
- **调用串行处理。** 每个领域进程一次处理一个请求，其他请求排队等待。
- **任务授权边界。** 默认要求先发现再执行共享分析工具；`requireTaskGrant: false` 仅用于低层共享工具测试。旧域名前缀分析工具只通过 `legacyTools: true` 显式启用并在正式组合包关闭；IAM 运行时仍保留按需加载的程序和工作流工具，以维持运行记录与工作流冻结能力。

<a id="dev-note"></a>
### 开发备注

[路由插件](src/router.ts)负责领域注册和工具分派。[目录辅助函数](src/index.ts)基于原有的 Python 会话创建土木和建筑提供者。领域桥接负责解释器、包路径、原生 schema 和允许披露的字段。
