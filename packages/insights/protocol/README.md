---
description: "Shared versioned wire and storage records for algorithm insights: outcomes, reports, demands, submissions, consent labels, and tool-family predicates."
kind: "package-reference"
---


# @deepseek-ai/dsh-insights-protocol

English | [中文](README.zh.md)

## Summary

The protocol package owns the record vocabulary the reporter, server, and console agree on: `AlgorithmOutcomeEvent`, `AlgorithmReport`, `AlgorithmDemand`, `AlgorithmSubmission`, the fixed consent labels, and the tool-name predicates that separate a run, a search, and a describe. It has no Cordis lifecycle, registers nothing, and performs no I/O.

## Table of Contents

- [Use this package](#use-this-package)
- [Dev Note](#dev-note)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Import the types and constants from `@deepseek-ai/dsh-insights-protocol`. `INSIGHTS_SCHEMA_VERSION` is the wire generation; every record carries it. `algorithmDomain()` maps a tool name to `iam`, `iac`, or `iaa`, and `isAlgorithmRunTool()`, `isAlgorithmSearchTool()`, and `isAlgorithmDescribeTool()` decide how a result is classified. `normalizeDemandKey()` lowercases, sorts words, and joins them so a repeated request has one key. `labelMatchesScope()` recognizes the English and Chinese consent labels the model offers through `ask_user_question`.

The package is dependency-free so a host plugin and the console can import it without pulling a runtime service.

## Dev Note

The package is a library rather than a plugin because it has no lifecycle, no configuration, and no route. The `algorithm-catalog` library follows the same rule.

## Known Limitations and Deferred Work

- **Schema 1 is the only generation.** A future field change needs a version bump and a migration; readers reject an unknown `schema_version`.
- **No runtime validator.** The server validates its own inbound records; the types here are erased.
- **Label matching is keyword-based.** A model that paraphrases a label beyond the listed English/Chinese keywords is not recognized as consent.
- **Demand keys are exact after normalization.** Synonyms and misspellings produce separate keys; only the explicit request command carries semantic text.
