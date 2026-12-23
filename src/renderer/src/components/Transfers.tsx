import { useEffect, useRef } from 'react'
import type { TransferLogEntry, TransferProgress } from '@shared/types'
import { api, fmtBytes, fmtDuration } from '../lib'
import { useT } from '../i18n'
import { Icon } from '../icons'

export type Transfer = TransferProgress & {
  kind: 'up' | 'down'
  /** Upload: remote folder. Download into a folder: local folder. */
  dir?: string
  startedAt: number
  endedAt?: number
  /** Bytes per second, smoothed. */
  speed: number
  sampleAt: number
  sampleBytes: number
  log: TransferLogEntry[]
  showLog?: boolean
}

const MAX_LOG = 5000

export function newTransfer(id: string, kind: 'up' | 'down', extra: Partial<Transfer> = {}): Transfer {
  const now = Date.now()
  return { transferId: id, file: '', transferred: 0, total: 0, kind, startedAt: now, speed: 0, sampleAt: now, sampleBytes: 0, log: [], ...extra }
}

/** Fold a progress event into the transfer: append its log entries and update the speed estimate. */
export function applyProgress(tt: Transfer, p: TransferProgress): Transfer {
  const now = Date.now()
  let { speed, sampleAt, sampleBytes } = tt
  const dt = now - sampleAt
  if (dt >= 500) {
    const inst = ((p.transferred - sampleBytes) * 1000) / dt
    speed = speed ? speed * 0.6 + inst * 0.4 : inst
    sampleAt = now
    sampleBytes = p.transferred
  }
  const log = p.log?.length ? [...tt.log, ...p.log].slice(-MAX_LOG) : tt.log
  return { ...tt, ...p, log, speed, sampleAt, sampleBytes, endedAt: p.done ? now : tt.endedAt }
}

export function TransferList(props: {
  transfers: Transfer[]
  onToggleLog: (id: string) => void
  onClose: (id: string) => void
  /** Start a new transfer with only the files that failed. */
  onRetry?: (id: string) => void
}): React.JSX.Element | null {
  if (!props.transfers.length) return null
  return (
    <div className="transfers">
      {props.transfers.map((tt) => (
        <TransferRow
          key={tt.transferId}
          tt={tt}
          onToggleLog={() => props.onToggleLog(tt.transferId)}
          onClose={() => props.onClose(tt.transferId)}
          onRetry={props.onRetry && (() => props.onRetry!(tt.transferId))}
        />
      ))}
    </div>
  )
}

function TransferRow({ tt, onToggleLog, onClose, onRetry }: { tt: Transfer; onToggleLog: () => void; onClose: () => void; onRetry?: () => void }): React.JSX.Element {
  const t = useT()
  const logRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [tt.log.length, tt.showLog])

  const pct = tt.total ? Math.min(100, (tt.transferred / tt.total) * 100) : tt.done ? 100 : 0
  const elapsed = (tt.endedAt ?? Date.now()) - tt.startedAt
  const avg = elapsed > 0 ? (tt.transferred * 1000) / elapsed : 0
  // Big files go first, so bytes can be nearly done while many small files remain:
  // estimate from bytes and from files, and trust whichever says longer.
  const bytesEta = tt.speed > 0 && tt.total > tt.transferred ? ((tt.total - tt.transferred) / tt.speed) * 1000 : 0
  const filesLeft = (tt.filesTotal ?? 0) - (tt.filesDone ?? 0)
  const filesEta = tt.filesDone && filesLeft > 0 ? (filesLeft * elapsed) / tt.filesDone : 0
  const eta = tt.done ? 0 : Math.max(bytesEta, filesEta)
  const failed = tt.log.filter((l) => l.error).length
  const where = tt.dir ? (tt.kind === 'up' ? `→ ${tt.dir}` : `→ ${tt.dir}`) : ''

  let status: string
  if (tt.done && tt.cancelled) status = t('Cancelled')
  else if (tt.done && tt.error) status = tt.error
  else if (tt.done && tt.skipped && tt.skipped === tt.filesTotal) status = t('Nothing to upload: all {n} file(s) already on the server', { n: tt.skipped })
  else if (tt.done)
    status =
      t('{n} files, {size} in {time} · {speed}/s', {
        n: (tt.filesTotal ?? 1) - (tt.skipped ?? 0),
        size: fmtBytes(tt.total),
        time: elapsed < 1000 ? `${elapsed}ms` : `${(elapsed / 1000).toFixed(1)}s`,
        speed: fmtBytes(avg)
      }) + (tt.skipped ? ` · ${t('{n} skipped (already there)', { n: tt.skipped })}` : '')
  else if (!tt.filesTotal && !tt.total) status = t('Preparing…')
  else
    status = [
      tt.filesTotal ? t('{a}/{b} files', { a: tt.filesDone ?? 0, b: tt.filesTotal }) : '',
      `${fmtBytes(tt.transferred)} / ${fmtBytes(tt.total)}`,
      tt.speed ? `${fmtBytes(tt.speed)}/s` : '',
      eta >= 1000 ? t('{time} left', { time: fmtDuration(eta) }) : ''
    ]
      .filter(Boolean)
      .join(' · ')

  return (
    <div className={`transfer ${tt.done ? (tt.error ? 'is-error' : 'is-done') : ''}`}>
      <div className="transfer-head">
        <span className="transfer-title" title={where}>
          {tt.kind === 'up' ? '⇪ ' + t('Upload') : '⇩ ' + t('Download')} <span className="muted mono small">{where}</span>
        </span>
        <div className="meter">
          <div className={`meter-fill ${tt.error && !tt.cancelled ? 'crit' : ''}`} style={{ width: `${pct}%` }} />
        </div>
        <span className={`small ${tt.done && tt.error ? 'bad' : 'muted'}`}>{status}</span>
        {(tt.log.length > 0 || (tt.filesTotal ?? 0) > 0) && (
          <button className={`btn btn-xs ${tt.showLog ? 'btn-primary' : ''}`} onClick={onToggleLog}>
            {t('Log')} ({tt.log.length}
            {failed ? <span className="bad"> · {failed} ✖</span> : null})
          </button>
        )}
        {tt.done && failed > 0 && onRetry && (
          <button className="btn btn-xs btn-primary" onClick={onRetry} title={t('Transfer only the files that failed, again')}>
            <Icon name="refresh" /> {t('Retry {n} failed', { n: failed })}
          </button>
        )}
        {tt.done ? (
          <button className="icon-btn" title={t('Close')} onClick={onClose}>
            <Icon name="x" />
          </button>
        ) : (
          <button className="btn btn-xs" onClick={() => api.sftp.cancelTransfer(tt.transferId)}>
            {t('Cancel')}
          </button>
        )}
      </div>
      {!tt.done && tt.active && tt.active.length > 0 && (
        <div className="transfer-active muted small mono">
          {tt.kind === 'up' ? <Icon name="arrow-up" /> : <Icon name="arrow-down" />} {tt.active.slice(0, 4).join('  ·  ')}
          {tt.active.length > 4 ? `  +${tt.active.length - 4}` : ''}
        </div>
      )}
      {tt.showLog && (
        <div className="transfer-log mono" ref={logRef}>
          {tt.log.map((l, i) => (
            <div key={i} className={l.error ? 'bad' : l.skipped ? 'muted' : ''}>
              {l.error ? '✖' : l.skipped ? '–' : '✔'} {l.file}
              <span className="muted">
                {'  '}
                {l.skipped ? t('skipped, already on the server') : `${fmtBytes(l.size)} · ${l.ms < 1000 ? `${l.ms}ms` : `${(l.ms / 1000).toFixed(1)}s`}`}
              </span>
              {l.error && <span> · {l.error}</span>}
            </div>
          ))}
          {!tt.done && <div className="muted">…</div>}
        </div>
      )}
    </div>
  )
}
