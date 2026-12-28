import { BrowserWindow } from 'electron'
import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import type { BackupEvent, BackupProfile, BackupRun } from '../shared/types'
import { changed } from './health'
import { tr } from './lang'
import { notify } from './monitor'
import { runPriv } from './priv'
import * as ssh from './ssh'
import { store } from './store'

const q = ssh.q
const NAME_RE = /^[A-Za-z0-9_.@-]+$/
/** A dump or restore may take this long. */
const LONG_MS = 3 * 3600_000
/** A failed scheduled backup is tried again this many times, this long after the previous try ended. */
const RETRIES = 3
const RETRY_MS = 15 * 60_000

type Job = BackupProfile & { password?: string }

/** Jobs running or waiting now, by profile id. */
const running = new Set<string>()
/** The last backup or restore queued on each server: the jobs of one server run one after another. */
const serverQueue = new Map<string, Promise<unknown>>()

export function activeBackups(): number {
  return running.size
}

function emit(e: BackupEvent): void {
  if (e.status === 'done' || e.status === 'error') changed()
  for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('backup:event', e)
}

/** Run `fn` after the other backups and restores of this server (`onWait` is called if it has to wait). */
async function exclusive<T>(serverId: string, onWait: () => void, fn: () => Promise<T>): Promise<T> {
  const prev = serverQueue.get(serverId)
  if (prev) onWait()
  const next = (prev ?? Promise.resolve()).catch(() => undefined).then(fn)
  serverQueue.set(serverId, next)
  try {
    return await next
  } finally {
    if (serverQueue.get(serverId) === next) serverQueue.delete(serverId)
  }
}

function validate(p: BackupProfile): void {
  if (p.database && !NAME_RE.test(p.database)) throw new Error('Invalid database name')
  if (p.user && !NAME_RE.test(p.user)) throw new Error('Invalid user name')
  if (p.container && !NAME_RE.test(p.container)) throw new Error('Invalid container name')
}

/**
 * Mongo tools take the password only as an option, which `ps` would show to other users of the server.
 * It goes into a config file (mode 600) instead, copied into the container when there is one, and removed
 * when the shell exits. Needs MongoDB Database Tools 100.3 or newer. Expects $SERVERHUB_DBPW.
 */
function mongoAuth(p: BackupProfile): { setup: string; option: string } {
  const lines = [
    'SERVERHUB_CF=$(umask 077; mktemp) || exit 1',
    `trap 'rm -f "$SERVERHUB_CF"' EXIT`,
    // YAML single quotes: a quote inside is written twice.
    `printf "password: '%s'\\n" "$(printf %s "$SERVERHUB_DBPW" | sed "s/'/''/g")" > "$SERVERHUB_CF" || exit 1`
  ]
  if (!p.container) return { setup: lines.join('; ') + '; ', option: '--config="$SERVERHUB_CF"' }
  // The container name is checked by NAME_RE, so it needs no quoting inside the trap.
  lines.push(
    'SERVERHUB_CC=/tmp/serverhub-mongo-$$.yml',
    `trap 'rm -f "$SERVERHUB_CF"; docker exec ${p.container} rm -f "$SERVERHUB_CC"' EXIT`,
    `docker exec -i ${p.container} sh -c "umask 077; cat > $SERVERHUB_CC" < "$SERVERHUB_CF" || exit 1`
  )
  return { setup: lines.join('; ') + '; ', option: '--config="$SERVERHUB_CC"' }
}

/** Prepend reading the password from stdin, and exporting it as `envVar` when the tool reads it there. */
function withPassword(cmd: string, envVar: string, setup: string, password: string): { cmd: string; input: string } {
  const read = `IFS= read -r SERVERHUB_DBPW; ${envVar ? `${envVar}="$SERVERHUB_DBPW"; export ${envVar}; ` : ''}`
  return { cmd: `${read}${setup}${cmd}`, input: password + '\n' }
}

/** Run the tool inside the job's container and/or as the postgres system user. */
function wrapTool(p: BackupProfile, tool: string, envVar: string): string {
  if (p.container) return `docker exec -i ${envVar ? `-e ${envVar} ` : ''}${q(p.container)} ${p.runAs === 'postgres' ? `runuser -u postgres -- ${tool}` : tool}`
  return p.runAs === 'postgres' ? `runuser -u postgres -- ${tool}` : tool
}

/**
 * The dump command (writes the dump to stdout) and the file extension it produces. The password is not
 * part of the command (other users of the server could see it in `ps`): it is read from stdin (`input`).
 */
export function dumpCommand(p: BackupProfile, password?: string): { cmd: string; ext: string; gzip: boolean; input?: string } {
  validate(p)
  const u = p.user ? q(p.user) : ''
  let cmd: string
  let envVar = ''
  let setup = ''
  let ext = 'sql.gz'
  let gzip = true
  if (p.engine === 'mysql') {
    cmd = `mysqldump --single-transaction --quick --routines --triggers --events ${u ? `-u ${u} ` : ''}${p.database ? `--databases ${q(p.database)}` : '--all-databases'}`
    if (password) envVar = 'MYSQL_PWD'
  } else if (p.engine === 'postgres') {
    // A password means TCP login; without one, the local socket (peer auth as the postgres user).
    const conn = `${u ? `-U ${u} ` : ''}${password ? '-h 127.0.0.1 ' : ''}`
    cmd = p.database ? `pg_dump ${conn}${q(p.database)}` : `pg_dumpall ${conn}`.trim()
    if (password) envVar = 'PGPASSWORD'
  } else {
    const auth = password ? mongoAuth(p) : undefined
    cmd = `mongodump --archive --gzip --quiet ${p.database ? `--db=${q(p.database)} ` : ''}${u ? `--username=${u} --authenticationDatabase=admin ` : ''}${auth?.option ?? ''}`.trim()
    setup = auth?.setup ?? ''
    ext = 'archive.gz'
    gzip = false
  }
  cmd = wrapTool(p, cmd, envVar)
  if (!password) return { cmd, ext, gzip }
  return { ...withPassword(cmd, envVar, setup, password), ext, gzip }
}

function stamp(d = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function filePrefix(p: BackupProfile): string {
  return `${p.name.replace(/[^\w.-]+/g, '_')}-${(p.database || 'all').replace(/[^\w.-]+/g, '_')}-`
}

/**
 * Whether a file name is a finished backup of this job. A plain prefix test would also take the backups
 * of another job in the same folder (job "app" would match "app-test-…"), and unfinished downloads.
 */
function isBackupOf(p: BackupProfile, name: string): boolean {
  const prefix = filePrefix(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${prefix}\\d{8}-\\d{6}\\.(?:sql|archive)\\.gz$`).test(name)
}

/** Keep the newest `keep` backups of this job in its folder. */
async function prune(p: BackupProfile): Promise<void> {
  const files = (await fsp.readdir(p.localDir)).filter((f) => isBackupOf(p, f)).sort().reverse()
  for (const f of files.slice(Math.max(1, p.keep))) await fsp.rm(join(p.localDir, f), { force: true })
}

/**
 * A new private temporary file on the server, in the first of /tmp, /var/tmp and the home folder with
 * `needKb` free: /tmp is often small, or kept in memory.
 */
async function remoteTemp(sid: string, kind: 'backup' | 'restore', needKb: number): Promise<string> {
  const script = [
    'max=0',
    'for d in /tmp /var/tmp "$HOME"; do',
    '  [ -d "$d" ] && [ -w "$d" ] || continue',
    `  f=$(df -Pk "$d" 2>/dev/null | awk 'NR==2{print $4}')`,
    `  if [ -z "$f" ] || [ "$f" -ge ${Math.ceil(needKb)} ]; then umask 077; mktemp "$d/serverhub-${kind}-XXXXXX"; exit $?; fi`,
    '  [ "$f" -gt "$max" ] && max=$f',
    'done',
    'echo "SERVERHUB_NOSPACE $max"'
  ].join('\n')
  const r = await ssh.exec(sid, script)
  const full = /SERVERHUB_NOSPACE (\d+)/.exec(r.stdout)
  if (full) {
    const mb = (kb: number): string => `${Math.ceil(kb / 1024)} MB`
    throw new Error(`Not enough free space on the server for the temporary file: about ${mb(needKb)} needed, ${mb(Number(full[1]))} free at most (/tmp, /var/tmp, home folder)`)
  }
  const tmp = r.stdout.trim()
  if (r.code !== 0 || !new RegExp(`^/\\S*/serverhub-${kind}-[A-Za-z0-9]+$`).test(tmp)) throw new Error(`Cannot create a temporary file: ${r.stderr.trim()}`)
  return tmp
}

/** Space to ask for a new dump: the last one of this job and half again (dumps grow), at least 10 MB. */
function dumpSpaceKb(p: BackupProfile): number {
  const last = store.backupRuns().find((r) => r.profileId === p.id && r.ok && r.size)
  return Math.max(10 * 1024, ((last?.size ?? 0) * 1.5) / 1024)
}

/**
 * Dump a database on the server into a temporary file, download it into the job's folder, delete the
 * temporary file and the oldest backups. Uses an open session of the server, or a hidden one. The jobs of
 * one server run one after another. `retriesLeft`: how many more times the scheduler will try today.
 */
export async function runBackup(serverId: string, profileId: string, scheduled = false, retriesLeft = 0): Promise<BackupRun> {
  const p = store.backupWithPassword(serverId, profileId)
  if (!p) throw new Error('Backup job not found')
  if (running.has(profileId)) throw new Error('This backup is already running')
  running.add(profileId)
  try {
    return await exclusive(
      serverId,
      () => emit({ serverId, profileId, status: 'running', message: 'Waiting for another backup of this server…' }),
      () => backupNow(serverId, p, scheduled, retriesLeft)
    )
  } finally {
    running.delete(profileId)
  }
}

async function backupNow(serverId: string, p: Job, scheduled: boolean, retriesLeft: number): Promise<BackupRun> {
  const profileId = p.id
  emit({ serverId, profileId, status: 'running', message: 'Connecting…' })
  const t0 = Date.now()
  let sid: string | undefined
  let own = false
  let tmp = ''
  let part = ''
  try {
    ;({ sid, own } = await acquire(serverId))
    await fsp.mkdir(p.localDir, { recursive: true })
    const { cmd, ext, gzip, input } = dumpCommand(p, p.password)
    // Made by the SSH user, so it can be downloaded even when root writes the dump into it.
    tmp = await remoteTemp(sid, 'backup', dumpSpaceKb(p))
    emit({ serverId, profileId, status: 'running', message: 'Dumping the database…' })
    // Lower CPU and disk priority, so the server keeps serving while it dumps (inherited by the dump
    // tool, not by a process inside a container). pigz compresses on every core when it is installed.
    const script = [
      'renice -n 10 $$ >/dev/null 2>&1; ionice -c2 -n7 -p $$ >/dev/null 2>&1',
      `( ${cmd} || echo SERVERHUB_DUMP_FAILED >&2 ) ${gzip ? '| $(command -v pigz || echo gzip) -c ' : ''}> ${q(tmp)}`
    ].join('\n')
    const r = p.runAs === 'user' ? await ssh.exec(sid, script, { timeoutMs: LONG_MS, input }) : await runPriv(sid, script, LONG_MS, input)
    const errText = r.stderr.replace('SERVERHUB_DUMP_FAILED', '').trim()
    if (r.stderr.includes('SERVERHUB_DUMP_FAILED') || r.code !== 0) throw new Error(errText || `The dump command failed (exit ${r.code})`)
    const size = Number((await ssh.exec(sid, `wc -c < ${q(tmp)}`)).stdout.trim())
    // 20 bytes is gzip of nothing.
    if (!size || size <= 20) throw new Error(errText || 'The dump is empty')
    if (gzip) {
      emit({ serverId, profileId, status: 'running', message: 'Checking the dump…' })
      // The whole file must unzip, and hold something.
      const v = await ssh.exec(sid, `nice -n 10 sh -c ${q(`{ gzip -dc ${q(tmp)} || echo SERVERHUB_GZIP_BAD; } | tail -c 200`)}`, { timeoutMs: LONG_MS })
      if (v.stdout.includes('SERVERHUB_GZIP_BAD') || v.code !== 0) throw new Error(`The dump file is damaged: ${v.stderr.trim()}`)
      if (!v.stdout.trim()) throw new Error(errText || 'The dump is empty')
    }
    emit({ serverId, profileId, status: 'running', message: 'Downloading…' })
    const file = join(p.localDir, `${filePrefix(p)}${stamp()}.${ext}`)
    // Under another name until complete: a cut download must not count as a backup.
    part = `${file}.part`
    await ssh.fetchFile(sid, tmp, part, true)
    await fsp.rename(part, file)
    part = ''
    await prune(p)
    const run: BackupRun = { profileId, serverId, at: t0, ok: true, file, size, ms: Date.now() - t0, scheduled }
    store.addBackupRun(run)
    store.logActivity({ serverId, action: 'backup', detail: `${p.name} → ${file}`, ok: true })
    emit({ serverId, profileId, status: 'done', run })
    return run
  } catch (e) {
    const run: BackupRun = { profileId, serverId, at: t0, ok: false, ms: Date.now() - t0, error: (e as Error).message, scheduled }
    store.addBackupRun(run)
    store.logActivity({ serverId, action: 'backup', detail: `${p.name}: ${run.error}`, ok: false })
    const retry = scheduled && retriesLeft > 0
    emit({ serverId, profileId, status: 'error', message: retry ? `${run.error} (trying again in ${RETRY_MS / 60_000} min)` : run.error, run })
    if (scheduled && !retry) notify(tr(`Backup failed: ${p.name}`, `Backup lỗi: ${p.name}`), run.error ?? '', undefined, 'problem', serverId)
    return run
  } finally {
    if (part) await fsp.rm(part, { force: true }).catch(() => undefined)
    if (sid && tmp) await ssh.exec(sid, `rm -f ${q(tmp)}`).catch(() => undefined)
    if (own && sid) ssh.disconnect(sid)
  }
}

/** An open session of the server, or a new hidden one (`own`: close it afterwards). */
async function acquire(serverId: string): Promise<{ sid: string; own: boolean }> {
  const sid = ssh.sessionIds().find((id) => ssh.isReady(id) && ssh.sessionServerId(id) === serverId)
  if (sid) return { sid, own: false }
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) throw new Error('The app window is closed')
  return { sid: (await ssh.connect(serverId, win.webContents)).sessionId, own: true }
}

/** Backups of a job in its folder, newest first. */
export async function backupFiles(serverId: string, profileId: string): Promise<{ path: string; name: string; size: number; mtime: number }[]> {
  const p = store.backupWithPassword(serverId, profileId)
  if (!p) throw new Error('Backup job not found')
  let names: string[] = []
  try {
    names = (await fsp.readdir(p.localDir)).filter((f) => isBackupOf(p, f))
  } catch {
    return []
  }
  const out = await Promise.all(
    names.map(async (name) => {
      const st = await fsp.stat(join(p.localDir, name))
      return { path: join(p.localDir, name), name, size: st.size, mtime: st.mtimeMs }
    })
  )
  return out.sort((a, b) => b.name.localeCompare(a.name))
}

/** The command that loads a dump file (already on the server at `file`) into the database. */
export function restoreCommand(p: BackupProfile, file: string, password?: string): { cmd: string; input?: string } {
  validate(p)
  const u = p.user ? q(p.user) : ''
  const fail = '|| echo SERVERHUB_RESTORE_FAILED >&2'
  const read = /\.gz$/i.test(file) ? `gunzip -c ${q(file)}` : `cat ${q(file)}`
  let tool: string
  let envVar = ''
  let setup = ''
  if (p.engine === 'mysql') {
    // The dump names its database(s) itself (CREATE DATABASE / USE).
    tool = `mysql ${u ? `-u ${u}` : ''}`.trim()
    if (password) envVar = 'MYSQL_PWD'
  } else if (p.engine === 'postgres') {
    tool = `psql -v ON_ERROR_STOP=1 -q ${u ? `-U ${u} ` : ''}${password ? '-h 127.0.0.1 ' : ''}-d ${q(p.database || 'postgres')}`
    if (password) envVar = 'PGPASSWORD'
  } else {
    const auth = password ? mongoAuth(p) : undefined
    tool = `mongorestore --archive --gzip --quiet ${u ? `--username=${u} --authenticationDatabase=admin ` : ''}${auth?.option ?? ''}`.trim()
    setup = auth?.setup ?? ''
  }
  tool = wrapTool(p, tool, envVar)
  // Mongo archives are read as they are (mongorestore unzips itself).
  const source = p.engine === 'mongodb' ? `cat ${q(file)}` : read
  const cmd = `( ${source} ${fail} ) | ( ${tool} ${fail} )`
  if (!password) return { cmd }
  return withPassword(cmd, envVar, setup, password)
}

/** Upload a backup file and load it into the job's database (replacing what the dump contains). */
export async function restoreBackup(serverId: string, profileId: string, localFile: string): Promise<{ ok: boolean; error?: string; output?: string }> {
  const p = store.backupWithPassword(serverId, profileId)
  if (!p) throw new Error('Backup job not found')
  if (running.has(profileId)) throw new Error('A backup or restore of this job is already running')
  const st = await fsp.stat(localFile)
  running.add(profileId)
  try {
    return await exclusive(
      serverId,
      () => emit({ serverId, profileId, status: 'running', message: 'Waiting for another backup of this server…' }),
      () => restoreNow(serverId, p, localFile, st.size)
    )
  } finally {
    running.delete(profileId)
  }
}

async function restoreNow(serverId: string, p: Job, localFile: string, size: number): Promise<{ ok: boolean; error?: string; output?: string }> {
  const profileId = p.id
  emit({ serverId, profileId, status: 'running', message: 'Connecting…' })
  let sid: string | undefined
  let own = false
  let tmp = ''
  try {
    ;({ sid, own } = await acquire(serverId))
    tmp = await remoteTemp(sid, 'restore', size / 1024 + 10 * 1024)
    emit({ serverId, profileId, status: 'running', message: 'Uploading…' })
    await ssh.pushFile(sid, localFile, tmp, true)
    emit({ serverId, profileId, status: 'running', message: 'Restoring…' })
    // Keep the extension so the right reader is used.
    const gz = /\.gz$/i.test(localFile)
    const { cmd, input } = restoreCommand(p, gz ? tmp + '.gz' : tmp, p.password)
    const script = gz ? `mv ${q(tmp)} ${q(tmp + '.gz')} && ${cmd}` : cmd
    if (gz) tmp += '.gz'
    const r = p.runAs === 'user' ? await ssh.exec(sid, script, { timeoutMs: LONG_MS, input }) : await runPriv(sid, script, LONG_MS, input)
    const out = r.stderr.replaceAll('SERVERHUB_RESTORE_FAILED', '').trim()
    const ok = !r.stderr.includes('SERVERHUB_RESTORE_FAILED') && r.code === 0
    store.logActivity({ serverId, action: 'restore', detail: `${p.name} ← ${localFile}${ok ? '' : `: ${out}`}`, ok })
    emit({ serverId, profileId, status: ok ? 'done' : 'error', message: ok ? 'Restored' : out })
    return ok ? { ok, output: out } : { ok, error: out || `The restore failed (exit ${r.code})` }
  } catch (e) {
    const error = (e as Error).message
    store.logActivity({ serverId, action: 'restore', detail: `${p.name}: ${error}`, ok: false })
    emit({ serverId, profileId, status: 'error', message: error })
    return { ok: false, error }
  } finally {
    if (sid && tmp) await ssh.exec(sid, `rm -f ${q(tmp)} ${q(tmp.replace(/\.gz$/, ''))}`).catch(() => undefined)
    if (own && sid) ssh.disconnect(sid)
  }
}

/** Today's scheduled time of a job, or null. */
function dueAt(p: BackupProfile, now: Date): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(p.schedule ?? '')
  if (!m) return null
  const d = new Date(now)
  d.setHours(Number(m[1]), Number(m[2]), 0, 0)
  return d.getTime()
}

let timer: ReturnType<typeof setInterval> | undefined
/**
 * Every minute: run scheduled jobs whose time has passed today and that have not succeeded since. A failed
 * one is tried again RETRY_MS after it ended, up to RETRIES times; only the last failure is notified.
 */
export function startBackupScheduler(): void {
  timer ??= setInterval(() => {
    const now = Date.now()
    const runs = store.backupRuns()
    for (const server of store.list()) {
      for (const p of server.backups ?? []) {
        const due = dueAt(p, new Date(now))
        if (due === null || now < due || running.has(p.id)) continue
        // Newest first.
        const tries = runs.filter((r) => r.profileId === p.id && r.scheduled && r.at >= due)
        if (tries.some((r) => r.ok) || tries.length > RETRIES) continue
        if (tries.length && now < tries[0].at + tries[0].ms + RETRY_MS) continue
        runBackup(server.id, p.id, true, RETRIES - tries.length).catch(() => undefined)
      }
    }
  }, 60_000)
}
