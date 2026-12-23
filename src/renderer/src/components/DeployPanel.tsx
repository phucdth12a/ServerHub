import { useCallback, useEffect, useRef, useState } from 'react'
import type { DeployEvent, DeployHistoryEntry, DeployProfile, DeployStep, Pm2Process, ReleaseList, StepStatus } from '@shared/types'
import { useT, type T } from '../i18n'
import { api, errMsg, fmtBytes, fmtDate, stripAnsi } from '../lib'
import { Modal, Spinner, useUi } from '../ui'
import { Icon } from '../icons'

const STEPS: { id: DeployStep; label: string }[] = [
  { id: 'build', label: 'Local build' },
  { id: 'upload', label: 'Upload' },
  { id: 'remote', label: 'Server commands' },
  { id: 'switch', label: 'Switch release' },
  { id: 'pm2', label: 'PM2' },
  { id: 'health', label: 'Health check' }
]

const DEFAULT_EXCLUDE = ['node_modules', '.git', '.env', '.env.*', '.DS_Store', '*.log', '.idea', '.vscode']
const EMPTY: DeployProfile = { id: '', name: '', localDir: '', remoteDir: '', exclude: DEFAULT_EXCLUDE, pm2Action: 'reload', strategy: 'inplace' }

/** Starting points for the common ways a Node app gets deployed. */
const TEMPLATES: { name: string; hint: string; p: Partial<DeployProfile> }[] = [
  { name: 'Node API', hint: 'Upload source → npm ci → pm2 reload', p: { include: [], remoteCommands: 'npm ci --omit=dev', pm2Action: 'reload' } },
  {
    name: 'Build on server',
    hint: 'Upload source → npm ci → npm run build → pm2 reload (NestJS, Next.js…)',
    p: { include: [], remoteCommands: 'npm ci\nnpm run build', pm2Action: 'reload' }
  },
  {
    name: 'Build locally',
    hint: 'npm run build here → upload dist + package files → npm ci → pm2 reload',
    p: { localBuild: 'npm run build', include: ['dist', 'package.json', 'package-lock.json'], remoteCommands: 'npm ci --omit=dev', pm2Action: 'reload' }
  },
  { name: 'Static site', hint: 'npm run build here → upload dist, no PM2', p: { localBuild: 'npm run build', include: ['dist'], remoteCommands: '', pm2Action: 'none' } }
]

interface RunState {
  runId: string
  profileId: string
  steps: Record<DeployStep, StepStatus>
  log: string
  progress?: { transferred: number; total: number; file: string }
  done?: { ok: boolean; error?: string }
}

/** Append terminal output, honouring bare \r (progress bars rewrite the current line). */
function appendTerm(buf: string, chunk: string): string {
  let out = buf
  for (const part of stripAnsi(chunk).split(/(\r\n|\r|\n)/)) {
    if (part === '\r') out = out.slice(0, out.lastIndexOf('\n') + 1)
    else if (part === '\r\n') out += '\n'
    else out += part
  }
  return out.length > 300_000 ? out.slice(-250_000) : out
}

/** 20261208-092230 → 2026-12-08 09:22:30 */
function fmtRelease(name: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(name)
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : name
}

function stepDetail(p: DeployProfile, id: DeployStep, t: T): string {
  switch (id) {
    case 'build':
      return p.source === 'git' ? t('skipped (git)') : p.localBuild || t('skipped')
    case 'upload':
      if (p.source === 'git') return `git ${p.gitRef ? `${p.gitRef} ` : ''}${p.gitRepo ?? ''}`
      return p.include?.length ? p.include.join(', ') : t('whole folder')
    case 'remote':
      return p.remoteCommands?.trim().split('\n').join(' && ') || t('skipped')
    case 'switch':
      return p.strategy === 'releases' ? t('current → new release') : t('skipped')
    case 'pm2':
      return p.pm2Action !== 'none' && p.pm2Target ? `${p.pm2Action} ${p.pm2Target}` : t('skipped')
    case 'health':
      return p.healthUrl ? `${p.healthUrl}${p.autoRollback && p.strategy === 'releases' ? ` · ${t('auto rollback')}` : ''}` : t('skipped')
  }
}

export function DeployPanel({ sid, serverId }: { sid: string; serverId: string }): React.JSX.Element {
  const t = useT()
  const { toast, ask } = useUi()
  const [profiles, setProfiles] = useState<DeployProfile[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [editing, setEditing] = useState<DeployProfile | null>(null)
  const [run, setRun] = useState<RunState | null>(null)
  const [preparing, setPreparing] = useState(false)
  const [releases, setReleases] = useState<ReleaseList | null>(null)
  const [activating, setActivating] = useState<string | null>(null)
  const [history, setHistory] = useState<DeployHistoryEntry[]>([])
  const logRef = useRef<HTMLPreElement>(null)
  const loadHistory = useCallback(async () => setHistory(await api.deploy.history(serverId)), [serverId])
  useEffect(() => {
    loadHistory()
  }, [loadHistory])

  const load = useCallback(async () => {
    const s = (await api.servers.list()).find((x) => x.id === serverId)
    const list = s?.deploys ?? []
    setProfiles(list)
    setSelected((cur) => (cur && list.some((p) => p.id === cur) ? cur : (list[0]?.id ?? null)))
  }, [serverId])

  useEffect(() => {
    load()
  }, [load])

  const current = profiles.find((p) => p.id === selected) ?? null
  const running = !!run && !run.done

  const loadReleases = useCallback(async () => {
    if (!current || current.strategy !== 'releases') return setReleases(null)
    try {
      setReleases(await api.deploy.releases(sid, serverId, current.id))
    } catch {
      setReleases(null)
    }
  }, [sid, serverId, current])

  useEffect(() => {
    loadReleases()
  }, [loadReleases])

  const persist = async (list: DeployProfile[]): Promise<void> => {
    await api.servers.setExtras(serverId, { deploys: list })
    setProfiles(list)
  }

  useEffect(
    () =>
      api.deploy.onEvent((e: DeployEvent) => {
        setRun((r) => {
          if (!r || r.runId !== e.runId) return r
          switch (e.type) {
            case 'log':
              return { ...r, log: appendTerm(r.log, e.text ?? '') }
            case 'step':
              return { ...r, steps: { ...r.steps, [e.step!]: e.status! } }
            case 'progress':
              return { ...r, progress: { transferred: e.transferred ?? 0, total: e.total ?? 0, file: e.text ?? '' } }
            case 'done':
              return { ...r, done: { ok: !!e.ok, error: e.error } }
          }
          return r
        })
        if (e.type === 'done') {
          toast(e.ok ? t('Deploy finished') : t('Deploy failed: {error}', { error: e.error ?? '' }), e.ok ? 'success' : 'error')
          loadReleases()
          loadHistory()
        }
      }),
    [toast, t, loadReleases, loadHistory]
  )

  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [run?.log])

  const start = async (p: DeployProfile): Promise<void> => {
    setPreparing(true)
    let preview
    try {
      preview = await api.deploy.preview(sid, serverId, p.id)
    } catch (e) {
      setPreparing(false)
      return toast(errMsg(e), 'error')
    }
    setPreparing(false)
    const dest = p.strategy === 'releases' ? `${p.remoteDir}/releases/…` : p.remoteDir
    const lines = [
      p.localBuild && !preview.git && `• ${t('Run locally')}: ${p.localBuild}`,
      preview.git
        ? `• git: ${preview.git} → ${dest}`
        : `• ${t('Upload {n} files ({size}) → {dir}', { n: preview.files, size: fmtBytes(preview.bytes), dir: dest })}`,
      p.remoteCommands?.trim() && `• ${t('On server')}: ${p.remoteCommands.trim().split('\n').join(' && ')}`,
      p.strategy === 'releases' && `• ${t('Point {dir}/current at the new release', { dir: p.remoteDir })}`,
      p.pm2Action !== 'none' && p.pm2Target && `• pm2 ${p.pm2Action} ${p.pm2Target}`,
      p.healthUrl && `• ${t('Check {url}', { url: p.healthUrl })}${p.autoRollback && p.strategy === 'releases' ? ` (${t('roll back if it fails')})` : ''}`
    ].filter(Boolean) as string[]
    if (preview.warning) lines.push('', `⚠ ${preview.warning}`)
    if (preview.deletions.length) {
      lines.push(
        '',
        t('⚠ {n} file(s) on the server will be DELETED because they no longer exist locally:', { n: preview.deletions.length }),
        ...preview.deletions.slice(0, 15).map((d) => `   - ${d}`),
        ...(preview.deletions.length > 15 ? [`   … ${t('and {n} more', { n: preview.deletions.length - 15 })}`] : [])
      )
    }
    const ok = await ask({
      title: t('Deploy "{name}"?', { name: p.name }),
      message: lines.join('\n'),
      confirmText: preview.deletions.length ? t('Deploy and delete') : t('Deploy'),
      danger: preview.deletions.length > 0
    })
    if (!ok) return
    try {
      const runId = await api.deploy.start(sid, serverId, p.id)
      setRun({ runId, profileId: p.id, steps: { build: 'pending', upload: 'pending', remote: 'pending', switch: 'pending', pm2: 'pending', health: 'pending' }, log: '' })
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const activate = async (p: DeployProfile, name: string): Promise<void> => {
    const ok = await ask({
      title: t('Switch to release {name}?', { name: fmtRelease(name) }),
      message:
        t('{dir}/current will point to this release.', { dir: p.remoteDir }) +
        (p.pm2Action !== 'none' && p.pm2Target ? '\n' + t('Then: pm2 {action} {app}', { action: p.pm2Action ?? 'reload', app: p.pm2Target }) : ''),
      confirmText: t('Switch')
    })
    if (!ok) return
    setActivating(name)
    try {
      const r = await api.deploy.activate(sid, serverId, p.id, name)
      if (r.code === 0) toast(t('Now running release {name}', { name: fmtRelease(name) }), 'success')
      else toast(stripAnsi(r.stderr || r.stdout), 'error')
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setActivating(null)
      loadReleases()
    }
  }

  const remove = async (p: DeployProfile): Promise<void> => {
    const ok = await ask({
      title: t('Delete deploy profile'),
      message: t('Delete "{name}"? Nothing on the server is touched.', { name: p.name }),
      confirmText: t('Delete'),
      danger: true
    })
    if (ok) persist(profiles.filter((x) => x.id !== p.id))
  }

  return (
    <div className="deploy">
      <aside className="deploy-list">
        <div className="deploy-list-head">
          <b>{t('Deploy profiles')}</b>
          <button className="btn btn-xs btn-primary" onClick={() => setEditing(EMPTY)}>
            <Icon name="plus" /> {t('New')}
          </button>
        </div>
        {profiles.length === 0 && <div className="muted small pad">{t('No deploy profiles for this server yet.')}</div>}
        {profiles.map((p) => (
          <div key={p.id} className={`deploy-item ${p.id === selected ? 'active' : ''}`} onClick={() => setSelected(p.id)}>
            <div className="server-name">
              {p.name} {p.strategy === 'releases' && <span className="badge">{t('releases')}</span>}
            </div>
            <div className="server-host">→ {p.remoteDir}</div>
          </div>
        ))}
      </aside>

      <div className="deploy-main">
        {!current ? (
          <div className="empty">
            <p>{t('A deploy profile describes how this app is shipped to this server: build, upload, server commands, PM2.')}</p>
            <button className="btn btn-primary" onClick={() => setEditing(EMPTY)}>
              {t('Create a deploy profile')}
            </button>
          </div>
        ) : (
          <>
            <div className="deploy-head">
              <div>
                <h3>{current.name}</h3>
                <div className="muted small mono">
                  {current.source === 'git' ? `git ${current.gitRepo}${current.gitRef ? ` @ ${current.gitRef}` : ''}` : current.localDir} → {current.remoteDir}
                </div>
              </div>
              <div className="spacer" />
              <button className="btn btn-sm" disabled={running} onClick={() => setEditing(current)}>
                {t('Edit')}
              </button>
              <button className="btn btn-sm" disabled={running} onClick={() => setEditing({ ...current, id: '', name: `${current.name} copy` })}>
                {t('Duplicate')}
              </button>
              <button className="btn btn-sm btn-danger" disabled={running} onClick={() => remove(current)}>
                {t('Delete')}
              </button>
              {running && run?.profileId === current.id ? (
                <button className="btn btn-danger" onClick={() => api.deploy.cancel(run.runId)}>
                  <Icon name="stop" /> {t('Cancel')}
                </button>
              ) : (
                <button className="btn btn-primary" disabled={running || preparing} onClick={() => start(current)}>
                  {preparing ? <Spinner /> : '🚀'} {t('Deploy')}
                </button>
              )}
            </div>

            <div className="deploy-steps">
              {STEPS.map((s, i) => {
                const st: StepStatus = run && run.profileId === current.id ? run.steps[s.id] : 'pending'
                return (
                  <div key={s.id} className={`deploy-step step-${st}`}>
                    <span className="step-icon">
                      {st === 'running' ? <Spinner /> : st === 'ok' ? '✔' : st === 'failed' ? '✖' : st === 'skipped' ? '–' : i + 1}
                    </span>
                    <div>
                      <div className="step-label">{t(s.label)}</div>
                      <div className="muted small mono step-detail">{stepDetail(current, s.id, t)}</div>
                      {s.id === 'upload' && st === 'running' && run?.progress && (
                        <>
                          <div className="meter">
                            <div className="meter-fill" style={{ width: `${run.progress.total ? (run.progress.transferred / run.progress.total) * 100 : 0}%` }} />
                          </div>
                          <div className="muted small">
                            {fmtBytes(run.progress.transferred)} / {fmtBytes(run.progress.total)}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="deploy-body">
              <div className="deploy-log-wrap">
                {run && run.profileId === current.id ? (
                  <>
                    {run.done && (
                      <div className={`banner ${run.done.ok ? 'banner-ok' : 'banner-error'}`}>
                        {run.done.ok ? `✔ ${t('Deploy finished')}` : `✖ ${run.done.error}`}
                      </div>
                    )}
                    <pre className="pre deploy-log" ref={logRef}>
                      {run.log || t('Starting…')}
                    </pre>
                  </>
                ) : (
                  <div className="muted small">
                    {current.strategy === 'releases'
                      ? t('Each deploy goes to a new folder in releases/ and {dir}/current is switched only when every step succeeds. Start the PM2 app from the current folder, e.g. pm2 start {dir}/current/dist/main.js', { dir: current.remoteDir })
                      : current.deleteRemoved
                        ? t('Files on the server that no longer exist locally are deleted (except skipped ones). You will see the list before anything is deleted.')
                        : t('Uploads overwrite files on the server but never delete files that no longer exist locally. Skipped files (like .env) stay untouched on the server.')}
                  </div>
                )}
              </div>

              <div className="deploy-side">
                {current.strategy === 'releases' && (
                  <div className="releases">
                    <div className="releases-head">
                      <b>{t('Releases')}</b>
                      <button className="icon-btn" title={t('Refresh')} onClick={loadReleases}>
                        <Icon name="refresh" />
                      </button>
                    </div>
                    {!releases?.releases.length && <div className="muted small">{t('No releases yet.')}</div>}
                    {releases?.releases.map((r) => {
                      const live = r === releases.current
                      return (
                        <div key={r} className={`release ${live ? 'live' : ''}`}>
                          <span className="mono small">{fmtRelease(r)}</span>
                          {live ? (
                            <span className="badge badge-online">{t('running')}</span>
                          ) : (
                            <button className="btn btn-xs" disabled={running || !!activating} onClick={() => activate(current, r)}>
                              {activating === r ? <Spinner /> : r < (releases.current ?? '') ? `↶ ${t('Rollback')}` : t('Activate')}
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
                <div className="releases">
                  <div className="releases-head">
                    <b>{t('History')}</b>
                    <button className="icon-btn" title={t('Refresh')} onClick={loadHistory}>
                      <Icon name="refresh" />
                    </button>
                  </div>
                  {!history.length && <div className="muted small">{t('No deploys yet.')}</div>}
                  {history.slice(0, 30).map((h) => (
                    <div key={h.id} className="release history-row" title={[h.source, h.error].filter(Boolean).join('\n')}>
                      <span className={h.ok ? 'ok' : 'bad'}>{h.ok ? '✔' : '✖'}</span>
                      <div className="history-main">
                        <div className="small">
                          <b>{h.name}</b> <span className="muted">{fmtDate(h.startedAt)}</span>
                        </div>
                        <div className="muted small">
                          {(h.ms / 1000).toFixed(0)}s{h.release ? ` · ${fmtRelease(h.release)}` : ''}
                          {h.rolledBack && <span className="warn"> · {t('rolled back')}</span>}
                        </div>
                        {h.error && <div className="bad small wrap-cell">{h.error}</div>}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </>
        )}
      </div>

      {editing && (
        <DeployForm
          sid={sid}
          initial={editing}
          onClose={() => setEditing(null)}
          onSave={async (p) => {
            const exists = !!p.id && profiles.some((x) => x.id === p.id)
            const saved = exists ? p : { ...p, id: crypto.randomUUID() }
            await persist(exists ? profiles.map((x) => (x.id === p.id ? saved : x)) : [...profiles, saved])
            setSelected(saved.id)
            setEditing(null)
            toast(t('Deploy profile saved'), 'success')
          }}
        />
      )}
    </div>
  )
}

function DeployForm(props: { sid: string; initial: DeployProfile; onClose: () => void; onSave: (p: DeployProfile) => void }): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const i = props.initial
  const [f, setF] = useState({
    name: i.name,
    localDir: i.localDir,
    localBuild: i.localBuild ?? '',
    include: (i.include ?? []).join('\n'),
    exclude: (i.exclude ?? DEFAULT_EXCLUDE).join('\n'),
    remoteDir: i.remoteDir,
    remoteCommands: i.remoteCommands ?? '',
    pm2Action: i.pm2Action ?? 'reload',
    pm2Target: i.pm2Target ?? '',
    strategy: i.strategy ?? 'inplace',
    keepReleases: String(i.keepReleases ?? 5),
    sharedPaths: (i.sharedPaths ?? ['.env']).join('\n'),
    deleteRemoved: i.deleteRemoved ?? false,
    source: i.source ?? 'local',
    gitRepo: i.gitRepo ?? '',
    gitRef: i.gitRef ?? '',
    healthUrl: i.healthUrl ?? '',
    healthTimeout: String(i.healthTimeout ?? 30),
    autoRollback: i.autoRollback ?? true
  })
  const git = f.source === 'git'
  const [procs, setProcs] = useState<Pm2Process[]>([])
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setF((x) => ({ ...x, [k]: e.target.value }))

  useEffect(() => {
    api.pm2.list(props.sid).then(setProcs).catch(() => setProcs([]))
  }, [props.sid])

  // Picking a PM2 app fills the remote folder from its working directory when empty.
  const pickTarget = (name: string): void => {
    const p = procs.find((x) => x.name === name)
    const cwd = p?.cwd?.replace(/\/current$/, '') ?? ''
    setF((x) => ({ ...x, pm2Target: name, remoteDir: x.remoteDir || cwd }))
  }

  const applyTemplate = (tp: Partial<DeployProfile>): void =>
    setF((x) => ({
      ...x,
      localBuild: tp.localBuild ?? '',
      include: (tp.include ?? []).join('\n'),
      remoteCommands: tp.remoteCommands ?? '',
      pm2Action: tp.pm2Action ?? 'reload'
    }))

  const save = (): void => {
    if (!f.name.trim()) return toast(t('Give the profile a name'), 'error')
    if (!git && !f.localDir.trim()) return toast(t('Choose the local project folder'), 'error')
    if (git && !f.gitRepo.trim()) return toast(t('Enter the git repository URL'), 'error')
    if (f.healthUrl.trim() && !/^https?:\/\//.test(f.healthUrl.trim())) return toast(t('The health check URL must start with http:// or https://'), 'error')
    const remoteDir = f.remoteDir.trim().replace(/\/+$/, '')
    if (!remoteDir.startsWith('/')) return toast(t('Remote folder must be an absolute path, e.g. /var/www/app or /home/ubuntu/app'), 'error')
    if (remoteDir.split('/').filter(Boolean).length < 2) return toast(t('Use a dedicated folder (at least two levels deep, e.g. /var/www/app)'), 'error')
    if (f.pm2Action !== 'none' && !f.pm2Target.trim()) return toast(t('Choose the PM2 app, or set PM2 action to "Do nothing"'), 'error')
    const lines = (s: string): string[] => s.split('\n').map((x) => x.trim()).filter(Boolean)
    props.onSave({
      id: i.id,
      name: f.name.trim(),
      localDir: f.localDir.trim(),
      localBuild: f.localBuild.trim() || undefined,
      include: lines(f.include),
      exclude: lines(f.exclude),
      remoteDir,
      remoteCommands: f.remoteCommands.trim() || undefined,
      pm2Action: f.pm2Action as DeployProfile['pm2Action'],
      pm2Target: f.pm2Target.trim() || undefined,
      strategy: f.strategy as DeployProfile['strategy'],
      keepReleases: Math.max(1, Math.min(50, Number(f.keepReleases) || 5)),
      sharedPaths: lines(f.sharedPaths),
      deleteRemoved: f.strategy === 'inplace' && f.deleteRemoved && !git,
      source: git ? 'git' : 'local',
      gitRepo: f.gitRepo.trim() || undefined,
      gitRef: f.gitRef.trim() || undefined,
      healthUrl: f.healthUrl.trim() || undefined,
      healthTimeout: Math.max(5, Math.min(600, Number(f.healthTimeout) || 30)),
      autoRollback: f.autoRollback
    })
  }

  const releases = f.strategy === 'releases'

  return (
    <Modal
      title={i.id ? t('Edit {name}', { name: i.name }) : t('New deploy profile')}
      onClose={props.onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={props.onClose}>
            {t('Cancel')}
          </button>
          <button className="btn btn-primary" onClick={save}>
            {t('Save')}
          </button>
        </>
      }
    >
      {!i.id && (
        <div className="templates">
          <span className="muted small">{t('Start from:')}</span>
          {TEMPLATES.map((tp) => (
            <button key={tp.name} className="chip" title={t(tp.hint)} onClick={() => applyTemplate(tp.p)}>
              {t(tp.name)}
            </button>
          ))}
        </div>
      )}
      <div className="form-grid">
        <label className="span-2">
          {t('Name')}
          <input className="input" autoFocus value={f.name} onChange={set('name')} placeholder="API production" />
        </label>

        <div className="span-2">
          <div className="seg seg-sm">
            <button className={!git ? 'active' : ''} onClick={() => setF((x) => ({ ...x, source: 'local' }))}>
              {t('Upload from this computer')}
            </button>
            <button className={git ? 'active' : ''} onClick={() => setF((x) => ({ ...x, source: 'git' }))}>
              {t('Pull from git on the server')}
            </button>
          </div>
        </div>
        {git && (
          <>
            <label>
              {t('Repository')}
              <input className="input mono" value={f.gitRepo} onChange={set('gitRepo')} placeholder="git@github.com:me/api.git" />
            </label>
            <label>
              {t('Branch or tag')} <em className="muted">{t('(empty = default branch)')}</em>
              <input className="input mono" value={f.gitRef} onChange={set('gitRef')} placeholder="main" />
            </label>
            <p className="span-2 muted small">
              {t('The server clones the repository itself, so it needs access: for a private repo add a deploy key (the server\'s SSH public key) to the repository. Build on the server with the commands in step 3, e.g. npm ci && npm run build.')}
            </p>
          </>
        )}
        {!git && (
          <>
            <div className="span-2 form-section">1 · {t('On this machine')}</div>
            <label className="span-2">
              {t('Project folder')}
              <div className="input-row">
                <input className="input mono" value={f.localDir} onChange={set('localDir')} placeholder="/Users/me/projects/api" />
                <button
                  className="btn"
                  onClick={async () => {
                    const [d] = await api.local.pick(true)
                    if (d) setF((x) => ({ ...x, localDir: d, name: x.name || d.split(/[\\/]/).pop() || '' }))
                  }}
                >
                  {t('Browse…')}
                </button>
              </div>
            </label>
            <label className="span-2">
              {t('Build command')} <em className="muted">{t('(optional, runs in the project folder before upload)')}</em>
              <input className="input mono" value={f.localBuild} onChange={set('localBuild')} placeholder="npm run build" />
            </label>

            <div className="span-2 form-section">2 · {t('Upload')}</div>
            <label>
              {t('Upload only')} <em className="muted">{t('(one per line, empty = whole folder)')}</em>
              <textarea className="input mono" rows={5} value={f.include} onChange={set('include')} placeholder={'dist\npackage.json\npackage-lock.json'} />
            </label>
            <label>
              {t('Skip')} <em className="muted">{t('(names or globs)')}</em>
              <textarea className="input mono" rows={5} value={f.exclude} onChange={set('exclude')} />
            </label>
          </>
        )}
        <label className="span-2">
          {t('Remote folder')}
          <input className="input mono" value={f.remoteDir} onChange={set('remoteDir')} placeholder="/var/www/api" />
        </label>
        <div className="span-2">
          <div className="seg seg-sm">
            <button className={!releases ? 'active' : ''} onClick={() => setF((x) => ({ ...x, strategy: 'inplace' }))}>
              {t('Overwrite in place')}
            </button>
            <button className={releases ? 'active' : ''} onClick={() => setF((x) => ({ ...x, strategy: 'releases' }))}>
              {t('Releases (with rollback)')}
            </button>
          </div>
        </div>
        {releases ? (
          <>
            <div className="span-2 muted small hint-box">
              {t('Layout on the server:')}
              <pre className="mono">
                {`${f.remoteDir || '/var/www/app'}/\n  releases/20261208-092230/   ← ${t('one folder per deploy')}\n  current → releases/…        ← ${t('the live version')}\n  shared/.env                 ← ${t('kept across deploys')}`}
              </pre>
              {t('Start your PM2 app from the current folder: pm2 start {dir}/current/dist/main.js --name app', { dir: f.remoteDir || '/var/www/app' })}
            </div>
            <label>
              {t('Shared paths')} <em className="muted">{t('(kept in shared/, linked into every release)')}</em>
              <textarea className="input mono" rows={3} value={f.sharedPaths} onChange={set('sharedPaths')} placeholder={'.env\nuploads\nlogs'} />
            </label>
            <label>
              {t('Releases to keep')}
              <input className="input" type="number" min={1} max={50} value={f.keepReleases} onChange={set('keepReleases')} />
            </label>
          </>
        ) : git ? null : (
          <label className="span-2 check check-block">
            <input type="checkbox" checked={f.deleteRemoved} onChange={(e) => setF((x) => ({ ...x, deleteRemoved: e.target.checked }))} />
            <span>
              {t('Delete files on the server that no longer exist locally')}
              <em className="muted"> {t('(like rsync --delete; skipped paths are never deleted; you will see the list first)')}</em>
            </span>
          </label>
        )}

        <div className="span-2 form-section">3 · {t('On the server (optional)')}</div>
        <label className="span-2">
          {t('Commands')} <em className="muted">{t('(one per line, run in the uploaded folder, stops at the first failure)')}</em>
          <textarea className="input mono" rows={3} value={f.remoteCommands} onChange={set('remoteCommands')} placeholder={'npm ci --omit=dev\nnpx prisma migrate deploy'} />
        </label>

        <div className="span-2 form-section">4 · PM2</div>
        <label>
          {t('Action')}
          <select className="input" value={f.pm2Action} onChange={set('pm2Action')}>
            <option value="reload">{t('Reload (zero-downtime in cluster mode)')}</option>
            <option value="restart">{t('Restart')}</option>
            <option value="none">{t('Do nothing')}</option>
          </select>
        </label>
        <label>
          {t('App')}
          <input className="input" list="pm2-apps" value={f.pm2Target} disabled={f.pm2Action === 'none'} onChange={(e) => pickTarget(e.target.value)} placeholder="app" />
          <datalist id="pm2-apps">
            {procs.map((p) => (
              <option key={p.pm_id} value={p.name}>
                {p.cwd}
              </option>
            ))}
          </datalist>
        </label>

        <div className="span-2 form-section">5 · {t('Health check (optional)')}</div>
        <label>
          {t('URL, requested from the server')}
          <input className="input mono" value={f.healthUrl} onChange={set('healthUrl')} placeholder="http://127.0.0.1:3000/health" />
        </label>
        <label>
          {t('Keep trying for (seconds)')}
          <input className="input" type="number" min={5} max={600} value={f.healthTimeout} onChange={set('healthTimeout')} />
        </label>
        {releases && (
          <label className="span-2 check check-block">
            <input type="checkbox" checked={f.autoRollback} onChange={(e) => setF((x) => ({ ...x, autoRollback: e.target.checked }))} />
            {t('If the check fails, switch back to the previous release automatically')}
          </label>
        )}
      </div>
    </Modal>
  )
}
