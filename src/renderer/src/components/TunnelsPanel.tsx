import { useCallback, useEffect, useState } from 'react'
import type { TunnelSpec, TunnelStatus } from '@shared/types'
import { api, errMsg } from '../lib'
import { Modal, Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { Icon } from '../icons'

const PRESETS: { name: string; port: number }[] = [
  { name: 'PostgreSQL', port: 5432 },
  { name: 'MySQL', port: 3306 },
  { name: 'MongoDB', port: 27017 },
  { name: 'Redis', port: 6379 },
  { name: 'Web app', port: 3000 }
]

/** Port forwarding (ssh -L): reach a port that only listens on the server, from this computer. */
export function TunnelsPanel({ sid, serverId, active }: { sid: string; serverId: string; active?: boolean }): React.JSX.Element {
  const t = useT()
  const { toast, ask } = useUi()
  const [specs, setSpecs] = useState<TunnelSpec[]>([])
  const [status, setStatus] = useState<Record<string, TunnelStatus>>({})
  const [editing, setEditing] = useState<TunnelSpec | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    const all = await api.servers.list()
    setSpecs(all.find((s) => s.id === serverId)?.tunnels ?? [])
    const st = await api.tunnels.status(sid)
    setStatus(Object.fromEntries(st.map((x) => [x.id, x])))
  }, [sid, serverId])

  // Reload when shown: tunnels can be added elsewhere (Services → Ports).
  useEffect(() => {
    if (active) load()
  }, [active, load])

  useEffect(() => {
    load()
    return api.tunnels.onStatus((s, st) => {
      if (s === sid) setStatus((cur) => ({ ...cur, [st.id]: st }))
    })
  }, [load, sid])

  const save = async (list: TunnelSpec[]): Promise<void> => {
    await api.servers.setExtras(serverId, { tunnels: list })
    setSpecs(list)
  }

  const toggle = async (spec: TunnelSpec): Promise<void> => {
    setBusy(spec.id)
    try {
      if (status[spec.id]?.running) await api.tunnels.stop(sid, spec.id)
      else await api.tunnels.start(sid, spec.id)
    } catch (e) {
      setStatus((cur) => ({ ...cur, [spec.id]: { id: spec.id, running: false, connections: 0, error: errMsg(e) } }))
    } finally {
      setBusy(null)
    }
  }

  const remove = async (spec: TunnelSpec): Promise<void> => {
    const ok = await ask({ local: true, title: t('Delete tunnel'), message: t('Delete "{name}"?', { name: spec.name }), confirmText: t('Delete'), danger: true })
    if (!ok) return
    if (status[spec.id]?.running) await api.tunnels.stop(sid, spec.id)
    await save(specs.filter((x) => x.id !== spec.id))
  }

  return (
    <div className="panel-pad">
      <div className="toolbar">
        <span className="muted small">
          {t('Open a port of the server (e.g. a database that only listens on 127.0.0.1) on this computer, through the SSH connection.')}
        </span>
        <div className="spacer" />
        <button
          className="btn btn-sm btn-primary"
          onClick={() => setEditing({ id: '', name: '', localPort: 0, remoteHost: '127.0.0.1', remotePort: 0, autoStart: false })}
        >
          <Icon name="plus" /> {t('New tunnel')}
        </button>
      </div>
      {!specs.length ? (
        <div className="empty">
          <p>{t('No tunnels yet.')}</p>
          <div className="snippets" style={{ justifyContent: 'center' }}>
            {PRESETS.map((p) => (
              <button
                key={p.name}
                className="chip"
                onClick={() => setEditing({ id: '', name: p.name, localPort: p.port, remoteHost: '127.0.0.1', remotePort: p.port, autoStart: false })}
              >
                <Icon name="plus" /> {p.name}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>{t('Name')}</th>
              <th>{t('On this computer')}</th>
              <th>{t('On the server')}</th>
              <th>{t('Status')}</th>
              <th className="actions-col" />
            </tr>
          </thead>
          <tbody>
            {specs.map((sp) => {
              const st = status[sp.id]
              return (
                <tr key={sp.id}>
                  <td>
                    <b>{sp.name}</b> {sp.autoStart && <span className="badge">{t('auto')}</span>}
                  </td>
                  <td className="mono">
                    <button className="link mono" title={t('Copy')} onClick={() => (navigator.clipboard.writeText(`127.0.0.1:${sp.localPort}`), toast(t('Copied'), 'success'))}>
                      127.0.0.1:{sp.localPort}
                    </button>
                  </td>
                  <td className="mono muted">
                    {sp.remoteHost}:{sp.remotePort}
                  </td>
                  <td>
                    {st?.running ? (
                      <span className="badge badge-online">
                        {t('open')} · {t('{n} conn.', { n: st.connections })}
                      </span>
                    ) : (
                      <span className="badge">{t('stopped')}</span>
                    )}
                    {st?.error && <div className="bad small wrap-cell">{st.error}</div>}
                  </td>
                  <td className="actions">
                    {busy === sp.id ? (
                      <Spinner />
                    ) : (
                      <button className={`btn btn-xs ${st?.running ? '' : 'btn-primary'}`} onClick={() => toggle(sp)}>
                        {st?.running ? t('Stop') : t('Start')}
                      </button>
                    )}
                    <button className="btn btn-xs" disabled={st?.running} title={st?.running ? t('Stop it first') : ''} onClick={() => setEditing(sp)}>
                      {t('Edit')}
                    </button>
                    <button className="btn btn-xs btn-danger" onClick={() => remove(sp)}>
                      {t('Delete')}
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {editing && (
        <TunnelForm
          initial={editing}
          taken={specs.filter((x) => x.id !== editing.id).map((x) => x.localPort)}
          onClose={() => setEditing(null)}
          onSave={async (spec) => {
            const list = editing.id ? specs.map((x) => (x.id === editing.id ? spec : x)) : [...specs, spec]
            await save(list)
            setEditing(null)
          }}
        />
      )}
    </div>
  )
}

function TunnelForm(props: { initial: TunnelSpec; taken: number[]; onClose: () => void; onSave: (s: TunnelSpec) => void }): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const i = props.initial
  const [f, setF] = useState({
    name: i.name,
    localPort: i.localPort ? String(i.localPort) : '',
    remoteHost: i.remoteHost || '127.0.0.1',
    remotePort: i.remotePort ? String(i.remotePort) : '',
    autoStart: !!i.autoStart
  })
  const submit = (): void => {
    const lp = Number(f.localPort)
    const rp = Number(f.remotePort)
    if (!Number.isInteger(rp) || rp < 1 || rp > 65535) return toast(t('Server port must be 1–65535'), 'error')
    if (!Number.isInteger(lp) || lp < 1 || lp > 65535) return toast(t('Local port must be 1–65535'), 'error')
    if (props.taken.includes(lp)) return toast(t('Another tunnel already uses local port {port}', { port: lp }), 'error')
    if (!f.remoteHost.trim()) return toast(t('Enter the host'), 'error')
    props.onSave({
      id: i.id || crypto.randomUUID(),
      name: f.name.trim() || `${f.remoteHost}:${rp}`,
      localPort: lp,
      remoteHost: f.remoteHost.trim(),
      remotePort: rp,
      autoStart: f.autoStart
    })
  }
  return (
    <Modal
      title={i.id ? t('Edit tunnel') : t('New tunnel')}
      onClose={props.onClose}
      footer={
        <>
          <button className="btn" onClick={props.onClose}>
            {t('Cancel')}
          </button>
          <button className="btn btn-primary" onClick={submit}>
            {t('Save')}
          </button>
        </>
      }
    >
      <div className="form-grid">
        <label className="span-2">
          {t('Name')}
          <input className="input" autoFocus value={f.name} placeholder="PostgreSQL" onChange={(e) => setF({ ...f, name: e.target.value })} />
        </label>
        <label>
          {t('Host, as seen from the server')}
          <input className="input mono" value={f.remoteHost} onChange={(e) => setF({ ...f, remoteHost: e.target.value })} />
        </label>
        <label>
          {t('Port on the server')}
          <input
            className="input mono"
            value={f.remotePort}
            placeholder="5432"
            onChange={(e) => setF({ ...f, remotePort: e.target.value, localPort: f.localPort || e.target.value })}
          />
        </label>
        <label>
          {t('Port on this computer')}
          <input className="input mono" value={f.localPort} placeholder="5432" onChange={(e) => setF({ ...f, localPort: e.target.value })} />
        </label>
        <label className="check check-block">
          <input type="checkbox" checked={f.autoStart} onChange={(e) => setF({ ...f, autoStart: e.target.checked })} />
          {t('Start automatically when connected')}
        </label>
        <p className="muted small span-2">
          {t('Then connect your tool (TablePlus, DBeaver, a browser…) to 127.0.0.1:{port}. Only this computer can use the port.', {
            port: f.localPort || '…'
          })}
        </p>
      </div>
    </Modal>
  )
}
