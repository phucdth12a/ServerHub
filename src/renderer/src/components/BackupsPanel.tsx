import { useEffect, useState } from 'react'
import type { BackupProfile, BackupProfileInput, BackupRun, ServerProfile } from '@shared/types'
import { api, errMsg, fmtBytes, fmtDate, fmtDuration } from '../lib'
import { Modal, shortPaths, Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { Icon } from '../icons'

const ENGINES: { id: BackupProfile['engine']; label: string; tool: string }[] = [
  { id: 'mysql', label: 'MySQL / MariaDB', tool: 'mysqldump' },
  { id: 'postgres', label: 'PostgreSQL', tool: 'pg_dump' },
  { id: 'mongodb', label: 'MongoDB', tool: 'mongodump' }
]

const newId = (): string => Math.random().toString(36).slice(2, 10)

/** Dump databases on the server and download them to this computer, by hand or every day. */
export function BackupsPanel({ serverId, server }: { serverId: string; server: ServerProfile }): React.JSX.Element {
  const t = useT()
  const { ask, toast, menu } = useUi()
  const [list, setList] = useState<BackupProfile[]>(server.backups ?? [])
  const [runs, setRuns] = useState<BackupRun[]>([])
  const [running, setRunning] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState<BackupProfileInput | null>(null)
  const [restoring, setRestoring] = useState<BackupProfile | null>(null)

  useEffect(() => {
    api.backup.runs(serverId).then(setRuns)
    return api.backup.onEvent((ev) => {
      if (ev.serverId !== serverId) return
      if (ev.status === 'running') setRunning((r) => ({ ...r, [ev.profileId]: ev.message ?? '' }))
      else {
        setRunning((r) => {
          const { [ev.profileId]: _, ...rest } = r
          return rest
        })
        if (ev.run) setRuns((rr) => [ev.run!, ...rr].slice(0, 200))
      }
    })
  }, [serverId])

  const save = async (next: BackupProfileInput[]): Promise<void> => {
    const s = await api.backup.save(serverId, next)
    if (s) setList(s.backups ?? [])
  }
  const run = async (p: BackupProfile): Promise<void> => {
    setRunning((r) => ({ ...r, [p.id]: t('Starting…') }))
    try {
      const r = await api.backup.run(serverId, p.id)
      if (r.ok) toast(t('Backup saved: {file}', { file: r.file?.split(/[\\/]/).pop() ?? '' }), 'success')
      else toast(r.error ?? t('Backup failed'), 'error')
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setRunning((r) => {
        const { [p.id]: _, ...rest } = r
        return rest
      })
    }
  }
  const remove = async (p: BackupProfile): Promise<void> => {
    const ok = await ask({
      title: t('Delete backup job'),
      message: t('Delete "{name}"? Backup files already downloaded are kept.', { name: p.name }),
      confirmText: t('Delete'),
      danger: true
    })
    if (ok) await save(list.filter((x) => x.id !== p.id))
  }
  const rowMenu = (e: React.MouseEvent, p: BackupProfile): void =>
    menu(e, [
      { label: t('Back up now'), onClick: () => run(p), disabled: !!running[p.id] },
      { label: t('Restore…'), onClick: () => setRestoring(p), disabled: !!running[p.id] },
      { label: t('Edit…'), onClick: () => setEditing({ ...p }) },
      { label: t('Open folder'), onClick: () => api.local.open(p.localDir) },
      '-',
      { label: t('Delete'), danger: true, onClick: () => remove(p) }
    ])

  return (
    <div className="panel-pad backups">
      <div className="toolbar">
        <h3>{t('Database backups')}</h3>
        <div className="spacer" />
        <button
          className="btn btn-primary btn-sm"
          onClick={() =>
            setEditing({ id: newId(), name: '', engine: 'mysql', database: '', user: '', runAs: 'user', container: '', localDir: '', keep: 7, schedule: '' })
          }
        >
          + {t('New backup job')}
        </button>
      </div>
      <p className="muted small">
        {t('The database is dumped and compressed on the server, downloaded to a folder on this computer, then removed from the server. Daily jobs run while ServerHub is open; a missed one runs at the next start.')}
      </p>
      {list.length === 0 ? (
        <div className="empty">{t('No backup jobs yet.')}</div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>{t('Name')}</th>
              <th>{t('Database')}</th>
              <th>{t('Schedule')}</th>
              <th>{t('Last backup')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((p) => {
              const last = runs.find((r) => r.profileId === p.id)
              const lastOk = runs.find((r) => r.profileId === p.id && r.ok)
              return (
                <tr key={p.id} onContextMenu={(e) => rowMenu(e, p)} onDoubleClick={() => setEditing({ ...p })}>
                  <td>
                    <b>{p.name}</b>
                    <div className="muted small mono" title={p.localDir}>
                      {shortPaths(p.localDir)}
                    </div>
                  </td>
                  <td>
                    {ENGINES.find((x) => x.id === p.engine)?.label} · <span className="mono">{p.database || t('all databases')}</span>
                    {p.container && <div className="muted small">docker: {p.container}</div>}
                  </td>
                  <td>{p.schedule ? t('daily at {time}', { time: p.schedule }) : <span className="muted">{t('manual')}</span>}</td>
                  <td>
                    {running[p.id] !== undefined ? (
                      <span>
                        <Spinner /> {running[p.id] || t('Running…')}
                      </span>
                    ) : last ? (
                      <>
                        <span className={last.ok ? 'ok' : 'bad'}>{last.ok ? '✓' : '✕'}</span> {fmtDate(last.at).slice(0, 16)}
                        {last.ok ? (
                          <span className="muted small"> · {fmtBytes(last.size ?? 0)}</span>
                        ) : (
                          <div className="bad small wrap-cell">{last.error}</div>
                        )}
                        {!last.ok && lastOk && <div className="muted small">{t('last good: {time}', { time: fmtDate(lastOk.at).slice(0, 16) })}</div>}
                      </>
                    ) : (
                      <span className="muted">{t('never')}</span>
                    )}
                  </td>
                  <td className="num nowrap">
                    <button className="btn btn-xs btn-primary" onClick={() => run(p)} disabled={running[p.id] !== undefined}>
                      {t('Back up now')}
                    </button>{' '}
                    <button className="btn btn-xs" onClick={() => setRestoring(p)} disabled={running[p.id] !== undefined}>
                      {t('Restore…')}
                    </button>{' '}
                    <button className="icon-btn" onClick={(e) => rowMenu(e, p)}>
                      <Icon name="more" />
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}

      {runs.length > 0 && (
        <>
          <h4>{t('Recent runs')}</h4>
          <table className="table">
            <tbody>
              {runs.slice(0, 20).map((r, i) => (
                <tr key={i}>
                  <td className="nowrap">{fmtDate(r.at).slice(0, 16)}</td>
                  <td>{list.find((p) => p.id === r.profileId)?.name ?? '-'}</td>
                  <td>
                    <span className={r.ok ? 'ok' : 'bad'}>{r.ok ? t('OK') : t('Failed')}</span>
                    {r.scheduled && <span className="muted small"> · {t('scheduled')}</span>}
                  </td>
                  <td className="mono small wrap-cell">{r.ok ? r.file?.split(/[\\/]/).pop() : r.error}</td>
                  <td className="num">{r.ok ? fmtBytes(r.size ?? 0) : ''}</td>
                  <td className="num muted">{fmtDuration(Math.round(r.ms / 1000))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {restoring && <RestoreModal serverId={serverId} job={restoring} onClose={() => setRestoring(null)} />}
      {editing && (
        <BackupEditor
          value={editing}
          serverName={server.name}
          onClose={() => setEditing(null)}
          onSave={async (b) => {
            const exists = list.some((x) => x.id === b.id)
            const next: BackupProfileInput[] = exists ? list.map((x) => (x.id === b.id ? b : x)) : [...list, b]
            try {
              await save(next)
              setEditing(null)
            } catch (e) {
              toast(errMsg(e), 'error')
            }
          }}
        />
      )}
    </div>
  )
}

function BackupEditor(props: { value: BackupProfileInput; serverName: string; onClose: () => void; onSave: (b: BackupProfileInput) => void }): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const [b, setB] = useState<BackupProfileInput>({ ...props.value, password: undefined })
  const hadPassword = !!(props.value as BackupProfile).hasPassword
  const [clearPw, setClearPw] = useState(false)
  const set = <K extends keyof BackupProfileInput>(k: K, v: BackupProfileInput[K]): void => setB((x) => ({ ...x, [k]: v }))
  const pick = async (): Promise<void> => {
    const [p] = await api.local.pick(true)
    if (p) set('localDir', p)
  }
  const submit = (e: React.FormEvent): void => {
    e.preventDefault()
    if (!b.localDir.trim()) return toast(t('Choose a folder on this computer'), 'error')
    if (b.schedule && !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.schedule)) return toast(t('Time must look like 03:30'), 'error')
    const engine = ENGINES.find((x) => x.id === b.engine)!
    props.onSave({
      ...b,
      name: b.name.trim() || `${engine.label.split(' ')[0]} ${b.database || t('all databases')}`,
      database: b.database.trim(),
      user: b.user?.trim(),
      container: b.container?.trim(),
      localDir: b.localDir.trim(),
      keep: Math.max(1, Math.min(365, Math.round(b.keep) || 7)),
      // Empty field keeps the saved password; "Remove saved password" clears it.
      password: b.password ? b.password : clearPw ? '' : undefined
    })
  }
  return (
    <Modal
      title={props.value.name ? t('Edit backup job') : t('New backup job')}
      onClose={props.onClose}
      wide
      footer={
        <>
          <button className="btn" type="button" onClick={props.onClose}>
            {t('Cancel')}
          </button>
          <button className="btn btn-primary" form="backup-form">
            {t('Save')}
          </button>
        </>
      }
    >
      <form id="backup-form" className="form-grid" onSubmit={submit}>
        <label>
          {t('Name')}
          <input className="input" value={b.name} onChange={(e) => set('name', e.target.value)} placeholder={`${props.serverName} DB`} autoFocus />
        </label>
        <label>
          {t('Database engine')}
          <select className="input" value={b.engine} onChange={(e) => set('engine', e.target.value as BackupProfile['engine'])}>
            {ENGINES.map((x) => (
              <option key={x.id} value={x.id}>
                {x.label} ({x.tool})
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('Database')} <em className="muted">{t('(empty: all databases)')}</em>
          <input className="input mono" value={b.database} onChange={(e) => set('database', e.target.value)} />
        </label>
        <label>
          {t('Run as')}
          <select className="input" value={b.runAs} onChange={(e) => set('runAs', e.target.value as BackupProfile['runAs'])}>
            <option value="user">{t('SSH user')}</option>
            <option value="sudo">{t('root (sudo)')}</option>
            {b.engine === 'postgres' && <option value="postgres">{t('postgres system user (no password needed)')}</option>}
          </select>
        </label>
        <label>
          {t('Database user')} <em className="muted">{t('(optional)')}</em>
          <input className="input mono" value={b.user ?? ''} onChange={(e) => set('user', e.target.value)} placeholder={b.engine === 'postgres' ? 'postgres' : 'root'} />
        </label>
        <label>
          {t('Database password')} <em className="muted">{hadPassword ? t('(saved: leave empty to keep)') : t('(optional)')}</em>
          <input className="input" type="password" value={b.password ?? ''} onChange={(e) => set('password', e.target.value)} autoComplete="off" />
          {hadPassword && (
            <label className="check small">
              <input type="checkbox" checked={clearPw} onChange={(e) => setClearPw(e.target.checked)} /> {t('Remove saved password')}
            </label>
          )}
        </label>
        <label className="span-2">
          {t('Docker container')} <em className="muted">{t('(optional: run the dump tool inside this container)')}</em>
          <input className="input mono" value={b.container ?? ''} onChange={(e) => set('container', e.target.value)} placeholder="mysql" />
        </label>
        <label className="span-2">
          {t('Save to folder on this computer')}
          <div className="input-row">
            <input className="input mono" value={b.localDir} onChange={(e) => set('localDir', e.target.value)} />
            <button type="button" className="btn" onClick={pick}>
              {t('Browse…')}
            </button>
          </div>
        </label>
        <label>
          {t('Keep the newest')}
          <div className="input-row">
            <input className="input" type="number" min={1} max={365} value={b.keep} onChange={(e) => set('keep', Number(e.target.value))} />
            <span className="muted small">{t('files (older ones are deleted)')}</span>
          </div>
        </label>
        <label>
          {t('Every day at')} <em className="muted">{t('(empty: only by hand)')}</em>
          <input className="input mono" type="time" value={b.schedule ?? ''} onChange={(e) => set('schedule', e.target.value)} />
        </label>
      </form>
    </Modal>
  )
}

/** Load one of the job's backups (or any dump file) back into its database. */
function RestoreModal({ serverId, job, onClose }: { serverId: string; job: BackupProfile; onClose: () => void }): React.JSX.Element {
  const t = useT()
  const { ask, toast } = useUi()
  const [files, setFiles] = useState<{ path: string; name: string; size: number; mtime: number }[] | null>(null)
  const [picked, setPicked] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    api.backup.files(serverId, job.id).then((f) => {
      setFiles(f)
      if (f[0]) setPicked(f[0].path)
    })
  }, [serverId, job.id])

  const other = async (): Promise<void> => {
    const [p] = await api.local.pick(false)
    if (p) {
      setPicked(p)
      setFiles((f) => (f?.some((x) => x.path === p) ? f : [{ path: p, name: p.split(/[\\/]/).pop() ?? p, size: 0, mtime: 0 }, ...(f ?? [])]))
    }
  }
  const target = job.database || t('all databases')
  const restore = async (): Promise<void> => {
    if (!picked) return
    const ok = await ask({
      title: t('Restore database'),
      message: t('Load {file} into {db}? Tables in the dump replace the ones on the server: changes made since this backup are lost.', {
        file: picked.split(/[\\/]/).pop() ?? picked,
        db: target
      }),
      confirmText: t('Restore'),
      danger: true,
      mustType: job.database || 'restore'
    })
    if (!ok) return
    setBusy(true)
    setError('')
    try {
      const r = await api.backup.restore(serverId, job.id, picked)
      if (r.ok) {
        toast(t('Database restored'), 'success')
        onClose()
      } else setError(r.error ?? t('The restore failed'))
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={t('Restore {name}', { name: job.name })}
      onClose={() => !busy && onClose()}
      wide
      footer={
        <>
          <button className="btn" onClick={other} disabled={busy}>
            {t('Other file…')}
          </button>
          <div className="spacer" />
          <button className="btn" onClick={onClose} disabled={busy}>
            {t('Cancel')}
          </button>
          <button className="btn btn-danger" onClick={restore} disabled={busy || !picked}>
            {busy && <Spinner />} {t('Restore')}
          </button>
        </>
      }
    >
      <div className="banner banner-warn small">
        {t('Restoring overwrites data in {db} on the server. Make a fresh backup first if you may need the current data.', { db: target })}
      </div>
      {!files ? (
        <Spinner />
      ) : files.length === 0 ? (
        <div className="empty">{t('No backups of this job in {dir}. Choose a file with "Other file…".', { dir: job.localDir })}</div>
      ) : (
        <div className="restore-list">
          {files.map((f) => (
            <label key={f.path} className={`restore-item ${picked === f.path ? 'on' : ''}`}>
              <input type="radio" name="restore-file" checked={picked === f.path} onChange={() => setPicked(f.path)} />
              <span className="mono">{f.name}</span>
              <span className="muted small">
                {f.mtime ? fmtDate(f.mtime).slice(0, 16) : ''} {f.size ? `· ${fmtBytes(f.size)}` : ''}
              </span>
            </label>
          ))}
        </div>
      )}
      {error && <pre className="pre log-pre bad">{error}</pre>}
    </Modal>
  )
}
