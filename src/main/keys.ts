import { existsSync, promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { utils } from 'ssh2'
import type { ConnectionTest, KeySetupResult, LocalKey } from '../shared/types'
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
