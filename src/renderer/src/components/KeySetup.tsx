import { useEffect, useState } from 'react'
import type { KeySetupResult, LocalKey, ServerProfile } from '@shared/types'
import { api, errMsg } from '../lib'
import { Modal, Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { TestResult } from './ConnectionTest'

/**
 * Move a password server to SSH key login: pick or create a key, put its public half in
 * ~/.ssh/authorized_keys on the server, check that it logs in, then save the server as a key login.
 */
export function KeySetupModal(props: { server: ServerProfile; onClose: () => void; onDone: () => void }): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const s = props.server
  const [keys, setKeys] = useState<LocalKey[] | null>(null)
  const [source, setSource] = useState<'new' | 'existing'>('new')
  const [keyPath, setKeyPath] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [keepSudo, setKeepSudo] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [result, setResult] = useState<KeySetupResult | null>(null)

  useEffect(() => {
    api.keys
      .list()
      .then((k) => {
        setKeys(k)
        if (k.length) setKeyPath(k[0].path)
      })
      .catch(() => setKeys([]))
  }, [])

  const chosen = keys?.find((k) => k.path === keyPath)

  const run = async (): Promise<void> => {
    setResult(null)
    try {
      let path = keyPath
      if (source === 'new') {
        setBusy(t('Creating the key…'))
        path = await api.keys.generate(s.name, passphrase || undefined)
        setSource('existing')
        setKeys(await api.keys.list())
        setKeyPath(path)
      } else if (!path) {
        return toast(t('Choose a key'), 'error')
      }
      setBusy(t('Installing the key on the server and testing it…'))
      const r = await api.keys.setup(s.id, path, passphrase || undefined, keepSudo)
      setResult(r)
      if (r.ok) {
        toast(t('{name} now logs in with the key {path}', { name: s.name, path }), 'success')
        props.onDone()
      }
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  return (
    <Modal
      title={t('Log in to {name} with an SSH key', { name: s.name })}
      onClose={props.onClose}
      wide
      footer={
        <>
          {busy && (
            <span className="muted small">
              <Spinner /> {busy}
            </span>
          )}
          <div className="spacer" />
          <button className="btn" onClick={props.onClose}>
            {t('Close')}
          </button>
          <button className="btn btn-primary" onClick={run} disabled={!!busy}>
            {t('Set up key login')}
          </button>
        </>
      }
    >
      <p className="muted small">
        {t(
          'A key is much harder to guess or steal than a password. ServerHub logs in with the saved password once, adds the public key to ~/.ssh/authorized_keys on the server, checks that the key works, and only then switches this server to the key. Password login on the server is left as it is.'
        )}
      </p>
      <div className="seg">
        <button className={source === 'new' ? 'active' : ''} onClick={() => setSource('new')}>
          {t('Create a new key (recommended)')}
        </button>
        <button className={source === 'existing' ? 'active' : ''} onClick={() => setSource('existing')} disabled={!keys?.length}>
          {t('Use a key I already have')}
        </button>
      </div>
      <div className="form-grid" style={{ marginTop: 12 }}>
        {source === 'new' ? (
          <p className="span-2 muted small">{t('A new ed25519 key is saved in ~/.ssh (named after this server). Keep a backup of it: without it you need the password again.')}</p>
        ) : keys === null ? (
          <Spinner />
        ) : (
          <label className="span-2">
            {t('Key in ~/.ssh')}
            <select className="input" value={keyPath} onChange={(e) => setKeyPath(e.target.value)}>
              {keys.map((k) => (
                <option key={k.path} value={k.path}>
                  {k.encrypted ? '🔒 ' : ''}
                  {k.path} · {k.type}
                  {k.comment ? ` · ${k.comment}` : ''}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="span-2">
          {t('Key passphrase')}{' '}
          <em className="muted">
            {source === 'new' ? t('(optional: protects the key file; ServerHub stores it encrypted)') : chosen?.encrypted ? t('(this key needs it)') : t('(not needed for this key)')}
          </em>
          <input className="input" type="password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} disabled={source === 'existing' && !chosen?.encrypted} />
        </label>
        <label className="check check-block span-2">
          <input type="checkbox" checked={keepSudo} onChange={(e) => setKeepSudo(e.target.checked)} />
          <span>{t('Keep the password for sudo (Nginx, services and other admin tasks may need it)')}</span>
        </label>
      </div>
      {result && !result.ok && (
        <>
          <p className="bad small">
            {t('The key was added on the server, but logging in with it failed, so the server still uses the password:')}
          </p>
          <TestResult t={t} r={result.test} host={s.host} port={s.port} />
          <p className="muted small">
            {t('Common causes: the server does not allow key login (PubkeyAuthentication no), or the home folder or ~/.ssh can be written by others.')}
          </p>
        </>
      )}
    </Modal>
  )
}
