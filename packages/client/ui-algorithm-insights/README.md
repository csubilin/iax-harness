---
description: "General settings row for the algorithm insights reporter: one switch for anonymous aggregate signals."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-algorithm-insights

English | [中文](README.zh.md)

## Summary

The package contributes one **Settings → General → Data** row. The switch edits the reporter's `aggregateSignals` Host configuration field through `configForms`; turning it on lets the reporter upload content-free gap and failure counts. Endpoint, token, and attachment limit remain deployment configuration.

## Table of Contents

- [Use this package](#use-this-package)
- [Dev Note](#dev-note)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Mount the package through `@deepseek-ai/iax-platform-workspace`, beside `@deepseek-ai/dsh-algorithm-insights`. The row appears while the reporter's Host form is served. The switch is disabled until the form is ready and writable. The Host form namespace is the `iax-algorithm-insights` row id and the edited field is `aggregateSignals`.

## Dev Note

The row uses `ctx.configForms.whileServed([...])` so it never registers against a form the Host has not mounted. A failed write leaves the accepted value visible; there is no optimistic state and no toast.

## Known Limitations and Deferred Work

- **Only aggregate signals are exposed.** Per-report consent stays in the `ask_user_question` flow.
- **No saved/failed notice.** A rejected write only leaves the previous switch value.
- **No settings for endpoint or token.** Those are deployment configuration, not user preferences.
