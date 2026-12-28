import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Pm2Process } from '@shared/types'
import { api, errMsg, fmtBytes, fmtDuration, RISKY_COMMAND, stripAnsi } from '../lib'
import { Spinner, useUi } from '../ui'
import type { LogSource } from './LogsPanel'
import { useT } from '../i18n'
import { HistoryInput, recentKey, useRecent } from './HistoryInput'
import { Icon } from '../icons'
import { AppChart, Pm2HealthBanner, Sparkline, useAppMetrics } from './Pm2Extras'

/** Quote an app name for the shell when needed. */
const shq = (s: string): string => (/^[\w.@:/=+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

/** pm2 sub-commands that never end: they belong in the Logs tab or the terminal. */
const STREAMING = new Set(['logs', 'log', 'monit', 'dash', 'dashboard', 'attach'])

/** pm2 sub-commands offered while the first word is typed. */
const SUBCOMMANDS = [
  'ls', 'start', 'restart', 'reload', 'stop', 'delete', 'describe', 'env', 'scale', 'flush', 'reset', 'save', 'resurrect',
  'startup', 'unstartup', 'update', 'reloadLogs', 'ping', 'report', 'prettylist', 'sendSignal', 'install', 'set', 'conf'
]
/** Sub-commands whose next word is an app: the app names are offered there. */
const TAKES_APP = new Set(['restart', 'reload', 'stop', 'delete', 'del', 'describe', 'show', 'info', 'flush', 'reset', 'scale', 'start', 'sendSignal'])

export function Pm2Panel(props: { sid: string; serverId: string; active: boolean; onOpenLogs: (s: LogSource) => void }): React.JSX.Element {
  const t = useT()
  const { sid } = props
  const { toast, ask, menu } = useUi()
  const [procs, setProcs] = useState<Pm2Process[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [auto, setAuto] = useState(true)
  const [expanded, setExpanded] = useState<number | null>(null)
  const [output, setOutput] = useState<{ title: string; text: string; ok: boolean } | null>(null)
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // Every pm2 command run here (typed or by a button), newest first, to run again quickly.
  const recent = useRecent<string>(recentKey('pm2', props.serverId), { max: 40 })
  const [cmd, setCmd] = useState('')
  // Bumped after every action: the reboot / save check runs again.
  const [version, setVersion] = useState(0)
  const appMetrics = useAppMetrics(props.serverId, props.active)
  const cmdRef = useRef<HTMLInputElement>(null)
  // Completions for what is typed: a sub-command, then an app name. Recent commands come first.
  const suggestions = useMemo(() => {
    const m = /^(pm2\s+)?(.*)$/.exec(cmd)!
    const lead = m[1] ?? ''
    const rest = m[2]
    const out: { text: string; hint?: string; fixed: true }[] = []
    const first = /^(\S*)$/.exec(rest)
    if (first && first[1]) {
      for (const sub of SUBCOMMANDS) if (sub.startsWith(first[1]) && sub !== first[1]) out.push({ text: `${lead}${sub} `, fixed: true })
    }
    const app = /^(\S+)\s+(\S*)$/.exec(rest)
    if (app && TAKES_APP.has(app[1])) {
      const seen = new Set<string>()
      for (const p of [{ name: 'all', status: '' }, ...(procs ?? [])]) {
        if (seen.has(p.name) || !p.name.startsWith(app[2]) || p.name === app[2]) continue
        seen.add(p.name)
        out.push({ text: `${lead}${app[1]} ${shq(p.name)}`, hint: p.status || t('every app'), fixed: true })
      }
    }
    return out
  }, [cmd, procs, t])
  const cmdItems = [...recent.items.map((text) => ({ text })), ...suggestions.filter((x) => !recent.items.includes(x.text.trim()))]

  const load = useCallback(async () => {
    try {
      const list = await api.pm2.list(sid)
      setProcs(list)
      // Forget selected apps that no longer exist.
      setSelected((cur) => {
        const names = new Set(list.map((p) => p.name))
        const next = new Set([...cur].filter((n) => names.has(n)))
        return next.size === cur.size ? cur : next
      })
      setError('')
    } catch (e) {
      setError(errMsg(e))
    }
  }, [sid])

  useEffect(() => {
    if (!props.active) return
    load()
    if (!auto) return
    const tt = setInterval(load, 5000)
    return () => clearInterval(tt)
  }, [props.active, auto, load])

  const run = async (action: string, target?: string, opts: { confirm?: string; flags?: string[] } = {}): Promise<void> => {
    if (opts.confirm) {
      const ok = await ask({ title: `pm2 ${action}`, message: opts.confirm, confirmText: action, danger: action === 'delete' || action === 'stop' })
      if (!ok) return
    }
    const key = `${action}:${target ?? ''}`
    recent.add([action, target !== undefined ? shq(target) : '', ...(opts.flags ?? [])].filter(Boolean).join(' '))
    setBusy(key)
    try {
      const r = await api.pm2.action(sid, action, target, opts.flags)
      const text = stripAnsi(r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim()
      setOutput({ title: `pm2 ${action} ${target ?? ''}`, text, ok: r.code === 0 })
      if (r.code === 0) toast(t('pm2 {action} {app}: done', { action, app: target ?? '' }), 'success')
      else toast(t('pm2 {action} failed (exit {code})', { action, code: String(r.code) }), 'error')
      await load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
      setVersion((v) => v + 1)
    }
  }

  /** A pm2 command typed in the box (without the leading "pm2"). */
  const runTyped = async (raw = cmd): Promise<void> => {
    const args = raw.trim().replace(/^pm2\s+/, '')
    if (!args || busy) return
    const sub = args.split(/\s+/)[0]
    if (STREAMING.has(sub)) {
      toast(t('"pm2 {cmd}" keeps running and cannot be shown here: use the Logs tab or the Terminal.', { cmd: sub }), 'error')
      return
    }
    if (RISKY_COMMAND.test(`pm2 ${args}`)) {
      const ok = await ask({ title: t('Risky command'), message: `$ pm2 ${args}`, confirmText: t('Run'), danger: true })
      if (!ok) return
    }
    recent.add(args)
    setCmd(args)
    setBusy('typed')
    try {
      const r = await api.ssh.run(sid, `pm2 ${args}`)
      const text = stripAnsi(r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim()
      setOutput({ title: `pm2 ${args}`, text, ok: r.code === 0 })
      if (r.code !== 0) toast(t('pm2 {action} failed (exit {code})', { action: sub, code: String(r.code) }), 'error')
      await load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
      setVersion((v) => v + 1)
      cmdRef.current?.focus()
    }
  }

  /** Change the number of instances of a cluster app. */
  const scale = async (p: Pm2Process): Promise<void> => {
    const current = (procs ?? []).filter((x) => x.name === p.name).length
    const v = await ask({
      title: t('Scale "{name}"', { name: p.name }),
      message: t('Number of instances (now {n}). "+2" adds two, "max" uses every CPU core.', { n: current }),
      input: String(current),
      confirmText: t('Scale')
    })
    if (typeof v !== 'string') return
    const n = v.trim()
    if (!/^(\+?\d{1,3}|max)$/.test(n)) return toast(t('Enter a number, +N or max'), 'error')
    await runTyped(`scale ${shq(p.name)} ${n}`)
  }

  /** Same action on every selected app, one after another (a rolling reload). */
  const runBatch = async (action: 'reload' | 'restart' | 'stop' | 'start'): Promise<void> => {
    const names = [...selected]
    if (!names.length) return
    if (action !== 'reload' && action !== 'start') {
      const ok = await ask({
        title: `pm2 ${action}`,
        message: t('{action} {n} apps: {names}?', { action, n: names.length, names: names.join(', ') }),
        confirmText: action,
        danger: action === 'stop'
      })
      if (!ok) return
    }
    setBusy(`batch:${action}`)
    try {
      const r = await api.pm2.batch(sid, action, names, action === 'reload' || action === 'restart' ? ['--update-env'] : [])
      const failed = r.results.filter((x) => !x.ok).map((x) => x.name)
      const summary = r.results.map((x) => `${x.ok ? '✔' : '✖'} ${x.name}`).join('\n')
      setOutput({ title: `pm2 ${action} ${names.join(' ')}`, text: `${summary}\n\n${stripAnsi(r.output)}`.trim(), ok: !failed.length })
      if (failed.length) toast(t('pm2 {action}: {ok}/{n} done, failed: {failed}', { action, ok: names.length - failed.length, n: names.length, failed: failed.join(', ') }), 'error')
      else toast(t('pm2 {action}: {n} apps done', { action, n: names.length }), 'success')
      await load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
      setVersion((v) => v + 1)
    }
  }

  const list = (procs ?? []).filter((p) => !filter || p.name.toLowerCase().includes(filter.toLowerCase()))
  // Cluster apps appear once per instance; selection works on names.
  const visibleNames = [...new Set(list.map((p) => p.name))]
  const allVisibleSelected = visibleNames.length > 0 && visibleNames.every((n) => selected.has(n))
  const toggle = (name: string): void =>
    setSelected((cur) => {
      const next = new Set(cur)
      if (!next.delete(name)) next.add(name)
      return next
    })
  const toggleVisible = (): void =>
    setSelected((cur) => {
      const next = new Set(cur)
      visibleNames.forEach((n) => (allVisibleSelected ? next.delete(n) : next.add(n)))
      return next
    })
  const namespaces = useMemo(() => {
    const m = new Map<string, string[]>()
    for (const p of procs ?? []) {
      const ns = p.namespace || 'default'
      if (!m.get(ns)?.includes(p.name)) m.set(ns, [...(m.get(ns) ?? []), p.name])
    }
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [procs])
  const logsOf = (p: Pm2Process, which: 'out' | 'err' | 'both'): LogSource => ({
    label: `${p.name} (${which === 'both' ? 'out + err' : which})`,
    files: [which !== 'err' ? p.outLog : undefined, which !== 'out' ? p.errLog : undefined].filter((x): x is string => Boolean(x))
  })

  return (
    <div className="panel-pad pm2">
      <div className="toolbar">
        <button className="btn btn-sm" onClick={load}>
          <Icon name="refresh" /> {t("Refresh")}
        </button>
        <label className="check">
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> {t('Auto refresh (5s)')}
        </label>
        <input className="input filter" placeholder={t("Filter apps…")} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div className="spacer" />
        <button className="btn btn-sm" disabled={!!busy} onClick={() => run('reload', 'all', { confirm: t('Reload ALL apps (zero-downtime for cluster mode)?'), flags: ['--update-env'] })}>
          {t("Reload all")}
        </button>
        <button className="btn btn-sm" disabled={!!busy} onClick={() => run('restart', 'all', { confirm: t('Restart ALL apps?'), flags: ['--update-env'] })}>
          {t("Restart all")}
        </button>
        <button className="btn btn-sm" disabled={!!busy} onClick={() => run('save')} title={t("Save the process list so it is restored on reboot")}>
          {t("Save")}
        </button>
      </div>

      <form
        className="pm2-cmd"
        onSubmit={(e) => {
          e.preventDefault()
          void runTyped()
        }}
      >
        <HistoryInput
          className="input input-sm"
          prefix="pm2"
          inputRef={cmdRef}
          value={cmd}
          onChange={setCmd}
          items={cmdItems}
          onRemove={(i) => recent.remove(cmdItems[i].text)}
          onClear={recent.clear}
          placeholder={t('start ecosystem.config.js --env production · restart api · scale web 4 … (↓ for recent)')}
        />
        <button className="btn btn-sm btn-primary" type="submit" disabled={!!busy || !cmd.trim()}>
          {busy === 'typed' ? <Spinner /> : t('Run')}
        </button>
      </form>

      {error && <div className="banner banner-error">{error}</div>}
      {!!procs?.length && <Pm2HealthBanner sid={sid} serverId={props.serverId} active={props.active} version={version} onOutput={setOutput} />}
      {!procs && !error && (
        <div>
          <Spinner /> {t('Loading pm2 processes…')}
        </div>
      )}
      {procs && procs.length === 0 && <div className="empty">{t("No PM2 processes on this server.")}</div>}

      {procs && procs.length > 1 && (
        <div className="bulk-bar">
          {selected.size > 0 ? (
            <>
              <b>{t('{n} selected', { n: selected.size })}</b>
              <button className="btn btn-xs btn-primary" disabled={!!busy} onClick={() => runBatch('reload')}>
                {busy === 'batch:reload' ? <Spinner /> : t('Reload')}
              </button>
              <button className="btn btn-xs" disabled={!!busy} onClick={() => runBatch('restart')}>
                {busy === 'batch:restart' ? <Spinner /> : t('Restart')}
              </button>
              <button className="btn btn-xs" disabled={!!busy} onClick={() => runBatch('stop')}>
                {busy === 'batch:stop' ? <Spinner /> : t('Stop')}
              </button>
              <button className="btn btn-xs" disabled={!!busy} onClick={() => runBatch('start')}>
                {busy === 'batch:start' ? <Spinner /> : t('Start')}
              </button>
              <button className="btn btn-xs" onClick={() => setSelected(new Set())}>
                {t('Clear selection')}
              </button>
            </>
          ) : (
            <span className="muted small">{t('Tick apps to reload or restart several at once. Type in the filter, then tick the header box to select by name.')}</span>
          )}
          {namespaces.length > 1 && (
            <>
              <div className="spacer" />
              <span className="muted small">{t('Namespace:')}</span>
              {namespaces.map(([ns, names]) => (
                <button key={ns} className="chip" title={names.join(', ')} onClick={() => setSelected(new Set(names))}>
                  {ns} ({names.length})
                </button>
              ))}
            </>
          )}
        </div>
      )}

      {list.length > 0 && (
        <table className="table pm2-table">
          <thead>
            <tr>
              <th className="check-col">
                <input type="checkbox" checked={allVisibleSelected} onChange={toggleVisible} title={filter ? t('Select all matching "{q}"', { q: filter }) : t('Select all')} />
              </th>
              <th>{t("ID")}</th>
              <th>{t("Name")}</th>
              <th>{t("Status")}</th>
              <th className="num">{t("CPU")}</th>
              <th className="num">{t("Memory")}</th>
              <th className="num">{t("Uptime")}</th>
              <th className="num" title={t('Restarts')}>
                <Icon name="restart" size={13} />
              </th>
              <th>{t("Mode")}</th>
              <th style={{ textAlign: 'right' }}>{t("Actions")}</th>
            </tr>
          </thead>
          <tbody>
            {list.map((p) => {
              const b = (a: string): boolean => busy === `${a}:${p.name}`
              return (
                <FragmentRow key={p.pm_id}>
                  <tr
                    className={expanded === p.pm_id || selected.has(p.name) ? 'selected' : ''}
                    onContextMenu={(e) =>
                      menu(e, [
                        { label: t('Reload'), disabled: !!busy, onClick: () => run('reload', p.name, { flags: ['--update-env'] }) },
                        { label: t('Restart'), disabled: !!busy, onClick: () => run('restart', p.name, { flags: ['--update-env'] }) },
                        p.status === 'online'
                          ? { label: t('Stop'), disabled: !!busy, onClick: () => run('stop', p.name, { confirm: t('Stop "{name}"?', { name: p.name }) }) }
                          : { label: t('Start'), disabled: !!busy, onClick: () => run('start', p.name) },
                        '-',
                        { label: t('Logs'), onClick: () => props.onOpenLogs(logsOf(p, 'both')) },
                        { label: t('Error log only'), onClick: () => props.onOpenLogs(logsOf(p, 'err')) },
                        { label: expanded === p.pm_id ? t('Hide details') : t('Show details'), onClick: () => setExpanded(expanded === p.pm_id ? null : p.pm_id) },
                        '-',
                        { label: t('Copy name'), onClick: () => (navigator.clipboard.writeText(p.name), toast(t('Copied'), 'success')) }
                      ])
                    }
                  >
                    <td className="check-col">
                      <input type="checkbox" checked={selected.has(p.name)} onChange={() => toggle(p.name)} />
                    </td>
                    <td className="muted">{p.pm_id}</td>
                    <td>
                      <button className="link" onClick={() => setExpanded(expanded === p.pm_id ? null : p.pm_id)}>
                        {p.name}
                      </button>
                      {p.namespace && p.namespace !== 'default' && <span className="ns-tag">{p.namespace}</span>}
                    </td>
                    <td>
                      <span className={`badge badge-${p.status}`}>{p.status}</span>
                    </td>
                    <td className="num">{p.cpu}%</td>
                    <td className="num">
                      <span className="mem-cell">
                        <Sparkline points={appMetrics[p.name]} title={t('Memory, last hour (all instances)')} />
                        {fmtBytes(p.memory)}
                      </span>
                    </td>
                    <td className="num">{p.uptime ? fmtDuration(Date.now() - p.uptime) : '-'}</td>
                    <td className={`num ${p.restarts > 10 ? 'bad' : ''}`}>{p.restarts}</td>
                    <td className="muted">
                      {p.mode}
                      {p.mode === 'cluster' && p.instances ? ` ×${p.instances}` : ''}
                    </td>
                    <td className="actions">
                      <button className="btn btn-xs btn-primary" disabled={!!busy} onClick={() => run('reload', p.name, { flags: ['--update-env'] })}>
                        {b('reload') ? <Spinner /> : t('Reload')}
                      </button>
                      <button className="btn btn-xs" disabled={!!busy} onClick={() => run('restart', p.name, { flags: ['--update-env'] })}>
                        {b('restart') ? <Spinner /> : t('Restart')}
                      </button>
                      {p.status === 'online' ? (
                        <button className="btn btn-xs" disabled={!!busy} onClick={() => run('stop', p.name, { confirm: t('Stop "{name}"?', { name: p.name }) })}>
                          {t("Stop")}
                        </button>
                      ) : (
                        <button className="btn btn-xs" disabled={!!busy} onClick={() => run('start', p.name)}>
                          {t("Start")}
                        </button>
                      )}
                      <button className="btn btn-xs" onClick={() => props.onOpenLogs(logsOf(p, 'both'))}>
                        {t("Logs")}
                      </button>
                      <button className="btn btn-xs" onClick={() => props.onOpenLogs(logsOf(p, 'err'))} title={t("Error log only")}>
                        {t("Errors")}
                      </button>
                    </td>
                  </tr>
                  {expanded === p.pm_id && (
                    <tr className="detail-row">
                      <td colSpan={10}>
                        <dl className="details">
                          <dt>{t("Script")}</dt>
                          <dd className="mono">{p.script}</dd>
                          <dt>{t("Working dir")}</dt>
                          <dd className="mono">{p.cwd}</dd>
                          <dt>{t("Out log")}</dt>
                          <dd className="mono">{p.outLog}</dd>
                          <dt>{t("Error log")}</dt>
                          <dd className="mono">{p.errLog}</dd>
                          {p.version && (
                            <>
                              <dt>{t("Version")}</dt>
                              <dd>{p.version}</dd>
                            </>
                          )}
                        </dl>
                        <AppChart serverId={props.serverId} name={p.name} />
                        <div className="detail-actions">
                          <button className="btn btn-xs" disabled={!!busy} onClick={() => runTyped(`describe ${shq(p.name)}`)} title={t('Everything pm2 knows about the app: paths, restarts, interpreter, git revision…')}>
                            {t('Describe')}
                          </button>
                          <button className="btn btn-xs" disabled={!!busy} onClick={() => runTyped(`env ${p.pm_id}`)} title={t('The environment variables this instance runs with')}>
                            {t('Environment')}
                          </button>
                          {p.mode === 'cluster' && (
                            <button className="btn btn-xs" disabled={!!busy} onClick={() => scale(p)}>
                              {t('Scale…')}
                            </button>
                          )}
                          <button className="btn btn-xs" disabled={!!busy} onClick={() => run('flush', p.name, { confirm: t('Empty the log files of "{name}"?', { name: p.name }) })}>
                            {t("Flush logs")}
                          </button>
                          <button className="btn btn-xs" disabled={!!busy} onClick={() => run('reset', p.name)}>
                            {t("Reset counters")}
                          </button>
                          <button
                            className="btn btn-xs btn-danger"
                            disabled={!!busy}
                            onClick={() => run('delete', p.name, { confirm: t('Delete "{name}" from PM2? The app is stopped and removed from the list.', { name: p.name }) })}
                          >
                            {t("Delete")}
                          </button>
                        </div>
                      </td>
                    </tr>
                  )}
                </FragmentRow>
              )
            })}
          </tbody>
        </table>
      )}

      {output && (
        <div className="output-panel">
          <div className="output-head">
            <span className={output.ok ? 'ok' : 'bad'}>$ {output.title}</span>
            <div className="spacer" />
            <button className="icon-btn" title={t('Copy')} onClick={() => (navigator.clipboard.writeText(output.text), toast(t('Copied'), 'success'))}>
              <Icon name="copy" />
            </button>
            <button className="icon-btn" title={t('Close')} onClick={() => setOutput(null)}>
              <Icon name="x" />
            </button>
          </div>
          <pre className="pre output">{output.text || t('(no output)')}</pre>
        </div>
      )}
    </div>
  )
}

function FragmentRow({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <>{children}</>
}
