# IAX shared views

## Summary

The shared view host behind the Mining, Civil and Architecture view packages. It owns the route table, the event store, the model-facing view tools, the native bridge and the 2D `.iaxp` preview. A domain package registers one descriptor and vendors only its own wasm page; the host provides the single code path that mounts, reads events from and reports selections for every domain.

## Model Experience

### Registered view tools

#### What the model sees

Each registered domain exposes `<prefix>_view_selection` and `<prefix>_view_recent_edits` (for example `iam_mining_view_selection` and `iam_drawing_view_recent_edits`). The selection tool returns the current selection as paged object references; the edits tool returns committed edit records, including the gaps a client reported. A short summary of a change is injected into the session's next request.

#### Token effect

Selection pages and edit records stay in the session until compaction. The host bounds each tool answer by paging and by the selected object references, not by copying the document.

#### KV Cache effect

The host adds no request prefix of its own. A view change appends a short summary through the owning domain's normal session path, so the cache follows the session's append-only behavior.

## Known Limitations and Deferred Work

- **The 2D page is the only page the host ships.** Domain pages (`.iam`/`.iamh`, `.iac`/`.iach`, `.iaa`/`.iaah`) are vendored and owned by their domain packages; a domain without its wasm build has no preview.
- **The wasm views are C++ build output and are not committed.** A missing vendor build leaves the preview unavailable; the host does not synthesize a fallback.
- **One native editor per document.** The host coordinates the process-wide claim; the standalone native editors remain separate programs with their own appearance and language settings.
