import { BrowserWindow, dialog, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Terminal session logs being written. The page only ever gets an id, never a path to write to. */
const logs = new Map<string, { out: WriteStream }>()

/** Ask where to save, open the file for appending. Null when the dialog is cancelled. */
export async function startLog(sender: WebContents, suggestedName: string, header: string): Promise<{ id: string; path: string } | null> {
  const win = BrowserWindow.fromWebContents(sender)
  const name = suggestedName.replace(/[^\w.-]+/g, '_') || 'terminal.log'
  const opts = { defaultPath: join(homedir(), name), filters: [{ name: 'Log', extensions: ['log', 'txt'] }] }
  const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
  if (res.canceled || !res.filePath) return null
  const out = createWriteStream(res.filePath, { flags: 'a', mode: 0o600 })
  await new Promise<void>((resolve, reject) => {
    out.once('open', () => resolve())
    out.once('error', reject)
  })
  const id = randomUUID()
  logs.set(id, { out })
  out.on('error', () => logs.delete(id))
  out.write(header)
  // The window went away: close its files.
  sender.once('destroyed', () => stopLog(id))
  return { id, path: res.filePath }
}

export function writeLog(id: string, text: string): void {
  logs.get(id)?.out.write(text)
}

export function stopLog(id: string, footer?: string): void {
  const l = logs.get(id)
  if (!l) return
  logs.delete(id)
  if (footer) l.out.write(footer)
  l.out.end()
}

export function stopAllLogs(): void {
  for (const id of [...logs.keys()]) stopLog(id)
}
