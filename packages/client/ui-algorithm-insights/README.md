---
description: "General settings row and tool-card report action for the algorithm insights reporter."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-algorithm-insights

English | [中文](README.zh.md)

## Summary

The package contributes one **Settings → General → Data** row and one tool-card action. The switch edits the reporter's `aggregateSignals` Host configuration field through `configForms`; turning it on lets the reporter upload content-free gap and failure counts. Endpoint, token, and attachment limit remain deployment configuration.

The action, "Report this problem", sits under a failed `iaa_algorithm_run`, `iac_algorithm_run`, or `iam_algorithm_run` result while the reporter's question is still answerable. It reopens that `ask_user_question` panel through `userQuestionPanels`; it never uploads by itself. The question is the consent record, so the action adds a way back to it, not a second upload path.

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
- **The action depends on a pending question being visible.** It reads the `userQuestions` projection and the Session's highest-precedence pending interaction; a blocking question whose panel was already hidden is only reachable from its own tool row.
