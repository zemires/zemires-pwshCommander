// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// What the page may write into config.json (saveConfig): one set of rules, which src-tauri/src/guard.rs
// repeats in Rust against src-tauri/config-defaults.json. Pure, unit-tested in configPatch.test.ts.

import { parseAgentConfig, parseDock } from './agent'
import { parseColumnLayouts } from './columns'
import { DEFAULT_CONFIG, parseAppTheme, parseLogLevel, parseSyntaxTheme, parseToolbarStyle, type Config } from './config'
import { parseUsage } from './licence'

/** A config patch with a setting of the wrong shape. */
export class ConfigPatchError extends TypeError {}

function obj(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new ConfigPatchError('Expected an object')
  return v as Record<string, unknown>
}

/**
 * A config patch keeps only known settings whose value has the default's type (mergeConfig clamps the
 * ranges when the file is read).
 */
export function configPatch(v: unknown): Partial<Config> {
  const o = obj(v)
  const out: Record<string, unknown> = {}
  for (const [k, def] of Object.entries(DEFAULT_CONFIG)) {
    if (!(k in o)) continue
    const x = o[k]
    if (k === 'agent') {
      obj(x)
      out[k] = parseAgentConfig(x)
      continue
    }
    if (k === 'columns' || k === 'formatColumns') {
      out[k] = parseColumnLayouts(obj(x))
      continue
    }
    if (k === 'agentDock' && parseDock(x) !== x) throw new ConfigPatchError(`Invalid value for ${k}`)
    if (k === 'toolbarStyle' && parseToolbarStyle(x) !== x) throw new ConfigPatchError(`Invalid value for ${k}`)
    if (k === 'appTheme' && parseAppTheme(x) !== x) throw new ConfigPatchError(`Invalid value for ${k}`)
    if (k === 'syntaxTheme' && parseSyntaxTheme(x) !== x) throw new ConfigPatchError(`Invalid value for ${k}`)
    if (k === 'logLevel' && parseLogLevel(x) !== x) throw new ConfigPatchError(`Invalid value for ${k}`)
    if (k === 'usage' && parseUsage(x) !== x) throw new ConfigPatchError(`Invalid value for ${k}`)
    const ok = Array.isArray(def) ? Array.isArray(x) && x.every((s) => typeof s === 'string') : typeof x === typeof def
    if (!ok) throw new ConfigPatchError(`Invalid value for ${k}`)
    out[k] = x
  }
  return out as Partial<Config>
}
