---
description: "Install the Architecture project tools and their 3D view in one profile bundle."
kind: "package-bundle"
---

# IAA architecture workspace

English | [中文](README.zh.md)

## Summary

This bundle inserts the `iaa-architecture` tool row, the `iaa-algorithm-bridge` catalog row and the `iaa-views` domain row into a Harness profile. The bridge adds `iaa_algorithm_search`, `iaa_algorithm_describe`, `iaa_algorithm_run` and `iaa_algorithm_handle` over the Python `iaa_algorithms` catalog, joining the architecture package's fixed schemas; the handle tool opens one native `ArchitectureProject` snapshot that later runs reuse. It depends on the shared `iax-views` host and vendors the Architecture wasm page.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Install the bundle into a profile, configure `IAA_PROJECT_TOOL` (or the row's `executable`), and open an `.iaa` or `.iaah` document from the profile workspace. The direct install path is [the Architecture tool package](../../iax/iaa/architecture/README.md); the view descriptor is [the IAA views package](../../iax/iaa/views/package.json).

<a id="model-experience"></a>
## Model Experience

Indirectly, through the `iaa-architecture`, `iaa-algorithm-bridge` and `iaa-views` rows, which own the model-facing behavior.

#### KV Cache effect

The bundle itself adds no request prefix; each inserted row's package owns any cache effect.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- `.iaah` in the browser needs the wasm HDF5 archive at build time; without it the preview opens `.iaa` only.
- The native tool and HDF5 runtime libraries are supplied by the deployment.

<a id="dev-note"></a>
### Dev Note

None.
