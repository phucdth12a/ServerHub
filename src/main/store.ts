import { app, safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ActivityEntry, AlertChannels, AlertEntry, SavedSync, AppSettings, BackupProfile, BackupProfileInput, BackupRun, DeployHistoryEntry, DeployProfile, ServerProfile, ServerProfileInput, Snippet, TunnelSpec } from '../shared/types'

/** On-disk record. Secrets are encrypted with the OS keychain via safeStorage. */
/** A backup job on disk: its database password is encrypted. */
type StoredBackup = Omit<BackupProfile, 'hasPassword'> & { passwordEnc?: string }

interface StoredProfile extends Omit<ServerProfile, 'hasSecret' | 'hasSudoSecret' | 'backups'> {
  backups?: StoredBackup[]
  secretEnc?: string
  keyTextEnc?: string
  /** Password for sudo on servers that log in with a key. */
  sudoSecretEnc?: string
}

interface StoreFile {
  version: 1
  servers: StoredProfile[]
}

function dataPath(name: string): string {
  const dir = app.getPath('userData')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return join(dir, name)
}

function filePath(): string {
  return dataPath('servers.json')
}

function writeAtomic(target: string, data: unknown): void {
  const tmp = `${target}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
  renameSync(tmp, target)
}

function readJson<T>(target: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(target, 'utf8')) as T
  } catch {
    return fallback
  }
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
  writeAtomic(filePath(), data)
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
  const { secretEnc, keyTextEnc, sudoSecretEnc, backups, ...rest } = p
  return {
    ...rest,
    hasSecret: Boolean(secretEnc),
    hasSudoSecret: Boolean(sudoSecretEnc),
    privateKeyPath: keyTextEnc ? '(pasted key)' : rest.privateKeyPath,
    backups: backups?.map(({ passwordEnc, ...b }) => ({ ...b, hasPassword: Boolean(passwordEnc) }))
  }
}

export const store = {
  list(): ServerProfile[] {
    return load().servers.map(toPublic)
  },

  upsert(input: ServerProfileInput): ServerProfile {
    const data = load()
    const existing = input.id ? data.servers.find((s) => s.id === input.id) : undefined
    const { secret, privateKeyText, sudoSecret, pinFingerprint, id: _id, ...fields } = input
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
    if (sudoSecret !== undefined) record.sudoSecretEnc = sudoSecret ? encrypt(sudoSecret) : undefined
    // Moving from password to key login: keep the old password for sudo unless told otherwise.
    else if (existing?.authType === 'password' && record.authType === 'key' && existing.secretEnc && !existing.sudoSecretEnc) record.sudoSecretEnc = existing.secretEnc
    if (record.keyTextEnc) record.privateKeyPath = undefined
    // Host/port changed: forget the pinned host key.
    if (existing && (existing.host !== record.host || existing.port !== record.port)) {
      record.hostFingerprint = undefined
    }
    // Trusted during "Test connection" in the form.
    if (pinFingerprint && !record.hostFingerprint) record.hostFingerprint = pinFingerprint
    if (existing) data.servers[data.servers.indexOf(existing)] = record
    else data.servers.push(record)
    save(data)
    return toPublic(record)
  },

  /** Copy a server (credentials, deploys, snippets and tunnels included) as "Name (copy)". */
  duplicate(id: string): ServerProfile {
    const data = load()
    const src = data.servers.find((s) => s.id === id)
    if (!src) throw new Error('Server not found')
    const taken = new Set(data.servers.map((s) => s.name))
    let name = `${src.name} (copy)`
    for (let n = 2; taken.has(name); n++) name = `${src.name} (copy ${n})`
    const copy: StoredProfile = { ...structuredClone(src), id: randomUUID(), name }
    data.servers.splice(data.servers.indexOf(src) + 1, 0, copy)
    save(data)
    return toPublic(copy)
  },

  remove(id: string): void {
    const data = load()
    data.servers = data.servers.filter((s) => s.id !== id)
    for (const s of data.servers) if (s.jumpServerId === id) s.jumpServerId = undefined
    save(data)
  },

  setFingerprint(id: string, fingerprint: string): void {
    const data = load()
    const s = data.servers.find((x) => x.id === id)
    if (!s) return
    s.hostFingerprint = fingerprint
    save(data)
  },

  /** Replace a server's deploy profiles, snippets and/or tunnels. */
  setExtras(id: string, extras: { deploys?: DeployProfile[]; snippets?: Snippet[]; tunnels?: TunnelSpec[] }): ServerProfile | undefined {
    const data = load()
    const s = data.servers.find((x) => x.id === id)
    if (!s) return undefined
    if (extras.deploys) s.deploys = extras.deploys
    if (extras.snippets) s.snippets = extras.snippets
    if (extras.tunnels) s.tunnels = extras.tunnels
    save(data)
    return toPublic(s)
  },

  /**
   * Server list without any secret (no password, passphrase or pasted key), for moving to another
   * machine or sharing with a colleague. Key file paths are kept: they are only paths.
   */
  exportServers(): { app: 'ServerHub'; version: 1; servers: Omit<StoredProfile, 'secretEnc' | 'keyTextEnc' | 'sudoSecretEnc' | 'hostFingerprint'>[] } {
    return {
      app: 'ServerHub',
      version: 1,
      servers: load().servers.map(({ secretEnc: _s, keyTextEnc: _k, sudoSecretEnc: _u, hostFingerprint: _f, backups, ...rest }) => ({
        ...rest,
        // Backup jobs travel without their database passwords.
        backups: backups?.map(({ passwordEnc: _p, ...b }) => b)
      }))
    }
  },

  /** Add servers from an export. Ones already saved (same host, port and user) are skipped. */
  importServers(raw: unknown): { added: number; skipped: number } {
    const list = (raw as { servers?: unknown })?.servers
    if (!Array.isArray(list)) throw new Error('Not a ServerHub export file')
    const data = load()
    const key = (x: { host?: string; port?: number; username?: string }): string => `${x.username}@${x.host}:${x.port || 22}`
    const have = new Set(data.servers.map(key))
    const idMap = new Map<string, string>()
    const added: StoredProfile[] = []
    let skipped = 0
    for (const item of list as Partial<StoredProfile>[]) {
      if (!item || typeof item.host !== 'string' || typeof item.username !== 'string') {
        skipped++
        continue
      }
      if (have.has(key(item))) {
        const existing = data.servers.find((x) => key(x) === key(item))
        if (item.id && existing) idMap.set(item.id, existing.id)
        skipped++
        continue
      }
      const id = randomUUID()
      if (item.id) idMap.set(item.id, id)
      const rec: StoredProfile = {
        id,
        name: String(item.name || item.host),
        host: item.host,
        port: Number(item.port) || 22,
        username: item.username,
        authType: item.authType === 'password' ? 'password' : 'key',
        privateKeyPath: item.privateKeyPath === '(pasted key)' ? undefined : item.privateKeyPath,
        defaultPath: item.defaultPath,
        envSetup: item.envSetup,
        group: item.group,
        notes: item.notes,
        jumpServerId: item.jumpServerId,
        deploys: Array.isArray(item.deploys) ? item.deploys : undefined,
        snippets: Array.isArray(item.snippets) ? item.snippets : undefined,
        tunnels: Array.isArray(item.tunnels) ? item.tunnels : undefined,
        backups: Array.isArray(item.backups) ? item.backups.map(({ passwordEnc: _p, ...b }: StoredBackup) => b) : undefined
      }
      have.add(key(rec))
      added.push(rec)
    }
    // Jump servers point at ids from the other machine: map them to ours.
    for (const rec of added) if (rec.jumpServerId) rec.jumpServerId = idMap.get(rec.jumpServerId)
    data.servers.push(...added)
    save(data)
    return { added: added.length, skipped }
  },

  // ---- app settings

  settings(): AppSettings {
    const d = readJson<Partial<AppSettings> & { channelsEnc?: string }>(dataPath('settings.json'), {})
    let channels: AlertChannels = {}
    try {
      if (d.channelsEnc) channels = JSON.parse(decrypt(d.channelsEnc) ?? '{}') as AlertChannels
    } catch {
      /* keychain changed: start over */
    }
    return {
      alerts: { enabled: true, diskPercent: 90, pm2: true, connection: true, certDays: 14, ...(d.alerts ?? {}) },
      globalSnippets: Array.isArray(d.globalSnippets) ? d.globalSnippets : [],
      confirmCloseWithSessions: d.confirmCloseWithSessions ?? true,
      externalEditor: d.externalEditor === 'vscode' ? 'vscode' : 'default',
      restoreSessions: d.restoreSessions ?? true,
      channels,
      sites: Array.isArray(d.sites) ? d.sites : []
    }
  },

  saveSettings(patch: Partial<AppSettings>): AppSettings {
    const next = { ...this.settings(), ...patch }
    // Bot tokens and webhook URLs are secrets: encrypted like passwords.
    const { channels, ...plain } = next
    writeAtomic(dataPath('settings.json'), { ...plain, channelsEnc: encrypt(JSON.stringify(channels ?? {})) })
    return next
  },

  // ---- activity history (append-only JSON lines, trimmed when it grows)

  logActivity(e: Omit<ActivityEntry, 'at'>): void {
    try {
      const f = dataPath('activity.jsonl')
      appendFileSync(f, JSON.stringify({ at: Date.now(), ...e }) + '\n', { mode: 0o600 })
      if (statSync(f).size > 4 * 1024 * 1024) {
        const lines = readFileSync(f, 'utf8').trim().split('\n')
        writeFileSync(f, lines.slice(-10000).join('\n') + '\n', { mode: 0o600 })
      }
    } catch {
      /* history is best effort */
    }
  },

  activity(serverId?: string, limit = 500): ActivityEntry[] {
    let lines: string[]
    try {
      lines = readFileSync(dataPath('activity.jsonl'), 'utf8').trim().split('\n')
    } catch {
      return []
    }
    const out: ActivityEntry[] = []
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try {
        const e = JSON.parse(lines[i]) as ActivityEntry
        if (!serverId || e.serverId === serverId) out.push(e)
      } catch {
        /* skip a torn line */
      }
    }
    return out
  },

  // ---- deploy history per server

  addDeployHistory(serverId: string, e: DeployHistoryEntry): void {
    const f = dataPath('deploy-history.json')
    const all = readJson<Record<string, DeployHistoryEntry[]>>(f, {})
    all[serverId] = [e, ...(all[serverId] ?? [])].slice(0, 100)
    writeAtomic(f, all)
  },

  deployHistory(serverId: string): DeployHistoryEntry[] {
    return readJson<Record<string, DeployHistoryEntry[]>>(dataPath('deploy-history.json'), {})[serverId] ?? []
  },

  // ---- database backups

  /** Replace a server's backup jobs; a password left undefined keeps the stored one. */
  saveBackups(serverId: string, list: BackupProfileInput[]): ServerProfile | undefined {
    const data = load()
    const s = data.servers.find((x) => x.id === serverId)
    if (!s) return undefined
    const old = new Map((s.backups ?? []).map((b) => [b.id, b]))
    s.backups = list.map(({ password, ...b }) => {
      const { hasPassword: _h, ...clean } = b as BackupProfileInput & { hasPassword?: boolean }
      const passwordEnc = password === undefined ? old.get(b.id)?.passwordEnc : password ? encrypt(password) : undefined
      return { ...clean, passwordEnc }
    })
    save(data)
    return toPublic(s)
  },

  backupWithPassword(serverId: string, id: string): (BackupProfile & { password?: string }) | undefined {
    const b = load().servers.find((x) => x.id === serverId)?.backups?.find((x) => x.id === id)
    if (!b) return undefined
    const { passwordEnc, ...rest } = b
    return { ...rest, password: decrypt(passwordEnc) }
  },

  addBackupRun(run: BackupRun): void {
    const f = dataPath('backup-runs.json')
    const all = readJson<BackupRun[]>(f, [])
    writeAtomic(f, [run, ...all].slice(0, 500))
  },

  /** Folder syncs to start again whenever their server connects. */
  savedSyncs(serverId?: string): SavedSync[] {
    const all = readJson<SavedSync[]>(dataPath('syncs.json'), [])
    return serverId ? all.filter((x) => x.serverId === serverId) : all
  },

  rememberSync(s: SavedSync): void {
    const f = dataPath('syncs.json')
    const rest = readJson<SavedSync[]>(f, []).filter((x) => !(x.serverId === s.serverId && x.localDir === s.localDir))
    writeAtomic(f, [...rest, s])
  },

  forgetSync(serverId: string, localDir: string): void {
    const f = dataPath('syncs.json')
    writeAtomic(f, readJson<SavedSync[]>(f, []).filter((x) => !(x.serverId === serverId && x.localDir === localDir)))
  },

  addAlert(a: AlertEntry): void {
    const f = dataPath('alerts.json')
    writeAtomic(f, [a, ...readJson<AlertEntry[]>(f, [])].slice(0, 500))
  },

  alerts(): AlertEntry[] {
    return readJson<AlertEntry[]>(dataPath('alerts.json'), [])
  },

  clearAlerts(): void {
    writeAtomic(dataPath('alerts.json'), [])
  },

  backupRuns(serverId?: string): BackupRun[] {
    const all = readJson<BackupRun[]>(dataPath('backup-runs.json'), [])
    return serverId ? all.filter((r) => r.serverId === serverId) : all
  },

  /** Full record with decrypted secrets, main process only. */
  getWithSecrets(id: string): (StoredProfile & { secret?: string; keyText?: string; sudoSecret?: string }) | undefined {
    const s = load().servers.find((x) => x.id === id)
    if (!s) return undefined
    return { ...s, secret: decrypt(s.secretEnc), keyText: decrypt(s.keyTextEnc), sudoSecret: decrypt(s.sudoSecretEnc) }
  }
}
