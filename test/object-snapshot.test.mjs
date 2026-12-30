import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileObjectStore, objectBody } from 's3-typescript';
import { createSnapshotReader } from 's3-typescript/storage';

const bucket = 'sales-reports';
const root = '/published/./daily//';
const path = 'café/東京 !+%?#.arrow';
const key = 'published/daily/' + path;
const metadata = { key, size: 5, versionId: 'first', etag: 'a-b', deleteMarker: false };
const read = async source => Buffer.from(await source.readRange(0, source.size)).toString();

async function fixture(t, versioned = false) {
  const directory = await mkdtemp(join(tmpdir(), 's3-snapshot-'));
  const store = await FileObjectStore.open({ directory });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const owner = 'sales';
  await store.createBucket({ name: bucket, owner, ...(versioned && { versioning: 'Enabled' }) });
  const write = data => store.putObject({ bucket, key, owner }, objectBody(data));
  const reader = createSnapshotReader(store, { bucket, root, cacheBytes: 1024 });
  return { reader, write, store };
}

test('OpenDAL-compatible JSON retains the exact revision after replacing and deleting the latest key', async t => {
  const { reader, write, store } = await fixture(t, true);
  const version = await write('first');
  const receipt = reader.snapshot(version);
  assert.ok(Object.isFrozen(receipt));
  assert.deepEqual(receipt, {
    store: 's3://sales-reports/published/daily/', path, size: 5, version: version.versionId, etag: '"' + version.etag + '"',
  });
  const persisted = JSON.parse(JSON.stringify(receipt));
  await write('later');
  await store.deleteObject({ bucket, key, owner: 'sales' });
  const source = await reader.openSnapshot(persisted);
  try {
    persisted.path = 'new';
    assert.equal(await read(source), 'first');
    assert.equal(Buffer.from(await source.readRange(1, 3)).toString(), 'irs');
  } finally {
    await source.close();
  }
  await assert.rejects(source.readRange(0, 1), { code: 'InvalidRequest' });
});

test('unversioned and suspended receipts use ETags even across same-size replacements', async t => {
  const { reader, write, store } = await fixture(t);
  const saved = reader.snapshot(await write('first'));
  assert.equal(saved.version, 'null');
  const source = await reader.openSnapshot(saved);
  try {
    await store.updateBucket(bucket, { versioning: 'Enabled' });
    await store.updateBucket(bucket, { versioning: 'Suspended' });
    await write('later');
    assert.equal(await read(source), 'first');
    for (const version of ['null', null]) {
      await assert.rejects(reader.openSnapshot({ ...saved, version }), { code: 'PreconditionFailed' });
    }
  } finally {
    await source.close();
  }
});

test('snapshot identity and file paths are checked before opening an object', async () => {
  const store = { openObject() { assert.fail('unexpected storage access'); } };
  const reader = createSnapshotReader(store, { bucket, root });
  const invalid = { code: 'InvalidArgument' };
  for (const bad of ['../subtree', 'x/../y', 'bad\\root', 'x\0y']) {
    assert.throws(() => createSnapshotReader(store, { bucket, root: bad }), invalid);
  }
  assert.throws(() => createSnapshotReader(store, { bucket: 'any/prefix' }), invalid);
  for (const change of [{ key: 'published/other' }, { deleteMarker: true }, { etag: undefined }]) {
    assert.throws(() => reader.snapshot({ ...metadata, ...change }), invalid);
  }
  const saved = reader.snapshot(metadata);
  for (const change of [
    { path: '../x' }, { path: 'a/./b' }, { path: 'a//b' }, { path: '/a' }, { path: 'x/' },
    { version: ' ' }, { version: 'x\ny' }, { version: 'null', etag: null }, { version: null, etag: null },
    { etag: 'W/"weak"' }, { etag: 'unquoted' }, { etag: '"v"\n' },
    { store: 's3://sales-reports/' }, { size: -1 }, { size: 2 ** 53 },
  ]) {
    await assert.rejects(reader.openSnapshot({ ...saved, ...change }), invalid);
  }
});

test('checks the opened generation once and closes mismatches and cancelled handles', async () => {
  const controller = new AbortController();
  let opens = 0, closes = 0;
  let change = {};
  const reader = createSnapshotReader({
    async openObject(address) {
      assert.deepEqual(address, { bucket, key, versionId: 'first' });
      opens++;
      if (opens === 6) {
        controller.abort(new Error('stop'));
      }
      return {
        info: { ...metadata, ...change },
        read() { assert.fail('unexpected payload'); },
        async close() { closes++; },
      };
    },
  }, { bucket, root });
  const saved = reader.snapshot(metadata);
  for (change of [{ key: 'x' }, { versionId: 'other' }, { size: 6 }, { etag: 'new' }, { deleteMarker: true }]) {
    await assert.rejects(reader.openSnapshot(saved), { code: 'PreconditionFailed' });
    assert.equal(opens, closes);
  }
  change = {};
  for (let i = 0; i < 2; i++) {
    await assert.rejects(reader.openSnapshot(saved, { signal: controller.signal }), error => error === controller.signal.reason);
  }
  assert.equal(opens, 6);
  assert.equal(closes, 6);
});
