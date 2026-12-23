import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { LocalEntry, LocalListing } from '@shared/types'
import { api, errMsg, fmtBytes, fmtDate } from '../lib'
import { Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { PathBar } from './PathBar'
import { HeaderCheck, RowCheck, useListNav, usePaneSelection } from './paneSelection'
import { fmtKey, isTyping, matches } from '../keys'
import { Icon } from '../icons'

export const LOCAL_DRAG = 'application/x-serverhub-local'
export const REMOTE_DRAG = 'application/x-serverhub-remote'
/** Last local folder, remembered per server. The unscoped key is the last one used anywhere (fallback). */
const LAST_KEY = 'serverhub.localPath'
export const localPathKey = (serverId: string): string => `serverhub.localPath.${serverId}`

/** Left pane of the Files tab: browse this computer and send files to the server pane. */
export function LocalPane(props: {
  serverId: string
  remotePath: string
  showHidden: boolean
  refreshKey: number
  onUpload: (localPaths: string[]) => void
  onDownloadHere: (remotePaths: string[], localDir: string, localNames: Set<string>) => void
  onListing: (l: LocalListing) => void
}): React.JSX.Element {
  const t = useT()
  const { toast, ask, menu } = useUi()
  const [listing, setListing] = useState<LocalListing | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const lastClicked = useRef<string | null>(null)
  const paneRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const serverIdRef = useRef(props.serverId)
  serverIdRef.current = props.serverId
  const onListing = useRef(props.onListing)
  onListing.current = props.onListing

  const listingRef = useRef<LocalListing | null>(null)
  const load = useCallback(async (p?: string, keepSelection = false): Promise<boolean> => {
    setLoading(true)
    try {
      const res = await api.local.list(p)
      listingRef.current = res
      setListing(res)
      if (!keepSelection) setSelected(new Set())
      setError('')
      localStorage.setItem(localPathKey(serverIdRef.current), res.path)
      localStorage.setItem(LAST_KEY, res.path)
      onListing.current(res)
      return true
    } catch (e) {
      setError(errMsg(e))
      return false
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    // This server's last folder, else the last folder used anywhere, else home.
    const saved = localStorage.getItem(localPathKey(props.serverId)) ?? localStorage.getItem(LAST_KEY)
    load(saved ?? undefined).then((ok) => {
      if (!ok && saved) load(undefined)
    })
  }, [load, props.serverId])

  useEffect(() => {
    if (props.refreshKey && listingRef.current) load(listingRef.current.path, true)
  }, [props.refreshKey, load])

  const entries = listing?.entries ?? []
  const visible = useMemo(() => {
    const q = filter.toLowerCase()
    return entries.filter((e) => (props.showHidden || !e.name.startsWith('.')) && (!q || e.name.toLowerCase().includes(q)))
  }, [entries, filter, props.showHidden])
  const selectedEntries = entries.filter((e) => selected.has(e.path))
  const sel = usePaneSelection(visible.map((e) => e.path), selected, setSelected, () => load(listingRef.current?.path, true))
  const nav = useListNav(
    visible.map((e) => e.path),
    visible.map((e) => e.name),
    setSelected,
    lastClicked,
    paneRef
  )

  const onRowClick = (e: React.MouseEvent, entry: LocalEntry): void => {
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

  const newFolder = async (): Promise<void> => {
    if (!listing) return
    const name = await ask({ title: t('New folder'), input: '', placeholder: 'folder-name', confirmText: t('Create') })
    if (typeof name !== 'string' || !name.trim()) return
    try {
      await api.local.mkdir(listing.path, name.trim())
      load(listing.path)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const finder = window.api.platform === 'darwin' ? t('Show in Finder') : t('Show in Explorer')
  const copyText = (text: string): void => {
    navigator.clipboard.writeText(text)
    toast(t('Copied'), 'success')
  }
  const openEntry = (e: LocalEntry): void => (e.type === 'dir' ? void load(e.path) : props.onUpload([e.path]))
  const goUp = (): void => {
    if (listing?.parent) void load(listing.parent)
  }

  const rowMenu = (ev: React.MouseEvent, e: LocalEntry): void => {
    const list = selected.has(e.path) ? selectedEntries : [e]
    if (!selected.has(e.path)) {
      setSelected(new Set([e.path]))
      lastClicked.current = e.path
    }
    const one = list.length === 1 ? list[0] : undefined
    menu(ev, [
      one?.type === 'dir' && { label: t('Open'), shortcut: fmtKey('Enter'), onClick: () => load(one.path) },
      { label: t('Upload to server'), shortcut: fmtKey('Mod+U'), onClick: () => props.onUpload(list.map((x) => x.path)) },
      '-',
      one && { label: finder, onClick: () => api.local.reveal(one.path) },
      { label: list.length > 1 ? t('Copy paths') : t('Copy path'), shortcut: fmtKey('Mod+Shift+C'), onClick: () => copyText(list.map((x) => x.path).join('\n')) }
    ])
  }

  const folderMenu = (ev: React.MouseEvent): void => {
    menu(ev, [
      { label: t('New folder…'), shortcut: fmtKey('Mod+Shift+N'), onClick: newFolder },
      { label: t('Refresh'), shortcut: fmtKey('Mod+R'), onClick: () => load(listing?.path, true) },
      { label: window.api.platform === 'darwin' ? t('Open in Finder') : t('Open in Explorer'), onClick: () => listing && api.local.open(listing.path) },
      '-',
      listing && { label: t('Copy folder path'), onClick: () => copyText(listing.path) },
      { label: t('Select all'), shortcut: fmtKey('Mod+A'), onClick: () => setSelected(new Set(visible.map((x) => x.path))) }
    ])
  }

  const onPaneKey = (e: React.KeyboardEvent): void => {
    sel.onKeyDown(e)
    if (e.defaultPrevented) return
    if (isTyping(e.target) || (e.target as HTMLElement).closest('.modal-backdrop')) return
    if (nav(e)) return
    const one = selectedEntries.length === 1 ? selectedEntries[0] : undefined
    const keys: [string, () => void][] = [
      ['Enter', () => one && openEntry(one)],
      ['Mod+ArrowDown', () => one && openEntry(one)],
      ['Backspace', goUp],
      ['Mod+ArrowUp', goUp],
      ['Alt+ArrowUp', goUp],
      ['Mod+U', () => selectedEntries.length && props.onUpload(selectedEntries.map((x) => x.path))],
      ['Mod+Shift+N', newFolder],
      ['Mod+Shift+C', () => copyText(selectedEntries.length ? selectedEntries.map((x) => x.path).join('\n') : (listing?.path ?? ''))],
      ['Mod+F', () => (filterRef.current?.focus(), filterRef.current?.select())]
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
    const raw = e.dataTransfer.getData(REMOTE_DRAG)
    if (!raw || !listing) return
    props.onDownloadHere(JSON.parse(raw) as string[], listing.path, new Set(entries.map((x) => x.name)))
  }

  const sep = listing?.sep ?? '/'
  const crumbs = listing ? splitCrumbs(listing.path, sep) : []

  return (
    <div
      className={`files local-pane ${dragOver ? 'drag-over' : ''}`}
      ref={paneRef}
      tabIndex={-1}
      onKeyDown={onPaneKey}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(REMOTE_DRAG)) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          setDragOver(true)
        }
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDragOver(false)}
      onDrop={onDrop}
    >
      <div className="pane-title">
        💻 {t('This computer')}
      </div>
      <div className="toolbar">
        <button className="icon-btn" title={t('Up')} disabled={!listing?.parent} onClick={() => listing?.parent && load(listing.parent)}>
          <Icon name="arrow-up" />
        </button>
        <button className="btn btn-sm" title={`${t('Reload this folder')} (F5 / ${window.api.platform === 'darwin' ? '⌘R' : 'Ctrl+R'})`} onClick={() => load(listing?.path, true)} disabled={loading}>
          <Icon name="refresh" /> {t('Refresh')}
        </button>
        <button className="icon-btn" title={t('Home folder')} onClick={() => load(undefined)}>
          <Icon name="home" />
        </button>
        <PathBar path={listing?.path ?? ''} crumbs={crumbs} onGo={(p) => load(p)} />
      </div>
      <div className="toolbar toolbar-2">
        <div className="spacer" />
        <input
          className="input filter filter-sm"
          ref={filterRef}
          placeholder={t('Filter…')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && filter) {
              e.stopPropagation()
              setFilter('')
            } else if (e.key === 'ArrowDown') {
              e.preventDefault()
              paneRef.current?.focus()
            }
          }}
        />
        <button className="btn btn-sm" onClick={newFolder}>
          {t('New folder')}
        </button>
        <button className="btn btn-sm" onClick={() => listing && api.local.open(listing.path)}>
          {window.api.platform === 'darwin' ? t('Open in Finder') : t('Open in Explorer')}
        </button>
      </div>

      <div className="selection-bar">
        {selectedEntries.length > 0 ? (
          <>
            <span>{t('{n} selected', { n: selectedEntries.length })}</span>
            <button className="btn btn-xs btn-primary" onClick={() => props.onUpload(selectedEntries.map((e) => e.path))}>
              {t('Upload to server')} →
            </button>
            {selectedEntries.length === 1 && (
              <button className="btn btn-xs" onClick={() => api.local.reveal(selectedEntries[0].path)}>
                {window.api.platform === 'darwin' ? t('Show in Finder') : t('Show in Explorer')}
              </button>
            )}
          </>
        ) : (
          <span className="muted small">{t('Select files, then upload them or drag them to the server pane →')}</span>
        )}
      </div>

      {error && <div className="banner banner-error">{error}</div>}

      <div className="file-table-wrap" onContextMenu={folderMenu}>
        <table className="table file-table">
          <thead>
            <tr>
              <HeaderCheck all={sel.allSelected} some={sel.someSelected} onToggle={sel.toggleAll} />
              <th>{t('Name')}</th>
              <th className="num">{t('Size')}</th>
              <th>{t('Modified')}</th>
            </tr>
          </thead>
          <tbody>
            {listing?.parent && (
              <tr onDoubleClick={() => load(listing.parent!)}>
                <td colSpan={4} className="muted">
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
                draggable
                onDragStart={(ev) => {
                  const paths = selected.has(e.path) ? selectedEntries.map((x) => x.path) : [e.path]
                  if (!selected.has(e.path)) setSelected(new Set([e.path]))
                  ev.dataTransfer.setData(LOCAL_DRAG, JSON.stringify(paths))
                  ev.dataTransfer.effectAllowed = 'copy'
                }}
                onClick={(ev) => onRowClick(ev, e)}
                onDoubleClick={() => openEntry(e)}
                title={e.type === 'dir' ? undefined : t('Double-click to upload to {path}', { path: props.remotePath })}
              >
                <RowCheck checked={selected.has(e.path)} onToggle={() => sel.toggleOne(e.path)} />
                <td className="name-cell">
                  <span className="ficon">{e.type === 'dir' ? '📁' : e.type === 'link' ? '🔗' : '📄'}</span>
                  {e.name}
                </td>
                <td className="num muted">{e.type === 'dir' ? '' : fmtBytes(e.size)}</td>
                <td className="muted">{e.mtime ? fmtDate(e.mtime) : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {loading && (
          <div className="overlay-loading">
            <Spinner />
          </div>
        )}
        {!loading && listing && visible.length === 0 && <div className="empty">{t('Empty folder.')}</div>}
      </div>
      {dragOver && listing && <div className="drop-hint">{t('Drop to download into {path}', { path: listing.path })}</div>}
    </div>
  )
}

/** Breadcrumbs for a local path on either POSIX (`/a/b`) or Windows (`C:\a\b`). */
function splitCrumbs(p: string, sep: string): { label: string; path: string }[] {
  if (sep === '/') {
    const parts = p.split('/').filter(Boolean)
    return [{ label: '/', path: '/' }, ...parts.map((c, i) => ({ label: c + '/', path: '/' + parts.slice(0, i + 1).join('/') }))]
  }
  const parts = p.split('\\').filter(Boolean)
  return parts.map((c, i) => ({ label: c + '\\', path: parts.slice(0, i + 1).join('\\') + (i === 0 ? '\\' : '') }))
}
