# IAA algorithm bridge

`@deepseek-ai/iaa-algorithm-bridge` exposes the Architecture algorithm catalog to a Harness profile as three tools:

| Tool | Reads | Does |
|---|---|---|
| `iaa_algorithm_search` | the Python package catalog | returns short entries (`id`, `operation`, `brief`, `route`) whose id, operation, title, summary or route contains every query word; `operation` restricts the list |
| `iaa_algorithm_describe` | the catalog entry | returns the catalog contract (inputs, limits, preconditions, route, result schema id) and the fixed operation's argument/result JSON Schemas |
| `iaa_algorithm_run` | the Python package | invokes the id with its arguments, so provider selection and fallback stay in the package |
| `iaa_algorithm_handle` | an Architecture project file or document | opens, closes or reads a native `ArchitectureProject` handle; a `$handle` key in a run's arguments runs a project operation on that snapshot instead of `project_path` |

## The Python child

The host keeps one Python child per plugin instance. It imports `iaa_algorithms`, reads `Library().catalog`, and runs the route the entry declares: `call_kind: direct` (the default) calls the generated `python_direct` function with the operation inputs as native keyword arguments, while `call_kind: invoke` calls `Library().invoke(id, arguments)`. The C/C++ libraries own computation; the Python package owns discovery, the generated direct API, the native project handles and invocation.

An `ArchitectureProject` handle owns one validated snapshot, so the source file may be removed after opening. Open it from a file or a project document with `iaa_algorithm_handle`, put its id in a run's top-level `arguments.$handle`, and close it when done; `document` returns the snapshot as a project document. A timeout, abort or crash restarts the process; the confirmed handles are reopened from their original path or document before the next request, and a handle whose source can no longer be opened is refused.

Catalog entries do not carry JSON Schema. The bridge joins `entry.operation` to the fixed tool definitions owned by `@deepseek-ai/iaa-architecture`; the joined `arguments` schema validates a run before the child starts, and `result` validates the response. Describe also returns the package's `catalog_version`, `algorithm_version` and `abi_version`.

The tools follow the IAM answer shapes: an unknown describe or run id returns `{ok: false, refused: "..."}` (describe adds the nearest ids); a run's missing required input returns `{ok: false, needs_input: true, questions: [...]}` instead of failing; a status-2 refusal from the package is returned as `{ok: false, status: 2, refused: "..."}`. Invalid types and execution failures are still errors.

Configuration:

```yaml
config:
  python: /path/to/python                  # else $IAX_PYTHON, else python/python3
  packageDir: /path/to/IAX/IAA/Host/Python # else $IAA_PYTHON_PACKAGE_DIR
  pythonPath: [/extra/site-packages]       # extra PYTHONPATH directories
  providers: [/path/to/provider.dll]       # else $IAA_ALGORITHM_PROVIDERS
  userImplementations: { "iaa.takeoff": "provider/impl" }  # else $IAA_ALGORITHM_USER_IMPLEMENTATIONS
  timeoutMs: 60000                         # per call; default 60000
```

Without `packageDir` the bridge looks for `<IAX_PLATFORM_ROOT>/build/CMakePlatforms/<platform>/IAX/IAA/Host/Python`. Build it with `-DIAA_PYTHON_BUILD=ON` and the `IaaAlgorithmsPython` target. The interpreter must match the extension's CPython build (UCRT64 CPython 3.14 on Windows).

Providers are package configuration, never model input: `IAA_ALGORITHM_PROVIDERS` (path list) and `IAA_ALGORITHM_USER_IMPLEMENTATIONS` (`id=provider/impl;...`).

## Known Limitations and Deferred Work

- **The Python package and a matching interpreter are required.** An unbuilt or mismatched package fails the catalog read with a clear message; the fixed `iaa_*` tools still work.
- **Discovery and invocation only.** Architecture has no generated-program or `.iax` workflow runner, so this bridge does not expose `program_run`, `workflow_*` or capability freezing.
- **Local project documents.** The bridge applies the [local-only operation rules](../../algorithm-catalog/README.md#known-limitations-and-deferred-work) to complete project reads and handle documents.
- **Shared measurements.** With the IAX catalog mounted, the bridge offers resource measurements through `iax_algorithm_run` with `domain: iaa` and through `iax_geometry_measure` with `resource-quantities`.
- **The catalog is read per call.** A provider or build change is visible on the next call at the cost of one Python start.
