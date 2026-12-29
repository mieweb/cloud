---
'@mieweb/cloud-adapters': patch
---

Honor conditional writes, SHA-256 checksums, cache control, bulk deletion and pagination on S3-backed R2 buckets. The S3 driver now requires `@aws-sdk/client-s3` 3.700.0 or newer within v3. Run each configured Worker cron trigger on its UTC schedule.
