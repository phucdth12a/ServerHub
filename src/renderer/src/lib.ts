export const api = window.api

/** Strip Electron's "Error invoking remote method" wrapper from IPC errors. */
export function errMsg(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e)
  return m.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '')
}

export function fmtBytes(n: number): string {
  if (!Number.isFinite(n)) return '-'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

export function fmtDuration(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${m % 60}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

export function fmtDate(ms: number): string {
  const d = new Date(ms)
  const pad = (x: number): string => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`
}

export function parentPath(p: string): string {
  if (p === '/' || !p) return '/'
  const i = p.replace(/\/+$/, '').lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Lines that look like problems get highlighted in log views. */
export const ERROR_RE = /\b(error|err!|exception|fatal|unhandled|uncaught|traceback|failed|panic|ECONNREFUSED|ETIMEDOUT|ENOENT)\b/i
export const WARN_RE = /\b(warn|warning|deprecated)\b/i

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g
export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '')
}

/** Colors a server can be labeled with. */
export const SERVER_COLORS: { id: string; label: string; hex: string }[] = [
  { id: 'red', label: 'Red', hex: '#ef5b5b' },
  { id: 'orange', label: 'Orange', hex: '#f08c3a' },
  { id: 'yellow', label: 'Yellow', hex: '#e0c03b' },
  { id: 'green', label: 'Green', hex: '#3fb97d' },
  { id: 'blue', label: 'Blue', hex: '#4c8dff' },
  { id: 'purple', label: 'Purple', hex: '#a374f0' }
]
export const serverColor = (id?: string): string | undefined => SERVER_COLORS.find((c) => c.id === id)?.hex

/** Commands worth a second look before running them on a production server. */
export const RISKY_COMMAND =
  /\brm\s+-[a-z]*[rf]|\b(reboot|shutdown|halt|poweroff|mkfs\S*|fdisk|wipefs)\b|\bdd\s+.*\bof=|\b(drop|truncate)\s+(table|database|schema)\b|\bsystemctl\s+(stop|restart|disable|mask)\b|\bkill(all)?\s+-9\b|\bpkill\b|\bufw\s+(disable|reset|delete)\b|\biptables\s+-F\b|\bchmod\s+-R\s+0?777\b|\bchown\s+-R\b|\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|push\s+.*--force)\b|\bdocker\s+(rm|rmi|system\s+prune|volume\s+rm)\b|\bpm2\s+(delete|kill|stop)\b|\bcrontab\s+-r\b|>\s*\/etc\//i
