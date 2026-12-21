import { useEffect, useMemo, useRef, useState } from 'react'
import type { QuickStats, ServerProfile } from '@shared/types'
import type { OpenSession } from '../App'
import { api, errMsg, fmtBytes, fmtDuration } from '../lib'
import { Spinner } from '../ui'
import { useT } from '../i18n'
import { Meter } from './Overview'
import { Websites } from './Websites'

const REFRESH_MS = 10000

/** Every connected server at a glance: CPU, memory, fullest disk, PM2 health. */
export function Dashboard(props: {
  servers: ServerProfile[]
  sessions: OpenSession[]
  visible: boolean
  onOpen: (sid: string) => void
  onConnect: (s: ServerProfile) => Promise<string | null>
}): React.JSX.Element {
  const t = useT()
  const live = props.sessions.filter((s) => !s.closed)
  const [stats, setStats] = useState<Record<string, QuickStats | { error: string }>>({})
  const [connecting, setConnecting] = useState<Set<string>>(new Set())
  const liveRef = useRef(live)
  liveRef.current = live

  useEffect(() => {
    if (!props.visible) return
    let stop = false
    const tick = async (): Promise<void> => {
      await Promise.all(
        liveRef.current.map(async (s) => {
          try {
            const st = await api.stats.quick(s.sessionId)
            if (!stop) setStats((cur) => ({ ...cur, [s.sessionId]: st }))
          } catch (e) {
            if (!stop) setStats((cur) => ({ ...cur, [s.sessionId]: { error: errMsg(e) } }))
          }
        })
      )
    }
    tick()
    const timer = setInterval(tick, REFRESH_MS)
    return () => {
      stop = true
      clearInterval(timer)
    }
    // Re-run when the set of sessions changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.visible, live.map((s) => s.sessionId).join('|')])

  const offline = useMemo(() => props.servers.filter((s) => !live.some((x) => x.server.id === s.id)), [props.servers, live])
  const groups = useMemo(() => {
    const m = new Map<string, ServerProfile[]>()
    for (const s of offline) m.set(s.group?.trim() ?? '', [...(m.get(s.group?.trim() ?? '') ?? []), s])
    return [...m.entries()].sort(([a], [b]) => (a ? 0 : 1) - (b ? 0 : 1) || a.localeCompare(b))
  }, [offline])

  const connectMany = async (list: ServerProfile[]): Promise<void> => {
    setConnecting((c) => new Set([...c, ...list.map((s) => s.id)]))
    await Promise.all(
      list.map(async (s) => {
        await props.onConnect(s)
        setConnecting((c) => {
          const n = new Set(c)
          n.delete(s.id)
          return n
        })
      })
    )
  }

  return (
    <div className="panel-pad dashboard">
      <div className="toolbar">
        <h3 className="view-title">{t('Dashboard')}</h3>
        <span className="muted small">{t('Connected servers, refreshed every 10 s.')}</span>
      </div>
      {!live.length && <div className="empty">{t('No server is connected. Connect some below to see them here.')}</div>}
      <div className="cards dash-cards">
        {live.map((s) => {
          const st = stats[s.sessionId]
          const err = st && 'error' in st ? st.error : null
          const q = st && !('error' in st) ? st : null
          const disk = q?.disks.reduce<QuickStats['disks'][number] | null>((a, d) => (!a || d.used / d.size > a.used / a.size ? d : a), null)
          const diskPct = disk && disk.size ? (disk.used / disk.size) * 100 : 0
          const memPct = q && q.memTotal ? (q.memUsed / q.memTotal) * 100 : 0
          const bad = !!(q?.pm2 && q.pm2.errored) || diskPct >= 90 || memPct >= 95 || !!err || s.state === 'reconnecting'
          return (
            <div key={s.sessionId} className={`card dash-card ${bad ? 'dash-bad' : ''}`} onClick={() => props.onOpen(s.sessionId)}>
              <div className="dash-head">
                <span className={`dot ${s.state === 'reconnecting' ? 'dot-warn' : 'dot-on'}`} />
                <b>{s.server.name}</b>
                {s.server.group && <span className="ns-tag">{s.server.group}</span>}
              </div>
              {s.state === 'reconnecting' ? (
                <div className="warn small">{t('Reconnecting…')}</div>
              ) : err ? (
                <div className="bad small wrap-cell">{err}</div>
              ) : !q ? (
                <Spinner />
              ) : (
                <>
                  <div className="dash-row">
                    <span className="muted">CPU</span>
                    <Meter value={q.cpu ?? 0} max={100} />
                    <span className="num">{q.cpu === null ? '–' : `${q.cpu.toFixed(0)}%`}</span>
                  </div>
                  <div className="dash-row">
                    <span className="muted">RAM</span>
                    <Meter value={q.memUsed} max={q.memTotal} />
                    <span className="num">{memPct.toFixed(0)}%</span>
                  </div>
                  {disk && (
                    <div className="dash-row" title={`${disk.mount}: ${fmtBytes(disk.used)} / ${fmtBytes(disk.size)}`}>
                      <span className="muted">{t('Disk')}</span>
                      <Meter value={disk.used} max={disk.size} />
                      <span className="num">{diskPct.toFixed(0)}%</span>
                    </div>
                  )}
                  <div className="muted small">
                    {t('Load')} {q.load} · {t('up')} {fmtDuration(q.uptime)}
                  </div>
                  {q.pm2 && (
                    <div className="small">
                      PM2:{' '}
                      <span className="ok">
                        {q.pm2.online}/{q.pm2.total} online
                      </span>
                      {q.pm2.errored > 0 && <span className="bad"> · {q.pm2.errored} errored</span>}
                      {q.pm2.stopped > 0 && <span className="warn"> · {q.pm2.stopped} stopped</span>}
                    </div>
                  )}
                </>
              )}
            </div>
          )
        })}
      </div>

      <Websites />

      {offline.length > 0 && (
        <>
          <h4>{t('Not connected')}</h4>
          {groups.map(([g, list]) => (
            <div key={g || '\0'} className="dash-group">
              <div className="dash-group-head">
                <b>{g || t('No group')}</b>
                <span className="muted small">{list.length}</span>
                {list.length > 1 && (
                  <button className="btn btn-xs" onClick={() => connectMany(list)}>
                    {t('Connect all')}
                  </button>
                )}
              </div>
              <div className="snippets">
                {list.map((s) => (
                  <button key={s.id} className="chip" disabled={connecting.has(s.id)} onClick={() => connectMany([s])} title={`${s.username}@${s.host}`}>
                    {connecting.has(s.id) ? <Spinner /> : '○'} {s.name}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  )
}
