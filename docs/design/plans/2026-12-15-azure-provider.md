# Azure Blob Storage provider (`Azure:`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a plugin with a native `Azure` PowerShell provider (`Azure:\tenant\subscription\account\container\…`) that lists, views, copies and moves blobs both ways with disk, using the user's Az or Azure CLI sign-in.

**Architecture:** Three layers. (1) Bridge: a general content-store hook (`IPcContentStore`, `PcContentStores`) that `Copy-PcItem`/`Move-PcItem`, `Lister` (read, size, errors, drives), `Start-PcJob` and the renderer use for any registered provider; plus a `Modules` manifest key so a plugin can bring a binary module with a provider. (2) The Azure plugin (`plugins/Azure`, built to `resources/plugins/Azure`): REST clients over `HttpClient` (ARM + Blob), a process-wide `TokenBroker` fed by a long-lived helper pwsh (Az) or `az` CLI, the `AzureProvider` and its `AzureStore`. (3) Renderer: panels whose listing says `content: true` are transferable like FileSystem.

**Tech Stack:** C# net8.0 (bridge net8.0-windows), System.Management.Automation 7.4 (compile-only), System.Text.Json, XmlReader, xUnit; TypeScript/React renderer, vitest unit + integration tests; a node fake Azure server for integration tests.

**Spec:** `docs/design/specs/2026-12-15-azure-provider-design.md`

## Global Constraints

- Provider name `Azure`, drive `Azure:` with root `''`; plugin folder `resources/plugins/Azure`, plugin `Name = 'Azure'`, `ApiVersion = '1.2'`, on by default.
- No third-party runtime assemblies in the user's pwsh: no `Azure.Core`, `Azure.Identity`, `Azure.Storage.*`, MSAL; Az.Accounts loads only in the token helper process.
- `https` only for Azure endpoints; `http` only on loopback and only through the test overrides.
- Test overrides honoured only on loopback: `PWSHCMD_AZURE_ARM_URL` (127.0.0.1 / localhost / [::1]); `PWSHCMD_AZURE_TEST_TOKEN` used only when `PWSHCMD_AZURE_ARM_URL` is set and loopback.
- Token resources: `https://management.azure.com/` and `https://storage.azure.com/`. Early refresh under 10 min left, blocking refresh under 2 min, one retry after a 401, failures remembered 5 s.
- HTTP: one `HttpClient` per process, 30 s per request, redirects off; Put Blob ≤ 8 MiB, else 8 MiB blocks (Put Block + Put Block List); downloads in 8 MiB `Range` requests, each retried once on a dropped connection.
- Path cache answers for `ItemExists`/`IsItemContainer`/`GetItem` at most 5 s old; `GetChildItems` always asks Azure.
- 403 `AuthorizationPermissionMismatch` message names "Storage Blob Data Reader (or Contributor)". Sign-in failure message: `Azure sign-in for <tenant> has expired or is missing: run Connect-AzAccount -Tenant <tenant> (or az login --tenant <tenant>), then Ctrl+R.`
- Never print tokens, keys, or URL queries (SAS) in output, errors or logs.
- Plugin API 1.2: `Modules` key, `IPcContentStore`/`PcContentStores`/`PcEntry`; docs/plugins.md says "Added in API 1.2".
- Pin exact dependency versions (no `^`/`~`); new public commands/actions need their docs/plugins.md lines (integration test).

## Review Focus

1. Blob names needing URL encoding (`a b#%+.txt`, `ü.txt`): expected to list, view, copy both ways and delete exactly that blob. → test in Task 7 (`BlobUrl_EncodesEachSegment`) and Task 10 (`round-trips odd names`).
2. Names with PowerShell wildcard characters (`a[1].txt`, `x*.log`): expected to list and copy through `-LiteralPath` like disk files. → Task 8 (`lists and gets an item with wildcard characters`).
3. A 401 in the middle of a multi-block upload or ranged download (token expired): expected to continue after one refresh, no error. → Task 9 (`upload survives a 401 between blocks`).
4. Ctrl+C / Stop during a large upload over an existing blob: expected to leave the existing blob unchanged (no Put Block List). → Task 9 (`stopped upload keeps the existing blob`).
5. A blob and a virtual folder of the same name (`a` and `a/x`): expected both to show (a file and a folder) and each to be opened, copied and deleted on its own. → Task 8 (`shows a blob and a folder of the same name`).

---

## File Structure

Bridge (`bridge/PwshCommander.Bridge/`):
- `ContentStores.cs` (new): `PcEntry`, `IPcContentStore`, `PcContentStores`, `FileSystemStore` (internal adapter).
- `StoreTransfer.cs` (new): cross-store copy/move engine used by `PcTransferCmdlet`.
- `TransferCmdlets.cs`: route to `StoreTransfer` when a side is a registered store.
- `Plugins.cs`, `plugins.ps1`, `TestPluginCmdlet.cs`: `Modules`.
- `Lister.cs`, `init.ps1` (`Start-PcJob`).

Plugin (`plugins/Azure/`):
- `PwshCommander.Azure/PwshCommander.Azure.csproj`, `plugin.psd1`, `Azure.ps1`, `Azure.format.ps1xml`.
- `PwshCommander.Azure/AzurePath.cs`: path model and naming.
- `PwshCommander.Azure/Auth/TokenBroker.cs`, `Auth/ITokenSource.cs`, `Auth/AzHelperSource.cs`, `Auth/AzCliSource.cs`, `Auth/TestTokenSource.cs`, `Auth/token-helper.ps1`.
- `PwshCommander.Azure/Rest/AzureHttp.cs` (HttpClient, retry, errors), `Rest/AzureError.cs`, `Rest/ArmClient.cs`, `Rest/BlobClient.cs`, `Rest/BlobXml.cs`, `Rest/Endpoints.cs`.
- `PwshCommander.Azure/AzureItem.cs`, `AzureCatalog.cs` (name→id lookups, path cache, `PathCache` virtual folders), `AzureProvider.cs`, `AzureStore.cs`.
- `PwshCommander.Azure.Tests/` (xUnit).

Renderer/shared: `src/shared/protocol.ts`, `src/renderer/src/lib/transfer.ts` (+ `transfer.test.ts`), `store/panels.ts`, `store/operations.ts`, `store/actions.ts`, `store/types.ts`.

Tests: `src/main/session.int.test.ts` (new `describe` blocks), `src/main/fixtures/MemStore.cs`, `src/main/fixtures/fakeAzure.ts`.

Build/CI/docs: `package.json` (`bridge` script), `.gitignore`, `.github/workflows/ci.yml` and `release.yml` (`dotnet test`), `docs/plugins.md`, `CLAUDE.md`, `README.md`.

---

### Task 1: `Modules` manifest key (binary plugin modules)

**Files:**
- Modify: `bridge/PwshCommander.Bridge/Plugins.cs` (record `PluginInfo`, `Discover`/`Inspect`, `Stamp`)
- Modify: `bridge/PwshCommander.Bridge/plugins.ps1` (`__pcImportPluginList`, `__pcImportPlugins`)
- Modify: `bridge/PwshCommander.Bridge/TestPluginCmdlet.cs` (`PluginTestResult.Providers`)
- Modify: `src/shared/protocol.ts` (`PluginInfo.modules?`), `docs/plugins.md`
- Create: `src/main/fixtures/MemStore.cs` (test provider `PcMem`; compiled in tests with `Add-Type -OutputAssembly`)
- Test: `src/main/session.int.test.ts` (`describe('plugin modules')`)

**Interfaces:**
- Produces: `PluginInfo(... string[] Assemblies, string Source, string Status, string? Message, string[] Modules)` (Modules appended last, full paths); manifest key `Modules = @('x.dll')`; `PluginTestResult.Providers: string[]` (appended last).
- Produces: test helper `buildMemStore(dir): Promise<string>` in `session.int.test.ts` that compiles `MemStore.cs` against `resources/bridge/PwshCommander.Bridge.dll` into `<dir>/PcMem.dll` with `Add-Type -TypeDefinition … -OutputAssembly … -ReferencedAssemblies …`.
- `MemStore.cs` at this task: `[CmdletProvider("PcMem", ProviderCapabilities.None)] public class PcMemProvider : NavigationCmdletProvider` with an in-memory tree (static dictionary path → bytes/folder), `InitializeDefaultDrives` → drive `Mem:`; Task 2 makes it an `IPcContentStore`.

- [ ] **Step 1: Write the failing integration tests** in `describe('plugin modules')` (own session with temp shipped/user plugin folders, as `describe('plugins')` does):
  - `imports a plugin module in the session and the pool`: plugin `Mem` with `Modules = @('PcMem.dll')`; `Get-PSProvider PcMem` succeeds in the terminal (typed `run`) and a `list` request of `Mem:\` succeeds (pool).
  - `skips a plugin whose module is missing`: status `skipped`, message contains `Module PcMem.dll not found`.
  - `skips a module with a Mark of the Web`: message contains `Unblock-File`.
  - `Test-PcPlugin reports providers`: `(Test-PcPlugin <dir>).Providers -contains 'PcMem'`.
  - `removes the drive of a disabled module plugin`: reload with `disabledPlugins = ['Mem']` → `Get-PSDrive Mem` fails in the session.
- [ ] **Step 2: Run** `pnpm exec vitest run --config vitest.int.config.ts -t "plugin modules"` — Expected: FAIL (provider not found).
- [ ] **Step 3: Implement** in `Plugins.cs`: read `Modules` like `Assemblies` (same relative-path, existence and Mark of the Web checks, message `Module <name> not found.`), include them in `Stamp`. In `plugins.ps1`: after assemblies, `Import-Module -LiteralPath $m -Global -ErrorAction Stop` per module (failure → `plugin <Name>: <leaf>: <message>`, plugin skipped); in `__pcImportPlugins`' `finally`, remove global drives whose provider came from a module of a plugin that is not loaded now (track `$global:__pcModuleProviders`: provider names per module path, filled after import from `(Get-Module -ListAvailable:$false | ? Path -eq $m)` → `Get-PSProvider | ? { $_.ImplementingType.Assembly.Location -eq $m }`). `TestPluginCmdlet`: `Providers` = providers whose implementing assembly is one of the plugin's modules.
- [ ] **Step 4: Docs**: docs/plugins.md manifest table row `Modules` ("binary modules imported with `Import-Module -Global` before the entry script: providers and cmdlets"), "Added in API 1.2" section, `Assemblies` section notes `Add-Type` registers no provider. Update the `PluginInfo` type in protocol.ts (`modules?: string[]`).
- [ ] **Step 5: Run** the test again and `pnpm typecheck` — Expected: PASS.
- [ ] **Step 6: Commit** `feat(plugins): Modules manifest key for binary modules (API 1.2)`.

### Task 2: Content-store API and store transfers in Copy-PcItem / Move-PcItem

**Files:**
- Create: `bridge/PwshCommander.Bridge/ContentStores.cs`, `bridge/PwshCommander.Bridge/StoreTransfer.cs`
- Modify: `bridge/PwshCommander.Bridge/TransferCmdlets.cs`, `src/main/fixtures/MemStore.cs`, `docs/plugins.md`
- Test: `src/main/session.int.test.ts` (`describe('content stores')`)

**Interfaces:**
- Produces (public, API 1.2):
  - `public sealed record PcEntry(string Name, bool IsFolder, long Length, DateTime? LastWriteUtc);`
  - `public interface IPcContentStore` with exactly the members in the spec §1: `Stat`, `Children`, `OpenRead`, `Write(string path, Stream source, long length, DateTime? lastWriteUtc, Action<long> progress, CancellationToken ct)`, `CreateFolder`, `Delete(string path, bool recurse, CancellationToken ct)`, `TryCopyWithin`, `FolderSize`.
  - `public static class PcContentStores { Register(string providerName, IPcContentStore store, string modulePath, string? icon = null); bool TryGet(string providerName, out IPcContentStore store); IReadOnlyCollection<string> Names; IReadOnlyCollection<string> ModulePaths; string? Icon(string providerName); }` — thread-safe, case-insensitive names, re-register replaces.
  - `internal sealed class FileSystemStore : IPcContentStore` (System.IO; `Write` streams 4 MiB buffers, sets the time).
  - `internal sealed class StoreTransfer` — `StoreTransfer(PcTransferCmdlet cmdlet)`; `HashSet<string> Copy(List<(StorePath src, StorePath dst)> pairs)`; `void Move(List<(StorePath src, StorePath dst)> pairs)`; `record StorePath(IPcContentStore Store, string Provider, string Path, string Display)`.
- Store paths are the provider path (`GetUnresolvedProviderPathFromPSPath`), no drive.

- [ ] **Step 1: Make the fixture a store**: `PcMemProvider` registers `PcMemStore : IPcContentStore` in `Start()` (`PcContentStores.Register("PcMem", …, typeof(PcMemProvider).Assembly.Location)`); `TryCopyWithin` copies in memory and counts calls in a static `CopiesWithin`.
- [ ] **Step 2: Write the failing tests** in `describe('content stores')`:
  - `copies a folder tree from disk into a store`: `Copy-PcItem C:\tmp\tree Mem:\in` → `Mem:\in\tree\a.txt` content equals source; progress records seen.
  - `copies from a store to disk and sets the time`: file time equals the entry's `LastWriteUtc`.
  - `asks before overwriting a store file`: overwrite event arrives with sizes; answer Skip → content unchanged; `-Force` overwrites.
  - `moves from disk into a store and removes only what was copied`: a skipped file stays on disk.
  - `copies within one store with TryCopyWithin`: `[PcMemStore]::CopiesWithin` increments.
  - `refuses a store folder into itself`: error `Cannot copy a folder into itself`.
  - `disk to disk is unchanged`: existing Copy-PcItem tests still pass (run whole file).
- [ ] **Step 3: Run** `pnpm exec vitest run --config vitest.int.config.ts -t "content stores"` — Expected: FAIL (`works on files and folders`).
- [ ] **Step 4: Implement** `ContentStores.cs`, then `PcTransferCmdlet`: replace `FileSystemPath` with `Resolve(path) → StorePath` (FileSystem → `FileSystemStore`; registered provider → its store; other providers → today's error text). When every path is FileSystem keep `Transfer(pairs)` unchanged; else run `StoreTransfer`: destination rules as `EndProcessing` today (existing folder receives; one item renames; several create a folder via `CreateFolder`); walk with `Children`; overwrite via `Overwrites.Decide(display, new ItemFacts(src.Length, src.LastWriteUtc ?? default), new ItemFacts(…))`; bytes via `OpenRead` → `Write` with `progress` feeding `Report`; `CancellationToken` cancelled when `Stopping`; on failure or stop, `Delete` the partial target only if it did not exist before; same store on both sides → `TryCopyWithin` first; Move = Copy then `Delete(src, recurse: true)` for roots copied completely. `CreateFolder` returning without a lasting folder is allowed (store decides; see Task 10).
- [ ] **Step 5: Docs**: docs/plugins.md "Content stores (API 1.2)" section: the interface, registration in a provider's `Start`, what the app then offers.
- [ ] **Step 6: Run** the whole integration suite `pnpm test:int` — Expected: PASS.
- [ ] **Step 7: Commit** `feat(bridge): content stores for Copy-PcItem/Move-PcItem across providers`.

### Task 3: Lister, drives and jobs for content stores

**Files:**
- Modify: `bridge/PwshCommander.Bridge/Lister.cs` (`ListScript`, `DrivesScript`, `Read`, `DirSize`, listing map → `content`), `bridge/PwshCommander.Bridge/init.ps1` (`Start-PcJob`), `src/shared/protocol.ts`
- Test: `src/main/session.int.test.ts` (`describe('content stores')`)

**Interfaces:**
- Consumes: `PcContentStores.TryGet/Names/ModulePaths/Icon`.
- Produces: `Listing.content?: boolean` (true for a registered store provider); `DriveInfo.icon` for store drives; `read`/`dirSize` ops work on store paths.

- [ ] **Step 1: Write the failing tests**:
  - `lists a store folder with content: true` (`list` of `Mem:\in`).
  - `a failing store listing is an error`: fixture path `Mem:\fail` throws in `GetChildItems` → `list` rejects with that message.
  - `drives include store drives` with `provider: 'PcMem'`.
  - `reads the head of a store file` (`read`, `text` equals content, `truncated` false).
  - `dirSize of a store folder` equals the fixture's `FolderSize`.
  - `Start-PcJob Copy from a store to disk`: job completes, file on disk.
- [ ] **Step 2: Run** `-t "content stores"` — Expected: the new ones FAIL.
- [ ] **Step 3: Implement**: `ListScript` throws on `$items.Count -eq 0 -and $gciErr` for `[PwshCommander.Bridge.PcContentStores]::TryGet($r.Provider.Name, [ref]$null)` too, and returns `Content = $true` for them; `DrivesScript` adds `PcContentStores.Names` to the provider list and `icon = [PcContentStores]::Icon(...)`; `Read`: when `Convert-Path` resolves to a store provider, `OpenRead` and read `maxBytes` into `Head(displayPath, stat.Length, …)`; `DirSize`: store → `FolderSize` (null → walk `Children`). `Start-PcJob`: for Copy/Move keep a path as its PSPath when its provider is a store (resolve with `Resolve-Path`/`GetResolvedProviderPathFromPSPath` provider check), and in the thread job `Import-Module` each of `[PcContentStores]::ModulePaths` after the bridge module.
- [ ] **Step 4: Run** `pnpm test:int` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(bridge): list, view, size and jobs for content-store drives`.

### Task 4: Renderer — transferable panels

**Files:**
- Create: `src/renderer/src/lib/transfer.ts`, `src/renderer/src/lib/transfer.test.ts`
- Modify: `src/renderer/src/store/types.ts` (`Panel.content: boolean`), `store/panels.ts` (set from `l.content ?? false` where `pcDrive` is set, lines ~87 and ~229), `store/operations.ts` (`transfer`, `transferDialog`, `remove`), `store/panels.ts` (Space size gate ~431), `store/actions.ts` (Enter/F3 on files ~143-145)

**Interfaces:**
- Produces: `transferable(p: { provider: string; content?: boolean }): boolean` (FileSystem or content); `storeOps(src, dest): 'fs' | 'archive' | 'store' | 'other'` deciding the command family in `transferDialog`.

- [ ] **Step 1: Write failing unit tests** `transfer.test.ts`: `transferable({provider:'FileSystem'})` true; `({provider:'Azure', content:true})` true; `({provider:'Registry'})` false; `storeOps` returns `'store'` for FileSystem↔content and content↔content, `'archive'` when either is `Archive`, `'other'` for Registry.
- [ ] **Step 2: Run** `pnpm exec vitest run src/renderer/src/lib/transfer.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `transfer.ts`; in `transferDialog` pass `transferable` for both sides so `copyCmd`/`moveCmd` get `fileSystem = true` (→ `Copy-PcItem`/`Move-PcItem`) and `onJob` is offered when both are transferable and no archive is involved; `transfer()` no longer blocks content panels; delete in a content panel is permanent (`deleteCmd(…, true, false)` → `Remove-Item -Recurse`) with the permanent wording; Space and F3/Enter-on-file allowed for content panels (`dirSize`/`viewItem`). Paste, drag, pack, find, F4, clipboard stay as they are.
- [ ] **Step 4: Run** `pnpm test`, `pnpm typecheck`, `pnpm lint` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(panels): copy, move, view and size for content-store drives`.

### Task 5: Azure plugin project, build and path model

**Files:**
- Create: `plugins/Azure/PwshCommander.Azure/PwshCommander.Azure.csproj`, `plugin.psd1`, `Azure.ps1` (stub: nothing but a comment), `AzurePath.cs`
- Create: `plugins/Azure/PwshCommander.Azure.Tests/PwshCommander.Azure.Tests.csproj`, `AzurePathTests.cs`
- Modify: `package.json` (`bridge`), `.gitignore` (`resources/plugins/Azure/`, `plugins/**/bin/`, `plugins/**/obj/`), `.github/workflows/ci.yml` and `release.yml` (step `dotnet test plugins/Azure/PwshCommander.Azure.Tests -c Release` after the bridge build)

**Interfaces:**
- csproj: `net8.0`, `Nullable` on, `InternalsVisibleTo` the tests; `PackageReference System.Management.Automation 7.4.22` (PrivateAssets all, ExcludeAssets runtime); `ProjectReference` to the bridge csproj with `Private=false`; `plugin.psd1`, `Azure.ps1`, `Azure.format.ps1xml` and `Auth/token-helper.ps1` (to `token-helper.ps1`) copied to output. Tests: xUnit, exact versions.
- `package.json` `bridge`: append `&& dotnet build plugins/Azure/PwshCommander.Azure/PwshCommander.Azure.csproj -c Release -o resources/plugins/Azure --nologo -v q`; output must contain only the plugin dll, its pdb and the three text files (no bridge dll copy: `Private=false`).
- Produces `AzurePath`:
  - `enum AzureLevel { Root, Tenant, Subscription, Account, Container, Blob }` (Blob = folder or blob below a container)
  - `sealed record AzurePath(string Tenant, string Subscription, string Account, string Container, string BlobPath)`; `static AzurePath Parse(string providerPath)` (separators `\` and `/`, trims them, empty → Root); `AzureLevel Level`; `AzurePath Parent`; `AzurePath Child(string name)`; `string ToProviderPath()` (`\`-joined); `string BlobPrefix` (BlobPath with `/` and a trailing `/` when non-empty).
  - `static class AzureNames`: `string SubscriptionFolder(string displayName, string id, bool duplicate)` → display name, or `"<name> (<id[..8]>)"` when duplicate or the name contains `\ / : * ?`; `bool IsSafe(string)`.

- [ ] **Step 1: Write failing xUnit tests** `AzurePathTests`: `Parse("")` → Root; `Parse(@"contoso.com\Sub A\acct\c1\dir\f.txt")` → Level Blob, `BlobPath == "dir/f.txt"`, `BlobPrefix == "dir/f.txt/"`; `Parse("contoso.com/Sub A")` → Subscription; `Parent` of a container is the account; `SubscriptionFolder("Prod", "1234abcd-…", true) == "Prod (1234abcd)"`; `SubscriptionFolder("a/b", id, false)` adds the id.
- [ ] **Step 2: Run** `dotnet test plugins/Azure/PwshCommander.Azure.Tests` — Expected: FAIL (does not compile).
- [ ] **Step 3: Implement** the projects, `plugin.psd1` (`Name='Azure'`, `Version='1.0.0'`, `ApiVersion='1.2'`, `Modules=@('PwshCommander.Azure.dll')`, `EntryScript='Azure.ps1'`, `Author='zemires'`, `Description='Azure Blob Storage as the Azure: drive (tenants, subscriptions, storage accounts, containers), signed in with Connect-AzAccount or az login.'`), and `AzurePath`.
- [ ] **Step 4: Run** `dotnet test …` and `pnpm bridge` — Expected: tests PASS; `resources/plugins/Azure/PwshCommander.Azure.dll` exists, no `PwshCommander.Bridge.dll` there.
- [ ] **Step 5: Commit** `feat(azure): plugin project, build and path model`.

### Task 6: Token broker, Az helper process, Azure CLI source

**Files:**
- Create: `plugins/Azure/PwshCommander.Azure/Auth/ITokenSource.cs`, `TokenBroker.cs`, `AzHelperSource.cs`, `token-helper.ps1`, `AzCliSource.cs`, `TestTokenSource.cs`, `Endpoints.cs` (under `Rest/`)
- Test: `plugins/Azure/PwshCommander.Azure.Tests/TokenBrokerTests.cs`, `AzHelperProtocolTests.cs`

**Interfaces:**
- `readonly record struct AzureToken(string Value, DateTimeOffset ExpiresOn)`
- `interface ITokenSource { string Name { get; } AzureToken Get(string? tenantId, string resource, CancellationToken ct); }` — throws `TokenUnavailableException(string reason)` when it has no sign-in.
- `sealed class TokenBroker` — `TokenBroker(IReadOnlyList<ITokenSource> sources, TimeProvider clock)`; `static TokenBroker Shared` (sources from `Endpoints`: `TestTokenSource` alone when the test override applies, else `[AzHelperSource, AzCliSource]`); `string GetToken(string? tenantId, string resource, CancellationToken ct)`; `void Invalidate(string? tenantId, string resource)`; event-free; errors as `AzureSignInException(string tenantLabel)` whose message is the Global Constraints sign-in text.
- `sealed class AzHelperSource : ITokenSource, IDisposable` — starts `Process.GetCurrentProcess().MainModule.FileName` with `-NoLogo -NoProfile -NonInteractive -File <dir>\token-helper.ps1 -ParentId <pid>`, `CreateNoWindow`, redirected stdin/stdout; protocol: request line `{"id":n,"tenant":"…"|null,"resource":"…"}`, reply `{"id":n,"token":"…","expiresOn":"<ISO 8601>"}` or `{"id":n,"error":"…","noAz":true|false}`; first line from the helper `{"ready":true,"az":true|false}`; 30 s per request (then kill + restart next time), restart at most once per minute.
- `token-helper.ps1`: imports Az.Accounts (`-ErrorAction Stop`; failure → `ready` with `az:false`), loops `[Console]::In.ReadLine()` until null, runs `Get-AzAccessToken -ResourceUrl $r [-TenantId $t] -ErrorAction Stop`, converts a `SecureString` token with `ConvertFrom-SecureString -AsPlainText`, exits when the parent process is gone (checked each 5 s with a timer reading `Get-Process -Id`).
- `sealed class AzCliSource : ITokenSource` — `az.cmd` from PATH (none → `TokenUnavailableException("Azure CLI not installed")`), args `account get-access-token --resource <r> [--tenant <t>] -o json`, 30 s, parses `accessToken` and `expires_on` (epoch seconds; fall back to `expiresOn` local time).
- `static class Endpoints` — `Uri Arm` (default `https://management.azure.com`, or `PWSHCMD_AZURE_ARM_URL` when loopback), `bool TestMode`, `string? TestToken`.

- [ ] **Step 1: Write failing tests** `TokenBrokerTests` with a fake `ITokenSource` and `FakeTimeProvider` (`Microsoft.Extensions.TimeProvider.Testing`, exact version):
  - `CachesPerTenantAndResource` (2 calls → 1 source call; another tenant → another call).
  - `RefreshesInBackgroundUnder10Minutes` (at 9 min left returns the old token at once, source called once more in the background, next call returns the new token).
  - `BlocksUnder2Minutes` (at 1 min left waits and returns the new token).
  - `InvalidateForcesNewToken`.
  - `FallsBackToSecondSource` and `PrefersTheSourceThatWorkedLast`.
  - `RemembersFailureFor5Seconds` (second call within 5 s throws without asking; after 5 s asks again).
  - `SignInMessageNamesTenant` (message equals the constraint text for `contoso.com`).
  - `BackgroundRefreshFailureDoesNotThrow` (source throws in the background → no unobserved exception, current token still returned).
  - `AzHelperProtocolTests.ParsesReplies`: `ready`, token, error with `noAz` lines map to the right results (the line parser is `internal static AzHelperReply ParseLine(string)`).
- [ ] **Step 2: Run** `dotnet test plugins/Azure/PwshCommander.Azure.Tests` — Expected: FAIL.
- [ ] **Step 3: Implement** the classes above. Background refresh: `Task.Run` with try/catch storing the error; one refresh in flight per key.
- [ ] **Step 4: Manual check** (with a real sign-in): `pwsh -c "Add-Type -Path resources/plugins/Azure/PwshCommander.Azure.dll; [PwshCommander.Azure.Auth.TokenBroker]::Shared.GetToken($null,'https://management.azure.com/',[Threading.CancellationToken]::None).Length"` prints a number; `Get-Process pwsh` shows the helper; `[AppDomain]::CurrentDomain.GetAssemblies().FullName -match 'Azure.Core'` is empty in the calling pwsh.
- [ ] **Step 5: Run** tests — Expected: PASS.
- [ ] **Step 6: Commit** `feat(azure): token broker with Az helper process and Azure CLI`.

### Task 7: REST clients (ARM, Blob)

**Files:**
- Create: `plugins/Azure/PwshCommander.Azure/Rest/AzureHttp.cs`, `AzureError.cs`, `ArmClient.cs`, `BlobClient.cs`, `BlobXml.cs`
- Test: `plugins/Azure/PwshCommander.Azure.Tests/BlobXmlTests.cs`, `ArmClientTests.cs`, `BlobClientTests.cs`, `AzureHttpTests.cs` (fake `HttpMessageHandler`)

**Interfaces:**
- `sealed class AzureHttp` — `AzureHttp(HttpMessageHandler handler, TokenBroker tokens)`; `static AzureHttp Shared`; `HttpResponseMessage Send(Func<HttpRequestMessage> make, string? tenantId, string resource, CancellationToken ct, HttpCompletionOption opt = ResponseContentRead)`: adds `Authorization: Bearer`, `x-ms-version: 2025-01-05` for storage, 30 s via linked CTS, on 401 `Invalidate` + one retry, non-success → `AzureRequestException`.
- `sealed class AzureRequestException : Exception` — `int Status`, `string? Code`; message `"<Azure code or status>: <Azure message>"` plus the role hint for 403 `AuthorizationPermissionMismatch`; `static string WithoutQuery(Uri)` used for any URL in a message.
- `sealed record TenantInfo(string Id, string DefaultDomain, string DisplayName)`, `SubscriptionInfo(string Id, string DisplayName, string State, string TenantId)`, `AccountInfo(string Name, string Id, Uri BlobEndpoint, string Location, string Sku, string Kind, bool HnsEnabled)`.
- `sealed class ArmClient` — `IReadOnlyList<TenantInfo> Tenants(ct)`; `IReadOnlyList<SubscriptionInfo> Subscriptions(string tenantId, ct)`; `IReadOnlyList<AccountInfo> Accounts(string tenantId, string subscriptionId, ct)` (follows `nextLink`; api-versions `2022-12-01` / `2023-05-01`).
- `sealed record ContainerInfo(string Name, DateTime LastModifiedUtc, string? PublicAccess, string? LeaseState)`; `BlobInfo(string Name, long Length, DateTime LastModifiedUtc, string? ContentType, string? AccessTier, string BlobType, string ETag, bool IsDirectoryMarker)`; `BlobPage(IReadOnlyList<string> Prefixes, IReadOnlyList<BlobInfo> Blobs, string? NextMarker)`.
- `static class BlobXml` — `ContainerPage ParseContainers(Stream)`, `BlobPage ParseBlobs(Stream)` (XmlReader; `IsDirectoryMarker` from metadata `hdi_isfolder=true`).
- `sealed class BlobClient` — per call takes `(AccountInfo acct, string tenantId)`: `ListContainers`, `ListBlobs(container, prefix, delimiter "/", marker, include=metadata)` (all pages via an iterator `IEnumerable<BlobPage>`), `GetProperties(container, blob) → BlobInfo?` (404 → null), `OpenRange(container, blob, long offset, long count) → Stream`, `PutBlob(container, blob, Stream, long length, string contentType, IDictionary<string,string>? metadata)`, `PutBlock(container, blob, string blockId, Stream, int length)`, `PutBlockList(container, blob, IReadOnlyList<string> ids, string contentType)`, `DeleteBlob`, `CreateContainer`, `DeleteContainer`, `CopyFromUrl(container, blob, Uri source, string? sourceTenant)` (Put Blob From URL with `x-ms-copy-source-authorization: Bearer …`), `static Uri BlobUrl(AccountInfo, container, blob)` (each segment `Uri.EscapeDataString`, `/` kept between segments).

- [ ] **Step 1: Write failing tests**:
  - `BlobXmlTests`: `ParsesPrefixesBlobsAndMarker` (sample List Blobs XML with 2 prefixes, 2 blobs, `NextMarker`), `FoldsDirectoryMarker` (blob with `hdi_isfolder=true` → `IsDirectoryMarker`), `ParsesContainers`.
  - `ArmClientTests`: `FollowsNextLink` (two pages → 3 accounts), `ReadsBlobEndpointFromPrimaryEndpoints` (endpoint `http://127.0.0.1:9/acct/` kept as is).
  - `AzureHttpTests`: `RetriesOnceAfter401` (401 then 200 → one `Invalidate`, success), `SecondFailureIsError`, `ForbiddenMismatchNamesRole` (message contains `Storage Blob Data Reader (or Contributor)`), `MessagesHaveNoQuery` (a URL with `?sig=x` → message has no `sig`).
  - `BlobClientTests`: `BlobUrl_EncodesEachSegment` (`a b#%+.txt` in `d/` → `…/c/d/a%20b%23%25%2B.txt`), `ListBlobsFollowsMarkers`, `GetPropertiesNotFoundIsNull`.
- [ ] **Step 2: Run** `dotnet test …` — Expected: FAIL.
- [ ] **Step 3: Implement** the clients (endpoint base from `Endpoints.Arm`; blob endpoints from ARM, `https` required unless `Endpoints.TestMode` and loopback).
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(azure): ARM and Blob REST clients`.

### Task 8: Provider — navigation, items, caching, fake server

**Files:**
- Create: `plugins/Azure/PwshCommander.Azure/AzureItem.cs`, `AzureCatalog.cs`, `AzureProvider.cs`, `Azure.format.ps1xml`
- Create: `src/main/fixtures/fakeAzure.ts`
- Test: `plugins/Azure/PwshCommander.Azure.Tests/AzureCatalogTests.cs`; `src/main/session.int.test.ts` (`describe('azure')`)

**Interfaces:**
- `sealed class AzureItem` (PSTypeName `PwshCommander.Azure.Item`): properties listed in spec §3 "Items" (`Name`, `PSIsContainer`, `Kind`, `Length`, `LastWriteTime` (local), …).
- `sealed class AzureCatalog` — `static AzureCatalog Shared`; `IReadOnlyList<AzureItem> List(AzurePath p, CancellationToken ct)` (always remote; refreshes the lookups and the 5 s parent cache); `AzureItem? Find(AzurePath p, CancellationToken ct)` (from a parent listing ≤ 5 s old, else `GetProperties`/one listing); `(TenantInfo, SubscriptionInfo, AccountInfo) Resolve(AzurePath p, ct)`; `void Forget(AzurePath parent)`; virtual folders: `void AddVirtualFolder(AzurePath)`, merged into `List` until a blob exists below it.
- Tenant folder name = `DefaultDomain`; subscription folder = `AzureNames.SubscriptionFolder(...)`.
- `[CmdletProvider("Azure", ProviderCapabilities.ShouldProcess)] public sealed class AzureProvider : NavigationCmdletProvider, IContentCmdletProvider` — this task: `InitializeDefaultDrives` (`Azure:`, root `''`, description `Azure Blob Storage`), `IsValidPath`, `ItemExists`, `IsItemContainer`, `HasChildItems`, `GetItem`, `GetChildItems`, `GetChildNames`, `MakePath`/`GetParentPath`/`GetChildName` normalized to `\`, `StopProcessing` cancels a CTS used by every call, exceptions written as `ErrorRecord` (`AzureSignInException` → `ErrorCategory.AuthenticationError`, `AzureRequestException` 403 → `PermissionDenied`, 404 → `ObjectNotFound`).
- `fakeAzure.ts`: `startFakeAzure(): Promise<{ url: string; state: FakeState; close(): Promise<void> }>` — node `http` on 127.0.0.1:0; ARM `/tenants`, `/subscriptions`, `/subscriptions/{id}/providers/Microsoft.Storage/storageAccounts` (account `acct` with `primaryEndpoints.blob = <url>/blob/acct/`, one HNS account `hns`); Blob: List Containers, List Blobs (prefix, delimiter, `maxresults`, marker, `include=metadata`), Get/Head (Range), Put Blob, Put Block/List, Delete, container create/delete, Put Blob From URL; `state.failNext(status, code)` and `state.unauthorizedOnce()`; checks `Authorization: Bearer test-token`.
- Session started with env `PWSHCMD_AZURE_ARM_URL=<url>/arm`, `PWSHCMD_AZURE_TEST_TOKEN=test-token`.

- [ ] **Step 1: Write failing tests**:
  - `AzureCatalogTests` (fake handler): `DuplicateSubscriptionNamesGetIdPrefix`, `FindUsesFreshParentListing` (second `Find` within 5 s → no request), `FindAfter5SecondsAsksAgain`, `VirtualFolderMergedUntilBlobExists`, `HnsDirectoryMarkerIsAFolder` (marker blob + prefix → one folder item, no 0-byte file).
  - `describe('azure')`: `lists every level` (`Azure:\` → `contoso.com`; … → container `c1` → `dir` folder and `f.txt` with Length/LastWriteTime), `cd and gci in the terminal` (`cd Azure:\contoso.com\Sub A\acct\c1; (gci).Name`), `lists and gets an item with wildcard characters` (`a[1].txt`: listed; `Get-Item -LiteralPath …` works), `shows a blob and a folder of the same name` (`a` blob and `a/x` → one file `a` and one folder `a`), `pages large folders` (fake `maxresults=2`, 5 blobs → all 5), `explains a missing data role` (fake 403 `AuthorizationPermissionMismatch` → `list` error contains `Storage Blob Data Reader`), `the Azure drive is in the drive list`.
- [ ] **Step 2: Run** `dotnet test …` and `pnpm exec vitest run --config vitest.int.config.ts -t azure` — Expected: FAIL.
- [ ] **Step 3: Implement** catalog, items, provider navigation and `Azure.format.ps1xml` (a table view per `Kind` via `EntrySelectedBy`-free single view: Name, Kind, Length, LastWriteTime, and `Location`/`Sku`, `AccessTier`, `ContentType` where present); `Azure.ps1` gains `Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'Azure.format.ps1xml')`.
- [ ] **Step 4: Run** both — Expected: PASS.
- [ ] **Step 5: Commit** `feat(azure): Azure: provider navigation and listings`.

### Task 9: AzureStore — content, writes, deletes, copies

**Files:**
- Create: `plugins/Azure/PwshCommander.Azure/AzureStore.cs`
- Modify: `AzureProvider.cs` (`Start` registers the store; `NewItem`, `RemoveItem`, `RenameItem`, `CopyItem`, `MoveItem`, `GetContentReader`), `src/main/fixtures/fakeAzure.ts`
- Test: `plugins/Azure/PwshCommander.Azure.Tests/AzureStoreTests.cs`; `src/main/session.int.test.ts` (`describe('azure')`)

**Interfaces:**
- Consumes: `IPcContentStore`, `PcContentStores.Register("Azure", AzureStore.Shared, <module path>, "cloud")`, `AzureCatalog`, `BlobClient`.
- `sealed class AzureStore : IPcContentStore` — all members of the interface, on `AzurePath`s:
  - `Stat`/`Children` via the catalog (levels above Container: folders, read-only).
  - `OpenRead` → a read-only `Stream` that fetches 8 MiB `Range`s lazily, each retried once on `IOException`/`HttpRequestException`.
  - `Write`: ≤ 8 MiB → `PutBlob`; else `PutBlock` ids `Convert.ToBase64String(BitConverter.GetBytes(i))` padded to equal length, `PutBlockList` only after the last block (cancellation before → nothing committed); content type from a small extension map, default `application/octet-stream`; `lastWriteUtc` ignored (spec call); `Forget(parent)`.
  - `CreateFolder`: Account level → `CreateContainer`; below a container on an HNS account → zero-length blob with metadata `hdi_isfolder=true`; on a flat account → `AddVirtualFolder` only. The store transfer (Task 2's `StoreTransfer`) checks, after a copy, each folder it created: when `Stat(folder)` is null it writes one warning per command, `empty folders are not kept by Blob Storage: <path>`, and Move leaves that source folder on disk. No interface change.
  - `Delete`: blob → `DeleteBlob`; folder with `recurse` → list flat (no delimiter) under the prefix, delete blobs deepest name first, then HNS directory markers bottom-up; container → `DeleteContainer`; levels above → `NotSupportedException("Tenants, subscriptions and storage accounts cannot be deleted here")`.
  - `TryCopyWithin`: same account → `CopyFromUrl` per blob (folders: per blob under the prefix); other accounts → false.
  - `FolderSize`: flat listing under the prefix, sum of `Length`; container same; above → null.
- Provider: `NewItem(path, "Directory", null)` → `CreateFolder`; `RemoveItem(path, recurse)` → `Delete` (`ShouldProcess`); `RenameItem` → copy within + delete; `CopyItem`/`MoveItem` within `Azure:` → `TryCopyWithin` else stream; `GetContentReader` over `OpenRead`.

- [ ] **Step 1: Write failing tests**:
  - `AzureStoreTests` (fake handler): `SmallFileIsOnePutBlob`, `LargeFileIsBlocksThenList` (20 MiB → 3 blocks, 1 list, ids equal length), `stopped upload keeps the existing blob` (cancel after block 2 → no PutBlockList), `upload survives a 401 between blocks` (401 on block 2 → refresh, all blocks, success), `ReadStreamsRanges` (20 MiB read → 3 range requests), `DeleteFolderDeepestFirst` (HNS: `d/e/f.txt`, `d/e`, `d` markers deleted in that order), `FolderSizeSumsFlatListing`.
  - `describe('azure')`: `copies a folder from disk into a container and back` (content equal), `copies as a job` (`Start-PcJob Copy` disk → Azure completes), `asks before overwriting a blob` (overwrite event; Skip keeps the blob), `moves a file from disk into Azure` (gone on disk), `deletes a folder`, `F7 makes a virtual folder that a copy then fills`, `F7 on an HNS account makes a directory`, `empty folder copied into a flat account warns`, `renames a blob`, `reads the head of a blob (F3)`, `folder size`, `round-trips odd names` (`a b#%+.txt`, `ü.txt`).
- [ ] **Step 2: Run** `dotnet test …` and `-t azure` — Expected: FAIL.
- [ ] **Step 3: Implement** `AzureStore`, provider operations, and the empty-folder warning in `StoreTransfer` (Task 2 file).
- [ ] **Step 4: Run** `dotnet test …`, `pnpm test:int` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(azure): copy, move, delete, folders and viewing on Azure:`.

### Task 10: Entry script, docs, end-to-end checks

**Files:**
- Modify: `plugins/Azure/PwshCommander.Azure/Azure.ps1`, `docs/plugins.md` (a short "Shipped: Azure" note and the API 1.2 references), `README.md` (feature line: Azure Blob Storage drive and its sign-in), `CLAUDE.md` (Plugins section: the Azure plugin, content stores, `Modules`, token helper, test env vars), `resources/plugins/README.md` (source lives in `plugins/Azure`, built by `pnpm bridge`)
- Test: `src/main/session.int.test.ts` (`describe('azure')`), existing `Test-PcPlugin` test over `resources/plugins`

**Interfaces:**
- `Azure.ps1`:
  - `Add-PcCommand azure-signin { … } -Title 'Sign in to Azure…'`: takes the tenant from `$cur`'s path or the panel path under `Azure:\<tenant>`, types `Connect-AzAccount -Tenant <t>` when `Get-Module -ListAvailable Az.Accounts`, else `az login --tenant <t>` (no tenant → without `-Tenant`).
  - `Add-PcMenuItem 'Copy URL' { Set-Clipboard (@($sel | % Url) -join "`r`n") } -Provider Azure -File` (blob and container items carry `Url` without a query).
  - `Add-PcMenuItem 'Sign in to Azure…' azure-signin -Provider Azure`.
  - `Add-PcHotlistItem 'Azure' 'Azure:\' -Icon cloud`.

- [ ] **Step 1: Write failing tests** in `describe('azure')`: `Test-PcPlugin passes for Azure` (`Status -eq 'ok'`, `Providers -contains 'Azure'`, `Commands -contains 'azure-signin'`), `Copy URL has no query` (menu command with `$sel` of a blob → clipboard text equals `<fake>/blob/acct/c1/f.txt`), `no sign-in shows the sign-in message` (session with `PWSHCMD_AZURE_ARM_URL` set but no test token and PATH without `az` and no Az.Accounts → `list Azure:\` error text equals the constraint message for tenant `home`).
- [ ] **Step 2: Run** `-t azure` — Expected: FAIL.
- [ ] **Step 3: Implement** `Azure.ps1` and the docs.
- [ ] **Step 4: Run** the full suites: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `dotnet test plugins/Azure/PwshCommander.Azure.Tests`, `pnpm test:int`, `pnpm notices` unit test (no new npm dependency expected) — Expected: all PASS.
- [ ] **Step 5: Manual check against real Azure** (back up `%APPDATA%\pwshCommander\config.json` first): `pnpm dev`; with `Connect-AzAccount` only: `Azure:\` lists tenants, a guest tenant lists subscriptions; copy a 200 MB file up and down as a job; with Az signed out and `az login` only: same listing; signed out of both: the root shows the sign-in message; `Import-Module Az.Accounts` in the terminal after browsing works and `[AppDomain]::CurrentDomain.GetAssemblies()` showed no `Azure.Core` before it.
- [ ] **Step 6: Commit** `feat(azure): sign-in command, menu, hotlist and docs`.
