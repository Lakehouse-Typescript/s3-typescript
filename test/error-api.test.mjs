import assert from 'node:assert/strict';
import { test } from 'node:test';
import { S3Error, isS3Error } from 's3-typescript/errors';
import { isS3Error as fromRoot } from 's3-typescript';

test('S3Error matches by class and code', () => {
  assert.equal(fromRoot, isS3Error);
  const error = new S3Error('NoSuchKey', 'Missing object');
  assert.equal(isS3Error(error, 'other'), false);
  assert.equal(isS3Error(error, 'other', 'NoSuchKey'), true);
  assert.ok(isS3Error(error, 'NoSuchKey'));
  assert.ok(isS3Error(error));
  assert.equal(isS3Error({ code: 'NoSuchKey' }), false);
  assert.equal(isS3Error(null), false);
});
