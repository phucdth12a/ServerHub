import { BrowserWindow, Notification } from 'electron'
import type { AlertEntry, QuickStats, SessionState } from '../shared/types'
import { sendAlert } from './channels'
import { tr } from './lang'
import { keepLive, setIssue } from './health'
import { record } from './metrics'
import { certificates } from './nginx'
import * as ssh from './ssh'
import { store } from './store'

const STATS_SCRIPT = `
echo "@@CPU1"; head -n 1 /proc/stat 2>/dev/null
sleep 0.5
echo "@@CPU2"; head -n 1 /proc/stat 2>/dev/null
echo "@@MEM"; free -b 2>/dev/null | awk '/^Mem:/{print $2, $3}'
echo "@@LOAD"; cut -d' ' -f1-3 /proc/loadavg 2>/dev/null
echo "@@UPTIME"; cut -d' ' -f1 /proc/uptime 2>/dev/null
echo "@@DISK"; df -PB1 -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null | tail -n +2
echo "@@PM2"; command -v pm2 >/dev/null 2>&1 && pm2 jlist 2>/dev/null | tail -n 1
echo "@@END"
`

function sections(out: string): Record<string, string[]> {
  const sec: Record<string, string[]> = {}
  let cur = ''
  for (const line of out.split('\n')) {
    const m = /^@@(\w+)$/.exec(line.trim())
    if (m) {
      cur = m[1]
      sec[cur] = []
    } else if (cur && line.trim()) sec[cur].push(line)
  }
  return sec
}

function ticks(line?: string): [number, number] | null {
  const f = (line ?? '').trim().split(/\s+/).slice(1).map(Number)
  if (f.length < 4 || f.some(Number.isNaN)) return null
  const total = f.slice(0, 8).reduce((a, b) => a + b, 0)
  return [total - f[3] - (f[4] ?? 0), total]
}

/** CPU, memory, disks, load and a PM2 summary in one round trip (about half a second). */
export async function quickStats(sid: string): Promise<QuickStats> {
  const r = await ssh.exec(sid, STATS_SCRIPT, { timeoutMs: 30000 })
  const sec = sections(r.stdout)
  const a = ticks(sec.CPU1?.[0])
  const b = ticks(sec.CPU2?.[0])
  const [memTotal = 0, memUsed = 0] = (sec.MEM?.[0] ?? '').trim().split(/\s+/).map(Number)
  let pm2: QuickStats['pm2'] = null
  const pm2Apps: Record<string, [number, number]> = {}
  const raw = sec.PM2?.[0]
  if (raw?.trim().startsWith('[')) {
    try {
      const list = JSON.parse(raw) as { name?: string; monit?: { cpu?: number; memory?: number }; pm2_env?: { status?: string; restart_time?: number; pmx_module?: boolean } }[]
      pm2 = { total: list.length, online: 0, errored: 0, stopped: 0, restarts: 0 }
      for (const p of list) {
        if (p.name && !p.pm2_env?.pmx_module) {
          const cur = (pm2Apps[p.name] ??= [0, 0])
          cur[0] = Math.round((cur[0] + (Number(p.monit?.cpu) || 0)) * 10) / 10
          cur[1] += Number(p.monit?.memory) || 0
        }
        const st = p.pm2_env?.status
        if (st === 'online') pm2.online++
        else if (st === 'errored') pm2.errored++
        else if (st === 'stopped') pm2.stopped++
        pm2.restarts += p.pm2_env?.restart_time ?? 0
      }
    } catch {
      /* pm2 printed something else */
    }
  }
  return {
    cpu: a && b && b[1] > a[1] ? ((b[0] - a[0]) / (b[1] - a[1])) * 100 : null,
    memUsed,
    memTotal,
    disks: (sec.DISK ?? []).map((l) => {
      const p = l.trim().split(/\s+/)
      return { size: Number(p[1]), used: Number(p[2]), mount: p.slice(5).join(' ') }
    }),
    load: sec.LOAD?.[0]?.trim() ?? '',
    uptime: Number(sec.UPTIME?.[0] ?? 0) * 1000,
    pm2,
    pm2Apps: pm2 ? pm2Apps : undefined
  }
}

// ---------------------------------------------------------------- alerts

const CHECK_EVERY = 60_000
const CERT_EVERY = 12 * 3600_000

interface Seen {
  /** Mounts currently over the disk threshold. */
  fullDisks: Set<string>
  errored: number
  restarts: number | null
  certCheckedAt: number
  /** Cert names already warned about today. */
  certWarned: Map<string, number>
}

const seen = new Map<string, Seen>()

function serverName(serverId: string): string {
  return store.list().find((s) => s.id === serverId)?.name ?? 'server'
}

/** Desktop notification + in-app toast + the configured alert channels (Telegram…). */
export function notify(title: string, body: string, sessionId?: string, kind: AlertEntry['kind'] = 'problem', serverId?: string): void {
  sendAlert(title, body)
  let sv = serverId
  try {
    if (!sv && sessionId) sv = ssh.sessionServerId(sessionId)
  } catch {
    /* session already gone */
  }
  store.addAlert({ at: Date.now(), title, body, kind, serverId: sv })
  for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('alert', { title, body, sessionId, kind })
  if (!Notification.isSupported()) return
  const n = new Notification({ title, body, silent: false })
  n.on('click', () => {
    const w = BrowserWindow.getAllWindows()[0]
    if (!w) return
    if (w.isMinimized()) w.restore()
    w.focus()
    if (sessionId) w.webContents.send('app:focusSession', sessionId)
  })
  n.show()
}

async function check(sid: string, sampled: Set<string>): Promise<void> {
  if (!ssh.isReady(sid)) return
  const serverId = ssh.sessionServerId(sid)
  const cfg = store.settings().alerts
  // One sample per server for the charts, even with the same server open twice.
  const wantSample = !sampled.has(serverId)
  sampled.add(serverId)
  if (!cfg.enabled && !wantSample) return
  const s = await quickStats(sid)
  if (wantSample) {
    record(serverId, s)
    // Red dot in the sidebar, even with notifications turned off.
    const full = s.disks.filter((d) => d.size && (d.used / d.size) * 100 >= cfg.diskPercent)
    setIssue(serverId, 'disk', full.length ? full.map((d) => tr(`Disk ${d.mount} ${((d.used / d.size) * 100).toFixed(0)}% full`, `Ổ ${d.mount} đầy ${((d.used / d.size) * 100).toFixed(0)}%`)).join(', ') : null)
    setIssue(serverId, 'pm2', s.pm2?.errored ? tr(`${s.pm2.errored} PM2 app(s) errored`, `${s.pm2.errored} app PM2 bị lỗi`) : null)
  }
  if (!cfg.enabled) return
  const name = serverName(serverId)
  const st = seen.get(sid) ?? { fullDisks: new Set(), errored: 0, restarts: null, certCheckedAt: 0, certWarned: new Map() }
  seen.set(sid, st)

  for (const d of s.disks) {
    if (!d.size) continue
    const pct = (d.used / d.size) * 100
    if (pct >= cfg.diskPercent && !st.fullDisks.has(d.mount)) {
      st.fullDisks.add(d.mount)
      notify(tr(`${name}: disk ${pct.toFixed(0)}% full`, `${name}: ổ đĩa đầy ${pct.toFixed(0)}%`), tr(`${d.mount} is over ${cfg.diskPercent}%`, `${d.mount} vượt quá ${cfg.diskPercent}%`), sid)
    } else if (pct < cfg.diskPercent - 2) st.fullDisks.delete(d.mount)
  }

  if (cfg.pm2 && s.pm2) {
    const bad = s.pm2.errored
    if (bad > st.errored) notify(tr(`${name}: PM2 app errored`, `${name}: app PM2 bị lỗi`), tr(`${bad} app(s) in "errored" state`, `${bad} app đang ở trạng thái "errored"`), sid)
    st.errored = bad
    // Many restarts in one minute = a crash loop.
    if (st.restarts !== null && s.pm2.restarts - st.restarts >= 3)
      notify(tr(`${name}: PM2 restart loop`, `${name}: PM2 restart liên tục`), tr(`${s.pm2.restarts - st.restarts} restarts in the last minute`, `${s.pm2.restarts - st.restarts} lần restart trong 1 phút qua`), sid)
    st.restarts = s.pm2.restarts
  }

  if (cfg.certDays > 0 && Date.now() - st.certCheckedAt > CERT_EVERY) {
    st.certCheckedAt = Date.now()
    try {
      const c = await certificates(sid)
      const today = Math.floor(Date.now() / 86400000)
      for (const cert of c.certs) {
        if (cert.daysLeft === null || cert.daysLeft > cfg.certDays) continue
        if (st.certWarned.get(cert.name) === today) continue
        st.certWarned.set(cert.name, today)
        notify(tr(`${name}: certificate expires in ${cert.daysLeft} day(s)`, `${name}: chứng chỉ hết hạn sau ${cert.daysLeft} ngày`), cert.domains.join(', '), sid)
      }
    } catch {
      /* no certbot / no sudo */
    }
  }
}

let timer: ReturnType<typeof setInterval> | undefined
/** Sessions currently reconnecting, so a recovery can be announced. */
const wasDown = new Set<string>()

export function startMonitor(): void {
  if (timer) return
  timer = setInterval(() => {
    const sampled = new Set<string>()
    for (const sid of ssh.sessionIds()) check(sid, sampled).catch(() => undefined)
  }, CHECK_EVERY)

  ssh.sessionEvents.on('state', (state: SessionState, serverId: string) => {
    if (!store.settings().alerts.enabled || !store.settings().alerts.connection) return
    const name = serverName(serverId)
    if (state.state === 'reconnecting' && state.attempt === 1) notify(tr(`${name}: connection lost`, `${name}: mất kết nối`), tr('Reconnecting automatically…', 'Đang tự kết nối lại…'), state.sessionId)
    else if (state.state === 'connected' && wasDown.has(state.sessionId)) notify(tr(`${name}: reconnected`, `${name}: đã kết nối lại`), tr('The connection is back', 'Kết nối đã trở lại'), state.sessionId, 'recovered')
    else if (state.state === 'closed') notify(tr(`${name}: disconnected`, `${name}: đã ngắt kết nối`), (state.error ? tr('Gave up reconnecting: ', 'Không kết nối lại được: ') + state.error : tr('Gave up reconnecting', 'Không kết nối lại được')), state.sessionId)
    if (state.state === 'reconnecting') wasDown.add(state.sessionId)
    else wasDown.delete(state.sessionId)
  })
  ssh.sessionEvents.on('ended', (sid: string) => {
    seen.delete(sid)
    wasDown.delete(sid)
    const open = new Set<string>()
    for (const x of ssh.sessionIds()) {
      try {
        if (x !== sid) open.add(ssh.sessionServerId(x))
      } catch {
        /* gone */
      }
    }
    keepLive(open)
  })
}

