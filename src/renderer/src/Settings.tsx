// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useRef, useState } from 'react'
import {
  APP_THEMES,
  LIMITS,
  LOG_LEVELS,
  SELECTION_COLORS,
  SYNTAX_THEMES,
  TOOLBAR_STYLES,
  type AppTheme,
  type Config,
  type LogLevel,
  type SelectionColor,
  type SyntaxTheme,
  type ToolbarStyle,
} from '@shared/config'
import { coverageText, EVALUATION_DAYS, licenceText, USAGES, usagePatch, type Usage } from '@shared/licence'
import { TOOLBAR_STYLE_LABELS } from './store/actions'
import type { AgentProvider } from '@shared/agent'
import { CLEAR_FILE_HISTORY } from './lib/ps'
import { store } from './store'
import { useStore } from './useStore'
import { Mn, handleAccel } from './Accel'
import { Combo } from './Combo'
import { AgentSettings } from './SettingsAgent'
import { PluginSettings } from './SettingsPlugins'
import { FileColorSettings } from './SettingsColors'

const TABS = ['general', 'agent', 'plugins'] as const
type Tab = (typeof TABS)[number]
const TAB_TITLES: Record<Tab, string> = { general: 'General', agent: 'Agent', plugins: 'Plugins' }
import { removedProviders } from './lib/agent'
import { EDITOR_COMMANDS, EDITOR_NAMES, editorFolder, editorFor, editorForProgram, savedEditor, type EditorSetting } from './lib/editors'

type FontKeys =
  | 'listFontFamily'
  | 'listFontSize'
  | 'showIcons'
  | 'showHidden'
  | 'hotlistFolders'
  | 'deleteToRecycleBin'
  | 'editor'
  | 'editorInTerminal'
  | 'terminalFontFamily'
  | 'terminalFontSize'
  | 'terminalLineHeight'
  | 'agent'
  | 'toolbarStyle'
  | 'showFkeyBar'
  | 'appTheme'
  | 'syntaxTheme'
  | 'selectionColor'
  | 'disabledPlugins'
  | 'usage'
  | 'logLevel'
type Draft = Pick<Config, FontKeys>
type NumKey = 'listFontSize' | 'terminalFontSize' | 'terminalLineHeight'

/**
 * Number input that lets you type freely ("1" on the way to "17") and only applies values inside
 * the limits; on blur it shows the applied value again.
 */
function NumberField(props: {
  value: number
  limits: readonly [number, number]
  step: number
  unit: string
  accel: string
  onValue: (v: number) => void
}): React.JSX.Element {
  const { value, limits, step, unit, accel, onValue } = props
  const [text, setText] = useState(String(value))
  const [lo, hi] = limits
  return (
    <>
      <input
        className="input input-num"
        data-accel={accel}
        type="number"
        min={lo}
        max={hi}
        step={step}
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          const v = Number(e.target.value)
          if (e.target.value !== '' && Number.isFinite(v) && v >= lo && v <= hi) onValue(v)
        }}
        onBlur={() => setText(String(value))}
      />
      <span className="settings-unit">{unit}</span>
    </>
  )
}

const pick = (c: Config): Draft => ({
  listFontFamily: c.listFontFamily,
  listFontSize: c.listFontSize,
  showIcons: c.showIcons,
  showHidden: c.showHidden,
  hotlistFolders: c.hotlistFolders,
  deleteToRecycleBin: c.deleteToRecycleBin,
  editor: c.editor,
  editorInTerminal: c.editorInTerminal,
  terminalFontFamily: c.terminalFontFamily,
  terminalFontSize: c.terminalFontSize,
  terminalLineHeight: c.terminalLineHeight,
  agent: c.agent,
  toolbarStyle: c.toolbarStyle,
  showFkeyBar: c.showFkeyBar,
  appTheme: c.appTheme,
  syntaxTheme: c.syntaxTheme,
  selectionColor: c.selectionColor,
  disabledPlugins: c.disabledPlugins,
  usage: c.usage,
  logLevel: c.logLevel,
})

const USAGE_LABELS: Record<Usage, string> = {
  '': 'Not chosen yet',
  personal: 'Personal use (free)',
  business: `At work (business licence, ${EVALUATION_DAYS}-day evaluation)`,
}

const APP_THEME_LABELS: Record<AppTheme, string> = {
  system: 'System (default)',
  light: 'Light',
  dark: 'Dark',
}

const SYNTAX_THEME_LABELS: Record<SyntaxTheme, string> = {
  powershell: 'PowerShell (terminal colours)',
  'vs-dark': 'Visual Studio dark (vs-dark)',
  vs: 'Visual Studio light (vs)',
}

const LOG_LEVEL_LABELS: Record<LogLevel, string> = {
  off: 'Off',
  error: 'Errors',
  warn: 'Errors and warnings',
  info: 'Normal (default)',
  debug: 'Detailed (every request)',
}

const SELECTION_COLOR_LABELS: Record<SelectionColor, string> = {
  yellow: 'Yellow (default)',
  orange: 'Orange',
  red: 'Red',
  pink: 'Pink',
  purple: 'Purple',
  green: 'Green',
  blue: 'Cyan (as the cursor)',
}

const SUGGESTED = ['Stack Sans Text', 'Caskaydia Cove', 'CaskaydiaCove Nerd Font', 'Cascadia Code', 'Cascadia Mono', 'Consolas', 'Segoe UI', 'Segoe UI Variable', 'Arial']

interface LocalFont {
  family: string
}

/**
 * The installed font families: Windows' list from the bridge (fonts installed for the user too), plus the
 * Local Font Access API's typographic names when Chromium grants it (it wants a user gesture, so often not).
 */
async function installedFonts(): Promise<string[]> {
  const q = (window as unknown as { queryLocalFonts?: () => Promise<LocalFont[]> }).queryLocalFonts
  const [gdi, local] = await Promise.all([
    window.pc.request('fonts', {}).catch(() => [] as string[]),
    q ? q().then((fonts) => fonts.map((f) => f.family)).catch(() => [] as string[]) : Promise.resolve([] as string[]),
  ])
  const seen = new Map<string, string>()
  for (const name of [...gdi, ...local]) if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name)
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
}

/**
 * The licence key (#56): registered at once (the app checks it and keeps it in licence.key), not on Save. Enter in
 * the key field registers instead of saving the settings; Remove asks once more.
 */
function LicenceKey({ onRegistered }: { onRegistered: () => void }): React.JSX.Element {
  const licence = useStore((s) => s.licence)
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)

  const register = (): void => {
    if (!text.trim()) return
    store.setLicence(text).then(
      () => {
        setText('')
        setError('')
        onRegistered()
      },
      (e: unknown) => setError(String(e).replace(/^Error: /, '')),
    )
  }

  if (licence) {
    const note = coverageText(licence)
    return (
      <div className="settings-row settings-licence">
        <span>Licence</span>
        <div>
          <p>{licenceText({ kind: 'licensed', licence })}</p>
          <p className="settings-hint">
            {licence.id} · issued {licence.issued}
            {note && ` · ${note}`}
          </p>
          <button
            type="button"
            className="btn"
            onClick={() => (confirmRemove ? void store.removeLicence().catch((e: Error) => setError(e.message)) : setConfirmRemove(true))}
            onBlur={() => setConfirmRemove(false)}
          >
            {confirmRemove ? 'Remove: click again' : 'Remove licence key'}
          </button>
          {error && <p className="settings-hint is-error">{error}</p>}
        </div>
      </div>
    )
  }
  return (
    <div className="settings-row settings-licence">
      <label htmlFor="licence-key">
        <Mn>Licenc&e key</Mn>
      </label>
      <div>
        <div className="settings-licence-input">
          <input
            id="licence-key"
            className="input"
            data-accel="e"
            placeholder="PCMD1-…"
            spellCheck={false}
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              setError('')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                register()
              }
            }}
          />
          <button type="button" className="btn" disabled={!text.trim()} onClick={register}>
            Register
          </button>
        </div>
        {error ? <p className="settings-hint is-error">{error}</p> : <p className="settings-hint">From the mail with your business licence. It is checked here; nothing is sent.</p>}
      </div>
    </div>
  )
}

export function Settings({ close }: { close: () => void }): React.JSX.Element {
  // Snapshot taken once when the dialog opens; Cancel restores it.
  const [original] = useState<Draft>(() => pick(store.get().config))
  const [draft, setDraft] = useState<Draft>(original)
  const [fonts, setFonts] = useState<string[]>(SUGGESTED)
  const [tab, setTab] = useState<Tab>(() => store.settingsTab)
  const [historyNote, setHistoryNote] = useState('')
  // The agent settings saved for a connection test, and keys stored while the dialog is open: Cancel undoes both.
  const savedForTest = useRef(false)
  const keysStored = useRef(new Set<string>())

  // The first control of the shown tab has the keyboard, on opening and after every tab switch (the
  // focused control of the other tab is gone; without this the form would get no keys).
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => {
    const target = form.current?.querySelector<HTMLElement>('.settings-body input, .settings-body select, .settings-body button') ?? form.current
    target?.focus()
  }, [tab])

  useEffect(() => {
    // Suggestions that are not installed (the bundled Stack Sans Text, a local Caskaydia Cove) stay first.
    void installedFonts().then((list) => {
      if (!list.length) return
      const have = new Set(list.map((f) => f.toLowerCase()))
      setFonts([...SUGGESTED.filter((f) => !have.has(f.toLowerCase())), ...list])
    })
  }, [])

  const update = <K extends FontKeys>(key: K, value: Draft[K]): void => {
    const next = { ...draft, [key]: value }
    setDraft(next)
    store.previewConfig(next)
  }

  /** Not previewed: F4 cannot run while the dialog is open. */
  const setEditor = (editor: EditorSetting): void => setDraft((d) => ({ ...d, ...editor }))
  const browseEditor = async (): Promise<void> => {
    const path = await store.browsePath(false, editorFolder(draft.editor), true)
    if (path !== null) setEditor(editorForProgram(path))
  }

  const numField = (key: NumKey, unit: string, step: number, accel: string): React.JSX.Element => (
    <NumberField value={draft[key]} limits={LIMITS[key]} step={step} unit={unit} accel={accel} onValue={(v) => update(key, v)} />
  )

  /** Removes the stored keys of providers that are not in `kept`: removed ones, and new ones not kept. */
  const dropKeys = (kept: AgentProvider[], before: AgentProvider[]): void => {
    const added = [...keysStored.current].filter((id) => !kept.some((p) => p.id === id))
    for (const id of new Set([...removedProviders(before, kept), ...added])) void window.pc.agentSetSecret(id, '').catch(() => undefined)
  }

  const cancel = (): void => {
    store.previewConfig(original)
    if (savedForTest.current) void window.pc.saveConfig({ agent: original.agent }).catch(() => undefined)
    dropKeys(original.agent.providers, [])
    store.settingsTab = tab
    close()
  }

  const save = (): void => {
    dropKeys(draft.agent.providers, original.agent.providers)
    store.settingsTab = tab
    close()
    const pluginsChanged = draft.disabledPlugins.join('|') !== original.disabledPlugins.join('|')
    // Switching to business starts the evaluation (once).
    void store.saveConfig({ ...draft, ...savedEditor(draft), ...usagePatch(draft.usage, store.get().config, new Date()) }).then(() => {
      if (pluginsChanged) store.dispatch('reloadPlugins')
    })
  }

  return (
    <form
      ref={form}
      tabIndex={-1}
      className="settings"
      onSubmit={(e) => {
        e.preventDefault()
        save()
      }}
      onKeyDown={(e) => {
        if (e.ctrlKey && e.key === 'Tab') {
          e.preventDefault()
          setTab((t) => TABS[(TABS.indexOf(t) + (e.shiftKey ? TABS.length - 1 : 1)) % TABS.length])
          return
        }
        if (handleAccel(e)) return
        if (e.key === 'Escape') {
          e.preventDefault()
          cancel()
        }
      }}
    >

      <div className="settings-tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            className={`settings-tab${tab === t ? ' is-active' : ''}`}
            title="Ctrl+Tab switches"
            onClick={() => setTab(t)}
          >
            {TAB_TITLES[t]}
          </button>
        ))}
      </div>

      <div className="settings-body">
        {tab === 'plugins' && (
          <PluginSettings
            plugins={store.get().plugins}
            disabled={draft.disabledPlugins}
            onChange={(disabled) => update('disabledPlugins', disabled)}
            onOpenFolder={() => store.dispatch('openPlugins')}
            onInstallSkill={() => {
              cancel()
              store.dispatch('install-skill')
            }}
          />
        )}
        {tab === 'agent' && (
          <AgentSettings
            value={draft.agent}
            onChange={(agent) => update('agent', agent)}
            saveForTest={async (agent) => {
              savedForTest.current = true
              await window.pc.saveConfig({ agent })
            }}
            onKeyStored={(id) => keysStored.current.add(id)}
            onViewDefault={() => {
              cancel()
              store.dispatch('viewAgentInstructions')
            }}
          />
        )}
        {tab === 'general' && (
          <>
            <fieldset className="settings-group">
              <legend>File list</legend>
              <label className="settings-row">
                <Mn>&Font</Mn>
                <Combo
                  accel="f"
                  options={fonts}
                  fontPreview
                  placeholder="Stack Sans Text (default)"
                  value={draft.listFontFamily}
                  onChange={(v) => update('listFontFamily', v)}
                />
              </label>
              <label className="settings-row">
                <Mn>&Size</Mn>
                {numField('listFontSize', 'px', 1, 's')}
              </label>
              <label className="settings-check">
                <input type="checkbox" className="checkbox" data-accel="i" checked={draft.showIcons} onChange={(e) => update('showIcons', e.target.checked)} />
                <Mn>File &icons</Mn>
              </label>
              <label className="settings-row" title="Selected items in the panels, the gallery and the list popup. Cyan marks the focus and the cursor.">
                <Mn>Selection c&olour</Mn>
                <span className="settings-swatch-row">
                  <span className={`settings-swatch sel-${draft.selectionColor}`} aria-hidden />
                  <select
                    className="input"
                    data-accel="o"
                    value={draft.selectionColor}
                    onChange={(e) => update('selectionColor', e.target.value as SelectionColor)}
                  >
                    {SELECTION_COLORS.map((c) => (
                      <option key={c} value={c}>
                        {SELECTION_COLOR_LABELS[c]}
                      </option>
                    ))}
                  </select>
                </span>
              </label>
              <label className="settings-check">
                <input type="checkbox" className="checkbox" data-accel="h" checked={draft.showHidden} onChange={(e) => update('showHidden', e.target.checked)} />
                <Mn>&Hidden files and folders</Mn>
              </label>
              <label className="settings-check">
                <input
                  type="checkbox"
                  className="checkbox"
                  data-accel="l"
                  checked={draft.hotlistFolders}
                  onChange={(e) => update('hotlistFolders', e.target.checked)}
                />
                <Mn>Common folders in the hot&list</Mn>
              </label>
            </fieldset>

            <FileColorSettings
              leave={(run) => {
                cancel()
                run()
              }}
            />

            <fieldset className="settings-group">
              <legend>Window</legend>
              <label className="settings-row" title="System follows Windows' app mode. The terminal and the agent pane are always dark.">
                <Mn>Colour &mode</Mn>
                <select className="input" data-accel="m" value={draft.appTheme} onChange={(e) => update('appTheme', e.target.value as AppTheme)}>
                  {APP_THEMES.map((t) => (
                    <option key={t} value={t}>
                      {APP_THEME_LABELS[t]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="settings-row" title="The buttons are defined in keys.ps1 (Add-PcToolbarItem); right click the toolbar to switch.">
                <Mn>&Toolbar</Mn>
                <select className="input" data-accel="t" value={draft.toolbarStyle} onChange={(e) => update('toolbarStyle', e.target.value as ToolbarStyle)}>
                  {TOOLBAR_STYLES.map((s) => (
                    <option key={s} value={s}>
                      {TOOLBAR_STYLE_LABELS[s]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="settings-check" title="The bar of function keys (F1, F3–F8…) at the bottom of the window.">
                <input
                  type="checkbox"
                  className="checkbox"
                  data-accel="k"
                  checked={draft.showFkeyBar}
                  onChange={(e) => update('showFkeyBar', e.target.checked)}
                />
                <Mn>Function &key bar</Mn>
              </label>
            </fieldset>

            <fieldset className="settings-group">
              <legend>Licence</legend>
              <label className="settings-row" title="Free for personal use; use at work needs a business licence after the evaluation. Nothing is limited or sent anywhere.">
                <Mn>&Use</Mn>
                <select className="input" data-accel="u" value={draft.usage} onChange={(e) => update('usage', e.target.value as Usage)}>
                  {USAGES.filter((u) => u !== '' || original.usage === '').map((u) => (
                    <option key={u} value={u} disabled={u === ''}>
                      {USAGE_LABELS[u]}
                    </option>
                  ))}
                </select>
              </label>
              <LicenceKey onRegistered={() => update('usage', 'business')} />
            </fieldset>

            <fieldset className="settings-group">
              <legend>Code</legend>
              <label className="settings-row" title="Highlighted code in the F3 viewer and the agent pane. PowerShell uses PSReadLine's colours (Set-PSReadLineOption -Colors) on the window's background.">
                <Mn>S&yntax colours</Mn>
                <select className="input" data-accel="y" value={draft.syntaxTheme} onChange={(e) => update('syntaxTheme', e.target.value as SyntaxTheme)}>
                  {SYNTAX_THEMES.map((t) => (
                    <option key={t} value={t}>
                      {SYNTAX_THEME_LABELS[t]}
                    </option>
                  ))}
                </select>
              </label>
            </fieldset>

            <fieldset className="settings-group">
              <legend>Operations</legend>
              <div className="settings-row">
                <label htmlFor="settings-editor">
                  <Mn>Te&xt editor</Mn>
                </label>
                <Combo
                  id="settings-editor"
                  accel="x"
                  options={EDITOR_COMMANDS}
                  labels={EDITOR_NAMES}
                  placeholder="Notepad (default)"
                  title="Opens files with F4. A PowerShell command; {path} is replaced by the quoted path of the file, {line} by the line to open at (from Go to file; left out otherwise)."
                  value={draft.editor}
                  onChange={(v) => setEditor(editorFor(v, draft.editorInTerminal))}
                />
                <button type="button" className="btn" data-accel="b" title="Choose the editor's program" onClick={() => void browseEditor()}>
                  <Mn>&Browse…</Mn>
                </button>
              </div>
              <label className="settings-check" title="For editors without a window of their own (vim, nano, micro…): F4 moves the keyboard to the terminal.">
                <input
                  type="checkbox"
                  className="checkbox"
                  data-accel="v"
                  checked={draft.editorInTerminal}
                  onChange={(e) => setEditor({ editor: draft.editor, editorInTerminal: e.target.checked })}
                />
                <Mn>Editor runs in the terminal (&vim, nano…)</Mn>
              </label>
              <label className="settings-check" title="Shift+F8 / Shift+Del always does the opposite.">
                <input
                  type="checkbox"
                  className="checkbox"
                  data-accel="d"
                  checked={draft.deleteToRecycleBin}
                  onChange={(e) => update('deleteToRecycleBin', e.target.checked)}
                />
                <Mn>F8/Del &deletes to Recycle Bin (Shift=directly)</Mn>
              </label>
            </fieldset>

            <fieldset className="settings-group">
              <legend>Terminal</legend>
              <label className="settings-row">
                <Mn>Fo&nt</Mn>
                <Combo
                  accel="n"
                  options={fonts}
                  fontPreview
                  placeholder="Cascadia Mono (default)"
                  value={draft.terminalFontFamily}
                  onChange={(v) => update('terminalFontFamily', v)}
                />
              </label>
              <label className="settings-row">
                <Mn>Si&ze</Mn>
                {numField('terminalFontSize', 'px', 1, 'z')}
              </label>
              <label className="settings-row">
                <Mn>&Line height</Mn>
                {numField('terminalLineHeight', '× font size', 0.05, 'l')}
              </label>
            </fieldset>

            <fieldset className="settings-group">
              <legend>Log</legend>
              <label className="settings-row" title="For analysing errors. It stays on this computer and never holds paths, file names, commands, terminal text or keys.">
                <Mn>Lo&g level</Mn>
                <select className="input" data-accel="g" value={draft.logLevel} onChange={(e) => update('logLevel', e.target.value as LogLevel)}>
                  {LOG_LEVELS.map((l) => (
                    <option key={l} value={l}>
                      {LOG_LEVEL_LABELS[l]}
                    </option>
                  ))}
                </select>
              </label>
              <div className="settings-row">
                <span>Kept 30 days</span>
                <button type="button" className="btn" data-accel="w" onClick={() => store.dispatch('openLogs')}>
                  <Mn>Sho&w log folder</Mn>
                </button>
              </div>
            </fieldset>

            <fieldset className="settings-group">
              <legend>Go to file</legend>
              <div className="settings-row" title="Go to file (Ctrl+G) shows files you opened first and ranks them higher. The list stays on this computer; openings older than 30 days are forgotten.">
                <span>Recently opened files</span>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    void store.run(CLEAR_FILE_HISTORY).then((ok) => setHistoryNote(ok ? 'Cleared' : 'Not cleared'))
                  }
                >
                  {historyNote || 'Clear history'}
                </button>
              </div>
            </fieldset>

            <p className="settings-hint">Changes preview live. The hotlist and start folders live in config.json, keys in keys.ps1.</p>
          </>
        )}
      </div>

      <div className="dialog-actions">
        <button
          type="button"
          className="btn btn-ghost"
          data-accel="c"
          onClick={() => {
            cancel()
            void window.pc.openConfig()
          }}
        >
          <Mn>Open &config.json</Mn>
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          data-accel="a"
          onClick={() => {
            cancel()
            store.dispatch('about')
          }}
        >
          <Mn>&About</Mn>
        </button>
        <span className="spacer" />
        <button type="button" className="btn" onClick={cancel}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary">
          Save
        </button>
      </div>
    </form>
  )
}
