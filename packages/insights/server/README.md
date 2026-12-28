---
description: "The platform insights Host plugin: authenticated ingest routes, SQLite storage, error clusters, distinct-user demand aggregation, submission records, webhook notification, and the admin JSON API."
kind: "package-reference"
---


# @deepseek-ai/dsh-platform-insights

English | [中文](README.zh.md)

## Summary

The server plugin owns the receiving side of algorithm insights. It registers `/insights/v1/` routes on `ctx.webServer`, stores outcomes, reports, demands, and submissions in SQLite, aggregates error clusters and per-user demand counts after each write, and serves a token-protected admin JSON API for the console. It is mounted by the `platform-admin` bundle: the dedicated `platform-admin` profile runs it alone, and the opt-in `web-admin` profile runs it beside the user Web bundles. It requires a web server.

## Table of Contents

- [Use this package](#use-this-package)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Configure the row with `database`, `filesDir`, `demandDistinctUsers`, `demandWindowDays`, `retentionDays`, `maxFileBytes`, `maxSubmissionBytes`, `ingestRequestsPerMinute`, `adminRequestsPerMinute`, `notificationWebhook`, and the optional `githubOwner`/`githubRepo`/`githubTokenEnv`/`githubLabels`. The ingest token comes from `IAX_INSIGHTS_INGEST_TOKEN`; the admin token comes from `IAX_INSIGHTS_ADMIN_TOKEN`. Both routes fail closed when the named variable is empty. At startup the server also reads `<DSH_HOME>/platform-insights/deployment.json`; a value present in that file (reporter endpoint, enable flag, aggregate preference, ingest token, admin token) fills the matching variable only when the environment has not already set it. This lets a shared `web-admin` process run without any `IAX_INSIGHTS_*` exports.

Ingest routes:

| Route | Body |
|---|---|
| `POST /insights/v1/events` | `{ events: AlgorithmOutcomeEvent[] }` |
| `POST /insights/v1/reports` | `{ report: AlgorithmReport }` |
| `POST /insights/v1/demands` | `{ demand: AlgorithmDemand }` |
| `POST /insights/v1/submissions` | `{ submission: AlgorithmSubmission }` |
| `PUT /insights/v1/reports/files?id=&sha256=&name=` | Raw attachment bytes |
| `PUT /insights/v1/submissions/files?id=&path=&sha256=` | Raw submission file bytes |
| `GET /insights/v1/health` | no authentication |

Admin routes, all bearing the admin token:

| Route | Effect |
|---|---|
| `GET /insights/v1/admin/overview` | Table counts |
| `GET /insights/v1/admin/reports?limit=&offset=` | One page of reports with payloads |
| `GET /insights/v1/admin/errors?limit=&offset=` | One page of error clusters |
| `GET /insights/v1/admin/demands?limit=&offset=` | One page of demands by distinct users |
| `GET /insights/v1/admin/submissions?limit=&offset=` | One page of submissions |
| `GET /insights/v1/admin/audit?limit=&offset=` | One page of admin actions |
| `GET /insights/v1/admin/settings` | Effective thresholds, limits, and notification switches |
| `GET /insights/v1/admin/files?kind=&id=&sha256=&path=` | Stored report attachment or submission file |
| `POST /insights/v1/admin/demand-update?id=` | Set `{status}` to `open`, `planned`, `done`, or `wontfix` |
| `POST /insights/v1/admin/submission-review?id=` | Set `{status}` to `accepted`, `rejected`, or `needs-review` |
| `POST /insights/v1/admin/delete` | Erase one `{anonymous_id}` |

The five list routes accept `limit` (default 50, maximum 200) and `offset` and answer `{ total, <list> }`; an invalid window answers `400`. A demand opens when its distinct anonymous users inside the window reach `demandDistinctUsers`; one webhook notification and, when configured, one GitHub issue are attempted for each new open demand and each new error cluster. Report and submission payloads are structurally validated before storage: required fields, safe relative file paths, SHA-256 digests, byte counts, and total size. User code is never executed. `delete` removes the identity's rows and file directories and recomputes both distinct-user counters.

Every ingest and admin request is counted in a per-process fixed one-minute window keyed by the shared token; a request over the configured ceiling answers `429`.

## Dev Note

`apply` owns the database, every route, and both timers through `ctx.effect`, so disposing the row closes the listener and the database. `ingestEvent` and the service interface are exported for tests; production callers reach them only through the routes.

## Model Experience

None, as the server receives and serves insights records without contributing model input.

#### KV Cache effect

The server does not change model request prefixes.

## Known Limitations and Deferred Work

- **Files are stored, not previewed.** Report attachments and submission files are written under `filesDir` and served one at a time; there is no preview, bulk archive, or virus scan.
- **SQLite has one writer.** The synchronous driver blocks the event loop for each write; expected ingest volume is low.
- **No Typert Remote.** The console uses the token-protected HTTP admin API, so the server publishes no Cordis service.
- **Notifications are best-effort.** A webhook and an optional GitHub issue are attempted once; there is no retry, receipt, or issue deduplication beyond the demand's `notified_at`.
- **Retention removes raw outcomes, reports, and their attachment directories.** Aggregate rows and submission files survive, and the deletion timer runs once per day.
- **Rate limits are per-process fixed windows.** They are keyed by the shared token, not per user, and are not distributed across replicas.
