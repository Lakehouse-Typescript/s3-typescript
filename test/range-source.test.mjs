import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openRangeSource } from 's3-typescript/storage';

const address = { bucket: 'orders', key: 'file' };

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
