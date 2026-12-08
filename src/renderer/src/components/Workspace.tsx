import { useState } from 'react'
import type { OpenSession } from '../App'
import { DeployPanel } from './DeployPanel'
import { FileBrowser } from './FileBrowser'
import { useT } from '../i18n'
import { LogsPanel, type LogSource } from './LogsPanel'
import { NginxPanel } from './NginxPanel'
import { Overview } from './Overview'
import { Pm2Panel } from './Pm2Panel'
import { TerminalPanel } from './TerminalPanel'

type Tab = 'overview' | 'files' | 'pm2' | 'deploy' | 'nginx' | 'logs' | 'terminal'

const TABS: { id: Tab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'files', label: 'Files' },
  { id: 'pm2', label: 'PM2' },
  { id: 'deploy', label: 'Deploy' },
  { id: 'nginx', label: 'Nginx' },
  { id: 'logs', label: 'Logs' },
  { id: 'terminal', label: 'Terminal' }
]

export function Workspace({ session, visible }: { session: OpenSession; visible: boolean }): React.JSX.Element {
  const t = useT()
  const [tab, setTab] = useState<Tab>('files')
  // Panels are mounted on first visit and then kept alive so their state survives tab switches.
  const [mounted, setMounted] = useState<Set<Tab>>(new Set(['files']))
  const [logSource, setLogSource] = useState<LogSource | null>(null)
  const [terminalCwd, setTerminalCwd] = useState<{ cwd: string; n: number } | null>(null)

  const go = (t: Tab): void => {
    setTab(t)
    setMounted((m) => (m.has(t) ? m : new Set(m).add(t)))
  }

  const sid = session.sessionId
  const startPath = session.server.defaultPath || session.home

  return (
    <div className="workspace">
      <nav className="ws-tabs">
        {TABS.map((x) => (
          <button key={x.id} className={tab === x.id ? 'active' : ''} onClick={() => go(x.id)}>
            {t(x.label)}
          </button>
        ))}
        <span className="ws-host muted">
          {session.server.username}@{session.server.host}
        </span>
      </nav>
      <div className="ws-body">
        {mounted.has('overview') && (
          <section hidden={tab !== 'overview'}>
            <Overview sid={sid} active={tab === 'overview' && visible} />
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
        {mounted.has('logs') && (
          <section hidden={tab !== 'logs'}>
            <LogsPanel sid={sid} source={logSource} onSourceChange={setLogSource} />
          </section>
        )}
        {mounted.has('terminal') && (
          <section hidden={tab !== 'terminal'}>
            <TerminalPanel sid={sid} visible={tab === 'terminal' && visible} openAt={terminalCwd} />
          </section>
        )}
      </div>
    </div>
  )
}
