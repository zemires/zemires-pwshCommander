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

- [x] **Plain model call or runtime?** Can the SDK (Rust crate, or the Node runtime as a child over stdio) be driven as
  "send these messages and tool specs, stream one reply with tool calls back", with its built-in tools off and no
  agent loop of its own? Check: a session option to disable first-party tools; registering external tools whose
  handler only *reports* the call; whether a turn can end on a tool call so our loop answers it next step.
  - **A (preferred), plain calls:** `ChatProvider.stream` maps 1:1. Rust keeps no conversation; each step sends the
    full history (as our other providers do).
  - **B, runtime-driven:** the SDK keeps the session and calls our tools through a permission/tool handler. Rust then
    forwards each call to the page as a `{t:'tool'}` event and waits for `agentToolResult`, and `AgentChat` gets a
    second mode where the provider owns the loop (steps and `maxSteps` reported by the SDK). Bigger change; take it only
    if A is impossible.
- [x] **Sign-in.** Does the SDK accept a `ghu_` token from a GitHub App user (device flow, no client secret)? Which
  account permission does Copilot need? Fallback: the user's `copilot` CLI login (`useLoggedInUser`), which needs no
  token of ours at all.
- [ ] **Plans and policies.** Try Free, Pro and a Business seat; record what a user without entitlement or with an
  organization policy blocking third-party apps gets back (status, message), for the error text.
- [x] **Packaging.** Size added to the installer, its licence (and the runtime's), crash isolation: if the runtime is
  in-process and can abort the app, run it as a child process.
- [x] Record the decision (A/B, sign-in path, process model) here and in the spec.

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
- [ ] **Not tried:** a paid plan's model list, the "not entitled" and
  "allowance used up" errors, an organization policy block. (The Rust crate builds on Windows without OpenSSL with `local-runtime`.)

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

- [x] `src/shared/agent.ts`: `ProviderKind` gains `copilot`; `PROVIDER_DEFAULTS.copilot = { name: 'GitHub Copilot',
  baseUrl: '', needsKey: false }` (the runtime holds the sign-in, not secrets.json); `ownsLoop(kind)`, `COPILOT_AUTO`.
  `parseProvider` accepts it through `KINDS`; `config-defaults.json`'s `providerKinds` too.
- [x] `lib/providerIcons.ts`: `copilot` with Simple Icons' GitHub Copilot path (CC0).
- [x] `SettingsAgent.tsx`: a Copilot provider shows no base URL or key field but `SettingsCopilot.tsx` (Task 4).
  Adding the first provider as Copilot sets the model to `auto`.

## Task 2: Sign-in (the runtime's device flow)

- [x] `agent_copilot_sign_in(events)` (`src-tauri/src/agent/copilot/mod.rs`): `account.authenticate.begin`
  `{kind: 'gitHub', method: 'device-code'}`, then `advance` until `completed` or `failed`. A `device-code` step goes to
  the page (`SignInEvent::Code`: user code, verification URI, expiry) and onto the clipboard;
  `plaintext-consent-required` is answered with `allowPlaintext: true`, because Empty mode turns Windows' credential
  store off (`COPILOT_DISABLE_KEYTAR`): the credential lives in the runtime's folder,
  `%LOCALAPPDATA%\pwshCommander\copilot` (our `COPILOT_HOME`). After `completed` the runtime is restarted so the
  saved account becomes the active one, and the login is read back with `getAuthStatus`.
- [x] `agent_copilot_sign_in_cancel` (`account.authenticate.cancel`), `agent_copilot_sign_out` (`account.logoutCurrent`,
  then a restart), `agent_copilot_status` (runtime state, signed in, login, the chat allowance from
  `account.getQuota` as one line).
- [x] No GitHub App of ours, no test hooks for GitHub, no secrets.json entry: `drop_github_sign_ins` is unchanged.

## Task 2b: The runtime, downloaded on demand

- [x] **Pin.** `copilot-sdk = "=2.0.15"` with `default-features = false, features = ["local-runtime"]` (no download or
  embedding at build time, no OpenSSL on Windows; the runtime runs as a child with `CliProgram::Path`).
  `src-tauri/copilot-runtime.json` pins the version, and per platform the URL, SHA-256 and size;
  `scripts/copilot-runtime-pin.ts` writes it from the crate's `cli-version-in-process.txt` (version and hashes) and
  the release's asset sizes (unit-tested in `tests/copilotRuntimePin.test.ts`). The Rust test
  `the_pin_matches_the_copilot_sdk_crate` (cargo metadata) fails when the crate moves on without the pin.
- [x] **Download** (`src-tauri/src/agent/copilot/runtime.rs`, `RuntimeStore`): commands
  `agent_copilot_runtime_install(events)`, `_cancel`, `_remove`; the status is part of `agent_copilot_status`
  (`missing` / `outdated` / `installing` with bytes / `ready`). reqwest (SChannel) with redirects only to
  `github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com` over https (or loopback);
  `PWSHCMD_COPILOT_RUNTIME_URL` is honoured only on loopback. It writes `<version>.partial\runtime.tgz` hashing as it
  goes (size and SHA-256 must match), unpacks with the tar and flate2 crates (`package/` stripped, every name through
  `safe_join`: `..`, rooted, drive and `:` names fail the whole archive; links skipped; the SDK's exclusion list
  applied, except LICENSE.md, which stays), checks `copilot-runtime.exe` and `runtime.node` with `WinVerifyTrust`
  (signer CN "GitHub, Inc."), renames the folder to `<version>` and removes older versions. One install at a time;
  cancel stops download and unpacking; a failure leaves nothing.
- [x] **No admin rights, no PATH:** the runtime gets an explicit environment (`runtime_env`: Windows' basics, proxy
  settings, `COPILOT_HOME`, telemetry off; nothing of ours).
- [x] **Tests:** pin vs crate, safe names, an archive with an unsafe name, the exclusion list, redirect hosts, an
  install from a loopback server (older version removed), a wrong hash, a failed verification, cancel, signatures
  (a Windows binary and an unsigned file).
- [ ] Not done: a "Download" action on the agent's error when the runtime is missing (the error names Settings →
  Agent), and offering "Remove runtime" when the last Copilot provider is removed.

## Task 3: The provider (approach B)

- [x] Rust (`copilot/mod.rs`, state `Copilot`): one client, started on first use (a crash leftover `session-state`
  folder is removed first), at most one session, kept while the page's conversation id and the model stay.
  `agent_copilot_turn(request, events)` creates the session (Empty mode, `availableTools` = our tool names, each
  declared with `skip_permission` and no handler, system message `replace`, streaming, `max_tool_turns` =
  `agent.maxSteps`, one tool call at a time, no built-in agents, telemetry off), sends the message and streams
  `TurnEvent`s: `text`, `tool` (id = toolCallId, the requestId kept in Rust), `usage` (tokens and the model that
  answered), `done`; it returns at `session.idle`, an error, or after Stop (`agent_copilot_abort` → `session.abort`).
  `agent_copilot_tool_result(callId, result)` → `session.tools.handlePendingToolCall`. `agent_copilot_reset` ends the
  conversation (disconnect, `delete_session`). Quitting force-stops the child and deletes `session-state`.
- [x] Page: `agent/providers/copilot.ts` (`OwnedLoop`, `OwnedTurn`, `OwnedPart`); `AgentChat.sendOwned` (each tool
  call is a step: emitted, run through the usual `runTool`, answered; usage summed over the turn);
  `AgentService` routes `ownsLoop` kinds there with `buildSystemPrompt({context: null})` and the turn's state prepended
  to the message (`withContext`), since the session keeps its system prompt; `reset()` also resets the runtime's
  conversation; `models()`/`test()` go to `agent_copilot_models` ("auto" first). `platform/agent.ts` `copilotLoop`.
- [x] Tests: `tests/agent/copilot.test.ts` (fake runtime: state on the message, a tool round trip, usage, error, Stop,
  new conversation id after reset, models, no bridge); Rust tests for models, quota text, errors, request bounds and
  the runtime's environment.

## Task 4: Errors, limits, UI

- [x] `friendly_error`: not signed in / 401, model not available ("choose auto"), allowance used up, 429, policy, no
  Copilot access; one line each.
- [x] Usage: tokens of the turn plus the model that answered (`Usage.model`, shown in the pane's usage chip).
- [x] `SettingsCopilot.tsx` (`lib/copilot.ts` texts, unit-tested): runtime state, Download / Update / progress /
  Cancel / Remove (click twice); sign-in with the code, "Open github.com/login/device" and "Waiting for GitHub…";
  "Signed in as" with the allowance; Sign out; Test lists "auto" and the plan's models.

## Task 5: Packaging, notices, docs

- [x] `pnpm notices` (copilot-sdk and its crates); About lists the SDK and says the runtime is downloaded, not shipped,
  under GitHub's licence.
- [x] Nothing new in `bundle.resources`.
- [x] CLAUDE.md "Agent", the spec's Phase 6; `resources/agent/instructions.md` unchanged.
- [ ] Manual check with a real Copilot account: download the runtime, sign in (device code), Test, a chat with a read
  tool, a change with a card, Stop mid-stream, New, sign out. The installer-size and package checks run in CI.
