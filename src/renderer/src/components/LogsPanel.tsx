import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { LogSearchResult, Pm2Process } from '@shared/types'
import { api, ERROR_RE, errMsg, escapeRegExp, fmtBytes, stripAnsi, WARN_RE } from '../lib'
import { Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { HistoryInput, recentKey, useRecent } from './HistoryInput'
import { Icon } from '../icons'

export interface LogSource {
  label: string
  files: string[]
  /** Search every log file inside this folder (search only, no live tail). */
  dir?: string
}

const MAX_LIVE_LINES = 5000

interface Hit {
  file: string
  line: number
  text: string
  match: boolean
  sep?: boolean
}

/**
 * Parse grep/rg output. With --null each line is `file\0` + `12:text` (match) or `12-text` (context);
 * older zgrep may ignore --null, so `file:12:text` is understood too. A break is inserted
 * whenever the file changes or the line numbers jump.
 */
function parseGrep(out: string): Hit[] {
  const hits: Hit[] = []
  let prev: Hit | null = null
  for (const raw of out.split('\n')) {
    if (!raw || raw === '--') continue
    let h: Hit
    const nul = raw.indexOf('\0')
    const m = nul >= 0 ? /^(\d+)([:-])(.*)$/.exec(raw.slice(nul + 1)) : /^(.*?)([:-])(\d+)\2(.*)$/.exec(raw)
    if (m && nul >= 0) h = { file: raw.slice(0, nul), line: Number(m[1]), text: stripAnsi(m[3]), match: m[2] === ':' }
    else if (m) h = { file: m[1], line: Number(m[3]), text: stripAnsi(m[4]), match: m[2] === ':' }
    else h = { file: '', line: 0, text: stripAnsi(raw), match: true }
    if (prev && (prev.file !== h.file || h.line !== prev.line + 1)) hits.push({ file: '', line: 0, text: '', match: false, sep: true })
    hits.push(h)
    prev = h
  }
  return hits
}

function Highlight({ text, re }: { text: string; re: RegExp | null }): React.JSX.Element {
  const t = useT()
  if (!re) return <>{text}</>
  const parts: React.ReactNode[] = []
  let last = 0
  re.lastIndex = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[0] === '') {
      re.lastIndex++
      continue
    }
    parts.push(text.slice(last, m.index), <mark key={m.index}>{m[0]}</mark>)
    last = m.index + m[0].length
  }
  parts.push(text.slice(last))
  return <>{parts}</>
}

function lineClass(text: string): string {
  if (ERROR_RE.test(text)) return 'log-error'
  if (WARN_RE.test(text)) return 'log-warn'
  if (/^==> .* <==$/.test(text)) return 'log-header'
  return ''
}

export function LogsPanel(props: { sid: string; serverId: string; source: LogSource | null; onSourceChange: (s: LogSource) => void }): React.JSX.Element {
  const t = useT()
  const { sid, source } = props
  const { toast } = useUi()
  const [mode, setMode] = useState<'live' | 'search'>('live')
  const [procs, setProcs] = useState<Pm2Process[]>([])
  const [customPath, setCustomPath] = useState('')
  const recentPaths = useRecent<string>(recentKey('logPath', props.serverId))

  const openPath = async (text: string): Promise<void> => {
    const files = text.split(/[\s,]+/).filter(Boolean)
    if (!files.length) return toast(t('Enter a log file path'), 'error')
    recentPaths.add(files.join(' '))
    // A single folder path: search everything inside it.
    if (files.length === 1) {
      const isDir = await api.sftp.list(sid, files[0]).then((r) => r.path, () => null)
      if (isDir) return props.onSourceChange({ label: isDir, files: [], dir: isDir })
    }
    props.onSourceChange({ label: files.join(', '), files })
  }

  useEffect(() => {
    api.pm2.list(sid).then(setProcs).catch(() => setProcs([]))
  }, [sid])

  // A folder can only be searched, not tailed.
  useEffect(() => {
    if (source?.dir) setMode('search')
  }, [source])

  const pm2LogDir = procs.find((p) => p.outLog)?.outLog?.replace(/\/[^/]*$/, '')

  const pickPm2 = (value: string): void => {
    if (value === 'dir' && pm2LogDir) return props.onSourceChange({ label: t('All PM2 logs'), files: [], dir: pm2LogDir })
    const [id, which] = value.split('|')
    const p = procs.find((x) => String(x.pm_id) === id)
    if (!p) return
    const files = [which !== 'err' ? p.outLog : undefined, which !== 'out' ? p.errLog : undefined].filter((x): x is string => Boolean(x))
    props.onSourceChange({ label: `${p.name} (${which === 'both' ? 'out + err' : which})`, files })
  }

  return (
    <div className="logs">
      <div className="toolbar">
        <div className="seg seg-sm">
          <button className={mode === 'live' ? 'active' : ''} onClick={() => setMode('live')}>
            {t("Live tail")}
          </button>
          <button className={mode === 'search' ? 'active' : ''} onClick={() => setMode('search')}>
            {t("Search")}
          </button>
        </div>
        <select className="input input-sm" value="" onChange={(e) => pickPm2(e.target.value)}>
          <option value="">{t("PM2 app logs…")}</option>
          {pm2LogDir && <option value="dir">📁 {t('All PM2 logs (whole folder)')}</option>}
          {procs.map((p) => (
            <optgroup key={p.pm_id} label={`${p.name} (${p.status})`}>
              <option value={`${p.pm_id}|both`}>{p.name}: out + err</option>
              <option value={`${p.pm_id}|out`}>{p.name}: out</option>
              <option value={`${p.pm_id}|err`}>{p.name}: err</option>
            </optgroup>
          ))}
        </select>
        <form
          className="path-form"
          onSubmit={(e) => {
            e.preventDefault()
            void openPath(customPath)
          }}
        >
          <HistoryInput
            className="input input-sm mono"
            placeholder={t("…or a log file or folder: /var/log/nginx")}
            value={customPath}
            onChange={setCustomPath}
            items={recentPaths.items.map((text) => ({ text }))}
            onPick={(i) => {
              setCustomPath(recentPaths.items[i])
              void openPath(recentPaths.items[i])
            }}
            onRemove={(i) => recentPaths.remove(recentPaths.items[i])}
            onClear={recentPaths.clear}
          />
        </form>
      </div>
      {!source ? (
        <div className="empty">{t("Choose a PM2 app or enter a log file path above.")}</div>
      ) : (
        <>
          <div className="log-source muted small">
            {source.dir ? (
              <>
                📁 <b>{source.label}</b>
                {source.label !== source.dir && <> · <span className="mono">{source.dir}</span></>} · {t('folder: search only')}
              </>
            ) : (
              <>
                <b>{source.label}</b> · <span className="mono">{source.files.join('  ·  ')}</span>
              </>
            )}
          </div>
          {/* Keep both mounted so a live tail keeps running while searching. */}
          <div className="log-mode" hidden={mode !== 'live'}>
            {source.dir ? (
              <div className="empty">{t('Live tail needs a file. Pick a PM2 app or a log file, or use Search for this folder.')}</div>
            ) : (
              <LiveTail key={source.files.join('|')} sid={sid} files={source.files} />
            )}
          </div>
          <div className="log-mode" hidden={mode !== 'search'}>
            <SearchView key={source.dir ?? source.files.join('|')} sid={sid} serverId={props.serverId} files={source.files} dir={source.dir} />
          </div>
        </>
      )}
    </div>
  )
}

function LiveTail({ sid, files }: { sid: string; files: string[] }): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const [lines, setLines] = useState<string[]>([])
  const [initial, setInitial] = useState(300)
  const [streamId, setStreamId] = useState<string | null>(null)
  const [paused, setPaused] = useState(false)
  const [filter, setFilter] = useState('')
  const [onlyErrors, setOnlyErrors] = useState(false)
  const [wrap, setWrap] = useState(true)
  const buf = useRef<string[]>([])
  const partial = useRef('')
  const streamRef = useRef<string | null>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const pausedRef = useRef(paused)
  const gen = useRef(0)
  pausedRef.current = paused

  /** The user wants the tail running (it was started and not stopped): restart it after a reconnect. */
  const wanted = useRef(false)

  const stop = useCallback(() => {
    wanted.current = false
    gen.current++
    if (streamRef.current) api.ssh.stop(sid, streamRef.current)
    streamRef.current = null
    setStreamId(null)
  }, [sid])

  const start = useCallback(async () => {
    stop()
    wanted.current = true
    const my = ++gen.current
    buf.current = []
    partial.current = ''
    setLines([])
    try {
      const id = await api.logs.follow(sid, files, initial)
      // Stopped or restarted while we were waiting: drop this stream.
      if (my !== gen.current) return void api.ssh.stop(sid, id)
      streamRef.current = id
      setStreamId(id)
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }, [sid, files, initial, stop, toast])

  // Receive chunks into a buffer; flush to React at most every 150ms.
  useEffect(() => {
    const offData = api.ssh.onStreamData((id, data) => {
      if (id !== streamRef.current) return
      const text = partial.current + stripAnsi(data)
      const parts = text.split('\n')
      partial.current = parts.pop() ?? ''
      buf.current.push(...parts)
      if (buf.current.length > MAX_LIVE_LINES) buf.current.splice(0, buf.current.length - MAX_LIVE_LINES)
    })
    const offClosed = api.ssh.onStreamClosed((id) => {
      if (id === streamRef.current) {
        streamRef.current = null
        setStreamId(null)
      }
    })
    const tt = setInterval(() => {
      if (!pausedRef.current) setLines((prev) => (prev.length === buf.current.length && prev.at(-1) === buf.current.at(-1) ? prev : [...buf.current]))
    }, 150)
    return () => {
      offData()
      offClosed()
      clearInterval(tt)
    }
  }, [])

  const startRef = useRef(start)
  startRef.current = start
  useEffect(
    () =>
      api.ssh.onState((st) => {
        if (st.sessionId === sid && st.state === 'connected' && wanted.current && !streamRef.current) startRef.current()
      }),
    [sid]
  )

  useEffect(() => {
    start()
    return () => {
      gen.current++
      if (streamRef.current) api.ssh.stop(sid, streamRef.current)
      streamRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid, files.join('|')])

  useEffect(() => {
    const el = boxRef.current
    if (el && !paused) el.scrollTop = el.scrollHeight
  }, [lines, paused])

  const re = useMemo(() => (filter ? new RegExp(escapeRegExp(filter), 'gi') : null), [filter])
  const shown = useMemo(
    () => lines.filter((l) => (!onlyErrors || ERROR_RE.test(l)) && (!filter || l.toLowerCase().includes(filter.toLowerCase()))),
    [lines, onlyErrors, filter]
  )

  return (
    <div className="log-view">
      <div className="toolbar">
        {streamId ? (
          <button className="btn btn-sm" onClick={stop}>
            <Icon name="stop" /> {t("Stop")}
          </button>
        ) : (
          <button className="btn btn-sm btn-primary" onClick={start}>
            <Icon name="play" /> {t("Follow")}
          </button>
        )}
        <label className="check">
          {t("Last")}
          <input className="input input-sm num-input" type="number" min={0} max={5000} value={initial} onChange={(e) => setInitial(Number(e.target.value))} />
          {t("lines")}
        </label>
        <button className={`btn btn-sm ${paused ? 'btn-primary' : ''}`} onClick={() => setPaused(!paused)}>
          {paused ? t('Resume scroll') : t('Pause scroll')}
        </button>
        <button className="btn btn-sm" onClick={() => ((buf.current = []), setLines([]))}>
          {t("Clear")}
        </button>
        <input className="input input-sm filter" placeholder={t("Highlight / filter…")} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <label className="check">
          <input type="checkbox" checked={onlyErrors} onChange={(e) => setOnlyErrors(e.target.checked)} /> {t('Errors only')}
        </label>
        <label className="check">
          <input type="checkbox" checked={wrap} onChange={(e) => setWrap(e.target.checked)} /> {t('Wrap')}
        </label>
        <div className="spacer" />
        <span className="muted small">
          {streamId ? <span className="live-dot">● {t('live')}</span> : t('stopped')} · {shown.length}/{lines.length} {t('lines')}
        </span>
      </div>
      <div className={`log-box ${wrap ? 'wrap' : ''}`} ref={boxRef}>
        {shown.map((l, i) => (
          <div key={i} className={`log-line ${lineClass(l)}`}>
            <Highlight text={l} re={re} />
          </div>
        ))}
      </div>
    </div>
  )
}

const GLOB_KEY = 'serverhub.logGlob'

function SearchView({ sid, serverId, files, dir }: { sid: string; serverId: string; files: string[]; dir?: string }): React.JSX.Element {
  const t = useT()
  const [glob, setGlob] = useState(() => localStorage.getItem(GLOB_KEY) ?? '*.log*')
  const [recursive, setRecursive] = useState(true)
  const [summary, setSummary] = useState<LogSearchResult | null>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const [pattern, setPattern] = useState('')
  const [regex, setRegex] = useState(false)
  const [ignoreCase, setIgnoreCase] = useState(true)
  const [context, setContext] = useState(2)
  const [rotated, setRotated] = useState(false)
  const [maxResults, setMaxResults] = useState(1000)
  const [hits, setHits] = useState<Hit[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [searched, setSearched] = useState('')
  const recent = useRecent<{ q: string; rx: boolean }>(recentKey('logSearch', serverId), { max: 30 })

  const search = async (p = pattern, rx = regex): Promise<void> => {
    if (!p.trim()) return
    setPattern(p)
    setRegex(rx)
    recent.add({ q: p, rx })
    setLoading(true)
    setError('')
    try {
      if (dir) localStorage.setItem(GLOB_KEY, glob)
      const r = await api.logs.search(sid, {
        files,
        dirs: dir ? [dir] : [],
        glob: dir ? glob : undefined,
        recursive,
        pattern: p,
        regex: rx,
        ignoreCase,
        context,
        maxResults,
        includeRotated: !dir && rotated
      })
      if (r.error && !r.output) setError(r.error)
      setHits(parseGrep(r.output))
      setSummary(r)
      setSearched(p)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setLoading(false)
    }
  }

  const re = useMemo(() => {
    if (!searched) return null
    try {
      return new RegExp(regex ? searched : escapeRegExp(searched), ignoreCase ? 'gi' : 'g')
    } catch {
      return null
    }
  }, [searched, regex, ignoreCase])

  // Newest matches are at the bottom: show them first.
  useEffect(() => {
    const el = resultsRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [hits])

  const matchCount = hits?.filter((h) => h.match && !h.sep).length ?? 0
  const multiFile = !!dir || new Set(hits?.map((h) => h.file).filter(Boolean)).size > 1
  const fileLabel = (f: string): string => (dir && f.startsWith(dir + '/') ? f.slice(dir.length + 1) : f.split('/').pop() ?? f)

  return (
    <div className="log-view">
      <form
        className="toolbar"
        onSubmit={(e) => {
          e.preventDefault()
          search()
        }}
      >
        <HistoryInput
          className="input input-sm search-input mono"
          autoFocus
          placeholder={t("Search text, e.g. Error, 500, userId=123")}
          value={pattern}
          onChange={setPattern}
          items={recent.items.map((x) => ({ text: x.q, hint: x.rx ? 'regex' : undefined }))}
          onPick={(i) => void search(recent.items[i].q, recent.items[i].rx)}
          onRemove={(i) => recent.remove(recent.items[i])}
          onClear={recent.clear}
        />
        <button className="btn btn-sm btn-primary" type="submit" disabled={loading}>
          {loading ? <Spinner /> : 'Search'}
        </button>
        <label className="check">
          <input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} /> {t('Regex')}
        </label>
        <label className="check">
          <input type="checkbox" checked={ignoreCase} onChange={(e) => setIgnoreCase(e.target.checked)} /> {t('Ignore case')}
        </label>
        <label className="check" title={t("Lines of context around each match")}>
          {t("Context")}
          <input className="input input-sm num-input" type="number" min={0} max={20} value={context} onChange={(e) => setContext(Number(e.target.value))} />
        </label>
        <label className="check" title={t("Keep only the most recent N result lines")}>
          {t("Max")}
          <input className="input input-sm num-input" type="number" min={1} max={20000} value={maxResults} onChange={(e) => setMaxResults(Number(e.target.value))} />
        </label>
        {dir ? (
          <>
            <label className="check" title={t('File name patterns, separated by spaces. Use * for every file.')}>
              {t('Files')}
              <input className="input input-sm mono glob-input" value={glob} onChange={(e) => setGlob(e.target.value)} placeholder="*.log*" />
            </label>
            <label className="check">
              <input type="checkbox" checked={recursive} onChange={(e) => setRecursive(e.target.checked)} /> {t('Subfolders')}
            </label>
          </>
        ) : (
          <label className="check" title={t("Also search rotated files (app.log.1, app.log.gz, …)")}>
            <input type="checkbox" checked={rotated} onChange={(e) => setRotated(e.target.checked)} /> {t('Rotated')}
          </label>
        )}
      </form>
      <div className="quick-searches">
        <span className="muted small">{t("Quick:")}</span>
        {[
          { label: 'error', q: 'error', rx: false },
          { label: 'exception', q: 'exception', rx: false },
          { label: 'unhandled', q: 'unhandled', rx: false },
          { label: 'ECONNREFUSED', q: 'ECONNREFUSED', rx: false },
          { label: 'timeout', q: 'timeout', rx: false },
          { label: 'HTTP 5xx', q: '[" ]5[0-9]{2}[" ]', rx: true }
        ].map((x) => (
          <button key={x.label} className="chip" onClick={() => search(x.q, x.rx)}>
            {x.label}
          </button>
        ))}
        <div className="spacer" />
        {hits && summary && (
          <span className="muted small" title={summary.tool === 'rg' ? 'ripgrep' : 'grep'}>
            {t('{n} matching lines (most recent last)', { n: matchCount })} ·{' '}
            {t('{a}/{b} files, {size}', { a: summary.filesSearched, b: summary.filesTotal, size: fmtBytes(summary.bytesSearched) })}
            {summary.stoppedEarly && <> · {t('older files skipped (enough results)')}</>}
          </span>
        )}
      </div>
      {error && <div className="banner banner-error">{error}</div>}
      <div className="log-box wrap" ref={resultsRef}>
        {hits === null && <div className="empty">{t("Search runs grep on the server, so large logs are fast.")}</div>}
        {hits?.length === 0 && (
          <div className="empty">
            {summary && summary.filesTotal === 0 ? (dir ? t('No files in this folder match "{glob}".', { glob }) : t('Log file not found.')) : t("No matches.")}
          </div>
        )}
        {hits?.map((h, i) =>
          h.sep ? (
            <div key={i} className="log-sep" />
          ) : (
            <div key={i} className={`log-line ${h.match ? 'log-match' : 'log-context'} ${h.match ? lineClass(h.text) : ''}`}>
              <span className="ln">
                {multiFile ? `${fileLabel(h.file)}:` : ''}
                {h.line}
              </span>
              <Highlight text={h.text} re={h.match ? re : null} />
            </div>
          )
        )}
      </div>
    </div>
  )
}
