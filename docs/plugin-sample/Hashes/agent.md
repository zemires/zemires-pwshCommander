Checksums of files (the Hashes sample plugin).

- `Get-PcChecksum -Path <paths> [-Algorithm SHA1|SHA256|SHA384|SHA512|MD5]`: one object per file with Algorithm, Hash
  and Path. Read-only.
- `Test-PcChecksumFile -Path <SHA256SUMS file>`: checks every file the checksum file lists; one row per file with
  Name and Ok.

When the user asks whether a download is intact, look for a checksum file next to it (SHA256SUMS, *.sha256) and run
`Test-PcChecksumFile`; otherwise show `Get-PcChecksum` and compare it with the hash they give.
