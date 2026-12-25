---
kind: upgrade-guide
description: "IAX agent calls to raw Civil and Architecture project readers now return IAX_MODEL_DATA_BLOCKED."
---

# Keep raw Civil and Architecture project data local

English | [中文](guide.zh.md)

## Change

IAX agents could previously read complete Architecture projects, editable Civil alignments and corridors, and Civil TIN rows. These reads now return `IAX_MODEL_DATA_BLOCKED` when called by an agent, including through the equivalent catalog IDs and the project handle's `document` action. Local host callers can still use the readers.

## Migration

1. Update agents and workflows that call `iaa_get_project` for quantities to use `iaa_measure` or `iaa_takeoff`. Use `open` on the project handle to run analyses against the snapshot.
2. Replace calls to `iac_read_project_alignment`, `iac_read_project_corridor`, and `iac_read_tin_page` with the queries needed for the task. Use `iac_list_project_resources` for IDs, `iac_inspect_corridor` for corridor details, and `iac_inspect_store`, `iac_terrain_sample`, or `iac_tin_earthwork` for TIN counts, point queries, or volumes.
3. In a new Session, verify that the replacement tool returns the requested facts without returning the source geometry.
