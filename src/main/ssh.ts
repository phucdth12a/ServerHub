import { dialog, BrowserWindow, type WebContents } from 'electron'
import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { posix } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper, type Stats } from 'ssh2'
import type { ConflictPolicy, ConnectionTest, ExecResult, FindResult, GrepHit, ServerProfileInput, LogSearchOptions, LogSearchResult, Pm2BatchResult, Pm2Process, RemoteEntry, SessionInfo, SessionState, TransferLogEntry, TransferProgress } from '../shared/types'
import { store } from './store'

/** POSIX single-quote escaping for shell arguments. */
export function q(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Non-interactive SSH sessions often don't load nvm / custom PATH, so `pm2` and `node`
 * aren't found. This prelude tries the usual locations before every command.
 */
const PRELUDE = [
  'export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"',
  '[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1',
  'export PATH="$PATH:/usr/local/bin:/usr/bin:/bin:$HOME/.npm-global/bin:$HOME/.local/bin:$HOME/.yarn/bin:$HOME/.volta/bin:$HOME/.bun/bin:$HOME/.fnm/aliases/default/bin:/usr/sbin:/sbin:/usr/local/sbin"'
].join('\n')

interface Session {
  id: string
  serverId: string
  client: Client
  /** Jump hosts this connection goes through (ProxyJump), outermost first. */
  hops: Client[]
  sftp?: SFTPWrapper
  envSetup: string
  home: string
  owner: WebContents
  channels: Map<string, ClientChannel>
  /** False while the connection is down and being re-established. */
  ready: boolean
  /** Set by disconnect(): stops any reconnect attempt. */
  ended: boolean
  attempt: number
  retryTimer?: ReturnType<typeof setTimeout>
  /** Separate connection for file transfers (see leaseTransfer), while one is open or opening. */
  xfer?: Promise<TransferConn>
  /** A second login failed (one-time codes, login limits…): transfers use the session's own connection. */
  xferUnavailable?: boolean
}

const sessions = new Map<string, Session>()

/**
 * Session lifecycle for other main-process modules (tunnels, alerts):
 * 'state' (SessionState, serverId) and 'ended' (sessionId) after disconnect().
 */
export const sessionEvents = new EventEmitter()

/** Record an action in the per-server history. */
export function logActivity(sessionId: string, action: string, detail?: string, ok?: boolean): void {
  const s = sessions.get(sessionId)
  if (s) store.logActivity({ serverId: s.serverId, action, detail, ok })
}

/** The live ssh2 client of a session (for port forwarding). */
export function clientOf(sessionId: string): Client {
  return get(sessionId).client
}

export function sessionIds(): string[] {
  return [...sessions.keys()]
}

export function isReady(sessionId: string): boolean {
  return !!sessions.get(sessionId)?.ready
}

/** Which saved server a session belongs to. */
export function sessionServerId(sessionId: string): string {
  return get(sessionId).serverId
}

function get(sessionId: string): Session {
  const s = sessions.get(sessionId)
  if (!s) throw new Error('Session is not connected (it may have been closed). Reconnect and try again.')
  if (!s.ready) throw new Error('Connection lost, reconnecting… Try again in a moment.')
  return s
}

function send(s: Session, channel: string, ...args: unknown[]): void {
  if (!s.owner.isDestroyed()) s.owner.send(channel, ...args)
}

function fingerprint(key: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
}

async function confirmHostKey(serverName: string, host: string, fp: string, previous?: string): Promise<boolean> {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const opts: Electron.MessageBoxOptions = previous
    ? {
        type: 'warning',
        title: 'Host key changed',
        message: `WARNING: the host key of "${serverName}" (${host}) has CHANGED.`,
        detail: `Pinned:  ${previous}\nNow:     ${fp}\n\nThis could mean someone is intercepting the connection, or the server was reinstalled. Only continue if you know why it changed.`,
        buttons: ['Cancel', 'Trust new key'],
        defaultId: 0,
        cancelId: 0
      }
    : {
        type: 'question',
        title: 'New host',
        message: `First connection to "${serverName}" (${host}).`,
        detail: `Host key fingerprint:\n${fp}\n\nTrust this server? The fingerprint will be pinned and checked on future connections.`,
        buttons: ['Cancel', 'Trust & connect'],
        defaultId: 1,
        cancelId: 0
      }
  const res = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
  return res.response === 1
}

/** Wait between reconnect attempts; the last value repeats. */
const RETRY_MS = [1000, 2000, 5000, 10000, 20000, 30000]
const MAX_ATTEMPTS = 30 // about a quarter of an hour

export type FullProfile = NonNullable<ReturnType<typeof store.getWithSecrets>>

async function connectConfig(serverId: string): Promise<{ config: ConnectConfig; profile: FullProfile }> {
  const profile = store.getWithSecrets(serverId)
  if (!profile) throw new Error('Server not found')
  const config = await buildConfig(profile, (fp, verify) => {
    if (profile.hostFingerprint === fp) return verify(true)
    confirmHostKey(profile.name, profile.host, fp, profile.hostFingerprint)
      .then((ok) => {
        if (ok) store.setFingerprint(serverId, fp)
        verify(ok)
      })
      .catch(() => verify(false))
  })
  return { config, profile }
}

/** ssh2 options for a profile; checkHost decides about the server's host key fingerprint. */
async function buildConfig(profile: FullProfile, checkHost: (fp: string, verify: (ok: boolean) => void) => void): Promise<ConnectConfig> {
  const config: ConnectConfig = {
    host: profile.host,
    port: profile.port || 22,
    username: profile.username,
    readyTimeout: 20000,
    keepaliveInterval: 15000,
    keepaliveCountMax: 4,
    hostVerifier: (key: Buffer, verify: (ok: boolean) => void) => checkHost(fingerprint(key), verify)
  }
  if (profile.authType === 'password') {
    config.password = profile.secret ?? ''
    config.tryKeyboard = true
  } else {
    if (profile.keyText) config.privateKey = profile.keyText
    else if (profile.privateKeyPath) {
      const p = profile.privateKeyPath.replace(/^~(?=$|[\\/])/, process.env.HOME ?? process.env.USERPROFILE ?? '~')
      config.privateKey = await fsp.readFile(p)
    } else throw new Error(`${profile.name}: no private key configured`)
    if (profile.secret) config.passphrase = profile.secret
  }
  return config
}

/**
 * Open an authenticated client to a saved server, going through its jump server first if it has one
 * (recursively, so chains work). Resolves with the client and the jump clients to close with it.
 */
async function openClient(serverId: string, chain: string[] = []): Promise<{ client: Client; hops: Client[] }> {
  if (chain.includes(serverId) || chain.length > 5) throw new Error('Jump server loop: check the "Connect through" settings')
  const { config, profile } = await connectConfig(serverId)
  return openWithConfig(config, profile, chain, serverId)
}

/** Connect with prepared options (through the profile's jump server, if any). */
async function openWithConfig(config: ConnectConfig, profile: FullProfile, chain: string[], selfId: string): Promise<{ client: Client; hops: Client[] }> {
  let hops: Client[] = []
  if (profile.jumpServerId) {
    let jump: { client: Client; hops: Client[] }
    try {
      jump = await openClient(profile.jumpServerId, [...chain, selfId])
    } catch (e) {
      const m = (e as Error).message
      throw new Error(m.startsWith('Jump server') ? m : `Jump server: ${m}`)
    }
    hops = [...jump.hops, jump.client]
    try {
      config.sock = await new Promise<ClientChannel>((res, rej) =>
        jump.client.forwardOut('127.0.0.1', 0, profile.host, profile.port || 22, (err, ch) => (err ? rej(err) : res(ch)))
      )
    } catch (e) {
      for (const h of hops) h.end()
      throw new Error(`Jump server cannot reach ${profile.host}:${profile.port || 22}: ${(e as Error).message}`)
    }
  }

  const client = new Client()
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      client
        .on('keyboard-interactive', (_name, _instr, _lang, prompts, finish) => {
          finish(prompts.map(() => profile.secret ?? ''))
        })
        .once('ready', () => {
          settled = true
          resolve()
        })
        .once('error', (err) => {
          if (settled) return
          settled = true
          const msg = /All configured authentication methods failed/i.test(err.message)
            ? 'Authentication failed: wrong username, password or key.'
            : /hostVerifier|host denied/i.test(err.message)
              ? 'Host key was not trusted, connection cancelled.'
              : err.message
          // Keep ssh2's code / level so callers (connection test) can tell the causes apart.
          reject(Object.assign(new Error(chain.length ? `${profile.name}: ${msg}` : msg), { code: (err as { code?: string }).code, level: (err as { level?: string }).level }))
        })
      try {
        client.connect(config)
      } catch (e) {
        reject(e instanceof Error && /passphrase|parse|decrypt|integrity/i.test(e.message) ? Object.assign(new Error(`Cannot read private key: ${e.message}`), { level: 'key' }) : e)
      }
    })
  } catch (e) {
    for (const h of hops) h.end()
    throw e
  }
  client.on('error', () => {
    /* surfaced through 'close' */
  })
  // Losing a jump host takes the inner connection down too.
  client.on('close', () => {
    for (const h of hops) h.end()
  })
  return { client, hops }
}

function pushState(s: Session, st: Omit<SessionState, 'sessionId'>): void {
  const state: SessionState = { sessionId: s.id, ...st }
  send(s, 'session:state', state)
  sessionEvents.emit('state', state, s.serverId)
}

/** Wire a fresh client into the session: when it drops unexpectedly, start reconnecting. */
function attach(s: Session, client: Client, hops: Client[]): void {
  s.client = client
  s.hops = hops
  s.sftp = undefined
  s.ready = true
  s.attempt = 0
  client.on('close', () => {
    if (s.client !== client || s.ended || !sessions.has(s.id)) return
    s.ready = false
    s.sftp = undefined
    s.channels.clear() // their own 'close' events already told the renderer
    scheduleReconnect(s)
  })
}

function scheduleReconnect(s: Session, error?: string): void {
  if (s.ended) return
  if (s.attempt >= MAX_ATTEMPTS) {
    sessions.delete(s.id)
    pushState(s, { state: 'closed', error })
    send(s, 'session:closed', s.id)
    return
  }
  const wait = RETRY_MS[Math.min(s.attempt, RETRY_MS.length - 1)]
  s.attempt++
  pushState(s, { state: 'reconnecting', attempt: s.attempt, retryIn: wait, error })
  clearTimeout(s.retryTimer)
  s.retryTimer = setTimeout(() => void tryReconnect(s), wait)
}

async function tryReconnect(s: Session): Promise<void> {
  if (s.ended) return
  try {
    const { client, hops } = await openClient(s.serverId)
    if (s.ended) {
      client.end()
      return
    }
    attach(s, client, hops)
    pushState(s, { state: 'connected' })
  } catch (e) {
    scheduleReconnect(s, (e as Error).message)
  }
}

/** Retry right away (e.g. the user pressed "Reconnect now", or the computer woke from sleep). */
export function reconnectNow(sessionId: string): void {
  const s = sessions.get(sessionId)
  if (!s || s.ready || s.ended) return
  clearTimeout(s.retryTimer)
  void tryReconnect(s)
}

/**
 * After sleep or a network change: sessions still marked ready may sit on a dead TCP connection that
 * keepalive would only notice in about a minute. Probe each one; drop the dead ones so they reconnect now.
 */
export function reconnectAllNow(): void {
  for (const s of sessions.values()) {
    if (!s.ready) {
      reconnectNow(s.id)
      continue
    }
    const client = s.client
    exec(s.id, 'true', { timeoutMs: 8000 }).catch(() => {
      if (s.client === client && s.ready) client.destroy()
    })
  }
}

/**
 * Try a profile (possibly unsaved) without opening a session: connect, log in, run one command, close.
 * Fields left out of `input` (secret, pasted key) fall back to what is stored for input.id.
 */
export async function testConnection(input: ServerProfileInput): Promise<ConnectionTest> {
  const stored = input.id ? store.getWithSecrets(input.id) : undefined
  const sameHost = stored && stored.host === input.host && Number(stored.port) === Number(input.port)
  const profile: FullProfile = {
    ...(stored ?? {}),
    ...input,
    id: input.id ?? 'unsaved',
    port: Number(input.port) || 22,
    secret: input.secret !== undefined ? input.secret : stored?.secret,
    keyText: input.privateKeyText !== undefined ? input.privateKeyText || undefined : input.privateKeyPath ? undefined : stored?.keyText,
    hostFingerprint: sameHost ? stored?.hostFingerprint : undefined
  }
  if (profile.keyText) profile.privateKeyPath = undefined
  let seen: string | undefined
  const t0 = Date.now()
  let opened: { client: Client; hops: Client[] } | undefined
  try {
    const config = await buildConfig(profile, (fp, verify) => {
      seen = fp
      if (profile.hostFingerprint === fp) return verify(true)
      // Same question as a real connection: the password is only sent to a host the user trusts.
      confirmHostKey(profile.name || profile.host, profile.host, fp, profile.hostFingerprint)
        .then((ok) => {
          // A saved server keeps the trusted key; a new one gets it when the form is saved.
          if (ok && input.id && sameHost) store.setFingerprint(input.id, fp)
          verify(ok)
        })
        .catch(() => verify(false))
    }).catch((e: Error) => {
      throw Object.assign(new Error(e.message), { level: /ENOENT|no such file/i.test(e.message) ? 'keyfile' : 'key' })
    })
    opened = await openWithConfig(config, profile, [], profile.id)
    const ms = Date.now() - t0
    const out = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The server did not answer a command within 10 s')), 10000)
      opened!.client.exec('id -un; uname -sr; (id -u | grep -qx 0 && echo ROOT) || (sudo -n true 2>/dev/null && echo SUDO_OK) || true', (err, ch) => {
        if (err) return (clearTimeout(timer), reject(err))
        let buf = ''
        ch.on('data', (d: Buffer) => (buf += d.toString()))
        ch.stderr.on('data', () => undefined)
        ch.on('close', () => (clearTimeout(timer), resolve(buf)))
      })
    })
    const [user, system, flag] = out.split('\n').map((x) => x.trim())
    return {
      ok: true,
      ms,
      user,
      system,
      sudo: flag === 'ROOT' ? 'root' : flag === 'SUDO_OK' ? 'sudo' : 'none',
      fingerprint: seen,
      newFingerprint: !!seen && seen !== profile.hostFingerprint
    }
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, reason: explainConnectError(e), detail: (e as Error).message, fingerprint: seen }
  } finally {
    if (opened) {
      opened.client.end()
      for (const h of opened.hops) h.end()
    }
  }
}

/** Run one command over a short-lived connection to a saved server (no session needed). */
export async function execOnce(serverId: string, command: string, timeoutMs = 30000): Promise<ExecResult> {
  const { client, hops } = await openClient(serverId)
  try {
    return await new Promise<ExecResult>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Command timed out')), timeoutMs)
      client.exec(command, (err, ch) => {
        if (err) return (clearTimeout(timer), reject(err))
        let stdout = ''
        let stderr = ''
        ch.on('data', (d: Buffer) => (stdout += d.toString()))
        ch.stderr.on('data', (d: Buffer) => (stderr += d.toString()))
        ch.on('close', (code: number | null) => (clearTimeout(timer), resolve({ stdout, stderr, code })))
      })
    })
  } finally {
    client.end()
    for (const h of hops) h.end()
  }
}

/** Sort a connection error into a cause the UI can explain. */
function explainConnectError(e: unknown): ConnectionTest['reason'] {
  const err = e as Error & { code?: string; level?: string }
  const m = err.message ?? ''
  if (/^Jump server/.test(m)) return 'jump'
  if (err.level === 'keyfile') return 'keyfile'
  if (/passphrase|bad decrypt|integrity check/i.test(m)) return 'passphrase'
  if (err.level === 'key' || /Cannot read private key|Cannot parse privateKey/i.test(m)) return 'key'
  if (/host key was not trusted/i.test(m)) return 'hostkey'
  if (err.level === 'client-authentication' || /authentication failed/i.test(m)) return 'auth'
  if (err.code === 'ECONNREFUSED') return 'refused'
  if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return 'dns'
  if (err.code === 'EHOSTUNREACH' || err.code === 'ENETUNREACH' || err.code === 'EHOSTDOWN') return 'unreachable'
  if (err.level === 'client-timeout' || err.code === 'ETIMEDOUT' || /timed out/i.test(m)) return 'timeout'
  if (err.code === 'ECONNRESET' || /handshake|kex|no matching/i.test(m)) return 'handshake'
  return 'other'
}

export async function connect(serverId: string, owner: WebContents): Promise<SessionInfo> {
  const { client, hops } = await openClient(serverId)
  const profile = store.getWithSecrets(serverId)!
  const session: Session = {
    id: randomUUID(),
    serverId,
    client,
    hops,
    envSetup: profile.envSetup ?? '',
    home: '/',
    owner,
    channels: new Map(),
    ready: true,
    ended: false,
    attempt: 0
  }
  sessions.set(session.id, session)
  attach(session, client, hops)
  pushState(session, { state: 'connected' })

  try {
    session.home = await realpath(session, '.')
  } catch {
    session.home = '/'
  }
  return { sessionId: session.id, serverId, home: session.home }
}

export function disconnect(sessionId: string): void {
  const s = sessions.get(sessionId)
  if (!s) return
  s.ended = true
  clearTimeout(s.retryTimer)
  sessions.delete(sessionId)
  s.xfer?.then(closeTransferConn, () => undefined)
  s.xfer = undefined
  for (const ch of s.channels.values()) ch.close()
  s.client.end()
  for (const h of s.hops) h.end()
  sessionEvents.emit('ended', sessionId)
}

export function disconnectAllFor(owner: WebContents): void {
  for (const s of [...sessions.values()]) if (s.owner === owner) disconnect(s.id)
}

// ---------------------------------------------------------------- exec

function wrap(s: Session, command: string, cwd?: string): string {
  const parts = [PRELUDE]
  if (s.envSetup.trim()) parts.push(s.envSetup)
  if (cwd) parts.push(`cd ${q(cwd)} || exit 1`)
  parts.push(command)
  return `bash -lc ${q(parts.join('\n'))}`
}

export function exec(sessionId: string, command: string, opts: { cwd?: string; timeoutMs?: number; input?: string } = {}): Promise<ExecResult> {
  const s = get(sessionId)
  return new Promise((resolve, reject) => {
    // The timer starts before the channel opens: on a dead connection the open itself never answers.
    let channel: ClientChannel | undefined
    const timer = setTimeout(() => {
      channel?.close()
      reject(new Error(`Command timed out after ${(opts.timeoutMs ?? 60000) / 1000}s`))
    }, opts.timeoutMs ?? 60000)
    s.client.exec(wrap(s, command, opts.cwd), (err, ch) => {
      if (err) {
        clearTimeout(timer)
        return reject(err)
      }
      channel = ch
      const out: Buffer[] = []
      const errOut: Buffer[] = []
      let code: number | null = null
      ch.on('data', (d: Buffer) => out.push(d))
      ch.stderr.on('data', (d: Buffer) => errOut.push(d))
      ch.on('exit', (c: number | null) => (code = c))
      if (opts.input !== undefined) ch.end(opts.input)
      ch.on('close', () => {
        clearTimeout(timer)
        resolve({
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(errOut).toString('utf8'),
          code
        })
      })
    })
  })
}

/** Run a long-lived command (e.g. `tail -F`), forwarding output as `stream:data` events. */
export function startStream(sessionId: string, command: string): Promise<string> {
  const s = get(sessionId)
  const streamId = randomUUID()
  return new Promise((resolve, reject) => {
    // A pty makes the remote process receive SIGHUP when we close the channel.
    s.client.exec(wrap(s, command), { pty: { term: 'dumb', cols: 500, rows: 50 } }, (err, ch) => {
      if (err) return reject(err)
      s.channels.set(streamId, ch)
      const dec = new StringDecoder('utf8')
      ch.on('data', (d: Buffer) => send(s, 'stream:data', streamId, dec.write(d).replace(/\r\n/g, '\n')))
      ch.stderr.on('data', (d: Buffer) => send(s, 'stream:data', streamId, d.toString('utf8')))
      ch.on('close', () => {
        s.channels.delete(streamId)
        send(s, 'stream:closed', streamId)
      })
      resolve(streamId)
    })
  })
}

export function stopChannel(sessionId: string, channelId: string): void {
  const s = sessions.get(sessionId)
  const ch = s?.channels.get(channelId)
  if (!s || !ch) return
  try {
    ch.signal('INT')
  } catch {
    /* not supported by every server */
  }
  ch.close()
  s.channels.delete(channelId)
}

// ---------------------------------------------------------------- interactive shell

export function openShell(sessionId: string, cols: number, rows: number, cwd?: string): Promise<string> {
  const s = get(sessionId)
  const shellId = randomUUID()
  return new Promise((resolve, reject) => {
    s.client.shell({ term: 'xterm-256color', cols, rows }, (err, ch) => {
      if (err) return reject(err)
      s.channels.set(shellId, ch)
      const dec = new StringDecoder('utf8')
      ch.on('data', (d: Buffer) => send(s, 'shell:data', shellId, dec.write(d)))
      ch.stderr.on('data', (d: Buffer) => send(s, 'shell:data', shellId, d.toString('utf8')))
      ch.on('close', () => {
        s.channels.delete(shellId)
        send(s, 'shell:closed', shellId)
      })
      if (cwd) ch.write(`cd ${q(cwd)}\n`)
      resolve(shellId)
    })
  })
}

export function shellWrite(sessionId: string, shellId: string, data: string): void {
  sessions.get(sessionId)?.channels.get(shellId)?.write(data)
}

export function shellResize(sessionId: string, shellId: string, cols: number, rows: number): void {
  sessions.get(sessionId)?.channels.get(shellId)?.setWindow(rows, cols, 0, 0)
}

// ---------------------------------------------------------------- SFTP

/**
 * Requests waiting on each SFTP channel. When the connection dies ssh2 never calls their callbacks,
 * which left transfers frozen forever; failing them on close lets the transfer report the error.
 */
const pendingCalls = new WeakMap<SFTPWrapper, Set<(e: Error) => void>>()

/** Run one SFTP request, failing it if the channel closes before the server answers. */
function call<T = void>(w: SFTPWrapper, fn: (cb: (e?: Error | null, r?: T) => void) => void): Promise<T> {
  return new Promise<T>((res, rej) => {
    const waiting = pendingCalls.get(w)
    if (!waiting) return rej(new Error('Connection lost'))
    waiting.add(rej)
    fn((e, r) => {
      waiting.delete(rej)
      if (e) rej(e)
      else res(r as T)
    })
  })
}

/** Open an SFTP channel whose pending requests fail when it closes (see call). */
function openSftp(client: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    client.sftp((err, w) => {
      if (err) return reject(err)
      pendingCalls.set(w, new Set())
      w.on('close', () => {
        const waiting = pendingCalls.get(w)
        pendingCalls.delete(w)
        for (const fail of waiting ?? []) fail(new Error('Connection lost'))
      })
      resolve(w)
    })
  })
}

/** The session's SFTP channel, for browsing and small reads / writes. */
function sftp(s: Session): Promise<SFTPWrapper> {
  if (s.sftp) return Promise.resolve(s.sftp)
  return openSftp(s.client).then((w) => {
    s.sftp = w
    // Only forget it if it is still the current one: a newer channel may have replaced it.
    w.on('close', () => {
      if (s.sftp === w) s.sftp = undefined
    })
    return w
  })
}

interface TransferConn {
  client: Client
  sftp: SFTPWrapper
  /** Transfers using it now. */
  users: number
  /** Closes it once no transfer has used it for XFER_IDLE_MS. */
  idle?: ReturnType<typeof setTimeout>
  closing: boolean
}

/** How long an unused transfer connection stays open, so back-to-back transfers skip the login. */
const XFER_IDLE_MS = 30_000

function closeTransferConn(c: TransferConn): void {
  c.closing = true
  clearTimeout(c.idle)
  c.client.end() // its jump hosts close with it (openWithConfig)
}

/**
 * Bulk transfers run on a connection of their own, opened when needed and closed soon after.
 * Uploads on a session's connection that had sat idle for a long time got very slow. Likely causes live
 * in the TCP connection itself, not in this code: after idling it restarts from a small congestion
 * window, and a router / firewall that forgot it while it was quiet can lose its window scaling and cap
 * it near 64 KB per round trip. A fresh connection avoids all of that, and keeps the terminal and file
 * list responsive while a big transfer runs.
 * Resolves undefined when a second login is not possible; the caller then uses the session's channel.
 */
async function leaseTransfer(s: Session): Promise<TransferConn | undefined> {
  for (let tries = 0; tries < 2 && !s.xferUnavailable && !s.ended; tries++) {
    if (!s.xfer) {
      const p: Promise<TransferConn> = openClient(s.serverId).then(async ({ client }) => {
        let w: SFTPWrapper
        try {
          w = await openSftp(client)
        } catch (e) {
          client.end()
          throw e
        }
        const c: TransferConn = { client, sftp: w, users: 0, closing: false }
        client.on('close', () => {
          c.closing = true
          clearTimeout(c.idle)
          if (s.xfer === p) s.xfer = undefined
        })
        return c
      })
      s.xfer = p
      p.catch(() => {
        if (s.xfer === p) s.xfer = undefined
        s.xferUnavailable = true
      })
    }
    const p = s.xfer
    let c: TransferConn
    try {
      c = await p
    } catch {
      return undefined
    }
    if (s.ended) {
      closeTransferConn(c)
      return undefined
    }
    // Closed (or closing) while we waited: open another.
    if (c.closing || !pendingCalls.has(c.sftp)) {
      if (s.xfer === p) s.xfer = undefined
      continue
    }
    clearTimeout(c.idle)
    c.users++
    return c
  }
  return undefined
}

function releaseTransfer(s: Session, c: TransferConn): void {
  if (--c.users > 0) return
  clearTimeout(c.idle)
  c.idle = setTimeout(() => {
    if (c.users) return
    closeTransferConn(c)
  }, XFER_IDLE_MS)
}

/** Run a bulk transfer on the transfer connection, or on the session's own when there is none. */
async function withTransferSftp<T>(s: Session, job: (w: SFTPWrapper) => Promise<T>): Promise<T> {
  const c = await leaseTransfer(s)
  if (!c) return job(await sftp(get(s.id)))
  try {
    return await job(c.sftp)
  } finally {
    releaseTransfer(s, c)
  }
}

function realpath(s: Session, p: string): Promise<string> {
  return sftp(s).then((w) => new Promise((res, rej) => w.realpath(p, (e, r) => (e ? rej(e) : res(r)))))
}

function stat(w: SFTPWrapper, p: string): Promise<Stats> {
  return call<Stats>(w, (cb) => w.stat(p, cb))
}

function typeOf(mode: number): RemoteEntry['type'] {
  const t = mode & 0o170000
  if (t === 0o040000) return 'dir'
  if (t === 0o100000) return 'file'
  if (t === 0o120000) return 'link'
  return 'other'
}

function permString(mode: number): string {
  const t = typeOf(mode)
  const chars = 'rwxrwxrwx'
  let out = t === 'dir' ? 'd' : t === 'link' ? 'l' : '-'
  for (let i = 0; i < 9; i++) out += mode & (1 << (8 - i)) ? chars[i] : '-'
  return out
}

export async function list(sessionId: string, dir: string): Promise<{ path: string; entries: RemoteEntry[] }> {
  const s = get(sessionId)
  const w = await sftp(s)
  const abs = await realpath(s, dir || s.home)
  const items = await new Promise<{ filename: string; attrs: Stats }[]>((res, rej) =>
    w.readdir(abs, (e, list) => (e ? rej(new Error(`${abs}: ${e.message}`)) : res(list)))
  )
  const entries: RemoteEntry[] = await Promise.all(
    items.map(async (it) => {
      const p = posix.join(abs, it.filename)
      let type = typeOf(it.attrs.mode)
      if (type === 'link') {
        // Follow symlinks so linked folders (e.g. `current -> releases/x`) are browsable.
        try {
          if (typeOf((await stat(w, p)).mode) === 'dir') type = 'dir'
        } catch {
          /* dangling link */
        }
      }
      return {
        name: it.filename,
        path: p,
        type,
        size: it.attrs.size,
        mtime: it.attrs.mtime * 1000,
        mode: it.attrs.mode,
        permissions: permString(it.attrs.mode)
      }
    })
  )
  entries.sort((a, b) => (a.type === 'dir') !== (b.type === 'dir') ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name))
  return { path: abs, entries }
}

export async function readFile(sessionId: string, path: string, maxBytes = 5 * 1024 * 1024): Promise<string> {
  const w = await sftp(get(sessionId))
  const st = await stat(w, path)
  if (st.size > maxBytes) {
    throw new Error(`File is ${(st.size / 1024 / 1024).toFixed(1)} MB, too large to open in the editor. Download it or use the Logs tab instead.`)
  }
  return new Promise((res, rej) => w.readFile(path, (e, buf) => (e ? rej(e) : res(buf.toString('utf8')))))
}

/** A small binary file (an image to preview) as base64. */
export async function readBase64(sessionId: string, path: string, maxBytes = 15 * 1024 * 1024): Promise<string> {
  const w = await sftp(get(sessionId))
  const st = await stat(w, path)
  if (st.size > maxBytes) throw new Error(`File is ${(st.size / 1024 / 1024).toFixed(1)} MB, too large to preview. Download it instead.`)
  return new Promise((res, rej) => w.readFile(path, (e, buf) => (e ? rej(e) : res(buf.toString('base64')))))
}

/** Is this name skipped by an ignore list? Entries are names ("node_modules") or "*.ext" patterns. */
export function ignored(name: string, ignore: string[]): boolean {
  return ignore.some((p) => (p.startsWith('*.') ? name.endsWith(p.slice(1)) : name === p))
}

export async function writeFile(sessionId: string, path: string, content: string, mode?: number): Promise<void> {
  const w = await sftp(get(sessionId))
  await new Promise<void>((res, rej) => w.writeFile(path, content, mode === undefined ? {} : { mode }, (e) => (e ? rej(e) : res())))
}

export async function mkdir(sessionId: string, path: string): Promise<void> {
  const w = await sftp(get(sessionId))
  await new Promise<void>((res, rej) => w.mkdir(path, (e) => (e ? rej(e) : res())))
}

export async function rename(sessionId: string, from: string, to: string): Promise<void> {
  const w = await sftp(get(sessionId))
  await new Promise<void>((res, rej) => w.rename(from, to, (e) => (e ? rej(e) : res())))
}

export async function remove(sessionId: string, path: string): Promise<void> {
  const norm = posix.normalize(path)
  if (norm === '/' || norm === '' || norm === '.') throw new Error('Refusing to delete this path')
  const r = await exec(sessionId, `rm -rf -- ${q(norm)}`)
  if (r.code !== 0) throw new Error(r.stderr || `rm exited with ${r.code}`)
}

/** Change permissions. Recursive goes through `chmod -R` (one command instead of a request per file). */
export async function chmod(sessionId: string, paths: string[], mode: number, recursive: boolean): Promise<void> {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) throw new Error('Invalid mode')
  const oct = mode.toString(8)
  if (recursive) {
    const r = await exec(sessionId, `chmod -R -- ${oct} ${paths.map(q).join(' ')}`)
    logActivity(sessionId, 'chmod -R', `${oct} ${paths.join(', ')}`, r.code === 0)
    if (r.code !== 0) throw new Error(r.stderr.trim() || `chmod exited with ${r.code}`)
    return
  }
  const w = await sftp(get(sessionId))
  for (const p of paths) await call(w, (cb) => w.chmod(p, mode, cb)).catch((e: Error) => {
    throw new Error(`${p}: ${e.message}`)
  })
  logActivity(sessionId, 'chmod', `${oct} ${paths.join(', ')}`, true)
}

/** Change owner and/or group (`user`, `user:group` or `:group`). Usually needs root. */
export async function chown(sessionId: string, paths: string[], owner: string, recursive: boolean, asRoot: (script: string) => Promise<ExecResult>): Promise<void> {
  if (!/^[A-Za-z0-9_.-]*(:[A-Za-z0-9_.-]*)?$/.test(owner) || !owner.replace(':', '')) throw new Error('Owner must look like user, user:group or :group')
  const r = await asRoot(`chown ${recursive ? '-R ' : ''}-- ${q(owner)} ${paths.map(q).join(' ')} 2>&1`)
  logActivity(sessionId, 'chown', `${owner} ${paths.join(', ')}`, r.code === 0)
  if (r.code !== 0) throw new Error((r.stdout + r.stderr).trim() || `chown exited with ${r.code}`)
}

/** Pack items of one folder into an archive in that folder. Returns the archive path. */
export async function archive(sessionId: string, dir: string, names: string[], archiveName: string, format: 'tar.gz' | 'zip'): Promise<string> {
  if (!names.length) throw new Error('Nothing selected')
  if (!archiveName || archiveName.includes('/')) throw new Error('Invalid archive name')
  const target = posix.join(dir, archiveName)
  // ./name keeps names that start with - from being read as options (zip has no --).
  const list = names.map((n) => q(`./${n}`)).join(' ')
  const cmd =
    format === 'zip'
      ? `command -v zip >/dev/null 2>&1 || { echo "zip is not installed on the server; use .tar.gz" >&2; exit 3; }; zip -qr -y ${q(target)} ${list}`
      : `tar -czf ${q(target)} ${list}`
  const r = await exec(sessionId, cmd, { cwd: dir, timeoutMs: 3600000 })
  logActivity(sessionId, 'compress', target, r.code === 0)
  if (r.code !== 0) throw new Error(r.stderr.trim() || `exit code ${r.code}`)
  return target
}

/** Extract an archive into a folder (created if needed). Supports tar(.gz/.bz2/.xz), .tgz, .zip, .gz. */
export async function extract(sessionId: string, file: string, destDir: string): Promise<void> {
  const name = posix.basename(file).toLowerCase()
  let cmd: string
  if (/\.(tar(\.(gz|bz2|xz|zst))?|tgz|tbz2?|txz)$/.test(name)) cmd = `tar -xf ${q(file)} -C ${q(destDir)}`
  else if (name.endsWith('.zip'))
    cmd = `command -v unzip >/dev/null 2>&1 || { echo "unzip is not installed on the server" >&2; exit 3; }; unzip -o -q ${q(file)} -d ${q(destDir)}`
  else if (name.endsWith('.gz')) cmd = `gunzip -c ${q(file)} > ${q(posix.join(destDir, posix.basename(file).replace(/\.gz$/i, '')))}`
  else throw new Error('Unsupported archive type (tar, tar.gz, tgz, zip, gz)')
  const r = await exec(sessionId, `mkdir -p -- ${q(destDir)} && ${cmd}`, { timeoutMs: 3600000 })
  logActivity(sessionId, 'extract', `${file} → ${destDir}`, r.code === 0)
  if (r.code !== 0) throw new Error(r.stderr.trim() || `exit code ${r.code}`)
}

/** Find files and folders by name (case-insensitive, `*` wildcards) under a folder. */
export async function findFiles(sessionId: string, dir: string, pattern: string, limit = 500): Promise<{ results: FindResult[]; truncated: boolean }> {
  const p = pattern.trim()
  if (!p) throw new Error('Enter part of a file name')
  const glob = /[*?[]/.test(p) ? p : `*${p}*`
  const max = Math.max(1, Math.min(5000, limit))
  // Skip the usual huge folders; -xdev keeps it on one filesystem (no /proc, network mounts…).
  const base = `find ${q(dir)} -xdev \\( -name node_modules -o -name .git -o -name .cache \\) -prune -o -iname ${q(glob)}`
  // GNU find prints type and size itself; busybox / BSD find have no -printf, so ask the shell instead.
  const script = [
    "if find / -maxdepth 0 -printf '' >/dev/null 2>&1; then",
    `  ${base} -printf '%y\\t%s\\t%p\\n' 2>/dev/null`,
    'else',
    `  ${base} -print 2>/dev/null | while IFS= read -r p; do`,
    '    if [ -L "$p" ]; then printf \'l\\t0\\t%s\\n\' "$p"',
    '    elif [ -d "$p" ]; then printf \'d\\t0\\t%s\\n\' "$p"',
    '    else printf \'f\\t%s\\t%s\\n\' "$(wc -c < "$p" 2>/dev/null | tr -d \' \')" "$p"; fi',
    '  done',
    `fi | head -n ${max + 1}`
  ].join('\n')
  const r = await exec(sessionId, script, { timeoutMs: 120000 })
  const lines = r.stdout.split('\n').filter(Boolean)
  const results: FindResult[] = lines.slice(0, max).map((l) => {
    const [y, size, ...rest] = l.split('\t')
    return { type: y === 'd' ? 'dir' : y === 'f' ? 'file' : y === 'l' ? 'link' : 'other', size: Number(size) || 0, path: rest.join('\t') }
  })
  return { results, truncated: lines.length > max }
}

/** Lines containing text in the files under dir (grep -r), skipping binaries and the usual huge folders. */
export async function grepFiles(
  sessionId: string,
  dir: string,
  text: string,
  opts: { regex?: boolean; caseSensitive?: boolean; include?: string } = {},
  limit = 500
): Promise<{ results: GrepHit[]; truncated: boolean }> {
  if (!text) throw new Error('Enter the text to look for')
  const max = Math.max(1, Math.min(5000, limit))
  const flags = ['-rnI', opts.regex ? '-E' : '-F', opts.caseSensitive ? '' : '-i'].filter(Boolean).join(' ')
  const skip = ['node_modules', '.git', '.cache', 'vendor', 'dist', '.next'].map((d) => `--exclude-dir=${d}`).join(' ')
  const include = (opts.include ?? '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((g) => `--include=${q(g)}`)
    .join(' ')
  // At most 20 hits per file so one huge file does not fill the list; long lines are cut.
  const script = `grep ${flags} -m 20 ${skip} ${include} -e ${q(text)} -- ${q(dir)} 2>/dev/null | head -n ${max + 1} | cut -c1-600; exit 0`
  const r = await exec(sessionId, script, { timeoutMs: 180000 })
  const lines = r.stdout.split('\n').filter(Boolean)
  const results: GrepHit[] = []
  for (const l of lines.slice(0, max)) {
    const m = /^(.+?):(\d+):(.*)$/.exec(l)
    if (m) results.push({ path: m[1], line: Number(m[2]), text: m[3].slice(0, 400) })
  }
  return { results, truncated: lines.length > max }
}

/** Size of each folder (and file) directly inside dir, in bytes. */
export async function dirSizes(sessionId: string, dir: string): Promise<Record<string, number>> {
  const r = await exec(sessionId, `cd ${q(dir)} && du -sk -- * .[!.]* ..?* 2>/dev/null; true`, { timeoutMs: 300000 })
  const out: Record<string, number> = {}
  for (const l of r.stdout.split('\n')) {
    const m = /^(\d+)\t(.+)$/.exec(l)
    if (m) out[posix.join(dir, m[2])] = Number(m[1]) * 1024
  }
  return out
}

// ---------------------------------------------------------------- transfers

async function walkLocal(root: string, ignore: string[] = []): Promise<{ abs: string; rel: string; dir: boolean }[]> {
  const st = await fsp.stat(root)
  if (!st.isDirectory()) return [{ abs: root, rel: basename(root), dir: false }]
  const out: { abs: string; rel: string; dir: boolean }[] = [{ abs: root, rel: basename(root), dir: true }]
  const walk = async (abs: string, rel: string): Promise<void> => {
    for (const ent of await fsp.readdir(abs, { withFileTypes: true })) {
      if (ent.name === '.DS_Store' || ignored(ent.name, ignore)) continue
      const a = join(abs, ent.name)
      const r = `${rel}/${ent.name}`
      if (ent.isDirectory()) {
        out.push({ abs: a, rel: r, dir: true })
        await walk(a, r)
      } else if (ent.isFile()) out.push({ abs: a, rel: r, dir: false })
    }
  }
  await walk(root, basename(root))
  return out
}

/**
 * Files transferred at the same time, in two lanes: a few workers take the biggest files and keep the
 * link busy, while many take the small ones, which are bound by round trips (open, write, close) rather
 * than bandwidth. With one lane sorted largest-first, the small files all trailed at the end and the
 * speed collapsed there.
 */
const BIG_LANE = 4
const SMALL_LANE = 28
const SMALL_FILE = 1024 * 1024
const CHUNK = 32 * 1024
/**
 * Upload bytes in flight per transfer: well above bandwidth × round trip on a typical link, yet small
 * enough that a directory listing or a cancel doesn't queue behind megabytes of buffered writes.
 */
const MAX_INFLIGHT = 4 * 1024 * 1024

const transferTokens = new Map<string, { cancelled: boolean; sessionId?: string }>()

export function cancelTransfer(transferId: string): void {
  const t = transferTokens.get(transferId)
  if (t) t.cancelled = true
}

/** Caps the bytes in flight across all the files of one transfer. */
class Budget {
  private used = 0
  private waiting: (() => void)[] = []
  constructor(private readonly max: number) {}
  async take(n: number): Promise<void> {
    while (this.used > 0 && this.used + n > this.max) await new Promise<void>((r) => this.waiting.push(r))
    this.used += n
  }
  give(n: number): void {
    this.used -= n
    const w = this.waiting
    this.waiting = []
    for (const r of w) r()
  }
}

/**
 * Upload one file with pipelined writes. Replaces ssh2's fastPut, which spins forever writing zero bytes
 * when the local file shrinks mid-upload (a log or build output being rewritten), never finishes when the
 * connection drops, and keeps going after a cancel.
 */
async function putFile(
  w: SFTPWrapper,
  localPath: string,
  remotePath: string,
  budget: Budget,
  step: (transferred: number) => void,
  token: { cancelled: boolean }
): Promise<void> {
  const fh = await fsp.open(localPath, 'r')
  try {
    const size = (await fh.stat()).size
    const handle = await call<Buffer>(w, (cb) => w.open(remotePath, 'w', cb))
    const writes = new Set<Promise<void>>()
    let failed: Error | undefined
    let acked = 0
    let ok = false
    try {
      for (let pos = 0; pos < size && !failed; pos += CHUNK) {
        if (token.cancelled) throw new Error('Cancelled')
        const len = Math.min(CHUNK, size - pos)
        await budget.take(len)
        const buf = Buffer.allocUnsafe(len)
        let got: number
        try {
          got = (await fh.read(buf, 0, len, pos)).bytesRead
        } catch (e) {
          budget.give(len)
          throw e
        }
        if (got < len) {
          budget.give(len)
          throw new Error('file changed while uploading (it got smaller)')
        }
        const at = pos
        const p: Promise<void> = call(w, (cb) => w.write(handle, buf, 0, len, at, cb))
          .then(
            () => step((acked += len)),
            (e: Error) => void (failed ??= e)
          )
          .finally(() => {
            budget.give(len)
            writes.delete(p)
          })
        writes.add(p)
      }
      await Promise.all(writes)
      if (failed) throw failed
      ok = true
    } finally {
      await Promise.all(writes) // never rejects: failures land in `failed`
      const closed = call(w, (cb) => w.close(handle, cb))
      if (ok) await closed
      else await closed.catch(() => undefined)
    }
  } finally {
    await fh.close()
  }
}

/**
 * Download one file with pipelined reads. Replaces ssh2's fastGet for the same reasons as putFile:
 * it hangs forever when the connection drops and keeps going after a cancel.
 */
async function getFile(
  w: SFTPWrapper,
  remotePath: string,
  localPath: string,
  budget: Budget,
  step: (transferred: number) => void,
  token: { cancelled: boolean }
): Promise<void> {
  const handle = await call<Buffer>(w, (cb) => w.open(remotePath, 'r', cb))
  try {
    const size = (await call<Stats>(w, (cb) => w.fstat(handle, cb))).size
    const fh = await fsp.open(localPath, 'w')
    try {
      const reads = new Set<Promise<void>>()
      let failed: Error | undefined
      let got = 0
      /** Fill buf from the remote file at `at`. The server may return less than asked; 0 means EOF. */
      const readFull = async (buf: Buffer, at: number): Promise<void> => {
        for (let off = 0; off < buf.length; ) {
          const n = await call<number>(w, (cb) => w.read(handle, buf, off, buf.length - off, at + off, (e, nb) => cb(e, nb)))
          if (!n) throw new Error('file changed while downloading (it got smaller)')
          off += n
        }
      }
      try {
        for (let pos = 0; pos < size && !failed; pos += CHUNK) {
          if (token.cancelled) throw new Error('Cancelled')
          const len = Math.min(CHUNK, size - pos)
          await budget.take(len)
          const buf = Buffer.allocUnsafe(len)
          const at = pos
          const p: Promise<void> = readFull(buf, at)
            .then(() => fh.write(buf, 0, len, at))
            .then(
              () => step((got += len)),
              (e: Error) => void (failed ??= e)
            )
            .finally(() => {
              budget.give(len)
              reads.delete(p)
            })
          reads.add(p)
        }
        await Promise.all(reads)
        if (failed) throw failed
      } finally {
        await Promise.all(reads) // never rejects: failures land in `failed`
      }
    } finally {
      await fh.close()
    }
  } finally {
    // Closing a read handle can't lose data: ignore its errors.
    await call(w, (cb) => w.close(handle, cb)).catch(() => undefined)
  }
}

/** Run `job` over the items in the two lanes described at BIG_LANE. */
async function lanes<T extends { size: number }>(items: T[], job: (item: T) => Promise<void>, stopped: () => boolean): Promise<void> {
  const queue = [...items].sort((a, b) => b.size - a.size)
  const big = (): T | undefined => queue.shift()
  const small = (): T | undefined => (queue.length && queue[queue.length - 1].size <= SMALL_FILE ? queue.pop() : undefined)
  const worker = async (take: () => T | undefined): Promise<void> => {
    for (let it = take(); it && !stopped(); it = take()) await job(it)
  }
  await Promise.all([
    ...Array.from({ length: BIG_LANE }, () => worker(big)),
    ...Array.from({ length: SMALL_LANE }, () => worker(small))
  ])
}

interface PoolFile {
  rel: string
  size: number
  /**
   * Resolves 'skipped' when the file was left alone (it already exists on the other side).
   * Takes the channel rather than keeping one: a retry runs later, on another connection.
   */
  run: (w: SFTPWrapper, step: (transferred: number) => void) => Promise<void | 'skipped'>
}

/**
 * Run file transfers in lanes, reporting progress and a per-file log.
 * A failed file is retried once; the rest keep going.
 */
/** Files that failed in a finished transfer, kept so "Retry failed" can send just those again. */
const failedFiles = new Map<string, { sessionId: string; files: PoolFile[] }>()

/** Start a new transfer with only the files that failed in transferId. Returns the new id. */
export function retryFailed(transferId: string): string {
  const f = failedFiles.get(transferId)
  if (!f || !f.files.length) throw new Error('Nothing to retry')
  const s = get(f.sessionId)
  failedFiles.delete(transferId)
  const id = randomUUID()
  const token = { cancelled: false, sessionId: f.sessionId }
  transferTokens.set(id, token)
  withTransferSftp(s, (w) => runPool(s, w, id, f.files, token))
    .catch((e) => failTransfer(s, id, e))
    .finally(() => transferTokens.delete(id))
  return id
}

/** Transfers running now (of one session, or all), for the close warnings. */
export function activeTransfers(sessionId?: string): number {
  let n = 0
  for (const t of transferTokens.values()) if (!sessionId || t.sessionId === sessionId) n++
  return n
}

async function runPool(s: Session, w: SFTPWrapper, transferId: string, files: PoolFile[], token: { cancelled: boolean }): Promise<void> {
  // Shrinks as files are skipped, so progress and speed count only what is really sent.
  let total = files.reduce((a, f) => a + f.size, 0)
  const inflight = new Map<string, number>()
  let doneBytes = 0
  let filesDone = 0
  let failed = 0
  let skipped = 0
  const failedList: PoolFile[] = []
  let current = ''
  let log: TransferLogEntry[] = []
  let last = 0
  let trailing: ReturnType<typeof setTimeout> | undefined
  const emit = (final?: Partial<TransferProgress>): void => {
    const now = Date.now()
    if (!final && now - last < 150) {
      // Throttled, but still send the latest state soon, or the UI shows stale numbers until the next event.
      trailing ??= setTimeout(() => {
        trailing = undefined
        emit()
      }, 150 - (now - last))
      return
    }
    clearTimeout(trailing)
    trailing = undefined
    last = now
    let cur = doneBytes
    for (const v of inflight.values()) cur += v
    const out = log
    log = []
    send(s, 'transfer:progress', {
      transferId,
      file: current,
      transferred: cur,
      total,
      filesDone,
      filesTotal: files.length,
      active: [...inflight.keys()],
      log: out,
      ...final
    } satisfies TransferProgress)
  }
  emit({})
  await lanes(
    files,
    async (file) => {
      const t0 = Date.now()
      current = file.rel
      inflight.set(file.rel, 0)
      const step = (t: number): void => {
        inflight.set(file.rel, t)
        emit()
      }
      let error: string | undefined
      let wasSkipped = false
      try {
        wasSkipped = (await file.run(w, step)) === 'skipped'
      } catch (e) {
        error = (e as Error).message
        // One retry: flaky links drop the odd request. Pointless once cancelled or disconnected.
        if (!token.cancelled && !/Connection lost|Cancelled/.test(error)) {
          inflight.set(file.rel, 0)
          try {
            wasSkipped = (await file.run(w, step)) === 'skipped'
            error = undefined
          } catch (e2) {
            error = (e2 as Error).message
          }
        }
      }
      inflight.delete(file.rel)
      if (error) {
        failed++
        failedList.push(file)
      } else {
        filesDone++
        if (wasSkipped) {
          skipped++
          total -= file.size
        } else doneBytes += file.size
      }
      log.push({ file: file.rel, size: file.size, ms: Date.now() - t0, error, skipped: wasSkipped || undefined })
      emit()
    },
    () => token.cancelled
  )
  if (failedList.length) {
    failedFiles.set(transferId, { sessionId: s.id, files: failedList })
    // Keep the list a while, not forever.
    setTimeout(() => failedFiles.delete(transferId), 3600_000)
  }
  if (token.cancelled) emit({ done: true, cancelled: true, error: 'Cancelled' })
  else if (failed) emit({ done: true, error: `${failed} of ${files.length} file(s) failed` })
  else emit({ done: true, transferred: total, skipped })
}

/** Create folders level by level (parents first), each level in parallel. */
async function mkdirLevels(mk: (rel: string) => Promise<void>, rels: string[]): Promise<void> {
  const byDepth = new Map<number, string[]>()
  for (const r of rels) {
    const d = r.split('/').length
    byDepth.set(d, [...(byDepth.get(d) ?? []), r])
  }
  for (const d of [...byDepth.keys()].sort((a, b) => a - b)) await Promise.all(byDepth.get(d)!.map(mk))
}

function failTransfer(s: Session, transferId: string, e: unknown): void {
  send(s, 'transfer:progress', { transferId, file: '', transferred: 0, total: 0, done: true, error: (e as Error).message } satisfies TransferProgress)
}

/** Next free "name (n).ext" among taken names. */
function freeName(name: string, taken: Set<string>): string {
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  for (let n = 1; ; n++) {
    const candidate = `${stem} (${n})${ext}`
    if (!taken.has(candidate)) return candidate
  }
}

/**
 * Upload files and folders into remoteDir. When something already exists there, `policy` decides:
 * overwrite it, skip it, overwrite only when the local file is newer, or upload under a new name
 * ("name (1).ext", for the top-level items; folders are merged with the other policies).
 */
export async function upload(
  sessionId: string,
  localPaths: string[],
  remoteDir: string,
  transferId: string,
  policy: ConflictPolicy = 'overwrite',
  /** Names / *.ext to leave out at any depth (folder sync). */
  ignore: string[] = []
): Promise<void> {
  const s = get(sessionId)
  const token = { cancelled: false, sessionId }
  transferTokens.set(transferId, token)
  try {
    await withTransferSftp(s, (w) => uploadWith(s, w, localPaths, remoteDir, transferId, token, policy, ignore))
  } catch (e) {
    failTransfer(s, transferId, e)
  } finally {
    transferTokens.delete(transferId)
  }
}

async function uploadWith(
  s: Session,
  w: SFTPWrapper,
  localPaths: string[],
  remoteDir: string,
  transferId: string,
  token: { cancelled: boolean },
  policy: ConflictPolicy,
  ignore: string[]
): Promise<void> {
  let walked = await Promise.all(localPaths.map((p) => walkLocal(p, ignore)))
  if (policy === 'rename') {
    const taken = new Set((await call<{ filename: string }[]>(w, (cb) => w.readdir(remoteDir, cb))).map((e) => e.filename))
    walked = walked.map((items) => {
      const top = items[0]?.rel
      if (!top || !taken.has(top)) return (top && taken.add(top), items)
      const name = freeName(top, taken)
      taken.add(name)
      return items.map((i) => ({ ...i, rel: name + i.rel.slice(top.length) }))
    })
  }
  const items = walked.flat()
  const files = await Promise.all(
    items.filter((i) => !i.dir).map(async (i) => {
      const st = await fsp.stat(i.abs)
      return { ...i, size: st.size, mtime: st.mtimeMs }
    })
  )
  // "exists" is fine; a real failure shows up on the files inside.
  await mkdirLevels((rel) => new Promise<void>((res) => w.mkdir(posix.join(remoteDir, rel), () => res())), items.filter((i) => i.dir).map((i) => i.rel))
  const budget = new Budget(MAX_INFLIGHT)
  await runPool(
    s,
    w,
    transferId,
    files.map((f) => ({
      rel: f.rel,
      size: f.size,
      run: async (w, step) => {
        const target = posix.join(remoteDir, f.rel)
        if (policy === 'skip' || policy === 'newer') {
          const remote = await call<Stats>(w, (cb) => w.stat(target, cb)).catch(() => undefined)
          if (remote && (policy === 'skip' || remote.mtime >= Math.floor(f.mtime / 1000))) return 'skipped'
        }
        await putFile(w, f.abs, target, budget, step, token).catch((e: Error) => {
          throw new Error(`${f.rel}: ${e.message}`)
        })
      }
    })),
    token
  )
}

export async function download(sessionId: string, remotePath: string, localPath: string, transferId: string): Promise<void> {
  const s = get(sessionId)
  const token = { cancelled: false, sessionId }
  transferTokens.set(transferId, token)
  try {
    await withTransferSftp(s, async (w) => {
      const st = await stat(w, remotePath)
      const name = posix.basename(remotePath)
      let last = 0
      await getFile(w, remotePath, localPath, new Budget(MAX_INFLIGHT), (t) => {
        const now = Date.now()
        if (now - last < 100) return
        last = now
        send(s, 'transfer:progress', { transferId, file: name, transferred: t, total: st.size } satisfies TransferProgress)
      }, token)
      send(s, 'transfer:progress', { transferId, file: name, transferred: st.size, total: st.size, done: true } satisfies TransferProgress)
    })
  } catch (e) {
    failTransfer(s, transferId, e)
  } finally {
    transferTokens.delete(transferId)
  }
}

/** The SFTP channel for a one-off copy: the transfer connection for big files, else the session's. */
function copyChannel<T>(sessionId: string, bulk: boolean, job: (w: SFTPWrapper) => Promise<T>): Promise<T> {
  const s = get(sessionId)
  return bulk ? withTransferSftp(s, job) : sftp(s).then(job)
}

/** Copy a remote file to a local path (no progress events). `bulk`: a big file, see leaseTransfer. */
export async function fetchFile(sessionId: string, remotePath: string, localPath: string, bulk = false): Promise<void> {
  await copyChannel(sessionId, bulk, (w) => getFile(w, remotePath, localPath, new Budget(MAX_INFLIGHT), () => undefined, { cancelled: false }))
}

/** Copy a local file to a remote path (no progress events). `bulk`: a big file, see leaseTransfer. */
export async function pushFile(sessionId: string, localPath: string, remotePath: string, bulk = false): Promise<void> {
  await copyChannel(sessionId, bulk, (w) => putFile(w, localPath, remotePath, new Budget(MAX_INFLIGHT), () => undefined, { cancelled: false }))
}

/** A single path segment that is safe to create locally on macOS and Windows. */
function safeName(seg: string): boolean {
  if (!seg || seg === '.' || seg === '..' || /[\\/\0]/.test(seg)) return false
  // Windows: ':' would write an alternate data stream, and trailing dots/spaces are stripped.
  return process.platform !== 'win32' || !/[:<>"|?*]|[. ]$/.test(seg)
}

/** Download remote files and folders (recursively) into an existing local folder. */
export async function downloadTo(sessionId: string, remotePaths: string[], localDir: string, transferId: string): Promise<void> {
  const s = get(sessionId)
  const token = { cancelled: false, sessionId }
  transferTokens.set(transferId, token)
  try {
    await withTransferSftp(s, (w) => downloadWith(s, w, remotePaths, localDir, transferId, token))
  } catch (e) {
    failTransfer(s, transferId, e)
  } finally {
    transferTokens.delete(transferId)
  }
}

async function downloadWith(s: Session, w: SFTPWrapper, remotePaths: string[], localDir: string, transferId: string, token: { cancelled: boolean }): Promise<void> {
  const items: { abs: string; rel: string; dir: boolean; size: number }[] = []
  const walk = async (abs: string, rel: string, depth = 0): Promise<void> => {
    // Names come from the server: a hostile one could send "../x" or "a/b" to write outside localDir.
    if (rel.split('/').some((seg) => !safeName(seg))) throw new Error(`Refusing unsafe file name from server: ${JSON.stringify(rel)}`)
    if (depth > 64) throw new Error(`${abs}: folder nesting too deep (symlink loop?)`)
    const st = await stat(w, abs)
    if (!st.isDirectory()) {
      items.push({ abs, rel, dir: false, size: st.size })
      return
    }
    items.push({ abs, rel, dir: true, size: 0 })
    const list = await call<{ filename: string }[]>(w, (cb) => w.readdir(abs, cb)).catch((e: Error) => {
      throw new Error(`${abs}: ${e.message}`)
    })
    // Sibling folders are listed in parallel: on a slow link each readdir is a round trip.
    await Promise.all(list.map((it) => walk(posix.join(abs, it.filename), `${rel}/${it.filename}`, depth + 1)))
  }
  await Promise.all(remotePaths.map((p) => walk(p, posix.basename(p))))
  const root = resolve(localDir)
  const target = (rel: string): string => {
    const t = join(localDir, ...rel.split('/'))
    const r = relative(root, t)
    if (r.startsWith('..') || isAbsolute(r)) throw new Error(`Refusing to write outside ${localDir}`)
    return t
  }
  for (const it of items) target(it.rel) // validate everything before writing anything
  await mkdirLevels((rel) => fsp.mkdir(target(rel), { recursive: true }).then(() => undefined), items.filter((i) => i.dir).map((i) => i.rel))
  const budget = new Budget(MAX_INFLIGHT)
  await runPool(
    s,
    w,
    transferId,
    items
      .filter((i) => !i.dir)
      .map((f) => ({
        rel: f.rel,
        size: f.size,
        run: (w, step) =>
          getFile(w, f.abs, target(f.rel), budget, step, token).catch((e: Error) => {
            throw new Error(`${f.rel}: ${e.message}`)
          })
      })),
    token
  )
}

// ---------------------------------------------------------------- PM2

function num(v: unknown): number {
  return typeof v === 'number' ? v : Number(v) || 0
}

export async function pm2List(sessionId: string): Promise<Pm2Process[]> {
  const r = await exec(sessionId, 'pm2 jlist')
  if (r.code === 127 || /pm2: (command )?not found/.test(r.stderr)) {
    throw new Error('pm2 was not found on this server. If it is installed through nvm/volta, set "Environment setup" in the server settings (e.g. `source ~/.nvm/nvm.sh`).')
  }
  // Login shells may print banners before the JSON: start at the first '['.
  const start = r.stdout.indexOf('[')
  const end = r.stdout.lastIndexOf(']')
  if (start < 0 || end < start) throw new Error(r.stderr.trim() || 'Unexpected output from `pm2 jlist`')
  let raw: any[]
  try {
    raw = JSON.parse(r.stdout.slice(start, end + 1))
  } catch {
    throw new Error('Could not parse `pm2 jlist` output')
  }
  return raw.map((p) => {
    const env = p.pm2_env ?? {}
    return {
      pm_id: num(p.pm_id),
      name: String(p.name),
      status: String(env.status ?? 'unknown'),
      cpu: num(p.monit?.cpu),
      memory: num(p.monit?.memory),
      uptime: env.status === 'online' && env.pm_uptime ? num(env.pm_uptime) : null,
      restarts: num(env.restart_time),
      mode: String(env.exec_mode ?? '').replace('_mode', ''),
      instances: env.instances,
      cwd: env.pm_cwd,
      namespace: env.namespace ? String(env.namespace) : undefined,
      script: env.pm_exec_path,
      outLog: env.pm_out_log_path,
      errLog: env.pm_err_log_path,
      version: env.version
    }
  })
}

const PM2_ACTIONS = new Set(['restart', 'reload', 'stop', 'start', 'delete', 'flush', 'reset', 'save', 'resurrect'])

export async function pm2Action(sessionId: string, action: string, target?: string, flags: string[] = []): Promise<ExecResult> {
  if (!PM2_ACTIONS.has(action)) throw new Error(`Unsupported pm2 action: ${action}`)
  const allowedFlags = new Set(['--update-env'])
  const f = flags.filter((x) => allowedFlags.has(x))
  // -m: compact list instead of the wide table, which wraps badly in the app
  const cmd = ['pm2', action, target !== undefined ? q(target) : '', ...f, '-m'].filter(Boolean).join(' ')
  return exec(sessionId, cmd, { timeoutMs: 120000 })
}

/**
 * Run one pm2 action on several apps. pm2 only honours the first name per command,
 * so the apps are handled one after another inside a single SSH command (a rolling reload).
 */
export async function pm2Batch(sessionId: string, action: string, names: string[], flags: string[] = []): Promise<Pm2BatchResult> {
  if (!PM2_ACTIONS.has(action) || action === 'save' || action === 'resurrect') throw new Error(`Unsupported pm2 action: ${action}`)
  const list = [...new Set(names.filter(Boolean))]
  if (!list.length) throw new Error('No apps selected')
  const f = flags.filter((x) => x === '--update-env')
  const script = [
    `for n in ${list.map(q).join(' ')}; do`,
    `  if pm2 ${action} "$n" ${f.join(' ')} -m 2>&1; then echo "@@OK $n"; else echo "@@FAIL $n"; fi`,
    'done'
  ].join('\n')
  const r = await exec(sessionId, script, { timeoutMs: 60000 + list.length * 60000 })
  const results = list.map((name) => ({ name, ok: r.stdout.includes(`@@OK ${name}\n`) }))
  const output = (r.stdout + (r.stderr ? '\n' + r.stderr : '')).replace(/^@@(OK|FAIL) .*\n?/gm, '').trim()
  return { results, output }
}

// ---------------------------------------------------------------- logs

/**
 * Search log files and/or whole folders on the server.
 *
 * Speed: files are searched newest first, several at a time (one grep per CPU core, max 8),
 * and the search stops once enough matching lines were found, so old logs are often skipped.
 * ripgrep is used when the server has it, and grep runs with LC_ALL=C (much faster than a
 * UTF-8 locale) unless the pattern needs Unicode case folding. Output is put back in
 * oldest → newest order so the most recent matches come last.
 */
export async function logSearch(sessionId: string, o: LogSearchOptions): Promise<LogSearchResult> {
  const files = (o.files ?? []).filter(Boolean)
  const dirs = (o.dirs ?? []).filter(Boolean)
  if (!files.length && !dirs.length) throw new Error('No log file or folder selected')
  if (!o.pattern) throw new Error('Enter a search term')
  const ctx = Math.max(0, Math.min(20, Math.floor(Number(o.context) || 0)))
  const max = Math.max(1, Math.min(20000, Math.floor(Number(o.maxResults) || 2000)))
  const globs = (o.glob ?? '').split(/\s+/).filter(Boolean)
  const nameExpr = (globs.length ? globs : ['*']).map((g) => `-name ${q(g)}`).join(' -o ')
  // C locale is byte-based: fine unless we must case-fold non-ASCII letters.
  const cLocale = !(o.ignoreCase && /[^\x00-\x7f]/.test(o.pattern))
  // --null: a NUL after the file name, so names like app-12-x.log parse unambiguously.
  const grepFlags = ['-n', '-H', '--null', '-I', '--color=never', o.regex ? '-E' : '-F', o.ignoreCase ? '-i' : '', ctx ? `-C ${ctx}` : ''].filter(Boolean).join(' ')
  const rgFlags = ['--no-config', '-n', '-H', '--null', '--no-heading', '--color', 'never', o.regex ? '' : '-F', o.ignoreCase ? '-i' : '', ctx ? `-C ${ctx}` : ''].filter(Boolean).join(' ')

  const script = `
shopt -s nullglob
${cLocale ? 'export LC_ALL=C' : ''}
PAT=${q(o.pattern)}
MAX=${max}
T=$(mktemp -d "\${TMPDIR:-/tmp}/serverhub-grep.XXXXXX") || exit 3
trap 'rm -rf "$T"' EXIT
RG=$(command -v rg 2>/dev/null)
if [ -n "$RG" ]; then
  "$RG" ${rgFlags} -e "$PAT" /dev/null >/dev/null 2>"$T/err"; [ $? -eq 2 ] && { cat "$T/err" >&2; exit 2; }
else
  grep ${grepFlags} -e "$PAT" /dev/null >/dev/null 2>"$T/err"; [ $? -eq 2 ] && { cat "$T/err" >&2; exit 2; }
fi
one() {
  if [ -n "$RG" ]; then
    case "$1" in *.gz) "$RG" ${rgFlags} -z -e "$PAT" -- "$1" ;; *) "$RG" ${rgFlags} -e "$PAT" -- "$1" ;; esac
  else
    case "$1" in *.gz) zgrep ${grepFlags} -e "$PAT" -- "$1" ;; *) grep ${grepFlags} -e "$PAT" -- "$1" ;; esac
  fi
}
fix() { case "$1" in "~") printf '%s' "$HOME" ;; "~/"*) printf '%s/%s' "$HOME" "\${1#\\~/}" ;; -*) printf './%s' "$1" ;; *) printf '%s' "$1" ;; esac; }
: > "$T/list"
for f in ${files.map(q).join(' ')}; do
  f=$(fix "$f"); [ -f "$f" ] && echo "$f" >> "$T/list"
  ${o.includeRotated ? 'for r in "$f"?*; do [ -f "$r" ] && echo "$r" >> "$T/list"; done' : ':'}
done
for d in ${dirs.map(q).join(' ')}; do
  d=$(fix "$d"); [ -d "$d" ] || { echo "Not a folder: $d" >&2; continue; }
  find "$d" ${o.recursive ? '' : '-maxdepth 1'} -type f \\( ${nameExpr} \\) 2>/dev/null >> "$T/list"
done
if stat -c %Y / >/dev/null 2>&1; then SF=-c; FMT='%Y %s %n'; else SF=-f; FMT='%m %z %N'; fi
sort -u "$T/list" | tr '\\n' '\\0' | xargs -0 stat $SF "$FMT" 2>/dev/null | sort -rn > "$T/sorted"
N=$(wc -l < "$T/sorted" | tr -d ' ')
P=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2); [ "$P" -gt 8 ] 2>/dev/null && P=8; [ "$P" -ge 1 ] 2>/dev/null || P=2
k=0; bs=0; total=0; bytes=0; stopped=0
while read -r mt sz f; do
  one "$f" > "$T/r$k" 2>/dev/null &
  k=$((k+1)); bytes=$((bytes+sz))
  if [ $((k-bs)) -ge "$P" ]; then
    wait
    for ((j=bs; j<k; j++)); do total=$((total + $(wc -l < "$T/r$j"))); done
    bs=$k
    if [ "$total" -ge "$MAX" ]; then [ "$k" -lt "$N" ] && stopped=1; break; fi
  fi
done < "$T/sorted"
wait
# Oldest file first, so the newest matches end up last. grep's "--" group separators are dropped
# (they would count against MAX); the app re-inserts breaks where line numbers jump.
for ((j=k-1; j>=0; j--)); do [ -s "$T/r$j" ] && cat "$T/r$j"; done | grep -a -v -x -e '--' | tail -n "$MAX"
echo "@@SUMMARY $N $k $bytes $stopped \${RG:+rg}"
`
  const r = await exec(sessionId, script, { timeoutMs: 180000 })
  const m = /^@@SUMMARY (\d+) (\d+) (\d+) ([01]) ?(\S*)\s*$/m.exec(r.stdout)
  const output = m ? r.stdout.slice(0, m.index) : r.stdout
  return {
    output,
    filesTotal: m ? Number(m[1]) : 0,
    filesSearched: m ? Number(m[2]) : 0,
    bytesSearched: m ? Number(m[3]) : 0,
    stoppedEarly: m?.[4] === '1',
    tool: m?.[5] === 'rg' ? 'rg' : 'grep',
    error: m ? (r.stderr.trim() || undefined) : r.stderr.trim() || `Search failed (exit ${r.code})`
  }
}

export function logTail(sessionId: string, file: string, lines: number): Promise<ExecResult> {
  const n = Math.max(1, Math.min(100000, Math.floor(lines)))
  return exec(sessionId, `tail -n ${n} -- ${q(file)}`)
}

export function logFollow(sessionId: string, files: string[], lines: number): Promise<string> {
  const n = Math.max(0, Math.min(5000, Math.floor(lines)))
  return startStream(sessionId, `tail -n ${n} -F -- ${files.map(q).join(' ')}`)
}

// ---------------------------------------------------------------- deploy helpers

export interface Cancellable {
  cancelled: boolean
  onCancel?: () => void
}

/**
 * Run a command with live output and resolve with its exit code.
 * Uses a pty so cancelling (closing the channel) also stops the remote process tree.
 */
export function execStream(
  sessionId: string,
  command: string,
  cwd: string | undefined,
  onData: (text: string) => void,
  token: Cancellable
): Promise<number | null> {
  const s = get(sessionId)
  const MARK = '__SERVERHUB_PID__='
  return new Promise((resolve, reject) => {
    // Print the shell's PID first so cancel can kill its whole process group: closing the
    // channel alone kills bash but leaves children like `npm ci` running.
    const script = `echo "${MARK}$$"\n${command}`
    s.client.exec(wrap(s, script, cwd), { pty: { term: 'dumb', cols: 200, rows: 50 } }, (err, ch) => {
      if (err) return reject(err)
      const dec = new StringDecoder('utf8')
      let code: number | null = null
      let pid: number | null = null
      let head = '' // output buffered until the PID line has been seen
      token.onCancel = () => {
        const kill = pid
          ? exec(sessionId, `pg=$(ps -o pgid= -p ${pid} | tr -d ' '); [ -n "$pg" ] && kill -TERM -- -"$pg" 2>/dev/null; kill -TERM ${pid} 2>/dev/null; true`)
          : Promise.resolve()
        kill.catch(() => undefined).finally(() => ch.close())
      }
      ch.on('data', (d: Buffer) => {
        const text = dec.write(d)
        if (pid !== null) return onData(text)
        head += text
        const m = new RegExp(`${MARK}(\\d+)\\r?\\n`).exec(head)
        if (m) {
          pid = Number(m[1])
          const rest = head.slice(0, m.index) + head.slice(m.index + m[0].length)
          if (rest) onData(rest)
        } else if (head.length > 4096) {
          onData(head) // marker never came (unexpected shell output); stop waiting
          head = ''
          pid = 0
        }
      })
      ch.stderr.on('data', (d: Buffer) => onData(d.toString('utf8')))
      ch.on('exit', (c: number | null) => (code = c))
      ch.on('close', () => {
        token.onCancel = undefined
        resolve(token.cancelled ? null : code)
      })
    })
  })
}

export function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${esc}$`, 'i')
}

export interface TreeFile {
  abs: string
  /** POSIX relative path inside the upload root. */
  rel: string
  size: number
}

/** Collect files to upload from localRoot, honouring include (relative paths) and exclude (names/globs). */
export async function collectTree(localRoot: string, include: string[], exclude: string[]): Promise<{ files: TreeFile[]; dirs: string[] }> {
  const ex = exclude.map((e) => e.trim()).filter(Boolean).map(globToRegExp)
  const skip = (name: string, rel: string): boolean => ex.some((r) => r.test(name) || r.test(rel))
  const files: TreeFile[] = []
  const dirs = new Set<string>()
  const addDirChain = (rel: string): void => {
    const parts = rel.split('/')
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'))
  }
  const walk = async (abs: string, rel: string): Promise<void> => {
    const st = await fsp.stat(abs)
    if (st.isDirectory()) {
      if (rel) {
        dirs.add(rel)
        addDirChain(rel)
      }
      for (const ent of await fsp.readdir(abs, { withFileTypes: true })) {
        const childRel = rel ? `${rel}/${ent.name}` : ent.name
        if (skip(ent.name, childRel)) continue
        if (ent.isDirectory() || ent.isFile()) await walk(join(abs, ent.name), childRel)
      }
    } else if (st.isFile()) {
      addDirChain(rel)
      files.push({ abs, rel, size: st.size })
    }
  }
  const roots = include.map((i) => i.trim().replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '')).filter(Boolean)
  if (!roots.length) await walk(localRoot, '')
  else
    for (const r of roots) {
      const abs = join(localRoot, ...r.split('/'))
      try {
        await fsp.access(abs)
      } catch {
        throw new Error(`"${r}" does not exist in ${localRoot}`)
      }
      await walk(abs, r)
    }
  return { files, dirs: [...dirs].sort((a, b) => a.length - b.length) }
}

/** Upload a collected tree into remoteDir with a few parallel transfers. */
export async function uploadTree(
  sessionId: string,
  tree: { files: TreeFile[]; dirs: string[] },
  remoteDir: string,
  onProgress: (transferred: number, total: number, file: string) => void,
  token: Cancellable
): Promise<void> {
  const s = get(sessionId)
  const mk = await exec(sessionId, `mkdir -p -- ${q(remoteDir)}`)
  if (mk.code !== 0) throw new Error(`Cannot create ${remoteDir}: ${mk.stderr.trim()}`)
  await withTransferSftp(s, (w) => uploadTreeWith(w, tree, remoteDir, onProgress, token))
}

async function uploadTreeWith(
  w: SFTPWrapper,
  tree: { files: TreeFile[]; dirs: string[] },
  remoteDir: string,
  onProgress: (transferred: number, total: number, file: string) => void,
  token: Cancellable
): Promise<void> {
  // "exists" is fine; a real failure shows up on the files inside.
  await mkdirLevels((d) => new Promise<void>((res) => w.mkdir(posix.join(remoteDir, d), () => res())), tree.dirs)
  const total = tree.files.reduce((a, f) => a + f.size, 0)
  let done = 0
  const inflight = new Map<string, number>()
  let last = 0
  const report = (file: string, force = false): void => {
    const now = Date.now()
    if (!force && now - last < 120) return
    last = now
    let cur = done
    for (const v of inflight.values()) cur += v
    onProgress(cur, total, file)
  }
  const budget = new Budget(MAX_INFLIGHT)
  let failure: Error | undefined
  await lanes(
    tree.files,
    async (file) => {
      try {
        await putFile(w, file.abs, posix.join(remoteDir, file.rel), budget, (t) => {
          inflight.set(file.rel, t)
          report(file.rel)
        }, token)
      } catch (e) {
        failure ??= token.cancelled ? new Error('Cancelled') : new Error(`${file.rel}: ${(e as Error).message}`)
        return
      }
      inflight.delete(file.rel)
      done += file.size
      report(file.rel)
    },
    () => token.cancelled || !!failure
  )
  if (failure) throw failure
  if (token.cancelled) throw new Error('Cancelled')
  report('', true)
}
