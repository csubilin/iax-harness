---
description: "The operator insights bundle: inserts the server and console rows for the dedicated platform-admin profile or the shared web-admin profile."
kind: "package-bundle"
---


# @deepseek-ai/iax-platform-admin-workspace

English | [中文](README.zh.md)

## Summary

The bundle carries no runtime code of its own. Its `cordis.patch.yml` inserts `iax-platform-insights` (the Host server) and `iax-platform-insights-console` (the Client panel). The shipped `platform-admin` profile selects `@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, and this bundle. The opt-in `web-admin` profile adds it to the user Web bundles for a single-backend deployment; no Desktop template includes it.

## Table of Contents

- [Use this package](#use-this-package)
- [Dev Note](#dev-note)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

The bundle is checkout-local, so launch it from a source checkout:

```sh
pnpm install
pnpm run build
IAX_INSIGHTS_INGEST_TOKEN=ingest-secret IAX_INSIGHTS_ADMIN_TOKEN=admin-secret \
  pnpm dsh --profile platform-admin --no-open --port 8899
```

The CLI prints a `dsh web:` URL carrying a login token; open that URL, then open the "Platform insights" sidebar entry and paste the admin token. The ingest token authenticates reporter uploads only; the console never sees it. The server's row config may override the database path, demand thresholds, retention, and webhook URL. The same two tokens can come from the deployment file described below.

### Shared backend (simplified)

For one process that serves both the user Web UI and this console, write the deployment settings once to `$DSH_HOME/platform-insights/deployment.json` (default `~/.dsh/platform-insights/deployment.json`) and launch the `web-admin` profile without environment variables:

```json
{
  "endpoint": "http://192.168.1.10:8899/insights/v1",
  "enabled": true,
  "aggregateSignals": true,
  "ingestToken": "ingest-secret",
  "adminToken": "admin-secret"
}
```

```sh
pnpm dsh --profile web-admin --no-open --port 8899 --host 192.168.1.10
```

The profile is the user `web` bundle list plus this bundle. At startup the server reads the file and fills unset `IAX_INSIGHTS_ENDPOINT`, `IAX_INSIGHTS_ENABLED`, `IAX_INSIGHTS_AGGREGATE`, `IAX_INSIGHTS_INGEST_TOKEN`, and `IAX_INSIGHTS_ADMIN_TOKEN`; an explicit environment value still wins. An endpoint without `enabled` turns delivery on, and an omitted `aggregateSignals` leaves the reporter row's preference. Open the printed URL: the sidebar carries both the user workspace and "Platform insights"; enter the file's `adminToken` there. For a loopback-only deployment use `http://127.0.0.1:8899/insights/v1` and omit `--host`. The file holds both tokens, so restrict it to the operator account. The console is mounted in every user's Web UI; the admin token still gates its data, but use the split profiles when users are untrusted.

### Multi-machine deployment

The backend serves the page; other computers need a browser, not a second `dsh` server.

1. On computer 1, write the deployment file with the LAN endpoint shown above and start the shared backend. The listener binds only the concrete address, the wildcard address is rejected, and the reporter targets the same address because loopback is not bound:

```sh
pnpm dsh --profile web-admin --no-open --port 8899 --host 192.168.1.10
```

Allow inbound TCP 8899 in computer 1's firewall, then open the printed `http://192.168.1.10:8899/?token=...` URL on computer 1.

2. On computer 2, open `http://192.168.1.10:8899/` and sign in with a login link copied from computer 1's Settings → Remote connection, a QR code, or a pairing request. No `dsh` installation or frontend server is needed; computer 1 serves the page.
3. On computer 4, repeat step 2 and enter the admin token in the "Platform insights" panel. Computer 1 can do the same.
4. On computer 5, launch the Desktop app. It runs its own local Host; it does not join computer 1's backend for chats. Open **Application → Shared Insights Host…**, enter the file's endpoint and `ingestToken`, enable sharing, and restart the app. The settings stay under Electron userData and reach the Host without a profile edit. A current Desktop build is required.

Every signed-in browser is an owner of the shared Host; the admin token only separates the insights console. Use HTTPS (`--tls-cert`/`--tls-key`) or a trusted network, because plain HTTP carries the login token.

### Packaged and installed deployments

`pnpm package:iax -- win-x64` (or `mac-arm64`/`mac-x64`) builds the Desktop installer. An installed Desktop is a user-side client: a current installer includes the reporter and tool-card action, but never this operator console. After installing on computer 5:

1. Open **Application → Shared Insights Host…**, enter the ingest base URL and token, enable sharing, and save. The values stay under Electron userData; no profile patch or environment variable is needed.
2. Restart the app so the Host picks up the settings. Optionally set `DSH_HOME` before the first launch when you want a predictable Harness data directory.

A current installer also carries the admin bundle, so the installed `dsh` command can serve the shared backend on that machine. Write the same `deployment.json` under that command's harness home (default `~/.dsh`; this is separate from the Desktop app's userData home) and launch:

```sh
dsh web-admin --no-open --port 8899 --host 192.168.1.10
```

Other browsers open the printed URL. `dsh web` starts the user-only Web host; `dsh web-admin` adds this operator console. The command reads the deployment file, so no environment block or profile edit is needed.

The shared Web backend has no installer of its own. The private IAX bundles are packed into the Desktop install by the `iax` release family and are not published to npm; npm's `dsh web` does not contain them. Run computer 1 from a built source checkout, or use the installed Desktop command above. If you need a dedicated distributable server artifact, build one from that checkout or extend the release packaging. Computers 2 and 4 still need only browsers.

### Connect user reporters

Users run their own `web` profile; nothing reaches this server until their reporter has an endpoint. Only the process that mounts the insights server reads the deployment file; a separate user-side `web` process still takes the reporter settings from its environment. Start that process with the operator's reachable address and the shared ingest token; no profile edit is needed:

```sh
IAX_INSIGHTS_ENDPOINT=http://192.168.1.10:8899/insights/v1 \
IAX_INSIGHTS_ENABLED=true IAX_INSIGHTS_AGGREGATE=true \
IAX_INSIGHTS_INGEST_TOKEN=ingest-secret pnpm dsh web
```

An explicit `/algorithm-request <text> --send`, `/algorithm-report --upload`, or `/algorithm-submit <dir> --send` uploads even with `aggregateSignals` off; the Settings switch controls only automatic content-free outcome events. Demands, reports, and submissions then appear in the console. For users on other machines, bind the operator server to a concrete LAN address (`--host 192.168.1.10`; the wildcard address is rejected) or put it behind HTTPS; keep the admin token and the console operator-only.

The Desktop app is a user-side client: it composes the same `web` bundles and points its reporter at this server through **Application → Shared Insights Host…**, but the operator console is not a Desktop feature. Run this profile as its own web deployment.

The bundle depends on both packages, so the profile installation resolves them from the workspace. The server row requires a web server; the profile provides one through `dsh-web-app`.

## Dev Note

The rows are inserted by this bundle rather than by the shared platform bundle so the default user profile never mounts the ingest listener or the operator panel; the opt-in `web-admin` profile adds both deliberately for a single-backend deployment.

## Model Experience

None, as the bundled server and console do not contribute model input.

#### KV Cache effect

The bundle does not change model request prefixes.

## Known Limitations and Deferred Work

- **The bundle is checkout-local.** Its dependencies use `workspace:*`; a published bundle needs versioned dependencies.
- **The server and console use the same web app.** There is no separate admin executable or port.
- **Tokens live in the environment or the deployment file.** The bundle offers no rotation UI.
- **No Desktop template.** The admin profile is a `dsh` web composition; it is not added to the Desktop product.
- **No server installer.** The shared Web backend runs from a source checkout; the `iax` package target builds the Desktop installer only.
- **The shared profile exposes the console panel to every user.** The admin token still gates its data, but this is not a multi-tenant permission model; the split `web` + `platform-admin` pair is safer when users are untrusted.
