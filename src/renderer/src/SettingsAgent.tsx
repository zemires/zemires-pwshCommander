import { useEffect, useRef, useState } from 'react'
import { AGENT_LIMITS, checkEndpoint, PROVIDER_DEFAULTS, type AgentConfig, type AgentProvider, type ProviderKind } from '@shared/agent'
import { ipcError, newProviderId } from './lib/agent'
import { Mn } from './Accel'

const ADD_KINDS = Object.keys(PROVIDER_DEFAULTS) as ProviderKind[]

function endpointError(p: AgentProvider): string | null {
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

  const [logins, setLogins] = useState<Record<string, string>>({})
  // A GitHub sign-in waiting for the user to enter the code on GitHub.
  const [gh, setGh] = useState<{ id: string; code: string; uri: string } | null>(null)
  const ghRunning = useRef(false)

  const refreshKeys = (): void => {
    void window.pc.agentSecretStatus().then(setKeys).catch(() => undefined)
    void window.pc.agentGithubLogins().then(setLogins).catch(() => undefined)
  }
  useEffect(refreshKeys, [])
  // Leaving Settings ends a sign-in still waiting for GitHub.
  useEffect(
    () => () => {
      if (ghRunning.current) window.pc.agentGithubCancel()
    },
    [],
  )

  const p = value.providers.find((x) => x.id === selected)
  const set = (patch: Partial<AgentConfig>): void => onChange({ ...value, ...patch })
  const setProvider = (patch: Partial<AgentProvider>): void => {
    if (p) set({ providers: value.providers.map((x) => (x.id === p.id ? { ...x, ...patch } : x)) })
  }

  const add = (): void => {
    const d = PROVIDER_DEFAULTS[addKind]
    const np: AgentProvider = { id: newProviderId(addKind, value.providers), kind: addKind, name: uniqueName(d.name, value.providers), baseUrl: d.baseUrl }
    if (addKind === 'azure') np.apiVersion = ''
    set({ providers: [...value.providers, np], provider: value.provider || np.id })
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

  const signIn = async (): Promise<void> => {
    if (!p) return
    const id = p.id
    setTest(null)
    ghRunning.current = true
    try {
      const c = await window.pc.agentGithubStart(id)
      setGh({ id, code: c.userCode, uri: c.verificationUri })
      void window.pc.openUrl(c.verificationUri)
      const login = await window.pc.agentGithubWait(id)
      onKeyStored(id)
      setTest({ id, ok: true, text: `Signed in as ${login}: its token is stored as the key (encrypted).` })
    } catch (e) {
      setTest({ id, ok: false, text: ipcError(e) })
    } finally {
      ghRunning.current = false
      setGh((g) => (g?.id === id ? null : g))
      refreshKeys()
    }
  }

  const cancelSignIn = (): void => window.pc.agentGithubCancel()

  const runTest = async (): Promise<void> => {
    if (!p) return
    setTest({ id: p.id, ok: true, text: 'Testing…' })
    try {
      await saveForTest(value)
      const r = await window.pc.agentTest(p.id)
      if (r.ok) setModels((m) => ({ ...m, [p.id]: r.models }))
      setTest({ id: p.id, ok: r.ok, text: r.ok ? `OK · ${r.models.length} model${r.models.length === 1 ? '' : 's'}` : (r.error ?? 'Failed') })
    } catch (e) {
      setTest({ id: p.id, ok: false, text: (e as Error).message })
    }
  }

  const needsKey = p ? PROVIDER_DEFAULTS[p.kind].needsKey : false
  const urlError = p ? endpointError(p) : null
  const inUseModels = models[value.provider] ?? []
  const [tLo, tHi] = AGENT_LIMITS.temperature

  return (
    <>
      <datalist id="agent-models">
        {inUseModels.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>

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
                {logins[x.id] ? ` · ${logins[x.id]}` : keys[x.id] ? ' · key stored' : PROVIDER_DEFAULTS[x.kind].needsKey ? ' · no key' : ''}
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
        {value.providers.length === 0 && <p className="settings-hint">Add a provider: OpenAI, Claude, Azure AI Foundry, GitHub Models, Ollama or any OpenAI-compatible server.</p>}

        {p && (
          <>
            <label className="settings-row">
              <Mn>&Name</Mn>
              <input className="input" data-accel="n" value={p.name} spellCheck={false} onChange={(e) => setProvider({ name: e.target.value })} />
            </label>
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
            {p.kind === 'githubModels' && (
              <div className="settings-row">
                <span>GitHub</span>
                {gh?.id === p.id ? (
                  <span className="agent-github">
                    <code className="agent-github-code" title="Copied to the clipboard">
                      {gh.code}
                    </code>
                    <span className="settings-hint">copied: enter it on GitHub</span>
                    <button type="button" className="btn" onClick={() => void window.pc.openUrl(gh.uri)}>
                      Open GitHub
                    </button>
                    <button type="button" className="btn btn-ghost" onClick={cancelSignIn}>
                      Cancel
                    </button>
                  </span>
                ) : logins[p.id] ? (
                  <span className="agent-github">
                    <span>
                      Signed in as <b>{logins[p.id]}</b>
                    </span>
                    <button type="button" className="btn btn-ghost" onClick={() => void storeKey('')}>
                      Sign out
                    </button>
                  </span>
                ) : (
                  <span className="agent-github">
                    <button type="button" className="btn" data-accel="g" disabled={gh !== null} onClick={() => void signIn()}>
                      <Mn>Sign in with &GitHub</Mn>
                    </button>
                    <span className="settings-hint">or store a token with the "Models: read" permission below</span>
                  </span>
                )}
              </div>
            )}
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
            <div className="agent-test">
              <button type="button" className="btn" data-accel="t" disabled={!!urlError} onClick={() => void runTest()}>
                <Mn>&Test connection</Mn>
              </button>
              {test?.id === p.id && <span className={`settings-hint${test.ok ? '' : ' is-error'}`}>{test.text}</span>}
            </div>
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
          <input className="input" data-accel="m" list="agent-models" value={value.model} spellCheck={false} onChange={(e) => set({ model: e.target.value.trim() })} />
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

