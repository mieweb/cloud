import assert from 'node:assert/strict';

export async function checkKVReads(kv) {
  const keys = ['a', 'b', 'a,b', 'empty', 'null'];
  try {
    await kv.put('a', '{"id":1}', { metadata: { tag: 'x' } });
    await kv.put('a,b', 'unrelated'); // Array keys must never become a comma-joined key.
    await kv.put('b', 'old', { metadata: 'deleted' });
    await kv.delete('b');
    await kv.put('empty', '');
    await kv.put('null', 'null', { metadata: false });

    const text = new Map([
      ['a', { value: '{"id":1}', metadata: { tag: 'x' }, cacheStatus: null }],
      ['b', null],
    ]);
    assert.deepEqual(await kv.getWithMetadata(['a', 'b']), text);
    assert.deepEqual(await kv.getWithMetadata(['a', 'b'], 'text'), text);
    assert.deepEqual(await kv.getWithMetadata(['empty'], { type: 'text' }), new Map([
      ['empty', { value: '', metadata: null, cacheStatus: null }],
    ]));

    const json = new Map([
      ['a', { value: { id: 1 }, metadata: { tag: 'x' }, cacheStatus: null }],
      ['b', null],
      ['null', { value: null, metadata: false, cacheStatus: null }],
    ]);
    for (const opts of ['json', { type: 'json' }]) {
      assert.deepEqual(await kv.getWithMetadata(['a', 'b', 'null'], opts), json);
      assert.deepEqual(await kv.get(['a', 'b'], opts), new Map([['a', { id: 1 }], ['b', null]]));
    }
    assert.deepEqual(await kv.get(['a', 'b']), new Map([['a', '{"id":1}'], ['b', null]]));
    assert.deepEqual(await kv.getWithMetadata('b'), { value: null, metadata: null });
    assert.deepEqual(await kv.getWithMetadata('a', 'json'), { value: { id: 1 }, metadata: { tag: 'x' } });
    await assert.rejects(kv.getWithMetadata(['empty'], 'json'), SyntaxError);
    await assert.rejects(kv.getWithMetadata(['a'], 'stream'), TypeError);
    await assert.rejects(kv.get(['a'], { type: 'arrayBuffer' }), TypeError);
    await assert.rejects(kv.getWithMetadata([]), /1 to 100/);
    await assert.rejects(kv.getWithMetadata(Array(101).fill('a')), /100/);
    await assert.rejects(kv.getWithMetadata(['a', '']), /Invalid KV key/);
    await assert.rejects(kv.get(['é'.repeat(257)]), /512/);
    await assert.rejects(kv.get(['a'], { cacheTtl: 29 }), /cacheTtl/);
  } finally {
    await Promise.all(keys.map((key) => kv.delete(key)));
  }
}
