import { useEffect, useState } from 'react'
import type { SiteCheck, SiteStatus } from '@shared/types'
import { api, errMsg, fmtDate, fmtDuration } from '../lib'
import { Modal, Spinner, useUi } from '../ui'
import { useT } from '../i18n'
import { Icon } from '../icons'

const newId = (): string => Math.random().toString(36).slice(2, 10)

/** Websites checked every few minutes while the app runs; a notification (and alert channels) when one goes down or comes back. */
export function Websites(): React.JSX.Element {
  const t = useT()
  const { ask, toast, menu } = useUi()
  const [sites, setSites] = useState<SiteCheck[]>([])
  const [status, setStatus] = useState<Record<string, SiteStatus>>({})
  const [editing, setEditing] = useState<SiteCheck | null>(null)
  const [checking, setChecking] = useState<Set<string>>(new Set())

  useEffect(() => {
    api.app.settings().then((s) => setSites(s.sites))
    api.uptime.status().then(setStatus)
    return api.uptime.onStatus((st) => setStatus((cur) => ({ ...cur, [st.id]: st })))
  }, [])

  const save = async (next: SiteCheck[]): Promise<void> => {
    const s = await api.app.saveSettings({ sites: next })
    setSites(s.sites)
  }
  const checkNow = async (site: SiteCheck): Promise<void> => {
    setChecking((c) => new Set([...c, site.id]))
    try {
      const st = await api.uptime.check(site.id)
      setStatus((cur) => ({ ...cur, [st.id]: st }))
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setChecking((c) => {
        const n = new Set(c)
        n.delete(site.id)
        return n
      })
    }
  }
  const remove = async (site: SiteCheck): Promise<void> => {
    const ok = await ask({ title: t('Stop watching'), message: t('Stop watching {name}?', { name: site.name }), confirmText: t('Remove'), danger: true })
    if (ok) await save(sites.filter((x) => x.id !== site.id))
  }
  const rowMenu = (e: React.MouseEvent, site: SiteCheck): void =>
    menu(e, [
      { label: t('Check now'), onClick: () => checkNow(site) },
      { label: t('Open in browser'), onClick: () => window.open(site.url) },
      { label: site.enabled ? t('Pause') : t('Resume'), onClick: () => save(sites.map((x) => (x.id === site.id ? { ...x, enabled: !x.enabled } : x))) },
      { label: t('Edit…'), onClick: () => setEditing(site) },
      '-',
      { label: t('Remove'), danger: true, onClick: () => remove(site) }
    ])

  return (
    <div className="websites">
      <div className="dash-group-head">
        <h4>{t('Websites')}</h4>
        <span className="muted small">{t('Checked while ServerHub is open; you get a notification when one goes down or comes back.')}</span>
        <div className="spacer" />
        <button className="btn btn-xs" onClick={() => setEditing({ id: newId(), name: '', url: 'https://', keyword: '', intervalSec: 60, enabled: true })}>
          + {t('Add website')}
        </button>
      </div>
      {sites.length === 0 ? (
        <div className="muted small">{t('No websites yet.')}</div>
      ) : (
        <div className="site-list">
          {sites.map((site) => {
            const st = status[site.id]
            const state = !site.enabled ? 'paused' : (st?.status ?? 'unknown')
            return (
              <div key={site.id} className={`site-row is-${state}`} onContextMenu={(e) => rowMenu(e, site)} onDoubleClick={() => setEditing(site)}>
                <span className="site-dot" title={state} />
                <div className="site-name">
                  <b>{site.name}</b>
                  <button className="link mono small" onClick={() => window.open(site.url)}>
                    {site.url}
                  </button>
                </div>
                <div className="site-bars" title={t('Last checks (oldest first)')}>
                  {(st?.history ?? []).slice(-40).map((h, i) => (
                    <i key={i} className={h.ok ? 'ok' : 'bad'} title={`${fmtDate(h.t).slice(11, 19)} · ${h.ok ? `${h.ms} ms` : t('down')}`} />
                  ))}
                </div>
                <div className="site-info small">
                  {!site.enabled ? (
                    <span className="muted">{t('paused')}</span>
                  ) : !st || st.status === 'unknown' ? (
                    st?.error ? (
                      <>
                        <span className="muted">{t('failed once, checking again…')}</span>
                        <div className="muted wrap-cell">{st.error}</div>
                      </>
                    ) : (
                      <span className="muted">{t('waiting for the first check…')}</span>
                    )
                  ) : st.status === 'up' ? (
                    <>
                      <span className="ok">{t('up')}</span> · {st.ms} ms
                      <div className="muted">{t('for {time}', { time: fmtDuration(Math.round((Date.now() - st.since) / 1000)) })}</div>
                    </>
                  ) : (
                    <>
                      <span className="bad">{t('down')}</span>
                      {st.code ? ` · HTTP ${st.code}` : ''}
                      <div className="bad wrap-cell">{st.error}</div>
                    </>
                  )}
                </div>
                <button className="btn btn-xs" onClick={() => checkNow(site)} disabled={checking.has(site.id)}>
                  {checking.has(site.id) ? <Spinner /> : <Icon name="refresh" />}
                </button>
                <button className="icon-btn" onClick={(e) => rowMenu(e, site)}>
                  <Icon name="more" />
                </button>
              </div>
            )
          })}
        </div>
      )}
      {editing && (
        <SiteEditor
          value={editing}
          onClose={() => setEditing(null)}
          onSave={async (s) => {
            await save(sites.some((x) => x.id === s.id) ? sites.map((x) => (x.id === s.id ? s : x)) : [...sites, s])
            setEditing(null)
            checkNow(s)
          }}
        />
      )}
    </div>
  )
}

function SiteEditor(props: { value: SiteCheck; onClose: () => void; onSave: (s: SiteCheck) => void }): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const [s, setS] = useState(props.value)
  const submit = (e: React.FormEvent): void => {
    e.preventDefault()
    let url: URL
    try {
      url = new URL(s.url.trim())
      if (!/^https?:$/.test(url.protocol)) throw new Error()
    } catch {
      return toast(t('Enter a full address like https://example.com'), 'error')
    }
    props.onSave({ ...s, url: url.toString(), name: s.name.trim() || url.host, keyword: s.keyword?.trim() || undefined, intervalSec: Math.max(30, s.intervalSec) })
  }
  return (
    <Modal
      title={props.value.name ? t('Edit website') : t('Add website')}
      onClose={props.onClose}
      footer={
        <>
          <button className="btn" type="button" onClick={props.onClose}>
            {t('Cancel')}
          </button>
          <button className="btn btn-primary" form="site-form">
            {t('Save')}
          </button>
        </>
      }
    >
      <form id="site-form" className="form-grid" onSubmit={submit}>
        <label className="span-2">
          URL
          <input className="input mono" value={s.url} onChange={(e) => setS({ ...s, url: e.target.value })} autoFocus />
        </label>
        <label>
          {t('Name')}
          <input className="input" value={s.name} onChange={(e) => setS({ ...s, name: e.target.value })} placeholder={t('(the host name)')} />
        </label>
        <label>
          {t('Check every')}
          <select className="input" value={s.intervalSec} onChange={(e) => setS({ ...s, intervalSec: Number(e.target.value) })}>
            {[30, 60, 120, 300, 600, 1800].map((n) => (
              <option key={n} value={n}>
                {n < 60 ? `${n} s` : `${n / 60} min`}
              </option>
            ))}
          </select>
        </label>
        <label className="span-2">
          {t('Page must contain')} <em className="muted">{t('(optional: a word that is only there when the site works)')}</em>
          <input className="input" value={s.keyword ?? ''} onChange={(e) => setS({ ...s, keyword: e.target.value })} />
        </label>
        <label className="check check-block span-2">
          <input type="checkbox" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} />
          <span>{t('Watching')}</span>
        </label>
      </form>
    </Modal>
  )
}
