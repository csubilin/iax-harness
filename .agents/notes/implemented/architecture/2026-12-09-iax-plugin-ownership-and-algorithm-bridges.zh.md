# Agent Note: IAX 插件按作用域归属，IAC/IAA 桥接原生目录

Status: implemented

[English](2026-12-09-iax-plugin-ownership-and-algorithm-bridges.md) | 中文

## 问题

侧栏品牌、能力工坊与应用发布原先都归在矿山组下。它们都不读取矿山数据：品牌占用平台槽位，工坊把一次留痕运行变成一个能力目录，发布器把选中的目录连同基础可执行文件复制出去。土木与建筑 profile 想组合它们就必须同时安装矿山 bundle，目录也让共享层看起来像某个领域私有。

IAC 与 IAA 暴露了固定的原生工具，却没有算法目录。模型无法发现一个操作、阅读它的契约或按 id 运行它，适配器的 provider 选择与回退也不可达。IAM 有 `algorithm-bridge`，但它的目录是 IAM 的 Python 算法库与工作流格式；把这个包搬过去并不会给土木或建筑一个目录。

## 决策

平台级插件直接放在 `packages/iax/` 下：`brand`、`capability-forge` 与 `app-publisher`，包名为 `@deepseek-ai/iax-*`。`packages/bundle/iax` 中的 `@deepseek-ai/iax-platform-workspace` 一次性插入这三行；随产品交付的 web 模板与 Desktop 包闭包把它与 `@deepseek-ai/iax-views` 并列，`createPluginProfile` 会把它补进既有的 IAX 组合。`@deepseek-ai/iam-mining-workspace` 现在只插入矿山与图件的五行：import、render、views、algorithm bridge 与 repository。

`@deepseek-ai/iax-algorithm-catalog` 是领域桥接共用的 harness 半边。它按插件实例保留一个 Python 子进程，导入该领域的 nanobind 包，读取 `Library().catalog`，并按条目声明的路由运行：`call_kind: direct`（IAA/IAC 的默认值）调用生成的 `python_direct` 函数，把操作输入作为原生关键字参数传入；`call_kind: invoke` 或没有该字段的目录则调用 `Library().invoke(id, arguments)`。它把无效参数映射为 `ToolArgsError`、执行失败映射为 `HarnessError`，并构建 `search`、`describe`、`run` 与 `handle` 四个工具。handle 工具打开、关闭或读取原生工程句柄（Architecture 为 `ArchitectureProject`，Civil 为 `CivilProject`）；run 的 `arguments.$handle` 在该快照上执行工程操作，常驻进程让句柄跨调用存活。进程重启后会按打开请求重放已确认的句柄，因此超时或崩溃不会静默使其失效。describe 或 run 的未知 id 返回拒绝（describe 附带最近 id），运行时缺少必填输入返回 `needs_input` 问题，status 3 的拒绝作为值返回，沿用 IAM 桥接的回答形状。领域负责提供解释器与包目录，并把目录条目关联到固定操作的 JSON Schema；计算仍留在 C/C++。

`@deepseek-ai/iac-algorithm-bridge` 导入合并后的 `iac_algorithms` 包，该包把路线与工程操作放在一个目录里并按 id 自动路由。`@deepseek-ai/iaa-algorithm-bridge` 导入 `iaa_algorithms`。两者都用 `entry.operation` 完成 describe 与运行前的参数校验，provider 选择与回退都留在包里。Civil 响应保留数值型 `revision`，由宿主还原为固定工具使用的 64 位源字符串。

工坊与发布器仍是共享包，但它们操作的仍是 IAM 工作流与应用格式；土木与建筑目前还没有工作流或应用发布格式。IAM 的发现桥接留在矿山组，生成程序与工作流的执行工具移到独立的 `iam-algorithm-runtime` 行，因此 profile 可以只挂载发现而不暴露代码执行面。IAM 的桥接直接运行内置算法，工作区算法仍走配置的执行器；其他领域既没有程序执行器，也没有工作流格式。

## 备选方案

**把三个插件继续留在矿山组。** 这样 profile 布局不变，但土木与建筑 profile 不安装矿山 bundle 就用不上这些行，目录也会继续把平台级行为说成某一个领域的行为。每增加一个领域，归属成本都会增长。

**把品牌、工坊与发布器复制到每个领域组。** 每个领域各有一份包，但品牌槽位是单占位的，工坊与发布器也会在多份副本之间漂移。共享视图宿主已经因为同样的原因合并过。

**目录改用固定的 TypeScript 工具定义。** 第一版 harness 实现就是这么做的，因此不需要改原生侧。它复制了操作清单，够不到 provider 选择与回退，也会与算法构建漂移。后来先换成可执行文件目录协议，再换成 Python 包。

**直接启动原生适配器可执行文件。** 这条在 Python 包之前落地：search/describe 读取 `catalog`，run 在 `IacAlignmentTool`、`IacProjectTool` 与 `IaaProjectTool` 上调用 `run_algorithm`。它能工作，但用户选择 Python 包作为唯一的发现/调用层，于是算法仍留在 C/C++，harness 每个领域只对一个表层说话。可执行文件仍是固定工具的表层。

**由每个领域 bundle 各自插入共享行。** 这样可以少一个组合包，但两个领域同时安装时会把同一批单占位槽位和全局工具名注册两次。单独列出一次的共享组合包，正是共享视图宿主已有的形状。

## 影响

- 需要矿山插件的 profile 现在还要安装 `@deepseek-ai/iax-views` 与 `@deepseek-ai/iax-platform-workspace`；只需要工坊或发布器的 headless profile 直接安装共享组合包。
- 三个插件的包名从 `@deepseek-ai/iam-*` 变为 `@deepseek-ai/iax-*`，矿山 bundle 也不再携带它们的行。web 模板的迁移元组会把共享组合包补回已交付的 profile。
- IAC 与 IAA 获得算法发现与按 id 执行的能力，provider 选择留在原生侧。它们仍不执行生成程序、不冻结工作流、不发布应用。
- 桥接要求领域 Python 包以及与其扩展构建匹配的解释器。未构建或不匹配的包会让目录读取明确失败，而固定的 `iac_*` 与 `iaa_*` 工具仍可用。
- 共享包仍是 fork 私有：它们被打进 Desktop 安装包，不对外发布。
- 共享的 `algorithm-catalog` 辅助包本身不注册任何内容，因此一个 profile 只会得到其领域桥接构建的三个工具。

## 测试

`pnpm run test:iax` 覆盖迁移后的包、IAM 发现桥接与执行运行时、目录库与两个领域桥接。IAM 套件报告 328 个测试，274 pass，54 个因缺少原生构建跳过，0 fail；目录与桥接套件通过，其中集成用例在未设置 `IAA_PYTHON_PACKAGE_DIR`/`IAC_PYTHON_PACKAGE_DIR` 与 `IAX_PYTHON` 时跳过。目录桥接测试覆盖 direct 条目经生成函数运行、invoke 与旧目录回退、status 3 拒绝作为值返回、常驻进程为后续调用保留工程句柄，以及超时重启进程后重放已打开的句柄；领域套件打开真实工程句柄、在句柄上运行操作、从文档克隆 Architecture 句柄，并确认关闭后的句柄会拒绝。IAM 桥接测试包含一个假 Python 包用例，覆盖内置算法运行（含 invoke 标志为 false 的 direct 条目）、检索路由、原生参数拒绝、禁用 invoke 条目、`needs_input`、describe/run 拒绝与公开目录查找。IAA 桥接用 `iaa_algorithms` 验证（14 个目录条目、describe 关联、成功运行 `iaa.project.describe`、未知 id 与缺少参数被拒绝）。IAC 桥接用 `iac_algorithms` 验证（44 个条目、describe 关联、`iac.project.inspect`、revision 保留为字符串）。仓库中包依赖、生成的 config 与 plugin 目录、README 章节、Markdown 链接以及本次涉及的双语配对门禁均通过。

## 相关文档

- [IAM 矿山插件只保留一处源码](2026-11-25-iam-plugins-single-source.zh.md)——本笔记修订了它对三个平台级插件的源码归属。
