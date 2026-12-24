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
- **Protected Sessions start with a clean model history.** Earlier Sessions remain readable locally. Start a fresh Session when the protection policy refuses a legacy history or the context budget is exhausted. Text entered directly in the composer can be sent to the model. Keep coordinates, file paths, and diagnostics in the workspace.
- **Geometry file guard covers ordinary file tools, not shell.** Every IAX profile routes provider requests through the shared model-data policy gateway. `read`, `read_image`, `grep`, and `glob` refuse platform geometry documents (default `.iaxp`, `.iam`, `.iamh`, `.iac`, `.iach`, `.iaa`, `.iaah`, `.dwg`, `.dxf`, `.ifc`), paths inside configured `geometryDirectories`, and `grep` include globs naming those extensions; `geometryExtensions` replaces the default extension list. Workspace-wide `grep` without a geometry path, `write`/`edit`, and shell commands (`pwsh`/`bash`) are not inspected by this guard; the protected profile keeps its tool allowlist.
- **Model data policy levels and audit.** `iax-views.modelDataPolicy` selects `standard` (provider gateway, geometry file guard, corpus-first geometry tool results with a result gate, and the `iax:data-policy` prompt section) or `strict` (the protected profile: allowlisted tools, fixed prompt, result validation); `protectModelData` remains the strict alias. Decisions append metadata-only JSONL records (hashed Session and path subjects) to the Session workspace's `.iax/audit/model-data-policy.jsonl`; `modelDataAuditFile` moves the file and `modelDataAudit: false` disables it. Strict Sessions admit `purpose: 'compaction'` summary calls that replay already-validated messages plus the fixed instruction, and text-only `compact-checkpoint` messages; other auxiliary purposes stay refused.
- **Model corpus contract.** Algorithm runs, workflow runs, local programs, `iam_mine_describe`, and `describe_drawing` return a `corpus` object conforming to `iax.model-corpus/1` (`packages/iax/capability-forge/schemas/corpus.schema.json`) projected locally from the result: scalar/object metrics with arrays reduced to `{length: n}`, bounded findings/warnings, and opaque artifact IDs instead of paths. In IAX policy profiles their raw geometry payloads and local paths stay in the workspace, and the standard result gate refuses success payloads that are not corpora. Capability manifests declare the projection under `corpus` and `capability_validate` checks it; strict Sessions validate the corpus and prefer it over a raw result digest.
- **The 2D page is the only page the host ships.** Domain pages (`.iam`/`.iamh`, `.iac`/`.iach`, `.iaa`/`.iaah`) are vendored and owned by their domain packages; a domain without its wasm build has no preview.
- **The wasm views are C++ build output and are not committed.** A missing vendor build leaves the preview unavailable; the host does not synthesize a fallback.
- **One native editor per document.** The host coordinates the process-wide claim; the standalone native editors remain separate programs with their own appearance and language settings.
