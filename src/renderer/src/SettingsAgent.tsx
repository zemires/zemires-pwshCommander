// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useState } from 'react'
import { AGENT_LIMITS, checkEndpoint, COPILOT_AUTO, DEFAULT_CONTEXT_LENGTH, ownsLoop, PROVIDER_DEFAULTS, type AgentConfig, type AgentProvider, type ProviderKind } from '@shared/agent'
import { ipcError, newProviderId } from './lib/agent'
import { Mn } from './Accel'
import { Combo } from './Combo'
import { CopilotSettings } from './SettingsCopilot'

/** Settings → Agent → Explain (#174): the excerpt size, the exclusion list, the consent list, the cache. */
function ExplainSettings({ value, set }: { value: AgentConfig; set: (patch: Partial<AgentConfig>) => void }): React.JSX.Element {
  const [lo, hi] = AGENT_LIMITS.explainMaxBytes
  const [kb, setKb] = useState(String(Math.round(value.explainMaxBytes / 1024)))
  const [callsLo, callsHi] = AGENT_LIMITS.explainMaxCalls
  const [calls, setCalls] = useState(String(value.explainMaxCalls))
  const [filesLo, filesHi] = AGENT_LIMITS.explainMaxFiles
  const [files, setFiles] = useState(String(value.explainMaxFiles))
  const [exclude, setExclude] = useState(value.explainExclude.join('\n'))
  const [cleared, setCleared] = useState('')
  return (
    <>
      <h3 className="settings-subhead">Explain (Ctrl+Shift+F3)</h3>
      <label className="settings-row" title="How much of a file's content goes to the agent with its facts.">
        Content sent (KB)
        <input
          className="input input-num"
          type="number"
          min={lo / 1024}
          max={hi / 1024}
          value={kb}
          onChange={(e) => {
            setKb(e.target.value)
            const v = Math.round(Number(e.target.value) * 1024)
            if (Number.isFinite(v) && v >= lo && v <= hi) set({ explainMaxBytes: v })
          }}
        />
      </label>
      <label className="settings-row" title="Model calls per file at most: a workbook's sheets, a long document's parts and the files the agent reads count too.">
        Calls per file
        <input
          className="input input-num"
          type="number"
          min={callsLo}
          max={callsHi}
          value={calls}
          onChange={(e) => {
            setCalls(e.target.value)
            const v = Math.round(Number(e.target.value))
            if (Number.isFinite(v) && v >= callsLo && v <= callsHi) set({ explainMaxCalls: v })
          }}
        />
      </label>
      <label className="settings-row" title="Files explained at a time; more show their facts only. Several get a short overall summary too.">
        Files at a time
        <input
          className="input input-num"
          type="number"
          min={filesLo}
          max={filesHi}
          value={files}
          onChange={(e) => {
            setFiles(e.target.value)
            const v = Math.round(Number(e.target.value))
            if (Number.isFinite(v) && v >= filesLo && v <= filesHi) set({ explainMaxFiles: v })
          }}
        />
      </label>
      <label
        className="settings-check"
        title="Photos and images go to the agent too (scaled down to 1568 px), for providers that take them. A model that does not gets none for the rest of the session."
      >
        <input type="checkbox" className="checkbox" checked={value.explainVision} onChange={(e) => set({ explainVision: e.target.checked })} />
        Send images (vision)
      </label>
      <label className="settings-row settings-row-top" title="Wildcards on the name or the full path, one per line: such files show their facts only.">
        Never send
        <textarea
          className="input explain-exclude"
          rows={4}
          spellCheck={false}
          value={exclude}
          onChange={(e) => {
            setExclude(e.target.value)
            set({ explainExclude: e.target.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) })
          }}
        />
      </label>
      <div className="agent-test">
        <button
          type="button"
          className="btn btn-ghost"
          disabled={value.explainConsent.length === 0}
          title="Explain asks again before it sends a file to a provider"
          onClick={() => set({ explainConsent: [] })}
        >
          Ask again before sending
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() =>
            void window.pc.explainCacheClear().then(
              () => setCleared('Cache cleared'),
              (e: unknown) => setCleared(ipcError(e)),
            )
          }
        >
          Clear explain cache
        </button>
        {cleared && <span className="settings-hint">{cleared}</span>}
      </div>
    </>
  )
}

/** Ollama's context length; empty = the app's default. Mounted per provider, so its text starts from that one's value. */
function ContextLength({ value, set }: { value: number | undefined; set: (v: number | undefined) => void }): React.JSX.Element {
  const [lo, hi] = AGENT_LIMITS.contextLength
  const [text, setText] = useState(value === undefined ? '' : String(value))
  return (
    <label
      className="settings-row"
      title="Tokens the model is loaded with. The agent's instructions and tools take about 10,000 of them; more needs more graphics memory. Ollama uses at most what the model supports."
    >
      <Mn>Conte&xt length</Mn>
      <input
        className="input input-num"
        data-accel="x"
        type="number"
        min={lo}
        max={hi}
        step={1024}
        value={text}
        placeholder={String(DEFAULT_CONTEXT_LENGTH)}
        onChange={(e) => {
          setText(e.target.value)
          const v = Math.round(Number(e.target.value))
          if (e.target.value === '') set(undefined)
          else if (v >= lo && v <= hi) set(v)
        }}
      />
    </label>
  )
}

const ADD_KINDS = Object.keys(PROVIDER_DEFAULTS) as ProviderKind[]

function endpointError(p: AgentProvider): string | null {
  if (ownsLoop(p.kind)) return null
  if (!p.baseUrl.trim()) return 'Enter the endpoint URL.'
  try {
    checkEndpoint(p.baseUrl)
    return null
  } catch (e) {
    return (e as Error).message
  }
}

function uniqueName(name: string, providers: AgentProvider[]): string {
  const names = new Set(providers.map((p) => p.name.toLowerCase()))
  if (!names.has(name.toLowerCase())) return name
  let n = 2
  while (names.has(`${name} ${n}`.toLowerCase())) n++
  return `${name} ${n}`
}

export interface AgentSettingsProps {
  value: AgentConfig
  onChange: (next: AgentConfig) => void
  /** Saves the providers before a test: main tests the saved configuration. */
  saveForTest: (agent: AgentConfig) => Promise<void>
  /** A key was stored for this provider id while the dialog is open. */
  onKeyStored: (id: string) => void
  /** Closes Settings (as Cancel) and shows the shipped instructions in the viewer. */
  onViewDefault: () => void
}

/** Settings → Agent: providers, their keys (write-only), the model in use and the options. */
export function AgentSettings({ value, onChange, saveForTest, onKeyStored, onViewDefault }: AgentSettingsProps): React.JSX.Element {
  const [selected, setSelected] = useState(value.provider || value.providers[0]?.id || '')
  const [addKind, setAddKind] = useState<ProviderKind>('openai')
  const [keys, setKeys] = useState<Record<string, boolean>>({})
  const [key, setKey] = useState('')
  const [test, setTest] = useState<{ id: string; text: string; ok: boolean } | null>(null)
  const [models, setModels] = useState<Record<string, string[]>>({})
  const [tempText, setTempText] = useState(value.temperature === null ? '' : String(value.temperature))

  const refreshKeys = (): void => {
    void window.pc.agentSecretStatus().then(setKeys).catch(() => undefined)
  }
  useEffect(refreshKeys, [])
  const p = value.providers.find((x) => x.id === selected)
  const set = (patch: Partial<AgentConfig>): void => onChange({ ...value, ...patch })
  const setProvider = (patch: Partial<AgentProvider>): void => {
    if (p) set({ providers: value.providers.map((x) => (x.id === p.id ? { ...x, ...patch } : x)) })
  }

  const add = (): void => {
    const d = PROVIDER_DEFAULTS[addKind]
    const np: AgentProvider = { id: newProviderId(addKind, value.providers), kind: addKind, name: uniqueName(d.name, value.providers), baseUrl: d.baseUrl }
    if (addKind === 'azure') np.apiVersion = ''
    // Copilot's "auto" works on every plan.
    const model = !value.provider && addKind === 'copilot' && !value.model ? { model: COPILOT_AUTO } : {}
    set({ providers: [...value.providers, np], provider: value.provider || np.id, ...model })
    setSelected(np.id)
    setKey('')
    setTest(null)
  }

  const remove = (): void => {
    if (!p) return
    const rest = value.providers.filter((x) => x.id !== p.id)
    set({ providers: rest, provider: value.provider === p.id ? (rest[0]?.id ?? '') : value.provider })
    setSelected(rest[0]?.id ?? '')
    setTest(null)
  }

  const storeKey = async (k: string): Promise<void> => {
    if (!p) return
    try {
      await window.pc.agentSetSecret(p.id, k)
      if (k) onKeyStored(p.id)
      setKey('')
      setTest({ id: p.id, ok: true, text: k ? 'Key stored (encrypted).' : 'Key removed.' })
    } catch (e) {
      setTest({ id: p.id, ok: false, text: (e as Error).message })
    }
    refreshKeys()
  }

  const runTest = async (): Promise<void> => {
    if (!p) return
    setTest({ id: p.id, ok: true, text: 'Testing…' })
    try {
      await saveForTest(value)
      const r = await window.pc.agentTest(p.id)
      if (r.ok) setModels((m) => ({ ...m, [p.id]: r.models }))
      // Copilot's list starts with "auto".
      const n = r.models.length - (ownsLoop(p.kind) ? 1 : 0)
      const text = ownsLoop(p.kind) ? `OK · auto and ${n} model${n === 1 ? '' : 's'}` : `OK · ${n} model${n === 1 ? '' : 's'}`
      setTest({ id: p.id, ok: r.ok, text: r.ok ? text : (r.error ?? 'Failed') })
    } catch (e) {
      setTest({ id: p.id, ok: false, text: (e as Error).message })
    }
  }

  const needsKey = p ? PROVIDER_DEFAULTS[p.kind].needsKey : false
  const urlError = p ? endpointError(p) : null
  const testRow = p && (
    <div className="agent-test">
      <button type="button" className="btn" data-accel="t" disabled={!!urlError} onClick={() => void runTest()}>
        <Mn>&Test connection</Mn>
      </button>
      {test?.id === p.id && <span className={`settings-hint${test.ok ? '' : ' is-error'}`}>{test.text}</span>}
    </div>
  )
  const inUseModels = models[value.provider] ?? []
  const [tLo, tHi] = AGENT_LIMITS.temperature

  return (
    <>
      <fieldset className="settings-group">
        <legend>Providers</legend>
        <div className="agent-providers">
          <select
            className="input agent-provider-list"
            data-accel="r"
            size={Math.max(3, Math.min(6, value.providers.length))}
            value={selected}
            aria-label="Providers"
            onChange={(e) => {
              setSelected(e.target.value)
              setKey('')
              setTest(null)
            }}
          >
            {value.providers.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name} — {PROVIDER_DEFAULTS[x.kind].name}
                {keys[x.id] ? ' · key stored' : PROVIDER_DEFAULTS[x.kind].needsKey ? ' · no key' : ''}
                {x.id === value.provider ? ' · in use' : ''}
              </option>
            ))}
          </select>
          <div className="agent-provider-add">
            <select className="input" value={addKind} aria-label="Kind of provider to add" onChange={(e) => setAddKind(e.target.value as ProviderKind)}>
              {ADD_KINDS.map((k) => (
                <option key={k} value={k}>
                  {PROVIDER_DEFAULTS[k].name}
                </option>
              ))}
            </select>
            <button type="button" className="btn" data-accel="o" onClick={add}>
              <Mn>Add pr&ovider</Mn>
            </button>
            <button type="button" className="btn" disabled={!p} onClick={remove}>
              Remove
            </button>
          </div>
        </div>
        {value.providers.length === 0 && (
          <p className="settings-hint">Add a provider: OpenAI, Claude, Azure AI Foundry, Ollama, GitHub Copilot or any OpenAI-compatible server.</p>
        )}

        {p && (
          <>
            <label className="settings-row">
              <Mn>&Name</Mn>
              <input className="input" data-accel="n" value={p.name} spellCheck={false} onChange={(e) => setProvider({ name: e.target.value })} />
            </label>
            {ownsLoop(p.kind) && <CopilotSettings test={testRow} />}
          </>
        )}
        {p && !ownsLoop(p.kind) && (
          <>
            <label className="settings-row">
              <Mn>&Base URL</Mn>
              <input
                className="input"
                data-accel="b"
                value={p.baseUrl}
                placeholder={PROVIDER_DEFAULTS[p.kind].baseUrl || 'https://…'}
                spellCheck={false}
                onChange={(e) => setProvider({ baseUrl: e.target.value.trim() })}
              />
            </label>
            {urlError && <p className="settings-hint is-error">{urlError}</p>}
            {p.kind === 'azure' && (
              <>
                <label className="settings-row" title="For Azure OpenAI deployments (…/openai/deployments/<name>). Leave empty for the model inference endpoint.">
                  <Mn>&Deployment</Mn>
                  <input className="input" data-accel="d" value={p.deployment ?? ''} spellCheck={false} onChange={(e) => setProvider({ deployment: e.target.value.trim() })} />
                </label>
                <label className="settings-row">
                  <Mn>API &version</Mn>
                  <input
                    className="input"
                    data-accel="v"
                    value={p.apiVersion ?? ''}
                    placeholder="2024-10-21"
                    spellCheck={false}
                    onChange={(e) => setProvider({ apiVersion: e.target.value.trim() })}
                  />
                </label>
              </>
            )}
            {p.kind === 'ollama' && <ContextLength key={p.id} value={p.contextLength} set={(contextLength) => setProvider({ contextLength })} />}
            <label className="settings-row" title="Stored encrypted with Windows (DPAPI), never in config.json. It cannot be read back here.">
              <Mn>API &key</Mn>
              <input
                className="input"
                data-accel="k"
                type="password"
                autoComplete="off"
                value={key}
                placeholder={keys[p.id] ? 'stored — type to replace' : needsKey ? 'not stored' : 'optional'}
                onChange={(e) => setKey(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    if (key) void storeKey(key)
                  }
                }}
              />
              <span className="agent-key-buttons">
                <button type="button" className="btn" disabled={!key} onClick={() => void storeKey(key)}>
                  Save key
                </button>
                {keys[p.id] && (
                  <button type="button" className="btn btn-ghost" onClick={() => void storeKey('')}>
                    Clear
                  </button>
                )}
              </span>
            </label>
            {testRow}
          </>
        )}
      </fieldset>

      <fieldset className="settings-group">
        <legend>Agent</legend>
        <label className="settings-row">
          <Mn>Provider in &use</Mn>
          <select className="input" data-accel="u" value={value.provider} onChange={(e) => set({ provider: e.target.value })}>
            {!value.provider && <option value="">(none)</option>}
            {value.providers.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
        <label className="settings-row" title="Test the provider to fill the list; any model id can be typed.">
          <Mn>&Model</Mn>
          <Combo accel="m" options={inUseModels} value={value.model} onChange={(v) => set({ model: v.trim() })} />
        </label>
        <label className="settings-row" title="Model calls per message; tools count as steps.">
          <Mn>Max &steps</Mn>
          <input
            className="input input-num"
            data-accel="s"
            type="number"
            min={AGENT_LIMITS.maxSteps[0]}
            max={AGENT_LIMITS.maxSteps[1]}
            value={value.maxSteps}
            onChange={(e) => {
              const v = Math.round(Number(e.target.value))
              if (v >= AGENT_LIMITS.maxSteps[0] && v <= AGENT_LIMITS.maxSteps[1]) set({ maxSteps: v })
            }}
          />
        </label>
        <label className="settings-row" title="Empty: the model's default.">
          <Mn>Tem&perature</Mn>
          <input
            className="input input-num"
            data-accel="p"
            type="number"
            min={tLo}
            max={tHi}
            step={0.1}
            value={tempText}
            placeholder="default"
            onChange={(e) => {
              setTempText(e.target.value)
              const v = Number(e.target.value)
              if (e.target.value === '') set({ temperature: null })
              else if (Number.isFinite(v) && v >= tLo && v <= tHi) set({ temperature: v })
            }}
          />
        </label>
        <label className="settings-check">
          <input type="checkbox" className="checkbox" data-accel="f" checked={value.errorHint} onChange={(e) => set({ errorHint: e.target.checked })} />
          <Mn>O&ffer the agent after a failed command</Mn>
        </label>
        <label className="settings-check" title="Off: the agent pane starts closed; the agent button in the terminal (or Ctrl+Shift+A) opens it.">
          <input type="checkbox" className="checkbox" checked={value.showOnStartup} onChange={(e) => set({ showOnStartup: e.target.checked })} />
          Show agent on startup
        </label>
        <ExplainSettings value={value} set={set} />

        <div className="agent-test">
          <button type="button" className="btn" data-accel="i" onClick={() => void window.pc.openAgentInstructions()}>
            <Mn>Edit my &instructions (agent.md)</Mn>
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            data-accel="w"
            onClick={onViewDefault}
          >
            <Mn>Vie&w default instructions</Mn>
          </button>
        </div>
        <label className="settings-row" title="Scripts the agent saves for reuse, listed in scripts.md there. Empty: the default folder.">
          <Mn>Scripts fo&lder</Mn>
          <input
            className="input"
            data-accel="l"
            value={value.scriptsPath}
            placeholder="%APPDATA%\pwshCommander\scripts"
            spellCheck={false}
            onChange={(e) => set({ scriptsPath: e.target.value })}
          />
        </label>
        <div className="agent-test">
          <button type="button" className="btn" data-accel="e" onClick={() => void window.pc.openAgentScripts().catch(() => undefined)}>
            <Mn>Op&en scripts folder</Mn>
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => void window.pc.openAgentScriptIndex().catch((e: unknown) => setTest({ id: '', ok: false, text: ipcError(e) }))}
          >
            Edit scripts.md
          </button>
          {test?.id === '' && <span className="settings-hint is-error">{test.text}</span>}
        </div>
      </fieldset>
    </>
  )
}

