# Azure Blob Storage provider (`Azure:`) — design

Issue #40 (Azure part; S3 later). Prior art: the Total Commander plugin `D:\lolochristen\TcPlugin.AzureBlobStorage`
(path model, ARM listing, virtual folders, error handling).

## Intent

Browse and work with Azure Blob Storage in pwshCommander as if it were a drive, with the sign-in the user already
has. Higher priority than the rest of the plugin tools list. It ships with the app as a plugin and is on by
default (Settings → Plugins can turn it off).

```
Azure:\<tenant>\<subscription>\<storage account>\<container>\<folders…>\<blob>
```

The panels list it, the terminal can `cd Azure:\…`, `gci`, `Get-Item`, `Remove-Item`, and files go both ways
between `Azure:` and disk with the normal F5/F6 dialogs, overwrite questions, progress and "as job".

## Goals

- A **native** PowerShell provider (C# `NavigationCmdletProvider`), provider name **`Azure`**, drive **`Azure:`**
  (root `''`), shipped in `resources/plugins/Azure`.
- Hierarchy: tenants → subscriptions → storage accounts → containers → virtual folders (prefixes, `/` delimiter)
  → blobs.
- Credentials: Entra tokens from the Az PowerShell context (`Connect-AzAccount`), else from Azure CLI
  (`az login`). No interactive sign-in from inside a listing.
- Operations: list, view (F3), copy and move both ways between `Azure:` and the file system (also as jobs, with
  overwrite questions and byte progress), copy/move within `Azure:`, delete (F8), new folder (F7; a container at
  account level), rename (Shift+F6), folder size (Space).
- Fast and stable: one token cache for the whole process, few round trips, no third-party assemblies loaded into
  the user's pwsh.

## Non-goals (later issues)

- Connection strings, SAS URLs, account keys (the "saved connections" namespace of the TC plugin).
- Shared-key fallback (`listKeys`) when the user lacks a data-plane role.
- S3; sovereign clouds (only `AzureCloud`); Azure Files, queues, tables; ADLS Gen2 ACLs (HNS accounts are used
  through the Blob API like any other).
- F4 edit, drag and drop, clipboard, pack/unpack, find (Alt+F7) in
  `Azure:`; the agent's change tools (`copy_items`…) on `Azure:` paths. Blob properties dialog (Alt+Enter).
- Creating or deleting storage accounts, subscriptions, tenants (those levels are read-only).

## Anti-goals

- Loading the Azure SDK (`Azure.Core`, `Azure.Identity`, `Azure.Storage.Blobs`) into the user's pwsh: it
  conflicts with `Az.Accounts`' own `Azure.Core`, so `Import-Module Az` in the terminal could break.
- A hidden browser or device-code sign-in started by a panel listing. Signing in is always a visible command.
- Account keys or SAS tokens in error messages, output or logs.
- Crashing the user's pwsh: no unhandled exception on any thread the plugin starts.

## Constraints (from the codebase)

- The plugin loader (`plugins.ps1` `__pcImportPluginList`) loads `Assemblies` with `Add-Type`, which registers no
  providers or cmdlets. A provider needs `Import-Module`.
- Every plugin loads in the main session, every listing-pool runspace and the admin helper; `Test-PcPlugin` loads
  it in a runspace of its own. A binary module imported in each runspace of one process loads its assembly once,
  so static state is shared by all runspaces of the process (main + pool + thread jobs).
- Threading rule: never touch the main runspace from another thread. Provider methods run on the calling
  runspace's pipeline thread; anything the plugin runs on its own threads uses its own runspace.
- The renderer gates copy/move/view/size/paste on `provider === 'FileSystem'` (`operations.ts`, `panels.ts`,
  `actions.ts`); `Copy-PcItem`/`Move-PcItem` (`TransferCmdlets.cs`) accept FileSystem paths only; `Lister.Read`
  reads from disk only; `Lister.DrivesScript` lists a fixed set of provider names; `ListScript` turns a failed
  listing into an error only for `PcScript`. `Copy-Item` cannot copy between providers.
- `Start-PcJob` resolves paths with `GetUnresolvedProviderPathFromPSPath` and runs a thread job that imports only
  the bridge module.
- The bridge ships no third-party runtime dependencies; plugins must pass `Test-PcPlugin` (integration test over
  `resources/plugins`).

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | **REST over `HttpClient`, no Azure SDK.** ARM REST for tenants/subscriptions/accounts (as the TC plugin already does), Blob REST for containers and blobs. Tokens from `Get-AzAccessToken` in a long-lived helper pwsh, else `az account get-access-token`. | One small DLL, nothing that can clash with Az; we write chunked upload/download (~300 lines). |
| B | Azure SDK in a private `AssemblyLoadContext`. | Reuses SDK transfers and retries, but needs a two-DLL split, no SDK type or exception may cross into PowerShell, dependencies resolved by hand, ~5–8 MB to ship and keep in the notices. `AzurePowerShellCredential` spawns a pwsh per token (2–5 s) unless replaced by our own credential anyway. |
| C | Azure SDK in the default load context. | Simplest code, but breaks `Import-Module Az` in the terminal on an `Azure.Core` version mismatch. Rejected. |

Also weighed: **script plugin** (`Register-PcDrive` + `Invoke-RestMethod`) vs **native**. Native chosen (user's
call, confirmed): a script drive keeps state per runspace (each pool runspace would import Az.Accounts and fetch
its own tokens), answers PowerShell's repeated exists/is-container/get-item calls with more REST calls, parses
large listings slowly, and cannot be copied into, moved, or used by jobs at all.

## Design

### 1. Bridge: content-provider hook (general, reusable for S3)

A public extension point in the bridge so any provider can take part in transfers, viewing and folder sizes:

```csharp
namespace PwshCommander.Bridge;

public sealed record PcEntry(string Name, bool IsFolder, long Length, DateTime? LastWriteUtc);

public interface IPcContentStore
{
    /// <summary>The item at a provider path (as the provider's drive sees it, without the drive), or null.</summary>
    PcEntry? Stat(string path, CancellationToken ct);
    /// <summary>The children of a folder (one level).</summary>
    IEnumerable<PcEntry> Children(string path, CancellationToken ct);
    Stream OpenRead(string path, CancellationToken ct);
    /// <summary>Writes a file from a stream of known length, reporting bytes written.</summary>
    void Write(string path, Stream source, long length, DateTime? lastWriteUtc, Action<long> progress, CancellationToken ct);
    void CreateFolder(string path, CancellationToken ct);
    void Delete(string path, bool recurse, CancellationToken ct);
    /// <summary>Copies inside the store without passing the bytes through this process; false if it cannot.</summary>
    bool TryCopyWithin(string source, string destination, CancellationToken ct);
    /// <summary>Total bytes below a folder, or null when the store cannot tell cheaply.</summary>
    long? FolderSize(string path, CancellationToken ct);
}

public static class PcContentStores
{
    public static void Register(string providerName, IPcContentStore store, string modulePath, string? icon = null);
    public static bool TryGet(string providerName, out IPcContentStore store);
    public static IReadOnlyCollection<string> Names { get; }
    public static IReadOnlyCollection<string> ModulePaths { get; }   // imported by Start-PcJob's thread job
}
```

The registry is static (one per process). The Azure provider registers itself in its `Start` (idempotent:
re-registering the same provider name replaces it).

Users of the hook:

- **`Copy-PcItem` / `Move-PcItem`** resolve each path with `GetUnresolvedProviderPathFromPSPath`; FileSystem
  paths keep today's code unchanged. When either side is a registered store, a **store transfer** runs instead:
  the same tree walk, destination rules (folder receives, one item renames, several make a folder), overwrite
  questions (`OverwritePolicy.Decide` with facts from `PcEntry`), byte progress, `Stopping` checks and partial-file
  cleanup, over two adapters: `FileSystemStore` (System.IO) and the registered store. Same store on both sides →
  `TryCopyWithin` first. Move = copy, then delete of what was copied completely.
- **`Lister`**: `ListScript` treats a registered store provider like `PcScript` for errors (a failed root listing
  shows its message, not an empty folder) and adds `content = true` to the listing; `DrivesScript` lists the
  registered providers' drives too (with their icon); `Read` reads the first bytes through `OpenRead` for a store
  path; `DirSize` uses `FolderSize`.
- **`Start-PcJob` Copy/Move**: keep PowerShell paths (provider-qualified) for store paths instead of provider
  paths, and import `PcContentStores.ModulePaths` in the thread job so `Azure:` resolves there.
- **Renderer**: `Listing.content` → `Panel.content`. A panel is *transferable* when its provider is FileSystem or
  `content` is true. `transferDialog` uses `Copy-PcItem`/`Move-PcItem` (and the job variant) when both sides are
  transferable and no archive is involved; F3 views store files through the `read` op, and images, video and
  audio through the `media` op, which downloads the file to the view cache first (added after the first review);
  Space computes folder sizes; delete is permanent (`Remove-Item -Recurse`); F7 and Shift+F6 use
  `New-Item`/`Rename-Item` (already the non-FileSystem path). Paste, drag, pack, find, F4, clipboard stay
  FileSystem-only, with their existing messages.

This is a new public API: plugin API **1.2** (docs/plugins.md, "Added in API 1.2").

### 2. Loader: binary modules

New optional manifest key **`Modules`** (paths relative to the plugin folder, like `Assemblies`): each is loaded
with `Import-Module -LiteralPath … -Global` before the entry script, in the main session, the pool, the admin
helper and `Test-PcPlugin`. `Plugins.Discover`/`Inspect` check that each exists and has no Mark of the Web, and
include them in the plugin `Stamp`. A disabled plugin's provider stays loaded in a running session (.NET cannot
unload it); the loader removes its drive (`Remove-PSDrive`), and a new session has none. Documented in
docs/plugins.md (API 1.2), with `Test-PcPlugin` reporting the plugin's providers.

### 3. The Azure plugin

**Source and build.** `plugins/Azure/PwshCommander.Azure/` (C#, `net8.0`, references `System.Management.Automation`
like the bridge and the bridge project, both compile-only), plus `plugin.psd1`, `Azure.ps1`,
`Azure.format.ps1xml`. `pnpm bridge` also builds it to `resources/plugins/Azure/` (git-ignored output), so dev,
build, `test:int` and `dist` get it. Nothing third party: `HttpClient`, `System.Text.Json`, `XmlReader`.

**Manifest.** `Name = 'Azure'`, `ApiVersion = '1.2'`, `Modules = @('PwshCommander.Azure.dll')`,
`EntryScript = 'Azure.ps1'`, `Description` names the sign-in it uses.

**Entry script** (`Azure.ps1`): `Update-FormatData` for the format view; `Add-PcCommand azure-signin` (types
`Connect-AzAccount -Tenant <tenant of the panel's path>` when Az.Accounts is installed, else `az login --tenant …`);
`Add-PcMenuItem` entries scoped `-Provider Azure`: "Copy URL" (the blob/container URL on the clipboard, never with
a query), "Sign in to Azure…"; `Add-PcHotlistItem 'Azure' 'Azure:\' -Icon cloud`.

**Path model** (`AzurePath`): parse `tenant\subscription\account\container\blob…` into a level
(Root, Tenant, Subscription, Account, Container, Folder/Blob). Names shown:
- tenant: its `defaultDomain` (unique, path-safe; the display name is a column),
- subscription: its display name made path-safe (`\` `/` `:` become `_`, so the folder is one path segment);
  duplicates in one tenant, and names that were changed or have `*` `?`, get ` (<first 8 of the id>)`; a tenant's
  default domain gets the same path-safe treatment,
- account, container: their names; blob path segments as stored.
Name → id lookups are cached and rebuilt by each listing of that level.

**Items** (`AzureItem`, type name `PwshCommander.Azure.Item`): `Name`, `PSIsContainer`, `Kind`
(Tenant/Subscription/StorageAccount/Container/Folder/Blob), `Length`, `LastWriteTime`, and per kind: tenant
`DisplayName`, `TenantId`; subscription `SubscriptionId`, `State`; account `Location`, `Sku`, `Kind`
(`StorageV2`…), `HnsEnabled`, `BlobEndpoint`; container `PublicAccess`, `LeaseState`; blob `ContentType`,
`AccessTier`, `BlobType`, `ETag`, `Url`. The format view shows the useful ones per level.

**Provider** (`AzureProvider : NavigationCmdletProvider`, `[CmdletProvider("Azure", Capabilities = ShouldProcess)]`):
`InitializeDefaultDrives` → `Azure:`; `GetChildItems`/`GetChildNames`, `ItemExists`, `IsItemContainer`,
`HasChildItems`, `GetItem`, `NewItem` (Directory: virtual folder or container), `RemoveItem`, `RenameItem`,
`CopyItem`/`MoveItem` within `Azure:` (through the store), `IContentCmdletProvider` read-only (`Get-Content`).
`StopProcessing` cancels the current request. It implements `IPcContentStore` through an `AzureStore` and
registers it in `Start`.

**Clients.**
- `ArmClient`: `GET /tenants`, `/subscriptions` (token for that tenant), `/subscriptions/{id}/providers/
  Microsoft.Storage/storageAccounts` (paged, `nextLink`). The blob endpoint is the account's
  `primaryEndpoints.blob` (not built from the name).
- `BlobClient`: List Containers, List Blobs (`delimiter=/`, `prefix`, paged with `NextMarker`, read with
  `XmlReader`), Get Blob Properties, Get Blob (ranged), Put Blob (≤ 8 MiB), Put Block + Put Block List (8 MiB
  blocks; above 400 GiB an error), Delete Blob, Create/Delete Container, Put Blob From URL / Copy Blob for
  copies within an account (source auth with the bearer token), `x-ms-version` pinned.
- One `HttpClient` per process, 30 s timeout per request (not per transfer), redirects off, `https` only.
- Errors become one exception type with a readable message: status, Azure error code, and for 403
  `AuthorizationPermissionMismatch` the hint "needs the role Storage Blob Data Reader (or Contributor) on the
  account or container". No URL query in messages.

**Virtual folders.** As the TC plugin: folders are prefixes; F7 below a container keeps the folder in a
process-wide `PathCache` (shared by panels and terminal) until a blob lands in it, merged into listings; deleting
a folder deletes every blob under the prefix; renaming a folder copies and deletes each blob (progress through
`Write-Progress`). A container is a folder at the account level (F7 creates, F8 deletes after the usual
confirmation).

**Hierarchical namespace (ADLS Gen2) accounts** (`isHnsEnabled`), still through the Blob API:
- Directories are real there: List Blobs returns each one as a zero-length blob with metadata
  `hdi_isfolder=true` next to its prefix. The parser requests metadata (`include=metadata`) and folds such a blob
  into the folder of that name (never a 0-byte file).
- F7 creates a real directory (zero-length blob with `hdi_isfolder=true`), not a `PathCache` entry.
- Deleting a folder deletes its blobs deepest first, then the directory blobs bottom-up (a non-empty directory
  cannot be deleted).
- Rename stays copy + delete (the atomic DFS rename is a later improvement).

**Empty folders in transfers into Azure.** Blob storage keeps no empty folder on a flat account. A store transfer
creates folders through `CreateFolder`: on HNS a real directory, on a flat account a `PathCache` entry, with one
warning per command ("empty folders are not kept by Blob Storage: …"). Move counts such a folder as not
transferred, so an empty source folder stays on disk (nothing is lost silently).

**Caching.** `GetChildItems` always asks Azure (Ctrl+R, the next prompt and focus reloads stay fresh). The
answers PowerShell asks for repeatedly (`ItemExists`, `IsItemContainer`, `GetItem`) come from the last listing of
the parent if it is under 5 s old, else one request. Writes through the plugin drop the affected parent.

### 4. Tokens (`TokenBroker`, static, one per process)

- Key: (tenant id or "home", resource: `https://management.azure.com/` or `https://storage.azure.com/`).
- **Sources, in order:** (1) Az, through a **token helper process** (the user's choice, so Az.Accounts'
  `Azure.Core`/MSAL never load into the user's pwsh): a hidden child of the same `pwsh.exe`
  (`-NoLogo -NoProfile -NonInteractive`, no window), started on the first token request and kept for the life of
  the process, like the admin helper. It imports Az.Accounts once and answers newline-delimited JSON on
  stdin/stdout: `{id, tenant, resource}` → `{id, token, expiresOn}` or `{id, error}`, running
  `Get-AzAccessToken -ResourceUrl <r> [-TenantId <t>]` (a `SecureString` token from Az.Accounts 5+ or a plain one
  are both read). It sees the context Az saved to disk (autosave). It exits when its stdin closes (the parent
  exited) and also watches the parent's process id. Requests are serialized by the broker; one that takes over
  30 s kills and restarts the helper. A helper that dies is restarted at the next request (at most once per
  minute). When Az.Accounts is not installed or has no context, the helper says so at start and the broker stops
  asking it until a sign-in is retried (the 5 s failure memory below). The first token costs the helper's start
  (2–3 s), later ones about 50 ms. The admin helper process, a separate process, has its own broker. (2) Azure CLI: `az account get-access-token --resource <r> [--tenant <t>] -o json` (`az.cmd` found on
  PATH, no window, 30 s timeout), `expires_on` read. The source that worked last is tried first next time.
- **Early refresh:** under 10 min left, a background refresh (thread-pool task, catches everything, stores errors
  only) gets a new token while requests keep the current one; under 2 min left a request waits for it.
- **401 retry:** a 401 from ARM or Storage drops that entry, gets a new token and repeats the request once.
- **Long transfers:** every block and every download range (8 MiB, `Range` requests, each retried once on a
  dropped connection) takes the current token when it starts, so a copy outlives any one token.
- **Failure:** when both sources fail, the error names the tenant and the fix: "Azure sign-in for contoso.com
  has expired or is missing: run Connect-AzAccount -Tenant contoso.com (or az login --tenant contoso.com), then
  Ctrl+R." It also names the case of Az context autosave being off. Failures are remembered for 5 s only, so a
  new sign-in in the terminal works at the next listing. Other tenants keep working.
- Tokens never appear in output, errors or logs.

### 5. Testing

- **Unit (C#, xUnit, new `plugins/Azure/PwshCommander.Azure.Tests`, added to CI with `dotnet test`):** path
  parsing and naming (duplicates, unsafe names), List Blobs/List Containers XML paging, ARM JSON paging, block
  plan, token cache timing (early refresh, 401 drop, failure TTL) with a fake source and clock, error mapping,
  secret masking.
- **Integration (vitest, `session.int.test.ts` style):** test endpoints, honoured only on loopback, like
  `PWSHCMD_GITHUB_URL`: `PWSHCMD_AZURE_ARM_URL` (http(s) on 127.0.0.1) and `PWSHCMD_AZURE_TEST_TOKEN` (used
  instead of Az/CLI only when the ARM URL is loopback). A small fake ARM + Blob server in node (tenants,
  subscriptions, one account whose `primaryEndpoints.blob` points back at it, containers, prefix listing, blocks,
  ranges, delete, 401 once). Tests: listing every level, `cd`/`gci` in the terminal, copy disk → Azure and
  back (also as a job), overwrite question, move, delete, F7 virtual folder, folder size, F3 read, error text on
  a 403 and on a missing sign-in.
- `Test-PcPlugin` on `resources/plugins/Azure` (existing test) and the renderer unit tests for the transferable
  rules.
- Manual check against a real subscription (Az and CLI sign-ins, a guest tenant, a large file).

## Left to the builder

- Exact class layout inside the plugin and the store transfer's sharing with today's `CopyTrees`.
- `x-ms-version`, API versions, block size tuning, whether to upload blocks in parallel (not required).
- Content-Type guessing for uploads (a small extension map is enough).
- Format view columns per level.
- Where the renderer's "transferable" rule lives (`lib/`), and its tests.

## Calls made in this design (correct if wrong)

- Tenant folders are named by `defaultDomain`, not display name (unique and path-safe; display name is a column).
- Duplicate or unsafe subscription names get the id prefix appended.
- On by default; no sign-in → the root shows the sign-in message instead of an empty folder.
- Only the public cloud (`AzureCloud`).
- Folder rename = per-blob copy + delete; allowed, with progress.
- Uploads do not keep the local modification time (Azure sets Last-Modified); downloads set the local file's time
  to the blob's Last-Modified.
- Bridge hook and `Modules` manifest key are plugin API 1.2.
- A new xUnit test project and a `dotnet test` step in CI.
- HNS accounts are supported with directory markers folded into folders, real directories on F7 and bottom-up
  delete; rename is copy + delete.
- Empty folders copied into a flat account live only in the session's `PathCache` (with a warning); Move leaves
  empty source folders on disk.
