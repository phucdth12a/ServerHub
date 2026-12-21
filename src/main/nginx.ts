import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type { CertInfo, ExecResult, NginxResult, NginxSite, NginxStatus } from '../shared/types'
import { forgetPriv, priv, runPriv } from './priv'
import * as ssh from './ssh'

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const statusCache = new Map<string, NginxStatus>()

const out = (r: ExecResult): string => (r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim()

// ---------------------------------------------------------------- status & listing

export async function status(sid: string): Promise<NginxStatus> {
  const r = await ssh.exec(
    sid,
    [
      'command -v nginx >/dev/null 2>&1 || { echo "@@NONE"; exit 0; }',
      'echo "@@V $(nginx -v 2>&1 | head -n 1)"',
      'C=$(nginx -V 2>&1 | tr " " "\\n" | grep -- "--conf-path=" | cut -d= -f2)',
      'D=$(dirname "${C:-/etc/nginx/nginx.conf}")',
      'echo "@@DIR $D"',
      '[ -d "$D/sites-available" ] && echo "@@SITES"',
      'if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx; then echo "@@ACTIVE"; elif pgrep -x nginx >/dev/null 2>&1; then echo "@@ACTIVE"; fi',
      'true'
    ].join('\n')
  )
  const o = r.stdout
  if (o.includes('@@NONE')) {
    const st: NginxStatus = { installed: false, version: '', active: false, confDir: '/etc/nginx', layout: 'sites', priv: 'none' }
    statusCache.set(sid, st)
    return st
  }
  const st: NginxStatus = {
    installed: true,
    version: /@@V (.*)/.exec(o)?.[1]?.replace(/^nginx version:\s*(nginx\/)?/, '') ?? '',
    active: o.includes('@@ACTIVE'),
    confDir: /@@DIR (.*)/.exec(o)?.[1]?.trim() || '/etc/nginx',
    layout: o.includes('@@SITES') ? 'sites' : 'confd',
    priv: await priv(sid)
  }
  statusCache.set(sid, st)
  return st
}

async function confDir(sid: string): Promise<string> {
  return (statusCache.get(sid) ?? (await status(sid))).confDir
}

/** Only files inside the nginx config folder may be read or written. */
async function assertConfPath(sid: string, p: string): Promise<string> {
  const dir = await confDir(sid)
  const norm = posix.normalize(p)
  if (!norm.startsWith(dir + '/') || norm.includes('/../')) throw new Error(`Path must be inside ${dir}`)
  return norm
}

export async function listSites(sid: string): Promise<NginxSite[]> {
  const D = ssh.q(await confDir(sid))
  const grep = `grep -E '^[[:space:]]*(server_name|listen|proxy_pass|root)[[:space:]]' "$f" | sed 's/#.*//'`
  const script = [
    `D=${D}`,
    `for f in "$D"/sites-available/*; do [ -f "$f" ] || continue; n=$(basename "$f"); e=0; [ -e "$D/sites-enabled/$n" ] && e=1; echo "@@FILE sites $e $f"; ${grep}; done`,
    `for f in "$D"/conf.d/*.conf "$D"/conf.d/*.conf.disabled; do [ -f "$f" ] || continue; e=1; case "$f" in *.disabled) e=0;; esac; echo "@@FILE confd $e $f"; ${grep}; done`,
    'true'
  ].join('\n')
  const r = await runPriv(sid, script)
  const sites: NginxSite[] = []
  let cur: NginxSite | null = null
  for (const line of r.stdout.split('\n')) {
    const m = /^@@FILE (sites|confd) ([01]) (.+)$/.exec(line)
    if (m) {
      const path = m[3]
      cur = {
        name: posix.basename(path).replace(/\.conf(\.disabled)?$/, ''),
        path,
        kind: m[1] as NginxSite['kind'],
        enabled: m[2] === '1',
        serverNames: [],
        listen: [],
        proxyPass: [],
        root: []
      }
      sites.push(cur)
      continue
    }
    const d = /^\s*(server_name|listen|proxy_pass|root)\s+([^;]+);?/.exec(line)
    if (!cur || !d) continue
    const vals = d[2].trim().split(/\s+/)
    const add = (arr: string[], v: string[]): void => v.forEach((x) => !arr.includes(x) && arr.push(x))
    if (d[1] === 'server_name') add(cur.serverNames, vals)
    else if (d[1] === 'listen') add(cur.listen, [d[2].trim()])
    else if (d[1] === 'proxy_pass') add(cur.proxyPass, [vals[0]])
    else add(cur.root, [vals[0]])
  }
  return sites.sort((a, b) => a.name.localeCompare(b.name))
}

export async function readConf(sid: string, path: string): Promise<string> {
  const p = await assertConfPath(sid, path)
  const r = await runPriv(sid, `cat -- ${ssh.q(p)}`)
  if (r.code !== 0) throw new Error(out(r) || `Cannot read ${p}`)
  return r.stdout
}

// ---------------------------------------------------------------- changes (always validated by nginx -t)

/**
 * Write a config file, run `nginx -t`, and put the previous version back if the test fails,
 * so a typo can never leave nginx unable to reload.
 */
export async function saveConf(sid: string, path: string, content: string, opts: { create?: boolean; enableLink?: string } = {}): Promise<NginxResult> {
  const p = await assertConfPath(sid, path)
  const link = opts.enableLink ? await assertConfPath(sid, opts.enableLink) : ''
  const tmp = `/tmp/serverhub-${randomUUID()}.conf`
  await ssh.writeFile(sid, tmp, content.endsWith('\n') ? content : content + '\n', 0o600)
  const script = [
    `P=${ssh.q(p)}; T=${ssh.q(tmp)}; L=${ssh.q(link)}`,
    'existed=0; [ -e "$P" ] && existed=1',
    opts.create ? 'if [ $existed = 1 ]; then echo "Already exists: $P"; rm -f "$T"; exit 3; fi' : '',
    'B=""; if [ $existed = 1 ]; then B=$(mktemp); cp -p "$P" "$B"; fi',
    // `cat >` keeps the owner and permissions of an existing file.
    'cat "$T" > "$P" || { rm -f "$T"; exit 4; }',
    'rm -f "$T"',
    'newlink=0; if [ -n "$L" ] && [ ! -e "$L" ]; then ln -s "$P" "$L" && newlink=1; fi',
    'if nginx -t 2>&1; then [ -n "$B" ] && rm -f "$B"; echo "@@OK"; exit 0; fi',
    'echo "@@FAILED"',
    'if [ -n "$B" ]; then cat "$B" > "$P"; rm -f "$B"; echo "nginx -t failed: restored the previous version of $P"; else rm -f "$P"; echo "nginx -t failed: removed $P"; fi',
    '[ $newlink = 1 ] && rm -f "$L"',
    'exit 1'
  ]
    .filter(Boolean)
    .join('\n')
  const r = await runPriv(sid, script)
  return { ok: r.code === 0 && r.stdout.includes('@@OK'), output: out(r).replace(/@@OK|@@FAILED/g, '').trim() }
}

export async function createSite(sid: string, name: string, content: string): Promise<NginxResult> {
  if (!NAME_RE.test(name)) throw new Error('Use letters, digits, dot, dash or underscore for the site name')
  const st = statusCache.get(sid) ?? (await status(sid))
  if (st.layout === 'sites') {
    return saveConf(sid, `${st.confDir}/sites-available/${name}`, content, { create: true, enableLink: `${st.confDir}/sites-enabled/${name}` })
  }
  return saveConf(sid, `${st.confDir}/conf.d/${name}.conf`, content, { create: true })
}

export async function setEnabled(sid: string, site: NginxSite, enable: boolean): Promise<NginxResult> {
  const p = await assertConfPath(sid, site.path)
  const dir = await confDir(sid)
  let doIt: string
  let undo: string
  if (site.kind === 'sites') {
    const L = ssh.q(`${dir}/sites-enabled/${posix.basename(p)}`)
    doIt = enable ? `[ -e ${L} ] || ln -s ${ssh.q(p)} ${L}` : `rm -f ${L}`
    undo = enable ? `rm -f ${L}` : `ln -s ${ssh.q(p)} ${L}`
  } else {
    const on = ssh.q(p.replace(/\.disabled$/, ''))
    const off = ssh.q(p.replace(/\.disabled$/, '') + '.disabled')
    doIt = enable ? `mv ${off} ${on}` : `mv ${on} ${off}`
    undo = enable ? `mv ${on} ${off}` : `mv ${off} ${on}`
  }
  const r = await runPriv(sid, `${doIt} || exit 4\nif nginx -t 2>&1; then echo "@@OK"; else ${undo}; echo "nginx -t failed: change reverted"; exit 1; fi`)
  return { ok: r.code === 0, output: out(r).replace('@@OK', '').trim() }
}

export async function deleteSite(sid: string, site: NginxSite): Promise<NginxResult> {
  const p = await assertConfPath(sid, site.path)
  const dir = await confDir(sid)
  // mktemp: a predictable name in /tmp could be pre-created as a symlink by another user.
  const lines = [`P=${ssh.q(p)}`, `B=$(mktemp /tmp/serverhub-deleted-XXXXXXXX)`, 'cp -p "$P" "$B"']
  if (site.kind === 'sites') lines.push(`rm -f ${ssh.q(`${dir}/sites-enabled/${posix.basename(p)}`)}`)
  lines.push('rm -f "$P"', 'echo "Deleted $P (backup: $B)"', 'nginx -t 2>&1')
  const r = await runPriv(sid, lines.join(' && '))
  return { ok: r.code === 0, output: out(r) }
}

const CONTROL: Record<string, string> = {
  test: 'nginx -t 2>&1',
  reload: 'nginx -t 2>&1 && { systemctl reload nginx 2>&1 || nginx -s reload 2>&1; } && echo "nginx reloaded"',
  restart: 'nginx -t 2>&1 && { systemctl restart nginx 2>&1 || service nginx restart 2>&1; } && echo "nginx restarted"',
  start: '{ systemctl start nginx 2>&1 || service nginx start 2>&1 || nginx 2>&1; } && echo "nginx started"',
  stop: '{ systemctl stop nginx 2>&1 || nginx -s quit 2>&1; } && echo "nginx stopped"'
}

export async function control(sid: string, action: string): Promise<NginxResult> {
  const cmd = CONTROL[action]
  if (!cmd) throw new Error(`Unknown action: ${action}`)
  const r = await runPriv(sid, cmd)
  return { ok: r.code === 0, output: out(r) }
}

export function forget(sid: string): void {
  forgetPriv(sid)
  statusCache.delete(sid)
}

// ---------------------------------------------------------------- certbot (Let's Encrypt)

const DOMAIN_RE = /^(\*\.)?[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$/

/** Certificates managed by certbot, with days until expiry. */
export async function certificates(sid: string): Promise<{ installed: boolean; certs: CertInfo[]; output?: string }> {
  const r = await runPriv(sid, 'command -v certbot >/dev/null 2>&1 || { echo "@@NONE"; exit 0; }\ncertbot certificates 2>&1', 60000)
  if (r.stdout.includes('@@NONE')) return { installed: false, certs: [] }
  const certs: CertInfo[] = []
  for (const block of r.stdout.split(/Certificate Name:/).slice(1)) {
    const name = block.split('\n')[0].trim()
    const domains = (/Domains:\s*(.*)/.exec(block)?.[1] ?? '').trim().split(/\s+/).filter(Boolean)
    const expLine = /Expiry Date:\s*(.*)/.exec(block)?.[1] ?? ''
    const expiry = expLine.replace(/\s*\(.*$/, '').trim()
    let daysLeft: number | null = null
    const m = /VALID:\s*(\d+)\s*day/i.exec(expLine)
    if (m) daysLeft = Number(m[1])
    else if (/INVALID/i.test(expLine)) daysLeft = 0
    else if (expiry && !Number.isNaN(Date.parse(expiry))) daysLeft = Math.floor((Date.parse(expiry) - Date.now()) / 86400000)
    certs.push({ name, domains, expiry, daysLeft })
  }
  return { installed: true, certs, output: certs.length ? undefined : out(r) }
}

/** Get a certificate for the domains and let certbot switch the nginx site to HTTPS (with redirect). */
export async function issueCertificate(sid: string, domains: string[], email: string): Promise<NginxResult> {
  const list = [...new Set(domains.map((d) => d.trim().toLowerCase()).filter(Boolean))]
  if (!list.length) throw new Error('Enter at least one domain')
  const bad = list.find((d) => !DOMAIN_RE.test(d))
  if (bad) throw new Error(`Not a valid domain: ${bad}`)
  if (email && !/^[^\s@'"]+@[^\s@'"]+\.[^\s@'"]+$/.test(email)) throw new Error('Not a valid email address')
  const who = email ? `-m ${ssh.q(email)}` : '--register-unsafely-without-email'
  const script = [
    'command -v certbot >/dev/null 2>&1 || { echo "certbot is not installed. Install it first, e.g.: apt install certbot python3-certbot-nginx"; exit 3; }',
    `certbot --nginx -n --agree-tos --redirect ${who} ${list.map((d) => `-d ${ssh.q(d)}`).join(' ')} 2>&1`
  ].join('\n')
  const r = await runPriv(sid, script, 300000)
  ssh.logActivity(sid, 'certbot', list.join(', '), r.code === 0)
  return { ok: r.code === 0, output: out(r) }
}

/** Renew everything due (certbot only renews certificates close to expiry). */
export async function renewCertificates(sid: string, force = false): Promise<NginxResult> {
  const r = await runPriv(sid, `certbot renew ${force ? '--force-renewal' : ''} 2>&1 && { systemctl reload nginx 2>&1 || nginx -s reload 2>&1; }`, 300000)
  ssh.logActivity(sid, 'certbot renew', force ? 'forced' : undefined, r.code === 0)
  return { ok: r.code === 0, output: out(r) }
}
