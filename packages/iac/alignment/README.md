---
description: "Evaluate Civil plan alignments, displayed stations and design profiles through the IAX native adapter."
kind: "package-reference"
---

# IAC alignment

English | [中文](README.zh.md)

## Summary

Enable this optional bundle in a Harness profile to evaluate a Civil alignment by horizontal distance or look up distances by displayed station. An evaluated point includes its tangent and station, and includes design elevation and grade when covered by a profile.

## Table of Contents

- [Enable the plugin](#enable-the-plugin)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="enable-the-plugin"></a>
## Enable the plugin

Build `IacAlignmentTool` in the IAX checkout with CMake option `IAC_BUILD=ON`. In the Harness checkout, build the plugin with `pnpm --filter @deepseek-ai/dsh-iac-alignment run build`. Link the local package to the target profile. Set `IAC_ALIGNMENT_TOOL` to the native executable's absolute path before starting Harness, or set `executable` on the `iac-alignment` row. The row configuration takes precedence over the environment variable.

```sh
dsh plugin --profile headless add link:D:/dev/Flatform/iax-harness/packages/iac/alignment
```

Set the same environment variable and run `pnpm --filter @deepseek-ai/dsh-iac-alignment test` to verify the built plugin through the Loader and native executable.

<a id="model-experience"></a>
## Model Experience

### Tool declaration and result

#### What the model sees

`iac_alignment_evaluate` accepts an alignment and up to 64 distances with optional left offsets. It preserves query order and includes the back station at an equation. `iac_alignment_locate_station` reports all matching along-alignment distances in pages of up to 64. Each match identifies whether it falls at an equation and which label matched. Follow `next_after_distance_m` with the same alignment and station. A station skipped by an equation returns an empty match list.

#### Token effect

An enabled profile contributes two tool schemas. Each successful call adds one bounded JSON result. The plugin adds no system prompt text.

#### KV Cache effect

The declaration is independent of alignment data. Coordinates from each call enter context through its arguments and result.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- **Native executable** — deployments supply `IacAlignmentTool` and its runtime libraries. A call that exceeds 15 seconds fails and its subprocess is terminated.
- **Geometry coverage** — the tool evaluates straight and circular segments and transitions with linearly varying curvature. The alignment uses a single metre-based coordinate system and may carry station equations and a piecewise parabolic design profile.
