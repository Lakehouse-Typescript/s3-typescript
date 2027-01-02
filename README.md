# S3 TypeScript - Host S3-compatible object storage in Node.js

Store files on your own machines and access them with the AWS CLI or SDKs. Run the S3 server inside a Node.js application, on its own or in a cluster of three, five or seven nodes.

The server supports bucket versioning, replication, encryption and S3 Select.

Node.js `^22.22.3 || ^24.15.0 || >=25.8.1` · [`s3-typescript` on npm](https://www.npmjs.com/package/s3-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/s3-typescript/blob/main/FEATURES.md) · [Storage and operations](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Connect the AWS CLI to a local object store. Start in a new directory with OpenSSL and the AWS CLI installed. These commands generate a local key and start the server in the background. Objects go in `./data`.

```sh
npm install --global s3-typescript
export S3_ACCESS_KEY_ID=localadmin
export S3_SECRET_ACCESS_KEY="$(openssl rand -hex 32)"
s3 serve --data-dir ./data &
server_pid=$!
```

When the server is listening on `http://127.0.0.1:9000`, point the AWS CLI at it from the same shell. Create a bucket, upload `event.txt` and read it back.

```sh
export AWS_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY"
export AWS_ENDPOINT_URL=http://127.0.0.1:9000 AWS_DEFAULT_REGION=us-east-1
aws s3 mb s3://lakehouse
printf 'first event\n' > event.txt
aws s3 cp event.txt s3://lakehouse/event.txt
aws s3 cp s3://lakehouse/event.txt -
```

The final `-` sends the file to your terminal, which prints `first event`. Leave the server running for the AWS SDK example below.

When you finish, stop the server in the same shell.

```sh
kill "$server_pid"
wait "$server_pid"
```

## Library

<details>
<summary>Read a byte range with the AWS SDK</summary>

Install `@aws-sdk/client-s3` with npm. Save this as `read.mts` and run `node --experimental-strip-types read.mts` in the same shell.

```ts
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';

const client = new S3Client({
  endpoint: 'http://127.0.0.1:9000',
  region: 'us-east-1',
  forcePathStyle: true,
});
try {
  const { Body, ContentRange } = await client.send(new GetObjectCommand({
    Bucket: 'lakehouse',
    Key: 'event.txt',
    Range: 'bytes=0-4',
  }));
  console.log(ContentRange); // bytes 0-4/12
  console.log(await Body?.transformToString()); // first
} finally {
  client.destroy();
}
```

The range `bytes=0-4` includes both endpoints, so it reads the five letters in `first`.

</details>

<details>
<summary>Embed a server and use the file store</summary>

Run `npm install s3-typescript`. Stop the CLI server before opening its data directory. The examples below use the key from the quick start.

```ts
import { createServer } from 'node:http';
import { attachS3Handler, createS3RequestHandler, createStaticAuthenticator, FileObjectStore } from 's3-typescript';

const store = await FileObjectStore.open({ directory: './data' });
const keys = [{ accessKeyId: 'localadmin', secretAccessKey: process.env.S3_SECRET_ACCESS_KEY! }];
const handler = createS3RequestHandler({
  store,
  region: 'us-east-1',
  // The store keeps what the IAM API creates, and the secret that session tokens are signed with.
  ...createStaticAuthenticator(keys, { store }),
  onError: (error, requestId) => console.error(requestId, error),
});
const server = createServer({ maxHeaderSize: 65_536 });
attachS3Handler(server, handler);
server.listen(9000, '127.0.0.1');

async function close() {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await handler.waitForIdle();
  await store.close();
}
process.once('SIGTERM', () => void close());
```

Close the embedded server before opening the same store directly. The next example uses TypeScript with explicit resource management to create a bucket and write a text object.

```ts
import { FileObjectStore, objectBody, S3Error } from 's3-typescript';

await using store = await FileObjectStore.open({ directory: './data' });
await store.createBucket({ name: 'reports', owner: 'me' });
try {
  await store.putObject({
    bucket: 'reports', key: 'today.txt', owner: 'me', metadata: { contentType: 'text/plain' }, conditions: { ifNoneMatch: '*' },
  }, objectBody('hello'));
} catch (error) {
  if (error instanceof S3Error && error.code === 'PreconditionFailed') console.log('It was already there');
  else throw error;
}
```

Use `readHeader` to read up to four bytes from the latest object. To repeat that read on another worker, save the JSON receipt from `reader.snapshot` with the job. The local store and [OpenDAL](https://github.com/Lakehouse-Typescript/opendal-typescript) can reopen each other's receipts with the same bucket and root.

```ts
import { createSnapshotReader, openRangeSource, type ObjectStore, type ObjectVersion } from 's3-typescript/storage';

async function readHeader(store: ObjectStore, bucket: string, key: string) {
  await using source = await openRangeSource(store, { bucket, key });
  return source.readRange(0, Math.min(4, source.size));
}

async function readPublishedHeader(store: ObjectStore, version: ObjectVersion) {
  const reader = createSnapshotReader(store, { bucket: 'reports', root: 'daily' });
  const saved = JSON.stringify(reader.snapshot(version));
  await using source = await reader.openSnapshot(JSON.parse(saved));
  return source.readRange(0, Math.min(4, source.size));
}
```

Use a trusted store and select the storage root in your application. Versioned receipts keep reading the selected revision while it is retained. For mutable keys, the reader checks the strong ETag and size on the same handle that serves the bytes.

</details>

<details>
<summary>Limit replication per target</summary>

```ts
import { Replicator, type ReplicatorOptions, type ReplicationTarget } from 's3-typescript';

function mirror(store: ReplicatorOptions['store'], east: ReplicationTarget, west: ReplicationTarget) {
  return new Replicator({
    store,
    targets: { 'arn:aws:s3:::east': east, 'arn:aws:s3:::west': west },
    concurrency: 2,
  });
}
```

Two distinct target objects can each send two versions at once, for up
to four in flight. Reusing one target object for several bucket ARNs shares
its two slots. Pick the per-target value with the total outbound capacity
in mind.

</details>

## Command line

Run `s3 --help` to see available options. Run `s3 --version` to check the installed version.

Use `verify --data-dir ./data` to check the store created above. The [shipment replay](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/shipment-replay.md) shows how an object version lets two readers reopen the same export after a later upload.

[Access keys](docs/usage.md#access-keys) · [Encryption](docs/usage.md#encryption) · [Clusters](docs/usage.md#cluster) · [Replication](docs/usage.md#replication) · [S3 compatibility](docs/compatibility.md)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `s3`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `s3` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/s3" --version
```
