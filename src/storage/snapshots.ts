import { S3Error } from '../protocol/errors.js';
import { openRangeSource, type RangeSource, type RangeSourceOptions } from './range-source.js';
import type { ObjectStore, ObjectVersion } from './types.js';

/** JSON format shared with OpenDAL's Operator.snapshot(). Paths are relative to the configured root. */
export interface ObjectSnapshot {
  readonly store: string;
  readonly path: string;
  readonly size: number;
  readonly version: string | null;
  readonly etag: string | null;
}

export interface SnapshotReaderOptions extends Omit<RangeSourceOptions, 'signal'> {
  readonly bucket: string;
  readonly root?: string;
}

export interface SnapshotReader {
  snapshot(object: Pick<ObjectVersion, 'key' | 'size' | 'versionId' | 'etag' | 'deleteMarker'>): ObjectSnapshot;
  openSnapshot(snapshot: ObjectSnapshot, options?: { signal?: AbortSignal }): Promise<RangeSource>;
}

function validPath(path: string): boolean {
  return typeof path === 'string' && !/[\\\0]/u.test(path) && path.isWellFormed() &&
    path.split('/').every(part => part && part !== '.' && part !== '..');
}

function validVersion(version: string) {
  return typeof version === 'string' && version.trim() &&
    !Array.from(version).some(char => char < ' ' || char === '\x7f');
}

function validate(snapshot: ObjectSnapshot, root: string) {
  if (!snapshot || snapshot.store !== root || !validPath(snapshot.path) ||
      !Number.isSafeInteger(snapshot.size) || snapshot.size < 0) {
    throw new S3Error('InvalidArgument', 'Expected a file snapshot from the configured storage root');
  }
  const { version, etag } = snapshot;
  if (version !== null && !validVersion(version)) {
    throw new S3Error('InvalidArgument', 'Invalid snapshot version');
  }
  if (etag !== null && (typeof etag !== 'string' || !/^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(etag))) {
    throw new S3Error('InvalidArgument', 'Expected a quoted strong ETag');
  }
  if ((version === null || version === 'null') && etag === null) {
    throw new S3Error('InvalidArgument', 'A mutable object snapshot requires a strong ETag');
  }
}

/** Exchange immutable object references with a worker configured for the same S3 bucket and prefix. */
export function createSnapshotReader(
  store: Pick<ObjectStore, 'openObject'>, { bucket, root = '', ...rangeOptions }: SnapshotReaderOptions,
): SnapshotReader {
  if (typeof bucket !== 'string' || !bucket || /[\s/?#\\]/u.test(bucket)) {
    throw new S3Error('InvalidArgument', 'Expected a bucket name');
  }
  const prefix = root.split('/').filter(part => part && part !== '.').join('/');
  if (prefix && !validPath(prefix)) {
    throw new S3Error('InvalidArgument', 'Expected a slash-separated storage root');
  }
  const base = prefix ? prefix + '/' : '';
  const identity = 's3://' + bucket + '/' + base;
  return {
    snapshot(object) {
      if (object.deleteMarker || !object.key.startsWith(base) || typeof object.etag !== 'string' ||
          typeof object.versionId !== 'string') {
        throw new S3Error('InvalidArgument', 'Expected an object under the configured storage root');
      }
      const receipt = {
        store: identity, path: object.key.slice(base.length), size: object.size,
        version: object.versionId, etag: '"' + object.etag + '"',
      };
      validate(receipt, identity);
      return Object.freeze(receipt);
    },

    async openSnapshot(receipt, { signal } = {}) {
      signal?.throwIfAborted();
      validate(receipt, identity);
      const { path, version, size, etag } = receipt;
      const key = base + path;
      // Check the handle that will serve the bytes. A separate stat can race an overwrite.
      return openRangeSource({
        async openObject(address) {
          const object = await store.openObject(address);
          const { info } = object;
          if (info.deleteMarker || info.key !== key || info.size !== size ||
              (version !== null && info.versionId !== version) ||
              (etag !== null && '"' + info.etag + '"' !== etag)) {
            await object.close();
            throw new S3Error('PreconditionFailed', 'Stored object differs from the selected snapshot');
          }
          return object;
        },
      }, { bucket, key, versionId: version ?? undefined }, { ...rangeOptions, ...(signal && { signal }) });
    },
  };
}
