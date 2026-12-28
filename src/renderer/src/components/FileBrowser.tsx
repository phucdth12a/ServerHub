import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ConflictPolicy, ExecResult, LocalListing, SyncStatus, Pm2Process, RemoteEntry, Snippet } from '@shared/types'
import { api, errMsg, fmtBytes, fmtDate, joinPath, parentPath, RISKY_COMMAND, stripAnsi } from '../lib'
import { Modal, ServerScope, Spinner, useUi, type MenuItem } from '../ui'
import { useT } from '../i18n'
import { LOCAL_DRAG, LocalPane, REMOTE_DRAG } from './LocalPane'
import { HeaderCheck, RowCheck, useListNav, usePaneSelection } from './paneSelection'
import { fmtKey, isTyping, matches } from '../keys'
import { applyProgress, newTransfer, TransferList, type Transfer } from './Transfers'
import { commandVars, useCommandVars } from './CommandVars'
import { DiffView, EnvEditorModal, FindModal, IMAGE_RE, ImagePreviewModal, isEnvFile, PermissionsModal, UploadConflictModal } from './FileTools'
import { SyncBar, SyncModal } from './SyncModal'
import { PathBar, posixCrumbs } from './PathBar'
import { Icon } from '../icons'
import { HistoryInput, recentKey, useRecent } from './HistoryInput'

const TEXT_LIMIT = 5 * 1024 * 1024
const SPLIT_KEY = 'serverhub.localPane'
/** Last server folder per server, with the default path it was saved against. */
export const remotePathKey = (serverId: string): string => `serverhub.remotePath.${serverId}`
/** Bookmarked server folders, per server. */
const bookmarksKey = (serverId: string): string => `serverhub.bookmarks.${serverId}`
function readBookmarks(serverId: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(bookmarksKey(serverId)) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

const baseName = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p
const ARCHIVE_RE = /\.(tar|tar\.(gz|bz2|xz|zst)|tgz|tbz2?|txz|zip|gz)$/i

function stamp(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

export function FileBrowser(props: {
  sid: string
  serverId: string
  startPath: string
  onOpenLog: (path: string, isDir?: boolean) => void
  onOpenTerminal: (cwd: string) => void
}): React.JSX.Element {
  const t = useT()
  const { sid } = props
  const { toast, ask, menu } = useUi()
  const [path, setPath] = useState(props.startPath)
  const [entries, setEntries] = useState<RemoteEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [showHidden, setShowHidden] = useState(true)
  const [editing, setEditing] = useState<{ path: string; content: string; original: string; line?: number } | null>(null)
  const [transfers, setTransfers] = useState<Record<string, Transfer>>({})
  const [afterUpload, setAfterUpload] = useState<string | null>(null)
  const [runOpen, setRunOpen] = useState(false)
  /** Run command opened with a command filled in (pm2 on an ecosystem file…); `auto` runs it at once. */
  const [runPreset, setRunPreset] = useState<{ command: string; cwd: string; auto: boolean } | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [showLocal, setShowLocal] = useState(() => localStorage.getItem(SPLIT_KEY) !== '0')
  const [localRefresh, setLocalRefresh] = useState(0)
  const localListing = useRef<LocalListing | null>(null)
  const lastClicked = useRef<string | null>(null)
  /** Items the permissions dialog is open for. */
  const [permsFor, setPermsFor] = useState<RemoteEntry[] | null>(null)
  const paneRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const editPath = useRef<(() => void) | null>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [sizes, setSizes] = useState<{ dir: string; map: Record<string, number> } | null>(null)
  const [sizing, setSizing] = useState(false)
  const [envEditing, setEnvEditing] = useState<{ path: string; content: string } | null>(null)
  const [preview, setPreview] = useState<RemoteEntry | null>(null)
  const [bookmarks, setBookmarks] = useState<string[]>(() => readBookmarks(props.serverId))
  const [bmOpen, setBmOpen] = useState(false)
  const [syncOpen, setSyncOpen] = useState(false)
  const [syncs, setSyncs] = useState<SyncStatus[]>([])
  const [conflict, setConflict] = useState<{ items: RemoteEntry[]; dir: string; resolve: (p: ConflictPolicy | null) => void } | null>(null)

  const load = useCallback(
    async (p: string, select?: string): Promise<boolean> => {
      setLoading(true)
      try {
        const res = await api.sftp.list(sid, p)
        setPath(res.path)
        setEntries(res.entries)
        setSelected(new Set(select ? [select] : []))
        setError('')
        localStorage.setItem(remotePathKey(props.serverId), JSON.stringify({ path: res.path, base: props.startPath }))
        return true
      } catch (e) {
        setError(errMsg(e))
        return false
      } finally {
        setLoading(false)
      }
    },
    [sid, path, props.serverId, props.startPath]
  )

  useEffect(() => {
    // Reopen this server's last folder. If the default path was changed in the server settings
    // since then, or the folder is gone, start from the default path.
    let saved: string | null = null
    try {
      const v = JSON.parse(localStorage.getItem(remotePathKey(props.serverId)) ?? 'null') as { path?: string; base?: string } | null
      if (v?.path && v.base === props.startPath) saved = v.path
    } catch {
      /* ignore */
    }
    if (saved) load(saved).then((ok) => !ok && load(props.startPath))
    else load(props.startPath)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid])

  // Transfer progress events (only those started from this browser are in state).
  const pathRef = useRef(path)
  pathRef.current = path
  useEffect(
    () =>
      api.sftp.onProgress((p) => {
        setTransfers((all) => {
          const tt = all[p.transferId]
          if (!tt) return all
          const next = { ...all, [p.transferId]: applyProgress(tt, p) }
          if (p.done) {
            if (p.cancelled) toast(t('Transfer cancelled'), 'info')
            else if (p.error) toast(t('Transfer failed: {error}', { error: p.error }), 'error')
            if (tt.kind === 'up' && tt.dir === pathRef.current) load(pathRef.current)
            if (tt.kind === 'down' && tt.dir) setLocalRefresh((n) => n + 1)
            if (p.error) {
              // keep failed/cancelled transfers (and their log) on screen until closed
            } else if (tt.kind === 'up') {
              toast(t("Upload complete"), 'success')
              setAfterUpload(tt.dir ?? null)
            } else if (tt.dir) {
              toast(t('Downloaded to {path}', { path: tt.dir }), 'success')
            } else toast(t('Downloaded {file}', { file: p.file }), 'success')
            // Successful transfers clear themselves, unless their log is open.
            if (!p.error)
              setTimeout(() => setTransfers((x) => {
                if (!x[p.transferId] || x[p.transferId].showLog) return x
                const { [p.transferId]: _, ...rest } = x
                return rest
              }), 8000)
          }
          return next
        })
      }),
    [toast, load]
  )

  const visible = useMemo(() => {
    const q = filter.toLowerCase()
    return entries.filter((e) => (showHidden || !e.name.startsWith('.')) && (!q || e.name.toLowerCase().includes(q)))
  }, [entries, filter, showHidden])

  const selectedEntries = entries.filter((e) => selected.has(e.path))
  const sel = usePaneSelection(visible.map((e) => e.path), selected, setSelected, () => load(path))
  const nav = useListNav(
    visible.map((e) => e.path),
    visible.map((e) => e.name),
    setSelected,
    lastClicked,
    paneRef
  )

  const onRowClick = (e: React.MouseEvent, entry: RemoteEntry): void => {
    const next = new Set(e.metaKey || e.ctrlKey ? selected : [])
    if (e.shiftKey && lastClicked.current) {
      const a = visible.findIndex((x) => x.path === lastClicked.current)
      const b = visible.findIndex((x) => x.path === entry.path)
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) next.add(visible[i].path)
    } else if (next.has(entry.path) && (e.metaKey || e.ctrlKey)) next.delete(entry.path)
    else next.add(entry.path)
    lastClicked.current = entry.path
    setSelected(next)
  }

  // Folder syncs of this session.
  useEffect(() => {
    api.sync.status(sid).then(setSyncs)
    return api.sync.onEvent((st) => {
      if (st.sessionId !== sid) return
      setSyncs((cur) => (st.running ? [...cur.filter((x) => x.id !== st.id), st] : cur.filter((x) => x.id !== st.id)))
    })
  }, [sid])

  // Saves from an external editor are uploaded in the background: report them.
  useEffect(
    () =>
      api.edit.onEvent((ev) => {
        if (ev.sessionId !== sid) return
        if (ev.status === 'uploaded') {
          toast(t('Uploaded {file}', { file: baseName(ev.remotePath) }), 'success')
          if (parentPath(ev.remotePath) === pathRef.current) load(pathRef.current)
        } else if (ev.status === 'error') toast(t('Upload of {file} failed: {error}', { file: baseName(ev.remotePath), error: ev.error ?? '' }), 'error')
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sid, toast]
  )

  const openExternal = async (entry: RemoteEntry): Promise<void> => {
    try {
      await api.edit.open(sid, entry.path)
      toast(t('Opened {file}. Every save is uploaded to the server while ServerHub is open.', { file: entry.name }), 'info')
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const folderSizes = async (): Promise<void> => {
    setSizing(true)
    try {
      setSizes({ dir: path, map: await api.sftp.dirSizes(sid, path) })
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setSizing(false)
    }
  }

  const compress = async (list: RemoteEntry[] = selectedEntries): Promise<void> => {
    if (!list.length) return
    const base = list.length === 1 ? list[0].name : baseName(path) || 'archive'
    const name = await ask({
      title: t('Compress'),
      message: t('Creates the archive in this folder. End the name with .zip for a zip file.'),
      input: `${base}-${stamp()}.tar.gz`,
      confirmText: t('Compress')
    })
    if (typeof name !== 'string' || !name.trim()) return
    if (entries.some((e) => e.name === name.trim())) return toast(t('A file with that name already exists'), 'error')
    toast(t('Compressing…'), 'info')
    try {
      await api.sftp.archive(sid, path, list.map((e) => e.name), name.trim(), /\.zip$/i.test(name) ? 'zip' : 'tar.gz')
      toast(t('Created {file}', { file: name.trim() }), 'success')
      load(path, joinPath(path, name.trim()))
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const extract = async (entry: RemoteEntry): Promise<void> => {
    const dest = await ask({ title: t('Extract {name}', { name: entry.name }), message: t('Into folder (created if needed):'), input: path, confirmText: t('Extract') })
    if (typeof dest !== 'string' || !dest.trim()) return
    toast(t('Extracting…'), 'info')
    try {
      await api.sftp.extract(sid, entry.path, dest.trim())
      toast(t('Extracted into {path}', { path: dest.trim() }), 'success')
      load(path)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const retryTransfer = async (id: string): Promise<void> => {
    const old = transfers[id]
    try {
      const nid = await api.sftp.retryFailed(id)
      setTransfers((x) => {
        const { [id]: _, ...rest } = x
        return { ...rest, [nid]: newTransfer(nid, old?.kind ?? 'up', { dir: old?.dir }) }
      })
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const open = async (entry: RemoteEntry): Promise<void> => {
    if (entry.type === 'dir') return void (await load(entry.path))
    if (IMAGE_RE.test(entry.name)) return setPreview(entry)
    // Logs and big files go to the Logs tab (tail/search) instead of the editor.
    if (/\.log(\.\d+)?$/i.test(entry.name) || entry.size > TEXT_LIMIT) return props.onOpenLog(entry.path)
    try {
      const content = await api.sftp.read(sid, entry.path)
      if (isEnvFile(entry.name)) return setEnvEditing({ path: entry.path, content })
      setEditing({ path: entry.path, content, original: content })
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  /** Open a file from "search inside files", at the matching line. */
  const openAt = async (p: string, line: number): Promise<void> => {
    try {
      const content = await api.sftp.read(sid, p)
      setEditing({ path: p, content, original: content, line })
    } catch (e) {
      // Too big for the editor: the Logs tab can page through it.
      if (/too large/i.test(errMsg(e))) props.onOpenLog(p)
      else toast(errMsg(e), 'error')
    }
  }

  const startUpload = async (localPaths: string[]): Promise<void> => {
    if (!localPaths.length) return
    const dir = path
    const names = new Set(localPaths.map(baseName))
    const clash = entries.filter((e) => names.has(e.name))
    let policy: ConflictPolicy = 'overwrite'
    if (clash.length) {
      const choice = await new Promise<ConflictPolicy | null>((resolve) => setConflict({ items: clash, dir, resolve }))
      setConflict(null)
      if (!choice) return
      policy = choice
    }
    try {
      const id = await api.sftp.upload(sid, localPaths, dir, policy)
      setTransfers((tt) => ({ ...tt, [id]: newTransfer(id, 'up', { dir }) }))
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const download = async (list: RemoteEntry[] = selectedEntries): Promise<void> => {
    for (const e of list.filter((x) => x.type !== 'dir')) {
      try {
        const id = await api.sftp.download(sid, e.path)
        if (id) setTransfers((tt) => ({ ...tt, [id]: newTransfer(id, 'down', { file: e.name, total: e.size }) }))
      } catch (err) {
        toast(errMsg(err), 'error')
      }
    }
    if (list.some((x) => x.type === 'dir')) toast(t("Folders cannot be downloaded directly, compress them first (Run command → tar)."), 'info')
  }

  /** Download into the local pane's folder (folders included, recursively). */
  const downloadTo = async (remotePaths: string[], localDir: string, localNames: Set<string>): Promise<void> => {
    if (!remotePaths.length) return
    const clash = remotePaths.map(baseName).filter((n) => localNames.has(n))
    if (clash.length) {
      const ok = await ask({
        title: t('Overwrite on this computer?'),
        message: t('{what} already exists in {path}. Download and overwrite?', { what: clash.length > 3 ? t('{n} items', { n: clash.length }) : clash.join(', '), path: localDir }),
        confirmText: t('Overwrite'),
        danger: true
      })
      if (!ok) return
    }
    try {
      const id = await api.sftp.downloadTo(sid, remotePaths, localDir)
      setTransfers((tt) => ({ ...tt, [id]: newTransfer(id, 'down', { dir: localDir }) }))
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const toggleLocal = (): void => {
    setShowLocal((v) => {
      localStorage.setItem(SPLIT_KEY, v ? '0' : '1')
      return !v
    })
  }

  const newFolder = async (): Promise<void> => {
    const name = await ask({ title: t("New folder"), input: '', placeholder: 'folder-name', confirmText: t("Create") })
    if (typeof name !== 'string' || !name.trim()) return
    try {
      await api.sftp.mkdir(sid, joinPath(path, name.trim()))
      load(path)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const newFile = async (): Promise<void> => {
    const name = await ask({ title: t("New file"), input: '', placeholder: 'file.txt', confirmText: t("Create") })
    if (typeof name !== 'string' || !name.trim()) return
    const p = joinPath(path, name.trim())
    if (entries.some((e) => e.path === p)) return toast(t("A file with that name already exists"), 'error')
    try {
      await api.sftp.write(sid, p, '')
      await load(path)
      setEditing({ path: p, content: '', original: '' })
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const renameSel = async (e: RemoteEntry | undefined = selectedEntries[0]): Promise<void> => {
    if (!e) return
    const name = await ask({ title: t("Rename"), input: e.name, confirmText: t("Rename") })
    if (typeof name !== 'string' || !name.trim() || name === e.name) return
    try {
      await api.sftp.rename(sid, e.path, joinPath(path, name.trim()))
      load(path)
    } catch (err) {
      toast(errMsg(err), 'error')
    }
  }

  const deleteSel = async (list: RemoteEntry[] = selectedEntries): Promise<void> => {
    if (!list.length) return
    const names = list.map((e) => e.name)
    const ok = await ask({
      title: t("Delete"),
      message: t('Permanently delete {what}? Folders are deleted with everything inside. This cannot be undone.', { what: names.length > 3 ? t('{n} items', { n: names.length }) : names.join(', ') }),
      confirmText: t("Delete"),
      danger: true
    })
    if (!ok) return
    for (const e of list) {
      try {
        await api.sftp.remove(sid, e.path)
      } catch (err) {
        toast(`${e.name}: ${errMsg(err)}`, 'error')
      }
    }
    load(path)
  }

  const saveFile = async (): Promise<void> => {
    if (!editing) return
    try {
      await api.sftp.write(sid, editing.path, editing.content)
      setEditing({ ...editing, original: editing.content })
      toast(t("Saved"), 'success')
      load(path)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  /** Menu / ⌘D: into the local pane's folder when it is open (folders too), else ask where to save. */
  const downloadHere = (list: RemoteEntry[] = selectedEntries): void => {
    const l = localListing.current
    if (showLocal && l) void downloadTo(list.map((e) => e.path), l.path, new Set(l.entries.map((x) => x.name)))
    else void download(list)
  }

  const copyText = (text: string): void => {
    navigator.clipboard.writeText(text)
    toast(t('Copied'), 'success')
  }
  const isBookmarked = bookmarks.includes(path)
  const toggleBookmark = (dir = path): void => {
    const next = bookmarks.includes(dir) ? bookmarks.filter((b) => b !== dir) : [...bookmarks, dir].sort()
    localStorage.setItem(bookmarksKey(props.serverId), JSON.stringify(next))
    setBookmarks(next)
  }
  const pickUpload = async (folder: boolean): Promise<void> => startUpload(await api.local.pick(folder))
  const isMac = window.api.platform === 'darwin'
  const DELETE_KEY = isMac ? 'Mod+Backspace' : 'Delete'

  /** Right-click on a file or folder: acts on the selection if the row is in it, else on that row alone. */
  const rowMenu = (ev: React.MouseEvent, e: RemoteEntry): void => {
    const list = selected.has(e.path) ? selectedEntries : [e]
    if (!selected.has(e.path)) {
      setSelected(new Set([e.path]))
      lastClicked.current = e.path
    }
    const one = list.length === 1 ? list[0] : undefined
    const file = one?.type === 'file' ? one : undefined
    const dir = one?.type === 'dir' ? one : undefined
    const fileDir = file ? parentPath(file.path) : path
    const quoted = file ? shq(file.name) : ''
    const eco = file && ECOSYSTEM_RE.test(file.name)
    const script = file && !eco && SCRIPT_RE.test(file.name)
    const pm2Run = (command: string, auto = true) => () => setRunPreset({ command, cwd: fileDir, auto })
    menu(ev, [
      one && { label: dir ? t('Open') : t('Open / edit'), shortcut: fmtKey('Enter'), onClick: () => open(one) },
      file && { label: t('Open in editor'), shortcut: fmtKey('Mod+E'), onClick: () => openExternal(file) },
      file && { label: t('Open in Logs'), onClick: () => props.onOpenLog(file.path) },
      dir && { label: t('Search logs in folder'), onClick: () => props.onOpenLog(dir.path, true) },
      dir && { label: t('Terminal here'), onClick: () => props.onOpenTerminal(dir.path) },
      dir && { label: bookmarks.includes(dir.path) ? t('Remove bookmark') : t('Bookmark'), onClick: () => toggleBookmark(dir.path) },
      (eco || script) && '-',
      eco && { label: t('PM2: start the apps of this file'), onClick: pm2Run(`pm2 start ${quoted}`) },
      eco && { label: t('PM2: start with --env production'), onClick: pm2Run(`pm2 start ${quoted} --env production`) },
      eco && { label: t('PM2: reload the apps of this file'), onClick: pm2Run(`pm2 reload ${quoted} --update-env`) },
      eco && { label: t('PM2: other command…'), onClick: pm2Run(`pm2 restart ${quoted}`, false) },
      script && { label: t('Start with PM2…'), onClick: pm2Run(`pm2 start ${quoted} --name ${shq(file.name.replace(/\.[^.]+$/, ''))}`, false) },
      '-',
      { label: showLocal ? t('Download to local') : t('Download'), shortcut: fmtKey('Mod+D'), onClick: () => downloadHere(list) },
      { label: list.length > 1 ? t('Copy paths') : t('Copy path'), shortcut: fmtKey('Mod+Shift+C'), onClick: () => copyText(list.map((x) => x.path).join('\n')) },
      one && { label: t('Copy name'), onClick: () => copyText(one.name) },
      '-',
      one && { label: t('Rename…'), shortcut: fmtKey('F2'), onClick: () => renameSel(one) },
      { label: t('Permissions…'), shortcut: fmtKey('Mod+I'), onClick: () => setPermsFor(list) },
      { label: t('Compress…'), onClick: () => compress(list) },
      file && ARCHIVE_RE.test(file.name) && { label: t('Extract…'), onClick: () => extract(file) },
      '-',
      { label: list.length > 1 ? t('Delete {n} items…', { n: list.length }) : t('Delete…'), shortcut: fmtKey(DELETE_KEY), danger: true, onClick: () => deleteSel(list) }
    ])
  }

  /** Right-click on empty space: things to do in this folder. */
  const folderMenu = (ev: React.MouseEvent): void => {
    menu(ev, [
      { label: t('New folder…'), shortcut: fmtKey('Mod+Shift+N'), onClick: newFolder },
      { label: t('New file…'), shortcut: fmtKey('Mod+Alt+N'), onClick: newFile },
      { label: t('Upload files…'), shortcut: fmtKey('Mod+U'), onClick: () => pickUpload(false) },
      { label: t('Upload folder…'), shortcut: fmtKey('Mod+Shift+U'), onClick: () => pickUpload(true) },
      '-',
      { label: t('Refresh'), shortcut: fmtKey('Mod+R'), onClick: () => load(path) },
      { label: t('Find files…'), shortcut: fmtKey('Mod+Shift+F'), onClick: () => setFindOpen(true) },
      { label: t('Show folder sizes'), onClick: folderSizes },
      { label: t('Run command…'), onClick: () => setRunOpen(true) },
      { label: t('Terminal here'), onClick: () => props.onOpenTerminal(path) },
      '-',
      { label: t('Copy folder path'), onClick: () => copyText(path) },
      { label: isBookmarked ? t('Remove bookmark') : t('Bookmark this folder'), shortcut: fmtKey('Mod+B'), onClick: () => toggleBookmark() },
      { label: t('Sync a local folder here…'), onClick: () => setSyncOpen(true) },
      { label: showHidden ? t('Hide hidden files') : t('Show hidden files'), shortcut: fmtKey('Mod+Shift+Period'), onClick: () => setShowHidden((v) => !v) },
      { label: t('Select all'), shortcut: fmtKey('Mod+A'), onClick: () => setSelected(new Set(visible.map((x) => x.path))) }
    ] satisfies (MenuItem | false | undefined)[])
  }

  /** Keys in the server pane (when not typing in a field). */
  const onPaneKey = (e: React.KeyboardEvent): void => {
    sel.onKeyDown(e)
    if (e.defaultPrevented) return
    if (isTyping(e.target) || (e.target as HTMLElement).closest('.modal-backdrop')) return
    if (nav(e)) return
    const one = selectedEntries.length === 1 ? selectedEntries[0] : undefined
    const keys: [string, () => void][] = [
      ['Enter', () => one && open(one)],
      ['Mod+ArrowDown', () => one && open(one)],
      ['Backspace', () => load(parentPath(path))],
      ['Mod+ArrowUp', () => load(parentPath(path))],
      ['Alt+ArrowUp', () => load(parentPath(path))],
      [DELETE_KEY, () => deleteSel()],
      ['F2', () => renameSel()],
      ['Mod+Shift+N', newFolder],
      ['Mod+Alt+N', newFile],
      ['Mod+U', () => pickUpload(false)],
      ['Mod+Shift+U', () => pickUpload(true)],
      ['Mod+D', () => selectedEntries.length && downloadHere()],
      ['Mod+E', () => one?.type === 'file' && openExternal(one)],
      ['Mod+I', () => selectedEntries.length && setPermsFor(selectedEntries)],
      ['Mod+Shift+C', () => copyText(selectedEntries.length ? selectedEntries.map((x) => x.path).join('\n') : path)],
      ['Mod+F', () => (filterRef.current?.focus(), filterRef.current?.select())],
      ['Mod+Shift+F', () => setFindOpen(true)],
      ['Mod+L', () => editPath.current?.()],
      ['Mod+Shift+Period', () => setShowHidden((v) => !v)],
      ['Mod+B', () => toggleBookmark()]
    ]
    const hit = keys.find(([k]) => matches(e, k))
    if (hit) {
      e.preventDefault()
      hit[1]()
    }
  }

  const onDrop = (e: React.DragEvent): void => {
    e.preventDefault()
    setDragOver(false)
    const fromPane = e.dataTransfer.getData(LOCAL_DRAG)
    if (fromPane) return void startUpload(JSON.parse(fromPane) as string[])
    const paths = [...e.dataTransfer.files].map((f) => api.local.pathOf(f)).filter(Boolean)
    startUpload(paths)
  }

  const activeTransfers = Object.values(transfers)

  return (
    <div className={`files-split ${showLocal ? 'with-local' : ''}`}>
    {showLocal && (
      <LocalPane
        serverId={props.serverId}
        remotePath={path}
        showHidden={showHidden}
        refreshKey={localRefresh}
        onUpload={startUpload}
        onDownloadHere={downloadTo}
        onListing={(l) => (localListing.current = l)}
      />
    )}
    <div
      className={`files remote-pane ${dragOver ? 'drag-over' : ''}`}
      ref={paneRef}
      tabIndex={-1}
      onKeyDown={onPaneKey}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes(LOCAL_DRAG)) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          setDragOver(true)
        }
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDragOver(false)}
      onDrop={onDrop}
    >
      {showLocal && <div className="pane-title">🖥 {t('Server')}</div>}
      <div className="toolbar">
        <button className={`icon-btn ${showLocal ? 'active' : ''}`} title={showLocal ? t('Hide local pane') : t('Show local pane')} onClick={toggleLocal}>
          <Icon name="columns" />
        </button>
        <button className="icon-btn" title={t("Up")} onClick={() => load(parentPath(path))}>
          <Icon name="arrow-up" />
        </button>
        <button className="btn btn-sm" title={`${t('Reload this folder')} (F5 / ${window.api.platform === 'darwin' ? '⌘R' : 'Ctrl+R'})`} onClick={() => load(path)} disabled={loading}>
          <Icon name="refresh" /> {t('Refresh')}
        </button>
        <PathBar path={path} crumbs={posixCrumbs(path)} onGo={(p) => load(p)} editRef={editPath} hint={`${t('Click to type a path')} (${fmtKey('Mod+L')})`} />
        <button
          className={`icon-btn bookmark-star ${isBookmarked ? 'on' : ''}`}
          title={`${isBookmarked ? t('Remove bookmark') : t('Bookmark this folder')} (${fmtKey('Mod+B')})`}
          onClick={() => toggleBookmark()}
        >
          {isBookmarked ? '★' : '☆'}
        </button>
        <div className="dropdown">
          <button className="btn btn-sm" onClick={() => setBmOpen((v) => !v)} title={t('Bookmarked folders')}>
            <Icon name="star-fill" /> <Icon name="chevron-down" size={12} />
          </button>
          {bmOpen && (
            <div className="dropdown-menu" onMouseLeave={() => setBmOpen(false)}>
              {!bookmarks.length && <div className="muted small pad">{t('No bookmarks yet. Press ☆ to bookmark the current folder.')}</div>}
              {bookmarks.map((b) => (
                <div key={b} className="bookmark-row">
                  <button
                    className="mono"
                    title={b}
                    onClick={() => {
                      setBmOpen(false)
                      load(b)
                    }}
                  >
                    {b}
                  </button>
                  <button className="icon-btn" title={t('Remove bookmark')} onClick={() => toggleBookmark(b)}>
                    <Icon name="x" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
        <input
          className="input filter"
          ref={filterRef}
          placeholder={`${t('Filter…')} ${fmtKey('Mod+F')}`}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            // Esc clears the filter; ↓ moves into the list.
            if (e.key === 'Escape' && filter) {
              e.stopPropagation()
              setFilter('')
            } else if (e.key === 'ArrowDown') {
              e.preventDefault()
              paneRef.current?.focus()
            }
          }}
        />
        <label className="check">
          <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> {t('Hidden')}
        </label>
      </div>
      <div className="toolbar toolbar-2">
        <button className="btn btn-sm btn-primary" onClick={async () => startUpload(await api.local.pick(false))}>
          <Icon name="upload" /> {t("Upload files")}
        </button>
        <button className="btn btn-sm" onClick={async () => startUpload(await api.local.pick(true))}>
          <Icon name="upload" /> {t("Upload folder")}
        </button>
        <button className="btn btn-sm" onClick={newFolder}>
          {t("New folder")}
        </button>
        <button className="btn btn-sm" onClick={newFile}>
          {t("New file")}
        </button>
        <button className="btn btn-sm" onClick={() => setRunOpen(true)}>
          <Icon name="play" /> {t("Run command")}
        </button>
        <button className="btn btn-sm" onClick={() => setFindOpen(true)} title={t('Find files by name in this folder and below')}>
          <Icon name="search" /> {t('Find')}
        </button>
        <button className="btn btn-sm" onClick={folderSizes} disabled={sizing} title={t('Show the size of each folder here (du)')}>
          {sizing ? <Spinner /> : '⚖'} {t('Sizes')}
        </button>
        <button className="btn btn-sm" onClick={() => props.onOpenTerminal(path)}>
          {t("Terminal here")}
        </button>
        <button className="btn btn-sm" onClick={() => setSyncOpen(true)} title={t('Upload a local folder to the server every time a file in it is saved')}>
          <Icon name="sync" /> {t('Sync folder')}
        </button>
      </div>
      {syncs.length > 0 && <SyncBar syncs={syncs} onStop={(id) => api.sync.stop(id)} onGo={(dir) => load(dir)} />}

      {/* Always shown, so selecting a row (the first click of a double-click) doesn't push the list down
          and make the second click land on the row above. */}
      <div className="selection-bar">
        {selectedEntries.length > 0 ? (
          <>
            <span>{t('{n} selected', { n: selectedEntries.length })}</span>
            {showLocal && (
              <button
                className="btn btn-xs btn-primary"
                onClick={() => {
                  const l = localListing.current
                  if (l) downloadTo(selectedEntries.map((e) => e.path), l.path, new Set(l.entries.map((x) => x.name)))
                }}
              >
                <Icon name="arrow-left" /> {t('Download to local')}
              </button>
            )}
            <button className="btn btn-xs" onClick={() => download()}>
              ⇩ {showLocal ? t('Save as…') : t('Download')}
            </button>
            {selectedEntries.length === 1 && (
              <button className="btn btn-xs" onClick={() => renameSel()} title="F2">
                {t("Rename")}
              </button>
            )}
            {selectedEntries.length === 1 && selectedEntries[0].type === 'file' && (
              <button className="btn btn-xs" onClick={() => props.onOpenLog(selectedEntries[0].path)}>
                {t("Open in Logs")}
              </button>
            )}
            {selectedEntries.length === 1 && selectedEntries[0].type === 'dir' && (
              <button className="btn btn-xs" onClick={() => props.onOpenLog(selectedEntries[0].path, true)}>
                <Icon name="search" /> {t('Search logs in folder')}
              </button>
            )}
            <button className="btn btn-xs" onClick={() => setPermsFor(selectedEntries)} title={`chmod / chown (${fmtKey('Mod+I')})`}>
              {t('Permissions')}
            </button>
            <button className="btn btn-xs" onClick={() => compress()}>
              {t('Compress')}
            </button>
            {selectedEntries.length === 1 && selectedEntries[0].type === 'file' && ARCHIVE_RE.test(selectedEntries[0].name) && (
              <button className="btn btn-xs" onClick={() => extract(selectedEntries[0])}>
                {t('Extract')}
              </button>
            )}
            {selectedEntries.length === 1 && selectedEntries[0].type === 'file' && (
              <button className="btn btn-xs" onClick={() => openExternal(selectedEntries[0])} title={t('Open on this computer; saving uploads it back')}>
                <Icon name="external" /> {t('Open in editor')}
              </button>
            )}
            <button className="btn btn-xs btn-danger" onClick={() => deleteSel()} title={fmtKey(window.api.platform === 'darwin' ? 'Mod+Backspace' : 'Delete')}>
              {t("Delete")}
            </button>
            <button className="btn btn-xs" onClick={() => navigator.clipboard.writeText(selectedEntries.map((e) => e.path).join('\n'))}>
              {t("Copy path")}
            </button>
          </>
        ) : (
          <span className="muted small">{t('Select files to download, rename or delete them')}</span>
        )}
      </div>

      {afterUpload && <AfterUploadBar sid={sid} dir={afterUpload} onClose={() => setAfterUpload(null)} />}

      {error && <div className="banner banner-error">{error}</div>}

      <div className="file-table-wrap" onContextMenu={folderMenu}>
        <table className="table file-table">
          <thead>
            <tr>
              <HeaderCheck all={sel.allSelected} some={sel.someSelected} onToggle={sel.toggleAll} />
              <th>{t("Name")}</th>
              <th className="num">{t("Size")}</th>
              <th>{t("Modified")}</th>
              <th>{t("Permissions")}</th>
            </tr>
          </thead>
          <tbody>
            {path !== '/' && (
              <tr onDoubleClick={() => load(parentPath(path))} onContextMenu={folderMenu}>
                <td colSpan={5} className="muted">
                  📁 ..
                </td>
              </tr>
            )}
            {visible.map((e) => (
              <tr
                key={e.path}
                data-path={e.path}
                className={selected.has(e.path) ? 'selected' : ''}
                onContextMenu={(ev) => rowMenu(ev, e)}
                draggable={showLocal}
                onDragStart={(ev) => {
                  const paths = selected.has(e.path) ? selectedEntries.map((x) => x.path) : [e.path]
                  if (!selected.has(e.path)) setSelected(new Set([e.path]))
                  ev.dataTransfer.setData(REMOTE_DRAG, JSON.stringify(paths))
                  ev.dataTransfer.effectAllowed = 'copy'
                }}
                onClick={(ev) => onRowClick(ev, e)}
                onDoubleClick={() => open(e)}
              >
                <RowCheck checked={selected.has(e.path)} onToggle={() => sel.toggleOne(e.path)} />
                <td className="name-cell">
                  <span className="ficon">{e.type === 'dir' ? '📁' : e.type === 'link' ? '🔗' : '📄'}</span>
                  {e.name}
                </td>
                <td className="num muted">
                  {e.type === 'dir' ? (sizes?.dir === path && sizes.map[e.path] !== undefined ? <b className="dir-size">{fmtBytes(sizes.map[e.path])}</b> : '') : fmtBytes(e.size)}
                </td>
                <td className="muted">{fmtDate(e.mtime)}</td>
                <td className="mono muted">{e.permissions}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {loading && (
          <div className="overlay-loading">
            <Spinner />
          </div>
        )}
        {!loading && visible.length === 0 && !error && <div className="empty">{t("Empty folder. Drop files here to upload.")}</div>}
      </div>

      {editing && (
        <EditorModal
          path={editing.path}
          line={editing.line}
          content={editing.content}
          dirty={editing.content !== editing.original}
          original={editing.original}
          onChange={(content) => setEditing({ ...editing, content })}
          onSave={saveFile}
          onClose={async () => {
            if (editing.content !== editing.original) {
              const ok = await ask({ local: true, title: t("Unsaved changes"), message: t("Discard your changes?"), confirmText: t("Discard"), danger: true })
              if (!ok) return
            }
            setEditing(null)
          }}
        />
      )}
      {runOpen && <RunCommandModal sid={sid} serverId={props.serverId} cwd={path} onClose={() => (setRunOpen(false), load(path))} />}
      {runPreset && (
        <RunCommandModal
          sid={sid}
          serverId={props.serverId}
          cwd={runPreset.cwd}
          initial={runPreset.command}
          autoRun={runPreset.auto}
          onClose={() => (setRunPreset(null), load(path))}
        />
      )}
      {permsFor && permsFor.length > 0 && <PermissionsModal sid={sid} entries={permsFor} onClose={() => setPermsFor(null)} onDone={() => load(path)} />}
      {findOpen && <FindModal sid={sid} serverId={props.serverId} dir={path} onClose={() => setFindOpen(false)} onGo={(dir, select) => load(dir, select)} onOpenAt={(p, line) => void openAt(p, line)} />}
      {preview && <ImagePreviewModal sid={sid} entry={preview} onClose={() => setPreview(null)} onDownload={() => downloadHere([preview])} />}
      {syncOpen && (
        <SyncModal
          sid={sid}
          remoteDir={path}
          localDir={localListing.current?.path ?? ''}
          onClose={() => setSyncOpen(false)}
          onStarted={(transferId, localDir, remoteDir) => {
            setSyncOpen(false)
            if (transferId) setTransfers((tt) => ({ ...tt, [transferId]: newTransfer(transferId, 'up', { dir: remoteDir }) }))
            toast(t('Syncing {dir}: every saved file is uploaded.', { dir: localDir }), 'success')
          }}
        />
      )}
      {conflict && <UploadConflictModal items={conflict.items} dir={conflict.dir} onChoose={conflict.resolve} />}
      {envEditing && (
        <EnvEditorModal
          path={envEditing.path}
          content={envEditing.content}
          onClose={() => setEnvEditing(null)}
          onRaw={(content) => {
            setEnvEditing(null)
            setEditing({ path: envEditing.path, content, original: envEditing.content })
          }}
          onSave={async (content) => {
            try {
              await api.sftp.write(sid, envEditing.path, content)
              toast(t('Saved. Restart or reload the app (with --update-env) to use the new values.'), 'success')
              setAfterUpload(parentPath(envEditing.path))
              load(path)
              return true
            } catch (e) {
              toast(errMsg(e), 'error')
              return false
            }
          }}
        />
      )}
      {dragOver && <div className="drop-hint">{t('Drop to upload into {path}', { path })}</div>}
    </div>
      <TransferList
        transfers={activeTransfers}
        onToggleLog={(id) => setTransfers((x) => (x[id] ? { ...x, [id]: { ...x[id], showLog: !x[id].showLog } } : x))}
        onRetry={retryTransfer}
        onClose={(id) =>
          setTransfers((x) => {
            const { [id]: _, ...rest } = x
            return rest
          })
        }
      />

    </div>
  )
}

function EditorModal(props: {
  path: string
  /** Scroll to and select this line (1-based) when opened. */
  line?: number
  content: string
  /** Content as loaded / last saved, for "Review changes". */
  original: string
  dirty: boolean
  onChange: (s: string) => void
  onSave: () => void
  onClose: () => void
}): React.JSX.Element {
  const t = useT()
  const [showDiff, setShowDiff] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const el = area.current
    if (!el || !props.line) return
    const lines = props.content.split('\n')
    const n = Math.min(props.line, lines.length) - 1
    const start = lines.slice(0, n).reduce((a, l) => a + l.length + 1, 0)
    el.focus()
    el.setSelectionRange(start, start + (lines[n]?.length ?? 0))
    const lh = parseFloat(getComputedStyle(el).lineHeight) || 18
    el.scrollTop = Math.max(0, n * lh - el.clientHeight / 3)
    // Only when opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault()
      props.onSave()
    } else if (e.key === 'Tab') {
      e.preventDefault()
      const tt = e.currentTarget
      const { selectionStart: a, selectionEnd: b } = tt
      props.onChange(props.content.slice(0, a) + '  ' + props.content.slice(b))
      requestAnimationFrame(() => tt.setSelectionRange(a + 2, a + 2))
    }
  }
  return (
    <Modal
      title={`${props.dirty ? '● ' : ''}${props.path}`}
      onClose={props.onClose}
      wide
      footer={
        <>
          <span className="muted small">⌘/Ctrl + S to save</span>
          <div className="spacer" />
          {(props.dirty || showDiff) && (
            <button className="btn" onClick={() => setShowDiff((v) => !v)}>
              {showDiff ? t('Back to editing') : t('Review changes')}
            </button>
          )}
          <button className="btn" onClick={props.onClose}>
            {t("Close")}
          </button>
          <button className="btn btn-primary" disabled={!props.dirty} onClick={props.onSave}>
            {t("Save")}
          </button>
        </>
      }
    >
      {showDiff ? (
        <div className="editor diff-wrap">
          <DiffView before={props.original} after={props.content} />
        </div>
      ) : (
        <textarea ref={area} className="editor mono" spellCheck={false} value={props.content} onChange={(e) => props.onChange(e.target.value)} onKeyDown={onKeyDown} autoFocus />
      )}
    </Modal>
  )
}

/** pm2 ecosystem / process files: right-click offers to start or reload their apps. */
const ECOSYSTEM_RE = /^((ecosystem|pm2)[\w.-]*\.(c?js|mjs|json|ya?ml)|process\.json)$/i
/** Scripts pm2 can start directly. */
const SCRIPT_RE = /\.(c?js|mjs|ts|py|sh)$/i
/** Quote a file name for the shell when needed. */
const shq = (s: string): string => (/^[\w.@:/=+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

export function RunCommandModal(props: { sid: string; serverId: string; cwd?: string; initial?: string; autoRun?: boolean; onClose: () => void }): React.JSX.Element {
  const t = useT()
  const { ask, toast } = useUi()
  const scope = useContext(ServerScope)
  const [cmd, setCmd] = useState(props.initial ?? '')
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<ExecResult | null>(null)
  const [err, setErr] = useState('')
  const [snippets, setSnippets] = useState<Snippet[]>([])
  const [shared, setShared] = useState<Snippet[]>([])
  const vars = useCommandVars()
  // Commands run from this box, per server (templates, so {{blanks}} are asked again).
  const recent = useRecent<string>(recentKey('cmd', props.serverId), { max: 50 })
  // The terminal's typed lines too, below them, so a command tried there can be run from here.
  const typed = useRecent<string>(recentKey('term', props.serverId), { max: 300 })
  const histItems = [
    ...recent.items.map((text) => ({ text })),
    ...typed.items.filter((c) => !recent.items.includes(c)).slice(0, 50).map((text) => ({ text, hint: t('terminal'), fixed: true }))
  ]

  useEffect(() => {
    api.servers.list().then((all) => setSnippets(all.find((s) => s.id === props.serverId)?.snippets ?? []))
    api.app.settings().then((s) => setShared(s.globalSnippets))
  }, [props.serverId])

  const saveSnippets = async (list: Snippet[]): Promise<void> => {
    await api.servers.setExtras(props.serverId, { snippets: list })
    setSnippets(list)
  }

  const saveCurrent = async (): Promise<void> => {
    if (!cmd.trim()) return
    const name = await ask({ title: t("Save command"), input: cmd.trim().slice(0, 40), placeholder: t('Name'), confirmText: t("Save") })
    if (typeof name !== 'string' || !name.trim()) return
    await saveSnippets([...snippets, { id: crypto.randomUUID(), name: name.trim(), command: cmd.trim() }])
    toast(t("Command saved for this server"), 'success')
  }

  const saveShared = async (): Promise<void> => {
    if (!cmd.trim()) return
    const name = await ask({ title: t('Save for all servers'), input: cmd.trim().slice(0, 40), placeholder: t('Name'), confirmText: t('Save') })
    if (typeof name !== 'string' || !name.trim()) return
    const s = await api.app.saveSettings({ globalSnippets: [...shared, { id: crypto.randomUUID(), name: name.trim(), command: cmd.trim() }] })
    setShared(s.globalSnippets)
    toast(t('Command saved for all servers'), 'success')
  }

  // Opened to run one command (e.g. from a file's menu): run it right away, once.
  const autoRan = useRef(false)
  useEffect(() => {
    if (props.autoRun && props.initial && !autoRan.current) {
      autoRan.current = true
      void run(props.initial)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const run = async (template = cmd): Promise<void> => {
    if (!template.trim()) return
    // {{name}} blanks in a saved command are asked for first; the box keeps the template.
    const command = await vars.fill(template)
    if (command === null) return
    if (scope?.production && RISKY_COMMAND.test(command)) {
      const ok = await ask({ title: t('Risky command'), message: `$ ${command.trim()}`, confirmText: t('Run'), danger: true })
      if (!ok) return
    }
    setCmd(template)
    recent.add(template.trim())
    setRunning(true)
    setErr('')
    setResult(null)
    try {
      setResult(await api.ssh.run(props.sid, command, props.cwd))
    } catch (e) {
      setErr(errMsg(e))
    } finally {
      setRunning(false)
    }
  }
  return (
    <Modal title={`Run command${props.cwd ? ` in ${props.cwd}` : ''}`} onClose={props.onClose} wide>
      {snippets.length > 0 && (
        <div className="snippets">
          {snippets.map((s) => (
            <span key={s.id} className="chip snippet" title={s.command}>
              <button onClick={() => setCmd(s.command)} onDoubleClick={() => run(s.command)}>
                {s.name}
              </button>
              <button
                className="snippet-x"
                title={t("Delete")}
                onClick={async () => {
                  const ok = await ask({ local: true, title: t("Delete saved command"), message: t('Delete "{name}"?', { name: s.name }), confirmText: t("Delete"), danger: true })
                  if (ok) saveSnippets(snippets.filter((x) => x.id !== s.id))
                }}
              >
                <Icon name="x" />
              </button>
            </span>
          ))}
          <span className="muted small">{t('click to fill · double-click to run')}</span>
        </div>
      )}
      {shared.length > 0 && (
        <div className="snippets">
          <span className="muted small">{t('Shared')}:</span>
          {shared.map((s) => (
            <button key={s.id} className="chip" title={s.command} onClick={() => setCmd(s.command)} onDoubleClick={() => run(s.command)}>
              {s.name}
            </button>
          ))}
        </div>
      )}
      <div className="input-row">
        <HistoryInput
          className="input mono run-cmd-input"
          autoFocus
          value={cmd}
          placeholder={t('npm ci --omit=dev && pm2 reload ecosystem.config.js (↓ for recent)')}
          onChange={setCmd}
          items={histItems}
          onRemove={(i) => recent.remove(histItems[i].text)}
          onClear={recent.clear}
          onKeyDown={(e) => e.key === 'Enter' && run()}
        />
        <button className="btn" onClick={saveCurrent} disabled={!cmd.trim()} title={t("Save this command for this server")}>
          <Icon name="star" /> {t("Save")}
        </button>
        <button className="btn" onClick={saveShared} disabled={!cmd.trim()} title={t('Save this command for all servers')}>
          <Icon name="star" /> {t('All servers')}
        </button>
        <button className="btn btn-primary" onClick={() => run()} disabled={running}>
          {running ? <Spinner /> : 'Run'}
        </button>
      </div>
      {commandVars(cmd).length > 0 && <p className="muted small">{t('Blanks like {{app}} are asked for when it runs.')}</p>}
      {vars.dialog}
      {err && <div className="banner banner-error">{err}</div>}
      {result && (
        <>
          <div className={`small ${result.code === 0 ? 'ok' : 'bad'}`}>{t('Exit code')}: {result.code ?? '?'}</div>
          <pre className="pre output">{stripAnsi(result.stdout + (result.stderr ? `\n${result.stderr}` : '')).trim() || t('(no output)')}</pre>
        </>
      )}
    </Modal>
  )
}

/** After an upload, offer the common next step: reload the PM2 app that runs from here. */
function AfterUploadBar({ sid, dir, onClose }: { sid: string; dir: string; onClose: () => void }): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const [procs, setProcs] = useState<Pm2Process[] | null>(null)
  const [target, setTarget] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    api.pm2
      .list(sid)
      .then((list) => {
        setProcs(list)
        // Preselect the app whose working directory contains the upload folder.
        const match = list.find((p) => p.cwd && (dir === p.cwd || dir.startsWith(p.cwd + '/') || p.cwd.startsWith(dir + '/')))
        setTarget(match?.name ?? list[0]?.name ?? '')
      })
      .catch(() => setProcs([]))
  }, [sid, dir])

  const reload = async (action: 'reload' | 'restart'): Promise<void> => {
    if (!target) return
    setBusy(true)
    try {
      const r = await api.pm2.action(sid, action, target, ['--update-env'])
      if (r.code === 0) {
        toast(t('pm2 {action} {app}: done', { action, app: target }), 'success')
        onClose()
      } else toast(r.stderr || r.stdout || `pm2 exited with ${r.code}`, 'error')
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="banner banner-info">
      {t('Uploaded to')} <b className="mono">{dir}</b>.
      {procs === null ? (
        <Spinner />
      ) : procs.length ? (
        <>
          <span>{t("Reload PM2 app:")}</span>
          <select className="input input-sm" value={target} onChange={(e) => setTarget(e.target.value)}>
            {procs.map((p) => (
              <option key={p.pm_id} value={p.name}>
                {p.name} ({p.status})
              </option>
            ))}
          </select>
          <button className="btn btn-xs btn-primary" disabled={busy} onClick={() => reload('reload')}>
            {t("Reload")}
          </button>
          <button className="btn btn-xs" disabled={busy} onClick={() => reload('restart')}>
            {t("Restart")}
          </button>
        </>
      ) : null}
      <div className="spacer" />
      <button className="icon-btn" onClick={onClose}>
        <Icon name="x" />
      </button>
    </div>
  )
}
