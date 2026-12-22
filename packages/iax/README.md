---
description: "Shared IAX plugins: the view host, the sidebar brand, the capability workshop, the publisher, the function library and the catalog helper the domain bridges use."
kind: "package-group"
---

# IAX shared plugins

English | [中文](README.zh.md)

## Summary

The IAX umbrella. Its platform-wide packages live directly under `iax/`; the three domain groups live in `iax/iam/` (Mining and Drawing tools, views, algorithm bridge and repository), `iax/iac/` (Civil tools, algorithm bridge and view) and `iax/iaa/` (Architecture tools, algorithm bridge and view). The shared `views` package owns the route table, the event store, the model-facing view tools, the native bridge and the 2D `.iaxp` pane; each domain package supplies one descriptor and vendors only its own wasm page. `brand`, `capability-forge`, `app-publisher` and `frozen-functions` serve every domain; `algorithm-catalog` is the domain bridges' catalog library.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

<a id="packages"></a>
## Packages

| Package | Role |
| --- | --- |
| [`Views`](views/README.md) | Shared view host, 2D `.iaxp` preview, and the domain-registration services. |
| [`Brand`](brand/README.md) | The platform mark and name in the sidebar's single-occupancy brand slots. |
| [`CapabilityForge`](capability-forge/README.md) | Candidate discovery, scaffolding, material distillation, validation, capability packaging and auditing for workflow capabilities. |
| [`AppPublisher`](app-publisher/README.md) | Publishes a selection of functions beside a domain native executable as a portable desktop app, and serves the sidebar publish-app dialog. |
| [`FrozenFunctions`](frozen-functions/README.md) | Publishes capability packages as public or workspace-private Harness functions, lists and runs them offline, shows them above the composer, and opens the publish-app dialog. |
| [`AlgorithmCatalog`](algorithm-catalog/README.md) | Builds search, describe and run tools over a domain's Python algorithms. |

<a id="related-documentation"></a>
## Related documentation

- [The Mining bundle](../bundle/iam/README.md) contributes the `.iam`/`.iamh` domain.
- [The Civil bundle](../bundle/iac/README.md) contributes the `.iac`/`.iach` domain.
- [The Architecture bundle](../bundle/iaa/README.md) contributes the `.iaa`/`.iaah` domain.
- [The shared platform bundle](../bundle/iax/README.md) installs `brand`, `capability-forge`, `app-publisher` and `frozen-functions` once beside any domain.

<a id="dev-note"></a>
## Dev Note

The shared 2D domain reads `nativeBinDir`/`fontsDir` from the `views` row; the Mining, Civil and Architecture packages read their own rows. A profile can configure each view row, or set `IAM_NATIVE_DIR`/`IAM_FONTS_DIR` once.

`algorithm-catalog` also has no row: the IAC and IAA bridge packages depend on it and pass their interpreter, package directory and schema join, so the catalog adds no second schema and no second registration point.
