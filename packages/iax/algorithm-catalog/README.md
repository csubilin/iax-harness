# IAX algorithm catalog

## Summary

The shared harness half of a domain bridge. It spawns Python importing the domain's nanobind package, exposes `catalog` and `invoke` as `search`, `describe` and `run`, and maps status codes to harness errors. A missing required input returns `needs_input` questions, an unknown id returns a refusal, and a status-3 refusal is a value; invalid types and execution failures are errors. The domain supplies the interpreter and package directory, joins a catalog entry to the fixed operation's JSON Schemas, and owns provider selection. It adds no business-domain schema and registers nothing.

## Known Limitations and Deferred Work

- **The Python package owns the catalog.** The bridge does not discover operations or synthesize a fallback; an unbuilt or mismatched package fails the call instead of showing a stale list.
- **Run is one invocation.** It does not provide generated-program execution, workflow freezing, background jobs or capability storage; those belong to the IAM bridge and the capability forge.
- **Word matching is literal.** Every whitespace-separated query word must appear in the entry text; there is no stemming, synonym table or fuzzy match.
- **The catalog is read per call.** There is no cache, so provider or build changes are visible on the next call at the cost of one Python start.
- **One child per call.** The bridge does not keep a long-lived Python process; an invocation pays process startup and package import each time.
