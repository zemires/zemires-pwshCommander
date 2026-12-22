# Contributing to pwshCommander

Thank you for helping. Bug reports, ideas and pull requests are welcome.

## Before you open a pull request

pwshCommander is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE) and is also sold under a commercial licence (see [COMMERCIAL.md](COMMERCIAL.md)). So that zemires GmbH can offer both, every contributor signs a **Contributor License Agreement (CLA)** once. You keep the copyright of your work; the CLA grants zemires the right to distribute it under both licences.

<!-- TODO: set up the CLA (text and CLA Assistant), then replace the paragraph below with:
     "The CLA check runs on your first pull request and asks you to sign it with your GitHub account." -->

**The CLA is not available yet, so pull requests from outside contributors cannot be merged for now.** Issues, bug reports and ideas are very welcome in the meantime. This section will say how to sign once the CLA is in place.

## Code of conduct and security

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md). Please report security issues privately, never in a public issue: see [SECURITY.md](SECURITY.md).

## How to contribute

1. Open an issue first for anything larger than a small fix, so we can agree on the approach.
2. Work on a feature branch and open a pull request to `main`.
3. Make sure the checks pass:

   ```powershell
   pnpm typecheck
   pnpm lint
   pnpm test
   pnpm test:int
   ```

4. New source files start with the licence header: `pnpm headers` adds it, and `pnpm test` checks it. `LicenseRef-Commercial` in it means the commercial licence in [COMMERCIAL.md](COMMERCIAL.md).
5. Pull requests are squash-merged once CI is green.

See [CLAUDE.md](CLAUDE.md) for the architecture and the conventions of this repository, and [docs/architecture/](docs/architecture/) for each area in detail.
