# Cloudflare compatibility by service

**Start with writes.** A Worker can request a create-only write on the filesystem and overwrite an existing object. The S3 driver enforces ETag preconditions and SHA-256, and rejects unsupported digest and customer encryption options before sending a PUT.

The [public types](../../cloud/src/types.ts) mirror Cloudflare. The [type contract](cloudflare.ts) checks 20 public aliases against the installed Workers declarations, then compares concrete adapter types with those declarations. The [generated member map](type-map.md) lists differences by driver, including nested objects and selected option types. Several entries can describe one limitation. Optional and deprecated members appear too.

## Reproduce the results

From the repository root, install with `pnpm install --frozen-lockfile`, then run the checks below.

| Command | What it checks |
| --- | --- |
| `pnpm typecheck` | The public aliases match Cloudflare. The [S3 consumer](node-s3.mts) also compiles with only Node globals. |
| `pnpm check:contracts` | The inferred adapter types still match the reviewed member map. CI fails on drift in either direction. |
| `pnpm check:cloudflare-upstream` | Compare the locked Workers types with the latest release on npm. Add a file path to save the Markdown report. |
| `pnpm --filter @mieweb/cloud-adapters test` | Only an exact known deviation gets a TODO. The SQLite probe skips when its native binding is unavailable. Strict mode requires it. |
| `pnpm check:contracts --strict` | Also runs the probes with every TODO exemption disabled. The current failures below produce exit code 1 and show actual versus expected values. |

The probes use real Node drivers, temporary files, local databases, mocked time and the AWS SDK against a loopback HTTP responder. They require no credentials. They check the requests sent to S3 and the responses the adapter exposes. They do not establish that a deployed endpoint enforces conditions, or that a live Cloudflare account behaves identically under every compatibility flag. The [live adapter suite](../test/conformance.os.test.mjs) can skip absent services locally. The Docker CI job requires the [live MinIO assertions](../test-support/live-r2.mjs) to pass.

### Two regressions demonstrated on v0.8.0

The same tests ran against the adapter sources from [the base of PR #38](https://github.com/mieweb/cloud/commit/b9f3d1e96775898f3ed545f1a1032c602c6711ee) and the updated drivers.

| Probe | v0.8.0 | With #38 |
| --- | --- | --- |
| [Replay a create-only S3 write](../test/r2-contract.test.mjs) | Returned success and replaced `first` with `replacement` | Returned `null` and kept `first` |
| [Run two triggers over 24 simulated UTC hours](../test/host-contract.test.mjs) | The five-minute job ran 1,440 times. The daily job never ran. | 288 five-minute invocations and one at 06:17, each on its expected boundary |

The original [storage test](https://github.com/mieweb/cloud/blob/b9f3d1e96775898f3ed545f1a1032c602c6711ee/packages/cloud-adapters/test/conformance.os.test.mjs#L146-L180) used unconditional writes, one page and a single-key delete. The [example scheduled handler](../../test-app/worker/index.mjs#L224-L225) was empty. Neither exercised these failure cases.

## Remaining gaps

The middle column records observed behavior from the probes. The last column lists review findings and cases to test next. The risk depends on which operations a Worker actually uses.

| Service and Node drivers | Reproduced in the contract suite | Further checks from code review |
| --- | --- | --- |
| [R2 · filesystem](../src/adapters/r2-fs.mjs) | A second create-only write replaces the first value. | Verify concurrent writers, digest validation, array deletes, list pagination and metadata replay. The ETag depends only on length. |
| [R2 · S3](../src/os/adapters/r2-s3.mjs) | The S3 driver returns `null` on a missing key for `If-Match`, rejects unsupported write protections, and requests checksums on HEAD and full GET. | Check conditional reads, range suffixes and metadata on paginated lists. Both R2 drivers lack multipart uploads and `bytes()`. |
| [Scheduled Workers · both targets](../src/host.mjs) | A 06:15 callback delivered at 06:21 keeps its 06:15 deadline. Wrapped ranges preserve their step across midnight and other field boundaries. | Check other cron extensions, replica duplication, retry behavior and shutdown with pending work. `noRetry()` is a no-op. |
| [D1 · SQLite](../src/adapters/d1-sqlite.mjs) and [libSQL](../src/os/adapters/d1-libsql.mjs) | Both omit the requested column names from `raw({ columnNames: true })`. | Test mixed read/write batches, reused bound statements, rollback and result metadata. Sessions and bookmarks are absent. |
| [KV · memory](../src/adapters/kv-memory.mjs) and [Valkey](../src/os/adapters/kv-valkey.mjs) | Memory returns both keys for `limit: 1`, marks the list complete and provides no cursor. | Both drivers list by prefix only. Check binary and stream fidelity, multi-key reads, metadata and expiry across pages. |
| [Queues · in-process](../src/adapters/queue-inproc.mjs) and [Valkey](../src/os/adapters/queue-valkey.mjs) | In-process delivery succeeds while `send()` returns no metrics response. | Check batch metadata, delays, attempt counts, consumer context and delivery after failure. Test identical delayed messages and a crash after Valkey removes a message. |
| [Durable Objects · in-process](../src/adapters/durable-inproc.mjs) | A storage list for `a/` also returns `b/2`. | Check multi-key operations, concurrency gates, transactions, persistence, RPC, placement and WebSocket hibernation. State lives in one process. |
| [Vectorize · sqlite-vec](../src/adapters/vectorize-sqlitevec.mjs) and [libSQL](../src/os/adapters/vectorize-libsql.mjs) | libSQL `getByIds` omits vector values. | Both route `insert` to upsert. Test duplicates, filtered search completeness, returned values and deletion IDs. The public alias uses the older `VectorizeIndex` contract. |
| [Workers AI · Ollama](../src/adapters/ai-multi.mjs) | Text conversion returns content without a conversion ID. | Check single-document calls, binary formats and model selection. The adapter implements embeddings and limited Markdown conversion. |
| [Containers · Node](../src/host.mjs) | **Expected unsupported behavior.** Calling an unimplemented container binding throws an error named `UnsupportedBindingError`. | Native execution is Cloudflare-only. The [container plan](../../../container-plan.md) tracks runtime work. |
| [Worker lifecycle · both targets](../src/host.mjs) | The host probes exercise scheduled dispatch and container fallback. | The host wires fetch, queue and scheduled handlers. Check queue execution context, `waitUntil` draining and pass-through behavior. Other handler types lack dispatch paths. |

[Storage probes](../test/r2-contract.test.mjs) follow the [R2 API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/), [S3 conditional-write behavior](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) and [HEAD checksum requirements](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html). Rejection before dispatch is the project safeguard for unsupported write protections. The [host probes](../test/host-contract.test.mjs) check [scheduled events](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/). The [other binding probes](../test/bindings-contract.test.mjs) use the pinned Workers declarations as the reference.

## Weekly Cloudflare comparison

The [Cloudflare contract watch](../../../.github/workflows/cloudflare-contract.yml) runs on the default branch every Monday at 13:17 UTC. It checks the reviewed map first, then loads `@cloudflare/workers-types@latest` in a temporary directory with install scripts disabled. This includes new major versions and leaves the lockfile and map untouched.

The report shows changes to members and overloads on the types in the adapter map, selected related types, and each driver's compatibility results. A published release that breaks compilation of the fixture produces a diagnostic report. A broken baseline or failed download fails the job.

Scheduled runs target [issue #40](https://github.com/mieweb/cloud/issues/40) by number and maintain one GitHub Actions comment. The description and maintainer comments stay untouched. The original comparison in the description serves as the baseline until findings change. Closing the issue acknowledges the current findings. New findings reopen it. Version changes alone and empty reports leave the issue alone. Repositories without a configured issue reuse an Actions-created tracker with the expected title or create one if none exists.

Pull requests that change the check, root manifest, lockfile or reviewed map get a read-only preview. Manual runs also preview by default. To publish a report manually, run the workflow on the default branch with `publish_issue` enabled. [Issue #39](https://github.com/mieweb/cloud/issues/39) tracks the separate monthly check for runtime behavior that declarations cannot show.

## Updating the contract

When changing a driver, run strict mode first. Add a probe for any newly supported behavior, remove its obsolete known-gap value, and update the table. Run `pnpm check:contracts --write` to regenerate the member map after reviewing a type change or dependency upgrade. Review the diff before committing. A matching type alone cannot prove that an option is honored at runtime.
