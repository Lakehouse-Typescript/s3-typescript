# S3 compatibility

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

[Operations](#operations) · [Ceph s3-tests](#ceph-s3-tests) · [Clients](#clients) · [Request validation and policy coverage](#request-validation-and-policy-coverage) · [S3 Select](#s3-select) · [AWS client behavior](#aws-client-behavior)

Choose an S3 operation, check its options, and see the results of the compatibility suites.

## Operations

| Area | Available operations | Exclusions |
| --- | --- | --- |
| Buckets | Create, head, delete, list with paging, location, tags | |
| Objects | Put, get, head, copy, delete, batch delete, attributes, tags, browser uploads (POST) | Torrent, annotations, rename, adding data to an object, a change of the encryption in place |
| Select | SQL over CSV and JSON, also with GZIP and BZIP2, and over Parquet, with scan ranges and progress. See [S3 Select](#s3-select) | The types TIME, INTERVAL, FLOAT16 and BSON of Parquet, and its codec LZO |
| Listings | ListObjects v1 and v2, versions, uploads, parts, prefixes, delimiters, URL encoding | |
| Conditions | `If-Match` and `If-None-Match` on writes, copies, completions and deletions, together with the change | |
| Multipart | Create, upload, copy parts, list, complete, abort, composite and full object checksums | |
| Integrity | CRC32, CRC32C, CRC64NVME, SHA-1, SHA-256, SHA-512, MD5, XXHASH64, XXHASH3, XXHASH128, `Content-MD5`, trailers, signed and unsigned chunks | |
| Versioning | Versions, delete markers, suspension | MFA delete |
| Object Lock | Governance, compliance, legal hold, bucket defaults | Event holds |
| Encryption | SSE-S3, SSE-KMS with local keys, SSE-C, bucket defaults | Two layers for `aws:kms:dsse`. It is accepted, but data is encrypted once |
| Access | Signature V4 and V2, presigned URLs, bucket and IAM policies, ACLs, ownership controls, public access block, several accounts | |
| IAM API | Users, groups, roles, access keys, inline and managed policies with versions, tags, paths, paging. Permissions boundaries, with `iam:PermissionsBoundary` in conditions. Five policies of AWS: `AdministratorAccess`, `AmazonS3FullAccess`, `AmazonS3ReadOnlyAccess`, `IAMFullAccess`, `IAMReadOnlyAccess`. OpenID Connect providers | Passwords, MFA, instance profiles, SAML, when a key was last used. Calls that ask for them are refused |
| Temporary credentials | AssumeRole, AssumeRoleWithWebIdentity, GetSessionToken, GetFederationToken, GetCallerIdentity, trust policies, session policies and managed policies as session policies, external IDs, session tags, source identities | SAML, MFA. Requests that ask for them are refused |
| Lifecycle | Expiration, transitions between storage classes, noncurrent versions, abandoned uploads, restore | |
| Replication | Rules with prefixes, tags and priorities, delete markers, existing objects, changes to replicas, SSE-S3 and SSE-KMS, storage class and key of the replicas | Replication Time Control, change of the owner. It is accepted, but the owner of the destination bucket always owns the replicas |
| Bucket settings | CORS, static websites, logging, notifications to webhooks, request payment, inventories as CSV and Parquet, request metrics with filters, access control by bucket tags | Analytics, archive tiers of intelligent tiering, acceleration, metadata tables, inventories as ORC |

The server validates operations and document elements before applying a request. It reports unknown operations explicitly, for example with `NotImplemented`, and rejects unrecognized elements. This protects the scope of lifecycle rules when a filter name is misspelled.

Storage class transitions update the object’s label and client permissions while keeping the data in its original directory.

## Ceph s3-tests

The [Ceph S3 test suite](https://github.com/ceph/s3-tests) recorded 1,278 passes, 134 differences from the expected results and 89 skips in `test_s3.py`. The same checks passed through a follower in a three-node cluster. The table groups the 134 differences by AWS behavior, Ceph extensions and API coverage.

| Tests | Number | Compatibility notes |
| --- | --- | --- |
| Bucket logging | 39 | Ceph-specific logging extensions, policies and error codes |
| `copy_part_enc` with a customer key and 8 MiB | 36 | Ceph expects the key on completion even when the checksum algorithm is omitted |
| `lifecycle_transition_encrypted` to a warmer class | 12 | AWS rejects transitions to STANDARD and from ONEZONE_IA to STANDARD_IA |
| `lifecycle_expiration_*` with several conditions | 6 | AWS requires `And` for multiple conditions |
| Usage, unordered listings, tenants, anonymous ListBuckets | 8 | Only in Ceph |
| `*_get_part` | 5 | AWS answers 416 InvalidPartNumber, the tests want 400 InvalidPart |
| `delete_object*_if_match` | 3 | AWS returns 404 for an absent object. Ceph expects 204 |
| `object_raw_*` with a wrong expiry | 3 | AWS answers 400 AuthorizationQueryParametersError, the tests want 403 |
| `put_excess_tags`, `sse_kms_no_key`, `encryption_sse_c_other_key`, `object_checksum_*` | 6 | Other error codes than those of AWS, or an error where AWS uses its default key |
| `bucket_policy_*` | 3 | AWS policy validation, required request tags and bucket-owner exemptions |
| `bucket_recreate_*_acl`, `bucket_listv2_continuationtoken_empty` | 3 | Creating a bucket that you own succeeds in us-east-1, and AWS requires a nonempty continuation token |
| `delete_marker_*` | 2 | Expect `x-amz-delete-marker: false`, a header that AWS only sends when it is true |
| `object_set_get_unicode_metadata`, `object_read_unreadable`, `bucket_list_prefix_unreadable` | 3 | The client library decodes the answer differently, or the key is valid after all |
| `post_object_tags_anonymous_request` | 1 | Would let anonymous visitors set tags |
| `get_object_torrent` | 1 | Use `GetObject` for direct downloads. Torrent delivery is outside the object API. |
| `list_buckets_paginated`, `atomic_*` | 3 | Pass alone on an empty server and over HTTPS. The suite runs them in parallel with others and over HTTP |

In `test_headers.py`, 38 checks pass. The other 10 differ because the client library normalizes the test headers before sending them.

`test_s3select.py` passes 28 of 34 checks using the suite’s nonempty-result comparisons, and 24 of 34 with strict comparisons. The differences cover Ceph SQL behavior for aliases of columns in `WHERE`, `FROM stdin`, ranges such as `[y-z]` in `LIKE`, lists that unfold on their own, `null` for empty fields, quotation marks in the middle of a field, and the texts of its errors.

With the original fixtures, `test_iam.py` and `test_sts.py` record 56 passes and 70 differences. Most come from the Ceph user, ARN and tenant setup and a plain HTTP identity provider. The following results use AWS accounts and Keycloak over HTTPS.

| Tests | Passed | Compatibility notes |
| --- | --- | --- |
| Users of one account with their policies, and roles | 34 of 36 | Only Ceph behaves like that: status 200 for DeleteObjectTagging, where AWS answers 204, and a bucket for a user without permissions |
| Web identities | 19 of 27 | Multivalued tags, duplicate tag keys and the Ceph-specific condition key `s3:ResourceTag` |

## Clients

These were run against the server over HTTP and over HTTPS, with transfers in both directions compared byte by byte.

| Client | Checked with |
| --- | --- |
| AWS CLI 1.46, boto3 1.45 | `sync`, `cp`, `mv`, streams, presigned URLs, multipart, attributes, paging, `sts assume-role` |
| AWS SDK for JavaScript v3 | The test suite of this repository |
| rclone, s5cmd, s3cmd 2.4 | Copy, sync, check, server side copy, purge |
| MinIO `mc`, minio-py | Mirror, versions, undo, retention, legal hold, lifecycle, tags, compose |
| Terraform with the AWS provider 6.75 | Creates 38 resources of S3 and IAM, finds nothing to change in a second plan, and removes them again. Sets, changes and removes permissions boundaries of users and roles without a difference in the next plan |
| Keycloak 26.4 with the AWS CLI | Signs in with ID and access tokens, tags from the token, and new signing keys while the server runs |
| Credentials per table of iceberg-typescript | Assumes a role with a policy for one table, then reads and writes with it |
| Delta Lake (delta-rs 1.7) | 40 concurrent commits with conditional writes, compaction |
| PyIceberg 0.12, PyArrow 27, DuckDB 2.0, obstore 0.12, s3fs | Tables and partitioned Parquet, conditional writes, ranges |
| Spark 4.3 with Hadoop S3A 3.4 | 2 million rows with the default committer and 700,000 with the magic committer, which cleans up every `__magic` object and closes all uploads, partitions, overwrite and append, a file of 170 MB in parts of 5 MB read back in ranges, renames and deletions of directories, CSV, listings v1 and v2, a versioned bucket where an old reader keeps its version |

- `s3cmd cp` and `s3cmd modify` set an ACL after each copy. Buckets with default settings refuse that, like at AWS. Use `--acl-private`.
- For rclone uploads, use HTTPS with `provider = AWS`. Choose `provider = Other` for either HTTP or HTTPS.

<a id="broken-requests-and-random-policies"></a>

## Request validation and policy coverage

`test/fuzz.test.mjs` breaks requests at random:

- every setting of buckets and objects, with its XML or JSON changed in values, elements, characters and entities
- object and bucket requests with odd headers and query parameters
- random SQL for S3 Select, over CSV and JSON
- calls of IAM and STS with random parameters, policies and permissions boundaries, and requests with the keys and sessions that come out of them
- tokens of an identity provider with random claims, and tokens that are past their expiration, before their validity period, from another issuer, for another audience, unsigned, signed with the public key as a secret or changed after signing

Each request must receive a response below HTTP 500 within ten seconds, with a clean server error log. The server must reject invalid tokens before creating a session.

The suite also compares access decisions before and after random user and bucket policy changes. Adding a deny preserves prior denials, and adding an allow preserves prior grants. A deny-all policy blocks every request. A permissions boundary can only narrow access. Allow-all boundaries preserve existing permissions, and deny-all boundaries revoke them all. Anonymous access requires an explicit public grant in the bucket policy.

`npm test` sends about 2,000 of these requests, and `npm run test:fuzz` about 100,000. Four runs with different seeds passed more than 400,000 checks.

## S3 Select

`SelectObjectContent` knows the SQL that AWS documents: `WHERE`, `LIMIT`, the aggregate functions, `CASE`, `CAST`, `LIKE`, `IN`, `BETWEEN`, and the functions for dates, strings and conditions. Every example of that documentation is a test. The readers are checked with files that PyArrow and Python write, in all encodings of Parquet, with lists, maps and structures in each other. Each row of 70 Parquet files of Spark 4.3, DuckDB 2.0, Polars 2.2, fastparquet 2026.11 and PyArrow 27, in every codec that each writes, came out as these programs read it.

Each thread runs one query at a time. The server uses up to four threads within half of the CPU cores and half of the memory. Each query has a memory budget of about 1.3 GB. Queries that exceed this memory budget return `OverMaxRecordSize`. Accounts take turns, with room for 100 queued queries per account and 200 overall. Further requests return `503 Busy`. When every thread is busy, a query running for more than a minute also returns `503 Busy` if another account has waited for 30 seconds. Queries end when the client disconnects.

It differs from AWS in this:

- `SELECT *` works for Parquet and JSON with nested data, and lists and objects can be written as CSV. They come out as JSON text.
- JSON of the type DOCUMENT may have values of up to 16 MB. All other records have the limit of 1 MB that AWS has.
- Parquet can also be compressed with Brotli, ZSTD and LZ4, in a block or as Hadoop writes it.
- Times in 12 bytes (INT96), which Spark and Impala write, come out with nanoseconds.
- For a CSV file with positional columns, double-quoted text that matches zero column names counts as a string, as in Ceph. For AWS compatibility, use single quotes.
- The quotation mark escapes itself unless the request names another `QuoteEscapeCharacter`.
- Divisions without an exact result have 38 digits.

## AWS client behavior

- Bucket names are unique per server or cluster, and creating a bucket that you own already succeeds, as in us-east-1.
- `If-None-Match` on a write also accepts entity tags. AWS accepts only `*`.
- DeleteObjects works without `Content-MD5` or a checksum.
- Lifecycle rules also move small objects by default. Choose `all_storage_classes_128K` to match the AWS default introduced in September 2024.
- Metadata outside ASCII round-trips as the original UTF-8 bytes. Clients expecting RFC 2047 can apply that encoding when reading the response.
- Policies refer to users and roles by ARN. A user with the name of a deleted one gets what bucket policies and trust policies still allow it. AWS remembers who was meant.
- `NotPrincipal` makes an exception for exactly whom it names. The ARN of an account stands for its root there, and a session needs its own ARN, as the guide of AWS advises.
- The service uses file-backed KMS keys and authorizes reads and writes at the object level. Writers can choose any key by default. To narrow that choice, set a policy on `s3:x-amz-server-side-encryption-aws-kms-key-id`. Object read permission alone grants read access to the encrypted data.
- Organizations and VPCs are outside this deployment model. Conditions such as `aws:PrincipalOrgID` and `aws:SourceVpce` always evaluate with absent keys.
- An assumed role ends together with the access key that asked for it. At AWS it goes on until it expires.
- The operator lists the identity providers that accounts may use. The server stores thumbprints for reference and verifies the provider certificate directly. Trust policies can test every token claim, including claims beyond the AWS selection for each provider.
- STS and IAM take a signature that leaves out the body over HTTPS only. boto3 sends those with `signature_version='s3v4'`, which is meant for S3.
- Inventories come within minutes after a setting is new or changed, then every day or every Sunday (UTC). Track event holds separately from inventory fields. The policy of the destination has to let in `s3.amazonaws.com`, as at AWS.
- Metrics configurations feed Prometheus. Delete requests skip tag lookup, so filters that require object tags exclude deletions.
- TagResource, UntagResource and ListTagsForResource of S3 Control work for buckets. AWS clients put the account number in front of the host name for them, so `111111111111.s3.example.com` has to lead to the server too.
- Notifications go to webhooks in place of SQS, SNS and Lambda. The JSON is the same.
- A policy that takes very much work to evaluate, such as one with thousands of wildcards against a long header, refuses the request.
- A preflight request can ask for up to 100 different headers.
- The operator’s file selects the destination servers and supplies their access keys. Grant those keys ordinary write permissions alongside `s3:ReplicateObject` and related replication permissions. The configuration’s role field is informational, and replication events are outside the notification set. Legacy rules with an omitted filter include delete markers and allow an omitted priority.
- The root of an account may assume roles. AWS allows that only to users and other roles.
- GetSessionToken allows root sessions of up to 36 hours, compared with the one-hour AWS maximum for root.
