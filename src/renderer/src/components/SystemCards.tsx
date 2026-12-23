import { useCallback, useEffect, useMemo, useState } from 'react'
import type { MetricPoint, NginxResult, UpdatesInfo } from '@shared/types'
import { api, errMsg, fmtDate } from '../lib'
import { Modal, Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { Icon } from '../icons'

// ---------------------------------------------------------------- history charts

const RANGES = [
  { label: '1h', ms: 3600_000 },
  { label: '6h', ms: 6 * 3600_000 },
  { label: '24h', ms: 24 * 3600_000 },
  { label: '48h', ms: 48 * 3600_000 }
]
const SERIES: { key: 'cpu' | 'mem' | 'disk'; label: string; color: string }[] = [
  { key: 'cpu', label: 'CPU', color: '#4c8dff' },
  { key: 'mem', label: 'Memory', color: '#3fb97d' },
  { key: 'disk', label: 'Disk', color: '#e0a43b' }
]
/** Samples further apart than this are not joined (the server was not connected). */
const GAP = 3 * 60_000

/** CPU / memory / disk over the last hours (one sample a minute while the server is connected). */
export function MetricsHistory({ serverId, active }: { serverId: string; active: boolean }): React.JSX.Element {
  const t = useT()
  const [range, setRange] = useState(RANGES[2].ms)
  const [points, setPoints] = useState<MetricPoint[] | null>(null)
  const [hover, setHover] = useState<number | null>(null)

  useEffect(() => {
    if (!active) return
    let stop = false
    const load = (): void => {
      api.metrics.history(serverId, Date.now() - range).then((p) => !stop && setPoints(p))
    }
    load()
    const tt = setInterval(load, 60_000)
    return () => {
      stop = true
      clearInterval(tt)
    }
  }, [serverId, range, active])

  const W = 800
  const H = 140
  const now = Date.now()
  const x = (time: number): number => ((time - (now - range)) / range) * W
  const y = (v: number): number => H - (Math.max(0, Math.min(100, v)) / 100) * H

  const paths = useMemo(() => {
    if (!points) return {}
    const out: Record<string, string> = {}
    for (const s of SERIES) {
      let d = ''
      let prev: number | null = null
      for (const p of points) {
        const v = p[s.key]
        if (v === null || v === undefined) {
          prev = null
          continue
        }
        d += `${prev === null || p.t - prev > GAP ? 'M' : 'L'}${x(p.t).toFixed(1)},${y(v).toFixed(1)} `
        prev = p.t
      }
      out[s.key] = d
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [points, range])

  const near = hover === null || !points?.length ? null : points.reduce((a, b) => (Math.abs(b.t - hover) < Math.abs(a.t - hover) ? b : a))
  const last = points?.at(-1)

  return (
    <div className="card metrics-card">
      <div className="row-flex">
        <div className="card-label">{t('History')}</div>
        {SERIES.map((s) => (
          <span key={s.key} className="legend small">
            <i style={{ background: s.color }} /> {t(s.label)} {last && last[s.key] !== null ? `${last[s.key]!.toFixed(0)}%` : ''}
          </span>
        ))}
        <div className="spacer" />
        <div className="seg">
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
            onMouseMove={(e) => {
              const r = e.currentTarget.getBoundingClientRect()
              setHover(now - range + ((e.clientX - r.left) / r.width) * range)
            }}
            onMouseLeave={() => setHover(null)}
          >
            {[25, 50, 75].map((g) => (
              <line key={g} x1={0} x2={W} y1={y(g)} y2={y(g)} className="grid" />
            ))}
            {SERIES.map((s) => (
              <path key={s.key} d={paths[s.key]} stroke={s.color} fill="none" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
            ))}
            {near && <line x1={x(near.t)} x2={x(near.t)} y1={0} y2={H} className="cursor" />}
          </svg>
          <div className="metrics-axis muted small">
            <span>{fmtDate(now - range).slice(5, 16)}</span>
            <span>100% · 50% · 0%</span>
            <span>{t('now')}</span>
          </div>
          {near && (
            <div className="metrics-tip small">
              <b>{fmtDate(near.t).slice(5, 16)}</b>
              {SERIES.map((s) => (
                <span key={s.key}>
                  <i style={{ background: s.color }} /> {t(s.label)} {near[s.key] !== null ? `${near[s.key]!.toFixed(1)}%` : '-'}
                </span>
              ))}
              {near.load !== null && <span>Load {near.load.toFixed(2)}</span>}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- updates

export function UpdatesCard({ sid, active }: { sid: string; active: boolean }): React.JSX.Element {
  const t = useT()
  const { ask, toast } = useUi()
  const [info, setInfo] = useState<UpdatesInfo | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<'' | 'check' | 'refresh' | 'upgrade' | 'reboot'>('')
  const [showList, setShowList] = useState(false)
  const [output, setOutput] = useState<NginxResult | null>(null)

  const check = useCallback(async () => {
    setBusy('check')
    try {
      setInfo(await api.system.updates(sid))
      setError('')
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy('')
    }
  }, [sid])

  // Once per opening of the Overview.
  useEffect(() => {
    if (active && !info && !error) check()
  }, [active, info, error, check])

  const run = async (what: 'refresh' | 'upgrade'): Promise<void> => {
    if (!info) return
    if (what === 'upgrade') {
      const ok = await ask({
        title: t('Install updates'),
        message: t('Install {n} package update(s) on this server now? Services may restart while packages are upgraded.', { n: info.packages.length }),
        confirmText: t('Install updates')
      })
      if (!ok) return
    }
    setBusy(what)
    try {
      const r = await api.system.runUpdates(sid, info.manager, what)
      if (what === 'upgrade' || !r.ok) setOutput(r)
      if (r.ok) toast(what === 'refresh' ? t('Package lists refreshed') : t('Updates installed'), 'success')
      setInfo(await api.system.updates(sid))
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy('')
    }
  }
  const reboot = async (): Promise<void> => {
    const ok = await ask({
      title: t('Reboot server'),
      message: t('Reboot this server now? Websites and services on it are down until it is back (usually 1–2 minutes). ServerHub reconnects by itself.'),
      confirmText: t('Reboot'),
      danger: true
    })
    if (!ok) return
    setBusy('reboot')
    try {
      await api.system.reboot(sid)
      toast(t('Rebooting… ServerHub reconnects when the server is back.'), 'success')
      setInfo(null)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy('')
    }
  }

  const security = info?.packages.filter((p) => p.security).length ?? 0
  return (
    <div className="card updates-card">
      <div className="row-flex">
        <div className="card-label">{t('System updates')}</div>
        <div className="spacer" />
        <button className="btn btn-xs" onClick={check} disabled={!!busy}>
          {busy === 'check' ? <Spinner /> : <Icon name="refresh" />} {t('Check')}
        </button>
      </div>
      {error ? (
        <div className="bad small">{error}</div>
      ) : !info ? (
        <Spinner />
      ) : info.manager === 'none' ? (
        <div className="muted small">{t('No supported package manager (apt, dnf, yum, apk).')}</div>
      ) : (
        <>
          <div className="card-value">
            {info.packages.length ? t('{n} update(s)', { n: info.packages.length }) : t('Up to date')}
            {security > 0 && <span className="chip chip-bad small">{t('{n} security', { n: security })}</span>}
          </div>
          <div className="muted small">
            {info.manager}
            {info.lastRefresh ? ` · ${t('lists refreshed {time}', { time: fmtDate(info.lastRefresh).slice(0, 16) })}` : ''}
          </div>
          {info.rebootRequired && (
            <div className="banner banner-warn small">
              {t('Reboot required')}
              {info.rebootPkgs.length ? `: ${info.rebootPkgs.slice(0, 5).join(', ')}${info.rebootPkgs.length > 5 ? '…' : ''}` : ''}
            </div>
          )}
          <div className="row-flex wrap">
            <button className="btn btn-xs" onClick={() => run('refresh')} disabled={!!busy} title={t('Download the newest package lists (apt update)')}>
              {busy === 'refresh' && <Spinner />} {t('Refresh lists')}
            </button>
            {info.packages.length > 0 && (
              <>
                <button className="btn btn-xs" onClick={() => setShowList(true)}>
                  {t('Show list')}
                </button>
                <button className="btn btn-xs btn-primary" onClick={() => run('upgrade')} disabled={!!busy}>
                  {busy === 'upgrade' && <Spinner />} {t('Install updates')}
                </button>
              </>
            )}
            <button className={`btn btn-xs ${info.rebootRequired ? 'btn-danger' : ''}`} onClick={reboot} disabled={!!busy}>
              {busy === 'reboot' && <Spinner />} {t('Reboot')}
            </button>
          </div>
        </>
      )}
      {showList && info && (
        <Modal title={t('{n} update(s)', { n: info.packages.length })} onClose={() => setShowList(false)}>
          <table className="table">
            <tbody>
              {info.packages.map((p) => (
                <tr key={p.name}>
                  <td className="mono">{p.name}</td>
                  <td className="mono muted">{p.version}</td>
                  <td>{p.security && <span className="chip chip-bad small">{t('security')}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Modal>
      )}
      {output && (
        <Modal title={output.ok ? t('Done') : t('Failed')} onClose={() => setOutput(null)} wide>
          <pre className="pre log-pre">{output.output || '(no output)'}</pre>
        </Modal>
      )}
    </div>
  )
}
