// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import type { PluginInfo } from '@shared/protocol'
import { Mn } from './Accel'

const STATUS: Record<PluginInfo['status'], string> = {
  ok: 'loaded',
  disabled: 'disabled',
  overridden: 'replaced',
  skipped: 'not loaded',
}

/**
 * Settings → Plugins: every plugin the active session found, with a checkbox that turns it on or off
 * (config.disabledPlugins; saving reloads the plugins). Skipped and replaced plugins say why.
 */
export function PluginSettings(props: {
  plugins: PluginInfo[]
  disabled: string[]
  onChange: (disabled: string[]) => void
  onOpenFolder: () => void
  onInstallSkill: () => void
}): React.JSX.Element {
  const { plugins, disabled, onChange, onOpenFolder, onInstallSkill } = props
  const off = new Set(disabled.map((n) => n.toLowerCase()))
  const toggle = (name: string, on: boolean): void =>
    onChange(on ? disabled.filter((n) => n.toLowerCase() !== name.toLowerCase()) : [...disabled, name])

  return (
    <fieldset className="settings-group">
      <legend>Plugins</legend>
      {plugins.length === 0 && <p className="settings-hint">No plugins. Put plugin folders in %APPDATA%\pwshCommander\plugins.</p>}
      {plugins.map((p) => {
        const fixed = p.status === 'skipped' || p.status === 'overridden'
        return (
          <div key={`${p.source}:${p.dir}`} className="plugin-row" title={p.description || undefined}>
            <label className="settings-check">
              <input
                type="checkbox"
                className="checkbox"
                disabled={fixed}
                checked={!fixed && !off.has(p.name.toLowerCase())}
                onChange={(e) => toggle(p.name, e.target.checked)}
              />
              <span className="plugin-name">{p.name}</span>
              <span className="settings-unit">
                {[p.version, p.author, p.source === 'user' ? 'yours' : 'shipped', STATUS[p.status]].filter(Boolean).join(' · ')}
              </span>
            </label>
            {p.message && <p className={`settings-hint${p.status === 'skipped' ? ' is-error' : ''}`}>{p.message}</p>}
          </div>
        )
      })}
      <div className="agent-test">
        <button type="button" className="btn" data-accel="o" onClick={onOpenFolder}>
          <Mn>&Open plugins folder</Mn>
        </button>
        <span className="settings-hint">Changes apply when you save (the plugins reload).</span>
      </div>
      <div className="agent-test">
        <button type="button" className="btn" data-accel="i" onClick={onInstallSkill}>
          <Mn>&Install skill for AI agents…</Mn>
        </button>
        <span className="settings-hint">Teaches your coding agent (Claude Code, Codex, Copilot, Gemini CLI) to write plugins.</span>
      </div>
    </fieldset>
  )
}
