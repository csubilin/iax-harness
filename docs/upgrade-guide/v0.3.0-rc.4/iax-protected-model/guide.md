---
kind: upgrade-guide
description: "IAX model restrictions are available through a dedicated geometry patch."
---

# IAX model data protection

English | [中文](guide.zh.md)

## Change

Standard IAX Sessions use the regular Agent presets, tools, and model context handling. Editor activity remains recorded locally by default, and the learning action sends compact evidence when requested. Model data protection is a separate profile patch for geometry work. It restricts model tools and request size and requires a fresh Session.

## Migration

1. Restart the standard IAX application and reopen the existing Session for ordinary work. Keep any manually added model-restriction rows in the dedicated geometry profile.
2. Apply the [model-protection patch](../../../../packages/bundle/iax/model-protection.patch.yml) and open a new Session for protected model-assisted geometry work. See [the IAX bundle guide](../../../../packages/bundle/iax/README.md#use-model-data-protection-for-geometry).
3. Put the inputs in the workspace and prepare a [local job manifest](../../../../packages/iax/iam/algorithm-bridge/README.md#local-geometry-jobs). Run `/iax-geometry mesh-check` or `/iax-geometry contour-reconstruction` to work without a model. Verify the resulting `report.json` under `.iax/geometry-results/`.
4. Select **Learn recent operations** to learn from the view. Read the full evidence in the saved workspace draft.
