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
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Mount the package through `@deepseek-ai/iax-platform-workspace`, beside `@deepseek-ai/dsh-algorithm-insights`. The row appears while the reporter's Host form is served. The switch is disabled until the form is ready and writable. The Host form namespace is the `iax-algorithm-insights` row id and the edited field is `aggregateSignals`.

### Launch and see the action

The action ships with the user-facing `web` profile through the shared IAX platform bundle. These packages are workspace-private, so launch from a source checkout:

```sh
pnpm install
pnpm run build
pnpm dsh web
```

The command prints and opens the Web UI (`http://127.0.0.1:3080` by default); pass `--no-open` to only print the URL. The action appears under a failed `iaa_algorithm_run`, `iac_algorithm_run`, or `iam_algorithm_run` result while the model's report question is still answerable. Close the question panel with its own close button, then click "Report this problem" under the failed card to reopen it. The action never uploads; the answer still goes through `algorithm_report`.

### Send data to an operator server

The Web UI runs locally; the platform owner's `platform-admin` server is a separate deployment. Start the user process with the operator's ingest base, the enable flag, and the shared write-only token; the reporter reads these environment overrides, so no profile edit is needed:

```sh
IAX_INSIGHTS_ENDPOINT=https://insights.example.com/insights/v1 \
IAX_INSIGHTS_ENABLED=true IAX_INSIGHTS_AGGREGATE=false \
IAX_INSIGHTS_INGEST_TOKEN=... pnpm dsh web
```

Explicit sends (`/algorithm-request ... --send`, `/algorithm-report --upload`, `/algorithm-submit ... --send`) work with `aggregateSignals` off; the Settings switch adds automatic content-free outcome events. With no endpoint, everything stays in the local outbox. See the [`platform-admin` bundle](../../bundle/iax-platform-admin/README.md) for the receiving side.

The Desktop app composes the same `web` bundles plus its private host row, and its profile lives at `$DSH_HOME/profiles/desktop`. A current build (`pnpm dev:desktop`, or an installer from `pnpm package:iax`) includes the reporter and this action; an older installer predates these rows. Desktop builds expose **Application → Shared Insights Host…**: enter the ingest base URL and token there, enable sharing, and restart the app. The values are stored under Electron userData and passed to the Host, so no profile edit or environment variable is needed. A source-only composition without that menu can set the same `IAX_INSIGHTS_*` values in its environment instead. The `platform-admin` console is a separate operator deployment, not a Desktop feature.

For a single-backend deployment, launch the `web-admin` profile (the user Web bundles plus the operator bundle) instead of the split pair. Write `<DSH_HOME>/platform-insights/deployment.json` once with the endpoint and tokens; the server in that process supplies them to the reporter, so the launch needs no `IAX_INSIGHTS_*` variables. See the [`platform-admin` bundle](../../bundle/iax-platform-admin/README.md) for the file, the profile and its console-token caveat.

## Dev Note

The row uses `ctx.configForms.whileServed([...])` so it never registers against a form the Host has not mounted. A failed write leaves the accepted value visible; there is no optimistic state and no toast.

## Model Experience

Indirectly, through the reporter's question, which the tool-card action can reopen.

#### KV Cache effect

The action adds no model request prefix; the reporter owns its question and context.

## Known Limitations and Deferred Work

- **Only aggregate signals are exposed.** Per-report consent stays in the `ask_user_question` flow.
- **No saved/failed notice.** A rejected write only leaves the previous switch value.
- **No settings for endpoint or token.** Those are deployment configuration, not user preferences.
- **The action depends on a pending question being visible.** It reads the `userQuestions` projection and the Session's highest-precedence pending interaction; a blocking question whose panel was already hidden is only reachable from its own tool row.
