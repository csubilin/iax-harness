---
kind: upgrade-guide
description: "IAX 模型分析须在同一轮内完成发现，通用模型执行被禁用，公共 Python 须配置隔离启动器。"
---

# 通过任务发现运行 IAX 分析

[English](guide.md) | 中文

## 变更

在标准 IAX 配置中，模型调用旧分析执行工具时会收到 `IAX_ANALYSIS_DISCOVERY_REQUIRED`。先用 `iax_analysis_discover` 匹配接口，再在同一轮用 `iax_analysis_run` 执行。公共 Python 工具要求在 `iax-algorithm-catalog` 配置行指定 `isolatedProgramRunner`。IAM 启动器环境变量无法启用公共 Python 执行。

标准 IAX 也会拒绝模型调用通用 Shell、工具程序执行和终端工具。`grep` 须指定会话工作区内的一份本地常规文件。自定义 Python 启动器会同时收到 `workspace_path` 和所选的 `project_path`。

## 迁移

1. 更新模型工作流，向 `iax_analysis_discover` 提交分析目标和本地工程。在同一轮将返回的 `task_id`、匹配接口及其参数传给 `iax_analysis_run`。
2. 如果需要组合 Python 程序，配置实现 [IAX 程序协议](../../../../packages/iax/algorithm-catalog/README.zh.md#compose-local-algorithms-in-python)的本地启动器，并限制读取、写入和网络访问。
3. 在新会话中确认匹配接口返回 `iax.model-corpus/1` 结果，且模型直接调用旧入口时收到 `IAX_ANALYSIS_DISCOVERY_REQUIRED`。
4. 将整个工作区的内容搜索改为先用 `glob` 查找名称，再用 `grep` 搜索指定的非几何文件。几何分析通过本地发现入口验证。
