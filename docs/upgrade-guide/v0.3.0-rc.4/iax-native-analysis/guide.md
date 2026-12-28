---
kind: upgrade-guide
description: "IAX block queries, drawing summaries and PNG rendering require updated native components."
---

# Update the IAX native tools used by Harness

English | [中文](guide.zh.md)

## Change

Harness runs block model analysis through `IamC`, drawing summaries through `IaxDrawingQuery`, and PNG encoding through `IamNativeHeadlessMining`. Block volumes and density-based tonnage now use cubic metres even when the source grid uses a different length unit. The render tool's `command` writes a PNG directly to the requested output path.

## Migration

1. Update IAX and Harness together. Update custom installations referenced by `IAM_C_LIBRARY`, `IAM_NATIVE_HEADLESS_TOOL`, or the import plugin's `toolsDir`.
2. Run `iam_block_model_query` and `iam_drawing_stats` on a known project and drawing. Recompute prior volume and tonnage results for projects stored in non-metre units.
3. Run `iam_render_document`. Check that the returned PNG opens and that its `command` reproduces it.
