import { BrowserWindow } from 'electron'
import type { ServerHealth } from '../shared/types'
import { tr } from './lang'
import { store } from './store'

/**
 * Problems shown as a red dot on the server in the sidebar, so they are seen without opening it.
 * Live ones (disk, PM2) come from the monitor; backup failures are read from the run log.
 */
const live = new Map<string, Map<string, string>>()

export function setIssue(serverId: string, key: string, text: string | null): void {
  const m = live.get(serverId) ?? new Map<string, string>()
  if ((m.get(key) ?? null) === text) return
  if (text === null) m.delete(key)
  else m.set(key, text)
  if (m.size) live.set(serverId, m)
  else live.delete(serverId)
  changed()
}

/** Forget the live problems of a server that is no longer watched (disconnected). */
export function keepLive(serverIds: Set<string>): void {
  let any = false
  for (const id of [...live.keys()]) if (!serverIds.has(id)) any = live.delete(id) || any
  if (any) changed()
}

export function health(): ServerHealth {
  const out: ServerHealth = {}
  const add = (serverId: string, text: string): void => {
    ;(out[serverId] ??= []).push(text)
  }
  for (const [serverId, m] of live) for (const text of m.values()) add(serverId, text)
  // The latest run of each backup job that still exists.
  const runs = store.backupRuns()
  for (const s of store.list()) {
    for (const b of s.backups ?? []) {
      const last = runs.find((r) => r.serverId === s.id && r.profileId === b.id)
      if (last && !last.ok) add(s.id, tr(`Backup failed: ${b.name}`, `Backup lỗi: ${b.name}`))
    }
  }
  return out
}

let pending: ReturnType<typeof setTimeout> | undefined
/** Tell the windows; several changes in a row are sent once. */
export function changed(): void {
  clearTimeout(pending)
  pending = setTimeout(() => {
    const h = health()
    for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('health', h)
  }, 200)
}
