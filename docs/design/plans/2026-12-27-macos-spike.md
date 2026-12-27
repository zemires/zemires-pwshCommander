# macOS spike

Phase 0 of the [macOS analysis](../specs/2026-12-21-macos-support-analysis.md). Status: the kit passes on Windows; on macOS **the wake is not tested yet** (see Result).

## Question

Can the app drive a real pwsh on macOS as it does on Windows: run a request while the user is at the prompt, without disturbing what they typed, and fast enough?

## The kit (`scripts/spike-macos`)

No product file is changed.

- `prepare.ts` copies the bridge to `out/spike-macos`, patches the copy and builds it for plain `net8.0`. The patches: no WPF (`Stubs.cs` stands in), the wake is asked of the app over the socket, and the wake key is Ctrl+Alt+Shift+F20, with F12 as second choice.
- `session.ts` plays the app: pwsh in a pseudo terminal (node-pty), a Unix socket, and xterm.js as the terminal. It writes the wake key when the bridge asks, and can delay or withhold the terminal's answers.
- `run.ts` runs the checks and writes `out/spike-macos/report.md`.

## Running it

- **GitHub:** push the branch as `spike/macos-…`. `.github/workflows/macos-spike.yml` runs it on `macos-latest`; the report is in the run's summary.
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
| Only the F12 key works | Go with F12, and note that a user can press it |
| The wake fails with both keys | Stop, and look for another way into the prompt before anything else |
| The bridge does not load, or listing fails | Look at the error first: probably a Windows call at startup, not a verdict |

The 100 ms is a proposal: about where a folder change stops feeling immediate.

The gates: start, list, wake, typed command, half-typed line, many requests at once, resize, and recovery after the Enter race. How often the wake key reaches a started program is measured, not gated.

## Not answered by the kit

- **The page's real speed.** The delays are simulated. WKWebView, hidden tabs and the time before the page loads need the app itself.
- The Rust side: terminal, socket, window. Phase 1.
- Privacy prompts, signing, starting from Finder. The login shell check shows only which `PATH` `-Login` gives.
- Plugins, images, Trash, keys: known work, not open questions.

## Result

- **Run 1** (2026-12-27, macOS arm64, pwsh 7.6.11, PSReadLine 2.4.5): stopped early, no verdict on the wake. pwsh started, the bridge connected over the socket and its process id matched. Then `Engine.Connect` failed: the icons' thread calls `SetApartmentState`, which throws outside Windows. The kit now patches the five places that do; phase 1 has to change them in the product.

## Afterwards

Record the result here, then remove `scripts/spike-macos` and the workflow. With a go, the bridge split and the `wake` event are built properly in phase 1, not taken from the patches.
