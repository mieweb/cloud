---
'@mieweb/cloud-adapters': patch
---

Honor create-only R2 writes on the filesystem with `onlyIf: { etagDoesNotMatch: '*' }` or an `If-None-Match: *` header. A competing write returns `null` and preserves the existing value and metadata. Other write conditions now throw instead of silently overwriting data.
