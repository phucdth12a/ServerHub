import { useEffect, useRef, useState } from 'react'
import { useCommandVars } from './CommandVars'
import type { Snippet } from '@shared/types'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import '@xterm/xterm/css/xterm.css'
import { api, errMsg } from '../lib'
import { useT } from '../i18n'
import { useUi } from '../ui'
import { fmtKey } from '../keys'
import { Icon } from '../icons'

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
  const [tabs, setTabs] = useState<Tab[]>([{ key: 1, title: t("Shell 1") }])
  const [active, setActive] = useState(1)
  /** Second terminal shown next to the active one (split view). */
  const [split, setSplit] = useState<number | null>(null)
  const seq = useRef(1)
  const writers = useRef(new Map<number, (d: string) => void>())
  const [snipOpen, setSnipOpen] = useState(false)
  const [snippets, setSnippets] = useState<{ own: Snippet[]; shared: Snippet[] }>({ own: [], shared: [] })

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
    if (cmd !== null) writers.current.get(target)?.(cmd)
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
    if (split !== null) return setSplit(null)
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
          ◫ {split !== null ? t('Unsplit') : t('Split')}
        </button>
        <span className="muted small term-hint">
          {fmtKey(window.api.platform === 'darwin' ? 'Mod+F' : 'Mod+Shift+F')} {t('find')} · {fmtKey('Mod+=')}/{fmtKey('Mod+-')} {t('font size')}
        </span>
        <div className="spacer" />
        <div className="dropdown">
          <button className="btn btn-xs" disabled={!tabs.length} onClick={openSnippets} title={t('Type a saved command into the terminal')}>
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
      <div className={`term-body ${split !== null ? 'split' : ''}`}>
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
            cwd={tt.cwd}
            visible={props.visible && (tt.key === active || tt.key === split)}
            focus={tt.key === active}
            order={tt.key === split ? 1 : 0}
            onExit={() => close(tt.key)}
            register={(w) => (w ? writers.current.set(tt.key, w) : writers.current.delete(tt.key))}
          />
        ))}
      </div>
    </div>
  )
}

function TermView(props: {
  sid: string
  cwd?: string
  visible: boolean
  /** Takes the keyboard when shown (the left one in split view). */
  focus: boolean
  order: number
  onExit: () => void
  register: (write: ((d: string) => void) | null) => void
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
    const offData = api.shell.onData((id, data) => {
      if (id === shellRef.current) term.write(data)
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
    props.register((d) => shellRef.current && api.shell.write(props.sid, shellRef.current, d))

    const dataSub = term.onData((d) => shellRef.current && api.shell.write(props.sid, shellRef.current, d))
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
