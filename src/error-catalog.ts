import { S3Error } from './protocol/errors.js';

export {
  S3Error, isS3ErrorCode,
  type S3ErrorCode,
  type S3ErrorOptions,
} from './protocol/errors.js';

/** Match S3Error and optionally narrow its code. */
export function isS3Error<Code extends S3Error['code']>(
  error: unknown, code: Code, ...others: Code[]
): error is S3Error & { readonly code: Code };
export function isS3Error(
  error: unknown, ...codes: S3Error['code'][]
): error is S3Error;
export function isS3Error(
  error: unknown, ...codes: S3Error['code'][]
): error is S3Error {
  return error instanceof S3Error &&
    (codes.length === 0 || codes.includes(error.code));
}
