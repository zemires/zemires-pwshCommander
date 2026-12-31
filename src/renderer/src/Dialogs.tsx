// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

import { useEffect, useMemo, useRef, useState } from 'react'
import type { OverwriteAnswer, OverwriteFacts } from '@shared/protocol'
import { store, type Dialog, type MenuItem } from './store'
import { useStore } from './useStore'
import { formatBytes } from './lib/entries'
import { filterRows } from './lib/hotlist'
import { jumpBack, jumpKey, jumpMatches } from './lib/driveJump'
import { Viewer } from './Viewer'
import { ExplainView } from './Explain'
import { viewerRequest } from './store/viewer'
import { GalleryViewer } from './GalleryViewer'
import { panelThumbs } from './GalleryPanel'
import { Settings } from './Settings'
import { About } from './About'
import { ColumnsDialog } from './ColumnsDialog'
import { FindDialog } from './FindDialog'
import { FormDialog } from './FormDialog'
import { BusyDialog } from './BusyDialog'
import { Mn, handleAccel } from './Accel'
import { updateText } from '@shared/update'
import { EVALUATION_DAYS, joinText, LICENSING_URL, type DeviceJoin } from '@shared/licence'

export function DialogHost(): React.JSX.Element | null {
  const d = useStore((s) => s.dialog)
  const agentBusy = useStore((s) => s.agent.state === 'thinking' || s.agent.state === 'tool' || s.agent.state === 'approval')
  // The viewer's item menu closed: with nothing chosen the selection comes back, and the viewer has the keys again.
  const menuOpen = useStore((s) => s.contextMenu !== null)
  const hadMenu = useRef(false)
  useEffect(() => {
    if (menuOpen) {
      hadMenu.current = true
      return
    }
    if (!hadMenu.current) return
    hadMenu.current = false
    store.viewerMenuClosed()
    store.pathMenuClosed()
    if (store.state.dialog?.kind === 'viewer') {
      document.querySelector<HTMLElement>('.dialog-viewer :is(.viewer-media, .viewer-hex, .viewer-text, .viewer-md, .viewer-doc)')?.focus()
    }
  }, [menuOpen])
  if (!d) return null
  // The explain dialog stops its running explanation on the way out.
  const close = (): void => (d.kind === 'explain' ? store.explainClose() : store.openDialog(null))
  // Settings preview live; clicking outside must revert them like Cancel does, so only its own buttons close it.
  // An overwrite question must be answered: an operation waits for it. So does the busy terminal's. A plugin's form closes with its own Cancel
  // (the bridge forgets it then), and a stray click must not lose what was typed.
  return (
    <div className="overlay" onMouseDown={d.kind === 'settings' || d.kind === 'overwrite' || d.kind === 'busy' || d.kind === 'form' || d.kind === 'update' || d.kind === 'usage' || d.kind === 'companyDevice' ? undefined : close}>
      <div
        className={`dialog dialog-${d.kind}`}
        role="dialog"
        aria-label={d.title}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2 className="dialog-title">{d.title}</h2>
        {d.kind === 'confirm' && <Confirm d={d} close={close} />}
        {d.kind === 'input' && <Input d={d} close={close} />}
        {d.kind === 'menu' && <Menu d={d} close={close} />}
        {d.kind === 'viewer' && (
          <Viewer
            d={d}
            close={close}
            step={d.standalone ? undefined : (delta) => store.viewStep(delta)}
            detach={(find, mode) => store.detachViewer(find, mode)}
            reload={d.provider ? (find) => store.reloadViewer(find) : undefined}
            request={viewerRequest}
            menu={store.viewedEntry() ? (x, y) => store.viewerMenu(x, y) : undefined}
            openDoc={(path, anchor) => store.viewLinked(path, d.provider ?? '', d.content, anchor)}
          />
        )}
        {d.kind === 'explain' && (
          <ExplainView
            d={d}
            agentBusy={agentBusy}
            actions={{
              close,
              reload: () => store.describeAll(true),
              step: (delta) => store.explainStep(delta),
              stop: () => store.explainStop(),
              busy: () => store.explainBusy(),
              copy: () => store.explainCopy(),
              save: () => void store.explainSave(),
              detach: () => store.explainDetach(),
              factsOnly: () => store.toggleExplainFactsOnly(),
              askMore: () => store.explainAskMore(),
              run: (command, dir) => store.explainRunCommand(command, dir),
              consent: (ok) => store.answerExplainConsent(ok),
            }}
          />
        )}
        {d.kind === 'gallery' && (
          <GalleryViewer
            key={d.title}
            gallery={d.gallery}
            content={d.content}
            loader={panelThumbs}
            request={viewerRequest}
            close={close}
            detach={(size) => store.detachGallery(size)}
            openDoc={(path, anchor) => store.viewLinked(path, d.gallery.provider, d.content, anchor)}
          />
        )}
        {d.kind === 'settings' && <Settings close={close} />}
        {d.kind === 'about' && <About close={close} />}
        {d.kind === 'columns' && <ColumnsDialog d={d} close={close} />}
        {d.kind === 'find' && <FindDialog d={d} close={close} />}
        {d.kind === 'overwrite' && <Overwrite d={d} />}
        {d.kind === 'busy' && <BusyDialog ask={d.ask} />}
        {d.kind === 'form' && <FormDialog key={`${d.form.session}:${d.form.e.id}`} d={d} />}
        {d.kind === 'update' && <UpdatePrompt />}
        {d.kind === 'usage' && <UsagePrompt join={d.join ?? null} />}
        {d.kind === 'companyDevice' && <CompanyDevicePrompt join={d.join} />}
      </div>
    </div>
  )
}

type Of<K extends Dialog['kind']> = Extract<Dialog, { kind: K }>

/** Runs the operation as a background job (Start-PcJob) instead of in the foreground. */
function JobButton({ onClick }: { onClick: () => void }): React.JSX.Element {
  return (
    <>
      <button type="button" className="btn btn-ghost" title="Run in the background with progress (Shift+Enter)" onClick={onClick}>
        As job <kbd>Shift+Enter</kbd>
      </button>
      <span className="spacer" />
    </>
  )
}

function Confirm({ d, close }: { d: Of<'confirm'>; close: () => void }): React.JSX.Element {
  const ok = useRef<HTMLButtonElement>(null)
  useEffect(() => ok.current?.focus(), [])
  const confirm = (): void => {
    close()
    d.onConfirm()
  }
  const job = d.onJob
    ? (): void => {
        close()
        d.onJob?.()
      }
    : undefined
  const cancel = (): void => {
    close()
    d.onCancel?.()
  }
  return (
    <div
      onKeyDown={(e) => {
        if (e.key === 'Escape') cancel()
        else if (e.key === 'Enter' && e.shiftKey && job) {
          e.preventDefault()
          job()
        }
      }}
    >
      <p className="dialog-message">{d.message}</p>
      {d.detail && <pre className="dialog-detail">{d.detail}</pre>}
      <div className="dialog-actions">
        {job && <JobButton onClick={job} />}
        <button className="btn" onClick={cancel}>
          Cancel
        </button>
        <button ref={ok} className={`btn ${d.danger ? 'btn-danger' : 'btn-primary'}`} onClick={confirm}>
          {d.confirmLabel}
        </button>
      </div>
    </div>
  )
}

/**
 * A new version (store.onUpdate): Download and install (Enter), Skip this version, Later (Esc). After a yes it
 * shows the download's progress (Hide keeps it going in the background), and, when a command still runs once it
 * is downloaded, asks before restarting. A click outside does nothing: the answer decides when to ask again.
 */
function UpdatePrompt(): React.JSX.Element {
  const u = useStore((s) => s.update)
  const primary = useRef<HTMLButtonElement>(null)
  useEffect(() => primary.current?.focus(), [u.status])
  const esc = u.status === 'available' ? 'later' : 'hide'
  let body: React.JSX.Element
  let actions: React.JSX.Element
  switch (u.status) {
    case 'available':
      body = (
        <p className="dialog-message">
          pwshCommander {u.version} is available. Download and install it now? The app restarts into the new version once it is
          downloaded.
        </p>
      )
      actions = (
        <>
          <button className="btn" onClick={() => store.answerUpdate('skip')}>
            Skip this version
          </button>
          <span className="spacer" />
          <button className="btn" onClick={() => store.answerUpdate('later')}>
            Later
          </button>
          <button ref={primary} className="btn btn-primary" onClick={() => store.answerUpdate('install')}>
            Download and install
          </button>
        </>
      )
      break
    case 'downloading':
      body = (
        <>
          <div className="progress-line">
            <span className="progress-activity">Downloading pwshCommander {u.version}</span>
            <span className="progress-pct">{u.percent}%</span>
          </div>
          <div className="progress-bar">
            <span style={{ width: `${u.percent}%` }} />
          </div>
          <p className="dialog-message update-note">The app restarts into the new version once it is downloaded.</p>
        </>
      )
      actions = (
        <button ref={primary} className="btn" onClick={() => store.answerUpdate('hide')}>
          Hide
        </button>
      )
      break
    case 'ready':
      body = (
        <p className="dialog-message">
          pwshCommander {u.version} is downloaded. A command is still running: restart now to install it? The PowerShell sessions end,
          with anything still running in them. Otherwise it installs when you quit.
        </p>
      )
      actions = (
        <>
          <button className="btn" onClick={() => store.answerUpdate('hide')}>
            When I quit
          </button>
          <button ref={primary} className="btn btn-primary" onClick={() => void window.pc.installUpdate()}>
            Restart now
          </button>
        </>
      )
      break
    default:
      body = <p className="dialog-message">{updateText(u)}</p>
      actions = (
        <button ref={primary} className="btn" onClick={() => store.answerUpdate('hide')}>
          Close
        </button>
      )
  }
  return (
    <div
      onKeyDown={(e) => {
        if (e.key === 'Escape') store.answerUpdate(esc)
      }}
    >
      {body}
      <div className="dialog-actions">{actions}</div>
    </div>
  )
}

/**
 * First start (store.initLicence): personal or at work. Esc closes it without an answer, so it asks again at the
 * next start; a click outside does nothing. Settings → General changes the answer later.
 */
function UsagePrompt({ join }: { join: DeviceJoin | null }): React.JSX.Element {
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => first.current?.focus(), [])
  return (
    <div
      onKeyDown={(e) => {
        if (handleAccel(e)) return
        if (e.key === 'Escape') store.chooseUsage(null)
      }}
    >
      <p className="dialog-message">How do you use pwshCommander?</p>
      {join && <p className="dialog-message usage-device">This looks like a company device: it is {joinText(join)}.</p>}
      <ul className="usage-options">
        <li>
          <strong>Personal</strong>: at home, for hobby projects, study, education or a non-profit organisation. Free.
        </li>
        <li>
          <strong>At work</strong>: for a company, a public authority or paid work. Free to evaluate for {EVALUATION_DAYS} days, then a
          business licence.
        </li>
      </ul>
      <p className="dialog-message usage-note">
        pwshCommander never limits a feature or sends anything about your use. You can change this in Settings.{' '}
        <a
          href={LICENSING_URL}
          onClick={(e) => {
            e.preventDefault()
            void window.pc.openUrl(LICENSING_URL)
          }}
        >
          Licence terms and prices
        </a>
      </p>
      <div className="dialog-actions">
        <button className="btn usage-key" data-accel="l" onClick={() => store.registerLicence()}>
          <Mn>I have a &licence key…</Mn>
        </button>
        <button ref={first} className="btn btn-primary" data-accel="p" onClick={() => store.chooseUsage('personal')}>
          <Mn>&Personal use</Mn>
        </button>
        <button className="btn btn-primary" data-accel="w" onClick={() => store.chooseUsage('business')}>
          <Mn>At &work</Mn>
        </button>
      </div>
    </div>
  )
}

function Input({ d, close }: { d: Of<'input'>; close: () => void }): React.JSX.Element {
  const ref = useRef<HTMLInputElement>(null)
  const [option, setOption] = useState(d.option?.checked ?? false)
  const [option2, setOption2] = useState(d.option2?.checked ?? false)
  const [chosen, setChosen] = useState(() => d.choice?.of(d.value) ?? '')
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    if (d.select) el.setSelectionRange(d.select[0], d.select[1])
    else el.select()
  }, [d])
  const submit = (): void => {
    const v = ref.current?.value ?? ''
    close()
    d.onSubmit(v, option, option2)
  }
  const asJob = (): void => {
    const v = ref.current?.value ?? ''
    close()
    d.onJob?.(v, option, option2)
  }
  const canJob = d.onJob !== undefined
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
      onKeyDown={(e) => {
        // Alt+O: the checkbox, without leaving the input.
        if (handleAccel(e)) return
        // The open dropdown has the keys: Esc closes only its list.
        if ((e.target as HTMLElement).closest('select:open')) return
        if (e.key === 'Escape') close()
        else if (e.key === 'Enter' && e.shiftKey && canJob) {
          e.preventDefault()
          asJob()
        }
      }}
    >
      <label className="dialog-label">
        {d.label}
        <input ref={ref} className="input" defaultValue={d.value} spellCheck={false} onChange={(e) => d.choice && setChosen(d.choice.of(e.target.value))} />
      </label>
      {d.choice && (
        <label className="dialog-choice" title={`Alt+${d.choice.key.toUpperCase()}`}>
          <Mn k={d.choice.key}>{d.choice.label}</Mn>
          <select
            className="input"
            data-accel={d.choice.key}
            value={chosen}
            onChange={(e) => {
              const el = ref.current
              if (!el || !d.choice) return
              el.value = d.choice.apply(el.value, e.target.value)
              setChosen(d.choice.of(el.value))
              // Once the list has closed (it takes the focus back): Enter then confirms the dialog.
              setTimeout(() => el.focus())
            }}
          >
            {!chosen && (
              <option value="" disabled>
                {d.choice.none}
              </option>
            )}
            {d.choice.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <kbd>Alt+{d.choice.key.toUpperCase()}</kbd>
        </label>
      )}
      {d.option && (
        <label className="dialog-check" title="Alt+O">
          <input type="checkbox" className="checkbox" checked={option} data-accel="o" onChange={(e) => setOption(e.target.checked)} />
          <Mn k="o">{d.option.label}</Mn>
          <kbd>Alt+O</kbd>
        </label>
      )}
      {d.option2 && (
        <label className="dialog-check" title={`Alt+${d.option2.key.toUpperCase()}`}>
          <input type="checkbox" className="checkbox" checked={option2} data-accel={d.option2.key} onChange={(e) => setOption2(e.target.checked)} />
          <Mn k={d.option2.key}>{d.option2.label}</Mn>
          <kbd>Alt+{d.option2.key.toUpperCase()}</kbd>
        </label>
      )}
      <div className="dialog-actions">
        {canJob && <JobButton onClick={asJob} />}
        <button type="button" className="btn" onClick={close}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary">
          OK
        </button>
      </div>
    </form>
  )
}

const OVERWRITE_BUTTONS: { answer: OverwriteAnswer; label: string; key: string; primary?: boolean }[] = [
  { answer: 'cancel', label: 'Cancel', key: 'Esc' },
  { answer: 'skipAll', label: 'Skip all', key: 'K' },
  { answer: 'skip', label: 'Skip', key: 'S' },
  { answer: 'overwriteAll', label: 'Overwrite all', key: 'A' },
  { answer: 'overwrite', label: 'Overwrite', key: 'Enter', primary: true },
]

const KEY_ANSWERS: Record<string, OverwriteAnswer> = { o: 'overwrite', a: 'overwriteAll', s: 'skip', k: 'skipAll' }

function Facts({ label, f, other }: { label: string; f: OverwriteFacts; other: OverwriteFacts }): React.JSX.Element {
  const when = f.time === null ? '' : new Date(f.time).toLocaleString()
  // Which one is newer, as in Total Commander's question.
  const newer = f.time !== null && other.time !== null && f.time > other.time + 2000
  return (
    <>
      <dt>{label}</dt>
      <dd>
        {f.size === null ? '' : `${formatBytes(f.size)} (${f.size.toLocaleString()} bytes)`}
        {when && <span className="overwrite-time">{when}</span>}
        {newer && <span className="overwrite-newer">newer</span>}
      </dd>
    </>
  )
}

/**
 * An operation waits: an item exists at the target. The answer goes to the session that asked; "all" answers
 * last for the rest of that operation. Esc cancels it (what was done so far stays).
 */
function Overwrite({ d }: { d: Of<'overwrite'> }): React.JSX.Element {
  const ok = useRef<HTMLButtonElement>(null)
  useEffect(() => ok.current?.focus(), [d])
  const { e, session } = d.ask
  const answer = (a: OverwriteAnswer): void => store.answerOverwrite(d.ask, a)
  const sessions = useStore((s) => s.sessions)
  const tab = sessions.length > 1 ? sessions.findIndex((s) => s.id === session) + 1 : 0
  return (
    <div
      onKeyDown={(ev) => {
        if (ev.key === 'Escape') answer('cancel')
        else if (!ev.ctrlKey && !ev.altKey && KEY_ANSWERS[ev.key.toLowerCase()]) answer(KEY_ANSWERS[ev.key.toLowerCase()])
        else return
        ev.preventDefault()
      }}
    >
      <p className="dialog-message">
        {e.job ? (
          <>
            The job <strong>{e.job}</strong> would overwrite an existing file:
          </>
        ) : (
          'This file exists already. Overwrite it?'
        )}
      </p>
      <pre className="dialog-detail">{e.target}</pre>
      <dl className="overwrite-facts">
        <Facts label="New" f={e.src} other={e.dst} />
        <Facts label="Existing" f={e.dst} other={e.src} />
      </dl>
      {tab > 0 && <p className="dialog-hint">PowerShell session {tab}</p>}
      <div className="dialog-actions">
        {OVERWRITE_BUTTONS.map((b) => (
          <button
            key={b.answer}
            ref={b.primary ? ok : undefined}
            className={`btn ${b.primary ? 'btn-primary' : ''}`}
            title={b.key}
            onClick={() => answer(b.answer)}
          >
            {b.label} <kbd>{b.key}</kbd>
          </button>
        ))}
      </div>
    </div>
  )
}

function Menu({ d, close }: { d: Of<'menu'>; close: () => void }): React.JSX.Element {
  const [filter, setFilter] = useState('')
  const [index, setIndex] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  // Best matches first (lib/hotlist filterRows); headings and notes drop out while filtering.
  const items = useMemo(() => filterRows(d.items, filter), [d.items, filter])
  const selectable = (i: MenuItem | undefined): boolean => !!i && !i.heading && !i.note
  // The nearest selectable row from `from` in direction `step` (from itself first), else `fallback`.
  const nearest = (from: number, step: 1 | -1, fallback: number): number => {
    for (let n = from; n >= 0 && n < items.length; n += step) if (selectable(items[n])) return n
    return fallback
  }
  // Items can change while open (the hotlist fills in): keep the cursor off headings and inside the list.
  const current = selectable(items[index]) ? index : nearest(Math.min(index, items.length - 1), 1, nearest(Math.min(index, items.length - 1), -1, -1))
  // The drive menu (rows with a jump target): a disk's letter opens it, other keys type a drive's name.
  const [typed, setTyped] = useState('')
  const targets = useMemo(() => (d.items.some((i) => i.jump) ? items.map((i) => i.jump) : null), [d.items, items])
  const typedHits = useMemo(() => new Set(targets && typed ? jumpMatches(targets, typed) : []), [targets, typed])

  useEffect(() => {
    if (d.filter) filterRef.current?.focus()
    else root.current?.focus()
  }, [d.filter])

  useEffect(() => {
    listRef.current?.querySelector('li.is-current')?.scrollIntoView({ block: 'nearest' })
  }, [current])

  // A row's label, with the typed part of a drive's name marked.
  const labelText = (i: MenuItem, n: number): React.ReactNode =>
    typedHits.has(n) ? (
      <>
        <mark className="menu-typed">{i.label.slice(0, typed.length)}</mark>
        {i.label.slice(typed.length)}
      </>
    ) : (
      i.label
    )

  const choose = (i: MenuItem | undefined): void => {
    if (!selectable(i)) return
    close()
    i!.run()
  }

  return (
    <div
      ref={root}
      tabIndex={-1}
      className="menu"
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown') setIndex(nearest(current + 1, 1, current))
        else if (e.key === 'ArrowUp') setIndex(nearest(current - 1, -1, current))
        else if (e.key === 'PageDown') setIndex(nearest(Math.min(items.length - 1, current + 10), -1, current))
        else if (e.key === 'PageUp') setIndex(nearest(Math.max(0, current - 10), 1, current))
        else if (e.key === 'Enter') choose(items[current])
        else if (e.key === 'Escape') {
          // The first Esc clears the filter (or the typed drive name), the next closes.
          if (d.filter && filter) {
            setFilter('')
            setIndex(0)
          } else if (typed) setTyped('')
          else close()
        } else if (targets && !e.ctrlKey && !e.altKey && !e.metaKey && (e.key.length === 1 || (e.key === 'Backspace' && typed))) {
          const r = e.key === 'Backspace' ? jumpBack(targets, typed) : jumpKey(targets, typed, e.key, e.shiftKey)
          setTyped(r.typed)
          if (r.cursor != null) setIndex(r.cursor)
          if (r.open != null) choose(items[r.open])
        } else if (!d.filter && e.key.length === 1) {
          // A menu with no filter (the toolbar style): the first letter of a row picks it.
          const hit = items.find((i) => i.label.toLowerCase().startsWith(e.key.toLowerCase()))
          if (hit) choose(hit)
          return
        } else return
        e.preventDefault()
      }}
    >
      {d.filter && (
        <input
          ref={filterRef}
          className="input"
          placeholder="Type to filter"
          value={filter}
          spellCheck={false}
          onChange={(e) => {
            setFilter(e.target.value)
            setIndex(0)
          }}
        />
      )}
      <ul className="menu-list" ref={listRef}>
        {items.map((i, n) =>
          i.heading || i.note ? (
            <li key={i.label + n} className={i.heading ? 'menu-heading' : 'menu-note'}>
              {i.label}
            </li>
          ) : (
            <li
              key={i.label + n}
              className={n === current ? 'is-current' : ''}
              title={i.detail}
              onMouseEnter={() => setIndex(n)}
              onMouseDown={() => choose(i)}
            >
              {i.icon ? (
                <span className="menu-label">
                  <span className="menu-icon" aria-hidden="true">
                    {'glyph' in i.icon ? (
                      i.icon.glyph
                    ) : (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <path d={i.icon.path} />
                      </svg>
                    )}
                  </span>
                  <span className="menu-text">{labelText(i, n)}</span>
                  {i.detail && <span className="menu-detail">{i.detail}</span>}
                </span>
              ) : (
                <span className="menu-label">
                  <span className="menu-text">{labelText(i, n)}</span>
                  {i.detail && <span className="menu-detail">{i.detail}</span>}
                </span>
              )}
              {i.hint && <kbd>{i.hint}</kbd>}
              {i.keys && <kbd className="menu-keys">{i.keys}</kbd>}
            </li>
          ),
        )}
        {items.length === 0 && <li className="menu-empty">Nothing matches</li>}
      </ul>
    </div>
  )
}

/**
 * The company-device hint (#58, store.initLicence): Personal mode on a device joined to Entra ID or a domain. Asked
 * once per join; Esc closes it without an answer, so it asks again at the next start; a click outside does nothing.
 */
function CompanyDevicePrompt({ join }: { join: DeviceJoin }): React.JSX.Element {
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => first.current?.focus(), [])
  return (
    <div
      onKeyDown={(e) => {
        if (handleAccel(e)) return
        if (e.key === 'Escape') store.answerCompanyDevice(join, null)
      }}
    >
      <p className="dialog-message">
        This looks like a company device: it is {joinText(join)}. Use at work needs a business licence; it is free to evaluate for{' '}
        {EVALUATION_DAYS} days.
      </p>
      <p className="dialog-message usage-note">
        Windows told pwshCommander so on this computer; nothing is sent anywhere. You are not asked again on this device, and
        Settings → General changes your choice later.{' '}
        <a
          href={LICENSING_URL}
          onClick={(e) => {
            e.preventDefault()
            void window.pc.openUrl(LICENSING_URL)
          }}
        >
          Licence terms and prices
        </a>
      </p>
      <div className="dialog-actions">
        <button ref={first} className="btn btn-primary" data-accel="p" onClick={() => store.answerCompanyDevice(join, 'personal')}>
          <Mn>Keep &personal</Mn>
        </button>
        <button className="btn btn-primary" data-accel="b" onClick={() => store.answerCompanyDevice(join, 'business')}>
          <Mn>Switch to &business (evaluation)</Mn>
        </button>
      </div>
    </div>
  )
}