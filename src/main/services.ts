import type { DockerContainer, DockerProject, ExecResult, FirewallRule, FirewallStatus, NginxResult, PortInfo, ProcessInfo, ServiceUnit, UpdatesInfo } from '../shared/types'
import { priv, runPriv } from './priv'
import * as ssh from './ssh'

const out = (r: ExecResult): string => (r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim()
const UNIT_RE = /^[A-Za-z0-9@._:\\-]+$/
const DOCKER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

// ---------------------------------------------------------------- systemd

export async function listServices(sid: string): Promise<{ available: boolean; units: ServiceUnit[] }> {
  const r = await ssh.exec(
    sid,
    [
      'command -v systemctl >/dev/null 2>&1 || { echo "@@NONE"; exit 0; }',
      'systemctl list-units --type=service --all --no-legend --plain --no-pager 2>/dev/null',
      'echo "@@FILES"',
      'systemctl list-unit-files --type=service --no-legend --no-pager 2>/dev/null'
    ].join('\n'),
    { timeoutMs: 60000 }
  )
  if (r.stdout.includes('@@NONE')) return { available: false, units: [] }
  const [unitsPart, filesPart = ''] = r.stdout.split('@@FILES')
  const enabled = new Map<string, string>()
  for (const l of filesPart.split('\n')) {
    const [name, state] = l.trim().split(/\s+/)
    if (name && state) enabled.set(name, state)
  }
  const units: ServiceUnit[] = []
  for (const l of unitsPart.split('\n')) {
    const m = /^\s*[●*]?\s*(\S+\.service)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(l)
    if (!m) continue
    units.push({ name: m[1], load: m[2], active: m[3], sub: m[4], description: m[5].trim(), enabled: enabled.get(m[1]) })
  }
  // Unit files that are not loaded (disabled, never started) still matter: they can be started.
  for (const [name, state] of enabled) {
    if (!name.endsWith('.service') || name.includes('@.') || units.some((u) => u.name === name)) continue
    units.push({ name, load: 'not-loaded', active: 'inactive', sub: 'dead', description: '', enabled: state })
  }
  units.sort((a, b) => a.name.localeCompare(b.name))
  return { available: true, units }
}

const SERVICE_ACTIONS = new Set(['start', 'stop', 'restart', 'reload', 'enable', 'disable'])

export async function serviceAction(sid: string, unit: string, action: string): Promise<NginxResult> {
  if (!UNIT_RE.test(unit)) throw new Error('Invalid unit name')
  if (!SERVICE_ACTIONS.has(action)) throw new Error(`Unsupported action: ${action}`)
  const r = await runPriv(sid, `systemctl ${action} ${ssh.q(unit)} 2>&1 && systemctl is-active ${ssh.q(unit)} 2>&1; true`)
  const failed = /Failed|denied|not found|Access denied|Interactive authentication required/i.test(r.stdout)
  ssh.logActivity(sid, `systemctl ${action}`, unit, !failed)
  return { ok: !failed, output: out(r) }
}

export async function serviceStatus(sid: string, unit: string): Promise<string> {
  if (!UNIT_RE.test(unit)) throw new Error('Invalid unit name')
  const r = await ssh.exec(sid, `systemctl status ${ssh.q(unit)} --no-pager -l 2>&1 | head -n 40`)
  return out(r)
}

export async function journal(sid: string, unit: string, lines: number): Promise<string> {
  if (!UNIT_RE.test(unit)) throw new Error('Invalid unit name')
  const n = Math.max(10, Math.min(5000, Math.floor(lines) || 200))
  // The journal of system units usually needs root (or the adm / systemd-journal group).
  const r = await runPriv(sid, `journalctl -u ${ssh.q(unit)} -n ${n} --no-pager -o short-iso 2>&1`, 60000)
  return out(r)
}

// ---------------------------------------------------------------- cron

export async function readCrontab(sid: string): Promise<string> {
  const r = await ssh.exec(sid, 'crontab -l 2>&1')
  if (r.code !== 0) {
    if (/no crontab/i.test(r.stdout + r.stderr)) return ''
    throw new Error(out(r) || 'crontab -l failed')
  }
  return r.stdout
}

export async function writeCrontab(sid: string, content: string): Promise<NginxResult> {
  const text = content.endsWith('\n') ? content : content + '\n'
  // crontab validates the file itself and refuses it as a whole on a syntax error.
  const r = await ssh.exec(sid, 'crontab - 2>&1', { input: text })
  ssh.logActivity(sid, 'crontab save', `${text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).length} job(s)`, r.code === 0)
  return { ok: r.code === 0, output: out(r) || (r.code === 0 ? 'crontab installed' : '') }
}

// ---------------------------------------------------------------- docker

/** Docker often needs root (or the docker group): try as the user, then through sudo. */
async function docker(sid: string, args: string, timeoutMs = 60000): Promise<ExecResult> {
  const r = await ssh.exec(sid, `docker ${args}`, { timeoutMs })
  if (r.code !== 0 && /permission denied.*docker\.sock/i.test(r.stderr)) return runPriv(sid, `docker ${args}`, timeoutMs)
  return r
}

export async function dockerList(sid: string): Promise<{ available: boolean; containers: DockerContainer[]; projects: DockerProject[]; error?: string }> {
  const has = await ssh.exec(sid, 'command -v docker >/dev/null 2>&1 && echo yes')
  if (!has.stdout.includes('yes')) return { available: false, containers: [], projects: [] }
  const r = await docker(sid, `ps -a --no-trunc --format '{{json .}}'`)
  if (r.code !== 0) return { available: true, containers: [], projects: [], error: out(r) }
  const containers: DockerContainer[] = []
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue
    try {
      const j = JSON.parse(line) as Record<string, string>
      const labels = j.Labels ?? ''
      containers.push({
        id: (j.ID ?? '').slice(0, 12),
        name: j.Names ?? '',
        image: j.Image ?? '',
        status: j.Status ?? '',
        state: j.State ?? (/^Up/.test(j.Status ?? '') ? 'running' : 'exited'),
        ports: j.Ports ?? '',
        project: /com\.docker\.compose\.project=([^,]+)/.exec(labels)?.[1]
      })
    } catch {
      /* not JSON */
    }
  }
  let projects: DockerProject[] = []
  const c = await docker(sid, 'compose ls -a --format json 2>/dev/null')
  if (c.code === 0) {
    try {
      projects = (JSON.parse(c.stdout || '[]') as { Name: string; Status: string; ConfigFiles: string }[]).map((p) => ({
        name: p.Name,
        status: p.Status,
        configFiles: p.ConfigFiles
      }))
    } catch {
      /* old compose */
    }
  }
  return { available: true, containers, projects }
}

const CONTAINER_ACTIONS = new Set(['start', 'stop', 'restart', 'rm', 'pause', 'unpause'])

export async function dockerAction(sid: string, id: string, action: string): Promise<NginxResult> {
  if (!DOCKER_ID_RE.test(id)) throw new Error('Invalid container')
  if (!CONTAINER_ACTIONS.has(action)) throw new Error(`Unsupported action: ${action}`)
  const r = await docker(sid, `${action} ${action === 'rm' ? '-f ' : ''}${ssh.q(id)} 2>&1`, 120000)
  ssh.logActivity(sid, `docker ${action}`, id, r.code === 0)
  return { ok: r.code === 0, output: out(r) }
}

export async function dockerLogs(sid: string, id: string, lines: number): Promise<string> {
  if (!DOCKER_ID_RE.test(id)) throw new Error('Invalid container')
  const n = Math.max(10, Math.min(5000, Math.floor(lines) || 200))
  const r = await docker(sid, `logs --tail ${n} --timestamps ${ssh.q(id)} 2>&1`)
  return out(r)
}

const COMPOSE_ACTIONS: Record<string, string> = {
  up: 'up -d',
  down: 'down',
  restart: 'restart',
  pull: 'pull',
  'pull-up': 'pull && docker compose -p {p} {f} up -d'
}

export async function composeAction(sid: string, project: string, configFiles: string, action: string): Promise<NginxResult> {
  if (!DOCKER_ID_RE.test(project)) throw new Error('Invalid project name')
  const tpl = COMPOSE_ACTIONS[action]
  if (!tpl) throw new Error(`Unsupported action: ${action}`)
  const files = configFiles
    .split(',')
    .map((f) => f.trim())
    .filter(Boolean)
    .map((f) => `-f ${ssh.q(f)}`)
    .join(' ')
  const p = ssh.q(project)
  const cmd = `compose -p ${p} ${files} ${tpl.replace('{p}', p).replace('{f}', files)} 2>&1`
  const r = await docker(sid, cmd, 600000)
  ssh.logActivity(sid, `docker compose ${action}`, project, r.code === 0)
  return { ok: r.code === 0, output: out(r) }
}

// ---------------------------------------------------------------- ports & processes

const LOOPBACK = /^(127\.|::1$|\[::1\]$|localhost$|::ffff:127\.)/

function addPort(map: Map<string, PortInfo>, proto: string, local: string, procs: { name: string; pid: number }[]): void {
  const i = local.lastIndexOf(':')
  const port = Number(local.slice(i + 1))
  if (i < 0 || !Number.isInteger(port) || port <= 0) return
  const addr = local.slice(0, i).replace(/%.*$/, '').replace(/^\[|\]$/g, '')
  const p: 'tcp' | 'udp' = proto.startsWith('udp') ? 'udp' : 'tcp'
  const key = `${p}:${port}`
  const cur = map.get(key) ?? { proto: p, port, addresses: [], scope: 'local' as const, processes: [] }
  if (!cur.addresses.includes(addr)) cur.addresses.push(addr)
  for (const x of procs) if (!cur.processes.some((y) => y.pid === x.pid)) cur.processes.push(x)
  cur.scope = cur.addresses.every((a) => LOOPBACK.test(a)) ? 'local' : 'public'
  map.set(key, cur)
}

/** Listening TCP/UDP ports and who owns them (process names need root, so this uses sudo when it can). */
export async function listPorts(sid: string): Promise<{ ports: PortInfo[]; withProcesses: boolean }> {
  const r = await runPriv(
    sid,
    'if command -v ss >/dev/null 2>&1; then echo TOOL=ss; ss -Htulnp 2>/dev/null || ss -tulnp; ' +
      'elif command -v netstat >/dev/null 2>&1; then echo TOOL=netstat; netstat -tulnp 2>/dev/null || netstat -an; ' +
      'else echo TOOL=none; fi; id -u',
    30000
  )
  const lines = r.stdout.split('\n')
  const tool = lines.find((l) => l.startsWith('TOOL='))?.slice(5)
  if (tool === 'none') throw new Error('Neither ss nor netstat is installed on the server')
  const root = lines.filter(Boolean).at(-1)?.trim() === '0'
  const map = new Map<string, PortInfo>()
  for (const l of lines) {
    const f = l.trim().split(/\s+/)
    if (tool === 'ss') {
      // Netid State Recv-Q Send-Q Local Peer [Process]
      if (!/^(tcp|udp)/.test(f[0] ?? '') || f.length < 6) continue
      if (f[0].startsWith('tcp') && f[1] !== 'LISTEN') continue
      const procs = [...l.matchAll(/\("([^"]+)",pid=(\d+)/g)].map((m) => ({ name: m[1], pid: Number(m[2]) }))
      addPort(map, f[0], f[4], procs)
    } else {
      // Proto Recv-Q Send-Q Local Foreign [State] PID/Program
      if (!/^(tcp|udp)/.test(f[0] ?? '') || f.length < 5) continue
      if (f[0].startsWith('tcp') && !l.includes('LISTEN')) continue
      const m = /(\d+)\/(\S+)\s*$/.exec(l)
      addPort(map, f[0], f[3].replace(/\.(\d+)$/, ':$1'), m ? [{ name: m[2], pid: Number(m[1]) }] : [])
    }
  }
  const ports = [...map.values()].sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto))
  return { ports, withProcesses: root || ports.some((p) => p.processes.length > 0) }
}

/** Busiest processes first. */
export async function listProcesses(sid: string, limit = 150): Promise<ProcessInfo[]> {
  const n = Math.max(10, Math.min(1000, limit))
  const r = await ssh.exec(
    sid,
    // procps (Linux) can sort itself; busybox / BSD ps can't.
    `if ps -eo pid= --sort=-pcpu >/dev/null 2>&1; then ps -eo pid=,user:32=,pcpu=,pmem=,rss=,etimes=,args= --sort=-pcpu | head -n ${n}; ` +
      `else ps -axo pid=,user=,pcpu=,pmem=,rss=,etime=,args= | sort -k3 -rn | head -n ${n}; fi`
  )
  const out: ProcessInfo[] = []
  for (const l of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l)
    if (!m) continue
    out.push({ pid: +m[1], user: m[2], cpu: +m[3], mem: +m[4], rss: +m[5] * 1024, elapsed: elapsedSeconds(m[6]), command: m[7] })
  }
  return out
}

/** "123" (seconds) or ps etime "[[dd-]hh:]mm:ss". */
function elapsedSeconds(v: string): number {
  if (/^\d+$/.test(v)) return Number(v)
  const [days, rest] = v.includes('-') ? v.split('-') : ['0', v]
  const parts = rest.split(':').map(Number)
  while (parts.length < 3) parts.unshift(0)
  return Number(days) * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2]
}

/** Stop a process (TERM) or force it (KILL); uses sudo when the process belongs to someone else. */
export async function killProcess(sid: string, pid: number, force: boolean): Promise<NginxResult> {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error('Invalid process id')
  const cmd = `kill -s ${force ? 'KILL' : 'TERM'} ${pid} 2>&1`
  let r = await ssh.exec(sid, cmd)
  if (r.code !== 0 && /not permitted|permission/i.test(r.stdout + r.stderr)) r = await runPriv(sid, cmd, 30000)
  ssh.logActivity(sid, force ? 'kill -9' : 'kill', String(pid), r.code === 0)
  return { ok: r.code === 0, output: out(r) || (r.code === 0 ? `Sent ${force ? 'KILL' : 'TERM'} to ${pid}` : '') }
}

// ---------------------------------------------------------------- firewall (ufw)

const UFW_RULE = /^\[\s*(\d+)\]\s+(.+?)\s{2,}(ALLOW|DENY|REJECT|LIMIT)(?:\s+(IN|OUT|FWD))?\s+(.+?)\s*$/

/** The port this SSH connection came in on (kept open when turning the firewall on). */
async function sshPort(sid: string): Promise<number | undefined> {
  const r = await ssh.exec(sid, 'echo "$SSH_CONNECTION"')
  const port = Number(r.stdout.trim().split(/\s+/)[3])
  return Number.isInteger(port) && port > 0 ? port : undefined
}

export async function firewallStatus(sid: string): Promise<FirewallStatus> {
  const mode = await priv(sid)
  const port = await sshPort(sid)
  const r = await runPriv(
    sid,
    'if command -v ufw >/dev/null 2>&1; then echo TOOL=ufw; ufw status numbered 2>&1; echo @@VERBOSE; ufw status verbose 2>&1; ' +
      'elif command -v firewall-cmd >/dev/null 2>&1; then echo TOOL=firewalld; firewall-cmd --state 2>&1; firewall-cmd --list-all 2>&1; ' +
      'else echo TOOL=none; fi',
    30000
  )
  const text = r.stdout + r.stderr
  const tool = (/TOOL=(\w+)/.exec(text)?.[1] ?? 'none') as FirewallStatus['tool']
  const needRoot = mode === 'none' && /need to be root|not permitted|authorization/i.test(text)
  if (tool !== 'ufw') {
    return { tool, active: tool === 'firewalld' && /^running$/m.test(text), rules: [], raw: text.replace(/TOOL=\w+\n?/, '').trim(), needRoot, sshPort: port }
  }
  const [numbered, verbose = ''] = text.split('@@VERBOSE')
  const rules: FirewallRule[] = []
  for (const line of numbered.split('\n')) {
    const m = UFW_RULE.exec(line.trim())
    if (m) rules.push({ num: Number(m[1]), to: m[2].trim(), action: m[3], dir: m[4] ?? 'IN', from: m[5].trim() })
  }
  return { tool, active: /Status:\s*active/i.test(numbered), rules, raw: verbose.trim(), needRoot, sshPort: port }
}

const PORT_RE = /^\d{1,5}(:\d{1,5})?$/
const FROM_RE = /^[0-9a-fA-F.:/]+$/

/** Add a rule: allow / deny / limit a port (or range a:b), optionally only from an address. */
export async function firewallAdd(sid: string, action: string, port: string, proto: string, from: string): Promise<NginxResult> {
  if (!['allow', 'deny', 'limit', 'reject'].includes(action)) throw new Error('Invalid action')
  if (!PORT_RE.test(port)) throw new Error('Port must be a number or a range like 6000:6010')
  if (!['tcp', 'udp', 'any'].includes(proto)) throw new Error('Invalid protocol')
  if (from && !FROM_RE.test(from)) throw new Error('"From" must be an IP address or a network like 10.0.0.0/8')
  // ufw needs a protocol for port ranges.
  const p = proto === 'any' && port.includes(':') ? 'tcp' : proto
  const rule = from
    ? `ufw ${action} from ${from} to any port ${port}${p !== 'any' ? ` proto ${p}` : ''}`
    : `ufw ${action} ${port}${p !== 'any' ? `/${p}` : ''}`
  const r = await runPriv(sid, `${rule} 2>&1`, 60000)
  ssh.logActivity(sid, 'firewall', rule, r.code === 0)
  return { ok: r.code === 0, output: out(r) }
}

export async function firewallDelete(sid: string, num: number): Promise<NginxResult> {
  if (!Number.isInteger(num) || num < 1) throw new Error('Invalid rule number')
  const r = await runPriv(sid, `ufw --force delete ${num} 2>&1`, 60000)
  ssh.logActivity(sid, 'firewall delete', String(num), r.code === 0)
  return { ok: r.code === 0, output: out(r) }
}

/** Turn ufw on (always allowing this SSH port first, so the connection survives) or off. */
export async function firewallEnable(sid: string, on: boolean): Promise<NginxResult> {
  let script = 'ufw disable 2>&1'
  if (on) {
    const port = await sshPort(sid)
    if (!port) throw new Error('Cannot tell which port SSH uses: add an allow rule for it first')
    script = `ufw allow ${port}/tcp 2>&1 && ufw --force enable 2>&1`
  }
  const r = await runPriv(sid, script, 60000)
  ssh.logActivity(sid, on ? 'firewall enable' : 'firewall disable', undefined, r.code === 0)
  return { ok: r.code === 0, output: out(r) }
}

// ---------------------------------------------------------------- system updates

const UPDATES_SCRIPT = `
if command -v apt >/dev/null 2>&1; then echo MGR=apt
  stamp=/var/lib/apt/periodic/update-success-stamp; [ -f "$stamp" ] || stamp=/var/lib/apt/lists
  echo "REFRESH=$(stat -c %Y "$stamp" 2>/dev/null)"
  echo @@LIST; apt list --upgradable 2>/dev/null | tail -n +2
elif command -v dnf >/dev/null 2>&1; then echo MGR=dnf; echo @@LIST; dnf -q check-update 2>/dev/null
elif command -v yum >/dev/null 2>&1; then echo MGR=yum; echo @@LIST; yum -q check-update 2>/dev/null
elif command -v apk >/dev/null 2>&1; then echo MGR=apk; echo @@LIST; apk version -l '<' 2>/dev/null | tail -n +2
else echo MGR=none; fi
echo @@REBOOT
if [ -f /var/run/reboot-required ]; then echo YES; cat /var/run/reboot-required.pkgs 2>/dev/null
elif command -v needs-restarting >/dev/null 2>&1; then needs-restarting -r >/dev/null 2>&1 || echo YES; fi
`

export async function checkUpdates(sid: string): Promise<UpdatesInfo> {
  const r = await ssh.exec(sid, UPDATES_SCRIPT, { timeoutMs: 120000 })
  const text = r.stdout
  const manager = (/MGR=(\w+)/.exec(text)?.[1] ?? 'none') as UpdatesInfo['manager']
  const refresh = Number(/REFRESH=(\d+)/.exec(text)?.[1])
  const list = (text.split('@@LIST')[1] ?? '').split('@@REBOOT')[0]
  const reboot = (text.split('@@REBOOT')[1] ?? '').trim().split('\n').filter(Boolean)
  const packages: UpdatesInfo['packages'] = []
  for (const line of list.split('\n')) {
    const l = line.trim()
    if (!l || /^(Listing|Last metadata|Obsoleting|Security:)/.test(l)) continue
    if (manager === 'apt') {
      // name/suite version arch [upgradable from: old]
      const m = /^([^/\s]+)\/(\S+)\s+(\S+)/.exec(l)
      if (m) packages.push({ name: m[1], version: m[3], security: /-security/.test(m[2]) })
    } else if (manager === 'apk') {
      const m = /^(\S+?)-\d\S*\s+<\s+(\S+)/.exec(l)
      if (m) packages.push({ name: m[1], version: m[2], security: false })
    } else {
      const f = l.split(/\s+/)
      if (f.length >= 3 && f[0].includes('.')) packages.push({ name: f[0].replace(/\.[^.]+$/, ''), version: f[1], security: /security/i.test(f[2]) })
    }
  }
  return {
    manager,
    packages,
    lastRefresh: Number.isFinite(refresh) && refresh > 0 ? refresh * 1000 : undefined,
    rebootRequired: reboot[0] === 'YES',
    rebootPkgs: reboot.slice(1)
  }
}

const REFRESH_CMD: Record<string, string> = {
  apt: 'apt-get update 2>&1',
  dnf: 'dnf -q makecache 2>&1',
  yum: 'yum -q makecache 2>&1',
  apk: 'apk update 2>&1'
}
const UPGRADE_CMD: Record<string, string> = {
  // Keep existing config files instead of asking.
  apt: 'DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade 2>&1',
  dnf: 'dnf -y upgrade 2>&1',
  yum: 'yum -y update 2>&1',
  apk: 'apk upgrade 2>&1'
}

/** Refresh the package lists, or install the updates (needs root). */
export async function runUpdates(sid: string, manager: string, what: 'refresh' | 'upgrade'): Promise<NginxResult> {
  const cmd = (what === 'refresh' ? REFRESH_CMD : UPGRADE_CMD)[manager]
  if (!cmd) throw new Error('Unsupported package manager')
  if ((await priv(sid)) === 'none') throw new Error('Needs root: log in as root, allow sudo without a password, or save a sudo password in the server settings.')
  const r = await runPriv(sid, cmd, what === 'refresh' ? 600000 : 3600000)
  ssh.logActivity(sid, what === 'refresh' ? 'package lists refresh' : 'system upgrade', manager, r.code === 0)
  return { ok: r.code === 0, output: out(r) }
}

/** Reboot in two seconds (the app reconnects by itself once the server is back). */
export async function reboot(sid: string): Promise<void> {
  if ((await priv(sid)) === 'none') throw new Error('Needs root: log in as root, allow sudo without a password, or save a sudo password in the server settings.')
  ssh.logActivity(sid, 'reboot', undefined, true)
  await runPriv(sid, "nohup sh -c 'sleep 2; reboot' >/dev/null 2>&1 &", 30000)
}
