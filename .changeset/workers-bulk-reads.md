---
'@mieweb/cloud-adapters': minor
---

Support multi-key text and JSON reads in memory and Valkey, including null entries for missing KV keys. Honor R2 list metadata selection on filesystem and S3. Filesystem callers must now request metadata with `include`. S3 metadata listings require permission to read object headers.
