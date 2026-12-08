import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { api, errMsg } from '../lib'
import { useT } from '../i18n'

interface Tab {
  key: number
  cwd?: string
  title: string
}

export function TerminalPanel(props: { sid: string; visible: boolean; openAt: { cwd: string; n: number } | null }): React.JSX.Element {
  const t = useT()
  const [tabs, setTabs] = useState<Tab[]>([{ key: 1, title: t("Shell 1") }])
  const [active, setActive] = useState(1)
  const seq = useRef(1)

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
      if (active === key && rest.length) setActive(rest[rest.length - 1].key)
      return rest
    })
  }

  return (
    <div className="terminal-panel">
      <div className="term-tabs">
        {tabs.map((tt) => (
          <div key={tt.key} className={`term-tab ${tt.key === active ? 'active' : ''}`} onClick={() => setActive(tt.key)}>
            {tt.title}
            <button className="tab-close" onClick={(e) => (e.stopPropagation(), close(tt.key))}>
              ✕
            </button>
          </div>
        ))}
        <button className="icon-btn" title={t("New terminal")} onClick={() => add()}>
          ＋
        </button>
      </div>
      <div className="term-body">
        {tabs.length === 0 && (
          <div className="empty">
            <button className="btn btn-primary" onClick={() => add()}>
              {t("Open a terminal")}
            </button>
          </div>
        )}
        {tabs.map((tt) => (
          <TermView key={tt.key} sid={props.sid} cwd={tt.cwd} visible={props.visible && tt.key === active} onExit={() => close(tt.key)} />
        ))}
      </div>
    </div>
  )
}

function TermView(props: { sid: string; cwd?: string; visible: boolean; onExit: () => void }): React.JSX.Element {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const shellRef = useRef<string | null>(null)
  const onExit = useRef(props.onExit)
  onExit.current = props.onExit

  useEffect(() => {
    const term = new Terminal({
      fontFamily: 'Menlo, Consolas, "DejaVu Sans Mono", monospace',
      fontSize: 13,
      cursorBlink: true,
      scrollback: 10000,
      theme: { background: '#0b0d11', foreground: '#d7dae0', selectionBackground: '#3a4a6b' }
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(ref.current!)
    termRef.current = term
    fitRef.current = fit
    try {
      fit.fit()
    } catch {
      /* hidden */
    }

    let disposed = false
    const offData = api.shell.onData((id, data) => {
      if (id === shellRef.current) term.write(data)
    })
    const offClosed = api.shell.onClosed((id) => {
      if (id === shellRef.current) {
        term.write('\r\n\x1b[90m[session closed]\x1b[0m\r\n')
        shellRef.current = null
      }
    })
    api.shell
      .open(props.sid, term.cols, term.rows, props.cwd)
      .then((id) => {
        if (disposed) return api.ssh.stop(props.sid, id)
        shellRef.current = id
      })
      .catch((e) => term.write(`\x1b[31m${errMsg(e)}\x1b[0m\r\n`))

    const dataSub = term.onData((d) => shellRef.current && api.shell.write(props.sid, shellRef.current, d))
    const resizeSub = term.onResize(({ cols, rows }) => shellRef.current && api.shell.resize(props.sid, shellRef.current, cols, rows))

    // Copy with ⌘C (mac) / Ctrl+Shift+C (Windows) when text is selected. Paste is handled natively.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true
      const mod = api.platform === 'darwin' ? e.metaKey : e.ctrlKey && e.shiftKey
      if (mod && e.key.toLowerCase() === 'c' && term.hasSelection()) {
        navigator.clipboard.writeText(term.getSelection())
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
      ro.disconnect()
      offData()
      offClosed()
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
      termRef.current?.focus()
    })
  }, [props.visible])

  return <div className="term-view" ref={ref} style={{ display: props.visible ? 'block' : 'none' }} />
}
