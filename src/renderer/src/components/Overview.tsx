import { useCallback, useEffect, useRef, useState } from 'react'
import { api, errMsg, fmtBytes, fmtDuration } from '../lib'
import { Spinner } from '../ui'
import { useT } from '../i18n'
import { MetricsHistory, UpdatesCard } from './SystemCards'

const SCRIPT = `
echo "@@HOST"; hostname
echo "@@OS"; ( . /etc/os-release 2>/dev/null && echo "$PRETTY_NAME" ) || uname -s
echo "@@KERNEL"; uname -r
echo "@@UPTIME"; cut -d' ' -f1 /proc/uptime 2>/dev/null
echo "@@LOAD"; cat /proc/loadavg 2>/dev/null
echo "@@CPUS"; nproc 2>/dev/null
echo "@@MEM"; free -b 2>/dev/null | awk '/^Mem:/{print $2, $3, $7} /^Swap:/{print $2, $3}'
echo "@@DISK"; df -PB1 -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null | tail -n +2
echo "@@NODE"; node -v 2>/dev/null
echo "@@PM2"; pm2 -v 2>/dev/null | tail -n 1
echo "@@CPU"; head -n 1 /proc/stat 2>/dev/null
echo "@@TOP"; ps -eo pid,user,pcpu,pmem,comm --sort=-pcpu 2>/dev/null | head -n 11
`

interface Info {
  host: string
  os: string
  kernel: string
  uptime: number
  load: string[]
  cpus: number
  mem?: { total: number; used: number; avail: number }
  swap?: { total: number; used: number }
  disks: { fs: string; size: number; used: number; mount: string }[]
  node: string
  pm2: string
  top: string[]
  /** cumulative jiffies from /proc/stat: [busy, total] */
  cpuTicks?: [number, number]
}

const HISTORY = 60 // samples, 5 s apart = 5 minutes

function parse(out: string): Info {
  const sec: Record<string, string[]> = {}
  let cur = ''
  for (const line of out.split('\n')) {
    const m = /^@@(\w+)$/.exec(line.trim())
    if (m) {
      cur = m[1]
      sec[cur] = []
    } else if (cur && line.trim()) sec[cur].push(line)
  }
  const memRows = (sec.MEM ?? []).map((l) => l.trim().split(/\s+/).map(Number))
  return {
    host: sec.HOST?.[0] ?? '',
    os: sec.OS?.[0] ?? '',
    kernel: sec.KERNEL?.[0] ?? '',
    uptime: Number(sec.UPTIME?.[0] ?? 0) * 1000,
    load: (sec.LOAD?.[0] ?? '').split(' ').slice(0, 3),
    cpus: Number(sec.CPUS?.[0] ?? 0),
    mem: memRows[0] ? { total: memRows[0][0], used: memRows[0][1], avail: memRows[0][2] } : undefined,
    swap: memRows[1] ? { total: memRows[1][0], used: memRows[1][1] } : undefined,
    disks: (sec.DISK ?? []).map((l) => {
      const p = l.trim().split(/\s+/)
      return { fs: p[0], size: Number(p[1]), used: Number(p[2]), mount: p.slice(5).join(' ') }
    }),
    node: sec.NODE?.[0] ?? '',
    pm2: sec.PM2?.[0] ?? '',
    top: sec.TOP ?? [],
    cpuTicks: (() => {
      const f = (sec.CPU?.[0] ?? '').trim().split(/\s+/).slice(1).map(Number)
      if (f.length < 4 || f.some(Number.isNaN)) return undefined
      const total = f.slice(0, 8).reduce((a, b) => a + b, 0)
      const idle = f[3] + (f[4] ?? 0) // idle + iowait
      return [total - idle, total] as [number, number]
    })()
  }
}

function Sparkline({ values, max = 100, color }: { values: number[]; max?: number; color: string }): React.JSX.Element {
  const t = useT()
  const w = 240
  const h = 44
  if (values.length < 2) return <svg className="spark" viewBox={`0 0 ${w} ${h}`} />
  const step = w / (HISTORY - 1)
  const off = (HISTORY - values.length) * step
  const pts = values.map((v, i) => `${(off + i * step).toFixed(1)},${(h - 2 - (Math.min(v, max) / max) * (h - 4)).toFixed(1)}`)
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      <polygon points={`${off},${h} ${pts.join(' ')} ${w},${h}`} fill={color} opacity="0.15" />
      <polyline points={pts.join(' ')} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

export function Meter({ value, max }: { value: number; max: number }): React.JSX.Element {
  const pct = max ? Math.min(100, (value / max) * 100) : 0
  return (
    <div className="meter">
      <div className={`meter-fill ${pct > 90 ? 'crit' : pct > 75 ? 'warn' : ''}`} style={{ width: `${pct}%` }} />
    </div>
  )
}

export function Overview({ sid, serverId, active, notes }: { sid: string; serverId: string; active: boolean; notes?: string }): React.JSX.Element {
  const t = useT()
  const [info, setInfo] = useState<Info | null>(null)
  const [error, setError] = useState('')
  const [cpuHist, setCpuHist] = useState<number[]>([])
  const [memHist, setMemHist] = useState<number[]>([])
  const prevTicks = useRef<[number, number] | null>(null)

  const load = useCallback(async () => {
    try {
      const r = await api.ssh.exec(sid, SCRIPT)
      const next = parse(r.stdout)
      setInfo(next)
      setError('')
      const tt = next.cpuTicks
      if (tt && prevTicks.current && tt[1] > prevTicks.current[1]) {
        const pct = ((tt[0] - prevTicks.current[0]) / (tt[1] - prevTicks.current[1])) * 100
        setCpuHist((h) => [...h, pct].slice(-HISTORY))
      }
      if (tt) prevTicks.current = tt
      if (next.mem) {
        const m = next.mem
        setMemHist((h) => [...h, ((m.total - m.avail) / m.total) * 100].slice(-HISTORY))
      }
    } catch (e) {
      setError(errMsg(e))
    }
  }, [sid])

  useEffect(() => {
    if (!active) return
    load()
    const tt = setInterval(load, 5000)
    return () => clearInterval(tt)
  }, [active, load])

  if (error) return <div className="panel-pad banner banner-error">{error}</div>
  if (!info) return <div className="panel-pad"><Spinner /> {t("Loading…")}</div>

  return (
    <div className="panel-pad overview">
      {notes?.trim() && (
        <div className="notes-box">
          <span className="card-label">{t('Notes')}</span>
          <div className="notes-text">{notes}</div>
        </div>
      )}
      <div className="cards">
        <div className="card">
          <div className="card-label">{t("Host")}</div>
          <div className="card-value">{info.host}</div>
          <div className="muted small">{info.os} · {info.kernel}</div>
        </div>
        <div className="card">
          <div className="card-label">{t("Uptime")}</div>
          <div className="card-value">{info.uptime ? fmtDuration(info.uptime) : '-'}</div>
          <div className="muted small">{t('Load')} {info.load.join(' / ')} · {info.cpus} CPU</div>
        </div>
        <div className="card">
          <div className="card-label">{t("Memory")}</div>
          {info.mem ? (
            <>
              <div className="card-value">
                {fmtBytes(info.mem.total - info.mem.avail)} <span className="muted small">/ {fmtBytes(info.mem.total)}</span>
              </div>
              <Meter value={info.mem.total - info.mem.avail} max={info.mem.total} />
              {info.swap && info.swap.total > 0 && <div className="muted small">Swap {fmtBytes(info.swap.used)} / {fmtBytes(info.swap.total)}</div>}
            </>
          ) : (
            <div className="muted">{t("n/a")}</div>
          )}
        </div>
        <div className="card">
          <div className="card-label">{t("Runtime")}</div>
          <div className="card-value">{info.node || `node: ${t('n/a')}`}</div>
          <div className="muted small">pm2 {info.pm2 || t('not found')}</div>
        </div>
      </div>

      {(cpuHist.length > 0 || memHist.length > 0) && (
        <div className="cards charts">
          <div className="card">
            <div className="card-label">CPU · {t('last 5 min')}</div>
            <div className="card-value">{cpuHist.length ? `${cpuHist.at(-1)!.toFixed(1)}%` : '…'}</div>
            <Sparkline values={cpuHist} color="#4c8dff" />
          </div>
          <div className="card">
            <div className="card-label">{t('Memory')} · {t('last 5 min')}</div>
            <div className="card-value">{memHist.length ? `${memHist.at(-1)!.toFixed(1)}%` : '…'}</div>
            <Sparkline values={memHist} color="#3fb97d" />
          </div>
        </div>
      )}

      <div className="overview-row">
        <MetricsHistory serverId={serverId} active={active} />
        <UpdatesCard sid={sid} active={active} />
      </div>

      <h4>{t("Disks")}</h4>
      <table className="table">
        <thead>
          <tr>
            <th>{t("Mount")}</th>
            <th>{t("Filesystem")}</th>
            <th style={{ width: '40%' }}>{t("Usage")}</th>
            <th className="num">{t("Used")}</th>
            <th className="num">{t("Size")}</th>
          </tr>
        </thead>
        <tbody>
          {info.disks.map((d) => (
            <tr key={d.mount + d.fs}>
              <td>{d.mount}</td>
              <td className="muted">{d.fs}</td>
              <td>
                <Meter value={d.used} max={d.size} />
              </td>
              <td className="num">{fmtBytes(d.used)}</td>
              <td className="num">{fmtBytes(d.size)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h4>{t("Top processes (CPU)")}</h4>
      <pre className="pre">{info.top.join('\n')}</pre>
    </div>
  )
}
