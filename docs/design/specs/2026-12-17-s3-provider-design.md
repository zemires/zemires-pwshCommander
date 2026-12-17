# Amazon S3 provider (`S3:`) — design

Issue #40 (S3 part; the Azure part is `2026-12-15-azure-provider-design.md`, whose bridge hook, `Modules` manifest
key and store transfer this design reuses unchanged).

## Intent

Browse and work with Amazon S3 (and S3-compatible stores) in pwshCommander as if it were a drive, with the AWS
sign-in the user already has. It ships with the app as a plugin, on by default.

```
S3:\<profile>\<bucket>\<prefix folders…>\<key>
```

The panels list it, the terminal can `cd S3:\prod\my-bucket\logs`, `gci`, `Get-Item`, `Remove-Item`, and files go
both ways between `S3:` and disk with the normal F5/F6 dialogs, overwrite questions, byte progress and "as job"
(all of that comes from `IPcContentStore` + `StoreTransfer`, already in the bridge).

## Goals

- A **native** provider (C# `NavigationCmdletProvider`), provider name **`S3`**, drive **`S3:`** (root `''`),
  plugin `plugins/S3/PwshCommander.S3`, built into `resources/plugins/S3` by `pnpm bridge`, `ApiVersion = '1.2'`,
  `Modules = @('PwshCommander.S3.dll')`.
- Hierarchy: **profiles → buckets → prefixes (virtual folders, `/` delimiter) → objects**.
- Credentials: the standard AWS shared config (`~/.aws/config`, `~/.aws/credentials`, `AWS_*` variables),
  resolved **natively** for the common cases, with **`aws configure export-credentials`** as the fallback for the
  rest. No sign-in from inside a listing.
- S3-compatible endpoints for free: a profile's `endpoint_url` (MinIO, Cloudflare R2, Wasabi, Backblaze B2…).
- Operations: list, view (F3, media too), copy/move both ways with disk (also as jobs), copy/move within `S3:`
  (server-side when the profile is the same), delete (F8), new folder (F7; a bucket at profile level is a
  non-goal), rename (Shift+F6), folder size (Space).
- Fast and stable: credentials cached per process, few round trips, no AWS SDK assembly in the user's pwsh.

## Non-goals (later issues)

- Object versions (listing, restoring), Glacier restore requests, lifecycle, bucket policies/ACLs, tagging.
- Creating or deleting buckets (profile level is read-only, like Azure's account level).
- S3 Express One Zone directory buckets (`CreateSession` auth), access points, Multi-Region Access Points,
  Object Lambda, requester-pays buckets, SSE-C.
- Partitions other than `aws` (China, GovCloud), FIPS and dual-stack endpoints (`use_fips_endpoint`…): later,
  through the same endpoint builder.
- `web_identity_token_file`, `credential_source` (EC2/ECS metadata) natively: they go to the CLI fallback.
- F4 edit, drag and drop, clipboard, pack/unpack, find in `S3:` (as for Azure).

## Anti-goals

- Loading `AWSSDK.Core` (or any AWS SDK assembly) into the user's pwsh. Every `AWS.Tools.*` module brings its own
  `AWSSDK.Core`; a second version in the process breaks `Import-Module AWS.Tools.S3` in the terminal.
- A hidden browser or device-code sign-in, or an MFA prompt, started by a panel listing. Signing in is always a
  visible command in the terminal.
- Access keys, secret keys, session tokens, SSO bearer tokens, signatures or presigned query strings in output,
  errors, logs, item properties or the agent's context.
- Writing to `~/.aws/config` or `~/.aws/credentials`, or keeping credentials on disk ourselves.
- Crashing the user's pwsh: no unhandled exception on any thread the plugin starts.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | **REST over `HttpClient` with our own SigV4 signer**, credentials from a native resolver of the shared config, `aws configure export-credentials` as fallback. | One small DLL, nothing that clashes with AWS.Tools; SigV4 (~200 lines, checked against AWS's published test vectors), XML parsing, multipart (~300 lines). |
| B | AWS SDK (`AWSSDK.S3`) in a private `AssemblyLoadContext`. | Reuses the SDK's credential chain and transfer utility, but ~10 MB, a two-DLL split, no SDK type may cross into PowerShell, notices to keep. |
| C | `AWS.Tools.S3` cmdlets (the issue's first idea) or the SDK in the default context. | Requires the user to install AWS.Tools, and its `AWSSDK.Core` version pins the user's session. Rejected. |
| D | Script drive (`Register-PcDrive` + `aws s3api`). | One CLI process per call (0.5–1 s each), state per runspace, no store transfer. Rejected, as for Azure. |

Credential sources weighed (the user chose **native + CLI fallback**):

| | Native | CLI only | Native + CLI + AWS.Tools helper |
|---|---|---|---|
| Plain keys, env vars | yes, no CLI needed | needs CLI v2 | yes |
| SSO / `aws login` | cached tokens natively; refresh through CLI | yes | yes |
| MFA, web identity, odd setups | CLI | CLI | CLI |
| AWS Tools SDK store (`RegisteredAccounts.json`, DPAPI) | no | no | yes, through a helper pwsh |
| Cost | medium | least code, 0.5–1 s per refresh | most code |

The SDK store stays a later addition: `Set-AWSCredential -StoreAs` users can move to `~/.aws/credentials`
(`-ProfileLocation`), and the helper's pattern (Azure's `token-helper.ps1`) is there when asked for.

## Design

### 1. Profiles and discovery (root level)

- Files: `AWS_CONFIG_FILE` (default `%USERPROFILE%\.aws\config`) and `AWS_SHARED_CREDENTIALS_FILE` (default
  `%USERPROFILE%\.aws\credentials`), parsed by our own INI reader (`[default]`, `[profile x]` in config, `[x]` in
  credentials; `[sso-session x]` and `[services x]` sections are not profiles but are read; nested
  `s3 =` sub-sections for `addressing_style`; comments `#`/`;`). Re-read when either file's write time changes.
- Root lists one folder per profile (union of both files, sorted, `default` first) plus **`(environment)`** when
  `AWS_ACCESS_KEY_ID` is set in the process (it is per process: `$env:AWS_ACCESS_KEY_ID = …` typed in the
  terminal shows up at the next reload). `AWS_PROFILE` marks its profile as the default (a column), nothing more.
- The root listing makes **no network call and resolves no credentials**: it is instant and never fails on a
  sign-in. Columns: `Kind` (keys, sso, login, process, role, web identity, unknown), `Region`, `Endpoint` (custom
  `endpoint_url` only), `Default`.
- No profile at all: the root listing fails with "No AWS profile found. Run `aws configure sso`, `aws login` or
  `aws configure`, then Ctrl+R." (the Lister shows a failed root listing's message, as for Azure).
- Profile names that are not one path segment (`\`, `/`, `:`, `*`, `?`) are listed with those characters as `_`
  and a lookup table back, like Azure's subscriptions.

### 2. Buckets (profile level)

- `ListBuckets`, paged (`max-buckets`, `continuation-token`), against the profile's region endpoint (or
  `us-east-1` when none); the answer's `BucketRegion` is cached per bucket. S3-compatible endpoints that ignore
  paging and return no region are fine (one page, the profile's region).
- **Remembered buckets** (the user's choice): a bucket opened by path that ListBuckets did not return (a role
  without `s3:ListAllMyBuckets`) is found with `HeadBucket` (its `x-amz-bucket-region` header comes back even on
  403 and 301) and remembered per profile in `%LOCALAPPDATA%\pwshCommander\s3-buckets.json` (`{profile: [{name,
  region}]}`, written atomically; names and regions only, never credentials). Listings show the union; remembered
  ones have `Remembered = true`. A menu entry "Forget bucket" removes one.
- ListBuckets `AccessDenied` with remembered buckets → those are listed and the first-error rule does not apply
  (items exist); with none → the message "This profile cannot list buckets (s3:ListAllMyBuckets). Open one by
  path: cd S3:\<profile>\<bucket>".

### 3. Objects (bucket level and below)

- `ListObjectsV2` with `delimiter=/`, `prefix`, `continuation-token`, `encoding-type=url` (keys with control
  characters survive XML). Common prefixes are folders; objects are files.
- **Folder markers**: a zero-length object whose key ends in `/` (the S3 console's "Create folder") is folded
  into its folder, never shown as a file. F7 creates such a marker, so empty folders **are** kept (unlike a flat
  Azure account): no `PathCache` needed.
- **Unaddressable keys**: keys with `\`, empty segments (`a//b`), `.`/`..` segments, or a trailing `/` with
  content cannot be a provider path. They are left out of listings with one warning per listing ("N objects in
  <prefix> have names S3: cannot address"), and a copy of a folder holding them fails before copying anything,
  exactly as `AzureStore.Children` does. Any key that becomes a disk path goes through `ArchivePath.SafeJoin`
  logic in the store transfer already.
- Caching: as Azure: `GetChildItems` always asks S3; `ItemExists`/`IsItemContainer`/`GetItem` use the parent's
  listing if under 5 s old; writes drop the parent.

### 4. Items (`S3Item`, type `PwshCommander.S3.Item`)

`Name`, `PSIsContainer`, `Kind` (Profile, Bucket, Folder, Object), `Length`, `LastWriteTime`; per kind: profile
`CredentialKind`, `Region`, `Endpoint`, `IsDefault`; bucket `Region`, `CreationDate`, `Remembered`; object `Key`,
`StorageClass`, `ETag`, `Uri` (`s3://bucket/key`), `Url` (the https URL, never with a query). Format view per
level in `S3.format.ps1xml`.

### 5. Credentials (`CredentialBroker`, static, one per process)

Resolution of a profile, natively, first match wins, mirroring the AWS CLI's order:

1. `(environment)`: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` (read at each resolve).
2. Static keys in the credentials file, then in the config file (`aws_access_key_id`, … `aws_session_token`).
3. `login_session` (`aws login` / `Invoke-AWSLogin`): the cached short-term credentials in
   `AWS_LOGIN_CACHE_DIRECTORY` (default `%USERPROFILE%\.aws\login\cache`) while they are valid. Refreshing them
   (refresh token, 15-minute credentials for up to 12 h) is **left to the CLI fallback**, which rewrites the cache;
   the cache format is not a public contract, so a parse failure also falls back.
4. `sso_session` / legacy `sso_start_url`: the SSO access token from `%USERPROFILE%\.aws\sso\cache\<sha1>.json`
   while valid → `GetRoleCredentials` (`portal.sso.<sso_region>.amazonaws.com`, bearer header, unsigned). An
   expired token → CLI fallback (it refreshes with the OIDC refresh token if there is one).
5. `credential_process`: run hidden (no window, `ProcessStartInfo` from the command line split like the CLI,
   30 s timeout, process tree killed on timeout, stdout ≤ 64 KB, stderr kept for the error), JSON `Version 1`,
   `Expiration` optional.
6. `role_arn` + `source_profile`: the source profile's credentials (recursively, cycle check, depth ≤ 5) →
   `AssumeRole` against the regional STS endpoint, signed, with `external_id`, `role_session_name` (default
   `pwshCommander-<unix time>`), `duration_seconds`. With `mfa_serial` → CLI fallback (see below).
7. Anything else (`web_identity_token_file`, `credential_source`, unknown keys) → CLI fallback.

**CLI fallback**: `aws configure export-credentials --profile <p> --format process` (found on PATH, AWS CLI v2,
no window, 30 s timeout, `AWS_PAGER=""`, stdin closed so it can never wait for input). It covers every source the
CLI knows, refreshes SSO and login sessions, and reads the CLI's own assume-role cache (`~/.aws/cli/cache`), so
an **MFA profile works once the user ran any `aws … --profile p` command in the terminal** (which prompts there,
visibly) until that session expires.

**Caching and refresh** (same timings as Azure's `TokenBroker`, which the builder may generalise into a shared
source file): per profile; credentials without `Expiration` (static keys) are kept until the config files change;
expiring ones are refreshed in the background under 10 min left, a request waits under 2 min; a failure is
remembered for 5 s, so a sign-in in the terminal works at the next listing; a credential with more than 15 s left
is still used when its refresh fails. `ExpiredToken`, `InvalidToken`, `TokenRefreshRequired` (400/403) drop the
entry and repeat the request once.

**Failure message** names the profile and the fix for its kind:
- sso: "AWS sign-in for profile prod has expired: run aws sso login --profile prod, then Ctrl+R."
- login: "… run aws login --profile prod (or Invoke-AWSLogin -ProfileName prod) …"
- role with MFA: "… needs an MFA code: run aws sts get-caller-identity --profile prod in the terminal …"
- CLI missing where it was needed: "… needs the AWS CLI v2 (winget install Amazon.AWSCLI) …"

**Sign-in command** `s3-signin` (menu entry scoped `-Provider S3`, palette): types the command above for the
profile under the cursor (or the panel's profile), visibly in the terminal. Never run hidden.

### 6. Requests (`S3Client`, `SigV4`)

- **SigV4**: canonical request, `UNSIGNED-PAYLOAD` never for writes: each part is buffered (≤ part size) and its
  SHA-256 is signed, which also gives integrity; reads sign the empty-body hash. Clock skew: on
  `RequestTimeTooSkewed` the offset from the response `Date` is kept and the request repeated once.
- **Endpoints**: virtual-hosted `https://<bucket>.s3.<region>.amazonaws.com`; path-style for bucket names with
  `.` (TLS wildcard) and for `endpoint_url` profiles unless `s3 = addressing_style = virtual`. A 301
  `PermanentRedirect` or 400 `AuthorizationHeaderMalformed` naming another region updates the bucket's region and
  repeats once.
- **Operations**: ListBuckets, HeadBucket, ListObjectsV2, HeadObject, GetObject (8 MiB `Range` reads, each
  retried once, 30 s idle timeout, as `BlobClient`), PutObject (≤ 8 MiB), multipart (Create/UploadPart/Complete;
  part size `max(8 MiB, ceil(size / 10 000))`, up to 5 TiB), CopyObject (≤ 5 GiB) and UploadPartCopy above for
  server-side copies within one profile, DeleteObject, DeleteObjects (batches of 1000, `Content-MD5`), and STS
  `AssumeRole` / SSO `GetRoleCredentials` for the broker.
- **Multipart hygiene**: a failed or cancelled upload calls `AbortMultipartUpload` (best effort, also on
  `StopProcessing`); otherwise orphaned parts are billed silently. Docs suggest a lifecycle rule as a backstop.
- One `HttpClient` per process, 30 s per request (not per transfer), redirects off, `https` only; `http` only for
  a loopback `endpoint_url` (local MinIO, the tests). XML read with `XmlReader`, DTDs prohibited, response bodies
  capped (errors 64 KB, listings streamed).
- **Retries**: 500/503 `SlowDown`/`InternalError` with jittered backoff (3 tries, reads and idempotent writes
  only).
- **Errors** become one `S3Exception` with a readable message: status, S3 code, the bucket/key, and for 403 a
  hint naming the action (`s3:ListBucket on arn:aws:s3:::b`, `s3:GetObject on arn:aws:s3:::b/*`; "an explicit
  deny (for example an SCP or bucket policy) blocks it" when the message says so); `InvalidObjectState` → "the
  object is archived (GLACIER/DEEP_ARCHIVE): restore it first". Messages never carry a query string,
  `Authorization` header, `X-Amz-Security-Token` or credential.

### 7. Content store (`S3Store : IPcContentStore`)

`Stat` (HeadObject / listing), `Children`, `OpenRead` (ranged stream), `Write` (PutObject or multipart from the
length the bridge passes), `CreateFolder` (marker object), `Delete` (recursive: list then DeleteObjects; a
versioned bucket gets delete markers, as the console does), `TryCopyWithin` (same profile: CopyObject /
UploadPartCopy; different profiles: false, so the bridge streams), `FolderSize` (sum of a recursive listing,
stopped after 100 000 objects → null). Registered in the provider's `Start` with icon `cloud`. Downloads set the
file's time to `LastModified`; uploads keep S3's own time.

### 8. Entry script (`S3.ps1`)

`Update-FormatData`; `Add-PcCommand s3-signin`; menu entries scoped `-Provider S3`: "Copy S3 URI"
(`s3://bucket/key`), "Copy URL", "Copy presigned URL…" (a `Show-PcDialog` with expiry, default 1 h, at most 7 days
and never beyond the credentials' own expiry, with the note that anyone holding the URL can read the object; the
URL goes to the clipboard only, never to the terminal or history), "Sign in to AWS…", "Forget bucket" (remembered
buckets only); `Add-PcHotlistItem 'Amazon S3' 'S3:\' -Icon cloud`.

## Security summary

- **Secrets live only in process memory** (the broker's cache), never in items, output, errors, history, the
  agent context or files we write. `S3Item` has no credential fields; `Get-Item S3:\prod` shows the kind, not the
  keys. Presigned URLs are created only by an explicit menu action and go to the clipboard.
- **We never write AWS's files** and never start a sign-in flow ourselves; the SSO/login caches are read only.
- **`credential_process`** runs a command from the user's own config, as every AWS tool does; hidden, time-limited,
  output bounded. It is not run for the root listing.
- **Transport**: https only (http on loopback only), redirects off, SigV4 with signed payload hashes for writes.
- **Downloaded files get a Mark of the Web** (`ZoneId=3`, as the view cache's downloads already do in
  `Lister.StoreLocal`), like a browser download. This is a bridge change in `StoreTransfer` for any store → disk
  copy, so it applies to Azure too (call below). No `HostUrl`: that would need a new store member (an API change)
  for little gain.
- **Least privilege works**: no `ListAllMyBuckets` needed (remembered buckets); errors name the missing action.
- **Test overrides** are honoured only on loopback (as Azure's): `PWSHCMD_AWS_TEST_URL` replaces the STS, SSO
  portal and S3 endpoints.
- XML with DTDs off; bounded bodies; no unhandled exceptions on our threads (background refresh catches all).

## Prerequisites

- To load: nothing beyond the app (PowerShell 7.4.6+). The plugin has no dependency and no network call at start.
- To use: an AWS profile or `AWS_*` variables. For SSO, `aws login`, MFA roles and refreshes: **AWS CLI v2** on
  PATH (`winget install Amazon.AWSCLI`). AWS Tools for PowerShell is optional (`Invoke-AWSLogin` writes the same
  login cache).
- IAM: `s3:ListAllMyBuckets` (optional), `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`,
  `s3:AbortMultipartUpload` on what the user works with; `sts:AssumeRole` for role profiles.
- Network: `*.amazonaws.com` (S3, STS, `portal.sso`) or the profile's `endpoint_url`.

## Testing

- **Unit (xUnit, `plugins/S3/PwshCommander.S3.Tests`, `dotnet test` in CI next to Azure's):** SigV4 against the
  AWS SigV4 test suite vectors and a known S3 request; INI parsing (both files, `sso-session`, `services`,
  sub-sections, comments, odd names); resolution order and cycles; SSO cache file name (SHA-1 of session name or
  start URL); `credential_process` JSON; broker timing (fake clock, as `TokenBroker`'s tests); ListBuckets /
  ListObjectsV2 XML paging, `encoding-type=url`, folder markers, unaddressable keys; part plan; error mapping and
  secret masking (no key, token or signature in any message).
- **Integration (vitest, `describe('s3')`)**: `tests/fixtures/fakeS3.ts` (a node S3 + STS + SSO portal that
  **verifies SigV4** with the test keys), a temporary `AWS_CONFIG_FILE` whose profiles use `endpoint_url =
  http://127.0.0.1:<port>`: root listing, buckets with a denied ListBuckets plus a remembered bucket, `cd`/`gci`,
  copy disk ↔ S3 (also as a job, a multipart file, a cancelled upload that must be aborted), overwrite question,
  move, delete folder, F7 marker, folder size, F3, presigned URL dialog, expired SSO cache → CLI fallback with a
  fake `aws.cmd` (like the Containers tests), error texts.
- `Test-PcPlugin` on `resources/plugins/S3` (the existing test over all shipped plugins).
- Manual: a real account with SSO, `aws login`, static keys and an MFA role; a MinIO container; a 6 GB file.

## Left to the builder

- Class layout; whether `TokenBroker`'s cache logic becomes a shared source file linked into both plugins (two
  plugin DLLs must not share a runtime assembly).
- The exact `aws login` cache format check, and whether refreshing it natively is worth it later.
- Parallel part uploads/downloads (not required), part size tuning, Content-Type guessing (reuse Azure's map).
- Format view columns per level.

## Calls made in this design (correct if wrong)

- Plugin, provider and drive are all named `S3` (not the issue's `Blob:`); S3-compatible stores come in through
  `endpoint_url`, so the name stays accurate enough.
- On by default; the drive is always registered, even with no profile (the root then shows how to create one).
- `(environment)` is a pseudo-profile at the root when `AWS_ACCESS_KEY_ID` is set.
- Remembered buckets in `%LOCALAPPDATA%\pwshCommander\s3-buckets.json`, per profile.
- F7 writes a `key/` marker object; folder delete removes every object under the prefix (plus markers).
- Folder rename = server-side copy + delete per object, with progress (as Azure).
- Downloads from any content store get a Mark of the Web (bridge change, Azure included).
- Presigned URLs only through the explicit menu dialog, clipboard only.
- No AWS Tools SDK-store support in this issue.
