import { useEffect, useMemo, useRef, useState } from 'react'
import type { ConflictPolicy, FindResult, GrepHit, RemoteEntry } from '@shared/types'
import { api, errMsg, fmtBytes, fmtDate, parentPath } from '../lib'
import { Modal, Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { diffLines, withContext } from '../diff'
import { HistoryInput, recentKey, useRecent } from './HistoryInput'
import { Icon } from '../icons'

// ---------------------------------------------------------------- permissions

const WHO = ['Owner', 'Group', 'Others'] as const
const WHAT = [
  { label: 'Read', bit: 4 },
  { label: 'Write', bit: 2 },
  { label: 'Execute', bit: 1 }
] as const

/** chmod with checkboxes or an octal number, and chown, for the selected files and folders. */
export function PermissionsModal(props: { sid: string; entries: RemoteEntry[]; onClose: () => void; onDone: () => void }): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const first = props.entries[0]
  const startMode = first ? first.mode & 0o777 : 0o644
  const [mode, setMode] = useState(startMode)
  const [octal, setOctal] = useState(startMode.toString(8).padStart(3, '0'))
  const [recursive, setRecursive] = useState(false)
  const [owner, setOwner] = useState('')
  const [origOwner, setOrigOwner] = useState('')
  const [busy, setBusy] = useState(false)
  const hasDir = props.entries.some((e) => e.type === 'dir')
  const mixed = props.entries.some((e) => (e.mode & 0o777) !== startMode)

  useEffect(() => {
    if (!first) return
    api.ssh
      .exec(props.sid, `stat -c '%U:%G' -- '${first.path.replace(/'/g, `'\\''`)}' 2>/dev/null`)
      .then((r) => {
        const o = r.stdout.trim()
        setOwner(o)
        setOrigOwner(o)
      })
      .catch(() => undefined)
  }, [props.sid, first])

  const setBits = (m: number): void => {
    setMode(m)
    setOctal(m.toString(8).padStart(3, '0'))
  }
  const toggle = (who: number, bit: number): void => setBits(mode ^ (bit << ((2 - who) * 3)))

  const apply = async (): Promise<void> => {
    const paths = props.entries.map((e) => e.path)
    setBusy(true)
    try {
      if (mode !== startMode || mixed || recursive) await api.sftp.chmod(props.sid, paths, mode, recursive)
      if (owner.trim() && owner.trim() !== origOwner) await api.sftp.chown(props.sid, paths, owner.trim(), recursive)
      toast(t('Permissions updated'), 'success')
      props.onDone()
      props.onClose()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const presets: { m: number; hint: string }[] = [
    { m: 0o644, hint: t('files') },
    { m: 0o755, hint: t('folders, scripts') },
    { m: 0o600, hint: t('secrets (.env, keys)') },
    { m: 0o700, hint: t('private folder') }
  ]
  return (
    <Modal
      title={props.entries.length === 1 ? t('Permissions: {name}', { name: first.name }) : t('Permissions: {n} items', { n: props.entries.length })}
      onClose={props.onClose}
      footer={
        <>
          <button className="btn" onClick={props.onClose}>
            {t('Cancel')}
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={apply}>
            {busy ? <Spinner /> : t('Apply')}
          </button>
        </>
      }
    >
      <table className="table perm-table">
        <thead>
          <tr>
            <th />
            {WHAT.map((w) => (
              <th key={w.label}>{t(w.label)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {WHO.map((who, wi) => (
            <tr key={who}>
              <td>{t(who)}</td>
              {WHAT.map((w) => (
                <td key={w.label}>
                  <input type="checkbox" checked={!!(mode & (w.bit << ((2 - wi) * 3)))} onChange={() => toggle(wi, w.bit)} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="input-row">
        <label className="check">
          {t('Octal')}
          <input
            className="input input-sm mono num-input"
            value={octal}
            onChange={(e) => {
              setOctal(e.target.value)
              if (/^[0-7]{3,4}$/.test(e.target.value)) setMode(parseInt(e.target.value, 8) & 0o7777)
            }}
          />
        </label>
        {presets.map((p) => (
          <button key={p.m} className="chip" onClick={() => setBits(p.m)} title={p.hint}>
            {p.m.toString(8)} <span className="muted">{p.hint}</span>
          </button>
        ))}
      </div>
      {mixed && <p className="warn small">{t('The selected items have different permissions; all will be set to this.')}</p>}
      <label className="span-2">
        <span className="muted small">{t('Owner (user:group) — changing it usually needs sudo')}</span>
        <input className="input mono" value={owner} placeholder="www-data:www-data" onChange={(e) => setOwner(e.target.value)} />
      </label>
      {hasDir && (
        <label className="check check-block">
          <input type="checkbox" checked={recursive} onChange={(e) => setRecursive(e.target.checked)} />
          {t('Apply to everything inside the folders too (-R)')}
        </label>
      )}
    </Modal>
  )
}

// ---------------------------------------------------------------- find

/** A search inside files, kept with its options so picking it from history restores them. */
interface TextSearch {
  q: string
  include: string
  regex: boolean
  matchCase: boolean
}

/** Search under the current folder: file names (find -iname) or the text inside files (grep -r). */
export function FindModal(props: {
  sid: string
  serverId: string
  dir: string
  onClose: () => void
  onGo: (dir: string, select?: string) => void
  /** Open a file in the editor at a line (search inside files). */
  onOpenAt?: (path: string, line: number) => void
}): React.JSX.Element {
  const t = useT()
  const [mode, setMode] = useState<'name' | 'text'>(() => (localStorage.getItem('serverhub.findMode') === 'text' ? 'text' : 'name'))
  const [q, setQ] = useState('')
  const [include, setInclude] = useState('')
  const [regex, setRegex] = useState(false)
  const [matchCase, setMatchCase] = useState(false)
  // The folder searched: the open one, or any other typed / picked from recent ones.
  const [dir, setDir] = useState(props.dir)
  const [searchedDir, setSearchedDir] = useState(props.dir)
  const recentNames = useRecent<string>(recentKey('findName', props.serverId))
  const recentTexts = useRecent<TextSearch>(recentKey('findText', props.serverId))
  const recentDirs = useRecent<string>(recentKey('findDir', props.serverId))
  const [res, setRes] = useState<{ results: FindResult[]; truncated: boolean } | null>(null)
  const [hits, setHits] = useState<{ results: GrepHit[]; truncated: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const switchMode = (m: 'name' | 'text'): void => {
    setMode(m)
    localStorage.setItem('serverhub.findMode', m)
    setErr('')
  }

  const search = async (): Promise<void> => {
    if (!q.trim()) return
    const where = dir.trim().replace(/(.)\/+$/, '$1') || props.dir
    setBusy(true)
    setErr('')
    try {
      if (mode === 'name') {
        recentNames.add(q.trim())
        setRes(await api.sftp.find(props.sid, where, q))
      } else {
        recentTexts.add({ q, include: include.trim(), regex, matchCase })
        setHits(await api.sftp.grep(props.sid, where, q, { regex, caseSensitive: matchCase, include }))
      }
      setSearchedDir(where)
      recentDirs.add(where)
    } catch (e) {
      setErr(errMsg(e))
    } finally {
      setBusy(false)
    }
  }

  const rel = (p: string): string => (p.startsWith(searchedDir) ? p.slice(searchedDir.length).replace(/^\//, '') || p : p)
  const enter = (e: React.KeyboardEvent): void => {
    if (e.key === 'Enter') void search()
  }
  // Hits grouped by file, in the order grep found them.
  const groups: [string, GrepHit[]][] = []
  for (const h of hits?.results ?? []) {
    const g = groups.at(-1)
    if (g && g[0] === h.path) g[1].push(h)
    else groups.push([h.path, [h]])
  }
  const openHit = (h: GrepHit): void => {
    props.onClose()
    if (props.onOpenAt) props.onOpenAt(h.path, h.line)
    else props.onGo(parentPath(h.path), h.path)
  }
  return (
    <Modal title={t('Find in {path}', { path: dir || props.dir })} onClose={props.onClose} wide>
      <div className="seg find-mode">
        <button className={mode === 'name' ? 'active' : ''} onClick={() => switchMode('name')}>
          {t('File names')}
        </button>
        <button className={mode === 'text' ? 'active' : ''} onClick={() => switchMode('text')}>
          {t('Inside files')}
        </button>
      </div>
      <div className="find-dir">
        <span className="muted small">{t('Folder')}</span>
        <HistoryInput
          className="input input-sm"
          value={dir}
          onChange={setDir}
          items={recentDirs.items.map((text) => ({ text }))}
          onRemove={(i) => recentDirs.remove(recentDirs.items[i])}
          onClear={recentDirs.clear}
          onKeyDown={enter}
          placeholder={props.dir}
        />
        {dir !== props.dir && (
          <button className="btn btn-xs" onClick={() => setDir(props.dir)} title={t('Back to the open folder')}>
            {t('Current folder')}
          </button>
        )}
      </div>
      <div className="input-row">
        {mode === 'name' ? (
          <HistoryInput
            className="input"
            autoFocus
            value={q}
            onChange={setQ}
            items={recentNames.items.map((text) => ({ text }))}
            onRemove={(i) => recentNames.remove(recentNames.items[i])}
            onClear={recentNames.clear}
            onKeyDown={enter}
            placeholder={t('Part of the name, or a pattern like *.log')}
          />
        ) : (
          <HistoryInput
            className="input"
            autoFocus
            value={q}
            onChange={setQ}
            items={recentTexts.items.map((x) => ({
              text: x.q,
              hint: [x.include, x.regex && 'regex', x.matchCase && 'Aa'].filter(Boolean).join(' · ') || undefined
            }))}
            onPick={(i) => {
              const x = recentTexts.items[i]
              setQ(x.q)
              setInclude(x.include)
              setRegex(x.regex)
              setMatchCase(x.matchCase)
            }}
            onRemove={(i) => recentTexts.remove(recentTexts.items[i])}
            onClear={recentTexts.clear}
            onKeyDown={enter}
            placeholder={regex ? t('Regular expression, e.g. DB_(HOST|PORT)') : t('Text to look for, e.g. DB_HOST')}
          />
        )}
        <button className="btn btn-primary" disabled={busy || !q.trim()} onClick={search}>
          {busy ? <Spinner /> : t('Find')}
        </button>
      </div>
      {mode === 'text' && (
        <div className="find-opts">
          <input className="input" value={include} placeholder={t('Only these files, e.g. *.js *.env (optional)')} onChange={(e) => setInclude(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && search()} />
          <label className="check">
            <input type="checkbox" checked={matchCase} onChange={(e) => setMatchCase(e.target.checked)} /> {t('Match case')}
          </label>
          <label className="check">
            <input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} /> {t('Regex')}
          </label>
        </div>
      )}
      <p className="muted small">
        {mode === 'name'
          ? t('Searches all subfolders, skipping node_modules, .git and other disks.')
          : t('Searches text files in all subfolders, skipping binaries, node_modules, .git, vendor and dist. At most 20 lines per file.')}
      </p>
      {err && <div className="banner banner-error">{err}</div>}
      {mode === 'name' && res && (
        <div className="find-results">
          {!res.results.length && <div className="empty">{t('Nothing found')}</div>}
          {res.results.map((r) => (
            <div
              key={r.path}
              className="find-row"
              onDoubleClick={() => {
                props.onClose()
                if (r.type === 'dir') props.onGo(r.path)
                else props.onGo(parentPath(r.path), r.path)
              }}
            >
              <span className="ficon">{r.type === 'dir' ? '📁' : r.type === 'link' ? '🔗' : '📄'}</span>
              <span className="mono small">{rel(r.path)}</span>
              <span className="spacer" />
              {r.type !== 'dir' && <span className="muted small">{fmtBytes(r.size)}</span>}
            </div>
          ))}
          {res.truncated && <p className="warn small">{t('Only the first {n} results are shown. Be more specific.', { n: res.results.length })}</p>}
          {res.results.length > 0 && <p className="muted small">{t('Double-click to open its folder.')}</p>}
        </div>
      )}
      {mode === 'text' && hits && (
        <div className="find-results">
          {!hits.results.length && <div className="empty">{t('Nothing found')}</div>}
          {hits.results.length > 0 && <p className="muted small">{t('{n} line(s) in {f} file(s). Double-click a line to open the file there.', { n: hits.results.length, f: groups.length })}</p>}
          {groups.map(([file, list]) => (
            <div key={file} className="grep-file">
              <div className="grep-name mono small" onDoubleClick={() => openHit(list[0])} title={file}>
                📄 {rel(file)} <span className="muted">· {list.length}</span>
                <button
                  className="btn btn-xs grep-folder"
                  onClick={() => {
                    props.onClose()
                    props.onGo(parentPath(file), file)
                  }}
                >
                  {t('Show in folder')}
                </button>
              </div>
              {list.map((h) => (
                <div key={h.line} className="find-row grep-row" onDoubleClick={() => openHit(h)}>
                  <span className="grep-line mono small muted">{h.line}</span>
                  <span className="mono small grep-text">{highlight(h.text.trim(), q, regex, matchCase)}</span>
                </div>
              ))}
            </div>
          ))}
          {hits.truncated && <p className="warn small">{t('Only the first {n} results are shown. Be more specific.', { n: hits.results.length })}</p>}
        </div>
      )}
    </Modal>
  )
}

/** The matching part of a line in bold. */
function highlight(text: string, q: string, regex: boolean, matchCase: boolean): React.ReactNode {
  let re: RegExp
  try {
    re = new RegExp(regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), matchCase ? 'g' : 'gi')
  } catch {
    return text
  }
  const out: React.ReactNode[] = []
  let last = 0
  for (const m of text.matchAll(re)) {
    if (!m[0]) break
    out.push(text.slice(last, m.index), <mark key={m.index}>{m[0]}</mark>)
    last = m.index + m[0].length
  }
  out.push(text.slice(last))
  return out
}

// ---------------------------------------------------------------- .env

/** A file is edited as a table of variables when it looks like dotenv. */
export function isEnvFile(name: string): boolean {
  return /^\.env(\..+)?$/i.test(name) || /\.env$/i.test(name)
}

interface EnvRow {
  id: number
  /** A variable, or any other line (comment, blank) kept as is. */
  kind: 'var' | 'other'
  exported?: boolean
  key: string
  value: string
  text?: string
}

const SECRET_RE = /(secret|password|passwd|pass|token|key|private|credential|auth|dsn|database_url|conn)/i
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/

function parseEnv(content: string): EnvRow[] {
  let id = 0
  return content
    .replace(/\r\n/g, '\n')
    .replace(/\n$/, '')
    .split('\n')
    .map((line): EnvRow => {
      const m = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=(.*)$/.exec(line)
      if (!m) return { id: id++, kind: 'other', key: '', value: '', text: line }
      return { id: id++, kind: 'var', exported: !!m[1], key: m[2], value: m[3] }
    })
}

function serializeEnv(rows: EnvRow[]): string {
  return rows.map((r) => (r.kind === 'other' ? (r.text ?? '') : `${r.exported ? 'export ' : ''}${r.key}=${r.value}`)).join('\n') + '\n'
}

/** Table editor for .env files: values of secret-looking keys are hidden until shown. */
export function EnvEditorModal(props: {
  path: string
  content: string
  onSave: (content: string) => Promise<boolean>
  onRaw: (content: string) => void
  onClose: () => void
}): React.JSX.Element {
  const t = useT()
  const { ask } = useUi()
  const [rows, setRows] = useState<EnvRow[]>(() => parseEnv(props.content))
  const [shown, setShown] = useState<Set<number>>(new Set())
  const [showAll, setShowAll] = useState(false)
  const [filter, setFilter] = useState('')
  // Compared in normalised form, so just opening a file never counts as a change.
  const [saved, setSaved] = useState(() => serializeEnv(parseEnv(props.content)))
  const [busy, setBusy] = useState(false)
  const text = useMemo(() => serializeEnv(rows), [rows])
  const dirty = text !== saved

  const vars = rows.filter((r) => r.kind === 'var')
  const dupes = new Set(vars.map((r) => r.key).filter((k, i, a) => k && a.indexOf(k) !== i))
  const invalid = vars.filter((r) => !KEY_RE.test(r.key))
  const q = filter.toLowerCase()

  const update = (id: number, patch: Partial<EnvRow>): void => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)))
  const save = async (): Promise<void> => {
    if (invalid.length) return
    setBusy(true)
    if (await props.onSave(text)) setSaved(text)
    setBusy(false)
  }
  const close = async (): Promise<void> => {
    if (dirty && !(await ask({ local: true, title: t('Unsaved changes'), message: t('Discard your changes?'), confirmText: t('Discard'), danger: true }))) return
    props.onClose()
  }

  return (
    <Modal
      title={`${dirty ? '● ' : ''}${props.path}`}
      onClose={close}
      wide
      footer={
        <>
          <button className="btn btn-sm" onClick={() => props.onRaw(text)}>
            {t('Edit as text')}
          </button>
          <span className="muted small">{t('{n} variables', { n: vars.length })}</span>
          <div className="spacer" />
          <button className="btn" onClick={close}>
            {t('Close')}
          </button>
          <button className="btn btn-primary" disabled={!dirty || busy || invalid.length > 0} onClick={save}>
            {busy ? <Spinner /> : t('Save')}
          </button>
        </>
      }
    >
      <div className="toolbar" style={{ padding: '0 0 8px' }}>
        <input className="input input-sm filter" placeholder={t('Filter variables…')} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <label className="check">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
          {t('Show all values')}
        </label>
        <div className="spacer" />
        <button
          className="btn btn-sm"
          onClick={() => {
            const id = Math.max(0, ...rows.map((r) => r.id)) + 1
            setRows((rs) => [...rs, { id, kind: 'var', key: '', value: '' }])
            setShown((s) => new Set(s).add(id))
          }}
        >
          <Icon name="plus" /> {t('Add variable')}
        </button>
      </div>
      {dupes.size > 0 && <div className="banner banner-warn">{t('Defined more than once (the last one usually wins): {keys}', { keys: [...dupes].join(', ') })}</div>}
      {invalid.length > 0 && <div className="banner banner-error">{t('Invalid name: use letters, digits and _ (not starting with a digit).')}</div>}
      <div className="env-table-wrap">
        <table className="table env-table">
          <tbody>
            {rows.map((r) => {
              if (r.kind === 'other') {
                if (q || !r.text?.trim()) return null
                return (
                  <tr key={r.id} className="env-comment">
                    <td colSpan={4} className="mono muted small">
                      {r.text}
                    </td>
                  </tr>
                )
              }
              if (q && !`${r.key} ${r.value}`.toLowerCase().includes(q)) return null
              const secret = SECRET_RE.test(r.key)
              const visible = showAll || !secret || shown.has(r.id)
              return (
                <tr key={r.id} className={dupes.has(r.key) || !KEY_RE.test(r.key) ? 'env-bad' : ''}>
                  <td style={{ width: '34%' }}>
                    <input className="input input-sm mono" value={r.key} placeholder="NAME" onChange={(e) => update(r.id, { key: e.target.value.trim() })} />
                  </td>
                  <td>
                    <input
                      className="input input-sm mono"
                      type={visible ? 'text' : 'password'}
                      value={r.value}
                      placeholder="value"
                      onChange={(e) => update(r.id, { value: e.target.value })}
                    />
                  </td>
                  <td className="actions" style={{ width: 1 }}>
                    {secret && !showAll && (
                      <button
                        className="icon-btn"
                        title={visible ? t('Hide') : t('Show')}
                        onClick={() =>
                          setShown((s) => {
                            const n = new Set(s)
                            if (!n.delete(r.id)) n.add(r.id)
                            return n
                          })
                        }
                      >
                        {visible ? '🙈' : '👁'}
                      </button>
                    )}
                    <button
                      className="icon-btn"
                      title={t('Copy value')}
                      onClick={() => navigator.clipboard.writeText(r.value.replace(/^(['"])(.*)\1$/, '$2'))}
                    >
                      <Icon name="copy" />
                    </button>
                    <button className="icon-btn" title={t('Delete')} onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}>
                      <Icon name="x" />
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <p className="muted small">{t('Values are saved exactly as typed: add quotes yourself if a value has spaces or #. Comments and blank lines are kept.')}</p>
    </Modal>
  )
}

const CONFLICT_CHOICES: { policy: ConflictPolicy; label: string; help: string }[] = [
  { policy: 'newer', label: 'Only if newer', help: 'Replace a file only when the copy on this computer was changed later. Good for updating a site.' },
  { policy: 'overwrite', label: 'Overwrite all', help: 'Replace what is on the server.' },
  { policy: 'skip', label: 'Skip existing', help: 'Upload only what is not on the server yet.' },
  { policy: 'rename', label: 'Keep both', help: 'Upload under a new name, like "name (1).ext".' }
]

/** Some uploaded items already exist on the server: ask what to do with them. */
export function UploadConflictModal(props: { items: RemoteEntry[]; dir: string; onChoose: (p: ConflictPolicy | null) => void }): React.JSX.Element {
  const t = useT()
  const shown = props.items.slice(0, 8)
  const hasDir = props.items.some((e) => e.type === 'dir')
  return (
    <Modal
      title={t('{n} item(s) already exist in {path}', { n: props.items.length, path: props.dir })}
      onClose={() => props.onChoose(null)}
      footer={
        <button className="btn" onClick={() => props.onChoose(null)}>
          {t('Cancel')}
        </button>
      }
    >
      <div className="conflict-list mono small">
        {shown.map((e) => (
          <div key={e.name}>
            {e.type === 'dir' ? '📁' : '📄'} {e.name}
            <span className="muted">
              {'  '}
              {e.type === 'dir' ? '' : `${fmtBytes(e.size)} · `}
              {t('on the server: {date}', { date: fmtDate(e.mtime) })}
            </span>
          </div>
        ))}
        {props.items.length > shown.length && <div className="muted">{t('…and {n} more', { n: props.items.length - shown.length })}</div>}
      </div>
      {hasDir && <p className="muted small">{t('Folders are merged: the choice applies to each file inside them.')}</p>}
      <div className="conflict-choices">
        {CONFLICT_CHOICES.map((c, i) => (
          <button key={c.policy} className={`conflict-choice ${i === 0 ? 'primary' : ''}`} onClick={() => props.onChoose(c.policy)} autoFocus={i === 0}>
            <b>{t(c.label)}</b>
            <span className="muted small">{t(c.help)}</span>
          </button>
        ))}
      </div>
    </Modal>
  )
}

/** The changes between two versions of a file, with a few lines of context. */
export function DiffView({ before, after }: { before: string; after: string }): React.JSX.Element {
  const t = useT()
  const lines = useMemo(() => diffLines(before, after), [before, after])
  if (!lines) return <div className="empty">{t('Too many changes to show line by line.')}</div>
  const added = lines.filter((l) => l.kind === '+').length
  const removed = lines.filter((l) => l.kind === '-').length
  if (!added && !removed) return <div className="empty">{t('No changes.')}</div>
  return (
    <div className="diff">
      <div className="diff-head small">
        <span className="ok">+{added}</span> <span className="bad">−{removed}</span> {t('lines')}
      </div>
      <div className="diff-body mono">
        {withContext(lines).map((l, i) =>
          l === null ? (
            <div key={i} className="diff-gap">
              <Icon name="more" />
            </div>
          ) : (
            <div key={i} className={`diff-line ${l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : ''}`}>
              <span className="diff-no">{l.a ?? ''}</span>
              <span className="diff-no">{l.b ?? ''}</span>
              <span className="diff-sign">{l.kind}</span>
              <span className="diff-text">{l.text || ' '}</span>
            </div>
          )
        )}
      </div>
    </div>
  )
}

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp', avif: 'image/avif' }
export const IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|ico|bmp|avif)$/i

/** Show an image from the server. */
export function ImagePreviewModal(props: { sid: string; entry: RemoteEntry; onClose: () => void; onDownload: () => void }): React.JSX.Element {
  const t = useT()
  const [src, setSrc] = useState<string | null>(null)
  const [err, setErr] = useState('')
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  /** fit: as large as the window allows (small images are enlarged); actual: real pixels, scrollable. */
  const [zoom, setZoom] = useState<'fit' | 'actual'>('fit')
  const box = useRef<HTMLDivElement>(null)
  const [boxSize, setBoxSize] = useState<{ w: number; h: number } | null>(null)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setBoxSize({ w: el.clientWidth - 16, h: el.clientHeight - 16 }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // Fit: shrink big images, enlarge small ones (at most 8×).
  const k = size && boxSize ? Math.min(boxSize.w / size.w, boxSize.h / size.h, 8) : 1
  useEffect(() => {
    const ext = props.entry.name.split('.').pop()?.toLowerCase() ?? ''
    api.sftp
      .readBase64(props.sid, props.entry.path)
      .then((b64) => setSrc(`data:${MIME[ext] ?? 'application/octet-stream'};base64,${b64}`))
      .catch((e) => setErr(errMsg(e)))
  }, [props.sid, props.entry.path, props.entry.name])
  return (
    <Modal
      title={props.entry.name}
      onClose={props.onClose}
      wide
      footer={
        <>
          <span className="muted small">
            {fmtBytes(props.entry.size)}
            {size ? ` · ${size.w}×${size.h}` : ''}
          </span>
          <div className="spacer" />
          {src && (
            <div className="seg seg-sm">
              <button className={zoom === 'fit' ? 'active' : ''} onClick={() => setZoom('fit')}>
                {t('Fit')}
              </button>
              <button className={zoom === 'actual' ? 'active' : ''} onClick={() => setZoom('actual')}>
                100%
              </button>
            </div>
          )}
          <button className="btn" onClick={props.onDownload}>
            <Icon name="download" /> {t('Download')}
          </button>
          <button className="btn btn-primary" onClick={props.onClose}>
            {t('Close')}
          </button>
        </>
      }
    >
      <div ref={box} className={`image-preview zoom-${zoom}`}>
        {err ? (
          <div className="bad">{err}</div>
        ) : !src ? (
          <Spinner />
        ) : (
          <img
            src={src}
            alt={props.entry.name}
            title={zoom === 'fit' ? t('Click for real size') : t('Click to fit')}
            // Icons and pixel art stay sharp when enlarged.
            className={zoom === 'fit' && k >= 2 ? 'pixelated' : ''}
            style={zoom === 'fit' && size ? { width: Math.round(size.w * k), height: Math.round(size.h * k) } : undefined}
            onClick={() => setZoom((z) => (z === 'fit' ? 'actual' : 'fit'))}
            onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          />
        )}
      </div>
    </Modal>
  )
}
