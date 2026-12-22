---
description: "Build search, describe, run, and project-handle tools over a domain's Python algorithm package."
kind: "package-library"
---

# IAX algorithm catalog

## Summary

The shared harness half of a domain bridge. One Python process per plugin imports the domain's nanobind package and answers catalog, run and handle requests. Entries run through their generated `python_direct` function, or `Library.invoke` when they declare `invoke`. `search`, `describe` and `run` map status codes to harness errors; `handle` opens a native project snapshot that `$handle` in a later run reuses. Missing inputs ask `needs_input`; unknown ids, status-2 refusals and closed handles return values. The domain supplies the interpreter, package directory, fixed schemas and provider selection; this package adds no schema and registers nothing.

## Table of Contents

- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Known Limitations and Deferred Work

- **The Python package owns the catalog.** The bridge does not discover operations or synthesize a fallback; an unbuilt or mismatched package fails the call instead of showing a stale list.
- **Run is one invocation.** It does not provide generated-program execution, workflow freezing, background jobs or capability storage; those belong to the IAM bridge and the capability forge.
- **Word matching is literal.** Every whitespace-separated query word must appear in the entry text; there is no stemming, synonym table or fuzzy match.
- **The catalog is read per call.** There is no cache, so provider or build changes are visible on the next call; the read runs in the already-started process.
- **Handles survive a restart by replay.** One process per plugin keeps the handles alive between calls. A timeout, an abort or a crash restarts it, and the confirmed handles are reopened from their original path or document before the next request. A handle whose source can no longer be opened is dropped, and its next use answers with a refusal telling the caller to reopen.
- **Calls are serialized.** One process answers one request at a time so a handle cannot race its own snapshot; concurrent tool calls queue behind the current one.

<a id="dev-note"></a>
### Dev Note

Civil and Architecture supply the interpreter, Python package, and fixed operation schemas. The [library entry](src/index.ts) assembles their tool definitions.
