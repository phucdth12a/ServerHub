import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ServerProfile } from '@shared/types'
import { ServerForm } from './components/ServerForm'
import { ImportSshConfig } from './components/ImportSshConfig'
import { Workspace } from './components/Workspace'
import { remotePathKey } from './components/FileBrowser'
import { localPathKey } from './components/LocalPane'
import { api, errMsg } from './lib'
import { Spinner, useUi } from './ui'
import { useLang, useT } from './i18n'

export interface OpenSession {
  sessionId: string
  server: ServerProfile
  home: string
  closed?: boolean
}

const COLLAPSED_KEY = 'serverhub.collapsedGroups'

export function App(): React.JSX.Element {
  const t = useT()
  const { lang, setLang } = useLang()
  const { toast, ask } = useUi()
  const [servers, setServers] = useState<ServerProfile[]>([])
  const [sessions, setSessions] = useState<OpenSession[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [connecting, setConnecting] = useState<string | null>(null)
  const [editing, setEditing] = useState<ServerProfile | 'new' | null>(null)
  const [filter, setFilter] = useState('')
  const [importing, setImporting] = useState(false)

  const reload = useCallback(() => api.servers.list().then(setServers), [])
  useEffect(() => {
    reload()
  }, [reload])

  useEffect(
    () =>
      api.ssh.onClosed((sid) => {
        setSessions((all) => all.map((s) => (s.sessionId === sid ? { ...s, closed: true } : s)))
      }),
    []
  )

  const connect = async (server: ServerProfile): Promise<void> => {
    const existing = sessions.find((s) => s.server.id === server.id && !s.closed)
    if (existing) return setActive(existing.sessionId)
    setConnecting(server.id)
    try {
      const info = await api.ssh.connect(server.id)
      const fresh = (await api.servers.list()).find((s) => s.id === server.id) ?? server
      setServers(await api.servers.list())
      setSessions((all) => [...all.filter((s) => !(s.server.id === server.id && s.closed)), { sessionId: info.sessionId, server: fresh, home: info.home }])
      setActive(info.sessionId)
    } catch (e) {
      toast(`${server.name}: ${errMsg(e)}`, 'error')
    } finally {
      setConnecting(null)
    }
  }

  const closeSession = (sid: string): void => {
    api.ssh.disconnect(sid)
    setSessions((all) => {
      const rest = all.filter((s) => s.sessionId !== sid)
      if (active === sid) setActive(rest.at(-1)?.sessionId ?? null)
      return rest
    })
  }

  const removeServer = async (s: ServerProfile): Promise<void> => {
    const ok = await ask({ title: t("Delete server"), message: t('Remove "{name}" from the list? Stored credentials are deleted too.', { name: s.name }), confirmText: t("Delete"), danger: true })
    if (!ok) return
    await api.servers.remove(s.id)
    localStorage.removeItem(remotePathKey(s.id))
    localStorage.removeItem(localPathKey(s.id))
    reload()
  }

  // Keyed by the group's real name ('' = no group), so the label can be translated.
  const groups = useMemo(() => {
    const q = filter.toLowerCase()
    const map = new Map<string, ServerProfile[]>()
    for (const s of servers) {
      if (q && !`${s.name} ${s.host} ${s.username} ${s.group ?? ''}`.toLowerCase().includes(q)) continue
      const g = s.group?.trim() ?? ''
      map.set(g, [...(map.get(g) ?? []), s])
    }
    // Named groups A→Z, servers without a group last.
    return [...map.entries()].sort(([a], [b]) => (a ? 0 : 1) - (b ? 0 : 1) || a.localeCompare(b))
  }, [servers, filter])

  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as string[])
    } catch {
      return new Set()
    }
  })
  const toggleGroup = (g: string): void =>
    setCollapsed((cur) => {
      const next = new Set(cur)
      if (!next.delete(g)) next.add(g)
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]))
      return next
    })
  const groupNames = useMemo(() => [...new Set(servers.map((s) => s.group?.trim()).filter((g): g is string => !!g))].sort(), [servers])

  const isMac = api.platform === 'darwin'

  return (
    <div className="app">
      <aside className="sidebar">
        <div className={`sidebar-head ${isMac ? 'mac-drag' : ''}`}>
          <span className="brand">{t("ServerHub")}</span>
          <button className="icon-btn" title={t('Import from SSH config')} onClick={() => setImporting(true)}>
            ⇩
          </button>
          <button className="icon-btn" title={t("Add server")} onClick={() => setEditing('new')}>
            ＋
          </button>
        </div>
        <input className="input sidebar-search" placeholder={t("Search servers…")} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div className="server-list">
          {servers.length === 0 && (
            <div className="empty-side">
              {t("No servers yet.")}
              <button className="btn btn-primary" onClick={() => setEditing('new')}>
                {t("Add your first server")}
              </button>
              <button className="btn" onClick={() => setImporting(true)}>
                {t('Import from ~/.ssh/config')}
              </button>
            </div>
          )}
          {groups.map(([group, list]) => {
            // While searching, show every match even in collapsed groups.
            const open = !!filter || !collapsed.has(group)
            const live = list.filter((s) => sessions.some((x) => x.server.id === s.id && !x.closed)).length
            return (
            <div key={group || '\0'} className="server-group">
              {(groups.length > 1 || group) && (
                <button className={`group-title ${open ? 'open' : ''}`} onClick={() => toggleGroup(group)} aria-expanded={open}>
                  <span className="chev">▸</span>
                  <span className="group-name">{group || t('No group')}</span>
                  {!open && live > 0 && <span className="dot dot-on" title={t('{n} connected', { n: live })} />}
                  <span className="group-count">{list.length}</span>
                </button>
              )}
              {open && list.map((s) => {
                const sess = sessions.find((x) => x.server.id === s.id && !x.closed)
                return (
                  <div
                    key={s.id}
                    className={`server-item ${sess && sess.sessionId === active ? 'active' : ''}`}
                    onDoubleClick={() => connect(s)}
                    onClick={() => (sess ? setActive(sess.sessionId) : undefined)}
                  >
                    <span className={`dot ${sess ? 'dot-on' : ''}`} />
                    <div className="server-meta">
                      <div className="server-name">{s.name}</div>
                      <div className="server-host">
                        {s.username}@{s.host}
                        {s.port !== 22 ? `:${s.port}` : ''}
                      </div>
                    </div>
                    <div className="server-actions">
                      {connecting === s.id ? (
                        <Spinner />
                      ) : (
                        !sess && (
                          <button className="btn btn-xs btn-primary" onClick={() => connect(s)}>
                            {t("Connect")}
                          </button>
                        )
                      )}
                      <button className="icon-btn" title={t("Edit")} onClick={(e) => (e.stopPropagation(), setEditing(s))}>
                        ✎
                      </button>
                      <button className="icon-btn" title={t("Delete")} onClick={(e) => (e.stopPropagation(), removeServer(s))}>
                        🗑
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
            )
          })}
        </div>
        <div className="sidebar-foot">
          <span className="muted small">🌐</span>
          <div className="seg seg-sm">
            <button className={lang === 'vi' ? 'active' : ''} onClick={() => setLang('vi')}>
              Tiếng Việt
            </button>
            <button className={lang === 'en' ? 'active' : ''} onClick={() => setLang('en')}>
              English
            </button>
          </div>
        </div>
      </aside>

      <main className="main">
        <div className={`session-tabs ${isMac ? 'mac-drag' : ''}`}>
          {sessions.map((s) => (
            <div key={s.sessionId} className={`session-tab ${s.sessionId === active ? 'active' : ''}`} onClick={() => setActive(s.sessionId)}>
              <span className={`dot ${s.closed ? 'dot-off' : 'dot-on'}`} />
              {s.server.name}
              <button className="tab-close" onClick={(e) => (e.stopPropagation(), closeSession(s.sessionId))}>
                ✕
              </button>
            </div>
          ))}
        </div>
        <div className="workspaces">
          {sessions.length === 0 && (
            <div className="welcome">
              <h2>{t("Connect to a server")}</h2>
              <p className="muted">{t("Pick a server on the left and press Connect (or double-click it).")}</p>
              <ul className="muted feature-list">
                <li>{t("Browse, edit, upload and download files over SFTP")}</li>
                <li>{t("Manage PM2 processes: restart, reload, stop, logs")}</li>
                <li>{t("Follow logs live and search them for errors")}</li>
                <li>{t("Full interactive terminal")}</li>
              </ul>
            </div>
          )}
          {sessions.map((s) => (
            <div key={s.sessionId} className="workspace-wrap" style={{ display: s.sessionId === active ? 'flex' : 'none' }}>
              {s.closed && (
                <div className="banner banner-error">
                  {t("Connection lost.")}
                  <button className="btn btn-xs" onClick={() => connect(s.server)}>
                    {t("Reconnect")}
                  </button>
                </div>
              )}
              <Workspace session={s} visible={s.sessionId === active} />
            </div>
          ))}
        </div>
      </main>

      {editing && (
        <ServerForm
          server={editing === 'new' ? undefined : editing}
          groups={groupNames}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            setEditing(null)
            reload()
            toast(t('Saved {name}', { name: saved.name }), 'success')
          }}
        />
      )}
      {importing && <ImportSshConfig onClose={() => setImporting(false)} onImported={reload} />}
    </div>
  )
}
