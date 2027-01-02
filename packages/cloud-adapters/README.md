# `@mieweb/cloud-adapters`

Off-Cloudflare implementations of the [`@mieweb/cloud`](../cloud) contracts,
plus the Node **host harness** that runs the unchanged worker handler. The
`mieweb` CLI drives this package for the `local` and `mieweb` targets; apps
rarely import it directly.

| Subpath | Target | Backends |
| --- | --- | --- |
| `.` / `./local` | `local` — zero external services | D1→SQLite (`better-sqlite3`, FTS5 kept), R2→filesystem, KV→in-memory, Queues→in-process, Durable Objects→in-process registry, Vectorize→`sqlite-vec`, AI→Ollama when configured |
| `./os` | `mieweb` — os.mieweb.org / self-hosted | D1→libSQL/sqld, Vectorize→libSQL native vectors, R2→S3-compatible (MinIO, SeaweedFS, AWS), KV+Queues→Valkey/Redis; AI + Durable Objects reused from local |
| `./host` | both | `startLocalHost({ config })` — imports the worker, builds `Env`, serves `fetch`/`queue`/`scheduled` |
| `./migrate` | both | `applyMigrations` for wrangler-style D1 migrations |

Importing `./os` registers its drivers into the shared registry
(`registerDriver(name, factory)`), so `createCloudEnv` dispatches by the
`driver` field in `mieweb.jsonc` with no core changes. Support varies by method and option. See the
[service gap map](https://github.com/mieweb/cloud/tree/main/packages/cloud-adapters/contract)
for verified differences and the checks to run before changing targets.

## Backend SDKs are optional peers

Install only what your target uses; each adapter loads its SDK lazily and
throws a clear "install X" error if it's missing.

```sh
# local target
pnpm add -D better-sqlite3 sqlite-vec

# mieweb target
pnpm add -D @libsql/client @aws-sdk/client-s3 ioredis
```

## Configure the `mieweb` target

Copy the `targets.mieweb` block from [`mieweb.sample.jsonc`](./mieweb.sample.jsonc)
into the app's `mieweb.jsonc`, then `mieweb --target mieweb dev`.

### Reading several KV keys

Memory and Valkey accept 1–100 keys for text or JSON reads. Both `get(keys)`
and `getWithMetadata(keys)` return a map with a `null` entry for each missing key.
A stored JSON `null` still has a record in a metadata read. Check the entry
before accessing its fields.

```js
const entries = await env.CACHE.getWithMetadata(['first', 'second'], 'json');
for (const [key, entry] of entries) {
  if (entry === null) continue;
  console.log(key, entry.value, entry.metadata);
}
```

The drivers limit bulk reads to 25 MiB of stored values. They do not emulate
Cloudflare's edge cache. A single-key metadata miss still returns an object
with `value: null` and `metadata: null`.

### Listing R2 metadata

On both filesystem and S3 buckets, request the metadata groups you need with
`list({ include: ['httpMetadata', 'customMetadata'] })`. Unrequested groups
are empty. **Filesystem callers that previously relied on implicit metadata
must now specify `include`.** The filesystem driver supports prefix filtering
and returns a single page.

S3 listings with metadata require `s3:GetObject` permission for a HEAD request
per listed key, with up to eight requests in flight. A plain list needs no
extra requests. If an object disappears or its ETag changes before HEAD, the
driver skips it and preserves the page cursor. Follow `truncated` even on a
short or empty page.

### Create-only R2 writes

On both filesystem and S3 buckets, pass `onlyIf: { etagDoesNotMatch: '*' }`
or `onlyIf: new Headers({ 'If-None-Match': '*' })` to `put`. If the key
already exists, the call returns `null` and leaves its body and metadata intact.

The filesystem driver uses exclusive file creation to pick one winner among
concurrent create-only writes. It rejects other write conditions, including
ETag comparisons and date checks. Unconditional writes still replace objects,
including when `onlyIf` is empty or its ETag fields are `undefined`.
The data and metadata remain separate files, so an I/O failure can leave an
incomplete object.

### S3-backed R2 buckets

Use `@aws-sdk/client-s3` 3.700.0 or newer within v3 and an endpoint that enforces
conditional writes and SHA-256 checksums. The S3 driver also supports replacement with
`onlyIf: { etagMatches: etag }`. HTTP 412 returns `null` for a
conditional write, as does an explicit `NoSuchKey` response to `If-Match`.
Missing buckets, unclassified 404s, conflicts (HTTP 409) and unsupported
conditions throw. If the installed SDK drops a requested condition or SHA-256
header during serialization, the driver stops the write before dispatch.

The driver accepts binary or hexadecimal SHA-256 digests, preserves
`contentType` and `cacheControl`, and requests stored checksums on HEAD and full
GET. A 403 on HEAD triggers a metadata-only retry for objects whose checksums
require extra permissions. The driver rejects PUT requests with MD5, SHA-1,
SHA-384, SHA-512 or customer-provided encryption keys.

`list` passes the opaque cursor from one page to the next. Keep the same prefix
and continue while `truncated` is true. `delete` accepts a key or an array and
batches up to 1,000 keys per request. Keys that XML cannot represent are
deleted individually. The driver collects per-key errors across all
successful batch responses. Inspect `AggregateError.errors` for their S3 keys
and error codes. If a later request interrupts the remaining batches, its
error is available as `AggregateError.cause`. With no earlier per-key errors,
the driver propagates the request error directly.

### Scheduled Workers

On both Node targets, each five-field expression in `triggers.crons` runs in
UTC. When triggers are configured, the Worker must export a callable
`scheduled` handler or the host fails at startup. The handler receives the
original expression in `controller.cron` and
the timer's scheduled deadline in epoch milliseconds in `controller.scheduledTime`.
A delayed callback keeps that deadline and resumes at the next future match.
Wrapped ranges keep their step across boundaries. For example, `NOV-FEB/2`
selects November and January, and `0 20-4/2 * * *` runs every two hours
from 20:00 through 04:00 UTC.
Weekdays run from 1 (Sunday) to 7 (Saturday). The host validates expressions
at startup using Croner. Some Cloudflare extensions, including day-of-month
offsets such as `L-3`, are unsupported.

Each running host schedules its own jobs. Stopping the host cancels pending
timers. Jobs missed during downtime are skipped. If you run multiple replicas,
ensure duplicate invocations are safe or run the schedules on one host.

## Develop / test against live infra

```sh
pnpm --filter @mieweb/cloud-adapters infra:up    # libSQL + MinIO + Valkey (docker compose)
pnpm --filter @mieweb/cloud-adapters test        # local + os conformance suites
pnpm --filter @mieweb/cloud-adapters infra:down  # tear down (-v removes volumes)
```

`infra:up` waits for MinIO and libSQL to respond to their health checks and
for Valkey to pass its Compose check. Both suites skip unavailable services, so `pnpm -r test`
stays green without Docker or native builds.

To run the live bucket tests against a separate disposable MinIO instance,
set `MIEWEB_S3_ENDPOINT`, `MIEWEB_TEST_S3_ACCESS_KEY_ID` and
`MIEWEB_TEST_S3_SECRET_ACCESS_KEY`. The tests need permission to create, list,
empty and delete a temporary bucket with a random name. Cleanup runs even if a check fails.

**Status: 0.x — the API may change between minor versions.**

Full documentation lives in the
[repository README](https://github.com/mieweb/cloud#readme).
