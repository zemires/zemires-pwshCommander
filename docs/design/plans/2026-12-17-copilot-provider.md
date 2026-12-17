# GitHub Copilot provider (Copilot SDK) Implementation Plan

> **For agentic workers:** steps use checkbox (`- [ ]`) syntax for tracking. Work task by task; each task ends green
> (`pnpm typecheck`, `pnpm lint`, `pnpm test`, `cargo test` and `cargo clippy … -D warnings` where Rust changed).

**Issue:** #125, Agent: GitHub Copilot provider through the Copilot SDK. It replaces GitHub Models (retired by GitHub on
30 July 2026, removed from the app).

**Spec:** `docs/design/specs/2026-12-13-agent-design.md` (Phase 5 note: Copilot is #125). This plan adds a section
"Phase 6: GitHub Copilot" there when the spike is done.

**Goal:** a provider kind `copilot` ("GitHub Copilot") in Settings → Agent: sign in with GitHub, Test lists the user's
Copilot models, a model is picked. Chats stream, use only our tools (`AGENT_TOOLS`) with the same approval cards, and
Stop cancels. Prompts count against the user's Copilot allowance.

**Out of scope:** the Electron build (removed; the Tauri build is the only one), BYOK through the SDK (our other
providers already cover it), Copilot's own first-party tools (shell, file edit, web fetch).

---

## Constraints from the current design

1. **The loop runs in the page.** `AgentChat` (`agent/loop.ts`) calls `ChatProvider.stream` once per step and routes
   every tool call through the store (`runAgentTool`, `runChange` with its card). Nothing else may run a tool.
2. **Rust owns secrets and HTTP.** The page never holds a token: `secrets.rs` keeps it, `agent_http` puts it into a
   request only for the provider's own origin. A Copilot token must follow the same rule, so the SDK runs in Rust (or
   in a child process Rust starts), never in WebView2.
3. **Guarded IPC.** Every new command is declared in `src-tauri/build.rs`, allowed in `capabilities/main.json` and its
   arguments checked in Rust (`agent/mod.rs` bounds text).
4. **Notices and SBOM.** Whatever ships (crate, runtime binary, npm package) goes through `pnpm notices` and the SBOM
   (`scripts/notices.ts`, `sbomInput`), and into About's `NOTICES`.

## Task 0: Spike (about a day; decides Task 3's shape)

Answer the issue's open questions in a short note appended to this plan:

- [ ] **Plain model call or runtime?** Can the SDK (Rust crate, or the Node runtime as a child over stdio) be driven as
  "send these messages and tool specs, stream one reply with tool calls back", with its built-in tools off and no
  agent loop of its own? Check: a session option to disable first-party tools; registering external tools whose
  handler only *reports* the call; whether a turn can end on a tool call so our loop answers it next step.
  - **A (preferred), plain calls:** `ChatProvider.stream` maps 1:1. Rust keeps no conversation; each step sends the
    full history (as our other providers do).
  - **B, runtime-driven:** the SDK keeps the session and calls our tools through a permission/tool handler. Rust then
    forwards each call to the page as a `{t:'tool'}` event and waits for `agentToolResult`, and `AgentChat` gets a
    second mode where the provider owns the loop (steps and `maxSteps` reported by the SDK). Bigger change; take it only
    if A is impossible.
- [ ] **Sign-in.** Does the SDK accept a `ghu_` token from a GitHub App user (device flow, no client secret)? Which
  account permission does Copilot need? Fallback: the user's `copilot` CLI login (`useLoggedInUser`), which needs no
  token of ours at all.
- [ ] **Plans and policies.** Try Free, Pro and a Business seat; record what a user without entitlement or with an
  organization policy blocking third-party apps gets back (status, message), for the error text.
- [ ] **Packaging.** Size added to the installer, its licence (and the runtime's), crash isolation: if the runtime is
  in-process and can abort the app, run it as a child process.
- [ ] Record the decision (A/B, sign-in path, process model) here and in the spec.

### Spike findings, part 1: the documentation (2026-12-17)

Read from the SDK's README, `rust/README.md`, `docs/features/{agent-loop,changing-tools,session-limits,usage-and-billing}.md`,
`docs/auth/authenticate.md` and `docs/v2-breaking-changes.md` (SDK v2; crate `copilot-sdk` 2.0.15, MIT, previews
published almost daily). Items marked *to confirm* need the hands-on part.

1. **A is not possible; B fits well.** There is no "one model call" API: `session.send(prompt)` starts the runtime's
   own tool-use loop, which runs until `session.idle` and keeps the conversation itself (`docs/features/agent-loop.md`).
   A session cannot be fed an arbitrary message history with earlier tool calls. "Utility models" (a session with
   `availableTools: []`) and "decision models" (yes/no, pick-one) are one-shot helpers, not chat. But B needs no
   callback plumbing of our own:
   - **Tools declared without a handler** "are declaration-only and must be resolved via pending tool-call RPCs". So
     Rust declares `AGENT_TOOLS` (name, description, JSON schema) without handlers, forwards each pending call to the
     page as `{t:'tool'}`, and resolves it with the text `agentToolResult` brings. The approval card works unchanged.
     The page decides when a call ends, so a card can wait as long as the user takes (*to confirm*: a timeout on
     pending calls).
   - **Only our tools.** `ClientMode::Empty` "disables ambient tools and optional CLI behavior by default" (no shell or
     file tools, no skills, memory or cross-session store unless enabled). `tools.availableTools` is an allowlist on
     top (`[]` = none), and `agents.includedBuiltinAgents: []` disables built-in subagents. `permissions.onRequest`
     must be set (omitting it leaves requests pending): deny everything, since our tools need no runtime permission.
   - **Our system prompt.** `systemMessage: { mode: "replace", content }` replaces the runtime's prompt with
     `buildSystemPrompt`'s text.
   - **Our limits.** `execution.maxToolTurns` caps model turns per send (the runtime emits `session.error` with
     `max_tool_turns`), matching `agent.maxSteps`; `inference.allowMultipleToolCalls: false` asks for one call at a
     time, as `AgentChat` does now (only a hint; Rust must still queue calls and send them to the page one by one).
   - **Streaming and usage.** `events.streaming: true` gives message deltas; `assistant.usage` per call; abort the turn
     for Stop.
   - **Consequence for `AgentChat`:** the conversation lives in the runtime session. The page keeps the transcript for
     display only; New and `/clear` start a new session; trimming is the runtime's compaction (`state.infiniteSessions`,
     on by default: keep it, or turn it off and let the user start anew, as now). The turn's context text (selection,
     panels) goes with each `send` as part of the prompt, since the system message is fixed per session.
2. **Sign-in: three paths, no client secret needed.**
   - The runtime's own sign-in: `client.rpc.account.authenticate.begin()` / `advance()` signs a user in (GitHub's
     device flow, Copilot CLI's own app) and saves the account in the system keychain (Windows Credential Manager),
     shared with the `copilot` CLI. Plus `account.list`, `account.logout`, `account.getQuota`. This needs no zemires
     GitHub App at all; the token never leaves Rust's process. *To confirm:* the flow's steps (user code, verification
     URL) and that it works from an embedding app.
   - A token from our own GitHub App's device flow (`gho_`/`ghu_`, passed as `github.token` with
     `useLoggedInUser: false`, or a `GitHubTokenProvider` that must return a token with more than 1 h left). Needs the
     zemires GitHub App and Phase 5's removed code; only worth it if the runtime's sign-in cannot be embedded.
   - The `copilot` CLI's existing login (`useLoggedInUser`, the default), also found through `GH_TOKEN`/`GITHUB_TOKEN`.
     Turn ambient discovery off (`useLoggedInUser: false`) unless the user chose it, so an environment token is never
     used by surprise.
3. **Plans and policies.** A Copilot subscription is required (Free works, with its allowance); every prompt counts
   against it. `account.getQuota` and `session.quota` report the allowance, so Settings can show it. *To confirm*
   hands-on: the error text when not entitled, over the allowance, or blocked by an organization policy.
4. **Packaging.**
   - Default features (`bundled-in-process`) embed the full Copilot CLI (a Node SEA) **and** the runtime bundle
     (`copilot-runtime`, `runtime.node`, assets), and load the native runtime library into our process: "neither crash
     isolation nor a sandbox". Choose `bundled-cli` with `RuntimeConnection::SpawnedStdio` instead: the runtime runs
     as a child process (crash isolation; ended when the app ends), and nothing loads into the app. *To confirm:* the
     size it adds to the installer, and whether the runtime pair can ship as `bundle.resources` (signed by
     `tauri-sign.ps1`, `CliProgram::Path`) instead of being extracted at run time to a per-user cache.
   - The `runtime` feature pulls in `openssl`/`openssl-sys` and `native-tls`, `rustls`, `reqwest`, `tokio-tungstenite`.
     *To confirm:* it builds on windows-latest without a system OpenSSL (vendored or SChannel), and what `pnpm notices`
     and the SBOM add.
   - The runtime sends its own telemetry; `observability.disable_client_telemetry` and
     `SessionGitHubOptions::with_telemetry_enabled(false)` turn it off. Decide (privacy): off by default.
   - The crate changes fast (v2, 90 versions since April 2026): pin an exact version, as the repository does.

**Decision so far:** B, through declaration-only tools, in `ClientMode::Empty` with an empty built-in allowlist, the
runtime as a child process (`SpawnedStdio`; how it is delivered: see "Decision after the spike"), sign-in through the runtime's own account API. Task 3's
"A" branch is dropped once part 2 confirms it.

### Spike findings, part 2: hands-on (2026-12-17)

A throw-away Node script (`@microsoft/copilot-sdk` 2.0.15, runtime 1.0.128, protocol 4; the same runtime the crate
drives) in a scratch folder, runtime as a child process (`RuntimeConnection.forSpawnedStdio`, own `baseDirectory`),
signed in with the `gh` CLI's OAuth token (`gho_`, passed as `github.token`, `useLoggedInUser: false`) of an account on
**Copilot Free** (200 chat requests a month, no premium requests). Six model calls in all.

- [x] **Token.** The `gh` token is accepted: `getAuthStatus` → authenticated, `authType: token`; `account.getQuota`
  returns the plan's snapshots (chat 200, completions 2000, premium 0, reset date). So any GitHub OAuth/App user token
  works; no zemires app is required for that path either.
- [x] **Models.** On Copilot Free, `listModels()` and `rpc.models.list({})` return **no models**; only `auto`
  routing is offered (`models.list().auto`: tier "Standard" enabled, the higher tiers disabled). A named model fails at
  the first send: `session.error` `errorType: "query"`, "Execution failed: Model "gpt-5-mini" is not available.".
  With `model: "auto"` the runtime picked "MAI Code 2 Flash" (`assistant.usage.modelDisplayName`). So the model
  picker must offer **Auto** (and its tiers from `models.list().auto.tiers`, enabled ones only) besides the listed
  models, and show the routed model name from the usage event. Paid plans list models (*not tried*: no paid account
  at hand).
- [x] **Only our tools, in Empty mode.** Asked to name its tools, the model listed only `list_dir` (with
  `availableTools: ['list_dir']`). Note: the session still loads the runtime's MCP servers (`session.mcp_servers_loaded`
  events), so `availableTools` is required, not optional (the SDK also enforces it in Empty mode).
- [x] **Our tools need permission too.** A custom tool goes through `permissions.onRequest` (`kind: "custom-tool"`),
  so a deny-all handler blocks our own tools (the model then says "permission was denied"). Declare our tools with
  `skipPermission: true` and keep the handler denying everything else.
- [x] **Declaration-only tool calls wait.** `external_tool.requested` carries `requestId`, `toolCallId`, `toolName`,
  `arguments`, `hasHandler: false`; it was answered after **90 s** with `session.rpc.tools.handlePendingToolCall({
  requestId, result })` → `success: true`, and the model used the result. A card can wait for the user (longer waits
  *not tried*; `listPendingRequests` recovers calls after a reconnect).
- [x] **Streaming and usage.** `assistant.message_delta` events (20–25 per short reply), `assistant.usage` per model
  call with tokens, routed model, `copilotUsage.totalNanoAiu` and fresh quota snapshots (so the pane can show what is
  left without a separate call). First token after about 1.4–1.9 s.
- [x] **Stop.** `session.abort()` returned in 5 ms, an `abort` event (`reason: user_initiated`) followed, and the same
  session answered the next prompt normally. Stop maps 1:1.
- [x] **Runtime sign-in.** `account.authenticate.begin({ kind: 'gitHub', method: 'device-code' })` → `flowId`; the
  first `advance` returns at once with `{ kind: 'device-code', userCode, verificationUri:
  'https://github.com/login/device', expiresIn: 899, interval: 5 }`; the next `advance` polls until the user has
  authorized. That is exactly the UI Phase 5 had (code, "Open GitHub", waiting). Not completed in the spike (nothing
  was authorized or stored), so the stored result (keychain entry, `account.list`) is *to confirm* when it is built.
- [x] **State on disk.** Each session writes `session-state/<id>/events.jsonl` (the transcript), `workspace.yaml`,
  `checkpoints/` under `baseDirectory`. The app must set its own `baseDirectory` (e.g.
  `%LOCALAPPDATA%\pwshCommander\copilot`), not share `~/.copilot`, and delete a session's folder on New, `/clear` and
  exit, since the transcript holds paths and file contents from tool results.
- [x] **Size.** The Windows x64 runtime package is **218 MB** unpacked, of which `runtime.node` is 176 MB
  (`prebuilds/win32-x64`: `copilot-runtime.exe` 0.8 MB, `copilot-launcher.exe` 0.5 MB, `MicrosoftAuthClientCore.dll`
  6 MB, plus ripgrep, tgrep, plugins, schemas). Shipping it would multiply the installer's size. See the decision below.
- [ ] **Not tried:** the Rust crate's Windows build (OpenSSL), a paid plan's model list, the "not entitled" and
  "allowance used up" errors, an organization policy block.

### Decision after the spike

- **Approach B** through declaration-only tools: Empty mode, `availableTools` = `AGENT_TOOLS` names, tools declared
  with `skipPermission: true` and no handler, a permission handler that denies everything else, `systemMessage`
  replace, `events.streaming`, `execution.maxToolTurns` = `agent.maxSteps`, `inference.allowMultipleToolCalls: false`,
  `github.telemetryEnabled: false`. The A branch of Task 3 is dropped.
- **Sign-in** through the runtime's device-code flow (no zemires GitHub App, no Phase 5 code). Task 2 shrinks to the
  UI and the Rust side of `begin`/`advance`/`logout`/`getQuota`; the `#copilot-login` secret is not needed if the
  runtime's account store holds the credential (*to confirm*).
- **Runtime as a child process**, never in process.
- **The runtime is downloaded on demand** (owner's decision, 2026-12-17), not bundled: the installer stays as it is,
  and only users who add a Copilot provider fetch it (Task 2b). Bundling (installer +118 MB compressed) and using an
  installed `copilot` CLI's runtime (protocol must match) were the alternatives.

## Task 1: Provider kind and config

- [ ] `src/shared/agent.ts`: `ProviderKind` gains `copilot`; `PROVIDER_DEFAULTS.copilot = { name: 'GitHub Copilot',
  baseUrl: '', needsKey: true }` (the "key" is the sign-in token). `parseProvider` accepts it; unit tests in
  `src/shared/agent.test.ts` (or the existing agent tests).
- [ ] `lib/providerIcons.ts`: add `copilot` with Simple Icons' GitHub Copilot path (CC0, already fetched for the icon
  work; see "Provider icons" in CLAUDE.md "Agent"). The `Record<ProviderKind, …>` type makes this a compile error until
  done.
- [ ] `SettingsAgent.tsx`: a Copilot provider shows no base URL field, no key field; instead the sign-in block (Task 2).

## Task 2: Sign-in (device flow, back from the removed Phase 5)

- [ ] `src-tauri/src/agent/github.rs` (new; Phase 5's removed code is the model): `agent_github_sign_in(provider_id)`
  requests a device code from github.com with the zemires GitHub App's public client ID (Device Flow on, the
  permission the spike found, no client secret), copies the user code to the clipboard, returns `{userCode,
  verificationUri}`; polls (`interval`, `slow_down` +5 s, `expired_token`, `access_denied`), reads the login from
  `/user`, stores the token as the provider's secret and the login as `<id>#copilot-login`.
  `agent_github_sign_out(provider_id)` deletes both. `agent_secret_status` reports the login.
- [ ] Test hooks, loopback only (as before): `PWSHCMD_GITHUB_URL`, `PWSHCMD_GITHUB_CLIENT_ID`. A build without a client
  ID says sign-in is unavailable.
- [ ] Do **not** re-add `Secrets::drop_github_sign_ins`'s keys: it removes `#github-login` entries; the new suffix is
  `#copilot-login`, so old GitHub Models tokens are still dropped and new Copilot ones kept. Add a Rust test for that.
- [ ] Page: "Sign in with GitHub" (code + "Open GitHub", `openUrl`, github.com only), "Signed in as <login>", "Sign
  out". Guarded commands in `build.rs`, `capabilities/main.json`, `guard.rs`.
- [ ] If the spike chose the CLI login instead: no device flow; Settings shows "Uses your `copilot` CLI login" and Test
  reports when there is none (`copilot login` hint, typed visibly in the terminal like `azure-signin`).

## Task 2b: The runtime, downloaded on demand

Where it comes from (checked 2026-12-17): the crate's `build.rs` takes the runtime from the `github/copilot-cli`
release `v<runtime version>` (1.0.128 for SDK 2.0.15): `github-copilot-<v>-win32-x64.tgz` (117.7 MB) and
`-win32-arm64.tgz`, listed with their SHA-256 in the release's `SHA256SUMS.txt`. Unpacked it is the runtime package
(about 218 MB: `copilot-runtime.exe`, `copilot-launcher.exe`, `runtime.node`, `MicrosoftAuthClientCore.dll`, ripgrep,
assets). The executables, `runtime.node` and the dll are Authenticode-signed (CN="GitHub, Inc." and CN=Microsoft
Corporation, status Valid). The same bytes are on npm as `@microsoft/copilot-sdk-win32-x64` (sha512 integrity),
which is the fallback source if the release layout changes.

- [ ] **Pin, don't trust the network.** The crate is added with `default-features = false, features = ["runtime"]`
  (no embedded artifacts, no in-process library; the runtime is a child process with `CliProgram::Path`). A small
  `src-tauri/copilot-runtime.json` pins, per architecture, the runtime version (from the crate's `cli-version.txt`),
  the URL and the SHA-256 copied from `SHA256SUMS.txt`. A Rust test checks the pinned version equals the crate's, so a
  crate update fails until the pin is updated (a script, `scripts/copilot-runtime-pin.ts`, fills it from the
  release). The app never reads `SHA256SUMS.txt` at run time: a compromised release cannot change the hash we accept.
- [ ] **Download** (`src-tauri/src/agent/copilot_runtime.rs`): command `agent_copilot_runtime(action)` with
  `status` (missing / downloading n% / ready <version> / failed <reason>), `install` and `remove`. `install` streams
  the tgz with reqwest (SChannel, as `agent_http`), https only, redirects allowed only to `github.com` /
  `objects.githubusercontent.com` / `release-assets.githubusercontent.com`, into
  `%LOCALAPPDATA%\pwshCommander\copilot-runtime\<version>.partial\`, hashing while it writes; on a hash mismatch the
  folder is deleted and the reason shown. Then it unpacks (tar + gzip crates, no shell; every entry name through a
  safe join like `ArchivePath.SafeJoin`: no `..`, rooted or drive paths), checks the Authenticode signature of
  `copilot-runtime.exe` and `runtime.node` (`WinVerifyTrust`, subject CN="GitHub, Inc."), and renames the folder to
  `<version>\` (atomic). Older version folders are removed after a successful install. Progress goes to the page as
  `agentEvent {t:'runtime', …}`; one install at a time; cancel with `agent_copilot_runtime('cancel')`.
- [ ] **Where it shows:** adding a "GitHub Copilot" provider in Settings → Agent shows "GitHub Copilot needs its
  runtime (118 MB download from GitHub)" with "Download" (and the progress, Cancel, then "Sign in with GitHub");
  sending to a Copilot provider without the runtime fails with that sentence and a "Download" action. The About
  dialog and Settings show the installed runtime version. "Remove runtime" deletes the folder (and is offered when
  the last Copilot provider is removed).
- [ ] **Updates:** an app update that pins a new runtime version finds the old folder outdated; the provider then
  says "GitHub Copilot's runtime needs an update (n MB)" and downloads on the user's click, never by itself.
- [ ] **No admin rights, no PATH:** the folder is per user; the runtime runs with `CliProgram::Path` and an explicit
  environment (`PATH`, `SystemRoot`, `COPILOT_HOME` = `%LOCALAPPDATA%\pwshCommander\copilot`, telemetry off).
- [ ] **Notices and SBOM:** the runtime is not shipped by us, so it is not in THIRD_PARTY_NOTICES.txt or the SBOM;
  the crate is (cargo metadata, automatic). Settings links GitHub's terms for the runtime before the download, and
  its licence files (`OneAuthInterop.LICENSE.txt`, `Unicode.LICENSE.txt`) stay in its folder.
- [ ] **Tests:** Rust unit tests for the pin check, the safe unpack (a tgz with `../x`, an absolute and a drive
  path), a hash mismatch and cancel, against a local test server (loopback-only `PWSHCMD_COPILOT_RUNTIME_URL`
  override, honoured only on loopback, as `PWSHCMD_UPDATE_URL`); the signature check against a signed and an
  unsigned file.

## Task 3: The provider (shape per Task 0)

**A, plain calls:**
- [ ] `src-tauri/src/agent/copilot.rs`: owns the SDK client (lazily started, one per token; child process if Task 0
  said so, killed with the app). Commands `agent_copilot_models(provider_id)` and `agent_copilot_stream(provider_id,
  request, channel)` (+ `agent_copilot_abort(stream_id)`), the request being `ChatRequest` (model, system, messages,
  tools, temperature), streamed back as the same `StreamPart`s (`text`, `toolCalls`, `usage`, `done`) over a Tauri
  channel. The token is read from `secrets.rs` there and never sent back; errors are masked like `agent_http`.
- [ ] `src/renderer/src/agent/providers/copilot.ts`: `copilotProvider(p, bridge)` implementing `ChatProvider` over
  those commands (the bridge comes through `AgentServiceOptions`, so `agent/` still takes no IPC of its own);
  `createProvider` routes `copilot` there. `AbortSignal` → `agent_copilot_abort`.
- [ ] Tests: `tests/agent/copilot.test.ts` with a fake bridge (text stream, tool calls, error, abort); Rust tests of the
  message/tool mapping with a fake SDK transport.

**B, runtime-driven** (only if A is impossible):
- [ ] As A, plus: Rust forwards the SDK's tool requests as `{t:'tool'}` events and resolves them from
  `agentToolResult`; first-party tools refused in the permission handler (deny by default, allow only `AGENT_TOOLS`
  names). `AgentChat` gets `provider.ownsLoop`: it skips its step loop, relays events, and Stop/reset cancel the SDK
  turn. Tests for deny-by-default and Stop mid-tool.

## Task 4: Errors, limits, UI

- [ ] Map not signed in, expired token (401), no Copilot entitlement, organization policy and allowance exhausted
  (429 or the SDK's code) to one line each, e.g. "GitHub Copilot: your allowance for this month is used up".
- [ ] Usage: show tokens when the SDK reports them, else hide the usage chip.
- [ ] Agent pane: the provider icon shows Copilot's mark (Task 1).

## Task 5: Packaging, notices, docs

- [ ] `pnpm notices` and the SBOM include the `copilot-sdk` crate and its new dependencies (cargo metadata,
  automatic: run `pnpm notices` after the Cargo.lock change); About `NOTICES` line. The downloaded runtime is not
  ours to list (Task 2b).
- [ ] Nothing new in `bundle.resources`; `check-package.ps1` and `check-names.ps1` still pass, and the installer's
  size stays within a few MB of today's.
- [ ] CLAUDE.md "Agent" (provider list, sign-in, IPC), the spec's Phase 6, `resources/agent/instructions.md` unchanged
  (the model sees the same tools).
- [ ] Manual check with a real Copilot account (Free and Pro): sign in, Test, a chat with a read tool, a change with a
  card, Stop mid-stream, sign out.
