# SFTP Plugin Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A shipped plugin with a browsable, read-only `SFTP:` drive (#245).

**Architecture:** A compiled provider modelled on `plugins/S3`: provider → catalog → connection pool → `ISftpLink`, whose
only real implementation wraps SSH.NET. Configuration, known_hosts, agent and key files are separate, network-free units.

**Tech Stack:** C# net8.0-windows, SSH.NET 2026.0.1, xunit; TypeScript, vitest, `ssh2` 2.0.0 (test server).

**Spec:** `docs/design/specs/2026-12-21-sftp-plugin-design.md`

## Global Constraints

- Never write `~/.ssh/config`. Append to `known_hosts` only after the user said Yes.
- Every SSH.NET client is created in `Connector`, with the host-key handler attached.
- Nothing prompts outside `Connect-SftpHost`. No secret in an error, item, log or command line.
- Exact dependency versions; SPDX header in every source file (`pnpm headers`).

## Review Focus

- A wrong saved password: sent once, not on every listing (integration: "sends a refused password only once").
- A link that points to its own parent: folder size ends (unit: `FolderSize_does_not_follow_links`).
- A changed host key: refused, also by `Connect-SftpHost` (integration: "refuses a changed host key").
- A host with a second key type: the known type is asked for (unit: `KnownTypes`; integration server has two keys).
- An unreachable host: one error, not one timeout per provider call (unit: `Failure_is_remembered`).

## Tasks

### Task 1: Project, paths and hosts

**Files:** `plugins/Sftp/PwshCommander.Sftp/{PwshCommander.Sftp.csproj,SftpPath.cs}`, `Config/{SshConfig,HostSpec,SftpHosts}.cs`,
tests `PathTests.cs`, `SshConfigTests.cs`, `HostsTests.cs`.

**Produces:** `SftpPath.Parse(string)`, `.Host`, `.Remote`, `.IsRoot`, `.IsHost`, `.Child(name)`, `.Parent`, `.ToProviderPath()`;
`HostSpec.TryParse(string, out HostSpec)`, `.Folder`; `SshConfig.Load(file, sshDir)`, `.Hosts`, `.Lookup(alias, user?)`;
`SftpHosts.List()`, `.Find(folder)`, `.Add(text)`, `.Remove(folder)`; `SftpHost` (resolved settings).

- [ ] Failing tests for the config rules, `#`/`:` ports, `..`, leading `-`; then implement; `dotnet test` green; commit.

### Task 2: Host keys, agent, key files

**Files:** `Ssh/{SshWire,KnownHosts,SshAgent,KeyFile}.cs`, tests `KnownHostsTests.cs`, `AgentTests.cs`, `KeyFileTests.cs`.

**Produces:** `KnownHosts.Check(host, port, blob)` → `HostKeyCheck(Status, File, Line)`, `.KnownTypes(host, port)`,
`.Append(host, port, blob, hash)`; `SshAgent.List()`, `.Sign(blob, data, flags)`; `KeyFile.Inspect(path)`.

- [ ] Failing tests (hashed, `[host]:port`, revoked, changed; agent framing, failure reply, oversized reply); implement; commit.

### Task 3: Connector and pool

**Files:** `Ssh/{Connector,SftpConnections,SshNetLink,Secrets}.cs`, `ISftpLink.cs`, tests `ConnectionsTests.cs`.

**Produces:** `Connector.Connect(SftpHost, ISignInPrompts?, ct)` → `ISftpLink`; `SftpConnections.Use<T>(host, call, ct)`,
`.OpenRead(host, path, ct)`, `.SignIn(host, prompts, ct)`.

- [ ] Failing pool tests (shared connect, reconnect once, remembered failure, idle close, open stream keeps it); implement; commit.

### Task 4: Catalog, provider, store, cmdlet, entry script

**Files:** `Sftp{Catalog,Item,Provider,Store}.cs`, `ConnectSftpHostCommand.cs`, `Sftp.ps1`, `Sftp.format.ps1xml`, `plugin.psd1`,
tests `CatalogTests.cs`; `tests/fixtures/fakeSftp.ts`, `tests/int/sftp.int.test.ts`.

- [ ] Failing catalog tests, then implement. Integration: list, cd, read, ranges, key, agent, passphrase, password, keyboard-interactive,
  host-key question, changed key, jump host, dropped connection; `pnpm test:int` green; commit.

### Task 5: Packaging and docs

**Files:** `package.json`, `scripts/{notices.ts,check-package.ps1}`, `.gitignore`, `.github/{dependabot.yml,workflows/ci.yml,workflows/release.yml}`,
`About.tsx`, `resources/THIRD_PARTY_NOTICES.txt`, `tests/notices.test.ts`, `README.md`, `CLAUDE.md`, `docs/plugins.md`,
`docs/architecture/shipped-plugins.md`.

- [ ] Notices and SBOM name all four assemblies; every check in CLAUDE.md passes; commit.
