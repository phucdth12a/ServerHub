import type { WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { promises as fsp, watch, type FSWatcher } from 'node:fs'
import { join, posix, sep } from 'node:path'
import type { SessionState, SyncStatus } from '../shared/types'
import * as ssh from './ssh'
import { store } from './store'

/**
 * One-way folder sync: files saved in a local folder are uploaded to a server folder as they change.
 * Deleting a local file leaves the server copy alone (safer: nothing on the server is ever removed).
 */
interface Job extends SyncStatus {
  watcher: FSWatcher
  owner: WebContents
  pending: Set<string>
  /** Failed because the connection dropped: sent again once it is back. */
  failed: Set<string>
  timer?: ReturnType<typeof setTimeout>
  busy: boolean
  madeDirs: Set<string>
}

const jobs = new Map<string, Job>()

function publicStatus(j: Job): SyncStatus {
  return { id: j.id, sessionId: j.sessionId, localDir: j.localDir, remoteDir: j.remoteDir, ignore: j.ignore, running: j.running, uploaded: j.uploaded, lastFile: j.lastFile, lastAt: j.lastAt, error: j.error }
}

function push(j: Job): void {
  if (!j.owner.isDestroyed()) j.owner.send('sync:event', publicStatus(j))
}

export function syncStatus(sessionId: string): SyncStatus[] {
  return [...jobs.values()].filter((j) => j.sessionId === sessionId).map(publicStatus)
}

export function activeSyncs(sessionId?: string): number {
  return [...jobs.values()].filter((j) => j.running && (!sessionId || j.sessionId === sessionId)).length
}

function skip(rel: string, ignore: string[]): boolean {
  return rel.split('/').some((seg) => seg === '.DS_Store' || ssh.ignored(seg, ignore))
}

async function ensureDir(j: Job, dir: string): Promise<void> {
  if (j.madeDirs.has(dir)) return
  const r = await ssh.exec(j.sessionId, `mkdir -p -- ${ssh.q(dir)}`)
  if (r.code !== 0) throw new Error(r.stderr.trim() || `mkdir failed (${r.code})`)
  j.madeDirs.add(dir)
}

async function flush(j: Job): Promise<void> {
  if (j.busy || !j.running) return
  j.busy = true
  try {
    while (j.pending.size && j.running) {
      const batch = [...j.pending]
      j.pending.clear()
      for (const rel of batch) {
        if (!j.running) return
        const abs = join(j.localDir, ...rel.split('/'))
        const st = await fsp.stat(abs).catch(() => null)
        if (!st || (!st.isFile() && !st.isDirectory())) continue
        const remote = posix.join(j.remoteDir, rel)
        try {
          if (st.isDirectory()) await ensureDir(j, remote)
          else {
            await ensureDir(j, posix.dirname(remote))
            await ssh.pushFile(j.sessionId, abs, remote)
            j.uploaded++
            j.lastFile = rel
            j.lastAt = Date.now()
          }
          j.error = undefined
        } catch (e) {
          const msg = (e as Error).message
          if (/Connection lost|not connected/i.test(msg)) j.failed.add(rel)
          j.error = `${rel}: ${msg}`
        }
        push(j)
      }
    }
  } finally {
    j.busy = false
    // Changes that arrived while uploading.
    if (j.pending.size && j.running) schedule(j)
  }
}

function schedule(j: Job): void {
  clearTimeout(j.timer)
  // Wait for the editor to finish writing (and for a burst of saves to settle).
  j.timer = setTimeout(() => void flush(j), 400)
}

/**
 * Start syncing localDir → remoteDir. With `initial`, first upload what is newer locally (returns the
 * transfer id of that upload, reported like any upload).
 */
export async function startSync(
  sessionId: string,
  localDir: string,
  remoteDir: string,
  ignore: string[],
  owner: WebContents,
  initial: boolean
): Promise<{ status: SyncStatus; transferId?: string }> {
  if (!(await fsp.stat(localDir).catch(() => null))?.isDirectory()) throw new Error('Choose an existing folder on this computer')
  if (!remoteDir.startsWith('/')) throw new Error('The server folder must be an absolute path')
  if ([...jobs.values()].some((j) => j.sessionId === sessionId && j.localDir === localDir && j.running)) throw new Error('This folder is already being synced')
  const id = randomUUID()
  const clean = ignore.map((x) => x.trim()).filter(Boolean)
  const watcher = watch(localDir, { recursive: true }, (_ev, name) => {
    if (!name) return
    const rel = name.toString().split(sep).join('/')
    if (skip(rel, clean)) return
    j.pending.add(rel)
    schedule(j)
  })
  const j: Job = {
    id,
    sessionId,
    localDir,
    remoteDir,
    ignore: clean,
    running: true,
    uploaded: 0,
    watcher,
    owner,
    pending: new Set(),
    failed: new Set(),
    busy: false,
    madeDirs: new Set()
  }
  watcher.on('error', (e) => {
    j.error = e.message
    stopSync(id, false)
  })
  jobs.set(id, j)
  ssh.logActivity(sessionId, 'sync start', `${localDir} → ${remoteDir}`)
  // Started again by itself the next time this server connects, until stopped by hand.
  store.rememberSync({ serverId: ssh.sessionServerId(sessionId), localDir, remoteDir, ignore: clean })
  let transferId: string | undefined
  if (initial) {
    transferId = randomUUID()
    const top = (await fsp.readdir(localDir)).filter((n) => !skip(n, clean)).map((n) => join(localDir, n))
    await ensureDir(j, remoteDir)
    void ssh.upload(sessionId, top, remoteDir, transferId, 'newer', clean)
  }
  push(j)
  return { status: publicStatus(j), transferId }
}

/** `forget`: stopped by hand, so it is not started again at the next connection. */
export function stopSync(id: string, forget = true): void {
  const j = jobs.get(id)
  if (!j) return
  if (forget) {
    try {
      store.forgetSync(ssh.sessionServerId(j.sessionId), j.localDir)
    } catch {
      /* session already gone */
    }
  }
  j.running = false
  clearTimeout(j.timer)
  j.watcher.close()
  jobs.delete(id)
  push(j)
  ssh.logActivity(j.sessionId, 'sync stop', `${j.localDir} (${j.uploaded} file(s) uploaded)`)
}

ssh.sessionEvents.on('ended', (sessionId: string) => {
  for (const j of [...jobs.values()]) if (j.sessionId === sessionId) stopSync(j.id, false)
})
// Back online: send what failed while the connection was down.
ssh.sessionEvents.on('state', (st: SessionState) => {
  if (st.state !== 'connected') return
  for (const j of jobs.values()) {
    if (j.sessionId !== st.sessionId || !j.failed.size) continue
    for (const rel of j.failed) j.pending.add(rel)
    j.failed.clear()
    schedule(j)
  }
})

/** Start the remembered syncs of the server this session belongs to (catching up on files changed meanwhile). */
export async function resumeSyncs(sessionId: string, owner: WebContents): Promise<void> {
  const serverId = ssh.sessionServerId(sessionId)
  for (const s of store.savedSyncs(serverId)) {
    if ([...jobs.values()].some((j) => j.sessionId === sessionId && j.localDir === s.localDir)) continue
    try {
      await startSync(sessionId, s.localDir, s.remoteDir, s.ignore, owner, true)
    } catch (e) {
      // Folder gone or moved: keep it remembered, say why it did not start.
      ssh.logActivity(sessionId, 'sync start', `${s.localDir}: ${(e as Error).message}`, false)
    }
  }
}
