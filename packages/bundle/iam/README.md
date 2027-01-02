---
description: "The mining-workspace assembly bundle: one profile install brings the six IAM mining plugins of a mining workspace into a dsh --profile surface."
kind: "package-bundle"
---

# @deepseek-ai/iam-mining-workspace

English | [中文](README.zh.md)

## Summary

Installing this bundle installs the Mining and Drawing side of a mining workspace: import, render, the Mining view, the algorithm bridge and its execution runtime, and the Mining repository. The package carries no code; its `cordis.patch.yml` inserts the six rows, and each row's package owns that plugin. The shared view host and 2D page are the separate `@deepseek-ai/iax-views` bundle; the brand, forge and publisher are `@deepseek-ai/iax-platform-workspace`. The shipped profile lists both beside this one. The `file:` dependencies suit a local source install.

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
pnpm dsh plugin --profile web add <harness>/packages/bundle/iam
```

Installing one package installs the whole set. The `file:` dependencies enter the profile with the install, and the patch inserts the matching six rows. Build the six plugin packages and their C++ native libraries before installing; the bridge package carries the matching Python bindings and built-in workflows. Install `@deepseek-ai/iax-views` and `@deepseek-ai/iax-platform-workspace` beside this bundle for the shared view host and the platform-wide plugins. At runtime, `IAX_PLATFORM_ROOT` or the bridge plugin's `platformRoot` points at an IAX root whose build output holds the native libraries.

### What you get

The six inserted rows: `iam-import`, `iam-render`, `iam-views`, `iam-algorithm-bridge`, `iam-algorithm-runtime` and `iam-mining-repository`. `iam-views` contributes the Mining domain; the shared `iax-views` bundle owns the route table and the 2D page. The brand, forge and publisher rows are in `@deepseek-ai/iax-platform-workspace`. The patch also raises the preview pane's complete-file cap to the schema maximum so a real `.iamh` mine opens.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

`src/index.js` is a single `export {}`; `cordis.patch.yml`, named by `dsh.bundle.patch`, is the whole of the package's substance. The patch is both a list of inserted rows and configuration: the `workspace-files` row raises `maxFileBytes`, and the insert list names each package once.

-----

<a id="further-exploration"></a>
## Further Exploration

- [The Mining plugins](../../iax/iam/README.md) — the six packages this layer installs.
- [The shared platform bundle](../iax/README.md) — the brand, forge and publisher this layer expects beside it.
- [Bundle package map](../README.md) — the other bundles and what each one composes.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through each inserted row's package, which owns that row's model-facing behavior.

#### KV Cache effect

The bundle itself adds no request prefix; each inserted row's package owns any cache effect.

## Known Limitations and Deferred Work

- **The bundle is checkout-local** — its `file:` dependencies install only from a local source checkout; publishing to an artifact repository requires versioned dependencies on the six published packages.
- **The platform must be built first** — installing without the six plugin builds and the C++ native libraries leaves the views and bridge unusable.
- **The manifest records intent, not the install** — `packages/iax/iam/manifest.json` lists each package's kind, origin and status; adding a package there does not add it to this bundle.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

**Why JavaScript rather than TypeScript.** The package has no logic. Other packages compile because they have code; nursing a build script to emit `export {}` pays maintenance cost for an empty thing. If it grows an `apply()`, convert it to TypeScript the way its neighbours are.

**Adding a module.** `packages/iax/iam/manifest.json` is the inventory: plugin packages, kinds, origins and status are recorded there. When adding a package, register a row there first, then decide whether it belongs in this bundle — belonging to the bundle means "every workspace scenario needs it", not "it works now".

</details>
