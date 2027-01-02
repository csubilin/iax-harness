# IAM algorithm runtime

`@deepseek-ai/iam-algorithm-runtime` is the opt-in execution layer beside the algorithm catalog. It registers:

| Tool | Does |
|---|---|
| `iam_program_run` | runs generated Python in the configured program runner and records the run under `<workspace>/.iax/runs` |
| `iam_workflow_list` | lists the built-in and workspace workflows with their status and input requirements |
| `iam_workflow_run` | runs one workflow, answers `needs_input` questions, and returns its report |
| `iam_workflow_freeze` | freezes a recorded run and manifest into a named workflow |

The Python half, the launcher and the workflow format live in `@deepseek-ai/iam-algorithm-bridge`; this package is the row that exposes them. A profile that mounts the bridge without this package gets discovery, describe and `iam_algorithm_run` (built-in algorithms directly, workspace algorithms in the configured runner) but not generated-program or workflow execution.

Configuration is the bridge row's execution subset: `python`, `pythonPath`, `programRunner`, `allowUnsafeExecution`, `timeoutSeconds`, `platformRoot` and `workspace`. The same `IAM_BRIDGE_SCRIPT` and `IAM_BRIDGE_PYTHON` variables the packaged Desktop sets apply here.
