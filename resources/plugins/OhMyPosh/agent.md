The terminal's prompt with Oh My Posh.

- `Enable-OhMyPosh [-Theme <file>]`: turns the prompt on, now and in new tabs; without `-Theme`, the pwshCommander
  theme. Needs Oh My Posh; when it is missing, offer `winget install JanDeDobbeleer.OhMyPosh --source winget`.
- `Disable-OhMyPosh`: turns it off and brings the previous prompt back.
- `Edit-OhMyPoshTheme [-NoOpen]`: copies the pwshCommander theme next to the user's keys.ps1, uses the copy and opens
  it (`-NoOpen`: not opened). Changes show after `Enable-OhMyPosh -Theme <file>`.
- Themes can show pwshCommander's values: `{{ .Env.PWSHCMD_DRIVE }}`, `{{ .Env.PWSHCMD_SEL_COUNT }}` (2 and up) and
  `{{ .Env.PWSHCMD_TARGET }}` (the other panel's folder), as of the last prompt.
- Do not edit `$PROFILE` for this prompt.
