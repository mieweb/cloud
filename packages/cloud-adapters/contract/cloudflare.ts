// Compile against the same ambient workers-types entry point used by @mieweb/cloud.
// Keep this fixture outside src so it adds no dependencies to the published drivers.
import type * as Cloud from '../../cloud/src/index.ts';
import type * as Local from '../src/index.mjs';
import type * as OS from '../src/os/index.mjs';
import type { InprocState } from '../src/adapters/durable-inproc.mjs';
import type { InprocBatch, InprocMessage } from '../src/adapters/queue-inproc.mjs';
import type { ValkeyBatch, ValkeyMessage } from '../src/os/adapters/queue-valkey.mjs';
import type { NodeExecutionContext, NodeScheduledController } from '../src/host.mjs';

// Check both directions, including generic payloads. An alias widened to any must fail.
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type Job = { id: string };
type Env = { DB: D1Database; BUCKET: R2Bucket; JOBS: Queue<Job> };

export type PublicContract = [
  Assert<Same<Cloud.CloudDatabase, D1Database>>,
  Assert<Same<Cloud.CloudPreparedStatement, D1PreparedStatement>>,
  Assert<Same<Cloud.CloudDatabaseResult<Job>, D1Result<Job>>>,
  Assert<Same<Cloud.CloudBucket, R2Bucket>>,
  Assert<Same<Cloud.CloudObject, R2Object>>,
  Assert<Same<Cloud.CloudObjectBody, R2ObjectBody>>,
  Assert<Same<Cloud.CloudKV, KVNamespace>>,
  Assert<Same<Cloud.CloudQueue<Job>, Queue<Job>>>,
  Assert<Same<Cloud.CloudMessageBatch<Job>, MessageBatch<Job>>>,
  Assert<Same<Cloud.CloudMessage<Job>, Message<Job>>>,
  Assert<Same<Cloud.CloudStatefulNamespace, DurableObjectNamespace>>,
  Assert<Same<Cloud.CloudStatefulState, DurableObjectState>>,
  Assert<Same<Cloud.CloudStatefulStub, DurableObjectStub>>,
  Assert<Same<Cloud.CloudStatefulId, DurableObjectId>>,
  Assert<Same<Cloud.CloudVectorIndex, VectorizeIndex>>,
  Assert<Same<Cloud.CloudAI, Ai>>,
  Assert<Same<Cloud.CloudContainerNamespace, DurableObjectNamespace>>,
  Assert<Same<Cloud.CloudContainerStub, DurableObjectStub>>,
  Assert<Same<Cloud.CloudExecutionContext, ExecutionContext>>,
  Assert<Same<Cloud.CloudHandler<Env, Job>, ExportedHandler<Env, Job>>>,
];

// TypeScript treats method parameters bivariantly. Also check the argument tuple so
// delete(key: string) cannot pass for delete(keys: string | string[]). The full
// assignability check covers overloads. Parameters alone sees only the last one.
type ArgumentsOf<T> = T extends (...args: infer Args) => unknown ? Args : never;
type Signature<Expected, Actual> = [Actual] extends [Expected]
  ? ArgumentsOf<Expected> extends ArgumentsOf<Actual> ? 'assignable' : 'different'
  : 'different';

// Results flow from the driver to the Worker. Option fields flow the other way.
type Surface<Reference, Driver, Direction = 'output'> = {
  [K in keyof Reference]-?: K extends keyof Driver
    ? 0 extends (1 & Driver[K]) ? 'unchecked'
      : [Driver[K]] extends [never] ? 'unchecked'
      : Direction extends 'input' ? Signature<Driver[K], Reference[K]>
      : Signature<Reference[K], Driver[K]>
    : 'absent';
};
type Options<Reference, Driver> = Surface<Reference, NonNullable<Driver>, 'input'>;
type Result<F extends (...args: never[]) => unknown> = Awaited<ReturnType<F>>;
type SQLite = Result<typeof Local.createSqliteD1>;
type LibSQL = Result<typeof OS.createLibsqlD1>;
type Filesystem = Result<typeof Local.createFsBucket>;
type S3 = Result<typeof OS.createS3Bucket>;
type Memory = Result<typeof Local.createMemoryKV>;
type Valkey = Result<typeof OS.createValkeyKV>;
type InprocNamespace = Result<typeof Local.createInprocNamespace>;

// A digest inferred as any would otherwise pass ordinary assignment checks.
type S3Object = NonNullable<Result<S3['head' | 'get' | 'put']>>;
type CheckedDigest = Assert<Same<S3Object['checksums']['sha256'], ArrayBuffer | undefined>>;

export interface AdapterContract {
  'D1 · SQLite': Surface<D1Database, SQLite>;
  'D1 · libSQL': Surface<D1Database, LibSQL>;
  'Statement · SQLite': Surface<D1PreparedStatement, Result<SQLite['prepare']>>;
  'Statement · libSQL': Surface<D1PreparedStatement, Result<LibSQL['prepare']>>;
  'R2 · filesystem': Surface<R2Bucket, Filesystem>;
  'R2 · S3': Surface<R2Bucket, S3>;
  'R2 head · filesystem': Surface<R2Object, NonNullable<Result<Filesystem['head']>>>;
  'R2 head · S3': Surface<R2Object, NonNullable<Result<S3['head']>>>;
  'R2 body · filesystem': Surface<R2ObjectBody, NonNullable<Result<Filesystem['get']>>>;
  'R2 body · S3': Surface<R2ObjectBody, NonNullable<Result<S3['get']>>>;
  'R2 put options · filesystem': Options<R2PutOptions, Parameters<Filesystem['put']>[2]>;
  'R2 put options · S3': Options<R2PutOptions, Parameters<S3['put']>[2]>;
  'R2 get options · filesystem': Options<R2GetOptions, Parameters<Filesystem['get']>[1]>;
  'R2 get options · S3': Options<R2GetOptions, Parameters<S3['get']>[1]>;
  'R2 list options · filesystem': Options<R2ListOptions, Parameters<Filesystem['list']>[0]>;
  'R2 list options · S3': Options<R2ListOptions, Parameters<S3['list']>[0]>;
  'KV · memory': Surface<KVNamespace, Memory>;
  'KV · Valkey': Surface<KVNamespace, Valkey>;
  'KV list options · memory': Options<KVNamespaceListOptions, Parameters<Memory['list']>[0]>;
  'KV list options · Valkey': Options<KVNamespaceListOptions, Parameters<Valkey['list']>[0]>;
  'Queue · in-process': Surface<Queue, Result<typeof Local.createInprocQueue>>;
  'Queue · Valkey': Surface<Queue, Result<typeof OS.createValkeyQueue>>;
  'Message batch · in-process': Surface<MessageBatch, InprocBatch>;
  'Message batch · Valkey': Surface<MessageBatch, ValkeyBatch>;
  'Message · in-process': Surface<Message, InprocMessage>;
  'Message · Valkey': Surface<Message, ValkeyMessage>;
  'Durable Objects · in-process': Surface<DurableObjectNamespace, InprocNamespace>;
  'Durable Object ID': Surface<DurableObjectId, Result<InprocNamespace['idFromName']>>;
  'Durable Object stub': Surface<DurableObjectStub, Result<InprocNamespace['get']>>;
  'Durable Object state': Surface<DurableObjectState, InprocState>;
  'Durable Object storage': Surface<DurableObjectStorage, InprocState['storage']>;
  'Vectorize · sqlite-vec': Surface<VectorizeIndex, Result<typeof Local.createSqliteVecIndex>>;
  'Vectorize · libSQL': Surface<VectorizeIndex, Result<typeof OS.createLibsqlVecIndex>>;
  'Workers AI · Ollama': Surface<Ai, Result<typeof Local.createAiBackend>>;
  // The host installs a throwing proxy for container bindings on Node.
  'Containers · Node proxy': Surface<Cloud.CloudContainerNamespace, Result<typeof Local.createUnsupportedBinding>>;
  'Execution context · Node': Surface<ExecutionContext, NodeExecutionContext>;
  'Scheduled controller · Node': Surface<ScheduledController, NodeScheduledController>;
}
