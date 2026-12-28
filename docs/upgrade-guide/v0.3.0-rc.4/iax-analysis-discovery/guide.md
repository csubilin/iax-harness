---
kind: upgrade-guide
description: "IAX model analysis requires same-turn discovery, general model execution is blocked, and public Python requires an isolation launcher."
---

# Run IAX analysis through task discovery

English | [中文](guide.zh.md)

## Change

In standard IAX profiles, model calls to older analysis execution tools return `IAX_ANALYSIS_DISCOVERY_REQUIRED`. Match an interface with `iax_analysis_discover` and run it with `iax_analysis_run` in the same turn. The public Python tool requires `isolatedProgramRunner` on the `iax-algorithm-catalog` row. IAM launcher environment variables cannot enable public Python execution.

Standard IAX also refuses model calls to general Shell, tool-program execution and terminal tools. `grep` requires one local regular file in the Session workspace. Custom Python launchers receive `workspace_path` along with the selected `project_path`.

## Migration

1. Update model workflows to pass the analysis goal and local project to `iax_analysis_discover`. Pass the resulting `task_id`, one matched interface and its arguments to `iax_analysis_run` in the same turn.
2. For Python composition, configure a local launcher that implements the [IAX program protocol](../../../../packages/iax/algorithm-catalog/README.md#compose-local-algorithms-in-python) and confines reads, writes and network access.
3. In a new Session, verify that the matched interface returns an `iax.model-corpus/1` result and that a direct model call through the old entry returns `IAX_ANALYSIS_DISCOVERY_REQUIRED`.
4. Replace workspace-wide content searches with `glob` followed by `grep` on a named non-geometry file. For geometry, verify that analysis uses the local discovery path.
