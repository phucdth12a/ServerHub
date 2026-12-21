import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ActivityEntry } from '@shared/types'
import { api, fmtDate } from '../lib'
import { Spinner } from '../ui'
import { useT } from '../i18n'

/** What was done on this server from ServerHub: deletes, restarts, nginx edits, deploys, commands… */
export function HistoryPanel({ serverId, active }: { serverId: string; active: boolean }): React.JSX.Element {
  const t = useT()
  const [items, setItems] = useState<ActivityEntry[] | null>(null)
  const [filter, setFilter] = useState('')
  const [onlyFailed, setOnlyFailed] = useState(false)

  const load = useCallback(async () => setItems(await api.app.activity(serverId, 2000)), [serverId])
  useEffect(() => {
    if (active) load()
  }, [active, load])

  const shown = useMemo(() => {
    const q = filter.toLowerCase()
    return (items ?? []).filter((e) => (!onlyFailed || e.ok === false) && (!q || `${e.action} ${e.detail ?? ''}`.toLowerCase().includes(q)))
  }, [items, filter, onlyFailed])

  return (
    <div className="panel-pad">
      <div className="toolbar">
        <input className="input filter" placeholder={t('Filter history…')} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <label className="check">
          <input type="checkbox" checked={onlyFailed} onChange={(e) => setOnlyFailed(e.target.checked)} />
          {t('Only failures')}
        </label>
        <div className="spacer" />
        <span className="muted small">{t('Stored on this computer only.')}</span>
        <button className="btn btn-sm" onClick={load}>
          {t('Refresh')}
        </button>
      </div>
      {items === null ? (
        <div className="empty">
          <Spinner />
        </div>
      ) : !shown.length ? (
        <div className="empty">{items.length ? t('Nothing matches.') : t('No actions recorded for this server yet.')}</div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>{t('When')}</th>
              <th />
              <th>{t('Action')}</th>
              <th>{t('Details')}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((e, i) => (
              <tr key={i}>
                <td className="muted small">{fmtDate(e.at)}</td>
                <td className={e.ok === false ? 'bad' : 'ok'}>{e.ok === false ? '✖' : '✔'}</td>
                <td>
                  <b>{e.action}</b>
                </td>
                <td className="mono small wrap-cell">{e.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
