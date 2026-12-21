/** Crontab lines as a list of jobs, plain-language schedules and the next run times. */

export type CronRow =
  | { kind: 'job'; enabled: boolean; schedule: string; command: string; /** Comment line just above, shown as the job's name. */ note?: string; raw?: string }
  | { kind: 'other'; raw: string }

const ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *'
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7]
]

/** The values a field allows, or null when it is not valid cron. */
export function fieldValues(field: string, i: number): number[] | null {
  const [lo, hi] = RANGES[i]
  const names = i === 3 ? MONTHS : i === 4 ? DAYS : null
  const num = (s: string): number => {
    const k = s.toLowerCase()
    if (names && names.includes(k)) return names.indexOf(k) + (i === 3 ? 1 : 0)
    return /^\d+$/.test(s) ? Number(s) : NaN
  }
  const out = new Set<number>()
  for (const part of field.split(',')) {
    const m = /^(\*|[\w]+(?:-[\w]+)?)(?:\/(\d+))?$/.exec(part)
    if (!m) return null
    const step = m[2] ? Number(m[2]) : 1
    if (!step) return null
    let a: number
    let b: number
    if (m[1] === '*') [a, b] = [lo, hi]
    else if (m[1].includes('-')) [a, b] = m[1].split('-').map(num) as [number, number]
    else {
      a = num(m[1])
      b = m[2] ? hi : a
    }
    if (Number.isNaN(a) || Number.isNaN(b) || a < lo || b > hi || a > b) return null
    for (let v = a; v <= b; v += step) out.add(i === 4 && v === 7 ? 0 : v)
  }
  return [...out].sort((x, y) => x - y)
}

/** "m h dom mon dow" for a schedule, aliases expanded; null for @reboot or invalid. */
export function expand(schedule: string): string[] | null {
  const s = ALIASES[schedule.toLowerCase()] ?? schedule
  const f = s.trim().split(/\s+/)
  if (f.length !== 5) return null
  return f.every((x, i) => fieldValues(x, i)) ? f : null
}

function splitJob(line: string): { schedule: string; command: string } | null {
  const t = line.trim()
  const at = /^(@\w+)\s+(.+)$/.exec(t)
  if (at) return at[1].toLowerCase() === '@reboot' || ALIASES[at[1].toLowerCase()] ? { schedule: at[1], command: at[2] } : null
  const m = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(t)
  if (!m) return null
  const schedule = m.slice(1, 6).join(' ')
  return expand(schedule) ? { schedule, command: m[6] } : null
}

export function parseCrontab(text: string): CronRow[] {
  const rows: CronRow[] = []
  const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
  if (lines.length === 1 && !lines[0]) return []
  for (const raw of lines) {
    const t = raw.trim()
    const off = /^#\s*/.exec(t)
    const job = off ? splitJob(t.slice(off[0].length)) : t && !/^\w+=/.test(t) ? splitJob(t) : null
    if (!job) {
      rows.push({ kind: 'other', raw })
      continue
    }
    const prev = rows.at(-1)
    const note = prev?.kind === 'other' && /^#\s*\S/.test(prev.raw.trim()) ? prev.raw.trim().replace(/^#\s*/, '') : undefined
    rows.push({ kind: 'job', enabled: !off, ...job, note, raw })
  }
  return rows
}

export function jobLine(r: Extract<CronRow, { kind: 'job' }>): string {
  return `${r.enabled ? '' : '# '}${r.schedule} ${r.command}`
}

export function serializeCrontab(rows: CronRow[]): string {
  if (!rows.length) return ''
  return rows.map((r) => (r.kind === 'other' ? r.raw : (r.raw ?? jobLine(r)))).join('\n') + '\n'
}

// ---------------------------------------------------------------- plain language

type T = (s: string, vars?: Record<string, string | number>) => string
const DAY_LABEL = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH_LABEL = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n: number): string => String(n).padStart(2, '0')

/** "Every day at 03:00", "Every 5 minutes"…; null when there is no short way to say it. */
export function describe(schedule: string, t: T): string | null {
  if (schedule.toLowerCase() === '@reboot') return t('At boot')
  const f = expand(schedule)
  if (!f) return null
  const [m, h, dom, mon, dow] = f
  const all = (x: string): boolean => x === '*'
  const step = (x: string): number | null => (/^\*\/(\d+)$/.exec(x) ? Number(x.slice(2)) : null)
  const nums = (x: string, i: number): number[] | null => (/^[\d,a-zA-Z-]+$/.test(x) ? fieldValues(x, i) : null)
  const daysAll = all(dom) && all(mon) && all(dow)

  if (daysAll && all(h)) {
    if (all(m)) return t('Every minute')
    const s = step(m)
    if (s) return t('Every {n} minutes', { n: s })
    const mm = nums(m, 0)
    if (mm?.length === 1) return t('Every hour at minute {m}', { m: mm[0] })
    return null
  }
  const mm = nums(m, 0)
  if (!mm || mm.length !== 1) return null
  const hs = step(h)
  if (daysAll && hs) return t('Every {n} hours at minute {m}', { n: hs, m: mm[0] })
  const hh = nums(h, 1)
  if (!hh || hh.length > 6) return null
  const time = hh.map((x) => `${pad(x)}:${pad(mm[0])}`).join(', ')
  if (daysAll) return t('Every day at {time}', { time })
  const dd = nums(dow, 4)
  if (all(dom) && all(mon) && dd) {
    if (dd.join() === '1,2,3,4,5') return t('Weekdays (Mon–Fri) at {time}', { time })
    return t('Every {days} at {time}', { days: dd.map((d) => t(DAY_LABEL[d])).join(', '), time })
  }
  const md = nums(dom, 2)
  if (md && all(dow)) {
    const days = md.join(', ')
    if (all(mon)) return t('On day {days} of every month at {time}', { days, time })
    const ms = nums(mon, 3)
    if (ms) return t('On day {days} of {months} at {time}', { days, months: ms.map((x) => t(MONTH_LABEL[x - 1])).join(', '), time })
  }
  return null
}

/** The next n run times after `from`, on this computer's clock. */
export function nextRuns(schedule: string, n = 3, from = new Date()): Date[] {
  const f = expand(schedule)
  if (!f) return []
  const [mm, hh, dom, mon, dow] = f.map((x, i) => new Set(fieldValues(x, i)))
  // Standard cron: when both day fields are restricted, either one matching is enough.
  const domAny = f[2] === '*' || f[2].startsWith('*/')
  const dowAny = f[4] === '*' || f[4].startsWith('*/')
  const dayOk = (d: Date): boolean =>
    domAny && dowAny ? true : domAny ? dow.has(d.getDay()) : dowAny ? dom.has(d.getDate()) : dom.has(d.getDate()) || dow.has(d.getDay())
  const out: Date[] = []
  const d = new Date(from)
  d.setSeconds(0, 0)
  d.setMinutes(d.getMinutes() + 1)
  const limit = from.getTime() + 4 * 366 * 86400000
  while (out.length < n && d.getTime() < limit) {
    if (!mon.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1)
      d.setHours(0, 0)
    } else if (!dayOk(d)) {
      d.setDate(d.getDate() + 1)
      d.setHours(0, 0)
    } else if (!hh.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0)
    } else if (!mm.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1)
    } else {
      out.push(new Date(d))
      d.setMinutes(d.getMinutes() + 1)
    }
  }
  return out
}

// ---------------------------------------------------------------- builder

export type Repeat = 'minutes' | 'hours' | 'daily' | 'weekly' | 'monthly' | 'reboot' | 'custom'
export interface Plan {
  repeat: Repeat
  every: number
  minute: number
  time: string
  days: number[]
  dom: number
  custom: string
}

export const DEFAULT_PLAN: Plan = { repeat: 'daily', every: 5, minute: 0, time: '03:00', days: [1], dom: 1, custom: '* * * * *' }

export function planSchedule(p: Plan): string {
  const [H, M] = p.time.split(':').map(Number)
  const at = `${M || 0} ${H || 0}`
  switch (p.repeat) {
    case 'minutes':
      return p.every <= 1 ? '* * * * *' : `*/${p.every} * * * *`
    case 'hours':
      return `${p.minute} ${p.every <= 1 ? '*' : `*/${p.every}`} * * *`
    case 'daily':
      return `${at} * * *`
    case 'weekly':
      return `${at} * * ${p.days.length ? [...p.days].sort().join(',') : '*'}`
    case 'monthly':
      return `${at} ${p.dom} * *`
    case 'reboot':
      return '@reboot'
    default:
      return p.custom.trim()
  }
}

/** The builder settings that give this schedule; anything else is shown as a custom expression. */
export function planOf(schedule: string): Plan {
  const p = { ...DEFAULT_PLAN, custom: schedule }
  if (schedule.toLowerCase() === '@reboot') return { ...p, repeat: 'reboot' }
  const f = expand(schedule)
  if (!f) return { ...p, repeat: 'custom' }
  const [m, h, dom, mon, dow] = f
  const isNum = (x: string): boolean => /^\d+$/.test(x)
  const time = isNum(m) && isNum(h) ? `${pad(Number(h))}:${pad(Number(m))}` : p.time
  if (h === '*' && dom === '*' && mon === '*' && dow === '*') {
    if (m === '*') return { ...p, repeat: 'minutes', every: 1 }
    if (/^\*\/\d+$/.test(m)) return { ...p, repeat: 'minutes', every: Number(m.slice(2)) }
    if (isNum(m)) return { ...p, repeat: 'hours', every: 1, minute: Number(m) }
  }
  if (isNum(m) && /^\*\/\d+$/.test(h) && dom === '*' && mon === '*' && dow === '*') return { ...p, repeat: 'hours', every: Number(h.slice(2)), minute: Number(m) }
  if (isNum(m) && isNum(h) && mon === '*') {
    if (dom === '*' && dow === '*') return { ...p, repeat: 'daily', time }
    if (dom === '*' && /^[\d,]+$/.test(dow)) return { ...p, repeat: 'weekly', time, days: fieldValues(dow, 4) ?? [1] }
    if (isNum(dom) && dow === '*') return { ...p, repeat: 'monthly', time, dom: Number(dom) }
  }
  return { ...p, repeat: 'custom' }
}
