import { S3Error } from '../protocol/errors.js';
import type { ObjectRead, ObjectStore, OpenObject } from './types.js';

export interface RangeSource {
  readonly size: number;
  readRange(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Pin one object snapshot until close, including while the key is replaced. */
export async function openRangeSource(
  store: Pick<ObjectStore, 'openObject'>,
  address: ObjectRead,
  { signal, dataKey }: { readonly signal?: AbortSignal; readonly dataKey?: Uint8Array } = {},
): Promise<RangeSource> {
  signal?.throwIfAborted();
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

  let pending = 0;
  let drained: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>(resolve => {
    if (pending === 0) resolve();
    else drained = resolve;
  }).then(() => object.close());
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
