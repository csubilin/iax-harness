---
description: "在 Harness 中发布和运行公有或工作区私有的 IAX 固化功能。"
kind: "package-reference"
---

# @deepseek-ai/iax-frozen-functions

[English](README.md) | 中文

## 概要

将 IAX 固化流程发布为公有或工作区私有功能。无需大模型即可查看依赖、启动功能和填写参数。

## 目录

- [使用本包](#use-this-package)
- [实现说明](#understand-the-implementation)
- [开发说明](#dev-note)
- [模型体验](#model-experience)
- [已知限制与待办](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

IAX 平台组合包为 Web 和 Desktop 加载此 Host 与 Client 插件。对话框上方的**固化功能**栏显示公有功能和当前本地工作区的私有功能。功能栏支持横向滚动，功能增多时可搜索。新会话页面可以在会话建立前列出并运行公有功能。

在工作区打开**发布**并选择已启用的固化流程。预览会显示可选的发布范围、已提供的参数，以及检测到的模型或网络依赖。选择**私有**时，功能只供当前工作区使用。选择**公有**时，此 Harness 安装中的所有工作区均可使用。发布会复制当前流程及其辅助文件，记录源代码哈希，并根据标题和名称生成图标。检测到工作区依赖时会拒绝公有发布，固化的路径参数也属于此类依赖。可将依赖工作区的数据改成运行时参数，再固化修订后的流程并发布。

点击功能后，填写剩余参数即可本地运行。如果当前会话已配置可用的模型路由，也可将请求连同已填写的值加入对话草稿。发送后，助手会查看参数声明，询问无法推断的值。本地执行无法使用依赖模型的 SKILL 等能力，运行前会显示该流程的具体限制。无会话时运行公有功能会使用独立的本地输出目录，结果中会返回该目录的路径。

<a id="understand-the-implementation"></a>
## 实现说明

插件提供 `iax_function_publish`、`iax_function_list` 和 `iax_function_run`。调用 `iax_function_publish` 时传入 `preview: true` 可先检查流程。该工具也接受 `frozen_parameters`，用来固化经过验证的覆盖值。两种发布方式都会采用声明中的默认值与唯一枚举值。具体执行以已启用流程中的程序为准。需要移除 AI 步骤时，用确定性代码或显式输入替换，重新固化后再预览。

私有功能保存在 `<workspace>/.iax/functions`。公有功能的存储位置依次取 `publicRoot`、`$IAX_FUNCTIONS_DIR`、`<home>/iax/functions`。HTTP 路由仅供所有者访问，并使用会话 ID 在 Host 上定位工作区。列出功能和直接执行可以跳过模型目录。助手操作会单独用模型目录检查会话选择的路由。模型目录反映配置，端点调用失败会显示在对话中。

运行时通过 IAM AlgorithmBridge 使用部署配置的程序沙箱。`python`、`pythonPath`、`bridge`、`platformRoot`、`programRunner` 与 `timeoutSeconds` 用于配置运行器。自定义 `bridge` 必须支持 `workflow-run --published-function`。`allowUnsafeExecution` 用于可信的本地开发环境。请求关闭时会沿 IAM bridge 的取消机制停止运行。

<a id="dev-note"></a>
## 开发说明

源码测试覆盖发布存储、工具和 HTTP 处理器。无密钥的 Web 冒烟用例通过交付的 profile 启动，并操作浏览器对话框。

<a id="model-experience"></a>
## 模型体验

### 固化功能

#### 模型能看到什么

`iax_function_publish` 和 `iax_function_list` 提供参数声明、发布资格和离线检查结果。`iax_function_run` 按清单中的顺序返回缺失必填值对应的问题。模型通过工具结果或用户主动发送的助手请求获得功能信息。图标仅供浏览器清单使用。

#### Token 影响

工具声明在组装后的 profile 中可用。助手通过显式调用列出与运行工具的结果获取功能详情。

#### KV Cache 影响

发布或刷新功能库不会修改模型请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与待办

- 公有化和离线报告基于对流程清单、复制的源文件和固化参数的静态检查。程序动态引入的依赖应在源清单中声明为 `workspace_bound`、`ai_dependencies` 或 `network_dependencies`。
- 本地运行器可以尝试执行带有限制提示的流程，其实际网络访问由工作流与部署沙箱控制。
