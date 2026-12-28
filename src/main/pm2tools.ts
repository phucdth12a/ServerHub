import type { ExecResult, Pm2Health } from '../shared/types'
import { priv, runPriv } from './priv'
import * as ssh from './ssh'

/**
 * Reads the running apps from `pm2 jlist` (stdin) and the saved ones from dump.pm2 (argv[1]), and
 * prints only their names: the dump also holds every app's environment, which need not leave the server.
 * pm2 modules (pm2-logrotate…) are left out: `pm2 save` does not list them.
 */
const NAMES_JS = `
const fs = require('fs')
const out = {}
try {
  const s = fs.readFileSync(0, 'utf8')
  const a = s.indexOf('['), b = s.lastIndexOf(']')
  out.running = JSON.parse(s.slice(a, b + 1)).filter((p) => !(p.pm2_env && p.pm2_env.pmx_module)).map((p) => String(p.name))
} catch (e) { out.running = null }
try {
  out.saved = JSON.parse(fs.readFileSync(process.argv[1], 'utf8')).filter((p) => !p.pmx_module).map((p) => String(p.name))
} catch (e) { out.saved = e.code === 'ENOENT' ? [] : null; out.neverSaved = e.code === 'ENOENT' }
console.log('@@JSON ' + JSON.stringify(out))
`

const HEALTH_SCRIPT = `
H="\${PM2_HOME:-$HOME/.pm2}"
echo "@@USER"; id -un
echo "@@NAMES"; pm2 jlist 2>/dev/null | node -e ${ssh.q(NAMES_JS)} "$H/dump.pm2" 2>&1 | grep '^@@JSON '
echo "@@STARTUP"
for u in /etc/systemd/system/pm2-*.service /lib/systemd/system/pm2-*.service /usr/lib/systemd/system/pm2-*.service; do
  [ -f "$u" ] || continue
  n=$(basename "$u" .service)
  printf '%s %s\\n' "$n" "$(systemctl is-enabled "$n" 2>/dev/null || echo unknown)"
done
for u in /etc/init.d/pm2-* /etc/rc.d/pm2-*; do [ -f "$u" ] && printf '%s enabled\\n' "$(basename "$u")"; done
echo "@@ROTATE"
[ -d "$H/modules/pm2-logrotate" ] && echo module
ls /etc/logrotate.d/pm2-* >/dev/null 2>&1 && echo system
echo "@@LOGS"; du -sk "$H/logs" 2>/dev/null | cut -f1
echo "@@END"
`

function sections(out: string): Record<string, string[]> {
  const sec: Record<string, string[]> = {}
  let cur = ''
  for (const line of out.split('\n')) {
    const m = /^@@(\w+)$/.exec(line.trim())
    if (m) sec[(cur = m[1])] = []
    else if (cur && line.trim()) sec[cur].push(line.trim())
  }
  return sec
}

export async function pm2Health(sid: string): Promise<Pm2Health> {
  const r = await ssh.exec(sid, HEALTH_SCRIPT, { timeoutMs: 60000 })
  const sec = sections(r.stdout)
  let names: { running?: string[] | null; saved?: string[] | null; neverSaved?: boolean } = {}
  const json = sec.NAMES?.find((l) => l.startsWith('@@JSON '))
  if (json) {
    try {
      names = JSON.parse(json.slice(7))
    } catch {
      /* leave unknown */
    }
  }
  const running = names.running ?? null
  const saved = names.saved ?? null
  const uniq = (a: string[]): string[] => [...new Set(a)]
  const unsaved = running && saved ? uniq(running.filter((n) => !saved.includes(n))) : []
  const missing = running && saved ? uniq(saved.filter((n) => !running.includes(n))) : []
  const startup = (sec.STARTUP ?? []).map((l) => {
    const [name, state = ''] = l.split(/\s+/)
    return { name, enabled: /^(enabled|static|alias|linked|generated|indirect)/.test(state) }
  })
  const rot = sec.ROTATE ?? []
  const kb = Number(sec.LOGS?.[0])
  return {
    running,
    saved,
    neverSaved: !!names.neverSaved,
    unsaved,
    missing,
    startup,
    logrotate: rot.includes('module') ? 'module' : rot.includes('system') ? 'system' : null,
    logBytes: Number.isFinite(kb) && sec.LOGS?.length ? kb * 1024 : null,
    user: sec.USER?.[0] ?? ''
  }
}

/**
 * `pm2 startup`: install the boot script that runs `pm2 resurrect`, then `pm2 save`.
 * The boot script needs root; pm2 and node are found as the SSH user first, since sudo's PATH
 * usually lacks nvm's folders.
 */
export async function pm2Startup(sid: string): Promise<ExecResult> {
  const who = await ssh.exec(sid, 'command -v pm2; command -v node; id -un; printf "%s\\n" "$HOME"')
  const [pm2, node, user, home] = who.stdout.trim().split('\n').map((s) => s.trim())
  if (!pm2 || !node || !user || !home) throw new Error('pm2 or node was not found on this server')
  const cmd = `env PATH="$PATH:${node.replace(/\/[^/]+$/, '')}" ${ssh.q(pm2)} startup -u ${ssh.q(user)} --hp ${ssh.q(home)}`
  const mode = await priv(sid)
  if (mode === 'none') {
    throw new Error(`This needs root. Ask an administrator to run on the server:\nsudo ${cmd}`)
  }
  const r = await runPriv(sid, cmd, 180000)
  if (r.code !== 0) return r
  const save = await ssh.exec(sid, 'pm2 save', { timeoutMs: 60000 })
  return { code: save.code, stdout: `${r.stdout}\n${save.stdout}`.trim(), stderr: `${r.stderr}\n${save.stderr}`.trim() }
}

/** Install pm2-logrotate (keeps each log under 10 MB, 30 old files by default). Needs the server online. */
export function pm2InstallLogrotate(sid: string): Promise<ExecResult> {
  return ssh.exec(sid, 'pm2 install pm2-logrotate', { timeoutMs: 300000 })
}
