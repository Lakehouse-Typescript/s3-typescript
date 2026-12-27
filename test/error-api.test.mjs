import assert from 'node:assert/strict';
import { test } from 'node:test';
import { S3Error, isS3Error } from 's3-typescript/errors';

test('S3Error matches by class and code', () => {
  const error = new S3Error('NoSuchKey', 'Missing object');
  assert.equal(isS3Error(error, 'other'), false);
  assert.equal(isS3Error(error, 'other', 'NoSuchKey'), true);
  assert.ok(isS3Error(error, 'NoSuchKey'));
  assert.ok(isS3Error(error));
  assert.equal(isS3Error({ code: 'NoSuchKey' }), false);
  assert.equal(isS3Error(null), false);
});
