# Shipped plugins

Each folder here is a pwshCommander plugin: a `plugin.psd1` manifest and its entry script. The app ships this
folder as the extra resource `plugins` and replaces it on update.

Your own plugins go in `%APPDATA%\pwshCommander\plugins\` (Settings → Plugins → Open plugins folder). A plugin
there with the same `Name` as one here replaces it.

How to write one: [docs/plugins.md](../../docs/plugins.md), with complete samples in
[docs/plugin-sample](../../docs/plugin-sample). Every plugin here must pass `Test-PcPlugin`: an integration test
checks this folder and the samples.
