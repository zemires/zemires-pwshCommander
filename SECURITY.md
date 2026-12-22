# Security policy

## Supported versions

Only the latest release of pwshCommander receives security fixes. The app checks for updates at start and every four hours, so please update before reporting.

| Version        | Supported |
| -------------- | --------- |
| latest release | yes       |
| older releases | no        |

## Reporting a vulnerability

**Please do not report security issues in public issues, pull requests or discussions.**

Report them privately through GitHub: on the repository's **Security** tab, choose **Report a vulnerability** ([private vulnerability reporting](https://docs.github.com/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)). If that is not possible for you, contact zemires GmbH via [zemires.io](https://zemires.io) and ask for a private channel.

Please include:

- the pwshCommander and PowerShell versions, and the Windows version
- what an attacker can do, and what they need first (a crafted file or archive, a plugin, a network share, a malicious update server…)
- steps to reproduce, ideally with a minimal sample

We aim to acknowledge a report within 5 working days and to keep you informed until it is fixed. Once a fix is released we publish a GitHub security advisory and, if you wish, credit you for the report.

## Scope

Areas of particular interest:

- the app's IPC boundary between the page and Rust (`src-tauri/src/guard.rs`, `src-tauri/capabilities/`)
- the named pipes between the app, the bridge and the elevated admin helper
- archive handling (path traversal, Mark of the Web, crafted zip, 7z, RAR and tar files)
- plugin loading and the agent's tools and command approval
- the auto-updater and its feed

Out of scope: anything that needs the attacker to already run code as the user (pwshCommander runs a full PowerShell session by design), plugins or `keys.ps1` code the user installed or wrote themselves, and issues in third-party dependencies that are already reported upstream.
