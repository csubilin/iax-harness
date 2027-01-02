---
kind: upgrade-guide
description: "IAX algorithm results, workflow listings, and package inventories use distinct source-classification fields."
---

# IAX source-classification fields

English | [中文](guide.zh.md)

## Change

The IAM bridge and IAX package inventories used one field name for several source classifications. Algorithm search and run responses, workflow listings, and package inventories now each name their own source. The value `builtin` continues to identify shipped entries, and `workspace` continues to identify entries discovered in the active workspace.

## Migration

1. Update algorithm search and run consumers to read `algorithm_source`.
2. Update workflow list consumers to read `workflow_source` on entries and on each item in `workflow_roots`. This field is supplied by the bridge. Omit it from manifests submitted for freezing.
3. Update IAX inventory consumers to read `package_source` in each entry of `packages/iax/manifest.json` and the domain manifests.
4. Verify the updated consumers against a shipped entry and a workspace entry where the tool supports both.
