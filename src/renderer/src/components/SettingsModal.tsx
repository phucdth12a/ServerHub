import { useEffect, useState } from 'react'
import type { AlertChannels, AppSettings, ChannelKind, Snippet } from '@shared/types'
import { api, errMsg } from '../lib'
import { Modal, Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { LockSettings } from './AppLock'
import { Icon } from '../icons'

/** App-wide settings: alerts, shared commands, close warning, external editor, export / import. */
export function SettingsModal({ onClose, onImported }: { onClose: () => void; onImported: () => void }): React.JSX.Element {
  const t = useT()
  const { toast, ask } = useUi()
  const [s, setS] = useState<AppSettings | null>(null)
  const [name, setName] = useState('')
  const [command, setCommand] = useState('')

  useEffect(() => {
    api.app.settings().then(setS)
  }, [])

  const save = async (patch: Partial<AppSettings>): Promise<void> => {
    try {
      setS(await api.app.saveSettings(patch))
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }
  const alerts = (patch: Partial<AppSettings['alerts']>): Promise<void> => save({ alerts: { ...s!.alerts, ...patch } })

  const addSnippet = async (): Promise<void> => {
    if (!command.trim() || !s) return
    const sn: Snippet = { id: crypto.randomUUID(), name: name.trim() || command.trim().slice(0, 40), command: command.trim() }
    await save({ globalSnippets: [...s.globalSnippets, sn] })
    setName('')
    setCommand('')
  }

  const doExport = async (): Promise<void> => {
    try {
      const r = await api.servers.exportFile()
      if (r) toast(t('Exported {n} server(s) to {path}', { n: r.count, path: r.path }), 'success')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }
  const doImport = async (): Promise<void> => {
    try {
      const r = await api.servers.importFile()
      if (!r) return
      toast(t('Added {added} server(s), skipped {skipped} already in the list', r), 'success')
      if (r.added) toast(t('Passwords and passphrases are not exported: set them in each server.'), 'info')
      onImported()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  return (
    <Modal title={t('Settings')} onClose={onClose} wide>
      {!s ? (
        <Spinner />
      ) : (
        <div className="settings">
          <section className="form-section">
            <h4>{t('Alerts')}</h4>
            <p className="muted small">{t('Checked every minute on connected servers. Shown as system notifications.')}</p>
            <label className="check check-block">
              <input type="checkbox" checked={s.alerts.enabled} onChange={(e) => alerts({ enabled: e.target.checked })} />
              {t('Enable alerts')}
            </label>
            <div className={`settings-grid ${s.alerts.enabled ? '' : 'row-off'}`}>
              <label className="check">
                {t('Disk usage above')}
                <input
                  className="input input-sm num-input"
                  type="number"
                  min={50}
                  max={99}
                  value={s.alerts.diskPercent}
                  onChange={(e) => alerts({ diskPercent: Math.max(50, Math.min(99, Number(e.target.value) || 90)) })}
                />
                %
              </label>
              <label className="check">
                <input type="checkbox" checked={s.alerts.pm2} onChange={(e) => alerts({ pm2: e.target.checked })} />
                {t('PM2 app errored or restarting in a loop')}
              </label>
              <label className="check">
                <input type="checkbox" checked={s.alerts.connection} onChange={(e) => alerts({ connection: e.target.checked })} />
                {t('Connection lost / back')}
              </label>
              <label className="check">
                {t('TLS certificate expires within')}
                <input
                  className="input input-sm num-input"
                  type="number"
                  min={0}
                  max={60}
                  value={s.alerts.certDays}
                  onChange={(e) => alerts({ certDays: Math.max(0, Math.min(60, Number(e.target.value) || 0)) })}
                />
                {t('days (0 = off)')}
              </label>
            </div>
          </section>

          <LockSettings />

          <ChannelsSection value={s.channels ?? {}} onSave={(channels) => save({ channels })} />

          <section className="form-section">
            <h4>{t('Shared commands')}</h4>
            <p className="muted small">{t('Available on every server: in Run command, the terminal, multi-server run and ⌘K.')}</p>
            {s.globalSnippets.length > 0 && (
              <table className="table">
                <tbody>
                  {s.globalSnippets.map((sn) => (
                    <tr key={sn.id}>
                      <td>
                        <b>{sn.name}</b>
                      </td>
                      <td className="mono small wrap-cell">{sn.command}</td>
                      <td className="actions">
                        <button
                          className="icon-btn"
                          title={t('Delete')}
                          onClick={async () => {
                            if (await ask({ local: true, title: t('Delete saved command'), message: t('Delete "{name}"?', { name: sn.name }), confirmText: t('Delete'), danger: true }))
                              save({ globalSnippets: s.globalSnippets.filter((x) => x.id !== sn.id) })
                          }}
                        >
                          <Icon name="x" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="input-row">
              <input className="input input-sm" style={{ maxWidth: 180 }} placeholder={t('Name')} value={name} onChange={(e) => setName(e.target.value)} />
              <input
                className="input input-sm mono"
                placeholder="df -h && free -m"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && addSnippet()}
              />
              <button className="btn btn-sm" disabled={!command.trim()} onClick={addSnippet}>
                <Icon name="plus" /> {t('Add')}
              </button>
            </div>
          </section>

          <section className="form-section">
            <h4>{t('General')}</h4>
            <label className="check check-block">
              <input type="checkbox" checked={s.restoreSessions} onChange={(e) => save({ restoreSessions: e.target.checked })} />
              {t('Reopen the servers that were open last time when the app starts')}
            </label>
            <label className="check check-block">
              <input type="checkbox" checked={s.confirmCloseWithSessions} onChange={(e) => save({ confirmCloseWithSessions: e.target.checked })} />
              {t('Ask before closing the app while servers are connected (running transfers and deploys always ask)')}
            </label>
            <label className="check">
              {t('Open server files in')}
              <select className="input input-sm" value={s.externalEditor} onChange={(e) => save({ externalEditor: e.target.value as AppSettings['externalEditor'] })}>
                <option value="default">{t("The system's default app")}</option>
                <option value="vscode">VS Code</option>
              </select>
            </label>
          </section>

          <section className="form-section">
            <h4>{t('Server list')}</h4>
            <p className="muted small">{t('Export without passwords, passphrases or pasted keys, to move to another computer or share with a colleague.')}</p>
            <div className="input-row">
              <button className="btn btn-sm" onClick={doExport}>
                <Icon name="upload" /> {t('Export…')}
              </button>
              <button className="btn btn-sm" onClick={doImport}>
                <Icon name="download" /> {t('Import…')}
              </button>
            </div>
          </section>
        </div>
      )}
    </Modal>
  )
}

const CHANNELS: { kind: ChannelKind; label: string; help: string; placeholder: string }[] = [
  { kind: 'telegram', label: 'Telegram', help: 'Create a bot with @BotFather, send it a message, then use its token and your chat id.', placeholder: '123456:ABC-DEF…' },
  { kind: 'slack', label: 'Slack', help: 'Incoming webhook URL of a Slack app.', placeholder: 'https://hooks.slack.com/services/…' },
  { kind: 'discord', label: 'Discord', help: 'Channel settings → Integrations → Webhooks → Copy URL.', placeholder: 'https://discord.com/api/webhooks/…' },
  { kind: 'webhook', label: 'Webhook', help: 'Any URL: receives a POST with JSON {title, body, at, source}.', placeholder: 'https://example.com/hook' }
]

/** Where alerts are sent besides the desktop notification. Tokens and URLs are stored encrypted. */
function ChannelsSection({ value, onSave }: { value: AlertChannels; onSave: (c: AlertChannels) => Promise<void> }): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const [draft, setDraft] = useState<AlertChannels>(value)
  const [testing, setTesting] = useState<ChannelKind | null>(null)
  const dirty = JSON.stringify(draft) !== JSON.stringify(value)

  const get = (k: ChannelKind): { enabled: boolean; url?: string; token?: string; chatId?: string } =>
    draft[k] ?? (k === 'telegram' ? { enabled: false, token: '', chatId: '' } : { enabled: false, url: '' })
  const set = (k: ChannelKind, patch: Record<string, unknown>): void => setDraft((d) => ({ ...d, [k]: { ...get(k), ...patch } }))
  const test = async (k: ChannelKind): Promise<void> => {
    setTesting(k)
    try {
      await api.channels.test(k, { ...draft, [k]: { ...get(k), enabled: true } })
      toast(t('Test message sent to {name}', { name: CHANNELS.find((c) => c.kind === k)!.label }), 'success')
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setTesting(null)
    }
  }
  return (
    <section className="form-section">
      <h4>{t('Send alerts to')}</h4>
      <p className="muted small">{t('Alerts (and website down / back up, failed scheduled backups) are also sent here. Tokens and URLs are stored encrypted.')}</p>
      <div className="channels">
        {CHANNELS.map((c) => {
          const v = get(c.kind)
          const filled = c.kind === 'telegram' ? !!(v.token && v.chatId) : !!v.url
          return (
            <div key={c.kind} className={`channel ${v.enabled ? '' : 'row-off'}`}>
              <label className="check">
                <input type="checkbox" checked={v.enabled} onChange={(e) => set(c.kind, { enabled: e.target.checked })} />
                <b>{c.label}</b>
              </label>
              {c.kind === 'telegram' ? (
                <div className="input-row">
                  <input className="input input-sm mono" type="password" placeholder={`${t('Bot token')}: ${c.placeholder}`} value={v.token ?? ''} onChange={(e) => set(c.kind, { token: e.target.value })} />
                  <input className="input input-sm mono channel-chat" placeholder={t('Chat id')} value={v.chatId ?? ''} onChange={(e) => set(c.kind, { chatId: e.target.value })} />
                </div>
              ) : (
                <input className="input input-sm mono" type="password" placeholder={c.placeholder} value={v.url ?? ''} onChange={(e) => set(c.kind, { url: e.target.value })} />
              )}
              <button className="btn btn-xs" disabled={!filled || testing !== null} onClick={() => test(c.kind)}>
                {testing === c.kind && <Spinner />} {t('Send test')}
              </button>
              <div className="muted small channel-help">{t(c.help)}</div>
            </div>
          )
        })}
      </div>
      <div className="row-flex">
        <div className="spacer" />
        {dirty && (
          <button className="btn btn-sm" onClick={() => setDraft(value)}>
            {t('Undo changes')}
          </button>
        )}
        <button className="btn btn-sm btn-primary" disabled={!dirty} onClick={() => onSave(draft).then(() => toast(t('Saved'), 'success'))}>
          {t('Save channels')}
        </button>
      </div>
    </section>
  )
}
