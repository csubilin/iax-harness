---
description: "Shared IAX views: the 2D plot pane and the view host the Mining and Civil domain packages register into."
kind: "package-group"
---

# IAX shared views

English | [中文](README.zh.md)

## Summary

The IAX umbrella. Its shared packages live directly under `iax/`; the three domain groups live in `iax/iam/` (Mining and Drawing tools, views, bridge, forge, publisher, repository), `iax/iac/` (Civil tools and preview) and `iax/iaa/` (Architecture tools and preview). The shared `views` package owns the route table, the event store, the model-facing view tools, the native bridge and the 2D `.iaxp` pane; each domain package supplies one descriptor and vendors only its own wasm page.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

<a id="packages"></a>
## Packages

| Package | Role |
| --- | --- |
| `Views` | Shared view host, 2D `.iaxp` preview, and the domain-registration services. |
| [`IAM`](iam/README.md) | Mining and Drawing domain group. |
| [`IAC`](iac/README.md) | Civil domain group. |
| [`IAA`](iaa/README.md) | Architecture domain group. |

<a id="related-documentation"></a>
## Related documentation

- [The Mining plugins](iam/README.md) contribute the `.iam`/`.iamh` domain.
- [The Civil plugins](iac/README.md) contribute the `.iac`/`.iach` domain.
- [The Architecture plugins](iaa/README.md) contribute the `.iaa`/`.iaah` domain.

<a id="dev-note"></a>
## Dev Note

The package has no README of its own because it is not a leaf plugin: its contract is the two registration services (`iaxViewHost` and `iaxViewClient`) and the descriptor shape in `host/domains.ts` and `client/domains.ts`.

The shared 2D domain reads `nativeBinDir`/`fontsDir` from this package's row; the Mining, Civil and Architecture packages read their own rows. A profile can configure each view row, or set `IAM_NATIVE_DIR`/`IAM_FONTS_DIR` once.
