---
description: "Preview IAX documents and learn business references from editor demonstrations."
kind: "package-reference"
---

# IAX shared views

## Summary

The shared view host behind the Mining, Civil and Architecture view packages. It owns the route table, the event store, the model-facing view tools, the native bridge and the 2D `.iaxp` preview. A domain package registers one descriptor and vendors only its own wasm page; the host provides the single code path that mounts, reads events from and reports selections for every domain.

## Table of Contents

- [Learn from a demonstration](#learn-from-a-demonstration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Learn from a demonstration

Perform the task in an IAX document view or its connected native editor, then select **Learn recent operations** below the preview. Use a Session with a configured model. The request captures a recent sequence for that document in the active Session, including changes received from both editors. The assistant infers the likely intent, describes the observed steps, proposes evidence-backed rules, and records questions the demonstration leaves open. If the editor has reported no operations or the preview still has events waiting to be sent, the preview explains how to retry.

The learning action adds the captured document path, operation details, and sampled object references to the Session log and sends them to the model provider configured for that Session. Observation IDs are assigned within the document's history, and editor instance IDs identify the reporting editor. To skip this capture and model request, leave **Learn recent operations** unused.

Saved drafts live at `<workspace>/.iax/view-business-references/<id>.json`. Each draft contains the source document path relative to the workspace, the captured observations, and the observation IDs cited by the assistant. Delete the draft file to remove it from workspace lookup. The original learning request is part of the Session history. To reuse a draft, ask the assistant to find a relevant business reference in the same workspace, compare the cited evidence with the current task, and verify uncertain rules with the user.

## Model Experience

### Registered view tools

#### What the model sees

Each registered domain exposes `<prefix>_view_selection` and `<prefix>_view_recent_edits` (for example `iam_mining_view_selection` and `iam_drawing_view_recent_edits`). The selection tool returns the current selection as paged object references; the edits tool returns committed edit records, including the gaps a client reported. A short summary of a change is injected into the session's next request.

#### Token effect

Selection pages and edit records stay in the session until compaction. The host bounds each tool answer by paging and by the selected object references, not by copying the document.

#### KV Cache effect

The host adds no request prefix of its own. A view change appends a short summary through the owning domain's normal session path, so the cache follows the session's append-only behavior.

### Demonstration references

#### What the model sees

Selecting **Learn recent operations** wakes the Session with a captured sequence of accepted selections, edits, undo and redo operations, failed edits, and saves. It includes sample object references, editor instance IDs, and known omissions. `iax_view_save_business_reference` accepts a capture from the calling Session in its original workspace and validates the observation IDs cited for intent, steps, and rules. The capture is fixed when the Session is woken. A successful save publishes one complete draft for the capture. Repeating the same save returns the existing draft. `iax_view_find_business_references` searches the current workspace or reads a draft and its evidence by ID.

#### Token effect

The learning request contributes at most 60 observations and at most 24 KiB of serialized observation data to the Session. Existing drafts enter the model context through explicit lookup. Search returns up to 10 matching summaries.

#### KV Cache effect

The tools use normal Session tool assembly. Captures enter through a user message and lookups through tool results, so both follow the Session's append-only behavior.

## Known Limitations and Deferred Work

- **Observations cover the supported editor events.** The recording can omit earlier actions, unreported events, and object references beyond the sample. Camera movement and intermediate actions that the editor never reports are unavailable. A save event reports that the editor saved the document, without validating the business result.
- **Pending captures live in the Host.** A restart or a burst of more than 64 pending demonstrations can require a new capture. Saved drafts persist across Sessions and restarts. Drafts are consulted as reference material and carry no workflow execution behavior.
- **The 2D page is the only page the host ships.** Domain pages (`.iam`/`.iamh`, `.iac`/`.iach`, `.iaa`/`.iaah`) are vendored and owned by their domain packages; a domain without its wasm build has no preview.
- **The wasm views are C++ build output and are not committed.** A missing vendor build leaves the preview unavailable; the host does not synthesize a fallback.
- **One native editor per document.** The host coordinates the process-wide claim; the standalone native editors remain separate programs with their own appearance and language settings.

## Dev Note

The [keyless Web test](../../../apps/web/tests/iax-view-learning.e2e.ts) drives the preview, the Session turn and the saved file with deterministic editor events and model output. The [Host tests](../iam/tests/events.test.mjs) cover evidence validation, document attribution, and lookup from a later Session.
