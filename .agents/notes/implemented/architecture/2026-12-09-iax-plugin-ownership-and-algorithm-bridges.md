# Agent Note: IAX plugins are owned by scope, and IAC/IAA bridge native catalogs

Status: implemented

English | [中文](2026-12-09-iax-plugin-ownership-and-algorithm-bridges.zh.md)

## Problem

The Mining group owned the sidebar brand, the capability forge and the app publisher. None of them reads Mining data: the brand occupies platform slots, the forge turns a recorded run into a capability directory, and the publisher copies a selection of directories beside a base executable. Civil and Architecture profiles could not compose them without installing the Mining bundle, and the directory made the shared layer look domain-specific.

IAC and IAA exposed fixed native tools but no algorithm catalog. A model could not discover an operation, read its contract, or run it by id, and the adapters' provider selection and fallback stayed unreachable. IAM had `algorithm-bridge`, but its catalog is the IAM Python library and workflow format; moving that package would not give Civil or Architecture a catalog.

## Decision

The platform-wide plugins live directly under `packages/iax/`: `brand`, `capability-forge` and `app-publisher`, named `@deepseek-ai/iax-*`. `@deepseek-ai/iax-platform-workspace` in `packages/bundle/iax` inserts their three rows once; the shipped web template and the Desktop package closure list it beside `@deepseek-ai/iax-views`, and `createPluginProfile` adds it to existing IAX compositions. `@deepseek-ai/iam-mining-workspace` now inserts only the five Mining and Drawing rows: import, render, views, algorithm bridge and repository.

`@deepseek-ai/iax-algorithm-catalog` is the shared harness half of a domain bridge. It keeps one Python child per plugin instance that imports the domain's nanobind package, reads `Library().catalog`, and runs the route the entry declares: `call_kind: direct` — the IAA/IAC default — calls the generated `python_direct` function with the operation inputs as native keyword arguments, while `call_kind: invoke`, or a catalogue without the field, calls `Library().invoke(id, arguments)`. It maps invalid arguments to `ToolArgsError` and execution failures to `HarnessError`, and builds the `search`, `describe`, `run` and `handle` tools. The handle tool opens, closes or reads a native project handle (`ArchitectureProject` for Architecture, `CivilProject` for Civil); a `$handle` key in a run's arguments runs the project operation on that snapshot, and the live process keeps the handle alive between calls. A restarted process replays the confirmed handles from their open request, so a timeout or crash does not silently invalidate them. An unknown describe or run id answers with a refusal (describe adds the nearest ids), a run's missing required input with `needs_input` questions, and a status-3 refusal as a value, following the IAM bridge's answer shapes. The domain supplies the interpreter and package directory and joins a catalog entry to the fixed operation's JSON Schemas; computation stays in C/C++.

`@deepseek-ai/iac-algorithm-bridge` imports the merged `iac_algorithms` package, which advertises the alignment and project operations in one catalog and routes an id automatically. `@deepseek-ai/iaa-algorithm-bridge` imports `iaa_algorithms`. Both use `entry.operation` for describe and pre-run argument validation, and both keep provider selection and fallback in the package. Civil responses keep `revision` numeric; the host restores the 64-bit source string the fixed tools expect.

The forge and publisher remain shared packages, but they still operate on the IAM workflow and app formats; Civil and Architecture have no workflow or app-publish format yet. The IAM discovery bridge stays in the Mining group, and its generated-program and workflow execution tools moved to the separate `iam-algorithm-runtime` row so a profile can mount discovery without a code-execution surface. IAM's bridge runs built-in algorithms directly and workspace algorithms through the configured runner; the other domains have neither a program runner nor a workflow format.

## Alternatives considered

**Keep the three plugins in the Mining group.** This keeps the profile layout unchanged, but Civil and Architecture profiles cannot use the rows without installing the Mining bundle, and the directory continues to claim platform-wide behavior for one domain. The ownership cost grows with every new domain.

**Copy the brand, forge and publisher into each domain group.** Each domain would get its own package, but the brand slots are single-occupancy and the forge/publisher would drift across copies. The shared view host was already merged for the same reason.

**Catalog the fixed TypeScript tool definitions.** The first harness implementation did this, so it needed no native change. It duplicated the operation list, could not reach provider selection or fallback, and would drift from the algorithm build. It was replaced by the executable catalog protocol, then by the Python package.

**Spawn the native adapter executables.** This shipped before the Python package: search and describe read `catalog` and run called `run_algorithm` on `IacAlignmentTool`, `IacProjectTool` and `IaaProjectTool`. It worked, but the user chose the Python package as the single discovery/invocation layer, so algorithms stay C/C++ and the harness talks to one surface per domain. The executables remain the fixed tool surface.

**Insert the shared rows from each domain bundle.** This avoids a fourth bundle, but two installed domains would insert the same single-occupancy slots and global tool names twice. A separate bundle listed once is the shape the shared view host already uses.

## Consequences

- A profile that wants the Mining plugins now also installs `@deepseek-ai/iax-views` and `@deepseek-ai/iax-platform-workspace`; a headless profile that wants the forge or publisher installs the shared bundle directly.
- The three plugin package names changed from `@deepseek-ai/iam-*` to `@deepseek-ai/iax-*`, and the IAM bundle no longer carries their rows. The web template's migration tuple re-adds the shared bundle to an existing shipped profile.
- IAC and IAA gain algorithm discovery and id-based execution with native provider selection. They still do not execute generated programs, freeze workflows or publish apps.
- The bridges require the domain Python package and an interpreter that matches its extension build. An unbuilt or mismatched package fails the catalog read with a clear error, while the fixed `iac_*` and `iaa_*` tools continue to work.
- The shared packages remain fork-private: they are packed into the Desktop install and are not published.
- The shared `algorithm-catalog` helper registers nothing by itself, so a profile gets exactly the three tools its domain bridge builds.

## Testing

`pnpm run test:iax` covers the moved packages, the IAM discovery bridge and runtime, the catalog and both domain bridges. The IAM suite reports 328 tests, 274 pass, 54 skipped for missing native builds and 0 fail; the catalog and bridge suites pass, with the integration cases skipping unless `IAA_PYTHON_PACKAGE_DIR`/`IAC_PYTHON_PACKAGE_DIR` and `IAX_PYTHON` name the built packages. The catalog bridge tests cover a direct entry through its generated function, the invoke and legacy fallbacks, a status-3 refusal as a value, a served process keeping a project handle for a later invoke, and a timeout restarting the process and replaying an open handle; the domain suites open a real project handle, run an operation on it, clone an Architecture handle from its document and confirm a closed handle refuses. The IAM bridge tests include a fake-Python-package case for built-in run (including a direct entry whose invoke flag is off), search routing, a native-argument refusal, a disabled invoke entry, `needs_input`, describe/run refusals and the public catalog lookup. The IAA bridge was exercised against `iaa_algorithms` (14 catalog entries, describe join, a successful `iaa.project.describe`, unknown-id and missing-argument refusals). The IAC bridge was exercised against `iac_algorithms` (44 entries, describe join, `iac.project.inspect`, revision preserved as a string). The repository gates for package dependencies, generated config and plugin catalogs, README sections, Markdown links and the touched bilingual pairs pass.

## Related

- [IAM mining plugins live in one repository](2026-11-25-iam-plugins-single-source.md) — the source-of-truth decision this note amends for the three platform-wide plugins.
