import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useT } from './i18n'

// ------------------------------------------------------------------ Modal

export function Modal(props: {
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
}): React.JSX.Element {
  const t = useT()
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') props.onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [props.onClose])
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
            ✕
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
}

interface UiApi {
  toast: (text: string, kind?: ToastKind) => void
  /** Resolves true/string on confirm, null on cancel. */
  ask: (o: AskOptions) => Promise<string | true | null>
}

const UiContext = createContext<UiApi | null>(null)

export function useUi(): UiApi {
  const ctx = useContext(UiContext)
  if (!ctx) throw new Error('UiProvider missing')
  return ctx
}

export function UiProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const t = useT()
  const [toasts, setToasts] = useState<Toast[]>([])
  const [dlg, setDlg] = useState<(AskOptions & { resolve: (v: string | true | null) => void }) | null>(null)
  const [value, setValue] = useState('')
  const seq = useRef(0)

  const toast = useCallback((text: string, kind: ToastKind = 'info') => {
    const id = ++seq.current
    setToasts((tt) => [...tt, { id, kind, text }])
    setTimeout(() => setToasts((tt) => tt.filter((x) => x.id !== id)), kind === 'error' ? 8000 : 3500)
  }, [])

  const ask = useCallback((o: AskOptions) => {
    return new Promise<string | true | null>((resolve) => {
      setValue(o.input ?? '')
      setDlg({ ...o, resolve })
    })
  }, [])

  const close = (v: string | true | null): void => {
    dlg?.resolve(v)
    setDlg(null)
  }
  const submit = (): void => close(dlg?.input !== undefined ? value : true)

  return (
    <UiContext.Provider value={{ toast, ask }}>
      {children}
      <div className="toasts">
        {toasts.map((tt) => (
          <div key={tt.id} className={`toast toast-${tt.kind}`} onClick={() => setToasts((x) => x.filter((y) => y.id !== tt.id))}>
            {tt.text}
          </div>
        ))}
      </div>
      {dlg && (
        <Modal
          title={dlg.title}
          onClose={() => close(null)}
          footer={
            <>
              <button className="btn" onClick={() => close(null)}>
                {t("Cancel")}
              </button>
              <button className={`btn ${dlg.danger ? 'btn-danger' : 'btn-primary'}`} onClick={submit}>
                {dlg.confirmText ?? 'OK'}
              </button>
            </>
          }
        >
          {dlg.message && <p className="dlg-msg">{dlg.message}</p>}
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

export function Spinner(): React.JSX.Element {
  const t = useT()
  return <span className="spinner" />
}
