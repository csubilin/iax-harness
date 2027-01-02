---
description: "The user-side algorithm insights plugin: classify failed algorithm calls, keep a local outbox, require a recorded ask_user_question answer, and expose report, request, and submission commands."
kind: "package-reference"
---


# @deepseek-ai/dsh-algorithm-insights

English | [中文](README.zh.md)

## Summary

The reporter watches `tools/result`, classifies algorithm outcomes without parsing rendered prose, and writes one JSONL outbox per workspace. Input mistakes and unknown ids are never reported as failures. The model-facing `algorithm_report` tool builds a redacted report only when the Session contains a user answer matching the requested scope. Three user commands cover the cases that do not need the model: save or upload a report, record an explicit algorithm request, and package a user-written algorithm directory.

## Table of Contents

- [Use this package](#use-this-package)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Mount the plugin in a tool-bearing profile. The deployment sets `endpoint` and `enabled` in the row; the write-only token is read from `IAX_INSIGHTS_INGEST_TOKEN` at send time and is never written to the profile. `aggregateSignals: true` enables the content-free event queue; without it the events stay local. `maxAttachmentBytes` bounds one report's user-selected files.

The receiving side is the `platform-admin` profile's insights server; see the [`platform-admin` bundle](../../bundle/iax-platform-admin/README.md) for the server launch, the shared ingest token, and the console that reads the stored demands.

A shell can also supply deployment settings through `IAX_INSIGHTS_ENDPOINT`, `IAX_INSIGHTS_ENABLED`, `IAX_INSIGHTS_INGEST_TOKEN`, and `IAX_INSIGHTS_AGGREGATE`; these override the row values, so no profile edit is needed. When the reporter shares a process with the insights server (the `web-admin` profile), the server fills these variables from `<DSH_HOME>/platform-insights/deployment.json` instead, and the reporter reads them at send time. The Desktop application uses the same variables for its **Application → Shared Insights Host…** form.

The outbox lives at `<workspace>/.iax/insights/outbox/` when the Session has a workspace, otherwise at `<DSH_HOME>/algorithm-insights/`. Reports are JSON files; events are one JSON object per line; submissions contain the copied files and a `submission.json`.

Pair the row with `@deepseek-ai/dsh-client-ui-algorithm-insights` for the General → Data settings row and the tool-card "Report this problem" action. Both packages are workspace-private; the shipped `web` profile gets them through the shared IAX platform bundle, so launch from a source checkout with `pnpm install && pnpm run build`, then `pnpm dsh web`.

The commands are:

| Command | Effect |
|---|---|
| `/algorithm-report` | Save a local report for the last failure; `--upload` sends the minimal scope; `--attach <path>` adds a file |
| `/algorithm-request <text>` | Save a demand; `--send` uploads it; `--domain iam\|iac\|iaa` selects the domain |
| `/algorithm-submit <dir>` | Preview the files; `--confirm` packages them; `--send` uploads the manifest |

## Dev Note

The tool resolves the last failure and the consent answer from `Session.readEvents()`, not from a plugin-owned cache. That keeps one source of truth and avoids the deprecated synchronous readers. `tools/result` is an observer, so a failure there cannot fail the algorithm call.

## Model Experience

### Algorithm report tool

#### What the model sees

`algorithm_report` and the failure-report paragraph appended to the three domain run-tool descriptions. The description requires `ask_user_question` first and names the four scopes; the tool refuses without a matching recorded answer.

#### Token effect

The tool schema, its description, and the run-tool paragraph add a fixed number of tokens to the request prefix. A tool result is a short JSON object carrying the report id and path, never the report body.

#### KV Cache effect

The tool definition and descriptions are stable, so the prefix remains cacheable. A report call and its result grow only the conversation suffix.

## Known Limitations and Deferred Work

- **The tool-card action lives in the Client package.** `@deepseek-ai/dsh-client-ui-algorithm-insights` renders the settings row and the "Report this problem" action; this Host package owns the tool, commands, and outbox.
- **Uploads are all-or-nothing per record.** The report or submission JSON is posted first; a failed file leaves the whole record in the outbox for a later retry.
- **Local events accumulate when aggregate signals are off.** The JSONL file has no rotation yet.
- **No plugin-record Session event.** The plugin does not append an `algorithm/outcome` event because production code outside `packages/experimental/` may not write plugin records; the tool scans the canonical `tool/call` and `tool/result` pair instead.
- **Consent matching is keyword-based.** A paraphrased label outside the English/Chinese keywords is not recognized.
- **A local path is reported as an absolute path.** The operator sees the user's outbox location in the tool result.
