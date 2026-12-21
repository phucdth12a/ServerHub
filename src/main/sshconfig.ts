import { existsSync, promises as fsp } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { utils } from 'ssh2'
import type { SshConfigHost, SshConfigScan } from '../shared/types'
import { store } from './store'

/**
 * Read an OpenSSH client config (~/.ssh/config by default) and list the concrete hosts in it,
 * resolved the way `ssh` does: every matching Host block applies, the first value wins,
 * `Host *` defaults included, `Include` files inlined. Wildcard-only hosts and Match blocks
 * are not importable and are skipped.
 */

interface Block {
  /** null: lines before the first Host/Match (apply to every host). */
  patterns: string[] | null
  /** Match blocks can't be evaluated here; their options are ignored. */
  match?: boolean
  options: [string, string][]
}

const home = homedir()
const sshDir = join(home, '.ssh')

export function defaultConfigPath(): string {
  return join(sshDir, 'config')
}

/** Split a config line into keyword + arguments ("Key value", "Key=value", quoted args). */
function tokenize(line: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|([^\s"]+)/g
  const eq = line.replace(/^(\s*\S+?)\s*=\s*/, '$1 ') // only the first '=' separates keyword and value
  for (let m = re.exec(eq); m; m = re.exec(eq)) out.push(m[1] ?? m[2])
  return out
}

function expandHome(p: string): string {
  return p === '~' ? home : p.startsWith('~/') || p.startsWith('~\\') ? join(home, p.slice(2)) : p
}

function globToRe(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${esc}$`, 'i')
}

/** Expand an Include argument (relative to ~/.ssh, may contain * and ?) to existing files. */
async function expandInclude(arg: string): Promise<string[]> {
  const abs = expandHome(arg)
  const full = isAbsolute(abs) ? abs : join(sshDir, abs)
  if (!/[*?]/.test(full)) return existsSync(full) ? [full] : []
  // Globs only in the last path segment (the common case, e.g. config.d/*).
  const dir = dirname(full)
  const re = globToRe(full.slice(dir.length + 1))
  try {
    return (await fsp.readdir(dir)).filter((n) => re.test(n)).sort().map((n) => join(dir, n))
  } catch {
    return []
  }
}

async function parse(file: string, blocks: Block[], depth = 0, seen = new Set<string>()): Promise<void> {
  if (depth > 16 || seen.has(resolve(file))) return
  seen.add(resolve(file))
  const text = await fsp.readFile(file, 'utf8')
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const [kw, ...args] = tokenize(line)
    if (!kw) continue
    const key = kw.toLowerCase()
    if (key === 'host') blocks.push({ patterns: args, options: [] })
    else if (key === 'match') blocks.push({ patterns: [], match: true, options: [] })
    else if (key === 'include') {
      // Included lines belong to the block they appear in, like in ssh.
      for (const a of args) for (const f of await expandInclude(a)) await parseInto(f, blocks, depth + 1, seen)
    } else {
      if (!blocks.length) blocks.push({ patterns: null, options: [] })
      blocks[blocks.length - 1].options.push([key, args.join(' ')])
    }
  }
}

/** Parse an included file so its options continue the current block, and its Host lines add new ones. */
async function parseInto(file: string, blocks: Block[], depth: number, seen: Set<string>): Promise<void> {
  try {
    await parse(file, blocks, depth, seen)
  } catch {
    /* unreadable include: skip like ssh does for missing ones */
  }
}

function matches(block: Block, alias: string): boolean {
  if (block.match) return false
  if (block.patterns === null) return true
  let positive = false
  for (const p of block.patterns) {
    if (p.startsWith('!')) {
      if (globToRe(p.slice(1)).test(alias)) return false
    } else if (globToRe(p).test(alias)) positive = true
  }
  return positive
}

/** %-tokens ssh allows in IdentityFile / HostName. */
function expandTokens(s: string, t: { host: string; user: string; alias: string; port: number }): string {
  return s.replace(/%(.)/g, (_, c: string) =>
    c === '%' ? '%' : c === 'd' ? home : c === 'u' ? userInfo().username : c === 'h' ? t.host : c === 'r' ? t.user : c === 'n' ? t.alias : c === 'p' ? String(t.port) : `%${c}`
  )
}

async function keyStatus(path: string): Promise<SshConfigHost['keyStatus']> {
  try {
    const data = await fsp.readFile(path)
    const parsed = utils.parseKey(data)
    if (parsed instanceof Error) return /encrypt|passphrase/i.test(parsed.message) ? 'encrypted' : 'invalid'
    return 'ok'
  } catch {
    return 'missing'
  }
}

export async function scan(path?: string): Promise<SshConfigScan> {
  const file = path ? expandHome(path) : defaultConfigPath()
  const blocks: Block[] = []
  try {
    await parse(file, blocks)
  } catch (e) {
    return { path: file, hosts: [], error: (e as NodeJS.ErrnoException).code === 'ENOENT' ? `Not found: ${file}` : (e as Error).message }
  }

  // Concrete aliases, in file order, without duplicates.
  const aliases: string[] = []
  for (const b of blocks) for (const p of b.patterns ?? []) if (!/[*?!]/.test(p) && !aliases.includes(p)) aliases.push(p)

  const existing = store.list()
  const hosts: SshConfigHost[] = []
  for (const alias of aliases) {
    const opt = new Map<string, string>()
    const identities: string[] = []
    for (const b of blocks) {
      if (!matches(b, alias)) continue
      for (const [k, v] of b.options) {
        if (k === 'identityfile') identities.push(v)
        else if (!opt.has(k)) opt.set(k, v) // first value wins
      }
    }
    const port = Number(opt.get('port')) || 22
    const user = opt.get('user') || userInfo().username
    const host = expandTokens(opt.get('hostname') || alias, { host: alias, user, alias, port })
    const t = { host, user, alias, port }

    let identityFile: string | undefined
    const explicit = identities.map((i) => expandHome(expandTokens(i.replace(/^"|"$/g, ''), t))).filter((i) => i.toLowerCase() !== 'none')
    if (explicit.length) identityFile = explicit.find((i) => existsSync(i)) ?? explicit[0]
    else identityFile = ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((n) => join(sshDir, n)).find((p) => existsSync(p))
    // A config may name the .pub file; the private key sits next to it.
    if (identityFile?.endsWith('.pub') && existsSync(identityFile.slice(0, -4))) identityFile = identityFile.slice(0, -4)

    const proxy = opt.get('proxyjump') || opt.get('proxycommand')
    // One ProxyJump hop maps onto "Connect through". Chains (a,b) and ProxyCommand don't.
    const pj = opt.get('proxyjump')
    const jump = pj && pj.toLowerCase() !== 'none' && !pj.includes(',') ? pj.replace(/^ssh:\/\//, '') : undefined
    const match = existing.find((s) => s.host === host && Number(s.port) === port && s.username === user)
    hosts.push({
      alias,
      host,
      port,
      user,
      identityFile,
      keyStatus: identityFile ? await keyStatus(identityFile) : 'none',
      proxy: proxy && proxy.toLowerCase() !== 'none' ? proxy : undefined,
      jump,
      existingId: match?.id,
      existingName: match?.name
    })
  }
  return { path: file, hosts }
}
