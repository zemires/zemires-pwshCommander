# Contributing to pwshCommander

Thank you for helping. Bug reports, ideas and pull requests are welcome.

## Before you open a pull request

pwshCommander is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE) and is also sold under a commercial licence (see [COMMERCIAL.md](COMMERCIAL.md)). So that zemires GmbH can offer both, every contributor signs a **Contributor License Agreement (CLA)** once. You keep the copyright of your work; the CLA grants zemires the right to distribute it under both licences.

<!-- TODO: set up the CLA (text and CLA Assistant); until then, external pull requests cannot be merged. -->

The CLA check runs on your first pull request and asks you to sign it with your GitHub account.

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

4. Pull requests are squash-merged once CI is green.

See [CLAUDE.md](CLAUDE.md) for the architecture and the conventions of this repository.
