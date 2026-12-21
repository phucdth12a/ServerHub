import { useState } from 'react'
import type { ConnectionTest, ServerProfile, ServerProfileInput } from '@shared/types'
import { api, errMsg, SERVER_COLORS } from '../lib'
import { Modal, Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { TestResult } from './ConnectionTest'
import { KeySetupModal } from './KeySetup'

export function ServerForm(props: {
  server?: ServerProfile
  /** Existing group names, offered as suggestions. */
  groups?: string[]
  /** Other saved servers, offered as jump hosts. */
  servers?: ServerProfile[]
  onClose: () => void
  onSaved: (s: ServerProfile) => void
}): React.JSX.Element {
  const t = useT()
  const s = props.server
  const { toast } = useUi()
  const pastedKey = s?.privateKeyPath === '(pasted key)'
  const [f, setF] = useState({
    name: s?.name ?? '',
    host: s?.host ?? '',
    port: String(s?.port ?? 22),
    username: s?.username ?? 'root',
    authType: s?.authType ?? 'key',
    keySource: pastedKey ? 'paste' : 'file',
    privateKeyPath: pastedKey ? '' : (s?.privateKeyPath ?? ''),
    privateKeyText: '',
    secret: '',
    sudoSecret: '',
    defaultPath: s?.defaultPath ?? '',
    envSetup: s?.envSetup ?? '',
    group: s?.group ?? '',
    notes: s?.notes ?? '',
    color: s?.color ?? '',
    production: s?.production ?? false,
    jumpServerId: s?.jumpServerId ?? ''
  })
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [test, setTest] = useState<(ConnectionTest & { host: string; port: number }) | null>(null)
  const [keySetup, setKeySetup] = useState(false)
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    setF({ ...f, [k]: e.target.value })
    if (k !== 'name' && k !== 'group' && k !== 'notes' && k !== 'defaultPath') setTest(null) // settings changed: the old result no longer applies
  }

  const pickKey = async (): Promise<void> => {
    const [p] = await api.local.pick(false)
    if (p) setF({ ...f, privateKeyPath: p })
  }

  /** The form as a profile, or an error message. */
  const buildInput = (): ServerProfileInput | string => {
    if (!f.host.trim() || !f.username.trim()) return t('Host and username are required')
    const input: ServerProfileInput = {
      id: s?.id,
      name: f.name.trim() || f.host.trim(),
      host: f.host.trim(),
      port: Number(f.port) || 22,
      username: f.username.trim(),
      authType: f.authType as 'key' | 'password',
      defaultPath: f.defaultPath.trim() || undefined,
      envSetup: f.envSetup.trim() || undefined,
      group: f.group.trim() || undefined,
      notes: f.notes.trim() || undefined,
      color: f.color || undefined,
      production: f.production || undefined,
      jumpServerId: f.jumpServerId || undefined
    }
    // Only send a secret when the user typed one, so editing keeps the stored one.
    if (f.secret) input.secret = f.secret
    if (f.authType === 'key') {
      if (f.sudoSecret) input.sudoSecret = f.sudoSecret
      if (f.keySource === 'file') {
        if (!f.privateKeyPath.trim()) return t('Choose a private key file')
        input.privateKeyPath = f.privateKeyPath.trim()
        if (pastedKey) input.privateKeyText = ''
      } else if (f.privateKeyText.trim()) {
        input.privateKeyText = f.privateKeyText
      } else if (!pastedKey) {
        return t('Paste the private key')
      }
    }
    // Switching from key to password with a stored key passphrase: don't reuse it as the password.
    if (s && f.authType !== s.authType && !f.secret) input.secret = ''
    return input
  }

  const runTest = async (): Promise<void> => {
    const input = buildInput()
    if (typeof input === 'string') return toast(input, 'error')
    setTesting(true)
    setTest(null)
    try {
      setTest({
        ...(await api.servers.test(input)),
        host: input.host,
        port: input.port
      })
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setTesting(false)
    }
  }

  const save = async (): Promise<void> => {
    const input = buildInput()
    if (typeof input === 'string') return toast(input, 'error')
    // Pin the host key the user just trusted in the test, so connecting doesn't ask again.
    if (test?.ok && test.newFingerprint && test.host === input.host && test.port === input.port) input.pinFingerprint = test.fingerprint
    setSaving(true)
    try {
      props.onSaved(await api.servers.save(input))
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <Modal
        title={s ? t('Edit {name}', { name: s.name }) : t('Add server')}
        onClose={props.onClose}
        wide
        footer={
          <>
            <button className="btn" onClick={runTest} disabled={testing || saving} title={t('Connect with these settings and log in, without saving')}>
              {testing ? <Spinner /> : '⚡'} {t('Test connection')}
            </button>
            <div className="spacer" />
            <button className="btn" onClick={props.onClose}>
              {t('Cancel')}
            </button>
            <button className="btn btn-primary" onClick={save} disabled={saving}>
              {saving ? t('Saving…') : t('Save')}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <label>
            {t('Name')}
            <input className="input" value={f.name} onChange={set('name')} placeholder={t('Production API')} autoFocus />
          </label>
          <label>
            {t('Group')}
            <input className="input" value={f.group} onChange={set('group')} placeholder={t('Production, Staging…')} list="server-groups" />
            <datalist id="server-groups">
              {(props.groups ?? []).map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
          </label>
          <div className="span-2 color-row">
            <span className="field-label">{t('Color')}</span>
            <div className="swatches">
              <button type="button" className={`swatch none ${!f.color ? 'on' : ''}`} title={t('No color')} onClick={() => setF({ ...f, color: '' })} />
              {SERVER_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`swatch ${f.color === c.id ? 'on' : ''}`}
                  style={{ background: c.hex }}
                  title={t(c.label)}
                  onClick={() => setF({ ...f, color: c.id })}
                />
              ))}
            </div>
            <label className="check prod-check">
              <input
                type="checkbox"
                checked={f.production}
                onChange={(e) => setF({ ...f, production: e.target.checked, color: e.target.checked && !f.color ? 'red' : f.color })}
              />
              <span>
                <b>{t('Production server')}</b> <span className="muted small">{t('dangerous actions ask you to type the server name')}</span>
              </span>
            </label>
          </div>
          <label className="span-2 row-3">
            <span>
              {t('Host')}
              <input className="input" value={f.host} onChange={set('host')} placeholder={t('1.2.3.4 or example.com')} />
            </span>
            <span>
              {t('Port')}
              <input className="input" value={f.port} onChange={set('port')} inputMode="numeric" />
            </span>
            <span>
              {t('Username')}
              <input className="input" value={f.username} onChange={set('username')} />
            </span>
          </label>

          <div className="span-2">
            <div className="seg">
              <button className={f.authType === 'key' ? 'active' : ''} onClick={() => setF({ ...f, authType: 'key' })}>
                {t('SSH key')}
              </button>
              <button className={f.authType === 'password' ? 'active' : ''} onClick={() => setF({ ...f, authType: 'password' })}>
                {t('Username / password')}
              </button>
            </div>
          </div>

          {f.authType === 'key' ? (
            <>
              <div className="span-2">
                <div className="seg seg-sm">
                  <button className={f.keySource === 'file' ? 'active' : ''} onClick={() => setF({ ...f, keySource: 'file' })}>
                    {t('Key file')}
                  </button>
                  <button className={f.keySource === 'paste' ? 'active' : ''} onClick={() => setF({ ...f, keySource: 'paste' })}>
                    {t('Paste key')}
                  </button>
                </div>
              </div>
              {f.keySource === 'file' ? (
                <label className="span-2">
                  {t('Private key file')}
                  <div className="input-row">
                    <input className="input" value={f.privateKeyPath} onChange={set('privateKeyPath')} placeholder={t('~/.ssh/id_ed25519')} />
                    <button className="btn" onClick={pickKey}>
                      {t('Browse…')}
                    </button>
                  </div>
                </label>
              ) : (
                <label className="span-2">
                  {t('Private key')} {pastedKey && <em className="muted">{t('(a key is stored, leave empty to keep it)')}</em>}
                  <textarea
                    className="input mono"
                    rows={5}
                    value={f.privateKeyText}
                    onChange={set('privateKeyText')}
                    placeholder={t('-----BEGIN OPENSSH PRIVATE KEY-----')}
                  />
                </label>
              )}
              <label>
                {t('Key passphrase')}{' '}
                <em className="muted">{s?.hasSecret && s.authType === 'key' ? t('(optional, leave empty to keep the stored one)') : t('(optional)')}</em>
                <input className="input" type="password" value={f.secret} onChange={set('secret')} />
              </label>
              <label>
                {t('Sudo password')}{' '}
                <em className="muted">{s?.hasSudoSecret ? t('(stored, leave empty to keep it)') : t('(optional, for admin tasks when sudo asks)')}</em>
                <input className="input" type="password" value={f.sudoSecret} onChange={set('sudoSecret')} />
              </label>
            </>
          ) : (
            <>
              <label className="span-2">
                {t('Password')} {s?.hasSecret && s.authType === 'password' && <em className="muted">{t('(leave empty to keep the stored password)')}</em>}
                <input className="input" type="password" value={f.secret} onChange={set('secret')} />
              </label>
              {s && s.authType === 'password' && (
                <div className="span-2 hint-box key-hint">
                  <span>🔑 {t('Safer: log in with an SSH key instead of the password. ServerHub can set it up for you.')}</span>
                  <button className="btn btn-sm" onClick={() => setKeySetup(true)} disabled={!s.hasSecret} title={s.hasSecret ? undefined : t('Save the password first')}>
                    {t('Switch to SSH key…')}
                  </button>
                </div>
              )}
            </>
          )}

          <label className="span-2">
            {t('Connect through')} <em className="muted">{t('(jump host / bastion, optional: like ProxyJump in ssh)')}</em>
            <select className="input" value={f.jumpServerId} onChange={set('jumpServerId')}>
              <option value="">{t('Direct connection')}</option>
              {(props.servers ?? [])
                .filter((x) => x.id !== s?.id && x.jumpServerId !== s?.id)
                .map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name} ({x.username}@{x.host})
                  </option>
                ))}
            </select>
          </label>
          <label className="span-2">
            {t('Default folder')} <em className="muted">{t('(optional, opened first in Files)')}</em>
            <input className="input" value={f.defaultPath} onChange={set('defaultPath')} placeholder={t('/var/www')} />
          </label>
          <label className="span-2">
            {t('Environment setup')} <em className="muted">{t('(optional, runs before every command; use when pm2/node is not found)')}</em>
            <textarea
              className="input mono"
              rows={2}
              value={f.envSetup}
              onChange={set('envSetup')}
              placeholder={'source ~/.nvm/nvm.sh\nexport PATH=$PATH:/opt/node/bin'}
            />
          </label>
          <label className="span-2">
            {t('Notes')} <em className="muted">{t('(optional: what this server is for, who to contact…)')}</em>
            <textarea className="input" rows={3} value={f.notes} onChange={set('notes')} placeholder={t('Production API for the mobile app. Contact: …')} />
          </label>
        </div>
        {test && <TestResult t={t} r={test} host={test.host} port={test.port} />}
        <p className="muted small">{t('Passwords and keys are encrypted with the OS keychain (Keychain on macOS, DPAPI on Windows).')}</p>
      </Modal>
      {/* Outside the form's dialog, so Escape closes only this one. */}
      {keySetup && s && (
        <KeySetupModal
          server={s}
          onClose={() => setKeySetup(false)}
          onDone={async () => {
            setKeySetup(false)
            const fresh = (await api.servers.list()).find((x) => x.id === s.id)
            if (fresh) props.onSaved(fresh)
          }}
        />
      )}
    </>
  )
}
