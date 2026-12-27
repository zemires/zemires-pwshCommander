# macOS spike

Phase 0 of the [macOS analysis](../specs/2026-12-21-macos-support-analysis.md). Status: done. **The wake works on macOS: go, with the terminal's cursor answers given in Rust** (see Result).

## Question

Can the app drive a real pwsh on macOS as it does on Windows: run a request while the user is at the prompt, without disturbing what they typed, and fast enough?

## The kit (`scripts/spike-macos`)

No product file is changed.

- `prepare.ts` copies the bridge to `out/spike-macos`, patches the copy and builds it for plain `net8.0`. The patches: no WPF (`Stubs.cs` stands in), the wake is asked of the app over the socket, the wake key is the byte `FF` (three others are bound as fallbacks), and two settings .NET refuses outside Windows are left out.
- `session.ts` plays the app: pwsh in a pseudo terminal (node-pty), a Unix socket, and xterm.js as the terminal. It writes the wake key when the bridge asks, and can delay or withhold the terminal's answers.
- `run.ts` runs the checks and writes `out/spike-macos/report.md`.

## Running it

- **GitHub:** push the branch as `spike/macos-…`. `.github/workflows/macos-spike.yml` runs it on Apple silicon and Intel; the report is in the run's summary.
- **On a Mac**, with Node 26, pnpm, the .NET SDK and PowerShell 7:

  ```sh
  pnpm install --frozen-lockfile
  node scripts/spike-macos/prepare.ts && node scripts/spike-macos/run.ts
  ```

  `SPIKE_PWSH` names another pwsh.
- **On Windows** the same commands check the kit only. Named pipes, ConPTY and a different form of the wake key are used there, and ConPTY answers cursor queries itself.

## Decision

| Result on macOS | Decision |
|---|---|
| All gates pass, and with answers after 20 ms the prompt shows a new folder within about 100 ms (median) | Go: phase 1 |
| Gates pass, but slower than that, or the session without terminal answers is unusable | Go, with cursor queries answered in Rust: add that to phase 1 |
| Only Ctrl+@ or the F12 key works | Go with it, and note that a user can press it |
| The wake fails with every key | Stop, and look for another way into the prompt before anything else |
| The bridge does not load, or listing fails | Look at the error first: probably a Windows call at startup, not a verdict |

The 100 ms is a proposal: about where a folder change stops feeling immediate.

The gates: start, list, wake, typed command, half-typed line, many requests at once, resize, a wake during a cursor query, and recovery after the Enter race. How often the wake key reaches a started program is measured, not gated.

## Not answered by the kit

- **The page's real speed.** The delays are simulated. WKWebView, hidden tabs and the time before the page loads need the app itself.
- The Rust side: terminal, socket, window. Phase 1.
- Privacy prompts, signing, starting from Finder. The login shell check shows only which `PATH` `-Login` gives.
- Plugins, images, Trash, keys: known work, not open questions.

## Result

- **Run 1** (2026-12-27, macOS arm64, pwsh 7.6.11, PSReadLine 2.4.5): stopped early, no verdict on the wake. pwsh started, the bridge connected over the socket and its process id matched. Then `Engine.Connect` failed: the icons' thread calls `SetApartmentState`, which throws outside Windows. The kit now patches the five places that do; phase 1 has to change them in the product.
- **Run 2** (same machine type): the F20 wake worked at a quiet prompt and failed right after a command. At each new prompt .NET asks the terminal for the cursor and takes the first `ESC [ … ; … R` as the answer. A wake written meanwhile, `ESC[34;8~`, became part of it: the wake was lost and the cursor went to column 8478. Listing failed because `InitialSessionState.ExecutionPolicy` cannot be set outside Windows.
- **Runs 3 and 4** (macOS arm64 and Intel, all else the same): **all gates pass** with the wake as the single byte `FF`. The figures are from arm64:

| Measured | Terminal answers at once | after 20 ms | after 50 ms | never |
|---|---|---|---|---|
| Panel `cd` until the prompt shows it (median) | 5 ms | 7 ms | 7 ms | 10 s |
| Command until the next prompt (median) | 5 ms | 28 ms | 58 ms | not measured |

What follows from it:

1. **The wake is the byte `FF`,** bound as U+FFFD. It is no UTF-8, so .NET reads the replacement character, which no keyboard types, and it keeps the byte when it arrives during a cursor query (20 of 20 rounds, 40 queries). Ctrl+^ would arrive as Ctrl+@, the same as Ctrl+Space.
2. **Cursor queries are answered in Rust.** Every command costs two of them, a silent `cd` none. With no answer the first prompt takes 13 s, so a hidden tab or a page still loading would block the session.
3. The same .NET weakness affects keys the user types, such as an arrow key during a query. Fast answers from Rust make it unlikely; the spike did not test it.
4. `-Login` keeps the process id, so the app's check of `hello` can stay.

The Enter race never put a wake into a started program (20 rounds), but its window is too short to call that proof. It cannot block the session: the next prompt asks again.

## Afterwards

Record the result here, then remove `scripts/spike-macos` and the workflow. With a go, the bridge split and the `wake` event are built properly in phase 1, not taken from the patches.
