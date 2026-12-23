// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// The agent: provider settings, chat messages and events shared by the agent (src/renderer/src/agent), the
// store and Rust (src-tauri/src/agent). Pure. API keys are never part of these types: Rust keeps them in
// secrets.json.

/** This computer: the only place an endpoint may be plain http. */
export const isLoopback = (url: URL): boolean => url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'

export type ProviderKind = 'anthropic' | 'openai' | 'azure' | 'ollama' | 'openaiCompatible' | 'copilot'

export const PROVIDER_DEFAULTS: Record<ProviderKind, { name: string; baseUrl: string; needsKey: boolean }> = {
  anthropic: { name: 'Claude', baseUrl: 'https://api.anthropic.com', needsKey: true },
  openai: { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', needsKey: true },
  azure: { name: 'Azure AI Foundry', baseUrl: '', needsKey: true },
  ollama: { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', needsKey: false },
  openaiCompatible: { name: 'OpenAI-compatible', baseUrl: '', needsKey: false },
  // No URL and no key: GitHub's runtime (downloaded on demand) talks to Copilot, signed in with its own device flow.
  copilot: { name: 'GitHub Copilot', baseUrl: '', needsKey: false },
}

/** A provider kind whose runtime runs the tool loop itself (src-tauri/src/agent/copilot): no URL, no key. */
export const ownsLoop = (kind: ProviderKind): boolean => kind === 'copilot'

/** Copilot's routing to a model it picks; offered as a model id besides the listed ones. */
export const COPILOT_AUTO = 'auto'

/** GitHub Copilot's runtime, downloaded on demand (RuntimeStatus in src-tauri/src/agent/copilot/runtime.rs). */
export type CopilotRuntime =
  | { state: 'missing'; version: string; size: number }
  | { state: 'outdated'; version: string; installed: string; size: number }
  | { state: 'installing'; received: number; total: number; verifying: boolean }
  | { state: 'ready'; version: string }

/** The runtime and the GitHub sign-in (CopilotStatus in copilot/mod.rs). */
export interface CopilotStatus {
  runtime: CopilotRuntime
  signedIn: boolean
  login: string | null
  /** The chat allowance, e.g. "Chat: 99.9% left of 200 a month, resets 2027-01-01". */
  quota: string | null
  error: string | null
}

/** The device code to enter on GitHub (SignInEvent in copilot/mod.rs); it is on the clipboard already. */
export interface CopilotCode {
  userCode: string
  verificationUri: string
  expiresIn: number
}

/** "118 MB" */
export const megabytes = (bytes: number): string => `${Math.round(bytes / 1_000_000)} MB`

const KINDS = Object.keys(PROVIDER_DEFAULTS) as ProviderKind[]

export interface AgentProvider {
  /** Stable id; secrets.json keys the API key by it. */
  id: string
  kind: ProviderKind
  name: string
  baseUrl: string
  /** Azure OpenAI: deployment name (then the URL is …/openai/deployments/<deployment>/…). */
  deployment?: string
  /** Azure OpenAI: api-version query parameter. */
  apiVersion?: string
  /** Ollama: tokens of context the model is loaded with (num_ctx); absent = DEFAULT_CONTEXT_LENGTH. */
  contextLength?: number
}

/**
 * Ollama's own default is as low as 4096 tokens on a GPU with little memory, and the agent's instructions, commands
 * and tools alone take about 10,000.
 */
export const DEFAULT_CONTEXT_LENGTH = 32_768

/** The context (tokens) the app asks the provider for; undefined when the provider decides. */
export const contextLengthOf = (p: AgentProvider): number | undefined => (p.kind === 'ollama' ? (p.contextLength ?? DEFAULT_CONTEXT_LENGTH) : undefined)

export interface AgentConfig {
  providers: AgentProvider[]
  /** Id of the provider in use. */
  provider: string
  model: string
  /** Most model calls for one user message. */
  maxSteps: number
  /** null = the provider's default. */
  temperature: number | null
  /** Show the "Ask agent" chip after a failed command. */
  errorHint: boolean
  /** Folder of the agent's saved scripts; '' = %APPDATA%\pwshCommander\scripts. */
  scriptsPath: string
  /** Open the agent pane at start (at its last dock); off: it starts closed. */
  showOnStartup: boolean
  /** Explain viewer (#174): how much of a file's content goes to the model. */
  explainMaxBytes: number
  /** Explain viewer: model calls per file at most (parts, reading files and the answer together). */
  explainMaxCalls: number
  /** Explain viewer: files explained at a time (more get their facts only); several also get a combining summary. */
  explainMaxFiles: number
  /** Explain viewer: send images to providers that take them, for describers that ask (images, -Vision). */
  explainVision: boolean
  /** Explain viewer: wildcards (name or full path) whose content is never sent. */
  explainExclude: string[]
  /** Explain viewer: providers the user allowed to receive file content (asked once each). */
  explainConsent: string[]
}

/** Files whose content the explain viewer never sends (wildcards on the name or the full path). */
export const EXPLAIN_EXCLUDE = [
  '*.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.pfx',
  '*.p12',
  'id_rsa*',
  'id_ed25519*',
  '*.kdbx',
  'secrets.json',
  'credentials*',
  '*.tfstate',
  '*\\.ssh\\*',
  '*\\.aws\\credentials',
  '*\\.azure\\*',
]

export const DEFAULT_AGENT: AgentConfig = {
  providers: [],
  provider: '',
  model: '',
  maxSteps: 20,
  temperature: null,
  errorHint: true,
  scriptsPath: '',
  showOnStartup: false,
  explainMaxBytes: 65_536,
  explainMaxCalls: 8,
  explainMaxFiles: 20,
  explainVision: false,
  explainExclude: EXPLAIN_EXCLUDE,
  explainConsent: [],
}

export const AGENT_LIMITS = { maxSteps: [1, 50], temperature: [0, 2], agentSize: [0.15, 0.7], explainMaxBytes: [4096, 1_048_576], explainMaxCalls: [1, 50], explainMaxFiles: [1, 100], contextLength: [2048, 1_048_576] } as const

export type AgentDock = 'right' | 'bottom' | 'hidden'

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const clamp = (v: number, [lo, hi]: readonly [number, number]): number => Math.min(hi, Math.max(lo, v))

function parseProvider(v: unknown): AgentProvider | undefined {
  if (!isObj(v)) return undefined
  const { id, kind, name, baseUrl, deployment, apiVersion, contextLength } = v
  if (typeof id !== 'string' || id === '' || typeof name !== 'string' || typeof baseUrl !== 'string') return undefined
  if (typeof kind !== 'string' || !(KINDS as string[]).includes(kind)) return undefined
  const p: AgentProvider = { id, kind: kind as ProviderKind, name, baseUrl }
  if (typeof deployment === 'string') p.deployment = deployment
  if (typeof apiVersion === 'string') p.apiVersion = apiVersion
  if (typeof contextLength === 'number' && Number.isFinite(contextLength)) p.contextLength = Math.round(clamp(contextLength, AGENT_LIMITS.contextLength))
  return p
}

/** The `agent` object of config.json, with invalid parts replaced by defaults. */
export function parseAgentConfig(v: unknown): AgentConfig {
  if (!isObj(v)) return { ...DEFAULT_AGENT, providers: [], explainExclude: [...EXPLAIN_EXCLUDE], explainConsent: [] }
  const providers: AgentProvider[] = []
  if (Array.isArray(v.providers)) {
    for (const x of v.providers) {
      const p = parseProvider(x)
      if (p && !providers.some((q) => q.id === p.id)) providers.push(p)
    }
  }
  const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
  return {
    providers,
    provider: typeof v.provider === 'string' ? v.provider : DEFAULT_AGENT.provider,
    model: typeof v.model === 'string' ? v.model : DEFAULT_AGENT.model,
    maxSteps: num(v.maxSteps) ? Math.round(clamp(v.maxSteps, AGENT_LIMITS.maxSteps)) : DEFAULT_AGENT.maxSteps,
    temperature: num(v.temperature) ? clamp(v.temperature, AGENT_LIMITS.temperature) : null,
    errorHint: typeof v.errorHint === 'boolean' ? v.errorHint : DEFAULT_AGENT.errorHint,
    showOnStartup: typeof v.showOnStartup === 'boolean' ? v.showOnStartup : DEFAULT_AGENT.showOnStartup,
    scriptsPath: typeof v.scriptsPath === 'string' ? v.scriptsPath.trim() : DEFAULT_AGENT.scriptsPath,
    explainMaxBytes: num(v.explainMaxBytes) ? Math.round(clamp(v.explainMaxBytes, AGENT_LIMITS.explainMaxBytes)) : DEFAULT_AGENT.explainMaxBytes,
    explainMaxCalls: num(v.explainMaxCalls) ? Math.round(clamp(v.explainMaxCalls, AGENT_LIMITS.explainMaxCalls)) : DEFAULT_AGENT.explainMaxCalls,
    explainMaxFiles: num(v.explainMaxFiles) ? Math.round(clamp(v.explainMaxFiles, AGENT_LIMITS.explainMaxFiles)) : DEFAULT_AGENT.explainMaxFiles,
    explainVision: typeof v.explainVision === 'boolean' ? v.explainVision : DEFAULT_AGENT.explainVision,
    explainExclude: strings(v.explainExclude) ?? [...EXPLAIN_EXCLUDE],
    explainConsent: strings(v.explainConsent) ?? [],
  }
}

/** An array of strings (trimmed, empty ones dropped), else undefined. */
function strings(v: unknown): string[] | undefined {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return undefined
  return (v as string[]).map((s) => s.trim()).filter((s) => s !== '')
}

export const AGENT_DOCKS: readonly AgentDock[] = ['right', 'bottom', 'hidden']

export function parseDock(v: unknown): AgentDock {
  return AGENT_DOCKS.includes(v as AgentDock) ? (v as AgentDock) : 'right'
}

/** A provider's base URL: https, or http on this computer only (Ollama, LM Studio). */
export function checkEndpoint(url: string): URL {
  let u: URL | undefined
  try {
    u = new URL(url)
  } catch {
    u = undefined
  }
  if (!u || !(u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback(u)))) {
    throw new Error('Endpoint must be https (http only on this computer)')
  }
  return u
}

// ---- Chat ----

export interface ToolCall {
  id: string
  name: string
  /** The arguments as JSON text, as the model wrote them. */
  args: string
}

/**
 * What pwshCommander offers, for the system prompt: the syntax of its cmdlets (bridge op agentCaps), the
 * commands of keys.ps1 and the UI actions. Composed by the renderer once per run, sent with agentSetCaps.
 */
export interface Capabilities {
  cmdlets: string
  commands: string
  actions: string
  /** The loaded plugins' agent.md (plugin API 1.15), each under its plugin's name; empty or absent: none. */
  plugins?: string
}

export interface ToolSpec {
  name: string
  description: string
  /** JSON Schema of the arguments (an object schema). */
  parameters: Record<string, unknown>
  /** True when the tool changes something: the renderer asks first. */
  changes: boolean
}

/** An image for a model (explain viewer's vision, #174 §7.3): base64 data. */
export interface ImagePart {
  mime: 'image/jpeg' | 'image/png'
  data: string
}

/** Provider kinds whose models may take images (a model that does not answers with an error, see the explain run). */
export const visionKinds: readonly ProviderKind[] = ['openai', 'azure', 'anthropic', 'ollama', 'openaiCompatible']

export type ChatMessage =
  | { role: 'user'; content: string; images?: ImagePart[] }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; callId: string; name: string; content: string }

export interface Usage {
  input: number
  output: number
  /** The model that answered, when the provider picks it (GitHub Copilot's "auto"). */
  model?: string
}

/** An explain viewer run's outcome (AgentService.explain): the text, the tokens, who answered. */
/** What "Ask more in agent chat" adds to the conversation (explain viewer, #174 §5). */
export interface AskMore {
  /** The transcript's user line: "Explain a.txt", "Explain 3 files". */
  shown: string
  /** The history's user message: the paths, the facts, that the content was read. */
  user: string
  /** The history's assistant message, and the transcript's: the summaries and the explanations. */
  assistant: string
}

/** What an explain run (AgentService.explain) sends; the page builds it from the describe reply. */
export interface ExplainRequest {
  /** The final call's message (with parts: the combining call's, completed by `combine`). */
  prompt: string
  parts?: { title: string; prompt: string }[]
  combine?: (answers: { title: string; text: string }[]) => string
  maxCalls: number
  /** Images for the final call (vision): sent with its message. */
  images?: ImagePart[]
  /** Read tools for the final call, run by the page (bounded to the project). */
  tools?: ToolSpec[]
  runTool?: (call: ToolCall, signal: AbortSignal) => Promise<string>
}

/** An explain run's progress: text of the answer, a step label, or "the text so far was not the answer". */
export type ExplainEvent = { t: 'text'; delta: string } | { t: 'step'; label: string } | { t: 'reset' }

export interface ExplainResult {
  text: string
  usage?: Usage
  /** The parts' answers, when the material came in parts. */
  parts?: { title: string; text: string }[]
  /** The provider's name and kind, and the model asked. */
  provider: string
  kind: ProviderKind
  model: string
}

export type StreamPart ={ t: 'text'; text: string } | { t: 'toolCall'; call: ToolCall } | { t: 'done'; usage?: Usage }

export type AgentState = 'idle' | 'thinking' | 'tool' | 'approval' | 'error'

/** The agent service → the store (`agentEvent`). */
export type AgentEvent =
  | { t: 'state'; state: AgentState; step: number; detail?: string }
  | { t: 'text'; delta: string }
  | { t: 'tool'; call: ToolCall }
  | { t: 'done'; usage?: Usage }

const RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/i

/** A saved script's name (its file is <name>.ps1): a letter, then letters, digits, `_` or `-`, at most 64. */
export function validScriptName(name: string): boolean {
  return /^[A-Za-z][\w-]{0,63}$/.test(name) && !RESERVED_NAME.test(name)
}
