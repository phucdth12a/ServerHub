import { useCallback, useContext, useEffect, useState } from 'react'
import type { AuthorizedKey, LocalKey } from '@shared/types'
import { api, errMsg } from '../lib'
import { ServerScope, Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { Icon } from '../icons'

/** The keys that may log in as the SSH user: ~/.ssh/authorized_keys on the server. */
export function SshKeysPanel({ sid }: { sid: string }): React.JSX.Element {
  const t = useT()
  const { ask, toast } = useUi()
  const scope = useContext(ServerScope)
  const [keys, setKeys] = useState<AuthorizedKey[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [paste, setPaste] = useState('')
  const [local, setLocal] = useState<LocalKey[]>([])
  const [localPick, setLocalPick] = useState('')

  const load = useCallback(async () => {
    try {
      setKeys(await api.keys.authorized(sid))
      setError('')
    } catch (e) {
      setError(errMsg(e))
    }
  }, [sid])
  useEffect(() => {
    load()
    api.keys
      .list()
      .then((k) => {
        setLocal(k)
        setLocalPick((cur) => cur || k[0]?.path || '')
      })
      .catch(() => setLocal([]))
  }, [load])

  const added = (fresh: boolean): void => toast(fresh ? t('Key added') : t('That key was already there'), fresh ? 'success' : 'info')

  const addPasted = async (): Promise<void> => {
    if (!paste.trim()) return
    setBusy(true)
    try {
      added(await api.keys.authorize(sid, paste))
      setPaste('')
      await load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }
  const addLocal = async (): Promise<void> => {
    if (!localPick) return
    setBusy(true)
    try {
      added(await api.keys.authorizeLocal(sid, localPick))
      await load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const remove = async (k: AuthorizedKey): Promise<void> => {
    const label = k.comment || k.fingerprint
    const last = (keys ?? []).length === 1
    const ok = await ask({
      title: t('Remove SSH key'),
      message: [
        t('Remove "{name}" ({fp})? Whoever holds it can no longer log in as this user.', { name: label, fp: k.fingerprint }),
        k.current && t('ServerHub logs in to this server with this key. The open connection keeps working, but the next login will fail unless the server also takes a password.'),
        last && !k.current && t('It is the last key in the file.'),
        t('A copy of the old file is kept as ~/.ssh/authorized_keys.serverhub-bak.')
      ]
        .filter(Boolean)
        .join('\n\n'),
      confirmText: t('Remove'),
      danger: true,
      // Locking ourselves out deserves more than one click.
      mustType: k.current ? (scope?.name ?? 'remove') : undefined
    })
    if (!ok) return
    setBusy(true)
    try {
      await api.keys.revoke(sid, k.fingerprint, label)
      toast(t('Key removed'), 'success')
      await load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <p className="muted small">
        {t('Public keys that may log in as this SSH user without a password (~/.ssh/authorized_keys). Remove the keys of people or machines that should no longer have access.')}
      </p>
      <div className="toolbar">
        <button className="btn btn-sm" onClick={load} disabled={busy}>
          <Icon name="refresh" /> {t('Refresh')}
        </button>
        {busy && <Spinner />}
      </div>
      {error && <div className="banner banner-error">{error}</div>}
      {!keys && !error && <Spinner />}
      {keys && !keys.length && <div className="empty">{t('No keys: this user logs in with a password only.')}</div>}
      {keys && keys.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>{t('Type')}</th>
              <th>{t('Name')}</th>
              <th>{t('Fingerprint')}</th>
              <th>{t('Options')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.fingerprint + k.options}>
                <td className="mono small">{k.type.replace(/^ssh-/, '').replace(/@openssh\.com$/, '')}</td>
                <td>
                  {k.comment || <span className="muted">{t('(no name)')}</span>}
                  {k.current && (
                    <span className="badge badge-online key-current" title={t('ServerHub logs in to this server with this key')}>
                      {t('this app')}
                    </span>
                  )}
                </td>
                <td className="mono small">
                  <button className="link mono" title={t('Copy')} onClick={() => (navigator.clipboard.writeText(k.fingerprint), toast(t('Copied'), 'success'))}>
                    {k.fingerprint.slice(0, 7 + 16)}…
                  </button>
                </td>
                <td className="mono small wrap-cell muted">{k.options}</td>
                <td className="actions">
                  <button className="btn btn-xs btn-danger" disabled={busy} onClick={() => remove(k)}>
                    {t('Remove')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h4 className="section-title">{t('Add a key')}</h4>
      {local.length > 0 && (
        <div className="input-row">
          <select className="input input-sm" value={localPick} onChange={(e) => setLocalPick(e.target.value)}>
            {local.map((k) => (
              <option key={k.path} value={k.path}>
                {k.path.split(/[\\/]/).pop()} ({k.type.replace(/^ssh-/, '')}
                {k.comment ? ` · ${k.comment}` : ''})
              </option>
            ))}
          </select>
          <button className="btn btn-sm" disabled={busy || !localPick} onClick={addLocal}>
            {t('Add this computer’s key')}
          </button>
        </div>
      )}
      <div className="input-row ssh-key-paste">
        <textarea
          className="input mono"
          rows={2}
          spellCheck={false}
          placeholder={t('Paste a public key: ssh-ed25519 AAAA… name@laptop (the content of a .pub file)')}
          value={paste}
          onChange={(e) => setPaste(e.target.value)}
        />
        <button className="btn btn-sm btn-primary" disabled={busy || !paste.trim()} onClick={addPasted}>
          {t('Add')}
        </button>
      </div>
    </div>
  )
}
