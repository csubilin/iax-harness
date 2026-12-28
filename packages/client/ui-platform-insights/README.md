---
description: "The platform insights console Client plugin: a sidebar panel that reads the admin HTTP API with an operator token and renders overview, error, demand, and submission tables with review actions."
kind: "package-reference"
---


# @deepseek-ai/dsh-client-ui-platform-insights

English | [中文](README.zh.md)

## Summary

The console is a Client plugin contributed to the harness shell. It registers one `main` panel and one `sidebar.panellist` entry. The page asks for the deployment's admin token and routes between seven views, reading only the active view's admin route; list views page 50 rows at a time, a report's details open in a drawer, and demand status, submission review, and file downloads use the same API. It never holds a Host service and never renders raw geometry content.

## Table of Contents

- [Use this package](#use-this-package)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Mount the package only through the `platform-admin` bundle: the `platform-admin` profile selects it alone for a dedicated operator deployment, and the opt-in `web-admin` profile selects it beside the user Web bundles. The default web and Desktop templates do not include it. The operator enters the token in the panel; it is kept in `sessionStorage` for the tab and sent as a bearer header on each request. The token is configured on the server as `IAX_INSIGHTS_ADMIN_TOKEN`.

The page routes between these views:

| Section | Content |
|---|---|
| Overview | Outcome, report, cluster, demand, and submission counts |
| Settings | Effective demand threshold, window, retention, file limits, rate limits, and notification switches |
| Reports | Domain, algorithm, consent scope, received time, attachment download |
| Errors | Domain, algorithm, reason, error code, distinct users, events, last seen |
| Demands | Domain, request key, distinct users, events, status, last seen, status action |
| Submissions | Domain, algorithm, status, received time, file download, accept/reject/needs-review actions |
| Audit | Latest admin actions with actor, action, object, and time |

## Dev Note

The panel follows the plugin manager's `main` keyed-slot and `sidebar.panellist` registration pattern. It deliberately uses the existing token-protected HTTP API instead of a Typert Remote so the server package carries no generated Remote artifacts.

## Model Experience

None, as the operator console reads the admin API without contributing model input.

#### KV Cache effect

The console does not change model request prefixes.

## Known Limitations and Deferred Work

- **Downloads are one file at a time.** A report attachment or submission file downloads through the admin route; there is no preview or bulk archive.
- **Two locales are translated.** English and Chinese copy are real; the other shipped locales fall back to English.
- **No search and no cluster detail drawer.** List views page and report details open in a drawer; there is no text search, filter, or error-cluster detail view yet.
- **The token is held in `sessionStorage`.** A private window without storage still works for the current page session, but the token is not remembered.
- **The page assumes the harness origin is the API origin.** A reverse-proxied deployment with a path prefix needs a configurable base URL.
- **No optimistic UI.** Each action reloads the active view's current page.
