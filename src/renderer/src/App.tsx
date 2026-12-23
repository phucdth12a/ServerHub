import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { BusySummary, ServerHealth, ServerProfile, SiteStatus, Snippet } from '@shared/types'
import { ServerForm } from './components/ServerForm'
import { ImportSshConfig } from './components/ImportSshConfig'
import { shownTabs, TABS, Workspace, type Tab } from './components/Workspace'
import { remotePathKey, RunCommandModal } from './components/FileBrowser'
import { localPathKey } from './components/LocalPane'
import { AlertsBell } from './components/AlertsHistory'
import { LockScreen, useLock } from './components/AppLock'
import { Dashboard } from './components/Dashboard'
import { MultiRun } from './components/MultiRun'
import { CommandPalette, type PaletteItem } from './components/CommandPalette'
import { SettingsModal } from './components/SettingsModal'
import { ShortcutsHelp } from './components/ShortcutsHelp'
import { api, errMsg, serverColor } from './lib'
import { Spinner, useUi } from './ui'
import { fmtKey, isTyping, matches } from './keys'
import { useLang, useT, type T } from './i18n'
import { clearRecentOf } from './components/HistoryInput'
import { Icon } from './icons'

export interface OpenSession {
  sessionId: string
  server: ServerProfile
  home: string
  closed?: boolean
  /** Connection dropped and the app is reconnecting on its own. */
  state?: 'connected' | 'reconnecting'
  attempt?: number
  retryAt?: number
  error?: string
}

type View = 'session' | 'dashboard' | 'multirun'

/** "2 transfers, 1 deploy…" for the close-tab warning. */
function busyText(b: BusySummary, t: T): string {
  return [
    b.transfers && t('{n} transfer(s) in progress', { n: b.transfers }),
    b.deploys && t('{n} deploy(s) running', { n: b.deploys }),
    b.tunnels && t('{n} tunnel(s) open', { n: b.tunnels }),
    b.editing && t('{n} file(s) open in an external editor', { n: b.editing }),
    b.backups && t('{n} database backup(s) running', { n: b.backups })
  ]
    .filter(Boolean)
    .join(', ')
}

/** Seconds left until the next reconnect attempt, ticking. */
function Countdown({ at }: { at: number }): React.JSX.Element {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(id)
  }, [])
  return <>{Math.max(0, Math.ceil((at - now) / 1000))}s</>
}

const COLLAPSED_KEY = 'serverhub.collapsedGroups'
/** Servers open when the app was last closed, and which one was in front. */
const OPEN_KEY = 'serverhub.openServers'

export function App(): React.JSX.Element {
  const t = useT()
  const { lang, setLang } = useLang()
  const { toast, ask, menu } = useUi()
  const [helpOpen, setHelpOpen] = useState(false)
  const [servers, setServers] = useState<ServerProfile[]>([])
  // Problems per server (red "!" in the sidebar) and websites down (on Dashboard).
  const [health, setHealth] = useState<ServerHealth>({})
  const [sitesDown, setSitesDown] = useState(0)
  const sitesRef = useRef<Record<string, SiteStatus>>({})
  const [lockCfg] = useLock()
  const lockApp = (): void => {
    if (lockCfg?.enabled) void api.lock.now()
    else {
      toast(t('Set an app password in Settings first'), 'info')
      setSettingsOpen(true)
    }
  }
  /** A session's server as currently saved (name, color… may have been edited since it connected). */
  const latest = (sess: OpenSession): ServerProfile => servers.find((x) => x.id === sess.server.id) ?? sess.server
  const [sessions, setSessions] = useState<OpenSession[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [connecting, setConnecting] = useState<string | null>(null)
  const [editing, setEditing] = useState<ServerProfile | 'new' | null>(null)
  const [filter, setFilter] = useState('')
  const [importing, setImporting] = useState(false)
  const [view, setView] = useState<View>('session')
  const [palette, setPalette] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [tabRequest, setTabRequest] = useState<{ sid: string; tab: Tab; n: number } | null>(null)
  const [runSnippet, setRunSnippet] = useState<{ sid: string; serverId: string; command: string } | null>(null)
  const [globalSnippets, setGlobalSnippets] = useState<Snippet[]>([])
  const sessionsRef = useRef(sessions)
  sessionsRef.current = sessions
  /** Opening last time's servers: true while it runs; the open list isn't saved until it is done. */
  const [restoring, setRestoring] = useState(false)
  const restoredRef = useRef(false)

  const reload = useCallback(() => api.servers.list().then(setServers), [])
  useEffect(() => {
    reload()
  }, [reload])

  useEffect(() => {
    const offClosed = api.ssh.onClosed((sid) => {
      setSessions((all) => all.map((s) => (s.sessionId === sid ? { ...s, closed: true, state: undefined } : s)))
    })
    const offState = api.ssh.onState((st) => {
      setSessions((all) =>
        all.map((s) =>
          s.sessionId !== st.sessionId
            ? s
            : st.state === 'reconnecting'
              ? { ...s, state: 'reconnecting', attempt: st.attempt, retryAt: Date.now() + (st.retryIn ?? 0), error: st.error }
              : st.state === 'connected'
                ? { ...s, state: 'connected', attempt: undefined, retryAt: undefined, error: undefined }
                : s
        )
      )
    })
    api.health.get().then(setHealth)
    const offHealth = api.health.onChange(setHealth)
    const countDown = (all: Record<string, SiteStatus>): number => Object.values(all).filter((x) => x.status === 'down').length
    api.uptime.status().then((all) => {
      sitesRef.current = all
      setSitesDown(countDown(all))
    })
    const offSites = api.uptime.onStatus((st) => {
      sitesRef.current = { ...sitesRef.current, [st.id]: st }
      setSitesDown(countDown(sitesRef.current))
    })
    const offAlert = api.app.onAlert((a) => toast(`${a.title} · ${a.body}`, a.kind === 'recovered' ? 'success' : 'error'))
    const offFocus = api.app.onFocusSession((sid) => {
      if (!sessionsRef.current.some((s) => s.sessionId === sid)) return
      setView('session')
      setActive(sid)
    })
    return () => {
      offHealth()
      offSites()
      offClosed()
      offState()
      offAlert()
      offFocus()
    }
  }, [toast])

  /** Connect (or switch to) a server. Resolves with its session id, or null if it failed. */
  const connect = async (server: ServerProfile, focus = true): Promise<string | null> => {
    const existing = sessionsRef.current.find((s) => s.server.id === server.id && !s.closed)
    if (existing) {
      if (focus) {
        setView('session')
        setActive(existing.sessionId)
      }
      return existing.sessionId
    }
    if (focus) setConnecting(server.id)
    try {
      const info = await api.ssh.connect(server.id)
      const all = await api.servers.list()
      const fresh = all.find((s) => s.id === server.id) ?? server
      setServers(all)
      setSessions((cur) => [...cur.filter((s) => !(s.server.id === server.id && s.closed)), { sessionId: info.sessionId, server: fresh, home: info.home, state: 'connected' }])
      if (focus) {
        setView('session')
        setActive(info.sessionId)
      }
      return info.sessionId
    } catch (e) {
      toast(`${server.name}: ${errMsg(e)}`, 'error')
      return null
    } finally {
      if (focus) setConnecting(null)
    }
  }

  // Remember which servers are open (and which is in front) for the next start.
  useEffect(() => {
    // Not mid-restore: servers still connecting would drop off the list.
    if (!restoredRef.current || restoring) return
    const ids = [...new Set(sessions.filter((s) => !s.closed).map((s) => s.server.id))]
    const front = sessions.find((s) => s.sessionId === active)?.server.id
    localStorage.setItem(OPEN_KEY, JSON.stringify({ ids, active: front }))
  }, [sessions, active, restoring])

  // On start: reconnect the servers that were open last time.
  useEffect(() => {
    if (restoredRef.current || !servers.length) return
    let saved: { ids?: string[]; active?: string } = {}
    try {
      saved = JSON.parse(localStorage.getItem(OPEN_KEY) ?? '{}')
    } catch {
      /* ignore */
    }
    const ids = (saved.ids ?? []).filter((id) => servers.some((s) => s.id === id))
    if (!ids.length) {
      restoredRef.current = true
      return
    }
    restoredRef.current = true // don't run twice; saving waits for `restoring` below
    void (async () => {
      const settings = await api.app.settings()
      if (!settings.restoreSessions) return
      setRestoring(true)
      try {
        const opened = await Promise.all(ids.map((id) => connect(servers.find((s) => s.id === id)!, false)))
        // Same order as before, whatever finished first.
        setSessions((cur) => [...cur].sort((a, b) => ids.indexOf(a.server.id) - ids.indexOf(b.server.id)))
        const front = opened[ids.indexOf(saved.active ?? '')] ?? opened.find(Boolean)
        // Unless the user already picked a server meanwhile.
        if (front) setActive((cur) => (cur && sessionsRef.current.some((x) => x.sessionId === cur) ? cur : front))
      } finally {
        setRestoring(false)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [servers])

  const closeSession = async (sid: string): Promise<void> => {
    const sess = sessions.find((s) => s.sessionId === sid)
    if (sess && !sess.closed) {
      const b = await api.app.busy(sid)
      const what = busyText(b, t)
      if (what) {
        const ok = await ask({
          title: t('Close {name}?', { name: sess.server.name }),
          message: t('Still running: {what}. Closing the connection cancels it.', { what }),
          confirmText: t('Close'),
          danger: true
        })
        if (!ok) return
      }
    }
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
    clearRecentOf(s.id)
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

  const goSession = (sid: string | undefined): void => {
    if (!sid) return
    setView('session')
    setActive(sid)
  }
  const openTab = (sid: string, tab: Tab): void => {
    goSession(sid)
    setTabRequest((r) => ({ sid, tab, n: (r?.n ?? 0) + 1 }))
  }
  const duplicateServer = async (s: ServerProfile): Promise<void> => {
    try {
      const copy = await api.servers.duplicate(s.id)
      await reload()
      setEditing(copy)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }
  const sshCommand = (s: ServerProfile): string =>
    `ssh ${s.port !== 22 ? `-p ${s.port} ` : ''}${s.authType === 'key' && s.privateKeyPath && s.privateKeyPath !== '(pasted key)' ? `-i ${s.privateKeyPath} ` : ''}${s.username}@${s.host}`
  const copyText = (text: string): void => {
    navigator.clipboard.writeText(text)
    toast(t('Copied'), 'success')
  }

  /** Right-click a server in the sidebar. */
  const serverMenu = (e: React.MouseEvent, s: ServerProfile): void => {
    const sess = sessions.find((x) => x.server.id === s.id && !x.closed)
    menu(e, [
      sess ? { label: t('Open'), onClick: () => goSession(sess.sessionId) } : { label: t('Connect'), onClick: () => void connect(s) },
      { label: t('Open terminal'), onClick: async () => { const sid = await connect(s); if (sid) openTab(sid, 'terminal') } },
      { label: t('Open files'), onClick: async () => { const sid = await connect(s); if (sid) openTab(sid, 'files') } },
      sess && { label: t('Disconnect'), onClick: () => void closeSession(sess.sessionId) },
      '-',
      { label: t('Edit…'), onClick: () => setEditing(s) },
      { label: t('Duplicate'), onClick: () => void duplicateServer(s) },
      { label: t('Copy SSH command'), onClick: () => copyText(sshCommand(s)) },
      { label: t('Copy address'), onClick: () => copyText(s.host) },
      '-',
      { label: t('Delete…'), danger: true, onClick: () => void removeServer(s) }
    ])
  }

  /** Right-click a server tab at the top. */
  const tabMenu = (e: React.MouseEvent, s: OpenSession): void => {
    const others = sessions.filter((x) => x.sessionId !== s.sessionId)
    menu(e, [
      s.closed
        ? { label: t('Reconnect'), onClick: () => void connect(s.server) }
        : s.state === 'reconnecting' && { label: t('Retry now'), shortcut: fmtKey('Mod+Shift+R'), onClick: () => api.ssh.reconnectNow(s.sessionId) },
      { label: t('Edit server…'), onClick: () => setEditing(servers.find((x) => x.id === s.server.id) ?? s.server) },
      { label: t('Copy SSH command'), onClick: () => copyText(sshCommand(s.server)) },
      '-',
      { label: t('Close'), shortcut: fmtKey('Mod+W'), onClick: () => void closeSession(s.sessionId) },
      others.length > 0 && { label: t('Close other tabs'), onClick: () => void closeMany(others.map((x) => x.sessionId)) },
      { label: t('Close all tabs'), onClick: () => void closeMany(sessions.map((x) => x.sessionId)) }
    ])
  }

  /** Close several tabs; each asks first if something is still running in it. */
  const closeMany = async (ids: string[]): Promise<void> => {
    for (const id of ids) await closeSession(id)
  }

  // Global shortcuts (see ShortcutsHelp). A ref keeps the listener bound once while seeing fresh state.
  const keyHandler = useRef<(e: KeyboardEvent) => void>(() => undefined)
  keyHandler.current = (e: KeyboardEvent): void => {
    if (e.defaultPrevented) return
    const ctrlTab = e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab'
    // In the terminal on Windows / Linux, Ctrl+letter belongs to the shell.
    if (!isMac && (e.target as HTMLElement | null)?.closest?.('.xterm') && !ctrlTab) return
    if (matches(e, 'Mod+K')) {
      e.preventDefault()
      return setPalette((v) => !v)
    }
    if (document.querySelector('.modal-backdrop, .palette-backdrop')) return
    const open = sessions.filter((x) => !x.closed || x.sessionId === active)
    const idx = open.findIndex((x) => x.sessionId === active)
    const cur = sessions.find((x) => x.sessionId === active)
    const step = (d: number): void => {
      if (open.length) goSession(open[(idx + d + open.length) % open.length].sessionId)
    }
    const keys: [boolean, () => void][] = [
      [matches(e, 'Mod+N'), () => setEditing('new')],
      [matches(e, 'Mod+Comma'), () => setSettingsOpen(true)],
      [matches(e, 'Mod+Shift+L'), lockApp],
      [matches(e, 'Mod+Slash') || (e.key === '?' && !e.metaKey && !e.ctrlKey && !isTyping(e.target)), () => setHelpOpen(true)],
      [matches(e, 'Mod+Shift+D'), () => setView('dashboard')],
      [ctrlTab && !e.shiftKey, () => step(1)],
      [ctrlTab && e.shiftKey, () => step(-1)],
      [matches(e, 'Mod+Shift+BracketRight'), () => step(1)],
      [matches(e, 'Mod+Shift+BracketLeft'), () => step(-1)],
      [!!cur && view === 'session' && matches(e, 'Mod+W'), () => void closeSession(cur!.sessionId)],
      [!!cur && matches(e, 'Mod+T'), () => openTab(cur!.sessionId, 'terminal')],
      [
        !!cur && matches(e, 'Mod+Shift+R'),
        () => (cur!.closed ? void connect(cur!.server) : api.ssh.reconnectNow(cur!.sessionId))
      ]
    ]
    // ⌘1…⌘8 = that tab, ⌘9 = the last one; ⌘⌥1…⌘⌥0 = the server's tabs (Overview … History).
    for (let d = 0; d <= 9; d++) {
      if (d >= 1 && matches(e, `Mod+${d}`)) keys.push([true, () => goSession((d === 9 ? open.at(-1) : open[d - 1])?.sessionId)])
      if (cur && matches(e, `Mod+Alt+${d}`)) {
        // Count only the tabs in the bar, so ⌘⌥3 is the third tab the user sees.
        const list = shownTabs(cur.server.id)
        const tab = list[d === 0 ? list.length - 1 : d - 1]
        if (tab) keys.push([true, () => openTab(cur.sessionId, tab.id)])
      }
    }
    const hit = keys.find(([ok]) => ok)
    if (hit) {
      e.preventDefault()
      hit[1]()
    }
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => keyHandler.current(e)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useEffect(() => {
    if (palette) api.app.settings().then((s) => setGlobalSnippets(s.globalSnippets))
  }, [palette])

  const activeSession = sessions.find((s) => s.sessionId === active && !s.closed)
  const paletteItems = useMemo((): PaletteItem[] => {
    const items: PaletteItem[] = []
    for (const s of servers) {
      const sess = sessions.find((x) => x.server.id === s.id && !x.closed)
      items.push({
        id: `srv:${s.id}`,
        label: `${sess ? '● ' : '○ '}${s.name}`,
        hint: `${s.username}@${s.host}${s.group ? ` · ${s.group}` : ''}`,
        run: () => void connect(s)
      })
    }
    if (activeSession) {
      for (const tab of TABS)
        items.push({
          id: `tab:${tab.id}`,
          label: `${t('Go to')} ${t(tab.label)}`,
          hint: activeSession.server.name,
          run: () => {
            setView('session')
            setTabRequest((r) => ({ sid: activeSession.sessionId, tab: tab.id, n: (r?.n ?? 0) + 1 }))
          }
        })
      const own = servers.find((x) => x.id === activeSession.server.id)?.snippets ?? []
      for (const sn of [...own, ...globalSnippets])
        items.push({
          id: `sn:${sn.id}`,
          label: `▶ ${sn.name}`,
          hint: sn.command,
          run: () => setRunSnippet({ sid: activeSession.sessionId, serverId: activeSession.server.id, command: sn.command })
        })
    }
    items.push(
      { id: 'v:dash', label: t('Dashboard'), hint: t('all connected servers'), run: () => setView('dashboard') },
      { id: 'v:multi', label: t('Run on several servers'), run: () => setView('multirun') },
      { id: 'v:settings', label: t('Settings'), run: () => setSettingsOpen(true) },
      { id: 'v:lock', label: t('Lock ServerHub'), hint: fmtKey('Mod+Shift+L'), run: lockApp },
      { id: 'v:add', label: t('Add server'), run: () => setEditing('new') },
      { id: 'v:import', label: t('Import from SSH config'), run: () => setImporting(true) },
      { id: 'v:keys', label: t('Keyboard shortcuts'), hint: fmtKey('Mod+Slash'), run: () => setHelpOpen(true) }
    )
    return items
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [servers, sessions, activeSession?.sessionId, globalSnippets, t])

  return (
    <div className="app">
      {lockCfg?.locked && <LockScreen cfg={lockCfg} />}
      <aside className="sidebar">
        <div className={`sidebar-head ${isMac ? 'mac-drag' : ''}`}>
          <span className="brand">{t("ServerHub")}</span>
          <button className="icon-btn" title={t('Import from SSH config')} onClick={() => setImporting(true)}>
            <Icon name="download" />
          </button>
          <button className="icon-btn" title={t("Add server")} onClick={() => setEditing('new')}>
            <Icon name="plus" />
          </button>
          <AlertsBell
            servers={servers}
            onOpenServer={(s) => {
              const sess = sessionsRef.current.find((x) => x.server.id === s.id && !x.closed)
              if (sess) {
                setView('session')
                setActive(sess.sessionId)
              } else void connect(s)
            }}
          />
          <button className="icon-btn" title={t('Settings')} onClick={() => setSettingsOpen(true)}>
            <Icon name="settings" />
          </button>
        </div>
        <div className="side-nav">
          <button className={view === 'dashboard' ? 'active' : ''} onClick={() => setView('dashboard')}>
            <Icon name="grid" /> {t('Dashboard')}
            {sitesDown > 0 && (
              <span className="issue-badge" title={t('{n} website(s) down', { n: sitesDown })}>
                {sitesDown}
              </span>
            )}
          </button>
          <button className={view === 'multirun' ? 'active' : ''} onClick={() => setView('multirun')}>
            <Icon name="terminal" /> {t('Multi-run')}
          </button>
          <button className="side-k" onClick={() => setPalette(true)} title={t('Command palette')}>
            {isMac ? '⌘K' : 'Ctrl+K'}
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
                  <Icon name="chevron-right" size={13} className="chev" />
                  <span className="group-name">{group || t('No group')}</span>
                  {!open && live > 0 && <span className="dot dot-on" title={t('{n} connected', { n: live })} />}
                  {!open && list.some((s) => health[s.id]?.length) && <span className="issue-badge" title={list.flatMap((s) => (health[s.id] ?? []).map((x) => `${s.name}: ${x}`)).join('\n')}>!</span>}
                  <span className="group-count">{list.length}</span>
                </button>
              )}
              {open && list.map((s) => {
                const sess = sessions.find((x) => x.server.id === s.id && !x.closed)
                return (
                  <div
                    key={s.id}
                    className={`server-item ${sess && sess.sessionId === active && view === 'session' ? 'active' : ''} ${s.color ? 'has-color' : ''}`}
                    style={s.color ? ({ '--server-color': serverColor(s.color) } as React.CSSProperties) : undefined}
                    onContextMenu={(e) => serverMenu(e, s)}
                    onDoubleClick={() => connect(s)}
                    onClick={() => {
                      if (!sess) return
                      setView('session')
                      setActive(sess.sessionId)
                    }}
                    title={s.notes || undefined}
                  >
                    <span className={`dot ${sess ? (sess.state === 'reconnecting' ? 'dot-warn' : 'dot-on') : ''}`} />
                    <div className="server-meta">
                      <div className="server-name">
                        {s.name}
                        {s.production && <span className="prod-badge small-badge">PROD</span>}
                        {s.notes && <Icon name="pencil" size={11} className="note-mark" />}
                        {!!health[s.id]?.length && (
                          <span className="issue-badge" title={health[s.id].join('\n')}>
                            !
                          </span>
                        )}
                        {s.jumpServerId && <span className="note-mark" title={t('Connects through {name}', { name: servers.find((x) => x.id === s.jumpServerId)?.name ?? '?' })}> ⤳</span>}
                      </div>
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
                        <Icon name="pencil" />
                      </button>
                      <button className="icon-btn" title={t("Delete")} onClick={(e) => (e.stopPropagation(), removeServer(s))}>
                        <Icon name="trash" />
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
          <button className="btn btn-xs" title={t('Keyboard shortcuts')} onClick={() => setHelpOpen(true)}>
            {fmtKey('Mod+Slash')}
          </button>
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
            <div
              key={s.sessionId}
              className={`session-tab ${s.sessionId === active && view === 'session' ? 'active' : ''} ${latest(s).color ? 'has-color' : ''}`}
              style={latest(s).color ? ({ '--server-color': serverColor(latest(s).color) } as React.CSSProperties) : undefined}
              onContextMenu={(e) => tabMenu(e, s)}
              // Middle click closes, like browser tabs.
              onAuxClick={(e) => e.button === 1 && void closeSession(s.sessionId)}
              onClick={() => {
                setView('session')
                setActive(s.sessionId)
              }}
            >
              <span className={`dot ${s.closed ? 'dot-off' : s.state === 'reconnecting' ? 'dot-warn' : 'dot-on'}`} />
              {latest(s).name}
              {latest(s).production && <span className="prod-badge small-badge">PROD</span>}
              <button className="tab-close" onClick={(e) => (e.stopPropagation(), closeSession(s.sessionId))}>
                <Icon name="x" size={13} />
              </button>
            </div>
          ))}
        </div>
        <div className="workspaces">
          {view === 'dashboard' && (
            <div className="workspace-wrap view">
              <Dashboard
                servers={servers}
                sessions={sessions}
                visible={view === 'dashboard'}
                onOpen={(sid) => {
                  setView('session')
                  setActive(sid)
                }}
                onConnect={(s) => connect(s, false)}
              />
            </div>
          )}
          {view === 'multirun' && (
            <div className="workspace-wrap view">
              <MultiRun servers={servers} sessions={sessions} onConnect={(s) => connect(s, false)} />
            </div>
          )}
          {view === 'session' && sessions.length === 0 && restoring && (
            <div className="welcome">
              <Spinner />
              <p className="muted">{t('Opening the servers from last time…')}</p>
            </div>
          )}
          {view === 'session' && sessions.length === 0 && !restoring && (
            <div className="welcome">
              <h2>{t("Connect to a server")}</h2>
              <p className="muted">{t("Pick a server on the left and press Connect (or double-click it).")}</p>
              <ul className="muted feature-list">
                <li>{t("Browse, edit, upload and download files over SFTP")}</li>
                <li>{t("Manage PM2 processes: restart, reload, stop, logs")}</li>
                <li>{t("Follow logs live and search them for errors")}</li>
                <li>{t("Full interactive terminal")}</li>
              </ul>
              <p className="muted small">{t('Press {key} to jump to anything.', { key: isMac ? '⌘K' : 'Ctrl+K' })}</p>
            </div>
          )}
          {sessions.map((s) => (
            <div key={s.sessionId} className="workspace-wrap" style={{ display: s.sessionId === active && view === 'session' ? 'flex' : 'none' }}>
              {s.state === 'reconnecting' && !s.closed && (
                <div className="banner banner-warn">
                  <Spinner />
                  {t('Connection lost. Reconnecting automatically (attempt {n})…', { n: s.attempt ?? 1 })}
                  {s.retryAt && (
                    <span className="muted small">
                      {t('next try in')} <Countdown at={s.retryAt} />
                    </span>
                  )}
                  {s.error && <span className="muted small wrap-cell">{s.error}</span>}
                  <div className="spacer" />
                  <button className="btn btn-xs" onClick={() => api.ssh.reconnectNow(s.sessionId)}>
                    {t('Retry now')}
                  </button>
                </div>
              )}
              {s.closed && (
                <div className="banner banner-error">
                  {t("Connection lost.")}
                  <button className="btn btn-xs" onClick={() => connect(s.server)}>
                    {t("Reconnect")}
                  </button>
                </div>
              )}
              <Workspace
                session={s}
                server={latest(s)}
                visible={s.sessionId === active && view === 'session'}
                request={tabRequest?.sid === s.sessionId ? tabRequest : null}
              />
            </div>
          ))}
        </div>
      </main>

      {editing && (
        <ServerForm
          server={editing === 'new' ? undefined : editing}
          groups={groupNames}
          servers={servers}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            setEditing(null)
            reload()
            toast(t('Saved {name}', { name: saved.name }), 'success')
          }}
        />
      )}
      {importing && <ImportSshConfig onClose={() => setImporting(false)} onImported={reload} />}
      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} onImported={reload} />}
      {palette && <CommandPalette items={paletteItems} onClose={() => setPalette(false)} />}
      {helpOpen && <ShortcutsHelp onClose={() => setHelpOpen(false)} />}
      {runSnippet && (
        <RunCommandModal sid={runSnippet.sid} serverId={runSnippet.serverId} initial={runSnippet.command} onClose={() => setRunSnippet(null)} />
      )}
    </div>
  )
}
