import { useCallback, useEffect, useState } from 'react'
import type { SshConfigHost, SshConfigScan } from '@shared/types'
import { api, errMsg } from '../lib'
import { Modal, Spinner, useUi } from '../ui'
import { useT } from '../i18n'

const baseName = (p: string): string => p.split(/[\\/]/).pop() ?? p

/** Pick hosts from ~/.ssh/config (or another config file) and add them as servers. */
export function ImportSshConfig(props: { onClose: () => void; onImported: () => void }): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const [scan, setScan] = useState<SshConfigScan | null>(null)
  const [loading, setLoading] = useState(true)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [group, setGroup] = useState('SSH config')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (path?: string) => {
    setLoading(true)
    try {
      const r = await api.servers.scanSshConfig(path)
      setScan(r)
      // Pre-tick what can be imported: not already saved, and no proxy we can't follow.
      setChecked(new Set(r.hosts.filter((h) => !h.existingId && (!h.proxy || h.jump)).map((h) => h.alias)))
    } catch (e) {
      setScan({ path: path ?? '~/.ssh/config', hosts: [], error: errMsg(e) })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const hosts = scan?.hosts ?? []
  const allChecked = hosts.length > 0 && hosts.every((h) => checked.has(h.alias))
  const toggle = (alias: string): void =>
    setChecked((cur) => {
      const next = new Set(cur)
      if (!next.delete(alias)) next.add(alias)
      return next
    })

  const notes = (h: SshConfigHost): { text: string; level: 'warn' | 'info' }[] => {
    const n: { text: string; level: 'warn' | 'info' }[] = []
    if (h.existingName) n.push({ text: t('Already added as "{name}"', { name: h.existingName }), level: 'info' })
    if (h.jump) n.push({ text: t('Connects through {jump}', { jump: h.jump }), level: 'info' })
    else if (h.proxy) n.push({ text: t('Uses ProxyCommand or a multi-hop ProxyJump ({proxy}), not supported', { proxy: h.proxy }), level: 'warn' })
    if (h.keyStatus === 'encrypted') n.push({ text: t('Key has a passphrase: enter it in the server settings after import'), level: 'info' })
    if (h.keyStatus === 'missing') n.push({ text: t('Key file not found: will use a password'), level: 'warn' })
    if (h.keyStatus === 'invalid') n.push({ text: t('Key file could not be read: will use a password'), level: 'warn' })
    if (h.keyStatus === 'none') n.push({ text: t('No key: will use a password, set it after import'), level: 'info' })
    return n
  }

  const doImport = async (): Promise<void> => {
    let list = hosts.filter((h) => checked.has(h.alias))
    if (!list.length) return
    // A jump host from this config that isn't saved yet is imported too, and before the hosts using it.
    for (const h of [...list]) {
      const j = h.jump && hosts.find((x) => x.alias === h.jump)
      if (j && !j.existingId && !list.includes(j)) list.push(j)
    }
    const usedAsJump = new Set(list.map((h) => h.jump).filter(Boolean))
    list = [...list.filter((h) => usedAsJump.has(h.alias)), ...list.filter((h) => !usedAsJump.has(h.alias))]
    setBusy(true)
    const saved = await api.servers.list()
    const savedIds = new Map<string, string>()
    const resolveJump = (j: string): string | undefined => {
      const byAlias = hosts.find((x) => x.alias === j)
      if (byAlias) return savedIds.get(byAlias.alias) ?? byAlias.existingId
      const m = /^(?:([^@]+)@)?([^:@]+)(?::(\d+))?$/.exec(j)
      if (!m) return undefined
      return saved.find((s) => s.host === m[2] && s.port === (Number(m[3]) || 22) && (!m[1] || s.username === m[1]))?.id
    }
    let ok = 0
    const needSecret: string[] = []
    const noJump: string[] = []
    for (const h of list) {
      // A missing or unreadable key falls back to a password, as ssh itself skips it.
      const useKey = !!h.identityFile && (h.keyStatus === 'ok' || h.keyStatus === 'encrypted')
      const jumpServerId = h.jump ? resolveJump(h.jump) : undefined
      if (h.jump && !jumpServerId) noJump.push(`${h.alias} → ${h.jump}`)
      try {
        const rec = await api.servers.save({
          name: h.alias,
          host: h.host,
          port: h.port,
          username: h.user,
          authType: useKey ? 'key' : 'password',
          privateKeyPath: useKey ? h.identityFile : undefined,
          group: group.trim() || undefined,
          jumpServerId
        })
        savedIds.set(h.alias, rec.id)
        ok++
        if (!useKey || h.keyStatus === 'encrypted') needSecret.push(h.alias)
      } catch (e) {
        toast(`${h.alias}: ${errMsg(e)}`, 'error')
      }
    }
    setBusy(false)
    toast(t('Imported {n} server(s)', { n: ok }), 'success')
    if (needSecret.length) toast(t('Set a password or key passphrase for: {names}', { names: needSecret.join(', ') }), 'info')
    if (noJump.length) toast(t('Jump host not found, add it and set "Connect through" for: {names}', { names: noJump.join(', ') }), 'error')
    props.onImported()
    props.onClose()
  }

  return (
    <Modal
      title={t('Import from SSH config')}
      onClose={props.onClose}
      wide
      footer={
        <>
          <label className="check">
            {t('Group')}
            <input className="input input-sm" value={group} onChange={(e) => setGroup(e.target.value)} placeholder={t('(none)')} />
          </label>
          <div className="spacer" />
          <button className="btn" onClick={props.onClose}>
            {t('Cancel')}
          </button>
          <button className="btn btn-primary" disabled={busy || !checked.size} onClick={doImport}>
            {busy ? <Spinner /> : t('Import {n}', { n: checked.size })}
          </button>
        </>
      }
    >
      <div className="import-head">
        <span className="mono small">{scan?.path ?? '~/.ssh/config'}</span>
        <div className="spacer" />
        <button
          className="btn btn-sm"
          onClick={async () => {
            const p = await api.servers.pickSshConfig()
            if (p) load(p)
          }}
        >
          {t('Choose file…')}
        </button>
      </div>
      {loading ? (
        <div className="empty">
          <Spinner />
        </div>
      ) : scan?.error ? (
        <div className="banner banner-error">{scan.error}</div>
      ) : !hosts.length ? (
        <div className="empty">{t('No hosts found. Wildcard entries (Host *) and Match blocks are skipped.')}</div>
      ) : (
        <div className="import-table-wrap">
          <table className="table import-table">
            <thead>
              <tr>
                <th className="check-col">
                  <input type="checkbox" checked={allChecked} onChange={() => setChecked(allChecked ? new Set() : new Set(hosts.map((h) => h.alias)))} />
                </th>
                <th>{t('Name')}</th>
                <th>{t('Address')}</th>
                <th>{t('Key')}</th>
                <th>{t('Notes')}</th>
              </tr>
            </thead>
            <tbody>
              {hosts.map((h) => (
                <tr key={h.alias} className={checked.has(h.alias) ? 'selected' : ''} onClick={() => toggle(h.alias)}>
                  <td className="check-col" onClick={(e) => e.stopPropagation()}>
                    <input type="checkbox" checked={checked.has(h.alias)} onChange={() => toggle(h.alias)} />
                  </td>
                  <td>
                    <b>{h.alias}</b>
                  </td>
                  <td className="mono small">
                    {h.user}@{h.host}
                    {h.port !== 22 ? `:${h.port}` : ''}
                  </td>
                  <td className="mono small" title={h.identityFile}>
                    {h.identityFile ? baseName(h.identityFile) : '—'}
                  </td>
                  <td className="small import-notes">
                    {notes(h).map((n, i) => (
                      <div key={i} className={n.level === 'warn' ? 'warn' : 'muted'}>
                        {n.level === 'warn' ? '⚠ ' : ''}
                        {n.text}
                      </div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  )
}
