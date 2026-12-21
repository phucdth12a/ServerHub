import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MetricPoint, QuickStats } from '../shared/types'

/** History kept per server: two days of one-minute samples. */
const KEEP_MS = 48 * 3600_000
const points = new Map<string, MetricPoint[]>()
const dirty = new Set<string>()

function file(serverId: string): string {
  const dir = join(app.getPath('userData'), 'metrics')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return join(dir, `${serverId.replace(/[^\w-]/g, '_')}.json`)
}

function series(serverId: string): MetricPoint[] {
  let pts = points.get(serverId)
  if (!pts) {
    try {
      pts = JSON.parse(readFileSync(file(serverId), 'utf8')) as MetricPoint[]
    } catch {
      pts = []
    }
    points.set(serverId, pts)
  }
  return pts
}

export function record(serverId: string, s: QuickStats): void {
  const pts = series(serverId)
  const fullest = s.disks.reduce((m, d) => (d.size ? Math.max(m, (d.used / d.size) * 100) : m), 0)
  const load = parseFloat(s.load)
  pts.push({
    t: Date.now(),
    cpu: s.cpu === null ? null : Math.round(s.cpu * 10) / 10,
    mem: s.memTotal ? Math.round((s.memUsed / s.memTotal) * 1000) / 10 : null,
    disk: s.disks.length ? Math.round(fullest * 10) / 10 : null,
    load: Number.isFinite(load) ? load : null
  })
  const cut = Date.now() - KEEP_MS
  while (pts.length && pts[0].t < cut) pts.shift()
  dirty.add(serverId)
}

export function history(serverId: string, sinceMs: number): MetricPoint[] {
  const from = Date.now() - sinceMs
  return series(serverId).filter((p) => p.t >= from)
}

/** Write changed histories to disk (every few minutes and on quit). */
export function flush(): void {
  for (const id of dirty) {
    try {
      writeFileSync(file(id), JSON.stringify(points.get(id) ?? []))
    } catch {
      /* best effort */
    }
  }
  dirty.clear()
}

let timer: ReturnType<typeof setInterval> | undefined
export function startMetrics(): void {
  timer ??= setInterval(flush, 5 * 60_000)
}
