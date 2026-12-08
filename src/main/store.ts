import { app, safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DeployProfile, ServerProfile, ServerProfileInput, Snippet } from '../shared/types'

/** On-disk record. Secrets are encrypted with the OS keychain via safeStorage. */
interface StoredProfile extends Omit<ServerProfile, 'hasSecret'> {
  secretEnc?: string
  keyTextEnc?: string
}

interface StoreFile {
  version: 1
  servers: StoredProfile[]
}

function filePath(): string {
  const dir = app.getPath('userData')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return join(dir, 'servers.json')
}

function load(): StoreFile {
  try {
    const raw = readFileSync(filePath(), 'utf8')
    const data = JSON.parse(raw) as StoreFile
    if (Array.isArray(data.servers)) return data
  } catch {
    /* first run or corrupt file */
  }
  return { version: 1, servers: [] }
}

function save(data: StoreFile): void {
  const target = filePath()
  const tmp = `${target}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  renameSync(tmp, target)
}

function encrypt(value: string): string {
  if (safeStorage.isEncryptionAvailable()) {
    return 'enc:' + safeStorage.encryptString(value).toString('base64')
  }
  // Fallback (e.g. Linux without keyring). Still obfuscated, not secure.
  return 'b64:' + Buffer.from(value, 'utf8').toString('base64')
}

function decrypt(value?: string): string | undefined {
  if (!value) return undefined
  if (value.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'))
  if (value.startsWith('b64:')) return Buffer.from(value.slice(4), 'base64').toString('utf8')
  return undefined
}

function toPublic(p: StoredProfile): ServerProfile {
  const { secretEnc, keyTextEnc, ...rest } = p
  return { ...rest, hasSecret: Boolean(secretEnc), privateKeyPath: keyTextEnc ? '(pasted key)' : rest.privateKeyPath }
}

export const store = {
  list(): ServerProfile[] {
    return load().servers.map(toPublic)
  },

  upsert(input: ServerProfileInput): ServerProfile {
    const data = load()
    const existing = input.id ? data.servers.find((s) => s.id === input.id) : undefined
    const { secret, privateKeyText, id: _id, ...fields } = input
    const record: StoredProfile = {
      ...(existing ?? {}),
      ...fields,
      id: existing?.id ?? randomUUID(),
      port: Number(fields.port) || 22
    }
    // Empty string clears, undefined keeps.
    if (secret !== undefined) record.secretEnc = secret ? encrypt(secret) : undefined
    if (privateKeyText !== undefined) {
      record.keyTextEnc = privateKeyText.trim() ? encrypt(privateKeyText) : undefined
    }
    if (record.keyTextEnc) record.privateKeyPath = undefined
    // Host/port changed: forget the pinned host key.
    if (existing && (existing.host !== record.host || existing.port !== record.port)) {
      record.hostFingerprint = undefined
    }
    if (existing) data.servers[data.servers.indexOf(existing)] = record
    else data.servers.push(record)
    save(data)
    return toPublic(record)
  },

  remove(id: string): void {
    const data = load()
    data.servers = data.servers.filter((s) => s.id !== id)
    save(data)
  },

  setFingerprint(id: string, fingerprint: string): void {
    const data = load()
    const s = data.servers.find((x) => x.id === id)
    if (!s) return
    s.hostFingerprint = fingerprint
    save(data)
  },

  /** Replace a server's deploy profiles and/or snippets. */
  setExtras(id: string, extras: { deploys?: DeployProfile[]; snippets?: Snippet[] }): ServerProfile | undefined {
    const data = load()
    const s = data.servers.find((x) => x.id === id)
    if (!s) return undefined
    if (extras.deploys) s.deploys = extras.deploys
    if (extras.snippets) s.snippets = extras.snippets
    save(data)
    return toPublic(s)
  },

  /** Full record with decrypted secrets, main process only. */
  getWithSecrets(id: string): (StoredProfile & { secret?: string; keyText?: string }) | undefined {
    const s = load().servers.find((x) => x.id === id)
    if (!s) return undefined
    return { ...s, secret: decrypt(s.secretEnc), keyText: decrypt(s.keyTextEnc) }
  }
}
