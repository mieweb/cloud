// Exercise the supported overloads without the ambient Workers declarations.
import type { createMemoryKV } from '@mieweb/cloud-adapters';
import type { createValkeyKV } from '@mieweb/cloud-adapters/os';

declare const memory: ReturnType<typeof createMemoryKV>;
declare const valkey: Awaited<ReturnType<typeof createValkeyKV>>;
declare const format: 'text' | 'json';
declare const options: { type?: 'text' | 'json' } | undefined;

for (const kv of [memory, valkey]) {
  // Single-key callers can choose the format at runtime.
  await kv.get('key', format);
  await kv.getWithMetadata('key', options);
  const one = await kv.getWithMetadata('key');
  const text: string | null = one.value;
  const many = await kv.getWithMetadata<{ id: number }, { tag: string }>(['key'], 'json');
  for (const entry of many.values()) {
    // @ts-expect-error A requested key can be absent even when it is present in the map.
    entry.value;
    if (entry !== null) {
      const id: number | undefined = entry.value?.id;
      const tag: string | undefined = entry.metadata?.tag;
    }
  }
  // @ts-expect-error Only text and JSON are valid for multi-key reads.
  kv.getWithMetadata(['key'], 'stream');
}
