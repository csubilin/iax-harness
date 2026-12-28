---
description: "Preview IAX documents and learn business references from editor demonstrations."
kind: "package-bundle"
---

# IAX shared views

## Summary

The shared view host behind the Mining, Civil and Architecture view packages. It owns the route table, the event store, the model-facing view tools, the native bridge and the 2D `.iaxp` preview. A domain package registers one descriptor and vendors only its own wasm page; the host provides the single code path that mounts, reads events from and reports selections for every domain.

## Table of Contents

- [Learn from a demonstration](#learn-from-a-demonstration)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Learn from a demonstration

Perform the task in an IAX document view or its connected native editor, then select **Learn recent operations** below the preview. Use a Session with a configured model. The request captures a recent sequence for that document in the active Session, including changes received from both editors. The assistant infers the likely intent, describes the observed steps, proposes evidence-backed rules, and records questions the demonstration leaves open. If the editor has reported no operations or the preview still has events waiting to be sent, the preview explains how to retry.

The learning action sends up to 30 observations to the model provider configured for the Session. The model receives observation IDs, operation categories, selection counts, known gaps, and editor numbers assigned within the capture. The source path, object references, editor instance IDs, and edit text stay in the workspace draft. Leave **Learn recent operations** unused to skip this request.

Saved drafts live at `<workspace>/.iax/view-business-references/<id>.json`. Each draft contains the source document path relative to the workspace, the captured observations, and the observation IDs cited by the assistant. Delete the draft file to remove it from workspace lookup. The original learning request is part of the Session history. To reuse a draft, ask the assistant to find a relevant business reference in the same workspace, compare the cited evidence with the current task, and verify uncertain rules with the user.

## Dev Note

The [keyless Web test](../../../apps/web/tests/iax-view-learning.e2e.ts) drives the preview, the Session turn and the saved file with deterministic editor events and model output. The [Host tests](../iam/tests/events.test.mjs) cover evidence validation, document attribution, and lookup from a later Session.

## Model Experience

### Registered view tools

#### What the model sees

In standard profiles, each domain exposes `<prefix>_view_selection` and `<prefix>_view_recent_edits`. Selection results return paged references, and edit results include committed records and known gaps. The IAX platform bundle sets `shareViewNotices: false` so editor activity is recorded locally without queuing a model message. [The model-protection patch](../../bundle/iax/model-protection.patch.yml) also limits the exposed tools.

#### Token effect

Selection pages and edit records stay in the session until compaction. The host bounds each tool answer by paging and by the selected object references, not by copying the document.

#### KV Cache effect

When a profile enables `shareViewNotices`, view changes queue a short summary for the next model request. The Host appends those notices as messages.

### Demonstration references

#### What the model sees

Selecting **Learn recent operations** wakes the Session with a projection of accepted selections, edits, undo, redo, failed edits, and saves. `iax_view_save_business_reference` accepts a capture from the calling Session in its original workspace and validates the cited IDs against those sent to the model. The Host fixes the underlying capture before waking the Session. A successful save publishes one complete draft. Repeating the same save returns the existing draft. Protected profiles can list recent draft IDs, filter by a supported operation, or check one ID. Users read the full draft from the workspace. Tool failures sent to the model use fixed messages. An unclassified failure already in the conversation blocks the next model request.

#### Token effect

The Host retains up to 60 recent observations within 24 KiB of serialized evidence and projects up to 30 to the model. The projection omits default `source` (`wasm`), `editor` (a single editing instance), `complete` (`true`), and `truncated` (`false`) values, and the save schema describes statement fields in its description instead of repeating parameter schemas. A protected Session is offered the save tool only while a learning capture is pending, and the lookup tool only when the workspace holds a saved draft; the geometry tool stays in the request prefix. Protected search returns up to 10 IDs. The `iax-views.maxModelContextBytes` setting caps the UTF-8 context envelope at 24 KiB by default and requires a positive integer at profile activation. The provider request is refused when the envelope exceeds the cap. The byte cap is independent of the selected provider's token accounting.

#### KV Cache effect

The tools use normal Session tool assembly. Captures enter through a user message and lookups through tool results, so both follow the Session's append-only behavior.

## Known Limitations and Deferred Work

- **Observations cover the supported editor events.** The recording can omit earlier actions, unreported events, and object references beyond the sample. Camera movement and intermediate actions that the editor never reports are unavailable. A save event reports that the editor saved the document, without validating the business result.
- **Pending captures live in the Host.** A restart or a burst of more than 64 pending demonstrations can require a new capture. Saved drafts persist across Sessions and restarts. Drafts are consulted as reference material and carry no workflow execution behavior.
- **Protected Sessions start with a clean model history.** Earlier Sessions remain readable locally. The composer refuses attachments and common literal forms of coordinates, geometry filenames, and paths. Keep sensitive details in the workspace because ordinary task prose is still sent to the model. In a protected Session, `/compact` can condense previously admitted history when it has grown.
- **Standard model file access.** Model calls to general shell, program execution, terminal I/O, job output, plugin management and multi-file patching are blocked. `read`, `read_image`, `edit` and `grep` require a regular local file inside the Session workspace, reached without aliases or symlinks. `glob` can list names. File tools refuse recognized geometry paths and configured `geometryDirectories`. The filename policy cannot identify geometry saved under an unrelated name. Custom tools and historical model messages require their own admission rules. The protected profile uses its dedicated tool allowlist.
- **Protected drawing queries.** `iax_drawing_query` uses the calling Session's open drawing or selection. It returns only counts by approved entity category. A request can continue using its opaque cursor in the same turn. The host binds continuation to the original view instance and document or selection version. Reopen the view and start a new query if that binding changes.
- **Protected spatial checks.** A prepared collision or continuous point-clearance job returns a conclusion and an opaque run reference. A continuation in the same active Session and workspace can read one evidence reference per finding category without rerunning the geometry. The complete evidence is available in the workspace report.
- **Model data policy levels and audit.** `iax-views.modelDataPolicy` selects `standard` or `strict`. Apply the [protected profile patch](../../bundle/iax/model-protection.patch.yml) with strict mode to select the restricted tool registry and disable Session-log exports. `protectModelData` is the strict alias. The protected request cap defaults to 24 KiB. `maxModelTurnRequests` defaults to 16 and applies independently to model requests and to local drawing queries, prepared jobs and algorithm catalog lookups combined. `maxModelTurnInputTokens` defaults to 64,000, estimated before dispatch and reconciled to provider input usage when available. Decisions append local metadata to `.iax/audit/model-data-policy.jsonl`; `modelDataAuditFile` selects the path and `modelDataAudit: false` disables the log.
- **Standard geometry summaries.** The result gate requires `iax.model-corpus/1` for successful algorithm runs and geometry measurements through the [shared IAX catalog](../algorithm-catalog/README.md), the Mining algorithm tools, workflows, and local programs. Public compose calls report when the isolation runner could not confirm termination. IAM run records retain local diagnostics when the workspace saves a run. Drawing descriptions include counts and classes, and mining descriptions include business labels and counts. File descriptions in a policy profile require a file inside the calling Session's workspace. Protected model requests use the dedicated drawing query and [prepared geometry jobs](../iam/algorithm-bridge/README.md#local-geometry-jobs).
- **P1 block, drillhole and drawing summaries.** `iam_block_model_query` (grouped cell statistics, histograms, top cells, revision diff), `iam_drillhole_query` (summary, QA, interval filters, length-weighted compositing), `iam_geometry_measure` clearance/section/corridor operations, and `iam_drawing_stats` (drawing class/layer/block/text statistics and entity-signature diff) return bounded `iax.model-corpus/1` corpora with local `result_id` references where applicable. All are on-demand tools in the IAX bundle and pass through the standard result gate.
- **P2 registration, sensitivity, cache and acceptance.** `iam_geometry_measure` adds `registration` (C++ native kernel when available, Python fallback) and `sensitivity` parameter sweeps; analytical bridge tools cache bounded results under `.iax/cache` keyed by project revision/file state and arguments (`context.cache`); `iam_acceptance_check` evaluates built-in and workspace engineering rules/templates from `.iax/rules/engineering-rules.json` and `.iax/acceptance/templates.json`.
- **Result envelope and drill-down.** A corpus may carry an optional bounded `context` object (`algorithm`, `version`, `parameters`, `crs`, `units`, `coverage`, `quality`, `result_id`, `project_revision`, `coordinate_frame`); the validator rejects extra keys, raw coordinate arrays, and overlong values. Project query and measurement results store their bounded rows under the workspace `.iax/results/` directory and expose a `result_id` for `iam_result_query` filter/sort/group/aggregate paging; the geometry file guard protects `.iax/results` from ordinary file tools.
- **The 2D page is the only page the host ships.** Domain pages (`.iam`/`.iamh`, `.iac`/`.iach`, `.iaa`/`.iaah`) are vendored and owned by their domain packages; a domain without its wasm build has no preview.
- **The wasm views are C++ build output and are not committed.** A missing vendor build leaves the preview unavailable; the host does not synthesize a fallback.
- **One native editor per document.** The host coordinates the process-wide claim; the standalone native editors remain separate programs with their own appearance and language settings.
