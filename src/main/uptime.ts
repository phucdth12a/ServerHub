import { BrowserWindow, net } from 'electron'
import type { SiteCheck, SiteStatus } from '../shared/types'
import { tr } from './lang'
import { notify } from './monitor'
import { store } from './store'

const state = new Map<string, SiteStatus & { fails: number; running?: boolean }>()
/** Failures in a row before a site counts as down (one blip is not an outage). */
const DOWN_AFTER = 2

function push(st: SiteStatus): void {
  for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('uptime:status', st)
}

function publicState(id: string): SiteStatus | undefined {
  const s = state.get(id)
  if (!s) return undefined
  const { fails: _f, running: _r, ...rest } = s
  return rest
}

export function siteStatus(): Record<string, SiteStatus> {
  const out: Record<string, SiteStatus> = {}
  for (const id of state.keys()) out[id] = publicState(id)!
  return out
}

async function probe(site: SiteCheck): Promise<{ ok: boolean; ms: number; code?: number; error?: string }> {
  const t0 = Date.now()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 20000)
  try {
    const res = await net.fetch(site.url, { redirect: 'follow', signal: ctrl.signal, headers: { 'user-agent': 'ServerHub uptime check' }, cache: 'no-store' })
    const ms = Date.now() - t0
    if (!res.ok) return { ok: false, ms, code: res.status, error: `HTTP ${res.status}` }
    if (site.keyword) {
      const text = await res.text()
      if (!text.includes(site.keyword)) return { ok: false, ms, code: res.status, error: `"${site.keyword}" not found on the page` }
    } else await res.body?.cancel()
    return { ok: true, ms, code: res.status }
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } }
    return { ok: false, ms: Date.now() - t0, error: err.name === 'AbortError' ? 'No answer within 20 s' : err.message }
  } finally {
    clearTimeout(timer)
  }
}

export async function checkSite(site: SiteCheck): Promise<SiteStatus> {
  const now = Date.now()
  const prev = state.get(site.id) ?? { id: site.id, status: 'unknown' as const, since: now, lastCheck: 0, history: [], fails: 0 }
  if (prev.running) return publicState(site.id) ?? prev
  prev.running = true
  state.set(site.id, prev)
  try {
    const r = await probe(site)
    const fails = r.ok ? 0 : prev.fails + 1
    const status: SiteStatus['status'] = r.ok ? 'up' : fails >= DOWN_AFTER ? 'down' : prev.status
    if (status !== prev.status && prev.status !== 'unknown') {
      if (status === 'down') notify(tr(`Website down: ${site.name}`, `Website lỗi: ${site.name}`), `${site.url}\n${r.error ?? ''}`)
      else if (status === 'up' && prev.status === 'down')
        notify(tr(`Website back up: ${site.name}`, `Website hoạt động lại: ${site.name}`), tr(`${site.url} (down for ${Math.round((now - prev.since) / 60000)} min)`, `${site.url} (đã lỗi ${Math.round((now - prev.since) / 60000)} phút)`), undefined, 'recovered')
    } else if (status === 'down' && prev.status === 'unknown') notify(tr(`Website down: ${site.name}`, `Website lỗi: ${site.name}`), `${site.url}\n${r.error ?? ''}`)
    const next = {
      id: site.id,
      status,
      since: status === prev.status ? prev.since : now,
      lastCheck: now,
      ms: r.ms,
      code: r.code,
      error: r.error,
      history: [...prev.history, { t: now, ok: r.ok, ms: r.ms }].slice(-120),
      fails
    }
    state.set(site.id, next)
    push(publicState(site.id)!)
    return publicState(site.id)!
  } finally {
    const cur = state.get(site.id)
    if (cur) cur.running = false
  }
}

let timer: ReturnType<typeof setInterval> | undefined
export function startUptime(): void {
  timer ??= setInterval(() => {
    const sites = store.settings().sites
    const ids = new Set(sites.map((s) => s.id))
    for (const id of state.keys()) if (!ids.has(id)) state.delete(id)
    for (const site of sites) {
      if (!site.enabled) continue
      const last = state.get(site.id)?.lastCheck ?? 0
      if (Date.now() - last >= Math.max(30, site.intervalSec) * 1000) checkSite(site).catch(() => undefined)
    }
  }, 10_000)
}
