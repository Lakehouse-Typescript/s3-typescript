import { S3Error } from '../protocol/errors.js';
import { blockBytes } from './blob-files.js';
import type { ObjectRead, ObjectStore, OpenObject } from './types.js';

export interface RangeSource {
  readonly size: number;
  readRange(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface RangeSourceOptions {
  readonly signal?: AbortSignal;
  readonly dataKey?: Uint8Array;
  /** Per-snapshot budget for reusing small reads. Zero by default. */
  readonly cacheBytes?: number;
}

/** Adapt a byte-count source for readers such as Parquet that call read(offset, length). */
export function asRangeFile(source: Pick<RangeSource, 'size' | 'readRange'>) {
  return { size: source.size, read: source.readRange.bind(source) };
}

/** Pin one object snapshot until close, including while the key is replaced. */
export async function openRangeSource(
  store: Pick<ObjectStore, 'openObject'>,
  address: ObjectRead,
  { signal, dataKey, cacheBytes = 0 }: RangeSourceOptions = {},
): Promise<RangeSource> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(cacheBytes) || cacheBytes < 0) throw new RangeError('Invalid range cache size');
  let object: OpenObject;
  try {
    object = await store.openObject(address);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
  const size = object.info.size;
  if (signal?.aborted || !Number.isSafeInteger(size) || size < 0) {
    try {
      await object.close();
    } finally {
      signal?.throwIfAborted();
    }
    throw new S3Error('InvalidRange', 'Object length exceeds the supported byte range');
  }

  const cache = cacheBytes ? new BlockCache(cacheBytes, size, object, dataKey, signal) : undefined;
  let pending = 0;
  let drained: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>(resolve => {
    if (pending === 0) resolve();
    else drained = resolve;
  }).then(() => {
    cache?.clear();
    return object.close();
  });
  return {
    size,
    async readRange(offset, length, request) {
      const active = signal && request ? AbortSignal.any([signal, request]) : signal ?? request;
      active?.throwIfAborted();
      if (closing) throw new S3Error('InvalidRequest', 'This object is closed');
      if (!Number.isSafeInteger(offset) || offset < 0 ||
          !Number.isSafeInteger(length) || length < 0 || length > size - offset) {
        throw new S3Error('InvalidRange', 'Requested bytes fall outside the object');
      }
      if (length === 0) return new Uint8Array();
      // A storage callback can start closing as soon as read() is called.
      pending++;
      try {
        if (cache && length <= cache.width) return await cache.read(offset, length, active);
        return await readBytes(object, offset, length, dataKey, active);
      } finally {
        if (--pending === 0) drained?.();
        active?.throwIfAborted();
      }
    },
    close,
    [Symbol.asyncDispose]: close,
  };
}

// File-backed range reads already fetch a complete block to check its CRC.
// Keep those bytes private to the pinned object, including while a read is in flight.
class BlockCache {
  readonly width: number;
  private readonly capacity: number;
  private readonly blocks = new Map<number, Promise<Uint8Array>>();

  constructor(
    budget: number, private readonly size: number, private readonly object: OpenObject,
    private readonly dataKey?: Uint8Array, private readonly signal?: AbortSignal,
  ) {
    this.width = Math.min(blockBytes, budget);
    this.capacity = Math.floor(budget / this.width);
  }

  clear(): void { this.blocks.clear(); }

  private block(start: number): Promise<Uint8Array> {
    let page = this.blocks.get(start);
    if (page) {
      this.blocks.delete(start);
    } else {
      if (this.blocks.size === this.capacity) this.blocks.delete(this.blocks.keys().next().value!);
      // The source signal controls shared I/O. Each caller checks its own signal separately.
      page = readBytes(this.object, start, Math.min(this.size - start, this.width), this.dataKey, this.signal);
      page.catch(() => {
        if (this.blocks.get(start) === page) this.blocks.delete(start);
      });
    }
    this.blocks.set(start, page);
    return page;
  }

  async read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    const bytes = new Uint8Array(length);
    for (let copied = 0; copied < length;) {
      const position = offset + copied;
      const within = position % this.width;
      const page = await this.block(position - within);
      signal?.throwIfAborted();
      const slice = page.subarray(within, within + length - copied);
      bytes.set(slice, copied);
      copied += slice.length;
    }
    return bytes;
  }
}

async function readBytes(
  object: OpenObject, start: number, length: number, dataKey?: Uint8Array, signal?: AbortSignal,
): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for await (const chunk of object.read({ start, end: start + length }, dataKey)) {
    try {
      signal?.throwIfAborted();
      if (chunk.byteLength > length - offset) {
        throw new S3Error('InternalError', 'Object read exceeded the requested range');
      }
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    } finally {
      object.recycle?.(chunk);
    }
    signal?.throwIfAborted();
  }
  if (offset !== length) throw new S3Error('InternalError', 'Object read ended before the requested range');
  return bytes;
}
