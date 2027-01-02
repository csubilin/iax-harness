---
kind: upgrade-guide
description: "The IAX geometry patch restricts model access to prepared jobs and the Session's open drawing."
---

# IAX model data protection

English | [中文](guide.zh.md)

## Change

The IAX geometry patch offers model-assisted geometry work through prepared local jobs and paged drawing counts. Models in protected Sessions no longer run generic algorithms, Python programs, workflows, or file-based descriptions. The patch disables feedback and Session-log exports. In a standard IAX Session, model-visible algorithm and workflow summaries contain designated counts instead of arbitrary scalar results. File descriptions require a path inside the Session workspace.

## Migration

1. Restart the standard IAX application and reopen the existing Session for ordinary work. Keep any manually added model-restriction rows in the dedicated geometry profile.
2. Apply the [model-protection patch](../../../../packages/bundle/iax/model-protection.patch.yml) and open a new Session. Open the drawing in the local view and ask the model to summarize the document or selection. Verify that the answer contains category counts. See [the IAX bundle guide](../../../../packages/bundle/iax/README.md#use-model-data-protection-for-geometry).
3. Put the inputs in the workspace and prepare a [local job manifest](../../../../packages/iax/iam/algorithm-bridge/README.md#local-geometry-jobs). Run `/iax-geometry mesh-check` or `/iax-geometry contour-reconstruction` to work without a model. Verify the resulting `report.json` under `.iax/geometry-results/`.
4. Select **Learn recent operations** to learn from the view. Read the full evidence in the saved workspace draft.
