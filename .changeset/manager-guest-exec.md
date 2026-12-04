---
"@mieweb/cli": minor
"@mieweb/deploy-contract": minor
"mieweb": minor
---

Add `mieweb exec --site <id> --container <id> -- <program> [arg ...]` for running a one-shot command in an existing guest through a provider with the optional `exec` capability. Preserve argument boundaries, output bytes, and the guest process exit status.
