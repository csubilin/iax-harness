---
description: "Show the IAX mark and product name in the Harness sidebar."
kind: "package-bundle"
---

# IAX brand

## Summary

Occupies the Harness sidebar's two single-occupancy brand slots: the platform mark and the product name. The host half registers nothing; the client half draws an SVG mark in the platform colour and reads the name from the sidebar locale dictionary. The package is separate from the view packages because the slots are `kind: 'single'`, and separate from every domain because the product is one brand whichever domain a workspace reads.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Model Experience

None, as the package renders sidebar branding without contributing model input.

#### KV Cache effect

The package does not change model request prefixes.

## Known Limitations and Deferred Work

- **Two copies of the mark exist.** The plugin's copy and the rebrand patch's fallback in `ui-sidebar` must change together; a profile without the plugin draws the patched fallback, and the two are expected to render identically.
- **The name comes from the harness locale.** The plugin supplies the slot occupant, not the dictionary; renaming the product in a shipped language is a harness-locale patch.
- **No settings and no page.** The package contributes chrome only; it registers no tool, prompt section, or model input.

<a id="dev-note"></a>
### Dev Note

See the [IAX bundle](../../bundle/iax/README.md) for the shared platform composition.
