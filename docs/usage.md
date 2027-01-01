# S3 TypeScript — Storage and operations

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

The `s3` command replaces `s3-platform` and also runs as `s3-ts` and `s3-typescript`. Use `s3 --help` for the full list of options. Each option also has an environment variable, such as `S3_DATA_DIR` for `--data-dir`.

## Access keys

The [quick start](../README.md#quick-start) environment variables configure one key with full access. For more, pass a file with `--credentials-file` that only you can read (`chmod 600`).

```json
{
  "accounts": [{ "id": "111111111111", "displayName": "Analytics" }],
  "keys": [
    { "accessKeyId": "ADMINKEY", "secretAccessKey": "a-long-random-secret", "account": "111111111111" },
    {
      "accessKeyId": "READERKEY", "secretAccessKey": "another-long-random-secret", "account": "111111111111", "user": "reader",
      "grants": [{ "bucket": "lakehouse", "prefix": "public/", "actions": ["s3:GetObject", "s3:ListBucket"] }]
    },
    {
      "accessKeyId": "WRITERKEY", "secretAccessKey": "a-third-long-random-secret", "account": "111111111111", "user": "writer",
      "policy": { "Statement": [{ "Effect": "Allow", "Action": "s3:*", "Resource": "arn:aws:s3:::lakehouse/*" }] }
    }
  ]
}
```

The server checks every field before startup. Correct any unrecognized field names and restart to apply the permissions you intended.

Omitting `user` gives a key root access to its account. `grants` are a short form for common policies, and `policy` takes any IAM policy document. Bucket policies and ACLs work across accounts.

New buckets follow the AWS defaults: public access is blocked and ACLs are off. `--bucket-defaults legacy` leaves both open, which some older tools need.

### Users and roles without a restart

The endpoint also speaks the API of AWS Identity and Access Management. With it, an account manages users, groups, roles, access keys and policies while the server runs, from the AWS CLI, an SDK or Terraform:

```sh
aws iam create-user --user-name ana
aws iam attach-user-policy --user-name ana --policy-arn arn:aws:iam::aws:policy/AmazonS3ReadOnlyAccess
aws iam create-access-key --user-name ana
```

A change counts from the next request on, in every process. A key that is deleted or set to inactive stops working at once, and so do the sessions that it asked for. The root of an account may do all of this. Users need permissions such as `iam:CreateUser`.

Manage accounts in the credentials file. The API treats users and roles defined there as read-only. The data directory stores changes made through the API, access key secrets and the session signing secret. Protect its backups as carefully as the credentials file.

### Temporary credentials

The endpoint also answers `AssumeRole`, `GetSessionToken`, `GetFederationToken` and `GetCallerIdentity` of the AWS Security Token Service. A catalog can use that to give each reader a key for one table that ends after an hour. Add a role to the credentials file:

```json
{
  "keys": [{ "accessKeyId": "CATALOGKEY", "secretAccessKey": "a-long-random-secret" }],
  "roles": [{ "name": "tables", "grants": [{ "bucket": "lakehouse", "actions": ["*"] }] }]
}
```

```sh
aws sts assume-role --role-arn arn:aws:iam::000000000000:role/tables --role-session-name reader \
  --policy '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:GetObject","Resource":"arn:aws:s3:::lakehouse/sales/*"}]}'
```

The session may do what both the role and the policy allow. A role trusts its own account, unless `trust` holds a trust policy that says otherwise. Users need the permission `sts:AssumeRole`. Session tokens are stateless. Removing the originating access key or the role ends the session early.

### Access without keys

A program that has a token of an OpenID Connect provider can trade it for temporary credentials. Kubernetes gives each pod such a token, GitHub Actions each job, and Keycloak each user. Name the provider when the server starts, so that it may fetch the public keys from there:

```sh
s3 serve --token-issuer https://token.actions.githubusercontent.com
```

Then create the provider in an account, and a role that says which tokens it accepts:

```sh
aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com
aws iam create-role --role-name build --assume-role-policy-document '{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow", "Action": "sts:AssumeRoleWithWebIdentity",
    "Principal": { "Federated": "arn:aws:iam::000000000000:oidc-provider/token.actions.githubusercontent.com" },
    "Condition": { "StringEquals": {
      "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
      "token.actions.githubusercontent.com:sub": "repo:example/project:ref:refs/heads/main"
    } }
  }]
}'
aws iam attach-role-policy --role-name build --policy-arn arn:aws:iam::aws:policy/AmazonS3FullAccess
```

Always check `sub` when sharing an identity provider. The example restricts the role to the `main` branch of `example/project`. Omitting that check would let a job in any GitHub repository assume the role.

The AWS CLI and the SDKs sign in by themselves, and again before the credentials end, if `AWS_WEB_IDENTITY_TOKEN_FILE` names a file with the token and `AWS_ROLE_ARN` the role. They need `AWS_ENDPOINT_URL` as well, or they ask AWS.

The server uses public HTTPS endpoints to read the provider’s `/.well-known/openid-configuration` and the keys it names. For a certificate from your own authority, set `NODE_EXTRA_CA_CERTS`.

### Presigned uploads with the AWS SDK for JavaScript

If the bytes are known, pass the same `Body` to `PutObjectCommand` when signing
and when uploading. With an unknown body, the SDK can sign the CRC32 of an
empty payload (`AAAAAA==`). A nonempty upload with a different CRC32 then
returns `BadDigest`. For a body supplied later, use a dedicated signing client.

```js
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export async function presignUpload(clientOptions, Bucket, Key) {
  const signer = new S3Client({ ...clientOptions, requestChecksumCalculation: 'WHEN_REQUIRED' });
  try {
    return await getSignedUrl(signer, new PutObjectCommand({ Bucket, Key }), { expiresIn: 60 });
  } finally {
    signer.destroy();
  }
}
```

Use the endpoint, region, credentials and addressing style from your normal
S3 configuration for `clientOptions`. Any checksum you explicitly supply must match.

## Encryption

```sh
s3 generate-key > keys.json && chmod 600 keys.json
s3 serve --encryption-keys-file keys.json
```

Clients can now ask for `AES256` or `aws:kms`, per object or as the default of a bucket. Each object gets its own key, and the keys in the file wrap those. Keep a secure copy of the key file separate from your backups. You need it to decrypt those objects during recovery. Client-provided keys (SSE-C) use TLS and work independently of the file.

## Cluster

Three machines go on when one is lost, five when two are, and seven when three are. All of them have all of the data. A write is acknowledged when a majority has it on disk, and a read through any node sees every write that was acknowledged before it. Conditions such as `If-None-Match` hold across the whole cluster.

Give every node the same file, which only you can read. The secret gives full access to the cluster. `openssl rand -hex 32` makes one:

```json
{
  "secret": "at-least-32-random-characters-that-all-nodes-share",
  "nodes": { "a": "10.0.0.1:9100", "b": "10.0.0.2:9100", "c": "10.0.0.3:9100" }
}
```

Start each node with its own name, and otherwise with the same options, credentials and encryption keys:

```sh
s3 serve --data-dir ./data --host 0.0.0.0 --admin-port 9001 --cluster-file cluster.json --cluster-node a
```

The nodes talk to each other over the ports in the file, encrypted and authenticated with the secret. At most one of them may start with data, which the cluster then takes over. That turns an existing server into a cluster.

- **Clients.** Every node answers every request. Put a load balancer in front that uses the nodes whose `/health` on the admin port answers 200, which are those that can reach a leader. Reads come from the node itself, after a short question to the one that leads. Writes are passed on to that one, which costs time. `/leader` answers 200 only there, if the load balancer can send writes to a node of their own.
- **Failures.** If the leader is lost, another one takes over within a few seconds. New requests wait for that for up to 15 seconds. Those that the lost node was working on get the status 503, and clients send them again. A node that is stopped with SIGTERM hands over first, in a fraction of a second. So update one node after the other, and wait for `/health` in between.
- **Quorum recovery.** While the cluster restores its majority, reads and writes return HTTP 503 (`ServiceUnavailable`). A write may already have committed. Check its outcome when the majority recovers.
- **Clocks.** Keep clocks in sync for signatures, lifecycle rules and locks. Elections run independently of wall time.
- **A new machine.** Start it under the name of the lost one with an empty data directory. If its address has changed, change it in the file of every node and restart them one after the other. The node copies everything, and `s3_cluster_missing_files` in `/metrics` falls to 0. Wait for that before you take away another one.
- **Backups.** Restore a backup into a **new cluster**. Rejoining an existing cluster with an older copy would roll back changes the node already acknowledged. Use an empty data directory for a replacement node.
- **Majority lost for good.** Pick the node with the highest `s3_cluster_applied_entries` in `/metrics`, stop all, and delete `cluster.sqlite` and the files `cluster.sqlite-wal` and `cluster.sqlite-shm` in its data directory. Start it together with nodes that have empty directories. The last writes before the loss can be gone, even if they were acknowledged.
- **Placement.** Choose the node count at startup and use `--workers 1` on each node. Keep nodes in the same data center or nearby because each write waits for a round trip. Losing the leader can cost up to five minutes of pending access logs.

A cluster keeps data available through machine failures. Enable versioning to recover accidental deletions and replicate to another site for site-level recovery.

## Replication

Buckets can send their versions to other servers, with the replication rules of S3. Two servers that replicate to each other both take writes, and in the end agree on every version and on the current one.

List the destinations in a file for `--replication-targets-file` that only you can read. The bucket has the same name there, unless `bucket` says otherwise:

```json
{
  "arn:aws:s3:::*": { "endpoint": "https://second.example.com:9000", "accessKeyId": "REPLICAKEY", "secretAccessKey": "a-long-random-secret" }
}
```

Turn on versioning for the bucket on both servers, and add a rule on each server that takes writes:

```sh
aws s3api put-bucket-replication --bucket lakehouse --replication-configuration '{
  "Role": "arn:aws:iam::000000000000:role/replication",
  "Rules": [{ "ID": "all", "Priority": 1, "Status": "Enabled", "Filter": { "Prefix": "" },
    "DeleteMarkerReplication": { "Status": "Enabled" }, "ExistingObjectReplication": { "Status": "Enabled" },
    "SourceSelectionCriteria": { "ReplicaModifications": { "Status": "Enabled" } }, "Destination": { "Bucket": "arn:aws:s3:::lakehouse" } }]
}'
```

- **What arrives.** Data, metadata, tags, locks, delete markers and later changes to tags and locks. Between s3-platform servers, version IDs, times, entity tags and checksums stay the same. Other S3 servers get the versions of an object in the same order, under IDs of their own, and may get one twice after a crash. Destinations retain checksums for algorithms they support and omit the rest.
- **Per-server settings.** Configure bucket settings, ACLs, and lifecycle rules on each server. Permanent version deletions stay local. Replication runs one hop, so configure each destination at the source.
- **When.** A version is queued in the same transaction that creates it and usually arrives in less than a second. The writer returns as soon as the local transaction commits. Permanent loss of the source machine also loses any versions still queued for replication.
- **Failures.** While a destination is away, versions wait. If it refuses one, the others go on and that one is tried again, at least once an hour. `x-amz-replication-status` shows the state of a version. `/metrics` counts the waiting and refused ones, and how long the first has been waiting.
- **A new machine.** `s3 resync --bucket lakehouse` sends all missing versions to the destination, including replicas. To replace a lost server, start an empty one with the same buckets and run this on the other server.
- **Permissions.** At the destination, the access key needs what these writes always need: `s3:GetBucketVersioning`, `s3:GetObjectVersion`, `s3:PutObject`, `s3:PutObjectTagging`, `s3:PutObjectVersionTagging`, `s3:DeleteObject` and `s3:AbortMultipartUpload`. Locks also need `s3:PutObjectRetention` and `s3:PutObjectLegalHold`, and `s3:BypassGovernanceRetention` if they can get weaker. To keep version IDs and times, an S3 server needs `s3:ReplicateObject`, `s3:ReplicateDelete` and `s3:ReplicateTags` on top. A denial of one of these holds for replicas too.
- **Roles and accounts.** The role in the rule is stored, but means nothing here. If several accounts share a server, each target lists the `accounts` that may use it.

For a certificate from your own authority, set `NODE_EXTRA_CA_CERTS`.

## Library

See the [embedded server and file store](../README.md#library) for working examples.

- `createS3Server(options)` creates a ready-to-use HTTP server. The linked server example gives you direct control over shutdown.
- To look up keys elsewhere, pass your own `resolveCredential`. It may be asynchronous. `authorize` adds a last check to every S3 request.
- `tokenVerifier: new TokenVerifier(['https://keycloak.example.com/realms/main'])` accepts the tokens of these identity providers. A second argument sets the `fetch` function that gets their keys.
- `createS3RequestHandler` gives a handler for a server that you already have, and `attachS3Handler` connects it.
- `onRequest` and `onEvent` report requests and changes. `Metrics`, `AccessLogWriter`, `EventDispatcher`, `Replicator`, `LifecycleWorker` and `InventoryWorker` are the services that the command line starts. To deliver notifications, pass the dispatcher as `eventTargets` too, so that each change is stored together with its event. The replicator goes into `replicationTargets`.
- `ObjectStore` is the interface to implement for another kind of storage. When `includeParts` is true, return multipart `parts` and object metadata from one snapshot in `getObject` and `openObject`. The snapshot stays readable until `close()`.

Use the store directly in your application. Catch `S3Error` and inspect `code` for the S3 error code.

## Running it

**Network.** The server listens on localhost until you set `--host`. Use `--tls-cert` and `--tls-key`, or a proxy that keeps the `Host` header and the path as they are. With a proxy, `--trust-proxy` takes the client address from `X-Forwarded-For`. `--virtual-host-suffix s3.example.com` enables bucket hosts such as `lakehouse.s3.example.com`.

**Processes.** `--workers 4` answers requests in four processes. Hashing, file access, the database and S3 Select run on other threads in any case, so one process goes a long way. Two help with many small downloads and with large uploads.

**Monitoring.** `--admin-port` serves `/health`, `/leader` for clusters, and Prometheus `/metrics`, which also has `s3_damaged_files_total` for alerts. A metrics configuration of a bucket adds counters of its own there, for a prefix or for tags. `--request-log` writes a line of JSON per request. Buckets can also collect the access logs that S3 knows.

**Notifications.** `--event-targets-file` maps ARNs to webhooks: `{ "arn:aws:sqs:us-east-1:111111111111:queue": { "url": "https://example.com/hook" } }`. Buckets name the ARN in their notification configuration. If the server has several accounts, each webhook needs a list of the `accounts` whose buckets may use it. Each change and its event commit in the same transaction. It is kept until the webhook accepts it, for a day at most, and may arrive twice after a crash.

**Inventories.** A bucket can list its objects in another bucket every day or week, as compressed CSV or as Parquet, for DuckDB or Spark to read. The policy of the other bucket has to allow it:

```sh
aws s3api put-bucket-policy --bucket reports --policy '{ "Version": "2012-10-17", "Statement": [{
  "Effect": "Allow", "Principal": { "Service": "s3.amazonaws.com" }, "Action": "s3:PutObject", "Resource": "arn:aws:s3:::reports/*",
  "Condition": { "ArnLike": { "aws:SourceArn": "arn:aws:s3:::lakehouse" } } }] }'
aws s3api put-bucket-inventory-configuration --bucket lakehouse --id objects --inventory-configuration '{
  "Id": "objects", "IsEnabled": true, "IncludedObjectVersions": "Current", "Schedule": { "Frequency": "Daily" },
  "OptionalFields": ["Size", "LastModifiedDate", "ETag", "StorageClass"],
  "Destination": { "S3BucketDestination": { "Bucket": "arn:aws:s3:::reports", "Format": "Parquet" } }
}'
```

The first report comes within minutes. `manifest.json` names its files.

**Backup.** Stop the server and copy the data directory, or take a snapshot of the volume, which may happen while the server runs. `s3 verify --data-dir ./copy` reads everything and compares it with the checksums.

## Copy objects between stores

Each server opens a data directory in its own storage format. To move objects
from a store that uses a different format, copy them through the S3 API.

1. Pause writes, finish multipart uploads and back up the source directory.
2. Run the original server on its own directory. Start the destination server
   with an empty directory on a separate port and create the destination buckets.
3. Use a client for each endpoint. For unversioned buckets, read each object
   with `GetObject` and write it with `PutObject`. Preserve user metadata and
   content headers.
4. For versioned buckets, list versions and delete markers. For each key,
   replay writes and deletes in chronological order. Read each version by ID
   and copy its content, headers and metadata.
   Record the destination version IDs for clients that refer to specific versions.
5. Reapply bucket settings and access grants. Compare keys, sizes, checksums
   and metadata before switching clients. Keep the original store for rollback.

### Resume a listing

While `IsTruncated` is true, keep the same prefix and delimiter and pass the
markers from the response to the next request. For `ListObjectVersions`, use
`NextKeyMarker` and `NextVersionIdMarker` as `KeyMarker` and `VersionIdMarker`.
For `ListMultipartUploads`, use `NextKeyMarker` and `NextUploadIdMarker` as
`KeyMarker` and `UploadIdMarker`. Both markers matter when a page ends partway
through a single key. When it ends with a common prefix, the key marker alone
resumes after that prefix.

Each request reads the current state of the bucket. Pause changes during a
copy to keep the listing consistent across pages.

## How it stores data

Metadata is in a SQLite database. SQLite also stores objects up to 64 KiB. Larger objects live in immutable files. A write goes to a new file, is flushed, and becomes visible in one database transaction that also checks conditions such as `If-None-Match`. Concurrent requests share a flush. Reads keep the version they started with while it is replaced or deleted.

For both range and whole-object reads, the server checks each 64 KiB file block against its CRC-32 in SQLite before sending that block. It verifies inline objects against their stored checksums and encrypted data against its authentication tags.

In a cluster, a node that finds a damaged block or an unreadable file sends that part from another node whose copy matches, and replaces its own file with a copy that matches every CRC. A file that a node fetches from another one has to match as well, or stays missing until one does. If every copy fails verification, the server logs the object name and returns `InternalError` or closes the connection before sending the damaged block.

Open readers keep the original generation across overwrites and deletions. If a later window of block checksums has already been retired, the reader verifies the original file or part against its saved checksum and rebuilds the block checks before continuing. For older objects that predate block CRCs, a full read verifies the object checksum.

An hour after startup and then weekly, each server checks stored files against their CRCs. This covers rarely accessed files and the on-disk bytes of encrypted files. `--scrub-interval` and `--scrub-rate` set how often and how fast, by default 64 MiB/s. Each pass covers the files present at its start. New uploads join the next pass. A damaged file is repaired from another node in a cluster, two at a time, and named in the log otherwise. `/metrics` counts the bytes checked and the files found damaged and repaired.

`npm run test:power` checks this against power failures. It records what the server flushes, stops it at a random moment, and starts it again from a copy of the disk that holds only the flushed data, or that and a random part of the rest. The test checks that recovery preserves every acknowledged change and clears orphaned files. This guarantee relies on disks reporting a flush only after it completes.

In a cluster, the leader keeps a transaction open until a majority has the same change on disk, with the [Raft](https://raft.github.io) algorithm, and the files that belong to it. The tests cut connections, freeze and kill processes, and wipe disks at random while clients write, and compare every node with what was acknowledged. The power failures hit all nodes at once.

Several server processes on one machine can share a directory on a local file system. Use local storage in place of NFS or other network file systems.

## Recovering a standalone store

Keep `metadata.sqlite.progress` with the data directory and back up the whole directory after shutdown. Each durable write batch records its generation there before the caller gets a successful response. This adds a local disk flush. An intact crash copy can recover even if the database is ahead of the last receipt.

When the recovered SQLite generation is older than the last acknowledged write, startup stops to protect your data. Keep the receipt and the full directory intact and restore a consistent backup before retrying.

The check covers writes from this version onward. A full rollback to an older, internally consistent directory passes the check, so track backup generations separately. Cluster recovery uses its own log.

## Performance

Compared with MinIO on the same machine, one server at a time, with [warp](https://github.com/minio/warp) and 32 requests in parallel. Averages of two rounds of 8 seconds per test. Bold marks the fastest.

| | One process | Two processes | MinIO |
| --- | ---: | ---: | ---: |
| Upload 1 KiB | **6,380/s** | 6,190/s | 3,240/s |
| Download 1 KiB | 8,370/s | **14,650/s** | 11,420/s |
| Upload 64 KiB | **167 MiB/s** | 162 MiB/s | 142 MiB/s |
| Download 64 KiB | 285 MiB/s | 536 MiB/s | **539 MiB/s** |
| Upload 1 MiB | 499 MiB/s | 508 MiB/s | **615 MiB/s** |
| Download 1 MiB | 1,850 MiB/s | 2,320 MiB/s | **2,760 MiB/s** |
| Upload 16 MiB | 637 MiB/s | 652 MiB/s | **869 MiB/s** |
| Download 16 MiB | 2,540 MiB/s | 2,850 MiB/s | **4,550 MiB/s** |
| Mixed, 128 KiB | 2,840/s | 3,180/s | **4,230/s** |
| List | 119,000 objects/s | **121,000 objects/s** | 89,000 objects/s |
| Metadata (HEAD) | 11,600/s | **21,460/s** | 14,260/s |
| Peak memory | **0.8 GB** | 1.3 GB | 1.2 GB |

Four virtual cores, shared with the load generator, one local ext4 disk, Node.js 24.24, MinIO from February 2026 on a single drive. More than two processes gained little there, because the load generator needs cores as well. Both servers check what they read against checksums, which costs a third of the speed of large downloads here. Uploads of large objects are limited by how fast Node.js reads HTTP bodies.

A [cluster](#cluster) of three nodes and a MinIO of three nodes, measured in the same way, with the requests spread over all nodes:

| | Cluster | MinIO, three nodes | For comparison: one server |
| --- | ---: | ---: | ---: |
| Upload 4 KiB | **1,940/s** | 850/s | 5,220/s |
| Download 4 KiB | **6,400/s** | 4,610/s | 6,950/s |
| Upload 1 MiB | 190 MiB/s | **396 MiB/s** | 440 MiB/s |
| Download 1 MiB | **1,840 MiB/s** | 1,620 MiB/s | 1,760 MiB/s |
| Upload 16 MiB | 265 MiB/s | **790 MiB/s** | 605 MiB/s |
| Download 16 MiB | 3,140 MiB/s | **3,190 MiB/s** | 2,560 MiB/s |
| Mixed, 128 KiB | 1,450/s | **2,180/s** | 2,990/s |
| Metadata (HEAD) | **8,060/s** | 7,090/s | 11,460/s |

In this benchmark, all three nodes shared four cores and one disk. During 16 MiB uploads, all four cores were busy. The leader receives the data and sends each follower an encrypted copy on a dedicated thread. The cluster used 12 ms of CPU per MiB uploaded, including about 3.3 ms for encryption and decryption between nodes. MinIO used 4.2 ms per MiB. The two configurations have different storage and transport costs. This cluster stores three full copies and encrypts inter-node traffic. The MinIO configuration stored 1.5 times the data and exchanged it between nodes in plaintext.

## Capacity and replication planning

- **Size each node for the full dataset.** Every [cluster](#cluster) node holds a complete copy. The smallest disk determines capacity. Adding nodes improves redundancy and read throughput while write throughput stays the same.
- **Send conditional writes to one server.** [Replication](#replication) is asynchronous. Conditions such as `If-None-Match` apply at the receiving server.
- **Manage access.** Edit the credentials file and restart to add accounts. Manage users, groups, roles, and keys while the server runs.
- See [S3 compatibility](compatibility.md) for operations and client settings.

## Own the server and store

Import `createS3Server`, `createS3RequestHandler` and `attachS3Handler` from
`s3-typescript/http`. Import `FileObjectStore` and the storage contracts from
`s3-typescript/storage`. The application that opens a store owns it. Stop accepting
requests and await server shutdown before `await store.close()`. A store opened
with `await using` closes at the end of its scope.

### Read one object by byte range

Use `openRangeSource` from `s3-typescript/storage` with an open store.
The source keeps a single snapshot even if another writer replaces the key.
It provides `size` and independent buffers for `readRange(offset, length, signal?)`.
Pass this source directly to readers that use `readRange`, such as Arrow IPC
and Avro. Use `asRangeFile(source)` for readers that call `read(offset, length)`,
including Parquet 0.4.0. Each request
uses a zero-based byte offset and a byte count. For example, `readRange(3, 2)`
returns the same bytes as the HTTP range `bytes=3-4`.

For repeated footer checks or projected columns, set a cache budget per
snapshot. This example keeps up to two 64 KiB blocks. Concurrent reads can
share a block while it loads. Each caller gets an independent result.

```ts
import { asRangeFile, openRangeSource } from 's3-typescript/storage';
import { readParquet, readParquetMetadata } from 'parquet-typescript';

await using source = await openRangeSource(store, { bucket, key }, { cacheBytes: 128 * 1024 });
const file = asRangeFile(source);
const metadata = await readParquetMetadata(file);
const rows = await readParquet(file, { columns: ['id', 'region'] });
```

The default `cacheBytes: 0` reads each range directly. A positive budget
uses blocks of up to 64 KiB and evicts the least recently used block first.
Larger reads go straight to storage. Closing the source releases its cache.

Supply `{ signal }` at open time to cancel all reads or pass a signal to
`readRange` for a single request. Both `await using` and `await source.close()`
wait for active reads before releasing the snapshot. The store stays open.

## Handle errors

Import `S3Error` and `isS3Error` from `s3-typescript` or
`s3-typescript/errors`. Use `isS3Error(error, 'NoSuchKey')` to narrow a caught
value and its `code` in TypeScript. The guard checks the error class and the
exact code.

## Development

```sh
npm ci
npm test
npm run coverage
npm run test:power
npm run test:network
npm run test:fuzz
npm run test:lakehouse
```

`npm run test:power` needs Linux and a C compiler. `npm run test:network` runs clusters of three, five and seven nodes on network stacks of their own, with packet loss, cable disconnects and one-way interruptions. It needs Linux, root, `iproute2` and `nftables`. `npm run test:fuzz` covers about 100,000 cases with malformed requests and randomized policies. The regular `npm test` suite covers 2,000 of those cases. [What they check](compatibility.md#request-validation-and-policy-coverage). `FUZZ_SEED` changes them. `npm run test:lakehouse` needs built checkouts of `iceberg-typescript`, `iceberg-catalog`, `delta-typescript` and `lance-typescript` next to this one, or in `S3_PLATFORM_LAKEHOUSE_ROOT`.

### Check metadata recovery

The fixture copies the SQLite database, write-ahead log and progress file
together. It verifies that the copy accepts a new revision and that startup
detects a truncated log.

```sh
npm run build
node --test test/wal-recovery.test.mjs
```

## Releasing

Update the version in `package.json` and the lockfile. Run `npm run typecheck`,
`npm test`, and `npm run check:package`. Use npm CLI 11.15 or later to stage
the checked archive for maintainer approval.

```sh
archive=$(npm pack --silent) && npm stage publish "./$archive" --access public
```

Review the version and checksum in [Staged Packages](https://www.npmjs.com/),
then approve the package with two-factor authentication. GitHub releases
share the source and release notes independently using the matching `v<version>` tag.
