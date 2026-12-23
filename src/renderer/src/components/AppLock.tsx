import { useEffect, useRef, useState } from 'react'
import type { LockConfig } from '@shared/types'
import { api, errMsg } from '../lib'
import { Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { Icon } from '../icons'

/** Whether the app is locked now (and its settings), kept up to date. */
export function useLock(): [LockConfig | null, () => void] {
  const [cfg, setCfg] = useState<LockConfig | null>(null)
  const reload = (): void => void api.lock.config().then(setCfg)
  useEffect(() => {
    reload()
    return api.lock.onState((locked) => setCfg((c) => (c ? { ...c, locked } : c)))
  }, [])
  return [cfg, reload]
}

/** Covers the whole window until the password (or Touch ID) is given. */
export function LockScreen({ cfg }: { cfg: LockConfig }): React.JSX.Element {
  const t = useT()
  const [pw, setPw] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [forgot, setForgot] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)

  // Keys never reach what is behind the lock (terminals, shortcuts, dialogs).
  useEffect(() => {
    const stop = (e: KeyboardEvent): void => {
      // Typing in the password field is fine; app shortcuts (⌘T, ⌘W…) are not, even from there.
      const inside = box.current?.contains(e.target as Node)
      const shortcut = (e.metaKey || e.ctrlKey) && !['a', 'c', 'v', 'x', 'z'].includes(e.key.toLowerCase())
      if (inside && !shortcut) return
      e.stopPropagation()
      e.preventDefault()
      input.current?.focus()
    }
    window.addEventListener('keydown', stop, true)
    input.current?.focus()
    return () => window.removeEventListener('keydown', stop, true)
  }, [])

  const touch = async (): Promise<void> => {
    setError('')
    if (!(await api.lock.touchId())) input.current?.focus()
  }
  useEffect(() => {
    if (cfg.touchId) void touch()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!pw) return
    setBusy(true)
    const ok = await api.lock.unlock(pw)
    setBusy(false)
    if (!ok) {
      setError(t('Wrong password'))
      setPw('')
      input.current?.focus()
    }
  }
  return (
    <div className="lock-screen" ref={box}>
      <form className="lock-box" onSubmit={submit}>
        <div className="lock-icon">🔒</div>
        <h2>{t('ServerHub is locked')}</h2>
        <input
          ref={input}
          className="input"
          type="password"
          autoFocus
          placeholder={t('App password')}
          value={pw}
          onChange={(e) => {
            setPw(e.target.value)
            setError('')
          }}
        />
        {error && <div className="bad small">{error}</div>}
        <button className="btn btn-primary" disabled={busy || !pw}>
          {busy && <Spinner />} {t('Unlock')}
        </button>
        {cfg.touchId && (
          <button type="button" className="btn" onClick={touch}>
            {t('Use Touch ID')}
          </button>
        )}
        <button type="button" className="link small muted" onClick={() => setForgot((v) => !v)}>
          {t('Forgot the password?')}
        </button>
        {forgot && (
          <p className="muted small lock-forgot">
            {t('Quit ServerHub, delete the file lock.json in its data folder, then open it again. Saved servers are kept.')}
          </p>
        )}
      </form>
    </div>
  )
}

const MINUTES = [1, 5, 10, 15, 30, 60, 120]

/** "App lock" section of the settings. */
export function LockSettings(): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const [cfg, reload] = useLock()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [mode, setMode] = useState<'' | 'change' | 'off'>('')

  if (!cfg) return <Spinner />
  const reset = (): void => {
    setCurrent('')
    setNext('')
    setAgain('')
    setMode('')
  }
  const savePassword = async (): Promise<void> => {
    if (next !== again) return toast(t('The two passwords are different'), 'error')
    try {
      await api.lock.setPassword(current, next)
      toast(cfg.enabled ? t('Password changed') : t('App lock is on'), 'success')
      reset()
      reload()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }
  const turnOff = async (): Promise<void> => {
    try {
      await api.lock.disable(current)
      toast(t('App lock is off'), 'success')
      reset()
      reload()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }
  const pwFields = (withCurrent: boolean): React.JSX.Element => (
    <div className="lock-fields">
      {withCurrent && <input className="input input-sm" type="password" placeholder={t('Current password')} value={current} onChange={(e) => setCurrent(e.target.value)} />}
      <input className="input input-sm" type="password" placeholder={t('New password')} value={next} onChange={(e) => setNext(e.target.value)} />
      <input className="input input-sm" type="password" placeholder={t('New password again')} value={again} onChange={(e) => setAgain(e.target.value)} />
    </div>
  )
  return (
    <section className="form-section">
      <h4>{t('App lock')}</h4>
      <p className="muted small">{t('Ask for a password when ServerHub opens, after some idle time, and when the screen locks or the computer sleeps.')}</p>
      {!cfg.enabled ? (
        <>
          {pwFields(false)}
          <button className="btn btn-sm btn-primary" disabled={next.length < 4 || !again} onClick={savePassword}>
            {t('Turn on app lock')}
          </button>
        </>
      ) : (
        <>
          <div className="settings-grid">
            <label>
              {t('Lock after')}{' '}
              <select className="input input-sm" value={cfg.minutes} onChange={(e) => api.lock.options({ minutes: Number(e.target.value) }).then(reload)}>
                {MINUTES.map((m) => (
                  <option key={m} value={m}>
                    {t('{n} min idle', { n: m })}
                  </option>
                ))}
              </select>
            </label>
            {cfg.canTouchId && (
              <label className="check">
                <input type="checkbox" checked={cfg.touchId} onChange={(e) => api.lock.options({ touchId: e.target.checked }).then(reload)} />
                {t('Unlock with Touch ID')}
              </label>
            )}
          </div>
          <div className="row-flex wrap">
            <button className="btn btn-sm" onClick={() => api.lock.now()}>
              <Icon name="lock" /> {t('Lock now')}
            </button>
            <button className="btn btn-sm" onClick={() => setMode(mode === 'change' ? '' : 'change')}>
              {t('Change password')}
            </button>
            <button className="btn btn-sm" onClick={() => setMode(mode === 'off' ? '' : 'off')}>
              {t('Turn off')}
            </button>
          </div>
          {mode === 'change' && (
            <>
              {pwFields(true)}
              <button className="btn btn-sm btn-primary" disabled={!current || next.length < 4 || !again} onClick={savePassword}>
                {t('Change password')}
              </button>
            </>
          )}
          {mode === 'off' && (
            <div className="lock-fields">
              <input className="input input-sm" type="password" placeholder={t('Current password')} value={current} onChange={(e) => setCurrent(e.target.value)} />
              <button className="btn btn-sm btn-danger" disabled={!current} onClick={turnOff}>
                {t('Turn off app lock')}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  )
}
