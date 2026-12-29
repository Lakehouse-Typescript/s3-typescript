import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asRangeFile, openRangeSource } from 's3-typescript/storage';

const address = { bucket: 'orders', key: 'file' };

test('a range file forwards byte counts, method binding and cancellation to the source', async () => {
  const controller = new AbortController();
  const source = {
    size: 8,
    read() { assert.fail('read uses different semantics on this source'); },
    async readRange(offset, length, signal) {
      assert.equal(this, source);
      assert.equal(signal, controller.signal);
      signal.throwIfAborted();
      return Uint8Array.of(offset, length);
    },
  };
  const file = asRangeFile(source);
  assert.equal(file.size, source.size);
  assert.deepEqual(await file.read(5, 2, controller.signal), Uint8Array.of(5, 2));
  controller.abort(new Error('cancel preview'));
  await assert.rejects(file.read(5, 2, controller.signal), error => error === controller.signal.reason);
});

test('close drains reads, recycles chunks and releases once', async () => {
  let closes = 0;
  const chunk = Uint8Array.of(1, 2);
  const key = Uint8Array.of(3);
  const source = await openRangeSource({
    async openObject() {
      return {
        info: { size: 6 },
        async *read(range, dataKey) {
          assert.deepEqual(range, { start: 3, end: 5 });
          assert.equal(dataKey, key);
          yield chunk;
          assert.equal(closes, 0);
        },
        recycle(bytes) { bytes.fill(0); },
        async close() { closes++; },
      };
    },
  }, address, { dataKey: key });
  const result = source.readRange(3, 2);
  await Promise.all([source.close(), source[Symbol.asyncDispose]()]);
  assert.equal(closes, 1);
  assert.deepEqual(await result, Uint8Array.of(1, 2));
  assert.deepEqual(chunk, Uint8Array.of(0, 0));
});

test('close from inside a storage callback drains the read that triggered it', async () => {
  const events = [];
  const source = await openRangeSource({
    async openObject() {
      return {
        info: { size: 1 },
        async *read() {
          void source.close();
          await new Promise(resolve => setImmediate(resolve));
          events.push('read');
          yield Uint8Array.of(42);
        },
        recycle() { events.push('recycle'); },
        async close() { events.push('close'); },
      };
    },
  }, address);
  assert.deepEqual(await source.readRange(0, 1), Uint8Array.of(42));
  await source.close();
  assert.deepEqual(events, ['read', 'recycle', 'close']);
});

test('cancelled opens release acquired snapshots and reads keep abort reasons', async () => {
  const reason = new Error('cancel');
  for (const at of ['open', 'read', 'request']) {
    const controller = new AbortController();
    let closed = 0;
    const opened = openRangeSource({
      async openObject() {
        if (at === 'open') controller.abort(reason);
        return {
          info: { size: 1 },
          async *read() {
            controller.abort(reason);
            yield Uint8Array.of(1);
            assert.fail('read another chunk');
          },
          async close() { closed++; },
        };
      },
    }, address, at === 'request' ? {} : { signal: controller.signal });
    if (at === 'open') {
      await assert.rejects(opened, error => error === reason);
    } else {
      const source = await opened;
      const signal = at === 'request' ? controller.signal : undefined;
      await assert.rejects(source.readRange(0, 1, signal), error => error === reason);
      await source.close();
    }
    assert.equal(closed, 1);
  }
});

test('short and oversized responses fail before returning partial values', async () => {
  for (const length of [1, 3]) {
    const source = await openRangeSource({
      async openObject() {
        return {
          info: { size: 2 },
          async *read() { yield new Uint8Array(length); },
          async close() {},
        };
      },
    }, address);
    await assert.rejects(source.readRange(0, 2), { code: 'InternalError' });
    await source.close();
  }
});

test('cancelled opens keep the caller reason through a storage rejection', async () => {
  const controller = new AbortController();
  const reason = new Error('stop');
  const store = {
    async openObject() {
      controller.abort(reason);
      throw new Error('transport stopped');
    },
  };
  await assert.rejects(openRangeSource(store, address, { signal: controller.signal }), error => error === reason);
});

test('cached reads share overlapping blocks and return independent bytes through eviction', async () => {
  const block = 64 * 1024;
  const data = Uint8Array.from({ length: 2 * block + 5 }, (_, i) => i % 251);
  const fetched = [];
  const source = await openRangeSource({
    async openObject() {
      return {
        info: { size: data.length },
        async *read({ start, end }) {
          fetched.push([start, end]);
          yield data.slice(start, end);
        },
        recycle(chunk) { chunk.fill(0); },
        async close() {},
      };
    },
  }, address, { cacheBytes: 2 * block });
  try {
    const read = async (start, length) => {
      const bytes = await source.readRange(start, length);
      assert.deepEqual(bytes, data.subarray(start, start + length));
      bytes.fill(0);
    };
    await Promise.all([read(1, 4), read(2, 8), read(block - 3, 7)]);
    await read(1, 4);  // The first block is now the most recent.
    await read(2 * block + 1, 4);
    await read(0, 8);
    await read(block, 4);
    await read(17, block + 1);  // A larger request streams in one operation.
    await read(0, 8);
    assert.deepEqual(fetched, [
      [0, block], [block, 2 * block], [2 * block, data.length], [block, 2 * block], [17, block + 18],
    ]);
  } finally { await source.close(); }
});

test('one cancelled waiter leaves the shared read available and close drains both', async () => {
  const controller = new AbortController();
  const reason = new Error('skip preview');
  const events = [];
  const source = await openRangeSource({
    async openObject() {
      return {
        info: { size: 4 },
        async *read() {
          events.push('read');
          await new Promise(resolve => setImmediate(resolve));
          yield Uint8Array.of(1, 2, 3, 4);
        },
        recycle() { events.push('recycle'); },
        async close() { events.push('close'); },
      };
    },
  }, address, { cacheBytes: 4 });
  const first = source.readRange(0, 2, controller.signal);
  const other = source.readRange(1, 2);
  controller.abort(reason);
  await Promise.all([source.close(), assert.rejects(first, error => error === reason)]);
  assert.deepEqual(await other, Uint8Array.of(2, 3));
  assert.deepEqual(events, ['read', 'recycle', 'close']);
});

test('a failed cache fill is retried and invalid budgets fail before opening', async () => {
  let opens = 0;
  let reads = 0;
  const store = {
    async openObject() {
      opens++;
      return {
        info: { size: 4 },
        async *read() { yield ++reads === 1 ? Uint8Array.of(9) : Uint8Array.of(1, 2, 3, 4); },
        async close() {},
      };
    },
  };
  for (const cacheBytes of [-1, 0.5, NaN, Infinity, 2 ** 53]) {
    await assert.rejects(openRangeSource(store, address, { cacheBytes }), RangeError);
  }
  assert.equal(opens, 0);
  const source = await openRangeSource(store, address, { cacheBytes: 4 });
  try {
    await assert.rejects(source.readRange(0, 1), { code: 'InternalError' });
    assert.deepEqual(await source.readRange(0, 1), Uint8Array.of(1));
    assert.deepEqual(await source.readRange(2, 1), Uint8Array.of(3));
    assert.equal(reads, 2);
  } finally { await source.close(); }
});
