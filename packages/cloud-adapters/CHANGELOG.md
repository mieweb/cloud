# @mieweb/cloud-adapters

## 0.9.0

### Minor Changes

- 5c1fe8f: Honor conditional writes, SHA-256 checksums, cache control, bulk deletion and pagination on S3-backed R2 buckets. The S3 driver now requires `@aws-sdk/client-s3` 3.700.0 or newer within v3. Run each configured Worker cron trigger on its UTC schedule.
- 469e705: Support multi-key text and JSON reads in memory and Valkey, including null entries for missing KV keys. Honor R2 list metadata selection on filesystem and S3. Filesystem callers must now request metadata with `include`. S3 metadata listings require permission to read object headers.

## 0.8.0

## 0.7.0

## 0.6.0

## 0.5.1

## 0.5.0

## 0.4.0

## 0.3.1

## 0.3.0

### Patch Changes

- 0dfa39b: Upgrade `@hono/node-server` to ^2 (up to 2.3x faster request handling in the
  Node host harness; `serve()` API unchanged). Drops Node 18, which `engines`
  already excluded.

## 0.2.1

### Patch Changes

- 22d50b4: Bump the optional `better-sqlite3` peer to ^13 so the `local` target's D1 and
  Vectorize adapters work on Node 24 (11.x aborted with
  `Assertion failed: (env) != nullptr` during GC). Verified on Node 22 and 24.

## 0.2.0

### Minor Changes

- e160213: Consolidate six packages into three, split by what a consumer must install:

  - `@mieweb/cloud` now contains the contracts (formerly `@mieweb/cloud-types`) and
    the `mieweb:workers` shim at `@mieweb/cloud/workers` (formerly
    `@mieweb/cloud-workers`). Still zero dependencies.
  - `@mieweb/cloud-adapters` replaces `@mieweb/cloud-local` (`.`/`./local`) and
    `@mieweb/cloud-os` (`./os`). Backend SDKs (`better-sqlite3`, `sqlite-vec`,
    `@libsql/client`, `@aws-sdk/client-s3`, `ioredis`) are optional peer
    dependencies — install only what your target needs.
  - `mieweb init` now writes the `mieweb:workers` alias into `wrangler.jsonc`.

  Migration: point the `mieweb:workers` alias (`wrangler.jsonc` `alias`,
  `tsconfig.json` `paths`) at `@mieweb/cloud/workers`; replace
  `@mieweb/cloud-local/*` imports with `@mieweb/cloud-adapters/*` and
  `@mieweb/cloud-os` with `@mieweb/cloud-adapters/os`. App code importing from
  `@mieweb/cloud` or `mieweb:workers` is unchanged.
