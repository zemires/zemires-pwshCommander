// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useRef, useState } from 'react'
import type { AppInfo } from '@shared/ipc'
import { updateText } from '@shared/update'
import { coverageText, LICENSING_URL, licenceState, licenceText } from '@shared/licence'
import { ZemiresWordmark } from './design-system/ZemiresWordmark'
import { store } from './store'
import { useStore } from './useStore'

const LOGO = new URL('./design-system/assets/zemires_icon.svg', import.meta.url).href
const SITE = 'https://www.zemires.io'

/**
 * Open-source parts shipped with the app, and their licenses. The full texts are in THIRD_PARTY_NOTICES.txt
 * (pnpm notices), opened from the dialog. WebView2 is part of Windows, so it has no notices of ours.
 */
const NOTICES: [string, string][] = [
  ['Tauri', 'MIT or Apache-2.0'],
  ['Rust crates: tokio, serde, reqwest, windows-rs, webview2-com and others', 'MIT, Apache-2.0 and others'],
  ['Microsoft Edge WebView2, part of Windows', "Microsoft's license"],
  ['React', 'MIT'],
  ['xterm.js', 'MIT'],
  ["ConPTY (conpty.dll, OpenConsole.exe), from Microsoft's Windows Terminal", 'MIT'],
  ['SharpCompress (7z, RAR, bzip2, xz and zstd archives), © 2014 Adam Hathcock; RAR decoder based on UnRAR', 'MIT; UnRAR terms'],
  ['SSH.NET (the SFTP: drive), © Renci, Oleg Kapeljushnik, Gert Driesen and contributors', 'MIT'],
  ['Bouncy Castle (used by SSH.NET), © The Legion of the Bouncy Castle Inc.', 'MIT'],
  ['Microsoft.Extensions abstractions (used by SSH.NET), © .NET Foundation and Contributors', 'MIT'],
  ['highlight.js', 'BSD-3-Clause'],
  ['react-markdown, remark-gfm, unified, micromark and their packages', 'MIT'],
  ['@ungap/structured-clone', 'ISC'],
  ['@tauri-apps/api', 'MIT or Apache-2.0'],
  ['Stack Sans Text font, © 2025 The Stack Sans Project Authors', 'SIL Open Font License 1.1'],
  ['Lobe Icons (agent provider marks), © 2023 LobeHub', 'MIT'],
  ['Simple Icons (agent provider marks)', 'CC0 1.0'],
  ['GitHub Copilot SDK (copilot-sdk crate), © GitHub, Inc.', 'MIT'],
  [
    'GitHub Copilot runtime: not shipped; downloaded from GitHub on request (Settings → Agent)',
    'GitHub Copilot CLI License (LICENSE.md in %LOCALAPPDATA%\\pwshCommander\\copilot-runtime)',
  ],
]

function openNotices(): void {
  window.pc.openNotices('app').catch((e: Error) => store.flash(`Cannot open the notices: ${e.message}`))
}

export function About({ close }: { close: () => void }): React.JSX.Element {
  const [info, setInfo] = useState<AppInfo | null>(null)
  const psVersion = useStore((s) => s.psVersion)
  const update = useStore((s) => s.update)
  const config = useStore((s) => s.config)
  const registered = useStore((s) => s.licence)
  // The day the dialog opened.
  const [now] = useState(() => new Date())
  const licence = licenceState(config, now, registered)
  const ok = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    ok.current?.focus()
    void window.pc.about().then(setInfo)
  }, [])

  return (
    <div
      className="about"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          close()
        }
      }}
    >
      <div className="about-head">
        <img className="about-logo" src={LOGO} alt="zemires" width={56} height={56} />
        <div>
          <p className="about-name">pwshCommander</p>
          <p className="about-version">Version {info?.version ?? '…'}</p>
        </div>
      </div>

      <dl className="about-facts">
        <dt>Author</dt>
        <dd>Laurent Christen</dd>
        <dt>Website</dt>
        <dd>
          <a
            href={SITE}
            onClick={(e) => {
              e.preventDefault()
              void window.pc.openUrl(SITE)
            }}
          >
            www.zemires.io
          </a>
        </dd>
        <dt>Runtime</dt>
        <dd>
          PowerShell {psVersion || '…'}
          {info && ` · Tauri ${info.tauri} · WebView2${info.chrome ? ` ${info.chrome}` : ''}`}
        </dd>
        <dt>Licence</dt>
        <dd className="about-update">
          {licenceText(licence)}
          {licence.kind === 'unlicensed' && (
            <button className="btn" onClick={() => void window.pc.openUrl(LICENSING_URL)}>
              Licences…
            </button>
          )}
          {licence.kind !== 'licensed' && licence.kind !== 'personal' && (
            <button className="btn" onClick={() => store.registerLicence()}>
              Register…
            </button>
          )}
        </dd>
        {registered && coverageText(registered) && (
          <>
            <dt />
            <dd className="about-licence-note">{coverageText(registered)}</dd>
          </>
        )}
        <dt>Updates</dt>
        <dd className="about-update">
          {updateText(update)}
          {update.status === 'ready' ? (
            <button className="btn" onClick={() => store.dispatch('installUpdate')}>
              Restart
            </button>
          ) : update.status === 'available' ? (
            <button className="btn" onClick={() => store.openDialog({ kind: 'update', title: 'pwshCommander update' })}>
              Install…
            </button>
          ) : (
            update.status !== 'disabled' && (
              <button
                className="btn"
                disabled={update.status === 'checking' || update.status === 'downloading'}
                onClick={() => void window.pc.checkUpdate()}
              >
                Check now
              </button>
            )
          )}
        </dd>
      </dl>

      <a
        className="about-wordmark"
        href={SITE}
        title="www.zemires.io"
        onClick={(e) => {
          e.preventDefault()
          void window.pc.openUrl(SITE)
        }}
      >
        <ZemiresWordmark height={22} />
      </a>
      <p className="about-copyright">© 2026 zemires GmbH. Free for personal use under the PolyForm Noncommercial License 1.0.0; use at work needs a business licence.</p>
      <details className="about-notices">
        <summary>Third-party notices</summary>
        <ul>
          {NOTICES.map(([name, license]) => (
            <li key={name}>
              {name} <span>{license}</span>
            </li>
          ))}
        </ul>
        <p className="about-notice-links">
          <button className="btn" onClick={openNotices}>
            Full license texts…
          </button>
        </p>
        <p>
          PowerShell and Windows are trademarks of Microsoft Corporation. Total Commander is a trademark of Christian
          Ghisler; pwshCommander follows its keyboard layout and is not affiliated with it.
        </p>
      </details>

      <div className="dialog-actions">
        <button ref={ok} className="btn btn-primary" onClick={close}>
          Close
        </button>
      </div>
    </div>
  )
}
