import { useEffect, useMemo, useRef, useState } from 'react'
import type { ServerProfile } from '@shared/types'
import type { OpenSession } from '../App'
import { serverColor } from '../lib'
import { BackupsPanel } from './BackupsPanel'
import { DeployPanel } from './DeployPanel'
import { FileBrowser } from './FileBrowser'
import { useT } from '../i18n'
import { Modal, ServerScope, useUi } from '../ui'
import { HistoryPanel } from './HistoryPanel'
import { LogsPanel, type LogSource } from './LogsPanel'
import { NginxPanel } from './NginxPanel'
import { Overview } from './Overview'
import { Pm2Panel } from './Pm2Panel'
import { ServicesPanel } from './ServicesPanel'
import { TerminalPanel } from './TerminalPanel'
import { TunnelsPanel } from './TunnelsPanel'
import { Icon } from '../icons'

export type Tab = 'overview' | 'files' | 'pm2' | 'deploy' | 'backups' | 'nginx' | 'services' | 'tunnels' | 'logs' | 'terminal' | 'history'

export const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'files', label: 'Files' },
  { id: 'pm2', label: 'PM2' },
  { id: 'deploy', label: 'Deploy' },
  { id: 'backups', label: 'Backups' },
  { id: 'nginx', label: 'Nginx' },
  { id: 'services', label: 'Services' },
  { id: 'tunnels', label: 'Tunnels' },
  { id: 'logs', label: 'Logs' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'history', label: 'History' }
]

export const hiddenTabsKey = (serverId: string): string => `serverhub.hiddenTabs.${serverId}`
export const tabKeyOf = (serverId: string): string => `serverhub.tab.${serverId}`

export function readHiddenTabs(serverId: string): Tab[] {
  try {
    const v = JSON.parse(localStorage.getItem(hiddenTabsKey(serverId)) ?? '[]')
    return Array.isArray(v) ? v.filter((x) => TABS.some((y) => y.id === x)) : []
  } catch {
    return []
  }
}

/** The tabs in the tab bar, in order: hidden ones left out unless open. ⌘⌥1… count these. */
export function shownTabs(serverId: string, hidden = readHiddenTabs(serverId), current = localStorage.getItem(tabKeyOf(serverId))): typeof TABS {
  return TABS.filter((x) => !hidden.includes(x.id) || x.id === current)
}

export function Workspace({
  session,
  server,
  visible,
  request
}: {
  session: OpenSession
  /** The server as saved now (color, production flag… edited after connecting). */
  server: ServerProfile
  visible: boolean
  /** Switch to a tab from outside (command palette); n changes on every request. */
  request?: { tab: Tab; n: number } | null
}): React.JSX.Element {
  const t = useT()
  const tabKey = tabKeyOf(session.server.id)
  // Each server opens on the tab it was last left on.
  const [tab, setTab] = useState<Tab>(() => {
    const saved = localStorage.getItem(tabKey) as Tab | null
    return saved && TABS.some((x) => x.id === saved) ? saved : 'files'
  })
  // Panels are mounted on first visit and then kept alive so their state survives tab switches.
  const [mounted, setMounted] = useState<Set<Tab>>(() => new Set([tab]))
  const [logSource, setLogSource] = useState<LogSource | null>(null)
  const [terminalCwd, setTerminalCwd] = useState<{ cwd: string; n: number } | null>(null)

  // Tabs this server does not need (e.g. PM2 on a server without Node) are hidden, still reachable from ⋯.
  const hiddenKey = hiddenTabsKey(session.server.id)
  const [hidden, setHidden] = useState<Tab[]>(() => readHiddenTabs(session.server.id))
  const [customizing, setCustomizing] = useState(false)
  const { menu } = useUi()
  const saveHidden = (next: Tab[]): void => {
    localStorage.setItem(hiddenKey, JSON.stringify(next))
    setHidden(next)
  }
  const shown = shownTabs(session.server.id, hidden, tab)
  const more = TABS.filter((x) => hidden.includes(x.id) && x.id !== tab)
  const tabMenu = (e: React.MouseEvent, id?: Tab): void =>
    menu(e, [
      id && id !== tab && { label: t('Hide this tab'), onClick: () => saveHidden([...hidden, id]) },
      id && hidden.includes(id) && { label: t('Show this tab'), onClick: () => saveHidden(hidden.filter((x) => x !== id)) },
      { label: t('Choose tabs…'), onClick: () => setCustomizing(true) },
      hidden.length > 0 && { label: t('Show all tabs'), onClick: () => saveHidden([]) }
    ])

  const go = (t: Tab): void => {
    setTab(t)
    localStorage.setItem(tabKey, t)
    setMounted((m) => (m.has(t) ? m : new Set(m).add(t)))
  }

  const lastRequest = useRef(0)
  useEffect(() => {
    if (request && request.n !== lastRequest.current) {
      lastRequest.current = request.n
      go(request.tab)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request])

  const sid = session.sessionId
  const startPath = session.server.defaultPath || session.home

  const scope = useMemo(() => ({ name: server.name, production: !!server.production }), [server.name, server.production])
  const color = serverColor(server.color)
  return (
    <ServerScope.Provider value={scope}>
    <div className={`workspace ${color ? 'has-color' : ''}`} style={color ? ({ '--server-color': color } as React.CSSProperties) : undefined}>
      <nav className="ws-tabs" onContextMenu={(e) => e.target === e.currentTarget && tabMenu(e)}>
        <div className="ws-tab-list">
          {shown.map((x) => (
            <button
              key={x.id}
              className={`${tab === x.id ? 'active' : ''} ${hidden.includes(x.id) ? 'is-hidden' : ''}`}
              onClick={() => go(x.id)}
              onContextMenu={(e) => {
                e.stopPropagation()
                tabMenu(e, x.id)
              }}
            >
              {t(x.label)}
            </button>
          ))}
          <button
            className="ws-more"
            title={t('More tabs')}
            onClick={(e) =>
              menu(e, [
                ...more.map((x) => ({ label: t(x.label), onClick: () => go(x.id) })),
                more.length > 0 && '-',
                { label: t('Choose tabs…'), onClick: () => setCustomizing(true) }
              ])
            }
          >
            <Icon name="more" size={16} />{more.length > 0 && <span className="ws-more-n">{more.length}</span>}
          </button>
        </div>
        <span className="ws-host muted">
          {server.production && <span className="prod-badge">PRODUCTION</span>} {session.server.username}@{session.server.host}
        </span>
      </nav>
      {customizing && (
        <Modal title={t('Tabs of {name}', { name: session.server.name })} onClose={() => setCustomizing(false)}>
          <p className="muted small">{t('Hidden tabs stay one click away in the ⋯ menu.')}</p>
          <div className="tab-choices">
            {TABS.map((x) => (
              <label key={x.id} className="check">
                <input
                  type="checkbox"
                  checked={!hidden.includes(x.id)}
                  disabled={x.id === 'files'}
                  onChange={(e) => saveHidden(e.target.checked ? hidden.filter((y) => y !== x.id) : [...hidden, x.id])}
                />
                {t(x.label)}
              </label>
            ))}
          </div>
        </Modal>
      )}
      <div className="ws-body">
        {mounted.has('overview') && (
          <section hidden={tab !== 'overview'}>
            <Overview sid={sid} serverId={session.server.id} active={tab === 'overview' && visible} notes={session.server.notes} />
          </section>
        )}
        {mounted.has('files') && (
          <section hidden={tab !== 'files'}>
            <FileBrowser
              sid={sid}
              serverId={session.server.id}
              startPath={startPath}
              onOpenLog={(path, isDir) => {
                setLogSource(isDir ? { label: path, files: [], dir: path } : { label: path, files: [path] })
                go('logs')
              }}
              onOpenTerminal={(cwd) => {
                setTerminalCwd((p) => ({ cwd, n: (p?.n ?? 0) + 1 }))
                go('terminal')
              }}
            />
          </section>
        )}
        {mounted.has('pm2') && (
          <section hidden={tab !== 'pm2'}>
            <Pm2Panel
              sid={sid}
              serverId={session.server.id}
              active={tab === 'pm2' && visible}
              onOpenLogs={(src) => {
                setLogSource(src)
                go('logs')
              }}
            />
          </section>
        )}
        {mounted.has('deploy') && (
          <section hidden={tab !== 'deploy'}>
            <DeployPanel sid={sid} serverId={session.server.id} />
          </section>
        )}
        {mounted.has('backups') && (
          <section hidden={tab !== 'backups'}>
            <BackupsPanel serverId={session.server.id} server={session.server} />
          </section>
        )}
        {mounted.has('nginx') && (
          <section hidden={tab !== 'nginx'}>
            <NginxPanel
              sid={sid}
              active={tab === 'nginx' && visible}
              onOpenLogs={(src) => {
                setLogSource(src)
                go('logs')
              }}
            />
          </section>
        )}
        {mounted.has('services') && (
          <section hidden={tab !== 'services'}>
            <ServicesPanel sid={sid} serverId={session.server.id} active={tab === 'services' && visible} />
          </section>
        )}
        {mounted.has('tunnels') && (
          <section hidden={tab !== 'tunnels'}>
            <TunnelsPanel sid={sid} serverId={session.server.id} active={tab === 'tunnels' && visible} />
          </section>
        )}
        {mounted.has('history') && (
          <section hidden={tab !== 'history'}>
            <HistoryPanel serverId={session.server.id} active={tab === 'history' && visible} />
          </section>
        )}
        {mounted.has('logs') && (
          <section hidden={tab !== 'logs'}>
            <LogsPanel sid={sid} serverId={session.server.id} source={logSource} onSourceChange={setLogSource} />
          </section>
        )}
        {mounted.has('terminal') && (
          <section hidden={tab !== 'terminal'}>
            <TerminalPanel sid={sid} serverId={session.server.id} visible={tab === 'terminal' && visible} openAt={terminalCwd} />
          </section>
        )}
      </div>
    </div>
    </ServerScope.Provider>
  )
}
