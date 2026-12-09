---
description: "The civil-workspace assembly bundle: one profile install brings the Civil tool surface of an IAX workspace into a dsh --profile surface."
kind: "package-bundle"
---

# @deepseek-ai/iac-civil-workspace

English | [中文](README.zh.md)

## Summary

Installing this bundle installs the Civil workspace tool surface: alignment, project inspection and editing, survey acceptance, terrain, earthwork, drawings and IFC export as `iac_*` tools, plus the `.iac`/`.iach` 3D preview. The package carries no code of its own; its `cordis.patch.yml` inserts the `iac-alignment`, `iac-algorithm-bridge` and `iac-views` rows, and those packages own the tools and the view. The bridge adds `iac_algorithm_search`, `iac_algorithm_describe`, `iac_algorithm_run` and `iac_algorithm_handle` over the merged Python `iac_algorithms` catalog, joining the alignment package's fixed schemas; its handle tool reuses one native `CivilProject` snapshot. The `file:` dependencies suit a local source install; a published bundle needs versioned dependencies instead.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

### Install into a profile

```sh
pnpm dsh plugin --profile web add link:<harness>/packages/bundle/iac
```

The `file:` dependency enters the profile with the install, and the patch inserts the `iac-alignment` row. Build the plugin package and the two native adapters first: `IacAlignmentTool` serves the alignment queries, and `IacProjectTool` serves project operations. The plugin reads `IAC_ALIGNMENT_TOOL` and `IAC_PROJECT_TOOL`, or the row's `executable` and `projectExecutable`; the packaged Desktop sets both variables. Project tools are registered only when a project executable is configured.

The shipped `web` profile template includes this bundle and the shared `@deepseek-ai/iax-views` bundle, so a fresh Desktop or `dsh web` profile receives the Civil tools beside the mining ones. A profile that adds this bundle directly also adds `@deepseek-ai/iax-views` to its bundle list; the view domain registers into that host.

### What you get

Three inserted rows: `iac-alignment` from `@deepseek-ai/iac-alignment`, `iac-algorithm-bridge` for search, describe and run, and `iac-views` for the Civil preview. The shared view host (`iax-views`) is its own bundle, listed beside this one by the shipped profile. The alignment package's README owns the fixed operation schemas; the bridge joins them to the Python catalog.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

`src/index.js` is a single `export {}`; `cordis.patch.yml`, named by `dsh.bundle.patch`, is the whole of the package's substance. The patch inserts the three rows and nothing else. Each plugin package carries its own identical patch so it can also be installed directly; a profile lists either this bundle or those packages, never both.

-----

<a id="further-exploration"></a>
## Further Exploration

- [The Civil plugins](../../iax/iac/README.md) — the tool surface this layer installs.
- [The shared IAX plugins](../../iax/README.md) — the view host, brand, forge and publisher every domain composes.
- [The Mining and Drawing plugins](../../iax/iam/README.md) — the sibling domain group.
- [Bundle package map](../README.md) — the other bundles and what each one composes.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the `iac-alignment` and `iac-algorithm-bridge` rows, which own the model-facing behavior.

#### KV Cache effect

The bundle itself adds no request prefix; the inserted package owns any cache effect.

## Known Limitations and Deferred Work

- **The bundle is checkout-local** — its `file:` dependency installs only from a local source checkout; publishing to an artifact repository requires a versioned dependency.
- **The platform must be built first** — installing without `IacAlignmentTool`, `IacProjectTool` and the plugin build leaves the tools unable to answer.
- **The preview needs the shared view row** — `iax-views` owns the route table and the 2D page; `iac-views` contributes only the Civil descriptor and its vendored wasm. Both are in this bundle.
- **The manifest records intent, not the install** — `packages/iax/iac/manifest.json` lists the Civil package's kind, origin and status; adding a package there does not add it to this bundle.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

**Why JavaScript rather than TypeScript.** The package has no logic. Other packages compile because they have code; nursing a build script to emit `export {}` pays maintenance cost for an empty thing. If it grows an `apply()`, convert it to TypeScript the way its neighbours do.

**Adding a module.** `packages/iax/iac/manifest.json` is the Civil inventory: plugin packages, kinds, origins and status are recorded there. When adding a package, register a row there first, then decide whether it belongs in this bundle — belonging to the bundle means "every Civil workspace scenario needs it", not "it works now".

</details>
