---
description: "Find the shared algorithm reporting records, the workspace reporter, and the operator service."
kind: "package-group"
---

# Algorithm insights

English | [中文](README.zh.md)

## Summary

These packages support reporting algorithm outcomes and reviewing submitted issues. The workspace reporter records reports locally and uses the shared records when a service is configured. The operator service receives and stores reports for review.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

<a id="packages"></a>
## Packages

| Package | Role |
|---|---|
| [`protocol`](protocol/README.md) | Defines versioned reporting and review records. |
| [`reporter`](reporter/README.md) | Records outcomes and handles explicit reports, requests, and submissions. |
| [`server`](server/README.md) | Receives reports and serves the authenticated review API. |

<a id="related-documentation"></a>
## Related documentation

- [Operator profile bundle](../bundle/iax-platform-admin/README.md) assembles the service and console.

<a id="dev-note"></a>
## Dev Note

None.
