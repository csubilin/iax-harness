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

The outbox lives at `<workspace>/.iax/insights/outbox/` when the Session has a workspace, otherwise at `<DSH_HOME>/algorithm-insights/`. Reports are JSON files; events are one JSON object per line; submissions contain the copied files and a `submission.json`.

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

- **The algorithm tool-card action is not implemented.** The settings row edits `aggregateSignals`; the attachment ceiling remains row configuration.
- **Uploads are all-or-nothing per record.** The report or submission JSON is posted first; a failed file leaves the whole record in the outbox for a later retry.
- **Local events accumulate when aggregate signals are off.** The JSONL file has no rotation yet.
- **No plugin-record Session event.** The plugin does not append an `algorithm/outcome` event because production code outside `packages/experimental/` may not write plugin records; the tool scans the canonical `tool/call` and `tool/result` pair instead.
- **Consent matching is keyword-based.** A paraphrased label outside the English/Chinese keywords is not recognized.
- **A local path is reported as an absolute path.** The operator sees the user's outbox location in the tool result.
