import { useCallback, useEffect, useState } from 'react'
import type { CertInfo, NginxResult, NginxSite, NginxStatus } from '@shared/types'
import { useT } from '../i18n'
import { api, errMsg, stripAnsi } from '../lib'
import { Modal, Spinner, useUi } from '../ui'
import type { LogSource } from './LogsPanel'
import { Icon } from '../icons'

type SiteKind = 'proxy' | 'static' | 'spa'

function siteTemplate(kind: SiteKind, domains: string, target: string): string {
  const names = domains.trim() || '_'
  const head = `server {\n    listen 80;\n    listen [::]:80;\n    server_name ${names};\n\n    client_max_body_size 50m;\n`
  if (kind === 'proxy') {
    const upstream = /^\d+$/.test(target.trim()) ? `http://127.0.0.1:${target.trim()}` : target.trim() || 'http://127.0.0.1:3000'
    return `${head}
    location / {
        proxy_pass ${upstream};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
`
  }
  const root = target.trim() || '/var/www/site'
  const fallback = kind === 'spa' ? '/index.html' : '=404'
  return `${head}
    root ${root};
    index index.html;

    location / {
        try_files $uri $uri/ ${fallback};
    }

    location ~* \\.(?:css|js|mjs|woff2?|ttf|svg|png|jpe?g|gif|webp|ico)$ {
        expires 30d;
        add_header Cache-Control "public, immutable";
        try_files $uri =404;
    }
}
`
}

export function NginxPanel(props: { sid: string; active: boolean; onOpenLogs: (s: LogSource) => void }): React.JSX.Element {
  const t = useT()
  const { sid } = props
  const { toast, ask } = useUi()
  const [st, setSt] = useState<NginxStatus | null>(null)
  const [sites, setSites] = useState<NginxSite[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [output, setOutput] = useState<{ title: string; res: NginxResult } | null>(null)
  const [editing, setEditing] = useState<{ site: NginxSite; content: string; original: string; result?: NginxResult } | null>(null)
  const [creating, setCreating] = useState(false)
  const [certs, setCerts] = useState<{ installed: boolean; certs: CertInfo[] } | null>(null)
  const [https, setHttps] = useState<NginxSite | null>(null)

  const loadCerts = useCallback(async () => {
    try {
      setCerts(await api.nginx.certs(sid))
    } catch {
      setCerts({ installed: false, certs: [] })
    }
  }, [sid])

  const load = useCallback(async () => {
    try {
      const s = await api.nginx.status(sid)
      setSt(s)
      setSites(s.installed ? await api.nginx.sites(sid) : [])
      setError('')
      if (s.installed) loadCerts()
    } catch (e) {
      setError(errMsg(e))
    }
  }, [sid, loadCerts])

  /** The certificate covering a domain (exact or wildcard), if certbot manages one. */
  const certFor = (domain: string): CertInfo | undefined =>
    certs?.certs.find((c) => c.domains.some((d) => d === domain || (d.startsWith('*.') && domain.endsWith(d.slice(1)) && !domain.slice(0, -d.length + 1).includes('.'))))

  const renew = async (): Promise<void> => {
    setBusy('renew')
    try {
      const r = await api.nginx.renewCerts(sid)
      setOutput({ title: 'certbot renew', res: r })
      loadCerts()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  useEffect(() => {
    if (props.active) load()
  }, [props.active, load])

  const control = async (action: string): Promise<void> => {
    if (action === 'stop' || action === 'restart') {
      const ok = await ask({ title: `nginx ${action}`, message: t('All sites served by nginx will be briefly unavailable. Continue?'), confirmText: action, danger: action === 'stop' })
      if (!ok) return
    }
    setBusy(action)
    try {
      const res = await api.nginx.control(sid, action)
      setOutput({ title: `nginx ${action}`, res })
      toast(res.ok ? t('nginx {action}: OK', { action }) : t('nginx {action} failed', { action }), res.ok ? 'success' : 'error')
      load()
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  /** After a successful change, offer to apply it. */
  const offerReload = async (): Promise<void> => {
    const ok = await ask({ title: t('Reload nginx?'), message: t('The configuration test passed. Reload nginx now to apply the change?'), confirmText: t('Reload') })
    if (ok) control('reload')
  }

  const toggle = async (site: NginxSite): Promise<void> => {
    setBusy(site.path)
    try {
      const res = await api.nginx.setEnabled(sid, site, !site.enabled)
      if (res.ok) {
        toast(site.enabled ? t('{name} disabled', { name: site.name }) : t('{name} enabled', { name: site.name }), 'success')
        await load()
        offerReload()
      } else setOutput({ title: site.name, res })
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  const edit = async (site: NginxSite): Promise<void> => {
    try {
      const content = await api.nginx.read(sid, site.path)
      setEditing({ site, content, original: content })
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  const saveEdit = async (): Promise<void> => {
    if (!editing) return
    setBusy('save')
    try {
      const res = await api.nginx.save(sid, editing.site.path, editing.content)
      if (res.ok) {
        setEditing(null)
        toast(t('Saved and tested'), 'success')
        load()
        offerReload()
      } else setEditing({ ...editing, result: res })
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(null)
    }
  }

  const remove = async (site: NginxSite): Promise<void> => {
    const ok = await ask({
      title: t('Delete site'),
      message: t('Delete {path}? A backup copy is kept in /tmp on the server.', { path: site.path }),
      confirmText: t('Delete'),
      danger: true
    })
    if (!ok) return
    try {
      const res = await api.nginx.remove(sid, site)
      setOutput({ title: t('Delete {name}', { name: site.name }), res })
      await load()
      if (res.ok) offerReload()
    } catch (e) {
      toast(errMsg(e), 'error')
    }
  }

  if (error) return <div className="panel-pad"><div className="banner banner-error">{error}</div></div>
  if (!st) return <div className="panel-pad"><Spinner /> {t('Loading…')}</div>
  if (!st.installed) {
    return (
      <div className="panel-pad">
        <div className="empty">
          <p>{t('nginx is not installed on this server.')}</p>
          <p className="muted small mono">sudo apt install nginx · sudo dnf install nginx</p>
        </div>
      </div>
    )
  }

  return (
    <div className="panel-pad nginx">
      <div className="toolbar">
        <span className={`badge ${st.active ? 'badge-online' : 'badge-stopped'}`}>{st.active ? t('running') : t('stopped')}</span>
        <span className="muted small">
          nginx {st.version} · <span className="mono">{st.confDir}</span>
        </span>
        <div className="spacer" />
        <button className="btn btn-sm" disabled={!!busy} onClick={() => control('test')}>
          {busy === 'test' ? <Spinner /> : '✓'} {t('Test config')}
        </button>
        <button className="btn btn-sm btn-primary" disabled={!!busy} onClick={() => control('reload')}>
          {busy === 'reload' ? <Spinner /> : <Icon name="refresh" />} {t('Reload')}
        </button>
        <button className="btn btn-sm" disabled={!!busy} onClick={() => control('restart')}>
          {t('Restart')}
        </button>
        {st.active ? (
          <button className="btn btn-sm" disabled={!!busy} onClick={() => control('stop')}>
            {t('Stop')}
          </button>
        ) : (
          <button className="btn btn-sm" disabled={!!busy} onClick={() => control('start')}>
            {t('Start')}
          </button>
        )}
        <button className="btn btn-sm" onClick={() => props.onOpenLogs({ label: 'nginx error.log', files: ['/var/log/nginx/error.log'] })}>
          {t('Error log')}
        </button>
        <button className="btn btn-sm" onClick={() => props.onOpenLogs({ label: 'nginx access.log', files: ['/var/log/nginx/access.log'] })}>
          {t('Access log')}
        </button>
        <button className="btn btn-sm btn-primary" onClick={() => setCreating(true)}>
          <Icon name="plus" /> {t('New site')}
        </button>
      </div>

      {st.priv === 'none' && (
        <div className="banner banner-info">
          {t('You are not root and sudo needs a password that is not saved. Reading works, but changes may fail with "Permission denied". Connect as root, use password login, or allow passwordless sudo.')}
        </div>
      )}
      {st.priv === 'sudo-password' && <div className="muted small">{t('Changes run with sudo using the saved password.')}</div>}

      <table className="table">
        <thead>
          <tr>
            <th>{t('Site')}</th>
            <th>{t('Domains')}</th>
            <th>{t('Listen')}</th>
            <th>{t('Target')}</th>
            <th>{t('Enabled')}</th>
            <th style={{ textAlign: 'right' }}>{t('Actions')}</th>
          </tr>
        </thead>
        <tbody>
          {sites.map((s) => (
            <tr key={s.path} className={s.enabled ? '' : 'row-off'}>
              <td>
                <b>{s.name}</b>
                <div className="muted small mono">{s.path.replace(st.confDir + '/', '')}</div>
              </td>
              <td className="wrap-cell">
                {s.serverNames.length ? (
                  s.serverNames.map((d) => {
                    const c = certFor(d)
                    const days = c?.daysLeft
                    return (
                      <span key={d} className="domain">
                        {d}
                        {c && (
                          <span
                            className={`badge ${days === null || days === undefined ? '' : days <= 7 ? 'badge-errored' : days <= 30 ? 'badge-stopped' : 'badge-online'}`}
                            title={t('Certificate {name}, expires {date}', { name: c.name, date: c.expiry })}
                          >
                            🔒 {days ?? '?'}d
                          </span>
                        )}
                      </span>
                    )
                  })
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td className="muted small">{s.listen.join(', ')}</td>
              <td className="mono small wrap-cell">{[...s.proxyPass.map((p) => `→ ${p}`), ...s.root.map((r) => `📁 ${r}`)].join('  ') || '—'}</td>
              <td>
                <label className="switch" title={s.enabled ? t('Disable') : t('Enable')}>
                  <input type="checkbox" checked={s.enabled} disabled={busy === s.path} onChange={() => toggle(s)} />
                  <span />
                </label>
              </td>
              <td className="actions">
                {s.serverNames.some((d) => d !== '_' && d !== 'localhost' && !d.includes('*') && !certFor(d)) && (
                  <button className="btn btn-xs btn-primary" onClick={() => setHttps(s)} title={t("Get a free Let's Encrypt certificate with certbot")}>
                    🔒 HTTPS
                  </button>
                )}
                <button className="btn btn-xs" onClick={() => edit(s)}>
                  {t('Edit')}
                </button>
                <button className="btn btn-xs btn-danger" onClick={() => remove(s)}>
                  {t('Delete')}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {sites.length === 0 && <div className="empty">{t('No site configs found.')}</div>}

      <h4>{t('TLS certificates (Let\'s Encrypt)')}</h4>
      {!certs ? (
        <Spinner />
      ) : !certs.installed ? (
        <p className="muted small">{t('certbot is not installed. Install it to get free certificates, e.g. sudo apt install certbot python3-certbot-nginx')}</p>
      ) : !certs.certs.length ? (
        <p className="muted small">{t('No certificates yet. Use the HTTPS button of a site once its domain points to this server.')}</p>
      ) : (
        <>
          <table className="table">
            <thead>
              <tr>
                <th>{t('Certificate')}</th>
                <th>{t('Domains')}</th>
                <th>{t('Expires')}</th>
                <th className="num">{t('Days left')}</th>
              </tr>
            </thead>
            <tbody>
              {certs.certs.map((c) => (
                <tr key={c.name}>
                  <td className="mono">{c.name}</td>
                  <td className="wrap-cell small">{c.domains.join(' ')}</td>
                  <td className="muted small">{c.expiry}</td>
                  <td className={`num ${c.daysLeft !== null && c.daysLeft <= 7 ? 'bad' : c.daysLeft !== null && c.daysLeft <= 30 ? 'warn' : 'ok'}`}>{c.daysLeft ?? '?'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="toolbar" style={{ padding: '8px 0' }}>
            <span className="muted small">{t('certbot renews by itself (timer/cron) when less than 30 days are left.')}</span>
            <div className="spacer" />
            <button className="btn btn-sm" disabled={!!busy} onClick={renew}>
              {busy === 'renew' ? <Spinner /> : <Icon name="refresh" />} {t('Renew due certificates now')}
            </button>
          </div>
        </>
      )}
      {https && (
        <HttpsModal
          sid={sid}
          site={https}
          onClose={() => setHttps(null)}
          onDone={(res) => {
            setHttps(null)
            setOutput({ title: `certbot --nginx (${https.name})`, res })
            load()
          }}
        />
      )}

      {output && (
        <div className="output-panel">
          <div className="output-head">
            <span className={output.res.ok ? 'ok' : 'bad'}>$ {output.title}</span>
            <button className="icon-btn" onClick={() => setOutput(null)}>
              <Icon name="x" />
            </button>
          </div>
          <pre className="pre output">{stripAnsi(output.res.output) || '(no output)'}</pre>
        </div>
      )}

      {editing && (
        <Modal
          title={`${editing.content !== editing.original ? '● ' : ''}${editing.site.path}`}
          wide
          onClose={async () => {
            if (editing.content !== editing.original) {
              const ok = await ask({ local: true, title: t('Unsaved changes'), message: t('Discard your changes?'), confirmText: t('Discard'), danger: true })
              if (!ok) return
            }
            setEditing(null)
          }}
          footer={
            <>
              <span className="muted small">{t('Saving runs nginx -t; if it fails the old file is restored.')}</span>
              <div className="spacer" />
              <button className="btn" onClick={() => setEditing(null)}>
                {t('Close')}
              </button>
              <button className="btn btn-primary" disabled={busy === 'save' || editing.content === editing.original} onClick={saveEdit}>
                {busy === 'save' ? <Spinner /> : t('Save & test')}
              </button>
            </>
          }
        >
          {editing.result && !editing.result.ok && <pre className="pre output bad">{editing.result.output}</pre>}
          <textarea
            className="editor mono"
            spellCheck={false}
            value={editing.content}
            onChange={(e) => setEditing({ ...editing, content: e.target.value })}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 's') {
                e.preventDefault()
                saveEdit()
              }
            }}
          />
        </Modal>
      )}

      {creating && (
        <NewSiteModal
          sid={sid}
          onClose={() => setCreating(false)}
          onCreated={async () => {
            setCreating(false)
            await load()
            offerReload()
          }}
        />
      )}
    </div>
  )
}

function NewSiteModal(props: { sid: string; onClose: () => void; onCreated: () => void }): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const [name, setName] = useState('')
  const [kind, setKind] = useState<SiteKind>('proxy')
  const [domains, setDomains] = useState('')
  const [target, setTarget] = useState('3000')
  const [content, setContent] = useState(siteTemplate('proxy', '', '3000'))
  const [touched, setTouched] = useState(false)
  const [result, setResult] = useState<NginxResult | null>(null)
  const [busy, setBusy] = useState(false)

  // Keep the generated config in sync until the user edits it by hand.
  useEffect(() => {
    if (!touched) setContent(siteTemplate(kind, domains, target))
  }, [kind, domains, target, touched])

  const create = async (): Promise<void> => {
    const n = name.trim() || domains.trim().split(/\s+/)[0] || ''
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n)) return toast(t('Enter a site name (letters, digits, dot, dash)'), 'error')
    setBusy(true)
    try {
      const res = await api.nginx.create(props.sid, n, content)
      if (res.ok) {
        toast(t('Site {name} created and enabled', { name: n }), 'success')
        props.onCreated()
      } else setResult(res)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={t('New site')}
      wide
      onClose={props.onClose}
      footer={
        <>
          <button className="btn" onClick={props.onClose}>
            {t('Cancel')}
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={create}>
            {busy ? <Spinner /> : t('Create & test')}
          </button>
        </>
      }
    >
      <div className="seg seg-sm">
        {(['proxy', 'spa', 'static'] as SiteKind[]).map((k) => (
          <button
            key={k}
            className={kind === k ? 'active' : ''}
            onClick={() => {
              setKind(k)
              if (k === 'proxy' && !/^\d+$|^https?:/.test(target)) setTarget('3000')
              if (k !== 'proxy' && /^\d+$/.test(target)) setTarget('/var/www/' + (name || 'site'))
            }}
          >
            {k === 'proxy' ? t('Reverse proxy (Node app)') : k === 'spa' ? t('SPA (React, Vue…)') : t('Static files')}
          </button>
        ))}
      </div>
      <div className="form-grid">
        <label>
          {t('Domains')} <em className="muted">{t('(space separated)')}</em>
          <input className="input" autoFocus value={domains} onChange={(e) => setDomains(e.target.value)} placeholder="example.com www.example.com" />
        </label>
        <label>
          {t('Site name')} <em className="muted">{t('(file name)')}</em>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={domains.trim().split(/\s+/)[0] || 'example.com'} />
        </label>
        <label className="span-2">
          {kind === 'proxy' ? t('App port or upstream URL') : t('Folder with the built files')}
          <input className="input mono" value={target} onChange={(e) => setTarget(e.target.value)} />
        </label>
        <label className="span-2">
          {t('Config')} {touched && <em className="muted">{t('(edited by hand)')}</em>}
          <textarea
            className="input mono"
            rows={14}
            spellCheck={false}
            value={content}
            onChange={(e) => {
              setTouched(true)
              setContent(e.target.value)
            }}
          />
        </label>
      </div>
      {result && !result.ok && <pre className="pre output bad">{result.output}</pre>}
      <p className="muted small">{t('HTTPS: once the domain points to this server, use the 🔒 HTTPS button of the site.')}</p>
    </Modal>
  )
}

const EMAIL_KEY = 'serverhub.certbotEmail'

/** Ask certbot for a certificate for the site's domains and let it switch the site to HTTPS. */
function HttpsModal(props: { sid: string; site: NginxSite; onClose: () => void; onDone: (r: NginxResult) => void }): React.JSX.Element {
  const t = useT()
  const { toast } = useUi()
  const [domains, setDomains] = useState(props.site.serverNames.filter((d) => d !== '_' && d !== 'localhost' && !d.includes('*')).join(' '))
  const [email, setEmail] = useState(() => localStorage.getItem(EMAIL_KEY) ?? '')
  const [busy, setBusy] = useState(false)
  const go = async (): Promise<void> => {
    setBusy(true)
    try {
      if (email.trim()) localStorage.setItem(EMAIL_KEY, email.trim())
      const r = await api.nginx.issueCert(props.sid, domains.split(/[\s,]+/).filter(Boolean), email.trim())
      if (r.ok) toast(t('HTTPS enabled'), 'success')
      props.onDone(r)
    } catch (e) {
      toast(errMsg(e), 'error')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={t('Enable HTTPS for {name}', { name: props.site.name })}
      onClose={() => !busy && props.onClose()}
      footer={
        <>
          <button className="btn" disabled={busy} onClick={props.onClose}>
            {t('Cancel')}
          </button>
          <button className="btn btn-primary" disabled={busy || !domains.trim()} onClick={go}>
            {busy ? (
              <>
                <Spinner /> {t('Requesting certificate…')}
              </>
            ) : (
              t('Get certificate')
            )}
          </button>
        </>
      }
    >
      <div className="form-grid">
        <label className="span-2">
          {t('Domains')}
          <input className="input mono" value={domains} onChange={(e) => setDomains(e.target.value)} />
        </label>
        <label className="span-2">
          {t('Email for expiry notices (optional)')}
          <input className="input" value={email} placeholder="you@example.com" onChange={(e) => setEmail(e.target.value)} />
        </label>
      </div>
      <p className="muted small">
        {t("Runs certbot --nginx: Let's Encrypt checks each domain over port 80, so the domains must already point to this server and port 80 must be open. certbot then adds the HTTPS config and a redirect from HTTP.")}
      </p>
    </Modal>
  )
}
