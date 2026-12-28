---
description: "Discover and run local IAM, IAC, and IAA algorithms through shared tools."
kind: "package-reference"
---

# IAX algorithm catalog

English | [中文](README.zh.md)

## Summary

Search, describe, and run local platform algorithms through one set of tools. Choose the Mining, Civil, or Architecture domain for each call. Each domain controls which operations and measurement fields are available to the model.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

The [IAX platform bundle](../../bundle/iax/README.md) mounts this plugin beside the domain bridges. A custom profile can mount `@deepseek-ai/iax-algorithm-catalog` as a Cordis row and add the desired domain bridge. The catalog reports an unavailable domain if its bridge is absent.

Task-scoped analysis starts with `iax_analysis_discover`, which matches a short engineering goal and project type to direct interfaces. Only interfaces returned by that call are accepted by `iax_analysis_run`. When no direct interface exists, discovery returns a small set of composable base algorithms and creates a compose task that grants only those algorithms. A task is bound to the calling Agent, project file and file revision, and expires when the task times out or the project changes. Shared execution tools also require a task match by default; `requireTaskGrant: false` is available for test profiles that exercise the low-level shared tools directly.

### Measure project geometry

`iax_geometry_measure` takes one project in the Session workspace and object IDs in that project. The project file extension selects the domain. Results carry scalar metrics, units, and the calculation method. IAM estimates surface volumes by heightfield sampling and reports sample coverage. IAC integrates the common TIN coverage. Both report cut, fill, and common area in `cut_m3`, `fill_m3`, and `common_m2`.

| Measurement | Projects | Object references |
| --- | --- | --- |
| `distance` | `.iam`, `.iamh` | First and second object IDs. Optional `tolerance_m` changes the `within_tolerance` judgment. |
| `surface-difference` | `.iam`, `.iamh`, `.iac`, `.iach` | Existing and design surface IDs. |
| `pipe-quantities` | `.iac`, `.iach` | Pipe network and pipe IDs. |
| `resource-quantities` | `.iaa`, `.iaah` | Resource kind and ID. |

<a id="compose-local-algorithms-in-python"></a>
### Compose local algorithms in Python

Use `iax_program_run` when a single catalog operation cannot answer a local analysis task. Supply Python source, one existing project in the Session workspace and the names of the numeric or boolean measurements to return. The project extension selects the domain. The program receives `project_path`, `scratch_dir` and the domain module as `algorithms`. Assign the requested scalar values to `metrics`.

To enable execution, set `isolatedProgramRunner` on the `iax-algorithm-catalog` row to an argv list starting with the absolute path of a trusted local launcher. Optional `programTimeoutMs` and `programTerminationMs` set the execution and termination deadlines. The launcher must enforce a read-only mount of the selected project and access to trusted interpreter and platform files, allow writes only to private scratch storage, disable network access and own teardown of the entire Python process range. The existing IAM ACL launcher supplies write restrictions only. A profile without a configured isolation launcher refuses to run Python.

The launcher reads one `iax.program-run/1` JSON object from stdin containing `schema`, `domain`, `project_path`, `workspace_path`, `code` and `metrics`. Run the packaged [Python worker](python/program.py) inside the sandbox with the selected domain bindings installed. Replace `project_path` with the file's sandbox path, omit `workspace_path` and start the worker in private scratch storage. A successful launcher exits zero with one JSON object on stdout containing `schema` and `metrics`. Report failure with a nonzero exit code. The tool discards child diagnostics and accepts only the requested finite numbers and booleans.

<a id="linux-bubblewrap"></a>
### Linux Bubblewrap launcher

The packaged [Bubblewrap launcher](python/bubblewrap_runner.py) uses a dedicated read-only runtime root, a read-only copy of one workspace project, private scratch storage, a separate network namespace and a system-call filter that blocks socket creation. Configure `isolatedProgramRunner` as `[/usr/bin/python3, /absolute/path/to/bubblewrap_runner.py, --bwrap, /usr/bin/bwrap, --runtime-root, /absolute/path/to/iax-runtime]`. Use an unprivileged account, a Bubblewrap build that supports `--disable-userns` and a Linux host with libseccomp and user namespaces enabled. The runtime root must contain `/usr/bin/python3`, its system libraries, the required IAM, IAC or IAA binding installed on Python's standard import path, and empty `dev`, `proc`, `input` and `scratch` directories. Keep host mounts, sockets and credentials out of the runtime root.

The launcher defaults to 256 MiB per project and 64 MiB for scratch. Set `--project-bytes` or `--scratch-bytes` to tune these limits. Project companion files stay outside the sandbox. To verify a prepared runtime with all three bindings, run `IAX_BWRAP_TEST_RUNTIME=/absolute/path/to/iax-runtime python3 -B packages/iax/algorithm-catalog/tests/bubblewrap_runner_test.py` on Linux. Windows and macOS require a separately configured launcher.

<a id="model-experience"></a>
## Model Experience

### Tool declaration and result

#### What the model sees

Task analysis starts with `iax_analysis_discover` to obtain matched interfaces, parameter schemas or base-algorithm documentation. Use `iax_analysis_run` in the same turn to execute a match or compose a Python program for the selected domain. Successful execution returns an `iax.model-corpus/1` summary. By default, model calls that select the older analysis execution tools are directed to task discovery. Trusted compatibility profiles can set `requireTaskGrant: false` to accept them directly.

#### Token effect

Each search is scoped to one domain. Runs and measurements return bounded metrics, and the program response excludes Python stdout and stderr diagnostics.

#### KV Cache effect

Tool declarations are stable across calls. Their results depend on the selected domain and operation.

## Known Limitations and Deferred Work

- **Shared operations.** Mining exposes built-in algorithms that return a corpus. Civil exposes average end area earthwork, dual-TIN earthwork, and pipe measurement. Architecture exposes measurements of individual resources. Shared Civil and Architecture calls take a project file inside the Session workspace and return approved scalar quantities.
- **Protected profiles.** The dedicated model-protection overlay keeps its existing restricted tool set.
- **The Python package owns the catalog.** The bridge does not discover operations or synthesize a fallback; an unbuilt or mismatched package fails the call instead of showing a stale list.
- **Program results.** The shared program tool returns measurements only. Scratch files are temporary. IAM run records and workflow freezing belong to the IAM runtime.
- **Python isolation.** The launcher owns file and network confinement. The compose worker provides a catalog-guided Python binding for the matched algorithms. Its Python wrappers do not enforce operating-system permissions. The public runner does not read IAM launcher or unsafe-execution environment settings.
- **Raw project data stays local.** Agent searches omit fixed operations marked `localOnly`, and describe or run refuses those operations by their resolved catalog entry. The handle tool also refuses `document` in agent calls. Local host callers can still use these operations.
- **Word matching is literal.** Every whitespace-separated query word must appear in the entry text; there is no stemming, synonym table or fuzzy match.
- **The catalog is read per call.** There is no cache, so provider or build changes are visible on the next call; the read runs in the already-started process.
- **Handles survive a restart by replay.** One process per plugin keeps the handles alive between calls. A timeout, an abort or a crash restarts it, and the confirmed handles are reopened from their original path or document before the next request. A handle whose source can no longer be opened is dropped, and its next use answers with a refusal telling the caller to reopen.
- **Calls are serialized.** One process answers one request at a time so a handle cannot race its own snapshot; concurrent tool calls queue behind the current one.
- **Task grant boundary.** Shared analysis execution requires discovery first by default; `requireTaskGrant: false` exists only for tests of the low-level shared tools. Domain-prefixed legacy analysis tools require explicit `legacyTools: true` and are disabled in shipped bundles; the IAM runtime keeps its on-demand program and workflow tools so run records and workflow freezing still work.

<a id="dev-note"></a>
### Dev Note

The [router](src/router.ts) owns domain registration and tool dispatch. The [catalog helpers](src/index.ts) build the Civil and Architecture providers over their existing Python sessions. The bridges supply interpreters, package locations, native schemas, and the approved field sets.
