---
description: "Harness tools for Architecture project queries, edits, takeoff and delivery."
kind: "package-group"
---

# IAA plugins

English | [中文](README.zh.md)

## Summary

A Harness profile can enable Architecture project queries, quantity takeoff, property sets, classifications, IFC export and the `.iaa`/`.iaah` 3D preview. The machine-readable package inventory is [manifest.json](manifest.json). The algorithm bridge adds search, describe and run over the same native operation definitions.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

<a id="packages"></a>
## Packages

| Package | Role |
| --- | --- |
| [Architecture](architecture/README.md) | Native Architecture project operations through `IaaProjectTool`. |
| [AlgorithmBridge](algorithm-bridge/README.md) | `iaa_algorithm_search`, `iaa_algorithm_describe`, `iaa_algorithm_run` and `iaa_algorithm_handle` over the architecture package's definitions. |
| `Views` | The `.iaa`/`.iaah` Architecture 3D preview; registers its domain with the shared `iax-views` host. |

<a id="related-documentation"></a>
## Related documentation

- [Harness tools](../../../docs/subsystems/tools.md) explains tool registration and execution.
- [The Civil plugins](../iac/README.md) are the sibling domain: `iac_*` tools and the `.iac`/`.iach` view.
- [The shared views](../README.md) host the domain descriptors.

<a id="dev-note"></a>
## Dev Note

None.
