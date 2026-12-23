import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useT } from './i18n'
import { Icon } from './icons'

// ------------------------------------------------------------------ Modal

/** Long absolute paths in a message as "…/parent/name" (the full text stays in the tooltip). */
export function shortPaths(text: string): string {
  // Only paths that start a word: "https://host/…" is left alone.
  return text.replace(/(^|[\s'"(])((?:[A-Za-z]:\\|\/)[^\s:'"()]{32,})/g, (_m, pre: string, path: string) => {
    const parts = path.split(/[\\/]/).filter(Boolean)
    return pre + (parts.length <= 2 ? path : `…/${parts.slice(-2).join('/')}`)
  })
}

/** Open dialogs, oldest first. */
const modalStack: object[] = []

export function Modal(props: {
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
}): React.JSX.Element {
  const t = useT()
  const onClose = useRef(props.onClose)
  onClose.current = props.onClose
  useEffect(() => {
    // Only the topmost dialog closes on Escape (a confirm over the editor must not also close the editor).
    const token = {}
    modalStack.push(token)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || modalStack[modalStack.length - 1] !== token || e.defaultPrevented) return
      e.preventDefault()
      onClose.current()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      modalStack.splice(modalStack.indexOf(token), 1)
    }
  }, [])
  return (
    // Clicking outside never closes the dialog (it would throw away what was typed); it just nudges it.
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return
        const box = e.currentTarget.firstElementChild as HTMLElement | null
        box?.classList.remove('modal-nudge')
        void box?.offsetWidth // restart the animation
        box?.classList.add('modal-nudge')
      }}
    >
      <div className={`modal ${props.wide ? 'modal-wide' : ''}`} onAnimationEnd={(e) => e.currentTarget.classList.remove('modal-nudge')}>
        <div className="modal-head">
          <h3>{props.title}</h3>
          <button className="icon-btn" onClick={props.onClose} title={t("Close")}>
            <Icon name="x" />
          </button>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer && <div className="modal-foot">{props.footer}</div>}
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ Toasts + dialogs

type ToastKind = 'info' | 'success' | 'error'
interface Toast {
  id: number
  kind: ToastKind
  text: string
}

interface AskOptions {
  title: string
  message?: string
  /** If set, shows a text input and resolves with its value. */
  input?: string
  placeholder?: string
  confirmText?: string
  danger?: boolean
  /** The confirm button stays disabled until this exact text is typed. */
  mustType?: string
  /** Set for production servers: shows the badge and asks for the server name. */
  production?: boolean
  /** Changes nothing on the server (discard edits, forget a saved command): no server name to type. */
  local?: boolean
}

/** One row of a right-click menu; '-' is a separator. */
export type MenuItem =
  | '-'
  | {
      label: string
      /** Shown on the right, e.g. fmtKey('Mod+C'). */
      shortcut?: string
      onClick: () => void
      danger?: boolean
      disabled?: boolean
    }

interface UiApi {
  toast: (text: string, kind?: ToastKind) => void
  /** Resolves true/string on confirm, null on cancel. */
  ask: (o: AskOptions) => Promise<string | true | null>
  /** Open a right-click menu at the mouse. Falsy items are dropped, so `cond && {...}` works. */
  menu: (e: React.MouseEvent | MouseEvent, items: (MenuItem | false | null | undefined)[]) => void
}

const UiContext = createContext<UiApi | null>(null)

/** The server a panel belongs to; set by the workspace so confirmations know about production servers. */
export const ServerScope = createContext<{ name: string; production: boolean } | null>(null)

export function useUi(): UiApi {
  const ctx = useContext(UiContext)
  const scope = useContext(ServerScope)
  if (!ctx) throw new Error('UiProvider missing')
  const prodName = scope?.production ? scope.name : null
  // On a production server every dangerous confirmation asks to type the server's name.
  return useMemo(
    () =>
      prodName === null
        ? ctx
        : {
            ...ctx,
            ask: (o: AskOptions) => (o.danger && !o.local && o.input === undefined && !o.mustType ? ctx.ask({ ...o, mustType: prodName, production: true }) : ctx.ask(o))
          },
    [ctx, prodName]
  )
}

export function UiProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const t = useT()
  const [toasts, setToasts] = useState<Toast[]>([])
  const [dlg, setDlg] = useState<(AskOptions & { resolve: (v: string | true | null) => void }) | null>(null)
  const [value, setValue] = useState('')
  const [ctx, setCtx] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const seq = useRef(0)

  const menu = useCallback((e: React.MouseEvent | MouseEvent, items: (MenuItem | false | null | undefined)[]) => {
    e.preventDefault()
    e.stopPropagation()
    // No separators at the ends or twice in a row.
    const clean = items.filter((x): x is MenuItem => !!x).filter((x, i, a) => x !== '-' || (i > 0 && i < a.length - 1 && a[i - 1] !== '-'))
    if (clean.length) setCtx({ x: e.clientX, y: e.clientY, items: clean })
  }, [])

  const toast = useCallback((text: string, kind: ToastKind = 'info') => {
    const id = ++seq.current
    setToasts((tt) => [...tt, { id, kind, text }])
    setTimeout(() => setToasts((tt) => tt.filter((x) => x.id !== id)), kind === 'error' ? 8000 : 3500)
  }, [])

  const ask = useCallback((o: AskOptions) => {
    return new Promise<string | true | null>((resolve) => {
      setValue(o.input ?? '')
      if (o.mustType !== undefined) setValue('')
      setDlg({ ...o, resolve })
    })
  }, [])

  const close = (v: string | true | null): void => {
    dlg?.resolve(v)
    setDlg(null)
  }
  const typedOk = !dlg?.mustType || value.trim() === dlg.mustType
  const submit = (): void => {
    if (!typedOk) return
    close(dlg?.input !== undefined ? value : true)
  }

  return (
    <UiContext.Provider value={{ toast, ask, menu }}>
      {children}
      {ctx && <ContextMenu {...ctx} onClose={() => setCtx(null)} />}
      <div className="toasts">
        {toasts.map((tt) => (
          <div
            key={tt.id}
            className={`toast toast-${tt.kind}`}
            title={tt.text !== shortPaths(tt.text) || tt.text.length > 160 ? tt.text : undefined}
            onClick={() => setToasts((x) => x.filter((y) => y.id !== tt.id))}
          >
            {shortPaths(tt.text)}
          </div>
        ))}
      </div>
      {dlg && (
        <Modal
          title={dlg.title}
          onClose={() => close(null)}
          footer={
            <>
              {/* Enter presses the focused button: Cancel for dangerous actions, else the confirm button. */}
              <button className="btn" onClick={() => close(null)} autoFocus={dlg.danger && dlg.input === undefined}>
                {t("Cancel")}
              </button>
              <button
                className={`btn ${dlg.danger ? 'btn-danger' : 'btn-primary'}`}
                onClick={submit}
                disabled={!typedOk}
                autoFocus={!dlg.danger && dlg.input === undefined && !dlg.mustType}
              >
                {dlg.confirmText ?? 'OK'}
              </button>
            </>
          }
        >
          {dlg.message && <p className="dlg-msg">{dlg.message}</p>}
          {dlg.mustType !== undefined && (
            <div className="prod-confirm">
              <div className="prod-confirm-head">
                {dlg.production && <span className="prod-badge">PRODUCTION</span>}{' '}
                {dlg.production ? t('Type the server name to confirm:') : t('Type this to confirm:')} <b className="mono">{dlg.mustType}</b>
              </div>
              <input
                autoFocus
                className="input mono"
                value={value}
                placeholder={dlg.mustType}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && submit()}
              />
            </div>
          )}
          {dlg.input !== undefined && (
            <input
              autoFocus
              className="input"
              value={value}
              placeholder={dlg.placeholder}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && submit()}
            />
          )}
        </Modal>
      )}
    </UiContext.Provider>
  )
}

// ------------------------------------------------------------------ Context menu

function ContextMenu(props: { x: number; y: number; items: MenuItem[]; onClose: () => void }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: props.x, top: props.y })
  const [hover, setHover] = useState(-1)
  const items = props.items
  const close = props.onClose

  // Keep it on screen: flip left / up when it would overflow.
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setPos({
      left: props.x + r.width > window.innerWidth - 4 ? Math.max(4, props.x - r.width) : props.x,
      top: props.y + r.height > window.innerHeight - 4 ? Math.max(4, window.innerHeight - r.height - 4) : props.y
    })
    el.focus()
  }, [props.x, props.y])

  useEffect(() => {
    const down = (e: MouseEvent): void => {
      if (!ref.current?.contains(e.target as Node)) close()
    }
    window.addEventListener('mousedown', down, true)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    window.addEventListener('wheel', close, { passive: true })
    return () => {
      window.removeEventListener('mousedown', down, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('wheel', close)
    }
  }, [close])

  const enabled = items.map((x, i) => (x !== '-' && !x.disabled ? i : -1)).filter((i) => i >= 0)
  const run = (i: number): void => {
    const it = items[i]
    if (it === '-' || !it || it.disabled) return
    close()
    it.onClick()
  }
  const onKey = (e: React.KeyboardEvent): void => {
    e.stopPropagation()
    if (e.key === 'Escape') return close()
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const at = enabled.indexOf(hover)
      const next = e.key === 'ArrowDown' ? enabled[(at + 1) % enabled.length] : enabled[(at - 1 + enabled.length) % enabled.length]
      setHover(next ?? -1)
    } else if (e.key === 'Enter' && hover >= 0) {
      e.preventDefault()
      run(hover)
    }
  }

  return (
    <div className="ctx-menu" ref={ref} style={pos} tabIndex={-1} onKeyDown={onKey} onContextMenu={(e) => e.preventDefault()}>
      {items.map((it, i) =>
        it === '-' ? (
          <div key={i} className="ctx-sep" />
        ) : (
          <button
            key={i}
            className={`ctx-item ${it.danger ? 'danger' : ''} ${hover === i ? 'hover' : ''}`}
            disabled={it.disabled}
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover(-1)}
            onClick={() => run(i)}
          >
            <span>{it.label}</span>
            {it.shortcut && <span className="ctx-key">{it.shortcut}</span>}
          </button>
        )
      )}
    </div>
  )
}

export function Spinner(): React.JSX.Element {
  const t = useT()
  return <span className="spinner" />
}
