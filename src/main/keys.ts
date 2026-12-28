import { createHash } from 'node:crypto'
import { existsSync, promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { utils } from 'ssh2'
import type { AuthorizedKey, ConnectionTest, KeySetupResult, LocalKey } from '../shared/types'
import * as ssh from './ssh'
import { store } from './store'

const sshDir = (): string => join(homedir(), '.ssh')

/** Private keys in ~/.ssh that have a matching .pub next to them. */
export async function listLocalKeys(): Promise<LocalKey[]> {
  let names: string[]
  try {
    names = await fsp.readdir(sshDir())
  } catch {
    return []
  }
  const out: LocalKey[] = []
  for (const pub of names.filter((n) => n.endsWith('.pub'))) {
    const path = join(sshDir(), pub.slice(0, -4))
    if (!existsSync(path)) continue
    try {
      const [type = '', , ...comment] = (await fsp.readFile(join(sshDir(), pub), 'utf8')).trim().split(/\s+/)
      const parsed = utils.parseKey(await fsp.readFile(path))
      const encrypted = parsed instanceof Error && /passphrase|encrypted/i.test(parsed.message)
      if (parsed instanceof Error && !encrypted) continue // a format ssh2 can't use
      out.push({ path, type, comment: comment.join(' '), encrypted })
    } catch {
      /* unreadable: skip */
    }
  }
  // ed25519 first: the modern default.
  return out.sort((a, b) => Number(b.type.includes('ed25519')) - Number(a.type.includes('ed25519')) || a.path.localeCompare(b.path))
}

/** Make a new ed25519 key pair in ~/.ssh (never overwriting one). Returns the private key path. */
export async function generateKey(label: string, passphrase?: string): Promise<string> {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'server'
  await fsp.mkdir(sshDir(), { recursive: true, mode: 0o700 })
  let path = join(sshDir(), `serverhub_${slug}_ed25519`)
  for (let n = 2; existsSync(path) || existsSync(path + '.pub'); n++) path = join(sshDir(), `serverhub_${slug}_${n}_ed25519`)
  const pair = utils.generateKeyPairSync('ed25519', {
    comment: `serverhub-${slug}`,
    ...(passphrase ? { passphrase, cipher: 'aes256-ctr', rounds: 16 } : {})
  })
  await fsp.writeFile(path, pair.private, { mode: 0o600, flag: 'wx' })
  await fsp.writeFile(path + '.pub', pair.public + '\n', { mode: 0o644, flag: 'wx' })
  return path
}

/** "type base64 comment" for a private key file. */
async function publicLine(keyPath: string, passphrase?: string): Promise<{ line: string; body: string }> {
  const parsed = utils.parseKey(await fsp.readFile(keyPath), passphrase || undefined)
  if (parsed instanceof Error) {
    throw new Error(/passphrase|decrypt|integrity/i.test(parsed.message) ? 'Wrong or missing passphrase for this key' : `Cannot read the key: ${parsed.message}`)
  }
  const key = Array.isArray(parsed) ? parsed[0] : parsed
  const body = `${key.type} ${key.getPublicSSH().toString('base64')}`
  return { line: `${body} ${key.comment || 'serverhub'}`.trim(), body }
}

/**
 * Switch a password server to key login: add the key's public half to ~/.ssh/authorized_keys on the
 * server (logged in with the stored password), check that the key logs in, and only then save the
 * server as a key login. The old password can stay stored for sudo.
 */
export async function setupKeyLogin(serverId: string, keyPath: string, passphrase: string | undefined, keepPasswordForSudo: boolean): Promise<KeySetupResult> {
  const stored = store.getWithSecrets(serverId)
  if (!stored) throw new Error('Server not found')
  const { line, body } = await publicLine(keyPath, passphrase)

  const script = [
    'umask 077',
    'mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys || exit 1',
    'chmod 700 ~/.ssh; chmod 600 ~/.ssh/authorized_keys',
    `if grep -qF ${ssh.q(body)} ~/.ssh/authorized_keys; then echo ALREADY; exit 0; fi`,
    // Don't glue the key onto a last line that has no newline.
    '[ -s ~/.ssh/authorized_keys ] && [ -n "$(tail -c1 ~/.ssh/authorized_keys)" ] && echo >> ~/.ssh/authorized_keys',
    `printf '%s\\n' ${ssh.q(line)} >> ~/.ssh/authorized_keys && echo ADDED`
  ].join('\n')
  const r = await ssh.execOnce(serverId, script)
  if (!/ADDED|ALREADY/.test(r.stdout)) throw new Error((r.stderr || r.stdout).trim() || `Could not write ~/.ssh/authorized_keys (exit ${r.code})`)

  const test: ConnectionTest = await ssh.testConnection({
    id: serverId,
    name: stored.name,
    host: stored.host,
    port: stored.port,
    username: stored.username,
    authType: 'key',
    privateKeyPath: keyPath,
    privateKeyText: '',
    secret: passphrase ?? '',
    jumpServerId: stored.jumpServerId
  })
  if (!test.ok) return { ok: false, installed: true, test }

  store.upsert({
    id: serverId,
    name: stored.name,
    host: stored.host,
    port: stored.port,
    username: stored.username,
    authType: 'key',
    privateKeyPath: keyPath,
    privateKeyText: '',
    secret: passphrase ?? '',
    // '' clears: otherwise the store keeps the old password for sudo on its own.
    sudoSecret: keepPasswordForSudo && stored.authType === 'password' ? (stored.secret ?? '') : ''
  })
  store.logActivity({ serverId, action: 'switch to key login', detail: keyPath, ok: true })
  return { ok: true, installed: true, test }
}

// ---------------------------------------------------------------- ~/.ssh/authorized_keys on a server

const KEY_TYPE = /^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp\d+|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)$/

/** `ssh-keygen -l` style fingerprint of a key's base64 body. */
function fingerprint(base64: string): string {
  return 'SHA256:' + createHash('sha256').update(Buffer.from(base64, 'base64')).digest('base64').replace(/=+$/, '')
}

/** Split a line into options, type, key and comment. Options may hold quoted spaces: from="a b". */
function parseLine(line: string): { options: string; type: string; body: string; comment: string } | null {
  const t = line.trim()
  if (!t || t.startsWith('#')) return null
  const tokens = t.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []
  const at = tokens.findIndex((x) => KEY_TYPE.test(x))
  if (at < 0 || !tokens[at + 1]) return null
  return { options: tokens.slice(0, at).join(' '), type: tokens[at], body: tokens[at + 1], comment: tokens.slice(at + 2).join(' ') }
}

/** The public key body (base64) ServerHub logs in with on this server, if it uses a key it can read. */
async function currentKeyBody(serverId: string): Promise<string | null> {
  const s = store.getWithSecrets(serverId)
  if (!s || s.authType !== 'key') return null
  try {
    const raw = s.keyText?.trim() ? s.keyText : s.privateKeyPath ? await fsp.readFile(s.privateKeyPath) : null
    if (!raw) return null
    const parsed = utils.parseKey(raw, s.secret || undefined)
    if (parsed instanceof Error) return null
    return (Array.isArray(parsed) ? parsed[0] : parsed).getPublicSSH().toString('base64')
  } catch {
    return null
  }
}

const AK_BEGIN = '@@SERVERHUB-AK-BEGIN\n'
const AK_END = '\n@@SERVERHUB-AK-END'

/**
 * The file's exact text. Commands run in a login shell that may print banners first, so the
 * content is taken from between two markers; it is written back later and must hold nothing else.
 */
async function readAuthorized(sid: string): Promise<string> {
  const r = await ssh.exec(sid, `f=~/.ssh/authorized_keys; [ -f "$f" ] || exit 0; printf '%s' ${ssh.q(AK_BEGIN)}; cat "$f" || exit 1; printf '%s\\n' ${ssh.q(AK_END)}`)
  if (r.code !== 0) throw new Error(r.stderr.trim() || `Cannot read ~/.ssh/authorized_keys (exit ${r.code})`)
  const a = r.stdout.indexOf(AK_BEGIN)
  if (a < 0) return '' // no file
  const b = r.stdout.lastIndexOf(AK_END)
  if (b < a) throw new Error('Could not read ~/.ssh/authorized_keys')
  return r.stdout.slice(a + AK_BEGIN.length, b)
}

export async function listAuthorizedKeys(sid: string): Promise<AuthorizedKey[]> {
  const [text, mine] = await Promise.all([readAuthorized(sid), currentKeyBody(ssh.sessionServerId(sid))])
  const out: AuthorizedKey[] = []
  for (const line of text.split('\n')) {
    const k = parseLine(line)
    if (!k) continue
    out.push({ type: k.type, fingerprint: fingerprint(k.body), comment: k.comment, options: k.options, current: k.body === mine })
  }
  return out
}

/** Add a public key line ("ssh-ed25519 AAAA… comment"). Resolves false when it was there already. */
export async function addAuthorizedKey(sid: string, line: string): Promise<boolean> {
  const k = parseLine(line.replace(/\s+/g, ' '))
  if (!k) throw new Error('Not an SSH public key. Paste one line such as "ssh-ed25519 AAAA… name@laptop" (the .pub file).')
  const parsed = utils.parseKey(`${k.type} ${k.body}`)
  if (parsed instanceof Error) throw new Error(`Not a valid public key: ${parsed.message}`)
  const clean = [k.options, k.type, k.body, k.comment].filter(Boolean).join(' ')
  const script = [
    'umask 077',
    'mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys || exit 1',
    'chmod 700 ~/.ssh; chmod 600 ~/.ssh/authorized_keys',
    `if grep -qF ${ssh.q(k.body)} ~/.ssh/authorized_keys; then echo ALREADY; exit 0; fi`,
    '[ -s ~/.ssh/authorized_keys ] && [ -n "$(tail -c1 ~/.ssh/authorized_keys)" ] && echo >> ~/.ssh/authorized_keys',
    `printf '%s\\n' ${ssh.q(clean)} >> ~/.ssh/authorized_keys && echo ADDED`
  ].join('\n')
  const r = await ssh.exec(sid, script)
  if (!/ADDED|ALREADY/.test(r.stdout)) throw new Error((r.stderr || r.stdout).trim() || `Could not write ~/.ssh/authorized_keys (exit ${r.code})`)
  return r.stdout.includes('ADDED')
}

/**
 * Remove the lines of the key with this fingerprint. A copy of the old file is kept as
 * ~/.ssh/authorized_keys.serverhub-bak. The file is rewritten in place so its owner, mode and
 * SELinux label stay as they were.
 */
export async function removeAuthorizedKey(sid: string, fp: string): Promise<void> {
  const before = await readAuthorized(sid)
  const lines = before.split('\n')
  const keep = lines.filter((l) => {
    const k = parseLine(l)
    return !k || fingerprint(k.body) !== fp
  })
  if (keep.length === lines.length) throw new Error('That key is no longer in the file')
  const next = keep.join('\n').replace(/\n*$/, '\n')
  const sum = createHash('sha256').update(before).digest('hex')
  // Refuse if the file changed since it was read (someone else edited it meanwhile).
  const script = [
    'f=~/.ssh/authorized_keys',
    `now=$( (sha256sum "$f" 2>/dev/null || shasum -a 256 "$f" 2>/dev/null) | cut -d' ' -f1)`,
    `[ -z "$now" ] || [ "$now" = ${ssh.q(sum)} ] || { echo "CHANGED"; exit 3; }`,
    'cp -p "$f" "$f.serverhub-bak" || exit 1',
    'cat > "$f" && echo WRITTEN'
  ].join('\n')
  const r = await ssh.exec(sid, script, { input: next })
  if (r.stdout.includes('CHANGED')) throw new Error('~/.ssh/authorized_keys changed on the server meanwhile. Refresh and try again.')
  if (!r.stdout.includes('WRITTEN')) throw new Error(r.stderr.trim() || `Could not write ~/.ssh/authorized_keys (exit ${r.code})`)
}

/** Add the public half of one of this computer's keys (as listed by listLocalKeys). */
export async function authorizeLocalKey(sid: string, keyPath: string): Promise<boolean> {
  // Only keys from the list: the page must not make us read any file it names.
  if (!(await listLocalKeys()).some((k) => k.path === keyPath)) throw new Error('Unknown key')
  return addAuthorizedKey(sid, await fsp.readFile(`${keyPath}.pub`, 'utf8'))
}
