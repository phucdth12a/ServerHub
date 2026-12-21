import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { shell, type WebContents } from 'electron'
import * as ssh from './ssh'

/**
 * "Open in editor": download a server file to a private temp folder, open it in a desktop editor and
 * upload it back every time it is saved, until the watch is stopped or the session closes.
 */
interface Watch {
  id: string
  sessionId: string
  remotePath: string
  localPath: string
  dir: string
  watcher: FSWatcher
  owner: WebContents
  lastHash: string
  timer?: ReturnType<typeof setTimeout>
  uploading: boolean
  again: boolean
}

const watches = new Map<string, Watch>()

const hash = (b: Buffer): string => createHash('sha1').update(b).digest('hex')

function emit(w: Watch, status: 'watching' | 'uploading' | 'uploaded' | 'error' | 'stopped', error?: string): void {
  if (!w.owner.isDestroyed()) w.owner.send('edit:event', { id: w.id, sessionId: w.sessionId, remotePath: w.remotePath, status, error, at: Date.now() })
}

async function sync(w: Watch): Promise<void> {
  if (w.uploading) {
    w.again = true
    return
  }
  let buf: Buffer
  try {
    buf = await readFile(w.localPath)
  } catch {
    return // the editor is in the middle of replacing the file; the next event brings it back
  }
  const h = hash(buf)
  if (h === w.lastHash) return
  w.uploading = true
  emit(w, 'uploading')
  try {
    await ssh.pushFile(w.sessionId, w.localPath, w.remotePath)
    w.lastHash = h
    ssh.logActivity(w.sessionId, 'edit (external editor)', w.remotePath, true)
    emit(w, 'uploaded')
  } catch (e) {
    emit(w, 'error', (e as Error).message)
  } finally {
    w.uploading = false
    if (w.again) {
      w.again = false
      void sync(w)
    }
  }
}

function openWith(localPath: string, app: 'default' | 'vscode'): Promise<void> {
  if (app === 'vscode') {
    return new Promise((resolve, reject) => {
      const child =
        process.platform === 'darwin'
          ? spawn('open', ['-a', 'Visual Studio Code', localPath])
          : spawn('code', [localPath], { shell: true, windowsHide: true })
      child.on('error', () => reject(new Error('VS Code was not found. Install it (and its "code" command), or use the default app.')))
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('VS Code was not found. Install it (and its "code" command), or use the default app.'))))
    })
  }
  return shell.openPath(localPath).then((err) => {
    if (!err) return
    // No app registered for this kind of file (.env, files without an extension…): use a text editor.
    if (process.platform === 'darwin') {
      return new Promise<void>((resolve, reject) => {
        const c = spawn('open', ['-t', localPath])
        c.on('error', reject)
        c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err))))
      })
    }
    if (process.platform === 'win32') {
      spawn('notepad.exe', [localPath], { detached: true }).unref()
      return
    }
    throw new Error(err)
  })
}

export async function openExternal(sessionId: string, remotePath: string, app: 'default' | 'vscode', owner: WebContents): Promise<string> {
  const existing = [...watches.values()].find((w) => w.sessionId === sessionId && w.remotePath === remotePath)
  if (existing) {
    await openWith(existing.localPath, app)
    return existing.id
  }
  const id = randomUUID()
  const dir = join(tmpdir(), 'serverhub-edit', id)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const localPath = join(dir, basename(remotePath) || 'file')
  await ssh.fetchFile(sessionId, remotePath, localPath)
  const lastHash = hash(await readFile(localPath))
  // Watch the folder, not the file: many editors save by writing a new file and renaming it over.
  const watcher = watch(dir, (_ev, name) => {
    if (name && name !== basename(localPath)) return
    const w = watches.get(id)
    if (!w) return
    clearTimeout(w.timer)
    w.timer = setTimeout(() => void sync(w), 400)
  })
  const w: Watch = { id, sessionId, remotePath, localPath, dir, watcher, owner, lastHash, uploading: false, again: false }
  watches.set(id, w)
  await openWith(localPath, app)
  emit(w, 'watching')
  return id
}

export function stopWatch(id: string): void {
  const w = watches.get(id)
  if (!w) return
  watches.delete(id)
  clearTimeout(w.timer)
  w.watcher.close()
  emit(w, 'stopped')
  // Give a pending save a moment, then remove the temp copy.
  setTimeout(() => void rm(w.dir, { recursive: true, force: true }), 2000)
}

/** Files open in an external editor (of one session, or all). */
export function activeWatches(sessionId?: string): number {
  return [...watches.values()].filter((w) => !sessionId || w.sessionId === sessionId).length
}

export function stopAllWatches(): void {
  for (const id of [...watches.keys()]) stopWatch(id)
}

ssh.sessionEvents.on('ended', (sessionId: string) => {
  for (const w of [...watches.values()]) if (w.sessionId === sessionId) stopWatch(w.id)
})
