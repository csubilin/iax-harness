---
description: "The shared IAX assembly bundle: one profile install brings the sidebar brand, the capability workshop, the app publisher, the function library, and the algorithm insights reporter into a dsh --profile surface."
kind: "package-bundle"
---

# @deepseek-ai/iax-platform-workspace

English | [中文](README.zh.md)

## Summary

Installing this bundle installs the platform-wide IAX plugins: sidebar brand, capability forge, app publisher, functions, and the algorithm insights reporter with its Client face. The package carries no code; `cordis.patch.yml` inserts the `iax-brand`, `iax-capability-forge`, `iax-app-publisher`, `iax-frozen-functions`, `iax-algorithm-insights`, and `iax-algorithm-insights-client` rows, each owned by its package. The domain bundles — `@deepseek-ai/iam-mining-workspace`, `@deepseek-ai/iac-civil-workspace` and `@deepseek-ai/iaa-architecture-workspace` — install the domain tools and views. The shared view host is the separate `@deepseek-ai/iax-views` bundle. The `file:` dependencies suit a local source install; a published bundle needs versioned dependencies.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

### Install into a profile

```sh
pnpm dsh plugin --profile web add <harness>/packages/bundle/iax
```

The shipped `web` profile template lists this bundle beside `@deepseek-ai/iax-views` and the three domain bundles, so a fresh Desktop or `dsh web` profile gets it without a separate install. Install it directly only when composing a profile yourself.

### What you get

The inserted rows: `iax-brand` (sidebar mark and name), `iax-capability-forge` (the six `capability_*` tools), `iax-app-publisher` (`iam_app_publish`, the `dsh app publish` command, and the `/iax-app-publisher` routes behind the desktop-app-publishing dialog), `iax-frozen-functions` (the `iax_function_*` tools, the `/iax-functions` routes, the `sidebar.sections` list with the function-publishing and desktop-app-publishing actions, and the result notice above the composer), and `iax-algorithm-insights` plus its Client row (the reporter, the outbox, the `algorithm_report` tool, the three commands, the General → Data settings row, and the tool-card report action). The forge's Python half and the publisher's source trees are named by the packaged Desktop through environment variables; a source checkout falls back to the sibling IAX build. The reporter is local-only until a deployment names an endpoint; the Desktop app can set that endpoint and its write-only token from **Application → Shared Insights Host…**.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

`src/index.js` is a single `export {}`; `cordis.patch.yml`, named by `dsh.bundle.patch`, is the whole of the package's substance. Each inserted package carries its own identical patch so it can also be installed directly; a profile lists this bundle or those packages for a given plugin, never both.

-----

<a id="further-exploration"></a>
## Further Exploration

- [The shared IAX packages](../../iax/README.md) — the plugins this layer installs and the catalog library the domain bridges use.
- [The Mining bundle](../iam/README.md), [the Civil bundle](../iac/README.md) and [the Architecture bundle](../iaa/README.md) — the domain layers this one sits beside.
- [Bundle package map](../README.md) — the other bundles and what each one composes.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through each inserted row's package, which owns that row's model-facing behavior.

#### KV Cache effect

The bundle itself adds no request prefix; each inserted row's package owns any cache effect.

## Known Limitations and Deferred Work

- **The bundle is checkout-local** — its `file:` dependencies install only from a local source checkout; publishing to an artifact repository requires versioned dependencies.
- **The platform must be built first** — installing without the brand, forge, publisher, frozen-functions, and insights package builds leaves those features unusable.
- **The forge and publisher still speak the IAM format** — a capability is a `.iax/workflows` directory and a published desktop app wraps a domain native executable. The packages are shared, but Civil and Architecture data has no workflow or app-publish format yet.
- **The view host is separate** — this bundle inserts no view row; a profile also needs `@deepseek-ai/iax-views` and a domain bundle for a page.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

**Why a second shared bundle rather than rows in the domain bundles.** The rows are `kind: 'single'` or register global tool names. Inserting them from two domain bundles would duplicate the registration when both domains are installed; a separate bundle listed once is the same shape the shared view host already uses.

**Adding a platform-wide module.** Register the package under `packages/iax/` and add its row here. A module that reads one domain's native data belongs in that domain's bundle instead.

</details>
