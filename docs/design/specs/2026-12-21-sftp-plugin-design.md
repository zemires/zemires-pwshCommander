# SFTP plugin: design

Epic #39. This spec covers phase 1 (#245: the plugin, connections, sign-in, host keys and a read-only `SFTP:` drive),
phase 2 (#246: changing files) and phase 3 (#247: SSH terminal and edit), and names what #248 (permissions) builds on.

## Decisions

| Topic | Decision |
|---|---|
| Client | Renci SSH.NET 2026.0.1 (MIT), with BouncyCastle.Cryptography and Microsoft.Extensions.*.Abstractions, shipped next to the plugin's dll. |
| Drive | `SFTP:\<host>\<absolute remote path>`; the host folder is the remote `/`. The root lists hosts without network. |
| Hosts | `Host` entries of `~/.ssh/config` (read, never written) and remembered `user@host[:port]` hosts. |
| Sign-in | Agent, key files, saved or typed password, keyboard-interactive. Only `Connect-SftpHost` asks. |
| Host keys | OpenSSH's `known_hosts`. Unknown: ask. Changed or revoked: refuse, never overridden. |

## Paths and hosts

- `SftpPath(Host, Remote)`: the first segment is the host folder, the rest the remote path with `/`. `.` is dropped and
  `..` resolved lexically. Remote names compare with case. Names holding `\` cannot be a path segment: a listing leaves
  them out with a warning, the store's `Children` throws.
- A host folder is one path segment without `:`, since PowerShell reads `a:b` as a drive. A port is written with `#`:
  `SFTP:\me@web01#2222`. `me@web01:2222` is accepted wherever a host is typed.
- `user@host` that nobody configured opens by path; it is remembered once it connected. The host part is looked up in the
  config like `ssh` does, so `me@web01` uses the settings of `Host web01`.
- Host and user may not start with `-` (they end up on an `ssh` command line in #247). IPv6 addresses need an alias in
  the config.
- Config: `Host` (wildcards, `!`), `Match` (`all`, `host`, `originalhost`, `user`, `localuser`; a block with any other
  criterion does not apply), `Include` (also inside a block, whose condition then holds for the included file). First
  value wins; `IdentityFile` accumulates. Used: `HostName`, `User`, `Port`, `IdentityFile`, `IdentitiesOnly`,
  `IdentityAgent`, `ProxyJump`, `ProxyCommand`, `ServerAliveInterval`, `UserKnownHostsFile`, `HostKeyAlias`,
  `HashKnownHosts`. `StrictHostKeyChecking no` is ignored. The file is parsed at each use (well under a millisecond), so
  an edit applies at once.
- `ProxyJump`: one hop, over a loopback port of this PC forwarded through the jump host. More hops, and `ProxyCommand`,
  fail with "not supported yet": connecting directly instead would be wrong.

## Connections

One SSH connection per host and process, shared by the terminal and the listing runspaces (`SftpConnections`).

- Callers that need the same host at once wait for one connect.
- A call that finds the connection dropped reconnects and runs once more. A second drop is an error.
- A failed connect is remembered for 5 s: one listing asks the provider several times, and each would wait for the
  timeout or send a wrong password again. `Connect-SftpHost` clears it.
- Keep-alive every `ServerAliveInterval` seconds, else 30. Closed after 5 minutes without use; an open stream counts as
  use.

## Sign-in

In this order: agent keys that match an `IdentityFile`, the agent's other keys (not with `IdentitiesOnly`), key files,
password, keyboard-interactive.

- The agent client is ours (`SshAgent`: list and sign over `\\.\pipe\openssh-ssh-agent`, `SSH_AUTH_SOCK` or
  `IdentityAgent` when they name a pipe). Its keys reach SSH.NET as `HostAlgorithm`s that sign through the agent. RSA keys
  sign with SHA-2 only.
- An encrypted key file whose public key is in the agent needs no passphrase.
- **Nothing asks in the background.** A listing that needs a passphrase, password or host-key decision fails with a
  message naming `Connect-SftpHost <host>`, then Ctrl+R.
- `Connect-SftpHost` signs in on a worker thread; its questions run on the pipeline thread. It tries without questions
  first, then passphrases, then the password (three tries), then keyboard-interactive prompts.
- Unlocked keys and passwords stay in this process's memory. A saved password (opt-in, after a typed one worked) is a
  generic credential `pwshCommander:sftp:<user>@<host>:<port>` in Windows Credential Manager.
- **A password the server refused is not sent again** by the background until `Connect-SftpHost`: retries could lock the
  account. It is also not repeated over keyboard-interactive in the same connection.

## Host keys

`KnownHosts` reads the `UserKnownHostsFile`s (default `known_hosts`, `known_hosts2`): hashed names, wildcards, negation,
`[host]:port` (then the plain name, as OpenSSH), `@revoked`; `@cert-authority` lines are skipped and host certificates
are not requested.

- The key types already known for the host are asked for first, so a server with several keys shows the known one.
- Known: connect. Same type, other key: refused with OpenSSH's warning, the file and line, and `ssh-keygen -R`.
- Unknown: `Connect-SftpHost` shows the SHA-256 fingerprint and asks; Yes appends a line.
- SSH.NET trusts every key unless a handler says no, so the handler is attached in the one place that creates clients.

## The drive in phase 1

- Listing with the attributes of `READDIR`. Links are looked up in parallel (at most 32 at once), so a link to a folder
  opens as one. A dangling link shows as a file.
- `Find` takes an item from the parent's listing when that is under 5 s old. Before it says that there is none it asks the
  server: a copy would overwrite a file that somebody else just made without a question.
- The store is registered for the viewer (ranged reads, hex view, media) and for copies **to** disk. Writing, deleting and
  creating came with phase 2.
- `FolderSize` counts without following links. `Children` throws at a link to a folder: following it could loop.
- Only regular files open for reading: a FIFO or device would block.

## Changing files (phase 2)

- **Writing** goes to `<name>.pcpart-<8 hex>` next to the target, then a rename: `posix-rename@openssh.com` where offered,
  else the old file steps aside (`.pcold-…`) and comes back when the rename fails. The part is removed on failure and on
  Ctrl+C, on a new connection when the old one dropped. A write whose source was read from is not retried.
- **Permissions and time:** a replaced file's permissions are set on the empty part before the content, so private content
  is never readable meanwhile. Set-id and sticky bits are not carried over. A server that refuses attributes still gets the
  file.
- **Links:** deleting, renaming and moving act on the link itself. SSH.NET's public methods resolve links first, so
  `RawSftp` binds to its internal session by reflection; the version is pinned and a unit test checks the binding.
  Writing to a link replaces its target. A recursive delete never enters a link.
- **Within a host:** a move is a rename (`IPcContentStore.TryMoveWithin`, plugin API 1.22). A refused one, as between two
  file systems, becomes a copy and a delete. Copies use `copy-data` in blocks of 32 MiB, so that Ctrl+C works between them,
  else they stream.
- **Between hosts:** streamed through this PC.
- **Throughput:** uploads and downloads pipeline their requests.

## Terminal and edit (phase 3)

- **Terminal:** Windows' own `ssh.exe` in a new tab, not a shell over SSH.NET: it is a full terminal client and reads the
  same files. It makes its own connection, so it may ask again. The command is typed, so it is visible and in the history.
- **Quoting:** the folder is quoted for a POSIX shell, then the whole for PowerShell. `$SHELL` reaches the server as it is.
- **Edit** belongs to the bridge, not to this plugin, so it works for every content store (`Az:`, `S3:`). It is a command,
  `Edit-PcItem`, since every action is one.
- **Watching** compares size and time twice a second. A FileSystemWatcher would need the same comparison: editors write,
  rename and touch in many orders.
- **Conflicts:** the server's size and time at the download are compared before each write. SFTP times have whole seconds, so
  a change of the same size within the same second goes unnoticed.
- **Nothing is lost:** a version that could not be sent stays on disk, also after the session ended.

## Tests

Unit tests (xunit, no network): config, known_hosts, agent protocol over a named pipe, key files, paths, hosts,
pool and catalog over a fake link. Integration (`tests/int/sftp.int.test.ts`): a real session against `ssh2`'s SFTP server
on loopback, with a fake agent on a named pipe. Test variables: `PWSHCMD_SSH_DIR` (instead of `~/.ssh`) and
`PWSHCMD_SFTP_HOSTS_FILE`.

## Known limits

- SSH.NET and BouncyCastle load into pwsh's default context. A module that loaded an older BouncyCastle first makes the
  plugin's connections fail with that error.
- A folder that holds a link to a folder cannot be copied; within a host it can be moved.
- A replaced file belongs to the user who wrote it, since it is a new file. Hard links to the old one keep the old content.
- A part stays behind when the connection drops and cannot be opened again.
- FIDO (`sk-`) keys work only through the agent. Certificates work only through the agent. GSSAPI is not supported.
