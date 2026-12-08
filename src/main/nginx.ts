import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type { ExecResult, NginxResult, NginxSite, NginxStatus, PrivMode } from '../shared/types'
import * as ssh from './ssh'
import { store } from './store'

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const privCache = new Map<string, PrivMode>()
const statusCache = new Map<string, NginxStatus>()

// ---------------------------------------------------------------- privileges

/** How to run root commands: as root, passwordless sudo, sudo with the saved SSH password, or plain. */
async function priv(sid: string): Promise<PrivMode> {
  const cached = privCache.get(sid)
  if (cached) return cached
  let mode: PrivMode = 'none'
  const id = await ssh.exec(sid, 'id -u; sudo -n true 2>/dev/null && echo SUDO_OK')
  if (id.stdout.trim().split('\n')[0] === '0') mode = 'root'
  else if (id.stdout.includes('SUDO_OK')) mode = 'sudo'
  else {
    const pw = password(sid)
    if (pw) {
      const t = await ssh.exec(sid, `sudo -S -p '' true 2>&1 && echo SUDO_OK`, { input: pw + '\n' })
      if (t.stdout.includes('SUDO_OK')) mode = 'sudo-password'
    }
  }
  privCache.set(sid, mode)
  return mode
}

function password(sid: string): string | undefined {
  const s = store.getWithSecrets(ssh.sessionServerId(sid))
  return s?.authType === 'password' ? s.secret : undefined
}

async function runPriv(sid: string, script: string): Promise<ExecResult> {
  const mode = await priv(sid)
  if (mode === 'sudo') return ssh.exec(sid, `sudo -n sh -c ${ssh.q(script)}`, { timeoutMs: 120000 })
  if (mode === 'sudo-password') {
    return ssh.exec(sid, `sudo -S -p '' sh -c ${ssh.q(script)}`, { input: (password(sid) ?? '') + '\n', timeoutMs: 120000 })
  }
  return ssh.exec(sid, script, { timeoutMs: 120000 })
}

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
  privCache.delete(sid)
  statusCache.delete(sid)
}
