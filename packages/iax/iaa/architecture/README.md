---
description: "Query, edit, measure and deliver Architecture projects from a Harness profile."
kind: "package-bundle"
---

# IAA architecture

English | [中文](README.zh.md)

## Summary

Read Architecture storeys, resources and quantities, inspect property sets and classifications, derive spaces from walls, create or update `.iaa`/`.iaah` projects, and export IFC 4.3. The tools are host-only and call the native `IaaProjectTool`.

## Table of Contents

- [Enable the plugin](#enable-the-plugin)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="enable-the-plugin"></a>
## Enable the plugin

Build `IaaProjectTool` in the IAX checkout with CMake option `IAA_BUILD=ON`. In the Harness checkout, build the plugin with `pnpm --filter @deepseek-ai/iaa-architecture run build`. Link the local package to the target profile, or install the `@deepseek-ai/iaa-architecture-workspace` bundle that inserts this row. Set `IAA_PROJECT_TOOL` to the native executable's absolute path before starting Harness, or set `executable` on the `iaa-architecture` row. The row configuration takes precedence over the environment variable.

```sh
dsh plugin --profile headless add link:D:/dev/Flatform/iax-harness/packages/iax/iaa/architecture
```

Set the same environment variable and run `pnpm --filter @deepseek-ai/iaa-architecture test` to verify the built plugin through the Loader and native executable.

<a id="model-experience"></a>
## Model Experience

### Tool declaration and result

#### What the model sees

`iaa_describe` validates a project and reports its revision, frame, levels and counts. `iaa_list_resources` pages any resource kind, filterable by level, host wall or column grid. `iaa_measure` returns the quantities of one wall, opening, slab, roof, stair, railing, space, zone, member, column grid, curtain wall or grid assembly. `iaa_check_openings` checks a saved project or candidate project data for openings that do not fit, overlap or touch.

`iaa_takeoff` groups quantities by kind, level and material. `iaa_grid_nodes` pages column-grid nodes. `iaa_derive_spaces` derives closed plan faces from walls, on the centerline or offset to the wall inner faces. Each face reports its level and area. Current native adapters also report holes, curved boundary segments and whether the boundary used the requested offset or fell back to the centerline. `iaa_get_properties` and `iaa_get_classifications` read one element's metadata, and `iaa_schedule` runs a stored element schedule.

`iaa_get_project` returns the complete document to local host callers. Agent calls receive `IAX_MODEL_DATA_BLOCKED`. Use `iaa_measure` or `iaa_takeoff` for quantities. `iaa_create_project` validates and publishes a new `.iaa` or `.iaah`; `iaa_update_project` replaces an existing one. Both reject invalid data atomically, so a failed write leaves the previous file intact. `iaa_export_ifc` writes IFC4X3_ADD2 with storeys, building elements, materials, property sets and classifications to a new `.ifc` file.

#### Token effect

An enabled profile contributes fourteen host tool schemas. Listings and schedules default to 64 entries per page and accept up to 1024.

#### KV Cache effect

The declaration is independent of project data. Arguments and results enter context per call.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Native executable** — deployments supply `IaaProjectTool` and its runtime libraries. Tool calls time out after 60 seconds and accept at most 1 MiB of request JSON.
- **Containers** — `.iaa` is the portable FlatBuffers snapshot. `.iaah` requires the native HDF5 build; a build without HDF5 rejects `.iaah`.
- **Geometry coverage** — multi-slope roofs solve convex and concave footprints by per-edge planes; curved walls and curtain walls are chord approximations, and opening voids use their bounding rectangle in IFC.
- **Schedules** — stored schedules expose property columns; quantity columns come from `iaa_takeoff` or from property values written by the project author.

<a id="dev-note"></a>
### Dev Note

None.
