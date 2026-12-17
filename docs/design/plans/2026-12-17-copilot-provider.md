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

- [ ] `pnpm notices` and the SBOM include the SDK (crate via `cargo metadata` automatically; a runtime binary or npm
  runtime as its own section and `SbomComponent`, like ConPTY); About `NOTICES` line.
- [ ] `tauri.conf.json` `bundle.resources` if the runtime ships as files; `check-package.ps1` and `check-names.ps1`
  still pass.
- [ ] CLAUDE.md "Agent" (provider list, sign-in, IPC), the spec's Phase 6, `resources/agent/instructions.md` unchanged
  (the model sees the same tools).
- [ ] Manual check with a real Copilot account (Free and Pro): sign in, Test, a chat with a read tool, a change with a
  card, Stop mid-stream, sign out.
