# Agent Phase 5: GitHub sign-in for GitHub Models — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** "Sign in with GitHub" (device flow) stores a GitHub Models token as the provider's key.

**Architecture:** `src/main/agent/github.ts` holds the device flow and `GithubSignIn` (one flow at a time, token and login into `SecretStore`); `index.ts` exposes it over IPC; `SettingsAgent.tsx` shows code, status and sign out.

**Tech Stack:** Electron main (fetch), React renderer, vitest with `testServer.ts`.

**Spec:** `docs/superpowers/specs/2026-12-13-agent-design.md` ("Phase 5: GitHub sign-in").

## Global Constraints

- The token never reaches the renderer; it is stored with `SecretStore` (DPAPI), under the provider id; the login under `loginKey(id)` = `` `${id}#github-login` ``.
- Requests use `redirect: 'error'`; endpoints are github.com / api.github.com, or loopback only through `PWSHCMD_GITHUB_URL`.
- The verification URI opened must have the origin of the web endpoint.
- IPC through `handle`/`on` with argument parsers.
- Exact dependency versions (none new).

## Review Focus

- Sign-in cancelled (dialog Cancel, a second start, closing Settings) while polling: nothing is stored afterwards.
- GitHub's `slow_down`: the interval grows and is kept.
- A token typed by hand after a sign-in: the old login is not shown any more.
- A provider added, signed in, then Settings cancelled: its token and login are deleted.
- A build without a client ID: a clear message, no request.

---

### Task 1: Device flow and GithubSignIn (main, unit-tested)

**Files:** Create `src/main/agent/github.ts`, `src/main/agent/github.test.ts`.

**Interfaces — Produces:**
- `githubEndpoints(env): { web: string; api: string }`, `githubClientId(env): string`, `loginKey(id): string`
- `requestDeviceCode(clientId, ep, fetch, signal): Promise<DeviceCode>` (`{ deviceCode, userCode, verificationUri, expiresIn, interval }`)
- `pollToken(clientId, code, ep, fetch, signal, sleep): Promise<string>`
- `githubLogin(token, ep, fetch, signal): Promise<string>`
- `class GithubSignIn { start(id): Promise<{ userCode; verificationUri; expiresIn }>; wait(id): Promise<string>; cancel(): void }`

- [ ] Tests first (red): endpoints default/loopback/non-loopback ignored; device code request body and parsed fields; foreign verification URI refused; no client ID refused without a request; pending → slow_down → token with sleeps 5 s, 5 s, 10 s; access_denied / expired_token messages; abort rejects; login read with a Bearer header, 401 fails; GithubSignIn stores token and login, cancel stores nothing.
- [ ] Implement; tests green; commit `feat(agent): GitHub device flow sign-in in main`.

### Task 2: IPC, removal of `copilot`, Settings UI

**Files:** `src/shared/agent.ts`, `src/shared/ipc.ts`, `src/preload/index.ts`, `src/main/index.ts`, `src/main/agent/providers/index.ts`, `loop.test.ts`, `SettingsAgent.tsx`, `Settings.tsx` (cancel cleanup), `app.css`.

- [ ] `ProviderKind` without `copilot`; a config entry of that kind is dropped (test in the agent config tests).
- [ ] IPC `agentGithubStart(id)`, `agentGithubWait(id)`, `agentGithubCancel()`, `agentGithubLogins()`; `agentSetSecret` also clears the login.
- [ ] Settings: on a GitHub Models provider, "Sign in with GitHub" → code (copied) + Open GitHub + Cancel → "Signed in as <login>" + Sign out; the key stored counts for the cancel cleanup; leaving Settings cancels a running flow.
- [ ] typecheck, lint, unit; app check against a mock GitHub (backed-up config); commit.

### Task 3: Docs

- [ ] CLAUDE.md Agent section; commit.
