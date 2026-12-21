import { useRef, useState } from 'react'
import { useT } from '../i18n'
import { Modal } from '../ui'

/**
 * Saved commands can hold blanks: {{name}} or {{name=default}}, e.g. `pm2 restart {{app}}`.
 * Before running, the user fills them in; the last value of each name is remembered.
 */
const VAR_RE = /\{\{\s*([A-Za-z_][\w.-]*)\s*(?:=([^}]*))?\}\}/g
const LAST_KEY = 'serverhub.cmdVars'

export interface CommandVar {
  name: string
  def: string
}

export function commandVars(cmd: string): CommandVar[] {
  const out: CommandVar[] = []
  for (const m of cmd.matchAll(VAR_RE)) if (!out.some((v) => v.name === m[1])) out.push({ name: m[1], def: (m[2] ?? '').trim() })
  return out
}

export function fillCommand(cmd: string, values: Record<string, string>): string {
  return cmd.replace(VAR_RE, (_m, name: string) => values[name] ?? '')
}

function lastValues(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_KEY) ?? '{}')
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

/** fill(cmd) resolves to the command with its blanks filled, or null if cancelled; render `dialog` somewhere. */
export function useCommandVars(): { fill: (cmd: string) => Promise<string | null>; dialog: React.JSX.Element | null } {
  const [req, setReq] = useState<{ cmd: string; vars: CommandVar[] } | null>(null)
  const done = useRef<((v: string | null) => void) | null>(null)
  const fill = (cmd: string): Promise<string | null> => {
    const vars = commandVars(cmd)
    if (!vars.length) return Promise.resolve(cmd)
    done.current?.(null)
    return new Promise((resolve) => {
      done.current = resolve
      setReq({ cmd, vars })
    })
  }
  const finish = (v: string | null): void => {
    done.current?.(v)
    done.current = null
    setReq(null)
  }
  return { fill, dialog: req && <VarsModal key={req.cmd} cmd={req.cmd} vars={req.vars} onDone={finish} /> }
}

function VarsModal(props: { cmd: string; vars: CommandVar[]; onDone: (cmd: string | null) => void }): React.JSX.Element {
  const t = useT()
  const [values, setValues] = useState<Record<string, string>>(() => {
    const last = lastValues()
    return Object.fromEntries(props.vars.map((v) => [v.name, last[v.name] ?? v.def]))
  })
  const missing = props.vars.filter((v) => !values[v.name]?.trim())
  const preview = fillCommand(props.cmd, values)
  const submit = (): void => {
    if (missing.length) return
    localStorage.setItem(LAST_KEY, JSON.stringify({ ...lastValues(), ...values }))
    props.onDone(preview)
  }
  return (
    <Modal
      title={t('Fill in the command')}
      onClose={() => props.onDone(null)}
      footer={
        <>
          <div className="spacer" />
          <button className="btn" onClick={() => props.onDone(null)}>
            {t('Cancel')}
          </button>
          <button className="btn btn-primary" disabled={missing.length > 0} onClick={submit}>
            {t('Continue')}
          </button>
        </>
      }
    >
      <form
        className="form-grid vars-form"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        {props.vars.map((v, i) => (
          <label key={v.name}>
            <span className="mono">{v.name}</span>
            <input className="input mono" autoFocus={i === 0} value={values[v.name] ?? ''} placeholder={v.def} onChange={(e) => setValues({ ...values, [v.name]: e.target.value })} />
          </label>
        ))}
        <button type="submit" hidden />
      </form>
      <div className="muted small">{t('Command')}:</div>
      <pre className="pre vars-preview">$ {preview}</pre>
    </Modal>
  )
}
