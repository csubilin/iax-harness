---
description: "Query Civil projects, check survey observations, calculate earthwork and deliver drawings and IFC files."
kind: "package-bundle"
---

# IAC alignment

English | [中文](README.zh.md)

## Summary

Evaluate an alignment, look up displayed stations, or project a planar point onto a route. With the project adapter configured, inspect Civil projects, check survey observations, calculate earthwork, and create drawings and IFC files.

## Table of Contents

- [Enable the plugin](#enable-the-plugin)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="enable-the-plugin"></a>
## Enable the plugin

Build `IacAlignmentTool` in the IAX checkout with CMake option `IAC_BUILD=ON`. In the Harness checkout, build the plugin with `pnpm --filter @deepseek-ai/iac-alignment run build`. Link the local package to the target profile, or install the `@deepseek-ai/iac-civil-workspace` bundle that inserts this row. Set `IAC_ALIGNMENT_TOOL` to the native executable's absolute path before starting Harness, or set `executable` on the `iac-alignment` row. The row configuration takes precedence over the environment variable.

```sh
dsh plugin --profile headless add link:D:/dev/Flatform/iax-harness/packages/iax/iac/alignment
```

Set the same environment variable and run `pnpm --filter @deepseek-ai/iac-alignment test` to verify the built plugin through the Loader and native executable.

For project operations, build `IacProjectTool` in IAX with Drawing enabled to use the drawing tools. Set the executable's absolute path in `IAC_PROJECT_TOOL` or the row's `projectExecutable` field. For the Loader test, point `IAC_SURVEY_FIXTURE` to the generated `SurveyCheck.iac` or `SurveyCheck.iach`. The test uses the companion project in the same `CivilProjectTests` output directory to verify earthwork and delivery.

<a id="model-experience"></a>
## Model Experience

### Tool declaration and result

#### What the model sees

`iac_alignment_evaluate` accepts an alignment and up to 64 distances with optional left offsets, preserving query order and including the back station at an equation. `iac_alignment_locate_station` pages all matching distances and identifies which label matched at an equation. `iac_alignment_project_point` reports local nearest points and equally distant circular intervals within a plan radius. `iac_check_survey_point` reports measured minus design elevation for centreline profiles and the selected TIN at the observed XY. `iac_check_survey_points` checks up to 256 observations against one project revision and caller-supplied tolerances. `iac_terrain_sample` returns elevation and XY grades or reports missing coverage. `iac_cut_tin_section` pages section spans in signed offset order, preserving uncovered gaps.

`iac_inspect_project` reports the revision, coordinate frame and resource counts. `iac_list_project_resources` pages the IDs for routes, profiles, TINs and sample-line groups. Use those IDs with `iac_earthwork` for average end area volumes or with `iac_tin_earthwork` for the cut and fill over the common coverage of two TINs. `iac_plot_plan`, `iac_plot_profile` and `iac_plot_section` create `.iaxp` drawings. `iac_inspect_plot` checks a drawing and reports its source revision. `iac_export_ifc` creates an IFC 4.3 ADD2 file. For each write, pass an absolute destination in an existing directory. A write to an occupied destination fails and preserves the existing file.

`iac_create_project` creates revision 1 with the supplied coordinate frame. `iac_read_project_alignment` returns the saved horizontal geometry, station equations and requested design profile. `iac_edit_project_alignment` adds or replaces route and profile definitions by ID after checking the source project and exact revision. A batch publishes one new revision after all edits validate together. Creation and editing require an explicit `iac` or `iach` format and a new output path.

`iac_read_project_corridor` returns the saved corridor and the section templates it references. `iac_edit_project_design` accepts complete replacements for any routes, profiles, templates and corridors in the batch. Both project edit tools rebuild affected design TINs, pavement interfaces and merges in dependency order, preserving their IDs. `iac_generate_corridor_tin` creates a TIN with the parameters needed to rebuild it in later revisions. An edit publishes only after all affected surfaces rebuild successfully.

#### Token effect

An enabled profile contributes three alignment tool schemas. Configuring the project adapter adds nineteen project tools. Projection and resource listings default to 64 entries per list, and section queries default to 256 spans per page. Alignment and corridor readers return the requested definitions. Design edits report the IDs of rebuilt surfaces. Drawing and IFC calls return summaries and paths.

#### KV Cache effect

The declaration is independent of alignment data. Coordinates from each call enter context through its arguments and result.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Native executables** — deployments supply the enabled adapters and their runtime libraries. Alignment calls have a 15-second timeout and project operations have a 60-second timeout.
- **Large projects** — resource listings, alignment reads and corridor reads for `.iach` use the store manifest. Design edits, surface generation, full project inspection, dual TIN earthwork and IFC export load the project into memory.
- **Design edits** — cyclic dependencies or failed surface generation prevent publication. The source snapshot stays available for review or rollback.
- **Geometry coverage** — the tool evaluates straight and circular segments and transitions with linearly varying curvature. The alignment uses a single metre-based coordinate system and may carry station equations and a piecewise parabolic design profile.

<a id="dev-note"></a>
### Dev Note

None.
