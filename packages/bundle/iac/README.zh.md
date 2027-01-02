---
description: "civil-workspace 组装组合包：一次 profile 安装就把 IAX 工作空间的土木工具面带入 dsh --profile 表层。"
kind: "package-bundle"
---

# @deepseek-ai/iac-civil-workspace

[English](README.md) | 中文

## 概述

安装本组合包等于装齐土木工作空间的工具面：路线、工程检查与编辑、测点验收、地形、土方、出图与 IFC 导出，均以 `iac_*` 工具提供，外加 `.iac`/`.iach` 三维预览。本包自身不含代码；`cordis.patch.yml` 插入 `iac-alignment`、`iac-algorithm-bridge` 与 `iac-views` 三行，由这些插件包拥有工具与视图。桥接在合并后的 Python `iac_algorithms` 目录之上提供 `iac_algorithm_search`、`iac_algorithm_describe`、`iac_algorithm_run` 与 `iac_algorithm_handle`，并关联路线包的固定 schema；handle 工具打开一份原生 `CivilProject` 快照，后续运行复用它。共享视图宿主与二维页面是独立组合包 `@deepseek-ai/iax-views`，随产品交付的 profile 与本组合包并列安装。`file:` 依赖只适合本地源码安装；发布到制品库时需要改为版本依赖。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

### 安装到 profile

```sh
pnpm dsh plugin --profile web add link:<harness>/packages/bundle/iac
```

`file:` 依赖随安装进入 profile，补丁再插入 `iac-alignment` 行。安装前先构建插件包和两个原生适配器：`IacAlignmentTool` 负责路线查询，`IacProjectTool` 负责工程操作。插件读取 `IAC_ALIGNMENT_TOOL` 与 `IAC_PROJECT_TOOL`，也可在配置条目设置 `executable` 与 `projectExecutable`；打包后的 Desktop 会自动设置这两个变量。只有配置了工程程序时，工程工具才会注册。

随产品交付的 `web` profile 模板已包含本组合包和共享视图包 `@deepseek-ai/iax-views`，因此全新的 Desktop 或 `dsh web` profile 会在矿山工具旁同时得到土木工具。直接安装本组合包的 profile 还需把 `@deepseek-ai/iax-views` 加入包列表；土木视图域向该宿主注册。

### 得到什么

插入三行：来自 `@deepseek-ai/iac-alignment` 的 `iac-alignment`、负责检索、描述与运行的 `iac-algorithm-bridge`，以及土木预览 `iac-views`。共享视图宿主 `iax-views` 是独立组合包，由随产品交付的 profile 与本组合包并列安装。固定操作的参数与结果结构由路线包自己的 README 负责，桥接把它们关联到 Python 目录。

-----

<a id="understand-the-implementation"></a>
## 了解实现

`src/index.js` 只有一句 `export {}`；`dsh.bundle.patch` 指向的 `cordis.patch.yml` 就是本包的全部实质。补丁只插入三行。各插件包带有内容相同的补丁，因此也可直接安装；profile 只列本组合包或这些插件包，不要同时列出。

-----

<a id="further-exploration"></a>
## 进一步探索

- [土木插件](../../iax/iac/README.zh.md)——本层安装的工具面。
- [共享 IAX 插件](../../iax/README.zh.md)——各领域共用的视图宿主、品牌、工坊与发布器。
- [矿山与图件插件](../../iax/iam/README.md)——同级领域组。
- [组合包索引](../README.zh.md)——其他组合包及各自组合的内容。

-----

<a id="model-experience"></a>
## 模型体验

通过 `iac-alignment` 与 `iac-algorithm-bridge` 行间接产生影响，由这些插件包负责其模型可见行为。

#### KV Cache 影响

组合包本身不添加任何请求前缀；插入的插件包负责各自的缓存影响。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **组合包只适合检出内安装**——`file:` 依赖只能从本地源码检出安装；发布到制品库时须改为版本依赖。
- **必须先构建平台**——缺少 `IacAlignmentTool`、`IacProjectTool` 及插件构建产物时，工具无法作答。
- **预览依赖共享视图包**——`iax-views` 拥有路由表与二维页面，是独立组合包；`iac-views` 只贡献土木领域描述符和随包 vendor 的 wasm。
- **清单记录意图，不执行安装**——`packages/iax/iac/manifest.json` 记录土木包的类别、来源与状态；在那里登记一个包并不会把它加入本组合包。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

**为什么用 JavaScript 而不是 TypeScript。** 这个包里没有任何逻辑。别的包要编译是因为它们有代码；为了产出 `export {}` 而养一个构建脚本，是在为一个空的东西付维护成本。如果它将来长出 `apply()`，就按邻居的样子改成 TypeScript。

**新增模块时。** `packages/iax/iac/manifest.json` 是土木清单：插件包、类型、来源、状态都记在那里。新增一个包时先在那里登记一行，再决定要不要进这个 bundle——进 bundle 意味着「有土木工作空间的场景都需要它」，而不是「它已经能用了」。

</details>
