# Agent Note: Algorithm insights as plugins: failure reports, demand signals, submissions, and the platform console

Status: proposed

English | [中文](2026-12-09-iax-algorithm-insights-platform.zh.md)

## Problem

IAX algorithms are discovered and run through domain tools (`iaa_algorithm_run`, `iac_algorithm_run`, `iam_algorithm_run`). When one fails, the model sees a tool error or a refusal value; the platform sees nothing. The same is true when the catalog has no entry for what a user needs: a zero-result search or an unknown id is answered and forgotten. Users who implement their own algorithm keep it in `<workspace>/.iax/algorithms/`, invisible to the platform. The platform cannot measure which algorithms fail, cannot distinguish one user's unusual request from a repeated demand, and cannot collect implementations it should add to the catalog.

Existing session telemetry is not a substitute. `FEEDBACK_ONLY` releases the complete canonical Session prefix only after explicit feedback; it has no per-event consent scope, no structured algorithm reports, no demand aggregation, and no submission review. A platform owner has no console to read any of it.

The change must preserve a hard rule: no algorithm input data, error payload, or user source leaves a machine without a recorded user decision. The model's own judgment is not consent.

The harness is all-plugin. This capability must also be a composition of Cordis rows, not a new application: no `apps/` entry, no standalone server executable, and no second SPA. The only launch surface is a shipped profile that mounts the plugin rows.

## Proposal

Add one library, three plugins, and one bundle:

1. `@deepseek-ai/iax-insights-protocol` — the versioned wire and storage types shared by the reporter, server, and console. It has no lifecycle and registers nothing, following the `algorithm-catalog` library precedent.
2. `@deepseek-ai/iax-algorithm-insights` — the per-user plugin. Its Host face observes algorithm tool results, records local signals, registers the report/request/submit commands and the `algorithm_report` tool, and delivers consented data. Its Client face renders the settings row and the tool-card action. Both faces mount as ordinary plugin rows.
3. `@deepseek-ai/iax-platform-insights` — the Host plugin that owns ingest routes, SQLite, aggregation, notifications, and the admin Remote service.
4. `@deepseek-ai/iax-platform-insights-console` — the Client plugin that renders the operator console in the harness shell, using the Remote the server plugin publishes.
5. `@deepseek-ai/iax-platform-admin-workspace` — the bundle that inserts the server and console rows as one composition.

The user-facing reporter joins the existing shared platform bundle `@deepseek-ai/iax-platform-workspace`, so every domain profile gets it without a new row per domain. The server and console live in a separate bundle and a separate shipped profile, so end-user profiles never mount the operator surface.

### Consent model

Four payload tiers, each with a distinct authorization act:

| Tier | Content | Authorization |
|---|---|---|
| Aggregate signal | domain, tool, algorithm id, outcome, reason, version numbers, normalized query hash | One-time setting, no content |
| Minimal report | metadata plus error message excerpt, stderr excerpt, argument hash/size, environment | The user's answer to `ask_user_question` for that failure |
| Session report | minimal report plus the redacted Session events from the failed `tool/call` through its `tool/result` | A second `ask_user_question` option for that failure |
| Files and source | user-selected attachments or a submission bundle | The user's explicit selection and confirmation of the exact file list and hashes |

The model never chooses an upload scope on its own. The report tool verifies that the current Session contains the matching user-question answer before it accepts a report, and refuses with a readable reason otherwise. Aggregate signals are the only content-free tier enabled by a setting; they carry a hash, not query text.

### Model-facing behavior

The shared instruction lives once in the protocol package and is appended by each plugin that owns a run tool. The `run` tool descriptions of the three domains gain one paragraph, and the IAM bridge's `iam_algorithm_run` description gains the same paragraph:

> When an algorithm call fails with an execution failure, a status-3 refusal, a timeout, or an invalid result, do not retry silently. First call `ask_user_question` once, describing the algorithm and error and offering the exact report choices. Call `algorithm_report` only with the user's chosen scope; never call it before the user answers. Missing inputs, invalid arguments, and unknown ids are not failures and must not trigger this question.

The new `algorithm_report` tool, registered by the reporter plugin, is the only model-facing upload entry:

| Parameter | Meaning |
|---|---|
| `scope` | `minimal`, `session`, `local`, or `none`, matching the user's answer |
| `note` | Optional user remark |
| `attach` | Optional workspace-relative paths the user selected; default empty |

The tool resolves the last unreported failure in the Session, pairs its `tool/call` and `tool/result`, builds the report, writes `.iax/insights/outbox/reports/<report_id>.json`, and uploads when the scope is an upload scope and the deployment has an endpoint. A missing or mismatched answer returns `{ok: false, refused}`; the model can correct it. The tool never accepts raw file content inline.

`ask_user_question` options are fixed labels exported from the protocol package so the description, the question, and the verification cannot drift:

- `Upload minimal report (metadata only)`
- `Upload with this session excerpt`
- `Save locally only`
- `Do not report`

### Reporter plugin

`@deepseek-ai/iax-algorithm-insights` has two plugin faces.

Host face:

- Subscribes to `tools/result`. It classifies algorithm tool outcomes without parsing rendered text:
  - `needs_input` and `INVALID_ARGS` are input mistakes; no signal.
  - An unknown id is a gap; a zero-result search is a gap.
  - A status-3 refusal is a refusal.
  - `ALGORITHM_BRIDGE_*` errors, timeouts, missing bridges, invalid JSON, and result-schema violations are failures.
- Appends one log-only `algorithm/outcome` Session event for each gap, refusal, or failure. The event references the existing `callId` and adds only classification and versions; it does not duplicate arguments, results, or error text. It is declared `ignorable: true` and does not change `SESSION_FORMAT_VERSION`.
- Registers `algorithm_report` and the three commands.
- Builds reports and bundles, applies redaction and secret scanning, writes the outbox, and runs a retrying delivery queue. An upload is idempotent by `report_id`.
- Registers the aggregate-signal setting through `configForms` and serves it in the General → Data settings group.
- Reads `IAX_INSIGHTS_ENDPOINT`, `IAX_INSIGHTS_ENABLED`, `IAX_INSIGHTS_INGEST_TOKEN`, and `IAX_INSIGHTS_AGGREGATE` as overrides for row configuration, so a shell can supply deployment settings without a profile edit. The Desktop application's **Application → Shared Insights Host…** form uses them.
- The insights server reads `<DSH_HOME>/platform-insights/deployment.json` at startup and fills those variables, plus its own tokens, only where the environment is unset. The shared `web-admin` process therefore starts with no `IAX_INSIGHTS_*` exports; the reporter reads the overrides at send time because the server row applies after it.

Client face:

- Registers a `settings.general.group.data.item` row: "Algorithm improvement data" with an on/off switch for aggregate signals and a line naming what is and is not sent.
- Registers an optional result action on algorithm tool cards: "Report this problem". It opens the same question through the client question surface and never uploads by itself.
- Registers localized copy under its own namespace. It does not add a new global surface.

Commands:

| Command | Behavior |
|---|---|
| `/algorithm-report` | Builds a report for the last unreported failure and prints a preview plus the outbox path; `--upload` sends an already consented report, `--attach <path>` adds one file |
| `/algorithm-request <text>` | Prints the normalized request and its hash; a second invocation with `--send` records and uploads it as an explicit demand |
| `/algorithm-submit <dir>` | Validates, prints the file list with sizes and hashes, and requires `--confirm` before packaging; `--send` uploads |
| `/algorithm-report --list` | Lists local reports, their consent scope, and their delivery state |

Commands are user-typed, so the second invocation is the authorization act. No command requires the model to be in the loop.

### Server plugin

`@deepseek-ai/iax-platform-insights` is a Host plugin mounted by the `platform-admin` bundle; the dedicated `platform-admin` profile runs it alone, and the opt-in `web-admin` profile runs it beside the user Web bundles. It:

- Opens the SQLite database at `<DSH_HOME>/platform-insights/insights.sqlite` with `node:sqlite`, WAL, and a versioned schema. Attachments and submission files live under `<DSH_HOME>/platform-insights/files/`.
- Registers ingest routes on `ctx.webServer` under `/insights/v1/`:
  - `POST /insights/v1/events` — batched outcomes and gaps, maximum 1 MiB and 100 rows.
  - `POST /insights/v1/reports` — report metadata, then `PUT /insights/v1/reports/:id/files/:sha256`, then `POST /insights/v1/reports/:id/complete`.
  - `POST /insights/v1/submissions` — submission metadata, then per-file `PUT`, then `POST /insights/v1/submissions/:id/complete`.
  - `GET /insights/v1/health` — unauthenticated liveness only.
  - Ingest authentication is a write-only bearer token from `IAX_INSIGHTS_INGEST_TOKEN`; the route fails closed when the variable is unset. Bodies are schema-validated, size-limited, and rate-limited per token. The server never logs an IP address or a user agent.
- Owns every route and timer through `ctx.effect` / `ctx.on`, so disposing the row closes the listener, stops aggregation, and releases the database. A second mount in the same context fails loud.
- Aggregates after each ingest:
  - Error clusters keyed by `domain + algorithm + reason + error code + catalog version`, with report and distinct-user counts.
  - Demands keyed by `domain + operation + normalized key hash`, with a per-user-per-day unique row. A demand crosses to `open` when it reaches `demandDistinctUsers` distinct anonymous users inside `demandWindowDays`.
- Sends one notification per new demand or new error cluster through a configured webhook, and optionally opens a GitHub issue with the configured token. Notification payloads contain no anonymous ids.
- Runs retention and deletion as timer effects. `deleteAnonymous` removes the identity's events, reports, files, submissions, and demand-user rows; it keeps aggregate counts correct and writes an audit row.
- Publishes a `platformInsights` Typert Remote service for the console: overview, error clusters, reports, demands, submissions, review, deletion, settings, and audit log. File reads stream through the Remote and write an audit row.

The plugin can be mounted without the console for ingest-only deployments. It requires `webServer`; a profile that lacks one skips the row rather than inventing a second HTTP stack.

### Console plugin

`@deepseek-ai/iax-platform-insights-console` is a Client plugin, mounted only by the `platform-admin` bundle; the opt-in `web-admin` profile mounts that bundle beside the user Web bundles:

- Registers the `platform-insights` panel in the `main` keyed slot and one `sidebar.panellist` entry, following the plugin manager page pattern. It is absent from every profile that does not mount the bundle.
- Routes between seven views: Overview, Reports, Errors, Demands, Submissions, Settings, Audit. List views fetch one `limit`/`offset` page at a time and report payloads open in a drawer.
- Injects `remote.platformInsights` through `ctx.remoteAccess.whenAccess`; when the server row is absent or the current Peer lacks access, the panel renders an explicit unavailable state instead of empty data.
- Uses the existing client primitives, locale dictionaries, and theme; there is no second SPA or build system.
- Never renders raw geometry content in a list. Attachments and submission files require an explicit download action, which is audited.
- Submission review is a decision plus a note; "accepted" records that the platform will integrate the algorithm. The console has no publish action and the server has no catalog-write path.

### Data model

The protocol package exports the versioned records. The server stores them in these tables:

| Table | Key content |
|---|---|
| `outcomes` | event id, anonymous id, domain, tool, algorithm, operation, outcome, reason, error name/code/hash, versions, query hash, optional consented text |
| `reports` | report id, outcome id, anonymous id, consent scope, payload JSON, cluster id, status |
| `attachments` | report id, file name, sha256, bytes, storage path |
| `error_clusters` | cluster id, domain, algorithm, reason, error code, catalog version, counts, status, issue link |
| `demands` | demand id, domain, operation, key hash, optional text, counts, window, status, issue link, notified time |
| `demand_users` | demand id, anonymous id, day — the deduplicated identity set |
| `submissions` | submission id, anonymous id, domain, algorithm id, manifest JSON, license JSON, consent JSON, files JSON, bundle sha256, status, validation JSON, review JSON |
| `audit_log` | time, actor, action, object type, object id, detail JSON |

`SCHEMA_VERSION` is monotonic. Unknown payload fields are rejected at ingest, not stored for later interpretation.

### Submission formats

A submission is one directory in one of three forms:

| Form | Contents | Use |
|---|---|---|
| `workspace-python` | `manifest.json` + `algorithm.py` with `run(**kwargs)` + optional tests and samples | The existing `<workspace>/.iax/algorithms/<dir>` format; the platform can adopt it as a workspace algorithm or provider |
| `workflow` | A frozen capability directory: manifest, `workflow.py`, lock, acceptance evidence | A workflow the user already ran and accepted |
| `native-source` | Source tree, build notes, license, and a metadata manifest | Review only; the server never builds or runs it automatically |

Validation rejects absolute paths, `..` escapes, symlinks leaving the directory, missing manifests, missing license statements, and files above the configured size. A secret scan runs before packaging and again at ingest; a finding blocks the upload until the user removes the file. The manifest and every file are hashed; `submission.json` records the consent statement, anonymous id, optional contact, and the exact file list.

### Configuration

Reporter (`@deepseek-ai/iax-algorithm-insights`):

```yaml
config:
  endpoint: https://insights.example.com/insights/v1
  enabled: true
  aggregateSignals: false
  maxAttachmentBytes: 52428800
```

Server (`@deepseek-ai/iax-platform-insights`):

```yaml
config:
  demandDistinctUsers: 3
  demandWindowDays: 30
  retentionDays: 180
  notification:
    webhookUrl: https://hooks.example.com/...
```

The ingest token comes from the environment, never from the profile file. The reporter's endpoint and token are deployment configuration; a client installed without them still records local signals and local reports, and never attempts a network call.

### Plugin topology and registration

```
packages/insights/protocol/           @deepseek-ai/dsh-insights-protocol           library
packages/insights/reporter/           @deepseek-ai/dsh-algorithm-insights          Host plugin
packages/insights/server/             @deepseek-ai/dsh-platform-insights           Host plugin
packages/client/ui-platform-insights/ @deepseek-ai/dsh-client-ui-platform-insights Client plugin
packages/bundle/iax-platform-admin/   @deepseek-ai/iax-platform-admin-workspace    bundle
```

The reporter row is added to `packages/bundle/iax/cordis.patch.yml`. The admin bundle's patch inserts the server and console rows. `PROFILE_TEMPLATES['platform-admin']` selects `@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, and `@deepseek-ai/iax-platform-admin-workspace`. The packages are listed in `packages/iax/manifest.json`, the bundle list, and the relevant test package lists. The `platform-admin` profile is launched with `dsh --profile platform-admin`; it is not added to the default web or Desktop templates. A separate `web-admin` template selects the full `web` bundle list plus `@deepseek-ai/iax-platform-admin-workspace` for a single-backend deployment; the console is then visible to every user and the admin token still gates its data.

### Testing

Unit tests cover classification, redaction, secret scanning, consent verification, report and bundle building, delivery retry, SQLite schema and aggregation, demand thresholds and per-day dedupe, ingest authentication and limits, submission validation and quarantine, deletion, and audit writes. Client tests cover the reporter's settings row and the tool-card action's report-question selection, plus the console's routing, paging, report drawer, and unauthorized state. The Desktop settings store, its environment mapping, and the reporter's environment delivery have unit tests. End-to-end coverage for `/algorithm-report` through the shipped Web composition and a `platform-admin` boot against an ephemeral database remains a repository follow-up. Snapshot tests update the model-visible tool descriptions, the new `algorithm_report` schema, and the TypeScript/Python SDK expected outputs in the same change.

### Implementation status

The first implementation ships `packages/insights/protocol`, `packages/insights/reporter`, `packages/insights/server`, `packages/client/ui-platform-insights`, and `packages/bundle/iax-platform-admin`. The shared platform bundle mounts the reporter; the `platform-admin` profile mounts the server and console, and the opt-in `web-admin` profile mounts both the user web bundles and the admin bundle for a single-backend deployment.

The shipped reporter writes a local JSONL outbox and resolves failures and consent from the canonical `tool/call`/`tool/result` pair instead of appending a plugin-record Session event; production code outside `packages/experimental/` may not write plugin records. The console reads a token-protected HTTP admin API rather than a Typert Remote, so the server package carries no generated Remote artifacts. The reporter's settings row edits `aggregateSignals`; report attachments and submission files transfer through the ingest routes and download through the admin route. Rate limiting, optional GitHub issue creation, submission structural validation, file deletion with the identity, and Settings/Audit console views are implemented. The reporter's client face registers the tool-card report action, which reopens the still-answerable report question and never uploads; the console routes between seven views, pages each list through `limit`/`offset`, and opens report payloads in a drawer. The Desktop app's Application menu exposes **Shared Insights Host…**, which stores the endpoint and write-only token outside the Harness profile and injects them into its Host as `IAX_INSIGHTS_*`.

## Alternatives considered

**Reuse session telemetry's `FEEDBACK_ONLY` as the only transport.** It already has consent, redaction, identity, and retry. It also releases the complete Session prefix, cannot express a minimal per-event report, has no demand aggregation or submission review, and gives the operator no console. The dedicated server plugin keeps each consent scope separate and stores structured records.

**Build a standalone admin SPA with its own server and build.** It would isolate the operator surface cleanly. It also adds a second UI stack, a second authentication system, a second deployment, and duplicate theme and locale work, and it breaks the all-plugin launch rule. A Client plugin in an admin-only profile reuses the harness shell, auth, and primitives while still being absent from user profiles.

**Put the server and console in one package row.** One package is fewer files. It also makes an ingest-only deployment carry the browser bundle and couples the console's release to the server's. Separate Host and Client plugins compose independently; the bundle puts them together for the operator.

**Aggregate demand on the client.** A client sees one harness home. The "multiple users" rule cannot be computed there, and a client that tried would either over-count one user's retries or miss every other installation. Aggregation belongs to the server plugin.

**Upload failures automatically after a classifier decides.** It would produce more data. It would also send error text and possibly file references without a user decision, which the platform's own confidentiality boundary forbids. The model asks, and the host verifies the answer.

**Let the model upload directly after `ask_user_question` without a follow-up tool.** The host sees the user's answer only as a user message; free-form text is not a reliable consent record and a prompt-injected model could fabricate it. A dedicated tool resolves the last failure and checks the recorded answer, so the upload path has one verifiable entry.

**Store reports as JSON files and skip SQLite.** Files are easy to inspect. Clustering, distinct-user counts, thresholds, and review state need queries and transactions; SQLite is already the repository's embedded store. The outbox stays JSON files.

**Use multipart upload for reports and submissions.** It would be one request. It also needs a multipart parser and makes partial retries awkward. A metadata request plus per-file `PUT` by SHA-256 is idempotent, resumable, and dependency-free.

**Auto-publish accepted submissions.** The console could flip a catalog row when review passes. User code is untrusted and licensing is a human judgment. The server validates in the sandbox and records an acceptance decision; integrating the algorithm into the domain package remains a reviewed repository change.

## Acceptance criteria

- A failing `iaa_algorithm_run`, `iac_algorithm_run`, or `iam_algorithm_run` produces one `algorithm/outcome` event and one question prompt; no report leaves the machine without a matching recorded answer.
- `algorithm_report` writes a redacted report to `.iax/insights/outbox/reports/`; with a configured endpoint and upload scope it reaches the server, and a duplicate `report_id` is accepted once.
- A zero-result search and an unknown id each produce a gap signal. With aggregate signals enabled, three distinct anonymous users in thirty days create one open demand and one notification; two users do not.
- `/algorithm-submit` previews the exact files and refuses an escaping path, a missing license statement, or a secret finding; the server stores the bundle, validates it without executing it in the server process, and the console can review it.
- The `platform-admin` profile shows Overview, Reports, Errors, Demands, Submissions, Settings, and Audit; the default web and Desktop profiles show none of them, while the opt-in `web-admin` profile shows them beside the user Web UI. Deleting an anonymous id removes its rows and files and leaves the aggregate counts correct.
- The protocol, reporter, server, console, bundle, and profile packages build, typecheck, lint, and pass their unit, client, and end-to-end tests; the tool-description snapshots and SDK expected outputs are updated.
- The complete capability launches through `dsh --profile platform-admin` and no new `apps/` entry or standalone server executable exists.

## Risks

- Consent friction can suppress data. The question appears only for genuine failures, offers a local-only option, and never blocks retrying the algorithm.
- A model can ignore the description. The host tool still refuses without a recorded answer; the failure is a visible tool error, not a silent upload.
- User-selected attachments can still contain confidential geometry or credentials. The preview, hash list, secret scan, and per-file choice reduce the risk but cannot remove it; the platform must treat submissions as untrusted and access-controlled.
- The aggregate-signal setting is per harness home, and one person can have several homes. Distinct-user counts are approximate and must not be used as billing or contractual metrics.
- The backend is a new network listener and an operator surface. A write-only token limits damage, but a deployment must use HTTPS, restrict network access, rotate the token, and keep the admin profile off user machines.
- SQLite's single writer bounds ingest throughput. The expected volume is low; a deployment that outgrows it needs a different store, not a larger queue.
- Demand normalization by hash misses synonyms and misspellings. The explicit request command and the optional text are the only content the platform can cluster semantically; auto signals remain exact-key.
- Submission review is a human process. The console shortens it but cannot verify authorship, patent rights, or fitness for a domain; those remain explicit review steps.
