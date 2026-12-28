import { useEffect, useMemo, useState } from 'react'
import { useCommandVars } from './CommandVars'
import type { ExecResult, ServerProfile, Snippet } from '@shared/types'
import type { OpenSession } from '../App'
import { api, errMsg, RISKY_COMMAND, stripAnsi } from '../lib'
import { Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { HistoryInput, useRecent } from './HistoryInput'

interface Result {
  state: 'connecting' | 'running' | 'done' | 'error'
  res?: ExecResult
  error?: string
  ms?: number
}

const PICK_KEY = 'serverhub.multirun.pick'

/** Run one command on several servers at once and compare the results side by side. */
export function MultiRun(props: {
  servers: ServerProfile[]
  sessions: OpenSession[]
  onConnect: (s: ServerProfile) => Promise<string | null>
}): React.JSX.Element {
  const t = useT()
  const { ask } = useUi()
  const [picked, setPicked] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(PICK_KEY) ?? '[]') as string[])
    } catch {
      return new Set()
    }
  })
  const [cmd, setCmd] = useState('')
  // Not per server: the same command goes to many.
  const recent = useRecent<string>('serverhub.recent.multirun', { max: 40 })
  const [results, setResults] = useState<Record<string, Result>>({})
  const [running, setRunning] = useState(false)
  const [snippets, setSnippets] = useState<Snippet[]>([])
  const [filter, setFilter] = useState('')

  useEffect(() => {
    api.app.settings().then((s) => setSnippets(s.globalSnippets))
  }, [])

  const setPick = (next: Set<string>): void => {
    localStorage.setItem(PICK_KEY, JSON.stringify([...next]))
    setPicked(next)
  }
  const toggle = (id: string): void => {
    const n = new Set(picked)
    if (!n.delete(id)) n.add(id)
    setPick(n)
  }

  const groups = useMemo(() => {
    const q = filter.toLowerCase()
    const m = new Map<string, ServerProfile[]>()
    for (const s of props.servers) {
      if (q && !`${s.name} ${s.host} ${s.group ?? ''}`.toLowerCase().includes(q)) continue
      const g = s.group?.trim() ?? ''
      m.set(g, [...(m.get(g) ?? []), s])
    }
    return [...m.entries()].sort(([a], [b]) => (a ? 0 : 1) - (b ? 0 : 1) || a.localeCompare(b))
  }, [props.servers, filter])

  const vars = useCommandVars()
  const run = async (): Promise<void> => {
    const targets = props.servers.filter((s) => picked.has(s.id))
    if (!cmd.trim() || !targets.length) return
    const filled = await vars.fill(cmd.trim())
    if (filled === null) return
    const command = filled.trim()
    const prod = targets.filter((s) => s.production)
    const risky = prod.length > 0 && RISKY_COMMAND.test(command)
    const ok = await ask({
      title: t('Run on {n} server(s)?', { n: targets.length }),
      message: `${targets.map((s) => (s.production ? `${s.name} (PRODUCTION)` : s.name)).join(', ')}\n\n$ ${command}`,
      confirmText: t('Run'),
      danger: risky,
      mustType: risky ? (prod.length === 1 ? prod[0].name : 'production') : undefined,
      production: risky && prod.length === 1
    })
    if (!ok) return
    recent.add(cmd.trim())
    setRunning(true)
    setResults(Object.fromEntries(targets.map((s) => [s.id, { state: 'connecting' } as Result])))
    await Promise.all(
      targets.map(async (s) => {
        const set = (r: Result): void => setResults((cur) => ({ ...cur, [s.id]: r }))
        let sid = props.sessions.find((x) => x.server.id === s.id && !x.closed)?.sessionId ?? null
        if (!sid) sid = await props.onConnect(s)
        if (!sid) return set({ state: 'error', error: t('Could not connect') })
        set({ state: 'running' })
        const t0 = Date.now()
        try {
          const res = await api.ssh.run(sid, command)
          set({ state: 'done', res, ms: Date.now() - t0 })
        } catch (e) {
          set({ state: 'error', error: errMsg(e), ms: Date.now() - t0 })
        }
      })
    )
    setRunning(false)
  }

  const order = props.servers.filter((s) => results[s.id])
  const okCount = order.filter((s) => results[s.id].state === 'done' && results[s.id].res?.code === 0).length
  return (
    <div className="multirun">
      <div className="multirun-pick">
        <input className="input input-sm" placeholder={t('Search servers…')} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div className="multirun-list">
          {groups.map(([g, list]) => {
            const all = list.every((s) => picked.has(s.id))
            return (
              <div key={g || '\0'}>
                <label className="check multirun-group">
                  <input
                    type="checkbox"
                    checked={all}
                    onChange={() => {
                      const n = new Set(picked)
                      for (const s of list) if (all) n.delete(s.id)
                      else n.add(s.id)
                      setPick(n)
                    }}
                  />
                  <b>{g || t('No group')}</b>
                </label>
                {list.map((s) => {
                  const on = props.sessions.some((x) => x.server.id === s.id && !x.closed)
                  return (
                    <label key={s.id} className="check multirun-item">
                      <input type="checkbox" checked={picked.has(s.id)} onChange={() => toggle(s.id)} />
                      <span className={`dot ${on ? 'dot-on' : ''}`} />
                      {s.name}
                    </label>
                  )
                })}
              </div>
            )
          })}
        </div>
      </div>
      <div className="multirun-main panel-pad">
        <div className="toolbar">
          <h3 className="view-title">{t('Run on several servers')}</h3>
          {vars.dialog}
          <span className="muted small">{t('{n} selected. Servers that are not connected are connected first.', { n: picked.size })}</span>
        </div>
        {snippets.length > 0 && (
          <div className="snippets">
            {snippets.map((s) => (
              <button key={s.id} className="chip" title={s.command} onClick={() => setCmd(s.command)}>
                {s.name}
              </button>
            ))}
          </div>
        )}
        <div className="input-row">
          <HistoryInput
            className="input mono"
            value={cmd}
            placeholder={t('uptime && df -h / && pm2 ls (↓ for recent)')}
            onChange={setCmd}
            items={recent.items.map((text) => ({ text }))}
            onRemove={(i) => recent.remove(recent.items[i])}
            onClear={recent.clear}
            onKeyDown={(e) => e.key === 'Enter' && !running && run()}
          />
          <button className="btn btn-primary" disabled={running || !cmd.trim() || !picked.size} onClick={run}>
            {running ? <Spinner /> : t('Run')}
          </button>
        </div>
        {order.length > 0 && (
          <div className="muted small">
            {t('{ok} of {n} succeeded', { ok: okCount, n: order.length })}
          </div>
        )}
        <div className="multirun-results">
          {order.map((s) => {
            const r = results[s.id]
            const failed = r.state === 'error' || (r.state === 'done' && r.res?.code !== 0)
            return (
              <div key={s.id} className={`card multirun-card ${failed ? 'dash-bad' : ''}`}>
                <div className="dash-head">
                  <b>{s.name}</b>
                  <div className="spacer" />
                  {r.state === 'connecting' || r.state === 'running' ? (
                    <>
                      <Spinner /> <span className="muted small">{r.state === 'connecting' ? t('connecting…') : t('running…')}</span>
                    </>
                  ) : (
                    <span className={`small ${failed ? 'bad' : 'ok'}`}>
                      {r.state === 'error' ? '✖' : `${t('Exit code')} ${r.res?.code ?? '?'}`}
                      {r.ms !== undefined && <span className="muted"> · {(r.ms / 1000).toFixed(1)}s</span>}
                    </span>
                  )}
                </div>
                {r.error && <div className="bad small">{r.error}</div>}
                {r.res && <pre className="pre output">{stripAnsi(r.res.stdout + (r.res.stderr ? `\n${r.res.stderr}` : '')).trim() || t('(no output)')}</pre>}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
