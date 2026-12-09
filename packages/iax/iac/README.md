---
description: "Harness tools for Civil project queries, calculations and delivery."
kind: "package-group"
---

# IAC plugins

English | [中文](README.zh.md)

## Summary

A Harness profile can enable Civil alignment and project queries, survey checks, earthwork calculations, drawings and IFC export. The shipped `web` profile installs the tool surface through the [`@deepseek-ai/iac-civil-workspace`](../../bundle/iac/README.md) bundle; the machine-readable package inventory is [manifest.json](manifest.json). The algorithm bridge adds search, describe and run over the same native operation definitions.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

<a id="packages"></a>
## Packages

| Package | Role |
| --- | --- |
| [Alignment](alignment/README.md) | Native alignment and project operations. |
| [AlgorithmBridge](algorithm-bridge/README.md) | `iac_algorithm_search`, `iac_algorithm_describe`, `iac_algorithm_run` and `iac_algorithm_handle` over the alignment package's definitions. |
| `Views` | The `.iac`/`.iach` Civil 3D preview; registers its domain with the shared `iax-views` host. |

<a id="related-documentation"></a>
## Related documentation

- [Harness tools](../../../docs/subsystems/tools.md) explains tool registration and execution.
- [The Mining plugins](../iam/README.md) are the sibling domain: `iam_*` tools and the `.iam`/`.iamh` view.
- [The shared views](../README.md) host both domains and own the 2D `.iaxp` preview.

<a id="dev-note"></a>
## Dev Note

None.
