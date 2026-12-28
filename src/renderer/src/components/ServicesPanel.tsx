import { useCallback, useEffect, useMemo, useState } from 'react'
import type { DockerContainer, DockerProject, FirewallStatus, NginxResult, PortInfo, ProcessInfo, ServiceUnit } from '@shared/types'
import { api, errMsg, fmtBytes, fmtDate, stripAnsi } from '../lib'
import { DEFAULT_PLAN, describe, expand, nextRuns, parseCrontab, planOf, planSchedule, serializeCrontab, type CronRow, type Plan, type Repeat } from '../cron'
import { Modal, Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { Icon } from '../icons'
import { SshKeysPanel } from './SshKeysPanel'

type Mode = 'systemd' | 'docker' | 'cron' | 'ports' | 'processes' | 'firewall' | 'keys'
const MODE_KEY = 'serverhub.servicesMode'

/** systemd services, Docker containers / compose projects, the user's crontab, listening ports and processes. */
export function ServicesPanel({ sid, serverId, active }: { sid: string; serverId: string; active: boolean }): React.JSX.Element {
  const t = useT()
  const [mode, setMode] = useState<Mode>(() => (localStorage.getItem(MODE_KEY) as Mode | null) ?? 'systemd')
  const pick = (m: Mode): void => {
    localStorage.setItem(MODE_KEY, m)
    setMode(m)
  }
  return (
    <div className="panel-pad services">
      <div className="toolbar">
        <div className="seg">
          <button className={mode === 'systemd' ? 'active' : ''} onClick={() => pick('systemd')}>
            systemd
          </button>
          <button className={mode === 'docker' ? 'active' : ''} onClick={() => pick('docker')}>
            Docker
          </button>
          <button className={mode === 'cron' ? 'active' : ''} onClick={() => pick('cron')}>
            {t('Cron jobs')}
          </button>
          <button className={mode === 'ports' ? 'active' : ''} onClick={() => pick('ports')}>
            {t('Ports')}
          </button>
          <button className={mode === 'processes' ? 'active' : ''} onClick={() => pick('processes')}>
            {t('Processes')}
          </button>
          <button className={mode === 'firewall' ? 'active' : ''} onClick={() => pick('firewall')}>
            {t('Firewall')}
          </button>
          <button className={mode === 'keys' ? 'active' : ''} onClick={() => pick('keys')}>
            {t('SSH keys')}
          </button>
        </div>
      </div>
      {mode === 'systemd' && <Systemd sid={sid} />}
      {mode === 'docker' && <Docker sid={sid} />}
      {mode === 'cron' && <Cron sid={sid} />}
      {mode === 'ports' && <Ports sid={sid} serverId={serverId} />}
      {mode === 'processes' && <Processes sid={sid} active={active} />}
      {mode === 'firewall' && <Firewall sid={sid} />}
      {mode === 'keys' && <SshKeysPanel sid={sid} />}
    </div>
  )
}

/** Result of the last action, shown under the list. */
function Output({ res, onClose }: { res: (NginxResult & { title: string }) | null; onClose: () => void }): React.JSX.Element | null {
  const t = useT()
  if (!res) return null
  return (
    <div className={`output-panel ${res.ok ? '' : 'is-error'}`}>
      <div className="output-head">
        <b className={res.ok ? 'ok' : 'bad'}>{res.ok ? '✔' : '✖'}</b> <span className="mono small">{res.title}</span>
        <div className="spacer" />
        <button className="icon-btn" onClick={onClose} title={t('Close')}>
          <Icon name="x" />
        </button>
      </div>
      <pre className="pre output">{stripAnsi(res.output).trim() || t('(no output)')}</pre>
    </div>
  )
}

/** A long text (logs, status) in a dialog, with a refresh button and a line count. */
function TextModal(props: { title: string; load: (lines: number) => Promise<string>; onClose: () => void }): React.JSX.Element {
  const t = useT()
  const [lines, setLines] = useState(200)
  const [text, setText] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const refresh = useCallback(async () => {
    setBusy(true)
    try {
      setText(await props.load(lines))
    } catch (e) {
      setText(errMsg(e))
    } finally {
      setBusy(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines])
  useEffect(() => {
    refresh()
  }, [refresh])
  return (
    <Modal
      title={props.title}
      onClose={props.onClose}
      wide
      footer={
        <>
          <label className="check">
            {t('Lines')}
            <select className="input input-sm" value={lines} onChange={(e) => setLines(Number(e.target.value))}>
              {[100, 200, 500, 1000, 5000].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <div className="spacer" />
          <button className="btn" onClick={refresh} disabled={busy}>
            {busy ? <Spinner /> : t('Refresh')}
          </button>
          <button className="btn btn-primary" onClick={props.onClose}>
            {t('Close')}
          </button>
        </>
      }
    >
      <pre className="pre log-pre">{text === null ? '…' : stripAnsi(text) || t('(no output)')}</pre>
    </Modal>
  )
}

// ---------------------------------------------------------------- systemd

function stateClass(u: ServiceUnit): string {
  if (u.active === 'active') return 'badge-online'
  if (u.active === 'failed') return 'badge-errored'
  if (u.active === 'activating' || u.active === 'deactivating' || u.active === 'reloading') return 'badge-stopping'
  return ''
}

function Systemd({ sid }: { sid: string }): React.JSX.Element {
  const t = useT()
  const { toast, ask } = useUi()
  const [units, setUnits] = useState<ServiceUnit[] | null>(null)
  const [available, setAvailable] = useState(true)
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState('')
  const [show, setShow] = useState<'active' | 'failed' | 'all'>('active')
  const [busy, setBusy] = useState<string | null>(null)
  const [res, setRes] = useState<(NginxResult & { title: string }) | null>(null)
  const [logs, setLogs] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const r = await api.services.list(sid)
      setAvailable(r.available)
      setUnits(r.units)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setLoading(false)
    }
  }, [sid, toast])
  useEffect(() => {
    load()
  }, [load])

  const shown = useMemo(() => {
    const q = filter.toLowerCase()
    return (units ?? []).filter(
      (u) =>
        (show === 'all' || (show === 'failed' ? u.active === 'failed' : u.active === 'active' || u.active === 'failed' || u.enabled === 'enabled')) &&
        (!q || `${u.name} ${u.description}`.toLowerCase().includes(q))
    )
  }, [units, filter, show])

  const act = async (u: ServiceUnit, action: string): Promise<void> => {
    if (action === 'stop' || action === 'disable') {
      const ok = await ask({
        title: `systemctl ${action}`,
        message: t('{action} {name}? Anything depending on it may stop working.', { action, name: u.name }),
        confirmText: action,
        danger: true
      })
      if (!ok) return
    }
    setBusy(u.name)
    try {
      const r = await api.services.action(sid, u.name, action)
      setRes({ ...r, title: `systemctl ${action} ${u.name}` })
      load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  if (!available) return <div className="empty">{t('This server does not use systemd.')}</div>
  const failed = (units ?? []).filter((u) => u.active === 'failed').length
  return (
    <>
      <div className="toolbar">
        <input className="input filter" placeholder={t('Filter services…')} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div className="seg seg-sm">
          <button className={show === 'active' ? 'active' : ''} onClick={() => setShow('active')}>
            {t('Running & enabled')}
          </button>
          <button className={show === 'failed' ? 'active' : ''} onClick={() => setShow('failed')}>
            {t('Failed')} {failed > 0 && <span className="bad">({failed})</span>}
          </button>
          <button className={show === 'all' ? 'active' : ''} onClick={() => setShow('all')}>
            {t('All')}
          </button>
        </div>
        <div className="spacer" />
        <button className="btn btn-sm" onClick={load} disabled={loading}>
          {loading ? <Spinner /> : t('Refresh')}
        </button>
      </div>
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Service')}</th>
              <th>{t('State')}</th>
              <th>{t('On boot')}</th>
              <th>{t('Description')}</th>
              <th className="actions-col" />
            </tr>
          </thead>
          <tbody>
            {shown.map((u) => (
              <tr key={u.name}>
                <td className="mono">{u.name.replace(/\.service$/, '')}</td>
                <td>
                  <span className={`badge ${stateClass(u)}`}>{u.active === 'active' ? u.sub : u.active}</span>
                </td>
                <td className="muted small">{u.enabled ?? ''}</td>
                <td className="muted small wrap-cell">{u.description}</td>
                <td className="actions">
                  {busy === u.name ? (
                    <Spinner />
                  ) : (
                    <>
                      {u.active === 'active' ? (
                        <>
                          <button className="btn btn-xs" onClick={() => act(u, 'restart')}>
                            {t('Restart')}
                          </button>
                          <button className="btn btn-xs" onClick={() => act(u, 'stop')}>
                            {t('Stop')}
                          </button>
                        </>
                      ) : (
                        <button className="btn btn-xs btn-primary" onClick={() => act(u, 'start')}>
                          {t('Start')}
                        </button>
                      )}
                      {u.enabled === 'enabled' ? (
                        <button className="btn btn-xs" onClick={() => act(u, 'disable')} title={t("Don't start on boot")}>
                          {t('Disable')}
                        </button>
                      ) : u.enabled === 'disabled' ? (
                        <button className="btn btn-xs" onClick={() => act(u, 'enable')} title={t('Start on boot')}>
                          {t('Enable')}
                        </button>
                      ) : null}
                      <button className="btn btn-xs" onClick={() => setStatus(u.name)}>
                        {t('Status')}
                      </button>
                      <button className="btn btn-xs" onClick={() => setLogs(u.name)}>
                        {t('Logs')}
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {units && !shown.length && <div className="empty">{t('No services match.')}</div>}
        {!units && loading && (
          <div className="empty">
            <Spinner />
          </div>
        )}
      </div>
      <Output res={res} onClose={() => setRes(null)} />
      {logs && <TextModal title={`journalctl -u ${logs}`} load={(n) => api.services.journal(sid, logs, n)} onClose={() => setLogs(null)} />}
      {status && <TextModal title={`systemctl status ${status}`} load={() => api.services.status(sid, status)} onClose={() => setStatus(null)} />}
    </>
  )
}

// ---------------------------------------------------------------- docker

function Docker({ sid }: { sid: string }): React.JSX.Element {
  const t = useT()
  const { toast, ask } = useUi()
  const [data, setData] = useState<{ available: boolean; containers: DockerContainer[]; projects: DockerProject[]; error?: string } | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [res, setRes] = useState<(NginxResult & { title: string }) | null>(null)
  const [logs, setLogs] = useState<DockerContainer | null>(null)
  const [filter, setFilter] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await api.docker.list(sid))
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setLoading(false)
    }
  }, [sid, toast])
  useEffect(() => {
    load()
  }, [load])

  const act = async (c: DockerContainer, action: string): Promise<void> => {
    if (action === 'rm' || action === 'stop') {
      const ok = await ask({
        title: `docker ${action}`,
        message: action === 'rm' ? t('Remove container {name}? Its data is lost unless it lives in a volume.', { name: c.name }) : t('Stop container {name}?', { name: c.name }),
        confirmText: action === 'rm' ? t('Remove') : t('Stop'),
        danger: true
      })
      if (!ok) return
    }
    setBusy(c.id)
    try {
      const r = await api.docker.action(sid, c.id, action)
      setRes({ ...r, title: `docker ${action} ${c.name}` })
      load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  const compose = async (p: DockerProject, action: string): Promise<void> => {
    if (action === 'down') {
      const ok = await ask({ title: 'docker compose down', message: t('Stop and remove the containers of {name}?', { name: p.name }), confirmText: 'down', danger: true })
      if (!ok) return
    }
    setBusy(`p:${p.name}`)
    try {
      const r = await api.docker.compose(sid, p.name, p.configFiles, action)
      setRes({ ...r, title: `docker compose ${action} (${p.name})` })
      load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  if (data && !data.available) return <div className="empty">{t('Docker is not installed on this server.')}</div>
  const q = filter.toLowerCase()
  const containers = (data?.containers ?? []).filter((c) => !q || `${c.name} ${c.image} ${c.project ?? ''}`.toLowerCase().includes(q))
  return (
    <>
      <div className="toolbar">
        <input className="input filter" placeholder={t('Filter containers…')} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div className="spacer" />
        <button className="btn btn-sm" onClick={load} disabled={loading}>
          {loading ? <Spinner /> : t('Refresh')}
        </button>
      </div>
      {data?.error && <div className="banner banner-error">{data.error}</div>}
      <div className="table-scroll">
        {data && data.projects.length > 0 && (
          <>
            <h4>{t('Compose projects')}</h4>
            <table className="table">
              <thead>
                <tr>
                  <th>{t('Project')}</th>
                  <th>{t('Status')}</th>
                  <th>{t('Files')}</th>
                  <th className="actions-col" />
                </tr>
              </thead>
              <tbody>
                {data.projects.map((p) => (
                  <tr key={p.name}>
                    <td className="mono">{p.name}</td>
                    <td>
                      <span className={`badge ${/running/i.test(p.status) ? 'badge-online' : 'badge-stopped'}`}>{p.status}</span>
                    </td>
                    <td className="mono small muted wrap-cell">{p.configFiles}</td>
                    <td className="actions">
                      {busy === `p:${p.name}` ? (
                        <Spinner />
                      ) : (
                        <>
                          <button className="btn btn-xs btn-primary" onClick={() => compose(p, 'up')}>
                            up -d
                          </button>
                          <button className="btn btn-xs" onClick={() => compose(p, 'restart')}>
                            {t('Restart')}
                          </button>
                          <button className="btn btn-xs" onClick={() => compose(p, 'pull-up')} title="docker compose pull && up -d">
                            {t('Pull & up')}
                          </button>
                          <button className="btn btn-xs btn-danger" onClick={() => compose(p, 'down')}>
                            down
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        <h4>{t('Containers')}</h4>
        <table className="table">
          <thead>
            <tr>
              <th>{t('Name')}</th>
              <th>{t('Image')}</th>
              <th>{t('State')}</th>
              <th>{t('Ports')}</th>
              <th className="actions-col" />
            </tr>
          </thead>
          <tbody>
            {containers.map((c) => (
              <tr key={c.id}>
                <td>
                  <span className="mono">{c.name}</span>
                  {c.project && <span className="ns-tag">{c.project}</span>}
                </td>
                <td className="mono small muted">{c.image}</td>
                <td>
                  <span className={`badge ${c.state === 'running' ? 'badge-online' : c.state === 'restarting' ? 'badge-errored' : 'badge-stopped'}`} title={c.status}>
                    {c.state}
                  </span>{' '}
                  <span className="muted small">{c.status}</span>
                </td>
                <td className="mono small muted wrap-cell">{c.ports}</td>
                <td className="actions">
                  {busy === c.id ? (
                    <Spinner />
                  ) : (
                    <>
                      {c.state === 'running' ? (
                        <>
                          <button className="btn btn-xs" onClick={() => act(c, 'restart')}>
                            {t('Restart')}
                          </button>
                          <button className="btn btn-xs" onClick={() => act(c, 'stop')}>
                            {t('Stop')}
                          </button>
                        </>
                      ) : (
                        <button className="btn btn-xs btn-primary" onClick={() => act(c, 'start')}>
                          {t('Start')}
                        </button>
                      )}
                      <button className="btn btn-xs" onClick={() => setLogs(c)}>
                        {t('Logs')}
                      </button>
                      <button className="btn btn-xs btn-danger" onClick={() => act(c, 'rm')}>
                        {t('Remove')}
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {data && !containers.length && <div className="empty">{t('No containers.')}</div>}
        {!data && (
          <div className="empty">
            <Spinner />
          </div>
        )}
      </div>
      <Output res={res} onClose={() => setRes(null)} />
      {logs && <TextModal title={`docker logs ${logs.name}`} load={(n) => api.docker.logs(sid, logs.id, n)} onClose={() => setLogs(null)} />}
    </>
  )
}

// ---------------------------------------------------------------- cron

type CronJob = Extract<CronRow, { kind: 'job' }>
const CRON_VIEW_KEY = 'serverhub.cronView'

function Cron({ sid }: { sid: string }): React.JSX.Element {
  const t = useT()
  const { toast, ask, menu } = useUi()
  const [text, setText] = useState<string | null>(null)
  const [original, setOriginal] = useState('')
  const [busy, setBusy] = useState(false)
  const [res, setRes] = useState<(NginxResult & { title: string }) | null>(null)
  const [view, setView] = useState<'list' | 'text'>(() => (localStorage.getItem(CRON_VIEW_KEY) === 'text' ? 'text' : 'list'))
  /** Index of the job row being edited, or 'new'. */
  const [editing, setEditing] = useState<number | 'new' | null>(null)

  const load = useCallback(async () => {
    try {
      const c = await api.services.readCron(sid)
      setText(c)
      setOriginal(c)
    } catch (e) {
      toast(errMsg(e), 'error')
      setText('')
    }
  }, [sid, toast])
  useEffect(() => {
    load()
  }, [load])

  const save = async (): Promise<void> => {
    if (text === null) return
    setBusy(true)
    try {
      const r = await api.services.writeCron(sid, text)
      setRes({ ...r, title: 'crontab' })
      if (r.ok) {
        setOriginal(text)
        toast(t('Crontab saved'), 'success')
      }
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const rows = useMemo(() => parseCrontab(text ?? ''), [text])
  const setRows = (next: CronRow[]): void => setText(serializeCrontab(next))
  const update = (i: number, patch: Partial<CronJob>): void => {
    const r = rows[i] as CronJob
    const next = [...rows]
    next[i] = { ...r, ...patch, raw: undefined }
    setRows(next)
  }
  const remove = async (i: number): Promise<void> => {
    const r = rows[i] as CronJob
    const ok = await ask({ local: true, title: t('Delete cron job'), message: `${r.schedule} ${r.command}`, confirmText: t('Delete'), danger: true })
    if (!ok) return
    // Its name comment goes with it.
    const from = r.note && i > 0 && rows[i - 1].kind === 'other' ? i - 1 : i
    setRows(rows.filter((_, k) => k < from || k > i))
  }
  const saveJob = (job: { schedule: string; command: string; note: string }): void => {
    const note = job.note.trim()
    if (editing === 'new') {
      const add: CronRow[] = [...(note ? [{ kind: 'other' as const, raw: `# ${note}` }] : []), { kind: 'job', enabled: true, schedule: job.schedule, command: job.command }]
      setRows([...rows, ...add])
    } else if (typeof editing === 'number') {
      const r = rows[editing] as CronJob
      const next = [...rows]
      next[editing] = { ...r, schedule: job.schedule, command: job.command, note: note || undefined, raw: undefined }
      const hasNoteRow = !!r.note && editing > 0 && rows[editing - 1].kind === 'other'
      if (hasNoteRow) {
        if (note) next[editing - 1] = { kind: 'other', raw: `# ${note}` }
        else next.splice(editing - 1, 1)
      } else if (note) next.splice(editing, 0, { kind: 'other', raw: `# ${note}` })
      setRows(next)
    }
    setEditing(null)
  }

  const dirty = text !== null && text !== original
  const jobs = rows.map((r, i) => [r, i] as const).filter((x): x is readonly [CronJob, number] => x[0].kind === 'job')
  const pickView = (v: 'list' | 'text'): void => {
    setView(v)
    localStorage.setItem(CRON_VIEW_KEY, v)
  }
  return (
    <>
      <div className="toolbar">
        <div className="seg seg-sm">
          <button className={view === 'list' ? 'active' : ''} onClick={() => pickView('list')}>
            {t('List')}
          </button>
          <button className={view === 'text' ? 'active' : ''} onClick={() => pickView('text')}>
            {t('Text')}
          </button>
        </div>
        <span className="muted small">{t("The SSH user's crontab (crontab -e).")}</span>
        <div className="spacer" />
        {view === 'list' && (
          <button className="btn btn-sm" disabled={text === null} onClick={() => setEditing('new')}>
            + {t('New cron job')}
          </button>
        )}
        <button
          className="btn btn-sm"
          disabled={busy}
          onClick={async () => {
            if (dirty && !(await ask({ local: true, title: t('Unsaved changes'), message: t('Discard your changes?'), confirmText: t('Discard'), danger: true }))) return
            load()
          }}
        >
          {t('Reload')}
        </button>
        <button className="btn btn-sm btn-primary" disabled={!dirty || busy} onClick={save}>
          {busy ? <Spinner /> : t('Save')}
        </button>
      </div>
      {dirty && view === 'list' && <div className="banner banner-warn small">{t('Changes are not on the server until you press Save.')}</div>}
      {text === null ? (
        <div className="empty">
          <Spinner />
        </div>
      ) : view === 'text' ? (
        <textarea
          className="editor mono cron-editor"
          spellCheck={false}
          value={text}
          placeholder={'# m h dom mon dow command\n*/5 * * * * /usr/bin/node /srv/app/job.js >> /var/log/job.log 2>&1'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 's') {
              e.preventDefault()
              if (dirty) save()
            }
          }}
        />
      ) : jobs.length === 0 ? (
        <div className="empty-big">
          <div className="muted">{t('No cron jobs yet.')}</div>
          <button className="btn btn-primary" onClick={() => setEditing('new')}>
            + {t('New cron job')}
          </button>
        </div>
      ) : (
        <table className="table cron-table">
          <thead>
            <tr>
              <th style={{ width: 36 }} title={t('On')} />
              <th>{t('When')}</th>
              <th>{t('Command')}</th>
              <th>{t('Next run')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {jobs.map(([r, i]) => {
              const desc = describe(r.schedule, t)
              const next = r.enabled ? nextRuns(r.schedule, 1)[0] : undefined
              return (
                <tr
                  key={i}
                  className={r.enabled ? '' : 'is-off'}
                  onDoubleClick={() => setEditing(i)}
                  onContextMenu={(e) =>
                    menu(e, [
                      { label: t('Edit…'), onClick: () => setEditing(i) },
                      { label: r.enabled ? t('Turn off') : t('Turn on'), onClick: () => update(i, { enabled: !r.enabled }) },
                      '-',
                      { label: t('Delete'), danger: true, onClick: () => void remove(i) }
                    ])
                  }
                >
                  <td>
                    <input type="checkbox" checked={r.enabled} title={r.enabled ? t('On: click to turn off (comments the line out)') : t('Off: click to turn on')} onChange={() => update(i, { enabled: !r.enabled })} />
                  </td>
                  <td>
                    <div>{desc ?? t('Custom schedule')}</div>
                    <div className="mono small muted">{r.schedule}</div>
                  </td>
                  <td>
                    {r.note && <div className="small">{r.note}</div>}
                    <div className="mono small cron-cmd">{r.command}</div>
                  </td>
                  <td className="small muted nowrap">{r.schedule === '@reboot' ? t('next boot') : next ? fmtDate(next.getTime()) : r.enabled ? '-' : t('off')}</td>
                  <td className="nowrap">
                    <button className="btn btn-xs" onClick={() => setEditing(i)}>
                      {t('Edit')}
                    </button>{' '}
                    <button className="btn btn-xs" onClick={() => void remove(i)}>
                      {t('Delete')}
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {view === 'list' && jobs.length > 0 && <p className="muted small">{t('Times are on this computer\'s clock; the server runs them on its own time zone.')}</p>}
      {editing !== null && (
        <CronJobModal job={typeof editing === 'number' ? (rows[editing] as CronJob) : undefined} onSave={saveJob} onClose={() => setEditing(null)} />
      )}
      <Output res={res} onClose={() => setRes(null)} />
    </>
  )
}

const REPEATS: { id: Repeat; label: string }[] = [
  { id: 'minutes', label: 'Every few minutes' },
  { id: 'hours', label: 'Every few hours' },
  { id: 'daily', label: 'Every day' },
  { id: 'weekly', label: 'Some days of the week' },
  { id: 'monthly', label: 'Every month' },
  { id: 'reboot', label: 'When the server boots' },
  { id: 'custom', label: 'Custom (cron expression)' }
]
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0]
const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function CronJobModal(props: { job?: CronJob; onSave: (j: { schedule: string; command: string; note: string }) => void; onClose: () => void }): React.JSX.Element {
  const t = useT()
  const [plan, setPlan] = useState<Plan>(() => (props.job ? planOf(props.job.schedule) : DEFAULT_PLAN))
  const [command, setCommand] = useState(props.job?.command ?? '')
  const [note, setNote] = useState(props.job?.note ?? '')
  const [logFile, setLogFile] = useState('')
  const set = (p: Partial<Plan>): void => setPlan((x) => ({ ...x, ...p }))
  const schedule = planSchedule(plan)
  const valid = schedule === '@reboot' || !!expand(schedule)
  const desc = valid ? describe(schedule, t) : null
  const next = valid ? nextRuns(schedule, 3) : []
  const fullCommand = command.trim() + (logFile.trim() ? ` >> ${logFile.trim()} 2>&1` : '')
  const ok = valid && !!command.trim() && !command.includes('\n')
  return (
    <Modal
      title={props.job ? t('Edit cron job') : t('New cron job')}
      onClose={props.onClose}
      footer={
        <>
          <div className="spacer" />
          <button className="btn" onClick={props.onClose}>
            {t('Cancel')}
          </button>
          <button className="btn btn-primary" disabled={!ok} onClick={() => props.onSave({ schedule, command: fullCommand, note })}>
            {props.job ? t('Apply') : t('Add')}
          </button>
        </>
      }
    >
      <div className="form-grid cron-form">
        <label>
          {t('Repeat')}
          <select className="input" value={plan.repeat} onChange={(e) => set({ repeat: e.target.value as Repeat, custom: e.target.value === 'custom' ? schedule : plan.custom })}>
            {REPEATS.map((r) => (
              <option key={r.id} value={r.id}>
                {t(r.label)}
              </option>
            ))}
          </select>
        </label>
        {plan.repeat === 'minutes' && (
          <label>
            {t('Every')}
            <select className="input" value={plan.every} onChange={(e) => set({ every: Number(e.target.value) })}>
              {[1, 2, 5, 10, 15, 20, 30].map((n) => (
                <option key={n} value={n}>
                  {t('{n} minute(s)', { n })}
                </option>
              ))}
            </select>
          </label>
        )}
        {plan.repeat === 'hours' && (
          <>
            <label>
              {t('Every')}
              <select className="input" value={plan.every} onChange={(e) => set({ every: Number(e.target.value) })}>
                {[1, 2, 3, 4, 6, 8, 12].map((n) => (
                  <option key={n} value={n}>
                    {t('{n} hour(s)', { n })}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('At minute')}
              <input className="input" type="number" min={0} max={59} value={plan.minute} onChange={(e) => set({ minute: Math.max(0, Math.min(59, Number(e.target.value) || 0)) })} />
            </label>
          </>
        )}
        {plan.repeat === 'monthly' && (
          <label>
            {t('On day')}
            <input className="input" type="number" min={1} max={31} value={plan.dom} onChange={(e) => set({ dom: Math.max(1, Math.min(31, Number(e.target.value) || 1)) })} />
          </label>
        )}
        {['daily', 'weekly', 'monthly'].includes(plan.repeat) && (
          <label>
            {t('At')}
            <input className="input" type="time" value={plan.time} onChange={(e) => set({ time: e.target.value || '00:00' })} />
          </label>
        )}
        {plan.repeat === 'custom' && (
          <label>
            {t('Expression')} <span className="muted small">min hour day month weekday</span>
            <input className="input mono" value={plan.custom} onChange={(e) => set({ custom: e.target.value })} placeholder="*/10 9-17 * * 1-5" />
          </label>
        )}
      </div>
      {plan.repeat === 'weekly' && (
        <div className="cron-days">
          {WEEKDAYS.map((d) => (
            <label key={d} className="check">
              <input type="checkbox" checked={plan.days.includes(d)} onChange={(e) => set({ days: e.target.checked ? [...plan.days, d] : plan.days.filter((x) => x !== d) })} /> {t(DAY_SHORT[d])}
            </label>
          ))}
        </div>
      )}
      <div className={`cron-summary ${valid ? '' : 'bad'}`}>
        {valid ? (
          <>
            <b>{desc ?? t('Custom schedule')}</b> <span className="mono muted">{schedule}</span>
            {next.length > 0 && (
              <div className="small muted">
                {t('Next runs')}: {next.map((d) => fmtDate(d.getTime())).join(' · ')}
              </div>
            )}
          </>
        ) : (
          t('This is not a valid cron expression. It needs 5 fields: minute hour day month weekday.')
        )}
      </div>
      <div className="form-grid">
        <label className="span-2">
          {t('Command')}
          <input className="input mono" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="/usr/bin/node /srv/app/job.js" autoFocus />
        </label>
        {!props.job && (
          <label className="span-2">
            {t('Save the output to a log file (optional)')}
            <input className="input mono" value={logFile} onChange={(e) => setLogFile(e.target.value)} placeholder="/var/log/myjob.log" />
          </label>
        )}
        <label className="span-2">
          {t('Name (optional, saved as a comment above it)')}
          <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('Nightly cleanup')} />
        </label>
      </div>
      <p className="muted small">{t('Cron runs with a short PATH: use full paths (e.g. /usr/bin/node), or cd into the folder first: cd /srv/app && npm run job')}</p>
    </Modal>
  )
}

// ---------------------------------------------------------------- ports

/** Well-known ports, to say what a port probably is. */
const KNOWN_PORTS: Record<number, string> = {
  22: 'SSH', 25: 'SMTP', 53: 'DNS', 80: 'HTTP', 443: 'HTTPS', 3000: 'Node', 3306: 'MySQL', 5432: 'PostgreSQL',
  5672: 'RabbitMQ', 6379: 'Redis', 8080: 'HTTP', 9000: 'PHP-FPM', 9200: 'Elasticsearch', 11211: 'Memcached', 27017: 'MongoDB'
}

function Ports({ sid, serverId }: { sid: string; serverId: string }): React.JSX.Element {
  const t = useT()
  const { toast, ask } = useUi()
  const [data, setData] = useState<{ ports: PortInfo[]; withProcesses: boolean } | null>(null)
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState('')
  const [scope, setScope] = useState<'all' | 'public'>('all')
  const [busy, setBusy] = useState<string | null>(null)
  const [res, setRes] = useState<(NginxResult & { title: string }) | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await api.services.ports(sid))
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setLoading(false)
    }
  }, [sid, toast])
  useEffect(() => {
    load()
  }, [load])

  const shown = useMemo(() => {
    const q = filter.toLowerCase()
    return (data?.ports ?? []).filter(
      (p) =>
        (scope === 'all' || p.scope === 'public') &&
        (!q || `${p.port} ${p.proto} ${p.processes.map((x) => x.name).join(' ')} ${KNOWN_PORTS[p.port] ?? ''}`.toLowerCase().includes(q))
    )
  }, [data, filter, scope])

  /** Forward the port to this computer (reusing a saved tunnel to it if there is one). */
  const tunnel = async (p: PortInfo): Promise<void> => {
    setBusy(`t${p.port}`)
    try {
      const server = (await api.servers.list()).find((s) => s.id === serverId)
      const list = server?.tunnels ?? []
      let spec = list.find((x) => x.remotePort === p.port && (x.remoteHost === '127.0.0.1' || x.remoteHost === 'localhost'))
      if (!spec) {
        const used = new Set(list.map((x) => x.localPort))
        let local = p.port > 1024 ? p.port : 10000 + p.port
        while (used.has(local)) local++
        spec = { id: crypto.randomUUID(), name: `${KNOWN_PORTS[p.port] ?? p.processes[0]?.name ?? 'port'} ${p.port}`, localPort: local, remoteHost: '127.0.0.1', remotePort: p.port }
        await api.servers.setExtras(serverId, { tunnels: [...list, spec] })
      }
      await api.tunnels.start(sid, spec.id)
      toast(t('Open: 127.0.0.1:{local} on this computer reaches port {port} on the server (see the Tunnels tab).', { local: spec.localPort, port: p.port }), 'success')
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  const kill = async (pr: { name: string; pid: number }, port: number): Promise<void> => {
    const ok = await ask({
      title: t('Stop process'),
      message: t('Stop {name} (PID {pid}), which listens on port {port}? If a service manager (systemd, PM2, Docker) runs it, it may start again; stop it there instead.', { name: pr.name, pid: pr.pid, port }),
      confirmText: t('Stop'),
      danger: true
    })
    if (!ok) return
    setBusy(`k${pr.pid}`)
    try {
      const r = await api.services.kill(sid, pr.pid, false)
      setRes({ ...r, title: `kill ${pr.pid}` })
      setTimeout(load, 800)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  const publicCount = (data?.ports ?? []).filter((p) => p.scope === 'public').length
  return (
    <>
      <div className="toolbar">
        <input className="input filter" placeholder={t('Filter ports…')} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div className="seg seg-sm">
          <button className={scope === 'all' ? 'active' : ''} onClick={() => setScope('all')}>
            {t('All')}
          </button>
          <button className={scope === 'public' ? 'active' : ''} onClick={() => setScope('public')}>
            {t('Open to the internet')} ({publicCount})
          </button>
        </div>
        <div className="spacer" />
        <button className="btn btn-sm" onClick={load} disabled={loading}>
          {loading ? <Spinner /> : t('Refresh')}
        </button>
      </div>
      {data && !data.withProcesses && (
        <p className="muted small">{t('Process names need root: they show when the SSH user is root or sudo works (set a sudo password in the server settings).')}</p>
      )}
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>{t('Port')}</th>
              <th>{t('Listening on')}</th>
              <th>{t('Process')}</th>
              <th className="actions-col" />
            </tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={`${p.proto}${p.port}`}>
                <td className="mono">
                  {p.port}
                  <span className="muted small"> {p.proto}</span>
                  {KNOWN_PORTS[p.port] && <span className="muted small"> · {KNOWN_PORTS[p.port]}</span>}
                </td>
                <td>
                  <span
                    className={`badge ${p.scope === 'public' ? 'badge-stopping' : 'badge-online'}`}
                    title={p.scope === 'public' ? t('Reachable from other machines, unless a firewall blocks it') : t('Only programs on the server itself can connect')}
                  >
                    {p.scope === 'public' ? t('public') : t('local only')}
                  </span>{' '}
                  <span className="muted small mono">{p.addresses.join(', ')}</span>
                </td>
                <td className="small">
                  {p.processes.length ? (
                    p.processes.map((x) => (
                      <span key={x.pid} className="proc-chip">
                        {x.name} <span className="muted">{x.pid}</span>
                        <button className="icon-btn" title={t('Stop process')} disabled={busy === `k${x.pid}`} onClick={() => kill(x, p.port)}>
                          <Icon name="x" size={12} />
                        </button>
                      </span>
                    ))
                  ) : (
                    <span className="muted">?</span>
                  )}
                </td>
                <td className="actions">
                  {p.proto === 'tcp' &&
                    (busy === `t${p.port}` ? (
                      <Spinner />
                    ) : (
                      <button className="btn btn-xs" onClick={() => tunnel(p)} title={t('Reach this port from this computer through SSH')}>
                        <Icon name="swap" /> {t('Open on this computer')}
                      </button>
                    ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {data && !shown.length && <div className="empty">{t('Nothing matches.')}</div>}
        {!data && loading && (
          <div className="empty">
            <Spinner />
          </div>
        )}
      </div>
      <Output res={res} onClose={() => setRes(null)} />
    </>
  )
}

// ---------------------------------------------------------------- processes

function fmtElapsed(s: number): string {
  if (s >= 86400) return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
  if (s >= 60) return `${Math.floor(s / 60)}m`
  return `${s}s`
}

function Processes({ sid, active }: { sid: string; active: boolean }): React.JSX.Element {
  const t = useT()
  const { toast, ask } = useUi()
  const [list, setList] = useState<ProcessInfo[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<'cpu' | 'mem'>('cpu')
  const [auto, setAuto] = useState(true)
  const [busy, setBusy] = useState<number | null>(null)
  const [res, setRes] = useState<(NginxResult & { title: string }) | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setList(await api.services.processes(sid))
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setLoading(false)
    }
  }, [sid, toast])
  useEffect(() => {
    if (!active) return
    load()
    if (!auto) return
    const id = setInterval(load, 5000)
    return () => clearInterval(id)
  }, [load, active, auto])

  const shown = useMemo(() => {
    const q = filter.toLowerCase()
    return (list ?? [])
      .filter((p) => !q || `${p.pid} ${p.user} ${p.command}`.toLowerCase().includes(q))
      .sort((a, b) => (sort === 'cpu' ? b.cpu - a.cpu : b.rss - a.rss))
  }, [list, filter, sort])

  const kill = async (p: ProcessInfo, force: boolean): Promise<void> => {
    const ok = await ask({
      title: force ? t('Force stop process') : t('Stop process'),
      message: force
        ? t('Kill PID {pid} right away (SIGKILL)? It gets no chance to save anything. {cmd}', { pid: p.pid, cmd: p.command.slice(0, 200) })
        : t('Ask PID {pid} to stop (SIGTERM)? {cmd}', { pid: p.pid, cmd: p.command.slice(0, 200) }),
      confirmText: force ? t('Force stop') : t('Stop'),
      danger: true
    })
    if (!ok) return
    setBusy(p.pid)
    try {
      const r = await api.services.kill(sid, p.pid, force)
      setRes({ ...r, title: `kill ${force ? '-9 ' : ''}${p.pid}` })
      setTimeout(load, 800)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <div className="toolbar">
        <input className="input filter" placeholder={t('Filter processes…')} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div className="seg seg-sm">
          <button className={sort === 'cpu' ? 'active' : ''} onClick={() => setSort('cpu')}>
            {t('By CPU')}
          </button>
          <button className={sort === 'mem' ? 'active' : ''} onClick={() => setSort('mem')}>
            {t('By memory')}
          </button>
        </div>
        <label className="check">
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
          {t('Refresh every 5 s')}
        </label>
        <div className="spacer" />
        <button className="btn btn-sm" onClick={load} disabled={loading}>
          {loading ? <Spinner /> : t('Refresh')}
        </button>
      </div>
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>PID</th>
              <th>{t('User')}</th>
              <th className="num">CPU %</th>
              <th className="num">{t('Memory')}</th>
              <th>{t('Running for')}</th>
              <th>{t('Command')}</th>
              <th className="actions-col" />
            </tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.pid}>
                <td className="mono">{p.pid}</td>
                <td className="small">{p.user}</td>
                <td className={`num mono ${p.cpu >= 80 ? 'bad' : ''}`}>{p.cpu.toFixed(1)}</td>
                <td className="num mono">
                  {fmtBytes(p.rss)} <span className="muted small">{p.mem.toFixed(1)}%</span>
                </td>
                <td className="muted small">{fmtElapsed(p.elapsed)}</td>
                <td className="mono small proc-cmd" title={p.command}>
                  {p.command}
                </td>
                <td className="actions">
                  {busy === p.pid ? (
                    <Spinner />
                  ) : (
                    <>
                      <button className="btn btn-xs" onClick={() => kill(p, false)}>
                        {t('Stop')}
                      </button>
                      <button className="btn btn-xs btn-danger" onClick={() => kill(p, true)} title="SIGKILL">
                        {t('Force')}
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list && !shown.length && <div className="empty">{t('Nothing matches.')}</div>}
        {!list && loading && (
          <div className="empty">
            <Spinner />
          </div>
        )}
      </div>
      <Output res={res} onClose={() => setRes(null)} />
    </>
  )
}

// ---------------------------------------------------------------- firewall (ufw)

function Firewall({ sid }: { sid: string }): React.JSX.Element {
  const t = useT()
  const { ask, toast, menu } = useUi()
  const [st, setSt] = useState<FirewallStatus | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [output, setOutput] = useState<NginxResult | null>(null)
  const [action, setAction] = useState('allow')
  const [port, setPort] = useState('')
  const [proto, setProto] = useState('tcp')
  const [from, setFrom] = useState('')

  const load = useCallback(async () => {
    try {
      setSt(await api.system.firewall(sid))
      setError('')
    } catch (e) {
      setError(errMsg(e))
    }
  }, [sid])
  useEffect(() => {
    load()
  }, [load])

  const run = async (fn: () => Promise<NginxResult>): Promise<void> => {
    setBusy(true)
    try {
      const r = await fn()
      if (!r.ok) setOutput(r)
      else toast(r.output.split('\n').filter(Boolean).at(-1) ?? t('Done'), 'success')
      await load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }
  const add = (e: React.FormEvent): void => {
    e.preventDefault()
    if (!port.trim()) return
    run(() => api.system.firewallAdd(sid, action, port.trim(), proto, from.trim())).then(() => setPort(''))
  }
  const del = async (num: number, label: string, ssh = false): Promise<void> => {
    const msg = t('Delete firewall rule {n} ({rule})?', { n: num, rule: label })
    const warn = ssh && st?.active ? `\n\n${t('This rule keeps SSH reachable: without another one, you may lose access to this server.')}` : ''
    const ok = await ask({ title: t('Delete rule'), message: msg + warn, confirmText: t('Delete'), danger: true })
    if (ok) run(() => api.system.firewallDelete(sid, num))
  }
  const toggle = async (): Promise<void> => {
    if (!st) return
    const on = !st.active
    const ok = await ask({
      title: on ? t('Turn on firewall') : t('Turn off firewall'),
      message: on
        ? t('Turn on ufw? Connections to ports without an allow rule are blocked. SSH port {port} is allowed first so this connection keeps working.', {
            port: st.sshPort ?? '?'
          })
        : t('Turn off ufw? Every port becomes reachable again.'),
      confirmText: on ? t('Turn on') : t('Turn off'),
      danger: !on
    })
    if (ok) run(() => api.system.firewallEnable(sid, on))
  }

  if (error) return <div className="banner banner-error">{error}</div>
  if (!st) return <Spinner />
  if (st.needRoot) return <div className="banner banner-info">{t('Reading the firewall needs root: log in as root, allow sudo without a password, or save a sudo password in the server settings.')}</div>
  if (st.tool === 'none') return <div className="empty">{t('No firewall tool found (ufw or firewalld). On Ubuntu/Debian: apt install ufw')}</div>
  if (st.tool === 'firewalld')
    return (
      <div>
        <div className="banner banner-info">
          firewalld {st.active ? t('is running') : t('is not running')}. {t('Shown read-only: change it with firewall-cmd in the terminal.')}
        </div>
        <pre className="pre">{st.raw}</pre>
      </div>
    )
  return (
    <div className="firewall">
      <div className="toolbar">
        <span className={`badge ${st.active ? 'badge-online' : 'badge-stopped'}`}>{st.active ? t('active') : t('inactive')}</span>
        <span className="muted small">ufw{st.sshPort ? ` · SSH ${st.sshPort}` : ''}</span>
        <div className="spacer" />
        <button className="btn btn-sm" onClick={load} disabled={busy}>
          <Icon name="refresh" /> {t('Refresh')}
        </button>
        <button className={`btn btn-sm ${st.active ? 'btn-danger' : 'btn-primary'}`} onClick={toggle} disabled={busy}>
          {busy && <Spinner />} {st.active ? t('Turn off') : t('Turn on')}
        </button>
      </div>
      <form className="fw-add" onSubmit={add}>
        <select className="input input-sm" value={action} onChange={(e) => setAction(e.target.value)}>
          <option value="allow">{t('Allow')}</option>
          <option value="deny">{t('Deny')}</option>
          <option value="limit">{t('Limit (block brute force)')}</option>
        </select>
        <input className="input input-sm mono" placeholder={t('port, e.g. 443 or 6000:6010')} value={port} onChange={(e) => setPort(e.target.value)} />
        <select className="input input-sm" value={proto} onChange={(e) => setProto(e.target.value)}>
          <option value="tcp">tcp</option>
          <option value="udp">udp</option>
          <option value="any">tcp+udp</option>
        </select>
        <input className="input input-sm mono" placeholder={t('from (any, or IP / 10.0.0.0/8)')} value={from} onChange={(e) => setFrom(e.target.value)} />
        <button className="btn btn-sm btn-primary" disabled={busy || !port.trim()}>
          + {t('Add rule')}
        </button>
      </form>
      {!st.active && <div className="muted small">{t('The firewall is off: rules are saved but have no effect until it is turned on.')}</div>}
      {st.rules.length === 0 ? (
        <div className="empty">{t('No rules.')}</div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th className="num">#</th>
              <th>{t('To')}</th>
              <th>{t('Action')}</th>
              <th>{t('From')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {st.rules.map((r) => {
              const label = `${r.action} ${r.to} ${r.from}`
              const isSsh = st.sshPort !== undefined && new RegExp(`^(${st.sshPort}|OpenSSH)(/tcp)?( \\(v6\\))?$`).test(r.to)
              return (
                <tr key={r.num} onContextMenu={(e) => menu(e, [{ label: t('Delete rule'), danger: true, onClick: () => del(r.num, label, isSsh) }])}>
                  <td className="num muted">{r.num}</td>
                  <td className="mono">
                    {r.to} {isSsh && <span className="muted small">(SSH)</span>}
                  </td>
                  <td>
                    <span className={r.action === 'ALLOW' ? 'ok' : r.action === 'LIMIT' ? '' : 'bad'}>{r.action}</span> <span className="muted small">{r.dir}</span>
                  </td>
                  <td className="mono">{r.from}</td>
                  <td className="num">
                    <button className="btn btn-xs" onClick={() => del(r.num, label, isSsh)} disabled={busy} title={isSsh ? t('This rule keeps SSH reachable') : undefined}>
                      {t('Delete')}
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {output && (
        <Modal title={t('Failed')} onClose={() => setOutput(null)} wide>
          <pre className="pre log-pre">{output.output || '(no output)'}</pre>
        </Modal>
      )}
    </div>
  )
}
