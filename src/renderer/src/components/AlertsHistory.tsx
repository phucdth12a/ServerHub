import { useEffect, useState } from 'react'
import type { AlertEntry, ServerProfile } from '@shared/types'
import { api, fmtDate } from '../lib'
import { Modal, useUi } from '../ui'
import { useT } from '../i18n'
import { Icon } from '../icons'

const SEEN_KEY = 'serverhub.alertsSeen'

/** Bell in the sidebar with the number of alerts not looked at yet; opens the history. */
export function AlertsBell(props: { servers: ServerProfile[]; onOpenServer: (s: ServerProfile) => void }): React.JSX.Element {
  const t = useT()
  const [alerts, setAlerts] = useState<AlertEntry[]>([])
  const [seen, setSeen] = useState(() => Number(localStorage.getItem(SEEN_KEY)) || 0)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    const load = (): void => void api.app.alerts().then(setAlerts)
    load()
    return api.app.onAlert(() => setTimeout(load, 100))
  }, [])

  const unseen = alerts.filter((a) => a.at > seen && a.kind === 'problem').length
  const show = (): void => {
    setOpen(true)
    const now = Date.now()
    localStorage.setItem(SEEN_KEY, String(now))
    setSeen(now)
  }
  return (
    <>
      <button className={`icon-btn bell ${unseen ? 'has-new' : ''}`} title={t('Alert history')} onClick={show}>
        <Icon name="bell" size={16} />{unseen > 0 && <span className="bell-n">{unseen > 99 ? '99+' : unseen}</span>}
      </button>
      {open && (
        <AlertsModal
          alerts={alerts}
          servers={props.servers}
          onClear={async () => {
            await api.app.clearAlerts()
            setAlerts([])
          }}
          onOpenServer={(s) => {
            setOpen(false)
            props.onOpenServer(s)
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

function AlertsModal(props: {
  alerts: AlertEntry[]
  servers: ServerProfile[]
  onClear: () => void
  onOpenServer: (s: ServerProfile) => void
  onClose: () => void
}): React.JSX.Element {
  const t = useT()
  const { ask } = useUi()
  const [onlyProblems, setOnlyProblems] = useState(false)
  const [server, setServer] = useState('')
  const list = props.alerts
    .filter((a) => (!onlyProblems || a.kind === 'problem') && (!server || a.serverId === server))
    .sort((a, b) => b.at - a.at)
  // Group by day, newest first.
  const days: [string, AlertEntry[]][] = []
  for (const a of list) {
    const d = fmtDate(a.at).slice(0, 10)
    if (days.at(-1)?.[0] === d) days.at(-1)![1].push(a)
    else days.push([d, [a]])
  }
  const withAlerts = props.servers.filter((s) => props.alerts.some((a) => a.serverId === s.id))
  return (
    <Modal
      title={t('Alert history')}
      onClose={props.onClose}
      wide
      footer={
        <>
          <span className="muted small">{t('{n} alert(s), the last 500 are kept', { n: props.alerts.length })}</span>
          <div className="spacer" />
          <button
            className="btn"
            disabled={!props.alerts.length}
            onClick={async () => {
              if (await ask({ title: t('Clear history'), message: t('Delete the whole alert history?'), confirmText: t('Clear'), danger: true })) props.onClear()
            }}
          >
            {t('Clear history')}
          </button>
          <button className="btn btn-primary" onClick={props.onClose}>
            {t('Close')}
          </button>
        </>
      }
    >
      <div className="row-flex alerts-filter">
        <label className="check">
          <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} /> {t('Only problems')}
        </label>
        {withAlerts.length > 0 && (
          <select className="input input-sm" value={server} onChange={(e) => setServer(e.target.value)}>
            <option value="">{t('All servers')}</option>
            {withAlerts.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        )}
      </div>
      {list.length === 0 ? (
        <div className="empty">{t('No alerts. Turn alerts on in Settings, and add websites on the Dashboard.')}</div>
      ) : (
        <div className="alerts-list">
          {days.map(([day, items]) => (
            <div key={day}>
              <div className="alerts-day muted small">{day}</div>
              {items.map((a, i) => {
                const s = props.servers.find((x) => x.id === a.serverId)
                return (
                  <div key={a.at + ':' + i} className={`alert-row is-${a.kind}`}>
                    <span className="alert-dot" />
                    <span className="muted small alert-time">{fmtDate(a.at).slice(11, 16)}</span>
                    <div className="alert-text">
                      <b>{a.title}</b>
                      {a.body && <div className="muted small wrap-cell">{a.body}</div>}
                    </div>
                    {s && (
                      <button className="btn btn-xs" onClick={() => props.onOpenServer(s)}>
                        {t('Open {name}', { name: s.name })}
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      )}
    </Modal>
  )
}
