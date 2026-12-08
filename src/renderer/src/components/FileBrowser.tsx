import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ExecResult, LocalListing, Pm2Process, RemoteEntry, Snippet } from '@shared/types'
import { api, errMsg, fmtBytes, fmtDate, joinPath, parentPath, stripAnsi } from '../lib'
import { Modal, Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { LOCAL_DRAG, LocalPane, REMOTE_DRAG } from './LocalPane'
import { HeaderCheck, RowCheck, usePaneSelection } from './paneSelection'
import { applyProgress, newTransfer, TransferList, type Transfer } from './Transfers'

const TEXT_LIMIT = 5 * 1024 * 1024
const SPLIT_KEY = 'serverhub.localPane'
/** Last server folder per server, with the default path it was saved against. */
export const remotePathKey = (serverId: string): string => `serverhub.remotePath.${serverId}`

const baseName = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p

export function FileBrowser(props: {
  sid: string
  serverId: string
  startPath: string
  onOpenLog: (path: string, isDir?: boolean) => void
  onOpenTerminal: (cwd: string) => void
}): React.JSX.Element {
  const t = useT()
  const { sid } = props
  const { toast, ask } = useUi()
  const [path, setPath] = useState(props.startPath)
  const [pathInput, setPathInput] = useState(props.startPath)
  const [entries, setEntries] = useState<RemoteEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [showHidden, setShowHidden] = useState(true)
  const [editing, setEditing] = useState<{ path: string; content: string; original: string } | null>(null)
  const [transfers, setTransfers] = useState<Record<string, Transfer>>({})
  const [afterUpload, setAfterUpload] = useState<string | null>(null)
  const [runOpen, setRunOpen] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [showLocal, setShowLocal] = useState(() => localStorage.getItem(SPLIT_KEY) !== '0')
  const [localRefresh, setLocalRefresh] = useState(0)
  const localListing = useRef<LocalListing | null>(null)
  const lastClicked = useRef<string | null>(null)

  const load = useCallback(
    async (p: string): Promise<boolean> => {
      setLoading(true)
      try {
        const res = await api.sftp.list(sid, p)
        setPath(res.path)
        setPathInput(res.path)
        setEntries(res.entries)
        setSelected(new Set())
        setError('')
        localStorage.setItem(remotePathKey(props.serverId), JSON.stringify({ path: res.path, base: props.startPath }))
        return true
      } catch (e) {
        setError(errMsg(e))
        setPathInput(path)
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

  const open = async (entry: RemoteEntry): Promise<void> => {
    if (entry.type === 'dir') return void (await load(entry.path))
    // Logs and big files go to the Logs tab (tail/search) instead of the editor.
    if (/\.log(\.\d+)?$/i.test(entry.name) || entry.size > TEXT_LIMIT) return props.onOpenLog(entry.path)
    try {
      const content = await api.sftp.read(sid, entry.path)
      setEditing({ path: entry.path, content, original: content })
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const startUpload = async (localPaths: string[]): Promise<void> => {
    if (!localPaths.length) return
    const dir = path
    const existing = new Set(entries.map((e) => e.name))
    const clash = localPaths.map(baseName).filter((n) => existing.has(n))
    if (clash.length) {
      const ok = await ask({
        title: t('Overwrite on server?'),
        message: t('{what} already exists in {path}. Upload and overwrite?', { what: clash.length > 3 ? t('{n} items', { n: clash.length }) : clash.join(', '), path: dir }),
        confirmText: t('Overwrite'),
        danger: true
      })
      if (!ok) return
    }
    try {
      const id = await api.sftp.upload(sid, localPaths, dir)
      setTransfers((tt) => ({ ...tt, [id]: newTransfer(id, 'up', { dir }) }))
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const download = async (): Promise<void> => {
    for (const e of selectedEntries.filter((x) => x.type !== 'dir')) {
      try {
        const id = await api.sftp.download(sid, e.path)
        if (id) setTransfers((tt) => ({ ...tt, [id]: newTransfer(id, 'down', { file: e.name, total: e.size }) }))
      } catch (err) {
        toast(errMsg(err), 'error')
      }
    }
    if (selectedEntries.some((x) => x.type === 'dir')) toast(t("Folders cannot be downloaded directly, compress them first (Run command → tar)."), 'info')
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

  const renameSel = async (): Promise<void> => {
    const e = selectedEntries[0]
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

  const deleteSel = async (): Promise<void> => {
    if (!selectedEntries.length) return
    const names = selectedEntries.map((e) => e.name)
    const ok = await ask({
      title: t("Delete"),
      message: t('Permanently delete {what}? Folders are deleted with everything inside. This cannot be undone.', { what: names.length > 3 ? t('{n} items', { n: names.length }) : names.join(', ') }),
      confirmText: t("Delete"),
      danger: true
    })
    if (!ok) return
    for (const e of selectedEntries) {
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

  const onDrop = (e: React.DragEvent): void => {
    e.preventDefault()
    setDragOver(false)
    const fromPane = e.dataTransfer.getData(LOCAL_DRAG)
    if (fromPane) return void startUpload(JSON.parse(fromPane) as string[])
    const paths = [...e.dataTransfer.files].map((f) => api.local.pathOf(f)).filter(Boolean)
    startUpload(paths)
  }

  const crumbs = path.split('/').filter(Boolean)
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
      tabIndex={-1}
      onKeyDown={sel.onKeyDown}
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
          ⇆
        </button>
        <button className="icon-btn" title={t("Up")} onClick={() => load(parentPath(path))}>
          ↑
        </button>
        <button className="btn btn-sm" title={`${t('Reload this folder')} (F5 / ${window.api.platform === 'darwin' ? '⌘R' : 'Ctrl+R'})`} onClick={() => load(path)} disabled={loading}>
          ⟳ {t('Refresh')}
        </button>
        <form
          className="path-form"
          onSubmit={(e) => {
            e.preventDefault()
            load(pathInput)
          }}
        >
          <input className="input mono" value={pathInput} onChange={(e) => setPathInput(e.target.value)} />
        </form>
        <input className="input filter" placeholder={t("Filter…")} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <label className="check">
          <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> {t('Hidden')}
        </label>
      </div>
      <div className="toolbar toolbar-2">
        <div className="crumbs">
          <button onClick={() => load('/')}>/</button>
          {crumbs.map((c, i) => (
            <button key={i} onClick={() => load('/' + crumbs.slice(0, i + 1).join('/'))}>
              {c}/
            </button>
          ))}
        </div>
        <div className="spacer" />
        <button className="btn btn-sm btn-primary" onClick={async () => startUpload(await api.local.pick(false))}>
          ⇪ {t("Upload files")}
        </button>
        <button className="btn btn-sm" onClick={async () => startUpload(await api.local.pick(true))}>
          ⇪ {t("Upload folder")}
        </button>
        <button className="btn btn-sm" onClick={newFolder}>
          {t("New folder")}
        </button>
        <button className="btn btn-sm" onClick={newFile}>
          {t("New file")}
        </button>
        <button className="btn btn-sm" onClick={() => setRunOpen(true)}>
          ▶ {t("Run command")}
        </button>
        <button className="btn btn-sm" onClick={() => props.onOpenTerminal(path)}>
          {t("Terminal here")}
        </button>
      </div>

      {selectedEntries.length > 0 && (
        <div className="selection-bar">
          <span>{t('{n} selected', { n: selectedEntries.length })}</span>
          {showLocal && (
            <button
              className="btn btn-xs btn-primary"
              onClick={() => {
                const l = localListing.current
                if (l) downloadTo(selectedEntries.map((e) => e.path), l.path, new Set(l.entries.map((x) => x.name)))
              }}
            >
              ← {t('Download to local')}
            </button>
          )}
          <button className="btn btn-xs" onClick={download}>
            ⇩ {showLocal ? t('Save as…') : t('Download')}
          </button>
          {selectedEntries.length === 1 && (
            <button className="btn btn-xs" onClick={renameSel}>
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
              🔍 {t('Search logs in folder')}
            </button>
          )}
          <button className="btn btn-xs btn-danger" onClick={deleteSel}>
            {t("Delete")}
          </button>
          <button className="btn btn-xs" onClick={() => navigator.clipboard.writeText(selectedEntries.map((e) => e.path).join('\n'))}>
            {t("Copy path")}
          </button>
        </div>
      )}

      {afterUpload && <AfterUploadBar sid={sid} dir={afterUpload} onClose={() => setAfterUpload(null)} />}

      {error && <div className="banner banner-error">{error}</div>}

      <div className="file-table-wrap">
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
              <tr onDoubleClick={() => load(parentPath(path))}>
                <td colSpan={5} className="muted">
                  📁 ..
                </td>
              </tr>
            )}
            {visible.map((e) => (
              <tr
                key={e.path}
                className={selected.has(e.path) ? 'selected' : ''}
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
                <td className="num muted">{e.type === 'dir' ? '' : fmtBytes(e.size)}</td>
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
          content={editing.content}
          dirty={editing.content !== editing.original}
          onChange={(content) => setEditing({ ...editing, content })}
          onSave={saveFile}
          onClose={async () => {
            if (editing.content !== editing.original) {
              const ok = await ask({ title: t("Unsaved changes"), message: t("Discard your changes?"), confirmText: t("Discard"), danger: true })
              if (!ok) return
            }
            setEditing(null)
          }}
        />
      )}
      {runOpen && <RunCommandModal sid={sid} serverId={props.serverId} cwd={path} onClose={() => (setRunOpen(false), load(path))} />}
      {dragOver && <div className="drop-hint">{t('Drop to upload into {path}', { path })}</div>}
    </div>
      <TransferList
        transfers={activeTransfers}
        onToggleLog={(id) => setTransfers((x) => (x[id] ? { ...x, [id]: { ...x[id], showLog: !x[id].showLog } } : x))}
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
  content: string
  dirty: boolean
  onChange: (s: string) => void
  onSave: () => void
  onClose: () => void
}): React.JSX.Element {
  const t = useT()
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
          <button className="btn" onClick={props.onClose}>
            {t("Close")}
          </button>
          <button className="btn btn-primary" disabled={!props.dirty} onClick={props.onSave}>
            {t("Save")}
          </button>
        </>
      }
    >
      <textarea className="editor mono" spellCheck={false} value={props.content} onChange={(e) => props.onChange(e.target.value)} onKeyDown={onKeyDown} autoFocus />
    </Modal>
  )
}

export function RunCommandModal(props: { sid: string; serverId: string; cwd?: string; initial?: string; onClose: () => void }): React.JSX.Element {
  const t = useT()
  const { ask, toast } = useUi()
  const [cmd, setCmd] = useState(props.initial ?? '')
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<ExecResult | null>(null)
  const [err, setErr] = useState('')
  const [snippets, setSnippets] = useState<Snippet[]>([])

  useEffect(() => {
    api.servers.list().then((all) => setSnippets(all.find((s) => s.id === props.serverId)?.snippets ?? []))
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

  const run = async (command = cmd): Promise<void> => {
    if (!command.trim()) return
    setCmd(command)
    setRunning(true)
    setErr('')
    setResult(null)
    try {
      setResult(await api.ssh.exec(props.sid, command, props.cwd))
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
                  const ok = await ask({ title: t("Delete saved command"), message: t('Delete "{name}"?', { name: s.name }), confirmText: t("Delete"), danger: true })
                  if (ok) saveSnippets(snippets.filter((x) => x.id !== s.id))
                }}
              >
                ✕
              </button>
            </span>
          ))}
          <span className="muted small">{t('click to fill · double-click to run')}</span>
        </div>
      )}
      <div className="input-row">
        <input
          className="input mono"
          autoFocus
          value={cmd}
          placeholder={t("npm ci --omit=dev && pm2 reload ecosystem.config.js")}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && run()}
        />
        <button className="btn" onClick={saveCurrent} disabled={!cmd.trim()} title={t("Save this command for this server")}>
          ☆ {t("Save")}
        </button>
        <button className="btn btn-primary" onClick={() => run()} disabled={running}>
          {running ? <Spinner /> : 'Run'}
        </button>
      </div>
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
        ✕
      </button>
    </div>
  )
}
