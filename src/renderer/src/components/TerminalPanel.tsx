import { useContext, useEffect, useRef, useState } from 'react'
import { useCommandVars } from './CommandVars'
import type { Snippet } from '@shared/types'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import '@xterm/xterm/css/xterm.css'
import { api, errMsg } from '../lib'
import { useT } from '../i18n'
import { ServerScope, useUi } from '../ui'
import { fmtKey } from '../keys'
import { Icon } from '../icons'
import { addRecent, recentKey, useRecent } from './HistoryInput'
import { commandTracker } from '../termHistory'

/** What the panel can do with one terminal. */
interface TermHandle {
  /** Send text to the shell as if typed. */
  send: (d: string) => void
  focus: () => void
}

/** Terminal output made readable for a log file: no colours or cursor moves, no progress-bar redraws. */
function plainText(d: string): string {
  let s = d
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC: window titles, links
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // CSI: colours, cursor, erase
    .replace(/\x1b[()][\w]|\x1b[=>78A-Za-z]/g, '')
    .replace(/\x07/g, '')
    .replace(/\r\n/g, '\n')
  // Backspace erases the character before it ("ab\b \b" is "a").
  for (let prev = ''; prev !== s; ) {
    prev = s
    s = s.replace(/[^\n\x08]\x08/g, '')
  }
  s = s.replace(/\x08/g, '')
  // A carriage return redraws the line: keep what was drawn last.
  return s.replace(/[^\n]*\r(?=[^\n])/g, '').replace(/\r/g, '')
}

const stamp = (): string => new Date().toLocaleString()

/** How many typed command lines are kept per server. */
const TERM_HISTORY_MAX = 300

const FONT_KEY = 'serverhub.termFontSize'
const FONT_EVENT = 'serverhub:termfont'
const fontSize = (): number => Math.min(28, Math.max(9, Number(localStorage.getItem(FONT_KEY)) || 13))
/** Change the font size of every terminal (and remember it). 0 resets. */
function setFontSize(delta: number): void {
  const next = delta === 0 ? 13 : Math.min(28, Math.max(9, fontSize() + delta))
  localStorage.setItem(FONT_KEY, String(next))
  window.dispatchEvent(new Event(FONT_EVENT))
}

interface Tab {
  key: number
  cwd?: string
  title: string
}

export function TerminalPanel(props: { sid: string; serverId: string; visible: boolean; openAt: { cwd: string; n: number } | null }): React.JSX.Element {
  const t = useT()
  const { ask, toast } = useUi()
  const [tabs, setTabs] = useState<Tab[]>([{ key: 1, title: t("Shell 1") }])
  const [active, setActive] = useState(1)
  /** Second terminal shown next to the active one (split view). */
  const [split, setSplit] = useState<number | null>(null)
  const seq = useRef(1)
  const writers = useRef(new Map<number, TermHandle>())
  const scope = useContext(ServerScope)
  /** Split view: what is typed in one terminal goes to the other too. */
  const [broadcast, setBroadcast] = useState(false)
  const both = broadcast && split !== null
  /** Terminals being recorded to a file: tab key → log id and path. */
  const [logs, setLogs] = useState<Record<number, { id: string; path: string }>>({})
  const logsRef = useRef(logs)
  logsRef.current = logs
  const [snipOpen, setSnipOpen] = useState(false)
  const [histOpen, setHistOpen] = useState(false)
  const [snippets, setSnippets] = useState<{ own: Snippet[]; shared: Snippet[] }>({ own: [], shared: [] })

  /** Type text into the active terminal (and the other one when typing in both), then focus it. */
  const typeInto = (text: string): void => {
    for (const key of both ? [active, split!] : [active]) writers.current.get(key)?.send(text)
    writers.current.get(active)?.focus()
  }
  /** Type a command from the history into the active terminal; `enter` runs it too. */
  const typeIn = (cmd: string, enter = false): void => {
    setHistOpen(false)
    typeInto(enter ? `${cmd}\r` : cmd)
  }

  const startLog = async (key: number): Promise<void> => {
    const tab = tabs.find((x) => x.key === key)
    const name = `${(scope?.name ?? 'server').replace(/\s+/g, '-')}-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')}.log`
    try {
      const r = await api.termlog.start(name, `\n===== ServerHub · ${scope?.name ?? ''} · ${tab?.title ?? ''} · ${stamp()} =====\n`)
      if (!r) return
      setLogs((cur) => ({ ...cur, [key]: r }))
      toast(t('Recording this terminal to {path}', { path: r.path }), 'success')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }
  const stopLog = (key: number): void => {
    const l = logsRef.current[key]
    if (!l) return
    api.termlog.stop(l.id, `\n===== ${t('end')} · ${stamp()} =====\n`)
    setLogs((cur) => {
      const { [key]: _gone, ...rest } = cur
      return rest
    })
  }
  // Disconnected or closed: finish every log file.
  useEffect(
    () => () => {
      for (const l of Object.values(logsRef.current)) api.termlog.stop(l.id, `\n===== ${stamp()} =====\n`)
    },
    []
  )
  const saveSnippet = async (command: string): Promise<void> => {
    const name = await ask({ title: t('Save command'), input: command.slice(0, 40), placeholder: t('Name'), confirmText: t('Save') })
    if (typeof name !== 'string' || !name.trim()) return
    const own = (await api.servers.list()).find((s) => s.id === props.serverId)?.snippets ?? []
    await api.servers.setExtras(props.serverId, { snippets: [...own, { id: crypto.randomUUID(), name: name.trim(), command }] })
    toast(t('Command saved for this server'), 'success')
  }

  const openSnippets = async (): Promise<void> => {
    const [all, settings] = await Promise.all([api.servers.list(), api.app.settings()])
    setSnippets({ own: all.find((s) => s.id === props.serverId)?.snippets ?? [], shared: settings.globalSnippets })
    setSnipOpen((v) => !v)
  }
  /** Type a saved command into the active terminal, without pressing Enter, so it can be checked first. */
  const vars = useCommandVars()
  const insert = async (template: string): Promise<void> => {
    setSnipOpen(false)
    const target = active
    const cmd = await vars.fill(template)
    if (cmd === null) return
    for (const key of both && target === active ? [target, split!] : [target]) writers.current.get(key)?.send(cmd)
    writers.current.get(target)?.focus()
  }

  const add = (cwd?: string): void => {
    const key = ++seq.current
    setTabs((tt) => [...tt, { key, cwd, title: cwd ? cwd.split('/').pop() || '/' : `Shell ${key}` }])
    setActive(key)
  }

  // "Terminal here" from the file browser opens a new tab at that folder.
  const lastOpen = useRef(0)
  useEffect(() => {
    if (props.openAt && props.openAt.n !== lastOpen.current) {
      lastOpen.current = props.openAt.n
      add(props.openAt.cwd)
    }
  }, [props.openAt])

  const close = (key: number): void => {
    stopLog(key)
    setTabs((tt) => {
      const rest = tt.filter((x) => x.key !== key)
      if (split === key) setSplit(null)
      if (active === key && rest.length) {
        // The split terminal takes over the whole panel.
        const next = split !== null && split !== key ? split : rest[rest.length - 1].key
        setActive(next)
        if (next === split) setSplit(null)
      }
      return rest
    })
  }

  const toggleSplit = (): void => {
    if (split !== null) {
      setBroadcast(false)
      return setSplit(null)
    }
    const key = ++seq.current
    setTabs((tt) => [...tt, { key, title: `Shell ${key}` }])
    setSplit(key)
  }

  return (
    <div className="terminal-panel">
      <div className="term-tabs">
        {tabs.map((tt) => (
          <div
            key={tt.key}
            className={`term-tab ${tt.key === active || tt.key === split ? 'active' : ''}`}
            onClick={() => tt.key !== split && setActive(tt.key)}
          >
            {logs[tt.key] && <span className="rec-dot" title={t('Recording to {path}', { path: logs[tt.key].path })} />}
            {tt.title}
            <button className="tab-close" onClick={(e) => (e.stopPropagation(), close(tt.key))}>
              <Icon name="x" />
            </button>
          </div>
        ))}
        <button className="icon-btn" title={t("New terminal")} onClick={() => add()}>
          <Icon name="plus" />
        </button>
        <button className={`btn btn-xs ${split !== null ? 'btn-primary' : ''}`} onClick={toggleSplit} title={t('Two terminals side by side')}>
          <Icon name="columns" /> {split !== null ? t('Unsplit') : t('Split')}
        </button>
        {split !== null && (
          <button
            className={`btn btn-xs ${broadcast ? 'btn-warn' : ''}`}
            onClick={() => (setBroadcast((v) => !v), writers.current.get(active)?.focus())}
            title={t('What you type goes to both terminals: run the same thing in two places at once')}
          >
            <Icon name="sync" /> {broadcast ? t('Typing in both') : t('Type in both')}
          </button>
        )}
        {tabs.length > 0 &&
          (logs[active] ? (
            <button className="btn btn-xs btn-rec" onClick={() => stopLog(active)} title={logs[active].path}>
              <span className="rec-dot" /> {t('Stop recording')}
            </button>
          ) : (
            <button className="btn btn-xs" onClick={() => startLog(active)} title={t('Save everything shown in this terminal to a text file on this computer')}>
              <span className="rec-dot off" /> {t('Record')}
            </button>
          ))}
        <span className="muted small term-hint">
          {fmtKey(window.api.platform === 'darwin' ? 'Mod+F' : 'Mod+Shift+F')} {t('find')} · {fmtKey('Mod+=')}/{fmtKey('Mod+-')} {t('font size')}
        </span>
        <div className="spacer" />
        <div className="dropdown">
          <button className={`btn btn-xs ${histOpen ? 'btn-primary' : ''}`} disabled={!tabs.length} onClick={() => (setHistOpen((v) => !v), setSnipOpen(false))} title={t('Commands typed in the terminal on this server')}>
            <Icon name="history" /> {t('History')} <Icon name="chevron-down" size={12} />
          </button>
          {histOpen && <TermHistoryMenu serverId={props.serverId} onType={typeIn} onSave={saveSnippet} onClose={() => setHistOpen(false)} />}
        </div>
        <div className="dropdown">
          <button className="btn btn-xs" disabled={!tabs.length} onClick={() => (setHistOpen(false), openSnippets())} title={t('Type a saved command into the terminal')}>
            <Icon name="star" /> {t('Saved commands')} <Icon name="chevron-down" size={12} />
          </button>
          {snipOpen && (
            <div className="dropdown-menu" onMouseLeave={() => setSnipOpen(false)}>
              {!snippets.own.length && !snippets.shared.length && <div className="muted small pad">{t('No saved commands. Add them in Run command or Settings.')}</div>}
              {snippets.own.length > 0 && <div className="dropdown-label">{t('This server')}</div>}
              {snippets.own.map((s) => (
                <button key={s.id} onClick={() => insert(s.command)} title={s.command}>
                  {s.name}
                </button>
              ))}
              {snippets.shared.length > 0 && <div className="dropdown-label">{t('Shared')}</div>}
              {snippets.shared.map((s) => (
                <button key={s.id} onClick={() => insert(s.command)} title={s.command}>
                  {s.name}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      {vars.dialog}
      <div className={`term-body ${split !== null ? 'split' : ''} ${both ? 'broadcast' : ''}`}>
        {tabs.length === 0 && (
          <div className="empty">
            <button className="btn btn-primary" onClick={() => add()}>
              {t("Open a terminal")}
            </button>
          </div>
        )}
        {tabs.map((tt) => (
          <TermView
            key={tt.key}
            sid={props.sid}
            serverId={props.serverId}
            cwd={tt.cwd}
            visible={props.visible && (tt.key === active || tt.key === split)}
            focus={tt.key === active}
            order={tt.key === split ? 1 : 0}
            onExit={() => close(tt.key)}
            register={(w) => (w ? writers.current.set(tt.key, w) : writers.current.delete(tt.key))}
            logId={logs[tt.key]?.id}
            recording={!!logs[tt.key]}
            onInput={(d) => {
              // Typing in both: keys pressed in one of the two shown terminals go to the other as well.
              if (!both || (tt.key !== active && tt.key !== split)) return
              writers.current.get(tt.key === active ? split! : active)?.send(d)
            }}
          />
        ))}
      </div>
    </div>
  )
}

/** The command lines typed in this server's terminals, newest first: type one in again, run it or save it. */
function TermHistoryMenu(props: { serverId: string; onType: (cmd: string, enter?: boolean) => void; onSave: (cmd: string) => void; onClose: () => void }): React.JSX.Element {
  const t = useT()
  const recent = useRecent<string>(recentKey('term', props.serverId), { max: TERM_HISTORY_MAX })
  const [q, setQ] = useState('')
  const [hi, setHi] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  // Every word must appear, in any order: "pm2 api" finds "pm2 logs api --lines 50".
  const shown = recent.items.filter((c) => words.every((w) => c.toLowerCase().includes(w)))

  useEffect(() => setHi(0), [q])
  useEffect(() => {
    listRef.current?.children[hi]?.scrollIntoView({ block: 'nearest' })
  }, [hi])
  useEffect(() => {
    const away = (e: MouseEvent): void => {
      // The menu's dropdown holds its toggle button too: that one closes it by itself.
      if (!boxRef.current?.parentElement?.contains(e.target as Node)) props.onClose()
    }
    document.addEventListener('mousedown', away)
    return () => document.removeEventListener('mousedown', away)
  }, [props.onClose])

  return (
    <div ref={boxRef} className="dropdown-menu term-hist">
      <input
        className="input input-sm"
        autoFocus
        placeholder={t('Search typed commands…')}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') (e.preventDefault(), setHi((h) => Math.min(shown.length - 1, h + 1)))
          else if (e.key === 'ArrowUp') (e.preventDefault(), setHi((h) => Math.max(0, h - 1)))
          else if (e.key === 'Enter' && shown[hi]) (e.preventDefault(), props.onType(shown[hi], e.metaKey || e.ctrlKey))
          else if (e.key === 'Escape') (e.stopPropagation(), props.onClose())
        }}
      />
      {!recent.items.length ? (
        <div className="muted small pad">{t('Commands you type in the terminal show up here, for this server only. Start a line with a space to keep it out.')}</div>
      ) : !shown.length ? (
        <div className="muted small pad">{t('Nothing matches.')}</div>
      ) : (
        <div className="hist-list" ref={listRef}>
          {shown.map((c, n) => (
            <div key={c} className={`hist-item ${n === hi ? 'active' : ''}`} onMouseEnter={() => setHi(n)} onClick={() => props.onType(c)} title={c}>
              <span className="hist-text mono">{c}</span>
              <button type="button" className="hist-x" title={t('Run')} onClick={(e) => (e.stopPropagation(), props.onType(c, true))}>
                <Icon name="play" size={12} />
              </button>
              <button type="button" className="hist-x" title={t('Save as a saved command')} onClick={(e) => (e.stopPropagation(), props.onClose(), props.onSave(c))}>
                <Icon name="star" size={12} />
              </button>
              <button type="button" className="hist-x" title={t('Remove from history')} onClick={(e) => (e.stopPropagation(), recent.remove(c))}>
                <Icon name="x" size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
      {recent.items.length > 0 && (
        <div className="hist-foot">
          <span className="muted">{t('Enter types it in · {mod}+Enter runs it', { mod: fmtKey('Mod') })}</span>
          <button type="button" className="link" onClick={recent.clear}>
            {t('Clear history')}
          </button>
        </div>
      )}
    </div>
  )
}

function TermView(props: {
  sid: string
  serverId: string
  cwd?: string
  visible: boolean
  /** Takes the keyboard when shown (the left one in split view). */
  focus: boolean
  order: number
  onExit: () => void
  register: (handle: TermHandle | null) => void
  /** Output is appended to this terminal log (see api.termlog). */
  logId?: string
  recording: boolean
  /** Keys the user pressed here (not text typed in from menus). */
  onInput: (d: string) => void
}): React.JSX.Element {
  const t = useT()
  const { menu } = useUi()
  const ref = useRef<HTMLDivElement>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const findInput = useRef<HTMLInputElement>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [notFound, setNotFound] = useState(false)
  const shellRef = useRef<string | null>(null)
  const onExit = useRef(props.onExit)
  onExit.current = props.onExit
  const logRef = useRef(props.logId)
  logRef.current = props.logId
  const onInput = useRef(props.onInput)
  onInput.current = props.onInput

  useEffect(() => {
    const term = new Terminal({
      fontFamily: 'Menlo, Consolas, "DejaVu Sans Mono", monospace',
      fontSize: fontSize(),
      cursorBlink: true,
      scrollback: 10000,
      theme: { background: '#0b0d11', foreground: '#d7dae0', selectionBackground: '#3a4a6b' }
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    const search = new SearchAddon()
    term.loadAddon(search)
    searchRef.current = search
    const onFont = (): void => {
      term.options.fontSize = fontSize()
      try {
        fit.fit()
      } catch {
        /* hidden */
      }
    }
    window.addEventListener(FONT_EVENT, onFont)
    term.open(ref.current!)
    termRef.current = term
    fitRef.current = fit
    try {
      fit.fit()
    } catch {
      /* hidden */
    }

    let disposed = false
    /** The shell ended because the connection dropped: open a new one once it is back. */
    let lost = false
    // Command lines typed here are kept per server (see the History menu).
    const tracker = commandTracker(term, (cmd) => addRecent(recentKey('term', props.serverId), cmd, TERM_HISTORY_MAX))
    const offData = api.shell.onData((id, data) => {
      if (id !== shellRef.current) return
      term.write(data, tracker.output)
      if (logRef.current) api.termlog.write(logRef.current, plainText(data))
    })
    const offClosed = api.shell.onClosed((id) => {
      if (id === shellRef.current) {
        term.write('\r\n\x1b[90m[session closed]\x1b[0m\r\n')
        shellRef.current = null
        lost = true
      }
    })
    const openShell = (): void => {
      api.shell
        .open(props.sid, term.cols, term.rows, props.cwd)
        .then((id) => {
          if (disposed) return api.ssh.stop(props.sid, id)
          shellRef.current = id
          lost = false
        })
        .catch((e) => term.write(`\x1b[31m${errMsg(e)}\x1b[0m\r\n`))
    }
    openShell()
    const offState = api.ssh.onState((st) => {
      if (st.sessionId !== props.sid) return
      if (st.state === 'reconnecting' && st.attempt === 1) term.write('\r\n\x1b[33m[connection lost, reconnecting…]\x1b[0m\r\n')
      if (st.state === 'connected' && lost && !shellRef.current) {
        term.write('\x1b[32m[reconnected: new shell]\x1b[0m\r\n')
        openShell()
      }
    })
    const send = (d: string): void => {
      if (!shellRef.current) return
      tracker.input(d)
      api.shell.write(props.sid, shellRef.current, d)
    }
    props.register({ send, focus: () => term.focus() })

    const dataSub = term.onData((d) => {
      send(d)
      onInput.current(d)
    })
    const resizeSub = term.onResize(({ cols, rows }) => shellRef.current && api.shell.resize(props.sid, shellRef.current, cols, rows))

    // Copy with ⌘C (mac) / Ctrl+Shift+C (Windows) when text is selected. Paste is handled natively.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true
      const mac = api.platform === 'darwin'
      const mod = mac ? e.metaKey : e.ctrlKey && e.shiftKey
      if (mod && e.key.toLowerCase() === 'c' && term.hasSelection()) {
        navigator.clipboard.writeText(term.getSelection())
        return false
      }
      // Find: ⌘F (Ctrl+Shift+F elsewhere: Ctrl+F belongs to the shell).
      if (mod && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setFindOpen(true)
        requestAnimationFrame(() => findInput.current?.select())
        return false
      }
      // Font size: ⌘= / ⌘- / ⌘0 (Ctrl on Windows and Linux).
      const zoom = mac ? e.metaKey : e.ctrlKey
      if (zoom && !e.altKey && (e.key === '=' || e.key === '+' || e.key === '-' || e.key === '0')) {
        e.preventDefault()
        setFontSize(e.key === '0' ? 0 : e.key === '-' ? -1 : 1)
        return false
      }
      return true
    })

    const ro = new ResizeObserver(() => {
      if (ref.current?.offsetParent) {
        try {
          fit.fit()
        } catch {
          /* ignore */
        }
      }
    })
    ro.observe(ref.current!)

    return () => {
      disposed = true
      window.removeEventListener(FONT_EVENT, onFont)
      ro.disconnect()
      offData()
      offClosed()
      offState()
      props.register(null)
      dataSub.dispose()
      resizeSub.dispose()
      if (shellRef.current) api.ssh.stop(props.sid, shellRef.current)
      tracker.dispose()
      term.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.sid])

  useEffect(() => {
    if (!props.visible) return
    requestAnimationFrame(() => {
      try {
        fitRef.current?.fit()
      } catch {
        /* ignore */
      }
      if (props.focus) termRef.current?.focus()
    })
  }, [props.visible, props.focus])

  const find = (dir: 'next' | 'prev', q = query): void => {
    const s = searchRef.current
    if (!s || !q) return setNotFound(false)
    const found = dir === 'next' ? s.findNext(q, { caseSensitive: false }) : s.findPrevious(q, { caseSensitive: false })
    setNotFound(!found)
  }
  const closeFind = (): void => {
    setFindOpen(false)
    searchRef.current?.clearDecorations()
    termRef.current?.clearSelection()
    termRef.current?.focus()
  }

  const onContextMenu = (e: React.MouseEvent): void => {
    const term = termRef.current
    if (!term) return
    const mac = window.api.platform === 'darwin'
    menu(e, [
      { label: t('Copy'), shortcut: fmtKey(mac ? 'Mod+C' : 'Mod+Shift+C'), disabled: !term.hasSelection(), onClick: () => navigator.clipboard.writeText(term.getSelection()) },
      {
        label: t('Paste'),
        shortcut: fmtKey('Mod+V'),
        onClick: async () => {
          term.paste(await window.api.app.readClipboard())
          term.focus()
        }
      },
      { label: t('Select all'), onClick: () => term.selectAll() },
      '-',
      { label: t('Clear screen'), onClick: () => (term.clear(), term.focus()) }
    ])
  }

  return (
    <div className="term-wrap" style={{ display: props.visible ? 'flex' : 'none', order: props.order }}>
      {props.recording && <div className="term-rec">REC</div>}
      {findOpen && (
        <div className="term-find">
          <input
            ref={findInput}
            className="input input-sm"
            autoFocus
            placeholder={t('Find in terminal…')}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              find('next', e.target.value)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') find(e.shiftKey ? 'prev' : 'next')
              else if (e.key === 'Escape') closeFind()
            }}
          />
          {notFound && <span className="bad small">{t('Not found')}</span>}
          <button className="icon-btn" title={`${t('Previous')} (⇧↩)`} onClick={() => find('prev')}>
            <Icon name="arrow-up" />
          </button>
          <button className="icon-btn" title={`${t('Next')} (↩)`} onClick={() => find('next')}>
            <Icon name="arrow-down" />
          </button>
          <button className="icon-btn" title={t('Close')} onClick={closeFind}>
            <Icon name="x" />
          </button>
        </div>
      )}
      <div className="term-view" ref={ref} onContextMenu={onContextMenu} />
    </div>
  )
}
