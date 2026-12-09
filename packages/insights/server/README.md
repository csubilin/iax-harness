---
description: "The platform insights Host plugin: authenticated ingest routes, SQLite storage, error clusters, distinct-user demand aggregation, submission records, webhook notification, and the admin JSON API."
kind: "package-reference"
---


# @deepseek-ai/dsh-platform-insights

English | [中文](README.zh.md)

## Summary

The server plugin owns the receiving side of algorithm insights. It registers `/insights/v1/` routes on `ctx.webServer`, stores outcomes, reports, demands, and submissions in SQLite, aggregates error clusters and per-user demand counts after each write, and serves a token-protected admin JSON API for the console. It is mounted by the `platform-admin` profile and requires a web server.

## Table of Contents

- [Use this package](#use-this-package)
- [Dev Note](#dev-note)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Configure the row with `database`, `filesDir`, `demandDistinctUsers`, `demandWindowDays`, `retentionDays`, and `notificationWebhook`. The ingest token comes from `IAX_INSIGHTS_INGEST_TOKEN`; the admin token comes from `IAX_INSIGHTS_ADMIN_TOKEN`. Both routes fail closed when the named variable is empty.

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
| `GET /insights/v1/admin/reports` | Latest 200 reports with payloads |
| `GET /insights/v1/admin/errors` | Latest 200 error clusters |
| `GET /insights/v1/admin/demands` | Latest 200 demands by distinct users |
| `GET /insights/v1/admin/submissions` | Latest 200 submissions |
| `GET /insights/v1/admin/files?kind=&id=&sha256=&path=` | Stored report attachment or submission file |
| `POST /insights/v1/admin/demand-update?id=` | Set `{status}` to `open`, `planned`, `done`, or `wontfix` |
| `POST /insights/v1/admin/submission-review?id=` | Set `{status}` to `accepted`, `rejected`, or `needs-review` |
| `POST /insights/v1/admin/delete` | Erase one `{anonymous_id}` |

A demand opens when its distinct anonymous users inside the window reach `demandDistinctUsers`; one webhook notification is sent for each new open demand and each new error cluster. `delete` removes the identity's rows and recomputes both distinct-user counters.

## Dev Note

`apply` owns the database, every route, and both timers through `ctx.effect`, so disposing the row closes the listener and the database. `ingestEvent` and the service interface are exported for tests; production callers reach them only through the routes.

## Known Limitations and Deferred Work

- **Files are stored, not previewed.** Report attachments and submission files are written under `filesDir` and served one at a time; there is no preview, bulk archive, or virus scan.
- **SQLite has one writer.** The synchronous driver blocks the event loop for each write; expected ingest volume is low.
- **No Typert Remote.** The console uses the token-protected HTTP admin API, so the server publishes no Cordis service.
- **Notification is a single webhook.** GitHub issue creation, retry, and delivery receipts are not implemented.
- **Retention deletes raw outcomes and reports only.** Aggregate rows survive, and the deletion timer runs once per day.
- **No rate limiter beyond body and batch limits.** A deployment should put the ingest route behind a reverse proxy.
