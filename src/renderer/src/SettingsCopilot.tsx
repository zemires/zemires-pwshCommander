// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Settings → Agent for a GitHub Copilot provider (#125): the runtime (downloaded on demand) and the GitHub
// sign-in, in place of the URL and key fields. The runtime keeps the sign-in in its own folder
// (%LOCALAPPDATA%\pwshCommander\copilot); nothing here goes into config.json.
import { useEffect, useRef, useState } from 'react'
import type { CopilotCode, CopilotStatus } from '@shared/agent'
import { ipcError } from './lib/agent'
import { accountText, runtimeProgress, runtimeText } from './lib/copilot'

/** `test`: the provider's Test button and its result line (Settings → Agent's own), shown once signed in. */
export function CopilotSettings({ test }: { test: React.ReactNode }): React.JSX.Element {
  const [status, setStatus] = useState<CopilotStatus | null>(null)
  const [code, setCode] = useState<CopilotCode | null>(null)
  const [signingIn, setSigningIn] = useState(false)
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null)
  const [removeArmed, setRemoveArmed] = useState(false)
  const alive = useRef(true)

  const refresh = async (): Promise<void> => {
    try {
      const s = await window.pc.copilotStatus()
      if (alive.current) setStatus(s)
    } catch (e) {
      if (alive.current) setNote({ text: ipcError(e), ok: false })
    }
  }
  useEffect(() => {
    alive.current = true
    void window.pc
      .copilotStatus()
      .then((s) => alive.current && setStatus(s))
      .catch((e: unknown) => alive.current && setNote({ text: ipcError(e), ok: false }))
    return () => {
      alive.current = false
    }
  }, [])

  const install = async (): Promise<void> => {
    setNote(null)
    try {
      const runtime = await window.pc.copilotRuntimeInstall((r) => alive.current && setStatus((s) => (s ? { ...s, runtime: r } : s)))
      if (alive.current) setStatus((s) => (s ? { ...s, runtime } : s))
    } catch (e) {
      if (alive.current) setNote({ text: ipcError(e), ok: false })
    }
    await refresh()
  }

  const remove = async (): Promise<void> => {
    if (!removeArmed) return setRemoveArmed(true)
    setRemoveArmed(false)
    try {
      await window.pc.copilotRuntimeRemove()
    } catch (e) {
      setNote({ text: ipcError(e), ok: false })
    }
    await refresh()
  }

  const signIn = async (): Promise<void> => {
    setNote(null)
    setSigningIn(true)
    try {
      const login = await window.pc.copilotSignIn((c) => alive.current && setCode(c))
      if (alive.current) setNote({ text: `Signed in as ${login}.`, ok: true })
    } catch (e) {
      if (alive.current) setNote({ text: ipcError(e), ok: false })
    }
    if (alive.current) {
      setSigningIn(false)
      setCode(null)
    }
    await refresh()
  }

  const signOut = async (): Promise<void> => {
    try {
      await window.pc.copilotSignOut()
      setNote({ text: 'Signed out.', ok: true })
    } catch (e) {
      setNote({ text: ipcError(e), ok: false })
    }
    await refresh()
  }

  if (!status) return <p className="settings-hint">{note?.text ?? 'Checking GitHub Copilot…'}</p>
  const rt = status.runtime
  const progress = runtimeProgress(rt)
  const ready = rt.state === 'ready'
  return (
    <div className="copilot-settings">
      <p className="settings-hint">{runtimeText(rt)}</p>
      {progress !== null && <progress className="copilot-progress" value={progress} max={1} />}
      <div className="agent-test">
        {(rt.state === 'missing' || rt.state === 'outdated') && (
          <button type="button" className="btn" onClick={() => void install()}>
            {rt.state === 'missing' ? 'Download runtime' : 'Update runtime'}
          </button>
        )}
        {rt.state === 'installing' && (
          <button type="button" className="btn btn-ghost" onClick={() => void window.pc.copilotRuntimeCancel()}>
            Cancel download
          </button>
        )}
        {ready && (
          <button type="button" className="btn btn-ghost" onClick={() => void remove()} onBlur={() => setRemoveArmed(false)}>
            {removeArmed ? 'Click again to remove' : 'Remove runtime'}
          </button>
        )}
      </div>
      {ready && (
        <>
          <p className={`settings-hint${status.error ? ' is-error' : ''}`}>{accountText(status)}</p>
          {code && (
            <div className="copilot-code">
              <span>
                Enter <b className="copilot-user-code">{code.userCode}</b> on GitHub (copied to the clipboard):
              </span>
              <button type="button" className="btn" onClick={() => void window.pc.openUrl(code.verificationUri)}>
                Open {code.verificationUri.replace(/^https:\/\//, '')}
              </button>
              <span className="settings-hint">Waiting for GitHub…</span>
            </div>
          )}
          <div className="agent-test">
            {!status.signedIn && !signingIn && (
              <button type="button" className="btn" onClick={() => void signIn()}>
                Sign in with GitHub
              </button>
            )}
            {signingIn && (
              <button type="button" className="btn btn-ghost" onClick={() => void window.pc.copilotSignInCancel()}>
                Cancel sign-in
              </button>
            )}
            {status.signedIn && (
              <button type="button" className="btn btn-ghost" onClick={() => void signOut()}>
                Sign out
              </button>
            )}
          </div>
          {status.signedIn && test}
        </>
      )}
      {note && <p className={`settings-hint${note.ok ? '' : ' is-error'}`}>{note.text}</p>}
      <p className="settings-hint">
        GitHub&apos;s runtime runs on this computer and talks to GitHub Copilot; it keeps your sign-in in
        %LOCALAPPDATA%\pwshCommander\copilot. Model &quot;auto&quot; lets Copilot choose.
      </p>
    </div>
  )
}
