import { useState } from 'react'
import type { SyncStatus } from '@shared/types'
import { api, errMsg, fmtDate } from '../lib'
import { Modal, Spinner, useUi } from '../ui'
import { useT } from '../i18n'

const DEFAULT_IGNORE = 'node_modules, .git, .DS_Store, *.swp, *.tmp, .idea, .vscode'
const IGNORE_KEY = 'serverhub.syncIgnore'

/** Start uploading a local folder to the current server folder whenever a file in it changes. */
export function SyncModal(props: {
  sid: string
  remoteDir: string
  localDir: string
  onClose: () => void
  onStarted: (transferId: string | undefined, localDir: string, remoteDir: string) => void
}): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const [localDir, setLocalDir] = useState(props.localDir)
  const [remoteDir, setRemoteDir] = useState(props.remoteDir)
  const [ignore, setIgnore] = useState(() => localStorage.getItem(IGNORE_KEY) ?? DEFAULT_IGNORE)
  const [initial, setInitial] = useState(true)
  const [busy, setBusy] = useState(false)

  const pick = async (): Promise<void> => {
    const [p] = await api.local.pick(true)
    if (p) setLocalDir(p)
  }
  const start = async (): Promise<void> => {
    if (!localDir.trim()) return toast(t('Choose a folder on this computer'), 'error')
    setBusy(true)
    try {
      localStorage.setItem(IGNORE_KEY, ignore)
      const list = ignore.split(',').map((x) => x.trim()).filter(Boolean)
      const r = await api.sync.start(props.sid, localDir.trim(), remoteDir.trim(), list, initial)
      props.onStarted(r.transferId, localDir.trim(), r.status.remoteDir)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={t('Sync a folder to the server')}
      onClose={props.onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={props.onClose}>
            {t('Cancel')}
          </button>
          <button className="btn btn-primary" onClick={start} disabled={busy}>
            {busy ? <Spinner /> : '⟲'} {t('Start syncing')}
          </button>
        </>
      }
    >
      <p className="muted small">
        {t('Every file saved in the local folder is uploaded to the server folder within a second. The sync starts again by itself each time you connect to this server, until you press "Stop sync". Files deleted locally are kept on the server.')}
      </p>
      <div className="form-grid">
        <label className="span-2">
          {t('Folder on this computer')}
          <div className="input-row">
            <input className="input mono" value={localDir} onChange={(e) => setLocalDir(e.target.value)} />
            <button className="btn" onClick={pick}>
              {t('Browse…')}
            </button>
          </div>
        </label>
        <label className="span-2">
          {t('Folder on the server')}
          <input className="input mono" value={remoteDir} onChange={(e) => setRemoteDir(e.target.value)} />
        </label>
        <label className="span-2">
          {t('Skip')} <em className="muted">{t('(names or *.ext, separated by commas)')}</em>
          <input className="input mono" value={ignore} onChange={(e) => setIgnore(e.target.value)} />
        </label>
        <label className="check check-block span-2">
          <input type="checkbox" checked={initial} onChange={(e) => setInitial(e.target.checked)} />
          <span>{t('First upload the files that are newer on this computer (or missing on the server)')}</span>
        </label>
      </div>
    </Modal>
  )
}

/** Running syncs of this server, shown above the file list. */
export function SyncBar({ syncs, onStop, onGo }: { syncs: SyncStatus[]; onStop: (id: string) => void; onGo: (remoteDir: string) => void }): React.JSX.Element {
  const t = useT()
  return (
    <div className="sync-bar">
      {syncs.map((s) => (
        <div key={s.id} className={`sync-item ${s.error ? 'is-error' : ''}`}>
          <span className="sync-dot" />
          <span className="mono small" title={`${s.localDir} → ${s.remoteDir}`}>
            {s.localDir.split(/[\\/]/).pop()} →{' '}
            <button className="link mono" onClick={() => onGo(s.remoteDir)}>
              {s.remoteDir}
            </button>
          </span>
          <span className="muted small">
            {t('{n} uploaded', { n: s.uploaded })}
            {s.lastFile && s.lastAt ? ` · ${s.lastFile} ${fmtDate(s.lastAt).slice(11)}` : ''}
          </span>
          {s.error && <span className="bad small wrap-cell">{s.error}</span>}
          <div className="spacer" />
          <button className="btn btn-xs" onClick={() => onStop(s.id)}>
            {t('Stop sync')}
          </button>
        </div>
      ))}
    </div>
  )
}
