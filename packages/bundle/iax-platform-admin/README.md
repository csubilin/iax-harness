---
description: "The platform-admin profile bundle: inserts the insights server and console rows as one operator composition."
kind: "package-bundle"
---


# @deepseek-ai/iax-platform-admin-workspace

English | [中文](README.zh.md)

## Summary

The bundle carries no runtime code of its own. Its `cordis.patch.yml` inserts `iax-platform-insights` (the Host server) and `iax-platform-insights-console` (the Client panel). The shipped `platform-admin` profile selects `@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, and this bundle; no user-facing web or Desktop template includes it.

## Table of Contents

- [Use this package](#use-this-package)
- [Dev Note](#dev-note)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Launch the operator composition with `dsh --profile platform-admin`. Set `IAX_INSIGHTS_INGEST_TOKEN` and `IAX_INSIGHTS_ADMIN_TOKEN` in the process environment before starting. The server's row config may override the database path, demand thresholds, retention, and webhook URL. The console appears as a sidebar entry and asks for the admin token.

The bundle depends on both packages, so the profile installation resolves them from the workspace. The server row requires a web server; the profile provides one through `dsh-web-app`.

## Dev Note

The rows are inserted by this bundle rather than by the shared platform bundle so an end-user profile never mounts the ingest listener or the operator panel.

## Known Limitations and Deferred Work

- **The bundle is checkout-local.** Its dependencies use `workspace:*`; a published bundle needs versioned dependencies.
- **The server and console use the same web app.** There is no separate admin executable or port.
- **Tokens are environment-only.** The bundle stores no tokens and offers no rotation UI.
- **No Desktop template.** The admin profile is a `dsh` web composition; it is not added to the Desktop product.
