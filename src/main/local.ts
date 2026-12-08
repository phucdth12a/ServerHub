import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import type { LocalEntry, LocalListing } from '../shared/types'

/** Read a local folder for the Files tab's local pane. */
export async function list(dir?: string): Promise<LocalListing> {
  const abs = resolve(dir?.trim() || homedir())
  const st = await fsp.stat(abs)
  if (!st.isDirectory()) throw new Error(`${abs}: not a folder`)
  const dirents = await fsp.readdir(abs, { withFileTypes: true })
  const entries = (
    await Promise.all(
      dirents.map(async (d): Promise<LocalEntry | null> => {
        if (d.name === '.DS_Store' || d.name === 'desktop.ini') return null
        const p = join(abs, d.name)
        try {
          // stat follows symlinks, so linked folders open like folders.
          const s = await fsp.stat(p)
          const type: LocalEntry['type'] = s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other'
          return { name: d.name, path: p, type: d.isSymbolicLink() && type === 'other' ? 'link' : type, size: s.size, mtime: s.mtimeMs }
        } catch {
          return { name: d.name, path: p, type: d.isSymbolicLink() ? 'link' : 'other', size: 0, mtime: 0 }
        }
      })
    )
  ).filter((e): e is LocalEntry => !!e)
  entries.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
  const parent = dirname(abs)
  return { path: abs, parent: parent === abs ? null : parent, sep: sep as '/' | '\\', entries }
}

export async function mkdir(dir: string, name: string): Promise<string> {
  if (!name || /[\\/]/.test(name)) throw new Error('Invalid folder name')
  const p = join(dir, name)
  await fsp.mkdir(p)
  return p
}
