import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AppMetricPoint, ExecResult, Pm2Health } from '@shared/types'
import { api, errMsg, fmtBytes, fmtDate, stripAnsi } from '../lib'
import { Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { Icon } from '../icons'

// ---------------------------------------------------------------- reboot / log checks

type Hint = 'save' | 'startup' | 'logrotate'
const hintKey = (kind: Hint, serverId: string): string => `serverhub.pm2hint.${kind}.${serverId}`

/**
 * What goes wrong with pm2 later rather than now: apps started but never `pm2 save`d are gone after a
 * reboot, without `pm2 startup` nothing starts at boot, and without log rotation the logs fill the disk.
 */
export function Pm2HealthBanner(props: {
  sid: string
  serverId: string
  active: boolean
  /** Changes after every pm2 action, so the check runs again. */
  version: number
  onOutput: (o: { title: string; text: string; ok: boolean }) => void
}): React.JSX.Element | null {
  const t = useT()
  const { toast, ask } = useUi()
  const [h, setH] = useState<Pm2Health | null>(null)
  const [busy, setBusy] = useState<Hint | null>(null)
  const [hidden, setHidden] = useState<Set<Hint>>(() => new Set((['startup', 'logrotate'] as Hint[]).filter((k) => localStorage.getItem(hintKey(k, props.serverId)))))

  const load = useCallback(() => {
    api.pm2
      .health(props.sid)
      .then(setH)
      .catch(() => setH(null))
  }, [props.sid])

  useEffect(() => {
    if (!props.active) return
    // Right after an action pm2 may still be starting apps: give it a moment.
    const first = setTimeout(load, props.version ? 1500 : 0)
    const tt = setInterval(load, 60_000)
    return () => {
      clearTimeout(first)
      clearInterval(tt)
    }
  }, [props.active, props.version, load])

  const hide = (k: Hint): void => {
    localStorage.setItem(hintKey(k, props.serverId), '1')
    setHidden((cur) => new Set(cur).add(k))
  }

  const fix = async (k: Hint, title: string, job: () => Promise<ExecResult>): Promise<void> => {
    setBusy(k)
    try {
      const r = await job()
      const text = stripAnsi(r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim()
      props.onOutput({ title, text, ok: r.code === 0 })
      toast(r.code === 0 ? t('{what}: done', { what: title }) : t('{what} failed (exit {code})', { what: title, code: String(r.code) }), r.code === 0 ? 'success' : 'error')
    } catch (e) {
      props.onOutput({ title, text: errMsg(e), ok: false })
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
      load()
    }
  }

  if (!h || !h.running) return null
  const items: React.ReactNode[] = []

  const changed = h.unsaved.length > 0 || h.missing.length > 0 || (h.neverSaved && h.running.length > 0)
  if (changed) {
    items.push(
      <div key="save" className="pm2-hint">
        <Icon name="bell" size={14} />
        <div className="pm2-hint-text">
          <b>{h.neverSaved ? t('The app list was never saved with pm2 save.') : t('The app list changed since the last pm2 save.')}</b>{' '}
          {t('After a reboot pm2 brings back the saved list only.')}
          {h.unsaved.length > 0 && (
            <div className="small">
              {t('Not saved:')} <span className="mono">{h.unsaved.join(', ')}</span>
            </div>
          )}
          {h.missing.length > 0 && (
            <div className="small">
              {t('Saved but not running (saving removes them from the list):')} <span className="mono">{h.missing.join(', ')}</span>
            </div>
          )}
        </div>
        <button
          className="btn btn-xs btn-primary"
          disabled={!!busy}
          onClick={async () => {
            if (h.missing.length) {
              const ok = await ask({ title: 'pm2 save', message: t('{names} will no longer start after a reboot. Save anyway?', { names: h.missing.join(', ') }), confirmText: t('Save') })
              if (!ok) return
            }
            await fix('save', 'pm2 save', () => api.pm2.action(props.sid, 'save'))
          }}
        >
          {busy === 'save' ? <Spinner /> : t('Save now')}
        </button>
      </div>
    )
  }

  if (!hidden.has('startup') && !h.startup.some((s) => s.enabled)) {
    items.push(
      <div key="startup" className="pm2-hint">
        <Icon name="restart" size={14} />
        <div className="pm2-hint-text">
          <b>{h.startup.length ? t('The pm2 boot script is disabled.') : t('pm2 does not start when the server boots.')}</b>{' '}
          {t('pm2 startup installs a boot script (needs sudo) so the saved apps come back after a reboot.')}
        </div>
        <button
          className="btn btn-xs"
          disabled={!!busy}
          onClick={async () => {
            const ok = await ask({ title: 'pm2 startup', message: t('Install the pm2 boot script for {user} (as root), then pm2 save?', { user: h.user || 'this user' }), confirmText: t('Set up') })
            if (ok) await fix('startup', 'pm2 startup', () => api.pm2.startup(props.sid))
          }}
        >
          {busy === 'startup' ? <Spinner /> : t('Set up startup')}
        </button>
        <button className="icon-btn" title={t('Do not show again for this server')} onClick={() => hide('startup')}>
          <Icon name="x" />
        </button>
      </div>
    )
  }

  if (!hidden.has('logrotate') && !h.logrotate) {
    items.push(
      <div key="logrotate" className="pm2-hint">
        <Icon name="trash" size={14} />
        <div className="pm2-hint-text">
          <b>{t('pm2 logs are never rotated.')}</b>{' '}
          {h.logBytes !== null && t('~/.pm2/logs is {size} now.', { size: fmtBytes(h.logBytes) })}{' '}
          {t('pm2-logrotate keeps each log under 10 MB and the last 30 files.')}
        </div>
        <button className="btn btn-xs" disabled={!!busy} onClick={() => fix('logrotate', 'pm2 install pm2-logrotate', () => api.pm2.installLogrotate(props.sid))}>
          {busy === 'logrotate' ? <Spinner /> : t('Install pm2-logrotate')}
        </button>
        <button className="icon-btn" title={t('Do not show again for this server')} onClick={() => hide('logrotate')}>
          <Icon name="x" />
        </button>
      </div>
    )
  }

  return items.length ? <div className="pm2-hints">{items}</div> : null
}

// ---------------------------------------------------------------- per-app charts

/** Samples further apart than this are not joined (the server was not connected). */
const GAP = 3 * 60_000

/** The last hour of every app's usage, refreshed every minute while the tab is open. */
export function useAppMetrics(serverId: string, active: boolean, rangeMs = 3600_000): Record<string, AppMetricPoint[]> {
  const [data, setData] = useState<Record<string, AppMetricPoint[]>>({})
  useEffect(() => {
    if (!active) return
    let stop = false
    const load = (): void => {
      api.metrics.apps(serverId, rangeMs).then((d) => !stop && setData(d))
    }
    load()
    const tt = setInterval(load, 60_000)
    return () => {
      stop = true
      clearInterval(tt)
    }
  }, [serverId, active, rangeMs])
  return data
}

function line(points: AppMetricPoint[], key: 'cpu' | 'mem', x: (t: number) => number, y: (v: number) => number): string {
  let d = ''
  let prev: number | null = null
  for (const p of points) {
    d += `${prev === null || p.t - prev > GAP ? 'M' : 'L'}${x(p.t).toFixed(1)},${y(p[key]).toFixed(1)} `
    prev = p.t
  }
  return d
}

/** A small memory line for the table: the last hour. */
export function Sparkline({ points, title }: { points?: AppMetricPoint[]; title?: string }): React.JSX.Element | null {
  if (!points || points.length < 2) return null
  const W = 54
  const H = 14
  const now = Date.now()
  const max = Math.max(...points.map((p) => p.mem)) || 1
  const min = Math.min(...points.map((p) => p.mem))
  // Some room below the lowest value, so a flat line does not sit on the floor.
  const lo = Math.max(0, min - (max - min) * 0.3 - max * 0.05)
  const d = line(points, 'mem', (t) => W - ((now - t) / 3600_000) * W, (v) => H - 1 - ((v - lo) / (max - lo || 1)) * (H - 2))
  return (
    <svg className="spark" width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
      <title>{title}</title>
      <path d={d} fill="none" stroke="#3fb97d" strokeWidth={1.2} />
    </svg>
  )
}

const RANGES = [
  { label: '1h', ms: 3600_000 },
  { label: '6h', ms: 6 * 3600_000 },
  { label: '24h', ms: 24 * 3600_000 },
  { label: '48h', ms: 48 * 3600_000 }
]

/** CPU and memory of one app (its instances added up) over the last hours. */
export function AppChart({ serverId, name }: { serverId: string; name: string }): React.JSX.Element {
  const t = useT()
  const [range, setRange] = useState(RANGES[0].ms)
  const [points, setPoints] = useState<AppMetricPoint[] | null>(null)
  const [hover, setHover] = useState<number | null>(null)

  useEffect(() => {
    let stop = false
    const load = (): void => {
      api.metrics.apps(serverId, range, name).then((d) => !stop && setPoints(d[name] ?? []))
    }
    load()
    const tt = setInterval(load, 60_000)
    return () => {
      stop = true
      clearInterval(tt)
    }
  }, [serverId, name, range])

  const W = 800
  const H = 110
  const now = Date.now()
  const x = (time: number): number => ((time - (now - range)) / range) * W
  // CPU on a 0–100 % scale (more for several instances), memory scaled to its peak.
  const cpuMax = Math.max(100, ...(points ?? []).map((p) => p.cpu))
  const memMax = Math.max(1, ...(points ?? []).map((p) => p.mem)) * 1.15
  const paths = useMemo(
    () =>
      points
        ? {
            cpu: line(points, 'cpu', x, (v) => H - (v / cpuMax) * H),
            mem: line(points, 'mem', x, (v) => H - (v / memMax) * H)
          }
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [points, range]
  )
  const near = hover === null || !points?.length ? null : points.reduce((a, b) => (Math.abs(b.t - hover) < Math.abs(a.t - hover) ? b : a))
  const last = points?.at(-1)

  return (
    <div className="app-chart">
      <div className="row-flex">
        <span className="legend small">
          <i style={{ background: '#4c8dff' }} /> {t('CPU')} {last ? `${last.cpu.toFixed(0)}%` : ''}
        </span>
        <span className="legend small">
          <i style={{ background: '#3fb97d' }} /> {t('Memory')} {last ? fmtBytes(last.mem) : ''}
        </span>
        <div className="spacer" />
        <div className="seg seg-sm">
          {RANGES.map((r) => (
            <button key={r.ms} className={range === r.ms ? 'active' : ''} onClick={() => setRange(r.ms)}>
              {r.label}
            </button>
          ))}
        </div>
      </div>
      {!points ? (
        <Spinner />
      ) : points.length < 2 ? (
        <div className="muted small pad">{t('Samples are taken every minute while this server is connected. Come back in a few minutes.')}</div>
      ) : (
        <div className="metrics-chart">
          <svg
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            style={{ height: H }}
            onMouseMove={(e) => {
              const r = e.currentTarget.getBoundingClientRect()
              setHover(now - range + ((e.clientX - r.left) / r.width) * range)
            }}
            onMouseLeave={() => setHover(null)}
          >
            {[0.25, 0.5, 0.75].map((g) => (
              <line key={g} x1={0} x2={W} y1={H * g} y2={H * g} className="grid" />
            ))}
            <path d={paths?.mem} stroke="#3fb97d" fill="none" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
            <path d={paths?.cpu} stroke="#4c8dff" fill="none" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
            {near && <line x1={x(near.t)} x2={x(near.t)} y1={0} y2={H} className="cursor" />}
          </svg>
          <div className="metrics-axis muted small">
            <span>{fmtDate(now - range).slice(5, 16)}</span>
            <span>
              {t('CPU')} 0–{cpuMax.toFixed(0)}% · {t('Memory')} 0–{fmtBytes(memMax)}
            </span>
            <span>{t('now')}</span>
          </div>
          {near && (
            <div className="metrics-tip small">
              <b>{fmtDate(near.t).slice(5, 16)}</b>
              <span>
                <i style={{ background: '#4c8dff' }} /> {t('CPU')} {near.cpu.toFixed(1)}%
              </span>
              <span>
                <i style={{ background: '#3fb97d' }} /> {t('Memory')} {fmtBytes(near.mem)}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
