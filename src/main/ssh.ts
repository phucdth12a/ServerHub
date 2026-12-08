import { dialog, BrowserWindow, type WebContents } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { posix } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper, type Stats } from 'ssh2'
import type { ExecResult, LogSearchOptions, LogSearchResult, Pm2BatchResult, Pm2Process, RemoteEntry, SessionInfo, TransferLogEntry, TransferProgress } from '../shared/types'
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
  sftp?: SFTPWrapper
  envSetup: string
  home: string
  owner: WebContents
  channels: Map<string, ClientChannel>
}

const sessions = new Map<string, Session>()

/** Which saved server a session belongs to. */
export function sessionServerId(sessionId: string): string {
  return get(sessionId).serverId
}

function get(sessionId: string): Session {
  const s = sessions.get(sessionId)
  if (!s) throw new Error('Session is not connected (it may have been closed). Reconnect and try again.')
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

export async function connect(serverId: string, owner: WebContents): Promise<SessionInfo> {
  const profile = store.getWithSecrets(serverId)
  if (!profile) throw new Error('Server not found')

  const config: ConnectConfig = {
    host: profile.host,
    port: profile.port || 22,
    username: profile.username,
    readyTimeout: 20000,
    keepaliveInterval: 15000,
    keepaliveCountMax: 4,
    hostVerifier: (key: Buffer, verify: (ok: boolean) => void) => {
      const fp = fingerprint(key)
      if (profile.hostFingerprint === fp) return verify(true)
      confirmHostKey(profile.name, profile.host, fp, profile.hostFingerprint)
        .then((ok) => {
          if (ok) store.setFingerprint(serverId, fp)
          verify(ok)
        })
        .catch(() => verify(false))
    }
  }

  if (profile.authType === 'password') {
    config.password = profile.secret ?? ''
    config.tryKeyboard = true
  } else {
    if (profile.keyText) config.privateKey = profile.keyText
    else if (profile.privateKeyPath) {
      const p = profile.privateKeyPath.replace(/^~(?=$|[\\/])/, process.env.HOME ?? process.env.USERPROFILE ?? '~')
      config.privateKey = await fsp.readFile(p)
    } else throw new Error('No private key configured for this server')
    if (profile.secret) config.passphrase = profile.secret
  }

  const client = new Client()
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
        reject(new Error(msg))
      })
    try {
      client.connect(config)
    } catch (e) {
      reject(e instanceof Error && /passphrase|parse/i.test(e.message)
        ? new Error(`Cannot read private key: ${e.message}`)
        : e)
    }
  })

  const session: Session = {
    id: randomUUID(),
    serverId,
    client,
    envSetup: profile.envSetup ?? '',
    home: '/',
    owner,
    channels: new Map()
  }
  sessions.set(session.id, session)

  client.on('close', () => {
    if (!sessions.has(session.id)) return
    sessions.delete(session.id)
    send(session, 'session:closed', session.id)
  })
  client.on('error', () => {
    /* surfaced through 'close' */
  })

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
  sessions.delete(sessionId)
  for (const ch of s.channels.values()) ch.close()
  s.client.end()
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
    s.client.exec(wrap(s, command, opts.cwd), (err, ch) => {
      if (err) return reject(err)
      const out: Buffer[] = []
      const errOut: Buffer[] = []
      let code: number | null = null
      const timer = setTimeout(() => {
        ch.close()
        reject(new Error(`Command timed out after ${(opts.timeoutMs ?? 60000) / 1000}s`))
      }, opts.timeoutMs ?? 60000)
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

function sftp(s: Session): Promise<SFTPWrapper> {
  if (s.sftp) return Promise.resolve(s.sftp)
  return new Promise((resolve, reject) => {
    s.client.sftp((err, w) => {
      if (err) return reject(err)
      s.sftp = w
      w.on('close', () => (s.sftp = undefined))
      resolve(w)
    })
  })
}

function realpath(s: Session, p: string): Promise<string> {
  return sftp(s).then((w) => new Promise((res, rej) => w.realpath(p, (e, r) => (e ? rej(e) : res(r)))))
}

function stat(w: SFTPWrapper, p: string): Promise<Stats> {
  return new Promise((res, rej) => w.stat(p, (e, st) => (e ? rej(e) : res(st))))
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

// ---------------------------------------------------------------- transfers

async function walkLocal(root: string): Promise<{ abs: string; rel: string; dir: boolean }[]> {
  const st = await fsp.stat(root)
  if (!st.isDirectory()) return [{ abs: root, rel: basename(root), dir: false }]
  const out: { abs: string; rel: string; dir: boolean }[] = [{ abs: root, rel: basename(root), dir: true }]
  const walk = async (abs: string, rel: string): Promise<void> => {
    for (const ent of await fsp.readdir(abs, { withFileTypes: true })) {
      if (ent.name === '.DS_Store') continue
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

/** Files transferred at the same time. Many small files are bound by round trips, not bandwidth. */
const PARALLEL_FILES = 8
const transferTokens = new Map<string, { cancelled: boolean }>()

export function cancelTransfer(transferId: string): void {
  const t = transferTokens.get(transferId)
  if (t) t.cancelled = true
}

interface PoolFile {
  rel: string
  size: number
  run: (step: (transferred: number) => void) => Promise<void>
}

/**
 * Run file transfers PARALLEL_FILES at a time (largest first, so a big file doesn't trail at the end),
 * reporting progress and a per-file log. A failed file is retried once; the rest keep going.
 */
async function runPool(s: Session, transferId: string, files: PoolFile[], token: { cancelled: boolean }): Promise<void> {
  const total = files.reduce((a, f) => a + f.size, 0)
  const inflight = new Map<string, number>()
  let doneBytes = 0
  let filesDone = 0
  let failed = 0
  let current = ''
  let log: TransferLogEntry[] = []
  let last = 0
  const emit = (final?: Partial<TransferProgress>): void => {
    const now = Date.now()
    if (!final && now - last < 150) return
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
  const queue = [...files].sort((a, b) => b.size - a.size)
  const worker = async (): Promise<void> => {
    for (let f = queue.shift(); f && !token.cancelled; f = queue.shift()) {
      const file = f
      const t0 = Date.now()
      current = file.rel
      inflight.set(file.rel, 0)
      const step = (t: number): void => {
        inflight.set(file.rel, t)
        emit()
      }
      let error: string | undefined
      try {
        await file.run(step)
      } catch {
        try {
          if (!token.cancelled) await file.run(step) // one retry: flaky links drop the odd request
        } catch (e) {
          error = (e as Error).message
        }
      }
      inflight.delete(file.rel)
      if (error) failed++
      else {
        doneBytes += file.size
        filesDone++
      }
      log.push({ file: file.rel, size: file.size, ms: Date.now() - t0, error })
      emit()
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL_FILES, files.length) }, worker))
  if (token.cancelled) emit({ done: true, cancelled: true, error: 'Cancelled' })
  else if (failed) emit({ done: true, error: `${failed} of ${files.length} file(s) failed` })
  else emit({ done: true, transferred: total })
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

export async function upload(sessionId: string, localPaths: string[], remoteDir: string, transferId: string): Promise<void> {
  const s = get(sessionId)
  const token = { cancelled: false }
  transferTokens.set(transferId, token)
  try {
    const w = await sftp(s)
    const items = (await Promise.all(localPaths.map(walkLocal))).flat()
    const files = await Promise.all(items.filter((i) => !i.dir).map(async (i) => ({ ...i, size: (await fsp.stat(i.abs)).size })))
    // "exists" is fine; a real failure shows up on the files inside.
    await mkdirLevels((rel) => new Promise<void>((res) => w.mkdir(posix.join(remoteDir, rel), () => res())), items.filter((i) => i.dir).map((i) => i.rel))
    await runPool(
      s,
      transferId,
      files.map((f) => ({
        rel: f.rel,
        size: f.size,
        run: (step) =>
          new Promise<void>((res, rej) =>
            w.fastPut(f.abs, posix.join(remoteDir, f.rel), { step: (t) => step(t) }, (e) => (e ? rej(new Error(`${f.rel}: ${e.message}`)) : res()))
          )
      })),
      token
    )
  } catch (e) {
    failTransfer(s, transferId, e)
  } finally {
    transferTokens.delete(transferId)
  }
}

export async function download(sessionId: string, remotePath: string, localPath: string, transferId: string): Promise<void> {
  const s = get(sessionId)
  const w = await sftp(s)
  const st = await stat(w, remotePath)
  const name = posix.basename(remotePath)
  let last = 0
  await new Promise<void>((res, rej) =>
    w.fastGet(remotePath, localPath, {
      step: (t, _c, total) => {
        const now = Date.now()
        if (now - last < 100) return
        last = now
        send(s, 'transfer:progress', { transferId, file: name, transferred: t, total } satisfies TransferProgress)
      }
    }, (e) => (e ? rej(e) : res()))
  )
  send(s, 'transfer:progress', { transferId, file: name, transferred: st.size, total: st.size, done: true } satisfies TransferProgress)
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
  const token = { cancelled: false }
  transferTokens.set(transferId, token)
  try {
    const w = await sftp(s)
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
      const list = await new Promise<{ filename: string }[]>((res, rej) =>
        w.readdir(abs, (e, l) => (e ? rej(new Error(`${abs}: ${e.message}`)) : res(l)))
      )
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
    await runPool(
      s,
      transferId,
      items
        .filter((i) => !i.dir)
        .map((f) => ({
          rel: f.rel,
          size: f.size,
          run: (step) =>
            new Promise<void>((res, rej) =>
              w.fastGet(f.abs, target(f.rel), { step: (t) => step(t) }, (e) => (e ? rej(new Error(`${f.rel}: ${e.message}`)) : res()))
            )
        })),
      token
    )
  } catch (e) {
    failTransfer(s, transferId, e)
  } finally {
    transferTokens.delete(transferId)
  }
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
  const w = await sftp(s)
  const mk = await exec(sessionId, `mkdir -p -- ${q(remoteDir)}`)
  if (mk.code !== 0) throw new Error(`Cannot create ${remoteDir}: ${mk.stderr.trim()}`)
  for (const d of tree.dirs) {
    await new Promise<void>((res) => w.mkdir(posix.join(remoteDir, d), () => res())) // "exists" is fine
  }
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
  const queue = [...tree.files]
  const worker = async (): Promise<void> => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      if (token.cancelled) throw new Error('Cancelled')
      const file = f
      await new Promise<void>((res, rej) =>
        w.fastPut(file.abs, posix.join(remoteDir, file.rel), {
          step: (t) => {
            inflight.set(file.rel, t)
            report(file.rel)
          }
        }, (e) => (e ? rej(new Error(`${file.rel}: ${e.message}`)) : res()))
      )
      inflight.delete(file.rel)
      done += file.size
      report(file.rel)
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL_FILES, tree.files.length) }, worker))
  report('', true)
}
