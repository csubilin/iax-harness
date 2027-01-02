---
description: "IAX 共享组装组合包：一次 profile 安装就把侧栏品牌、能力工坊、发布应用、功能与算法洞察报告器带入 dsh --profile 表层。"
kind: "package-bundle"
---

# @deepseek-ai/iax-platform-workspace

[English](README.md) | 中文

## 概述

安装本组合包等于装齐平台级 IAX 插件：侧栏品牌、能力工坊、发布应用、功能，以及算法洞察报告器与其 Client 面。本包自身不含代码；`cordis.patch.yml` 插入 `iax-brand`、`iax-capability-forge`、`iax-app-publisher`、`iax-frozen-functions`、`iax-algorithm-insights` 与 `iax-algorithm-insights-client` 六行，每行所属的包负责该插件。三个领域组合包——`@deepseek-ai/iam-mining-workspace`、`@deepseek-ai/iac-civil-workspace` 与 `@deepseek-ai/iaa-architecture-workspace`——安装读取各自原生数据的工具与视图。共享视图宿主与二维页面是独立的 `@deepseek-ai/iax-views` 组合包。`file:` 依赖只适合本地源码安装；发布到制品库时需要改为版本依赖。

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
pnpm dsh plugin --profile web add <harness>/packages/bundle/iax
```

随产品交付的 `web` profile 模板会把本组合包与 `@deepseek-ai/iax-views` 及三个领域组合包并列列出，因此全新的 Desktop 或 `dsh web` profile 无需单独安装。只有自行组装 profile 时才需要直接安装。

### 得到什么

IAX 默认配置支持普通会话、工作区工具和常规智能体预设，同时关闭视图自动通知、模型生成标题和 DeepSeek 会话日志上传。点击**学习近期操作**时才发送精简证据。将几何文件和任务清单放在工作区，使用 `/iax-geometry` 在本地运行，整个过程不调用模型。 [几何任务](../../iax/iam/algorithm-bridge/README.md#local-geometry-jobs)

<a id="use-model-data-protection-for-geometry"></a>
### 为几何任务启用模型数据保护

在保存项目数据的机器上启动专用 IAX Web 实例。

```sh
pnpm dsh web --patch ./packages/bundle/iax/model-protection.patch.yml
```

在受保护的实例中开启新会话。在本地视图打开图纸或选中图元，然后在输入框描述任务。模型可以逐页查询图元类别统计，也可以运行[已准备的本地几何任务](../../iax/iam/algorithm-bridge/README.md#local-geometry-jobs)。补丁限制工具和模型请求，并关闭会话日志和反馈上传。普通会话的通用工具可以把工作区内容发给模型。任务描述本身也必须留在本机时，使用本地命令。

插入的行：`iax-brand`（侧栏图标与名称）、`iax-capability-forge`（六个 `capability_*` 工具）、`iax-app-publisher`（`iam_app_publish`、`dsh app publish` 命令，以及侧栏发布应用对话框背后的 `/iax-app-publisher` 路由）、`iax-frozen-functions`（`iax_function_*` 工具、`/iax-functions` 路由、带功能发布与发布应用操作的 `sidebar.sections` 列表与对话框上方的结果提示），以及 `iax-algorithm-insights` 与其 Client 行（报告器、outbox、`algorithm_report` 工具、三个命令、设置 → 通用 → 数据行与工具卡片报告操作）。打包后的 Desktop 通过环境变量指定工坊的 Python 半边与发布器的源码树；源码检出则回退到同级的 IAX 构建。报告器在部署指定 endpoint 前只写本地；桌面端可在 **应用 → 共享洞察主机…** 中设置 endpoint 与只写 token。

-----

<a id="understand-the-implementation"></a>
## 了解实现

`cordis.patch.yml` 组装常规 IAX 插件。 [`model-protection.patch.yml`](model-protection.patch.yml) 在这些配置之上应用。也可以直接安装各插件包，同一行在 profile 中只安装一次。

-----

<a id="further-exploration"></a>
## 进一步探索

- [共享 IAX 插件](../../iax/README.zh.md)——本层安装的插件，以及领域桥接共用的目录库。
- [矿山组合包](../iam/README.zh.md)、[土木组合包](../iac/README.zh.md)与[建筑组合包](../iaa/README.zh.md)——与本层并列的领域层。
- [组合包索引](../README.zh.md)——其他组合包及各自组合的内容。

-----

<a id="model-experience"></a>
## 模型体验

通过每条插入行所属的包间接产生影响，由各包负责其行的模型可见行为。

#### KV Cache 影响

组合包本身不添加任何请求前缀；每条插入行所属的包负责各自的缓存影响。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **组合包只适合检出内安装**——`file:` 依赖只能从本地源码检出安装；发布到制品库时须改为版本依赖。
- **必须先构建平台**——缺少品牌、工坊、发布器与洞察包的构建产物时，相应功能无法使用。
- **工坊与发布器仍使用 IAM 格式**——能力是 `.iax/workflows` 目录，发布的应用围绕 IAM 基础可执行文件。包是共享的，但土木与建筑数据目前还没有工作流或应用发布格式。
- **视图宿主是独立的**——本组合包不插入视图行；profile 还需要 `@deepseek-ai/iax-views` 与一个领域组合包才有页面。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

**为什么另设共享组合包，而不是把行放进领域组合包。** 这些行是 `kind: 'single'` 或注册全局工具名。由两个领域组合包各自插入会在两个领域同时安装时重复注册；单独列出一次的共享组合包，与共享视图宿主已有的形状一致。

**新增平台级模块时。** 把包注册在 `packages/iax/` 下，再把它的行加到这里。读取某一个领域原生数据的模块应放进该领域的组合包。

</details>
