import { useState } from 'react'
import type { ServerProfile, ServerProfileInput } from '@shared/types'
import { api, errMsg } from '../lib'
import { Modal, useUi } from '../ui'
import { useT } from '../i18n'

export function ServerForm(props: {
  server?: ServerProfile
  /** Existing group names, offered as suggestions. */
  groups?: string[]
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
    defaultPath: s?.defaultPath ?? '',
    envSetup: s?.envSetup ?? '',
    group: s?.group ?? ''
  })
  const [saving, setSaving] = useState(false)
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setF({ ...f, [k]: e.target.value })

  const pickKey = async (): Promise<void> => {
    const [p] = await api.local.pick(false)
    if (p) setF({ ...f, privateKeyPath: p })
  }

  const save = async (): Promise<void> => {
    if (!f.host.trim() || !f.username.trim()) return toast(t("Host and username are required"), 'error')
    const input: ServerProfileInput = {
      id: s?.id,
      name: f.name.trim() || f.host.trim(),
      host: f.host.trim(),
      port: Number(f.port) || 22,
      username: f.username.trim(),
      authType: f.authType as 'key' | 'password',
      defaultPath: f.defaultPath.trim() || undefined,
      envSetup: f.envSetup.trim() || undefined,
      group: f.group.trim() || undefined
    }
    // Only send a secret when the user typed one, so editing keeps the stored one.
    if (f.secret) input.secret = f.secret
    if (f.authType === 'key') {
      if (f.keySource === 'file') {
        if (!f.privateKeyPath.trim()) return toast(t("Choose a private key file"), 'error')
        input.privateKeyPath = f.privateKeyPath.trim()
        if (pastedKey) input.privateKeyText = ''
      } else if (f.privateKeyText.trim()) {
        input.privateKeyText = f.privateKeyText
      } else if (!pastedKey) {
        return toast(t("Paste the private key"), 'error')
      }
    }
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
    <Modal
      title={s ? t('Edit {name}', { name: s.name }) : t('Add server')}
      onClose={props.onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={props.onClose}>
            {t("Cancel")}
          </button>
          <button className="btn btn-primary" onClick={save} disabled={saving}>
            {saving ? t('Saving…') : t('Save')}
          </button>
        </>
      }
    >
      <div className="form-grid">
        <label>
          {t("Name")}
          <input className="input" value={f.name} onChange={set('name')} placeholder={t("Production API")} autoFocus />
        </label>
        <label>
          {t("Group")}
          <input className="input" value={f.group} onChange={set('group')} placeholder={t("Production, Staging…")} list="server-groups" />
          <datalist id="server-groups">
            {(props.groups ?? []).map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
        </label>
        <label className="span-2 row-3">
          <span>
            {t("Host")}
            <input className="input" value={f.host} onChange={set('host')} placeholder={t("1.2.3.4 or example.com")} />
          </span>
          <span>
            {t("Port")}
            <input className="input" value={f.port} onChange={set('port')} inputMode="numeric" />
          </span>
          <span>
            {t("Username")}
            <input className="input" value={f.username} onChange={set('username')} />
          </span>
        </label>

        <div className="span-2">
          <div className="seg">
            <button className={f.authType === 'key' ? 'active' : ''} onClick={() => setF({ ...f, authType: 'key' })}>
              {t("SSH key")}
            </button>
            <button className={f.authType === 'password' ? 'active' : ''} onClick={() => setF({ ...f, authType: 'password' })}>
              {t("Username / password")}
            </button>
          </div>
        </div>

        {f.authType === 'key' ? (
          <>
            <div className="span-2">
              <div className="seg seg-sm">
                <button className={f.keySource === 'file' ? 'active' : ''} onClick={() => setF({ ...f, keySource: 'file' })}>
                  {t("Key file")}
                </button>
                <button className={f.keySource === 'paste' ? 'active' : ''} onClick={() => setF({ ...f, keySource: 'paste' })}>
                  {t("Paste key")}
                </button>
              </div>
            </div>
            {f.keySource === 'file' ? (
              <label className="span-2">
                {t("Private key file")}
                <div className="input-row">
                  <input className="input" value={f.privateKeyPath} onChange={set('privateKeyPath')} placeholder={t("~/.ssh/id_ed25519")} />
                  <button className="btn" onClick={pickKey}>
                    {t("Browse…")}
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
                  placeholder={t("-----BEGIN OPENSSH PRIVATE KEY-----")}
                />
              </label>
            )}
            <label className="span-2">
              {t('Key passphrase')} <em className="muted">{s?.hasSecret ? t('(optional, leave empty to keep the stored one)') : t('(optional)')}</em>
              <input className="input" type="password" value={f.secret} onChange={set('secret')} />
            </label>
          </>
        ) : (
          <label className="span-2">
            {t('Password')} {s?.hasSecret && <em className="muted">{t('(leave empty to keep the stored password)')}</em>}
            <input className="input" type="password" value={f.secret} onChange={set('secret')} />
          </label>
        )}

        <label className="span-2">
          Default folder <em className="muted">(optional, opened first in Files)</em>
          <input className="input" value={f.defaultPath} onChange={set('defaultPath')} placeholder={t("/var/www")} />
        </label>
        <label className="span-2">
          Environment setup <em className="muted">(optional, runs before every command; use when pm2/node is not found)</em>
          <textarea
            className="input mono"
            rows={2}
            value={f.envSetup}
            onChange={set('envSetup')}
            placeholder={'source ~/.nvm/nvm.sh\nexport PATH=$PATH:/opt/node/bin'}
          />
        </label>
      </div>
      <p className="muted small">{t("Passwords and keys are encrypted with the OS keychain (Keychain on macOS, DPAPI on Windows).")}</p>
    </Modal>
  )
}
