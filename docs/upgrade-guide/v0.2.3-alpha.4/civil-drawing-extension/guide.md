---
kind: upgrade-guide
description: "Mining and Civil drawing tools now require the shared IAXP format and the .iaxp extension."
---

# Mining and Civil drawings use .iaxp

English | [中文](guide.zh.md)

## Change

The Mining and Civil drawing tools now publish and inspect Drawing files with the `.iaxp` extension. Workflows that supply a `.iamp` or `.iacp` path must update their drawing paths. Drawing 2D opens both kinds of drawing.

## Migration

1. Build `IacProjectTool` with Drawing enabled. Set `IAC_PROJECT_TOOL` or the plugin's `projectExecutable` to the new executable.
2. Change the output paths passed to `iac_plot_plan`, `iac_plot_profile`, and `iac_plot_section` to end in `.iaxp`. Update the drawing paths that Mining import and plotting workflows use to end in `.iaxp`. Regenerate drawings from their source data.
3. Pass a regenerated file to `iac_inspect_plot` and confirm that it reports the expected source project and revision. Open the drawing in Drawing 2D to review the geometry.
