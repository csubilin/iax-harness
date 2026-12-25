# IAC algorithm bridge

`@deepseek-ai/iac-algorithm-bridge` exposes the merged Civil algorithm catalog to a Harness profile as three tools:

| Tool | Reads | Does |
|---|---|---|
| `iac_algorithm_search` | the Python package catalog | returns short entries (`id`, `operation`, `brief`, `route`) whose id, operation, title, summary or route contains every query word; `operation` restricts the list |
| `iac_algorithm_describe` | the catalog entry | returns the catalog contract (inputs, limits, preconditions, route, result schema id) and the fixed operation's argument/result JSON Schemas |
| `iac_algorithm_run` | the Python package | invokes the id with its arguments, so provider selection and fallback stay in the package |
| `iac_algorithm_handle` | a Civil project file | opens, closes or reads a native `CivilProject` handle; a `$handle` key in a run's arguments runs a project operation on that snapshot instead of `project_path` |

## The Python child

The host keeps one Python child per plugin instance. It imports the merged `iac_algorithms` package, reads `Library().catalog`, and runs the route the entry declares: `call_kind: direct` (the default) calls the generated `python_direct` function with the operation inputs as native keyword arguments, while `call_kind: invoke` calls `Library().invoke(id, arguments)`. The package advertises the alignment and project operations in one catalog (44 entries with Drawing; 38 without the plot/IFC entries) and routes an id automatically. The C/C++ libraries own computation; the Python package owns discovery, the generated direct API, the native project handles and invocation.

A `CivilProject` handle owns one validated snapshot, so the source file may be removed after opening. Open it with `iac_algorithm_handle`, put its id in a run's top-level `arguments.$handle`, and close it when done; the handle methods run the built-in native implementation, while provider selection applies to `Library.invoke` and the direct functions. A timeout, abort or crash restarts the process; the confirmed handles are reopened from their original path before the next request, and a handle whose source can no longer be opened is refused.

Catalog entries do not carry JSON Schema. The bridge joins `entry.operation` to the fixed tool definitions owned by `@deepseek-ai/iac-alignment`; the joined `arguments` schema validates a run before the child starts, and `result` validates the response. Describe also returns the package's `catalog_version`, `algorithm_version` and `abi_version`. Civil responses keep `revision` numeric; the host restores the 64-bit source string the fixed tools expect.

The tools follow the IAM answer shapes: an unknown describe or run id returns `{ok: false, refused: "..."}` (describe adds the nearest ids); a run's missing required input returns `{ok: false, needs_input: true, questions: [...]}` instead of failing; a status-2 refusal from the package is returned as `{ok: false, status: 2, refused: "..."}`. Invalid types and execution failures are still errors.

Configuration:

```yaml
config:
  python: /path/to/python                  # else $IAX_PYTHON, else python/python3
  packageDir: /path/to/IAX/IAC/Host/Python # else $IAC_PYTHON_PACKAGE_DIR
  pythonPath: [/extra/site-packages]       # extra PYTHONPATH directories
  providers: [/path/to/provider.dll]       # else $IAC_ALGORITHM_PROVIDERS
  userImplementations: { "iac.earthwork.volumes": "provider/impl" }  # else $IAC_ALGORITHM_USER_IMPLEMENTATIONS
  timeoutMs: 60000                         # per call; default 60000
```

Without `packageDir` the bridge looks for `<IAX_PLATFORM_ROOT>/build/CMakePlatforms/<platform>/IAX/IAC/Host/Python`. Build it with `-DIAC_PYTHON_BUILD=ON` and the `IacAlgorithmsPython` target. The interpreter must match the extension's CPython build (UCRT64 CPython 3.14 on Windows).

Providers are package configuration, never model input: `IAC_ALGORITHM_PROVIDERS` (path list) and `IAC_ALGORITHM_USER_IMPLEMENTATIONS` (`id=provider/impl;...`).

## Known Limitations and Deferred Work

- **The Python package and a matching interpreter are required.** An unbuilt or mismatched package fails the catalog read with a clear message; the fixed `iac_*` tools still work.
- **Discovery and invocation only.** Civil has no generated-program or `.iax` workflow runner, so this bridge does not expose `program_run`, `workflow_*` or capability freezing.
- **Local geometry readers.** The bridge applies the [local-only operation rules](../../algorithm-catalog/README.md#known-limitations-and-deferred-work) to editable design definitions, raw TIN rows, and handle documents.
- **Shared measurements.** With the IAX catalog mounted, the bridge offers average end area earthwork, dual-TIN earthwork, and pipe measurement through `iax_algorithm_run` with `domain: iac`. Dual-TIN earthwork and pipe quantities are also available through `iax_geometry_measure`.
- **The catalog is read per call.** A provider or build change is visible on the next call at the cost of one Python start.
