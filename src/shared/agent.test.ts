// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { describe, expect, it } from 'vitest'
import { DEFAULT_AGENT, checkEndpoint, parseAgentConfig, parseDock, validScriptName, contextLengthOf, DEFAULT_CONTEXT_LENGTH } from './agent'
import { mergeConfig } from './config'

describe('validScriptName', () => {
  it('takes Verb-Noun style names only', () => {
    for (const ok of ['Get-LargestFile', 'Rename_PhotoByDate', 'a']) expect(validScriptName(ok), ok).toBe(true)
    for (const bad of ['', '1Get', 'Get.File', '..\\x', 'a/b', 'con', 'NUL', 'Com1', 'x'.repeat(65), 'Get File'])
      expect(validScriptName(bad), bad).toBe(false)
  })
})

describe('parseAgentConfig', () => {
  it('gives the defaults for nothing', () => {
    expect(parseAgentConfig(undefined)).toEqual(DEFAULT_AGENT)
    expect(parseAgentConfig('x')).toEqual(DEFAULT_AGENT)
  })

  it('drops invalid providers', () => {
    const c = parseAgentConfig({
      providers: [
        { id: 'a', kind: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
        { id: 'b', kind: 'nope', name: 'X', baseUrl: 'https://x' },
        { id: 'g', kind: 'github', name: 'GitHub Models (retired)', baseUrl: 'https://models.github.ai/inference' },
        { id: 'h', kind: 'copilot', name: 'GitHub Copilot', baseUrl: '' },
        { kind: 'openai', name: 'no id', baseUrl: 'https://x' },
        { id: 'a', kind: 'ollama', name: 'dup', baseUrl: 'http://127.0.0.1:11434/v1' },
        { id: 'c', kind: 'anthropic', name: 'C', baseUrl: 5 },
        { id: 'd', kind: 'azure', name: 'Az', baseUrl: 'https://r.openai.azure.com', deployment: 'gpt', apiVersion: 7 },
      ],
    })
    expect(c.providers.map((p) => p.id)).toEqual(['a', 'h', 'd'])
    expect(c.providers[2]).toEqual({ id: 'd', kind: 'azure', name: 'Az', baseUrl: 'https://r.openai.azure.com', deployment: 'gpt' })
  })

  it('keeps a context length in range; Ollama has a default', () => {
    const p = (contextLength?: unknown, kind = 'ollama') =>
      parseAgentConfig({ providers: [{ id: 'o', kind, name: 'O', baseUrl: 'http://127.0.0.1:11434/v1', contextLength }] }).providers[0]
    expect([p(16_384), p(1), p(1e9), p('x')].map((x) => x.contextLength)).toEqual([16_384, 2048, 1_048_576, undefined])
    expect(contextLengthOf(p(16_384))).toBe(16_384)
    expect(contextLengthOf(p())).toBe(DEFAULT_CONTEXT_LENGTH)
    expect(contextLengthOf(p(16_384, 'openai'))).toBeUndefined()
  })

  it('clamps numbers', () => {
    expect(parseAgentConfig({ maxSteps: 999 }).maxSteps).toBe(50)
    expect(parseAgentConfig({ temperature: 'x' }).temperature).toBeNull()
    expect(parseAgentConfig({ temperature: 3 }).temperature).toBe(2)
    expect(parseAgentConfig({ temperature: 0.2 }).temperature).toBe(0.2)
  })

  it('keeps strings and booleans of the right type', () => {
    const c = parseAgentConfig({ provider: 'a', model: 'gpt-5', errorHint: false })
    expect([c.provider, c.model, c.errorHint]).toEqual(['a', 'gpt-5', false])
    expect(parseAgentConfig({ provider: 1, errorHint: 'no' })).toMatchObject({ provider: '', errorHint: true })
    expect(parseAgentConfig({}).showOnStartup).toBe(false)
    expect(parseAgentConfig({ showOnStartup: true }).showOnStartup).toBe(true)
    expect(parseAgentConfig({ showOnStartup: 'yes' }).showOnStartup).toBe(false)
    expect(parseAgentConfig({ scriptsPath: 'D:\\scripts' }).scriptsPath).toBe('D:\\scripts')
    expect(parseAgentConfig({ scriptsPath: 3 }).scriptsPath).toBe('')
  })
})

describe('parseDock', () => {
  it('accepts the three docks, else right', () => {
    expect(parseDock('left')).toBe('right')
    expect(parseDock('bottom')).toBe('bottom')
    expect(parseDock('hidden')).toBe('hidden')
  })
})

describe('checkEndpoint', () => {
  it('allows https and loopback http', () => {
    expect(checkEndpoint('https://api.openai.com/v1').host).toBe('api.openai.com')
    expect(checkEndpoint('http://127.0.0.1:11434/v1').port).toBe('11434')
    expect(checkEndpoint('http://localhost:1234').hostname).toBe('localhost')
  })

  it('refuses everything else', () => {
    expect(() => checkEndpoint('http://example.com')).toThrow(/https/)
    expect(() => checkEndpoint('ftp://x')).toThrow(/https/)
    expect(() => checkEndpoint('not a url')).toThrow(/https/)
  })
})

describe('mergeConfig agent fields', () => {
  it('parses agent settings', () => {
    expect(mergeConfig({ agent: { maxSteps: 5 } } as never).agent.maxSteps).toBe(5)
    expect(mergeConfig({}).agentDock).toBe('right')
    expect(mergeConfig({ agentDock: 'bottom', agentSize: 2 }).agentSize).toBe(0.7)
  })
})
