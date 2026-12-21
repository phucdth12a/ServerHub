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
/** Jobs running now, by profile id. */
const running = new Set<string>()

export function activeBackups(): number {
  return running.size
}

function emit(e: BackupEvent): void {
  if (e.status === 'done' || e.status === 'error') changed()
  for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('backup:event', e)
}

/**
 * The dump command (writes the dump to stdout) and the file extension it produces. The password is not
 * part of the command (other users of the server could see it in `ps`): it is read from stdin (`input`).
 */
export function dumpCommand(p: BackupProfile, password?: string): { cmd: string; ext: string; gzip: boolean; input?: string } {
  if (p.database && !NAME_RE.test(p.database)) throw new Error('Invalid database name')
  if (p.user && !NAME_RE.test(p.user)) throw new Error('Invalid user name')
  if (p.container && !NAME_RE.test(p.container)) throw new Error('Invalid container name')
  const u = p.user ? q(p.user) : ''
  let cmd: string
  let envVar = ''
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
    cmd = `mongodump --archive --gzip --quiet ${p.database ? `--db=${q(p.database)} ` : ''}${u ? `--username=${u} --authenticationDatabase=admin ` : ''}${password ? '--password "$SERVERHUB_DBPW"' : ''}`.trim()
    ext = 'archive.gz'
    gzip = false
  }
  if (p.container) {
    // -e NAME without a value passes the variable from this shell into the container.
    cmd = `docker exec -i ${envVar ? `-e ${envVar} ` : ''}${q(p.container)} ${p.runAs === 'postgres' ? `runuser -u postgres -- ${cmd}` : cmd}`
  } else if (p.runAs === 'postgres') {
    cmd = `runuser -u postgres -- ${cmd}`
  }
  if (!password) return { cmd, ext, gzip }
  const read = `IFS= read -r SERVERHUB_DBPW; ${envVar ? `${envVar}="$SERVERHUB_DBPW"; export ${envVar}; ` : ''}`
  return { cmd: `${read}${cmd}`, ext, gzip, input: password + '\n' }
}

function stamp(d = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function filePrefix(p: BackupProfile): string {
  return `${p.name.replace(/[^\w.-]+/g, '_')}-${(p.database || 'all').replace(/[^\w.-]+/g, '_')}-`
}

/** Keep the newest `keep` backups of this job in its folder. */
async function prune(p: BackupProfile): Promise<void> {
  const prefix = filePrefix(p)
  const files = (await fsp.readdir(p.localDir)).filter((f) => f.startsWith(prefix)).sort().reverse()
  for (const f of files.slice(Math.max(1, p.keep))) await fsp.rm(join(p.localDir, f), { force: true })
}

/**
 * Dump a database on the server into a temporary file, download it into the job's folder, delete the
 * temporary file and the oldest backups. Uses an open session of the server, or a hidden one.
 */
export async function runBackup(serverId: string, profileId: string, scheduled = false): Promise<BackupRun> {
  const p = store.backupWithPassword(serverId, profileId)
  if (!p) throw new Error('Backup job not found')
  if (running.has(profileId)) throw new Error('This backup is already running')
  running.add(profileId)
  emit({ serverId, profileId, status: 'running', message: 'Connecting…' })
  const t0 = Date.now()
  let sid: string | undefined
  let own = false
  let tmp = ''
  try {
    ;({ sid, own } = await acquire(serverId))
    await fsp.mkdir(p.localDir, { recursive: true })
    const { cmd, ext, gzip, input } = dumpCommand(p, p.password)
    // Made by the SSH user, so it can be downloaded even when root writes the dump into it.
    const mk = await ssh.exec(sid, 'umask 077; mktemp /tmp/serverhub-backup-XXXXXX')
    tmp = mk.stdout.trim()
    if (mk.code !== 0 || !tmp.startsWith('/tmp/serverhub-backup-')) throw new Error(`Cannot create a temporary file: ${mk.stderr.trim()}`)
    emit({ serverId, profileId, status: 'running', message: 'Dumping the database…' })
    const script = `( ${cmd} || echo SERVERHUB_DUMP_FAILED >&2 ) ${gzip ? '| gzip -c ' : ''}> ${q(tmp)}`
    const r = p.runAs === 'user' ? await ssh.exec(sid, script, { timeoutMs: 3 * 3600_000, input }) : await runPriv(sid, script, 3 * 3600_000, input)
    const errText = r.stderr.replace('SERVERHUB_DUMP_FAILED', '').trim()
    if (r.stderr.includes('SERVERHUB_DUMP_FAILED') || r.code !== 0) throw new Error(errText || `The dump command failed (exit ${r.code})`)
    const size = Number((await ssh.exec(sid, `wc -c < ${q(tmp)}`)).stdout.trim())
    if (!size || size < 20) throw new Error(errText || 'The dump is empty')
    emit({ serverId, profileId, status: 'running', message: 'Downloading…' })
    const file = join(p.localDir, `${filePrefix(p)}${stamp()}.${ext}`)
    await ssh.fetchFile(sid, tmp, file)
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
    emit({ serverId, profileId, status: 'error', message: run.error, run })
    if (scheduled) notify(tr(`Backup failed: ${p.name}`, `Backup lỗi: ${p.name}`), run.error ?? '', undefined, 'problem', serverId)
    return run
  } finally {
    if (sid && tmp) await ssh.exec(sid, `rm -f ${q(tmp)}`).catch(() => undefined)
    if (own && sid) ssh.disconnect(sid)
    running.delete(profileId)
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
  const prefix = filePrefix(p)
  let names: string[] = []
  try {
    names = (await fsp.readdir(p.localDir)).filter((f) => f.startsWith(prefix))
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
  if (p.database && !NAME_RE.test(p.database)) throw new Error('Invalid database name')
  if (p.user && !NAME_RE.test(p.user)) throw new Error('Invalid user name')
  if (p.container && !NAME_RE.test(p.container)) throw new Error('Invalid container name')
  const u = p.user ? q(p.user) : ''
  const fail = '|| echo SERVERHUB_RESTORE_FAILED >&2'
  const read = /\.gz$/i.test(file) ? `gunzip -c ${q(file)}` : `cat ${q(file)}`
  let tool: string
  let envVar = ''
  if (p.engine === 'mysql') {
    // The dump names its database(s) itself (CREATE DATABASE / USE).
    tool = `mysql ${u ? `-u ${u}` : ''}`.trim()
    if (password) envVar = 'MYSQL_PWD'
  } else if (p.engine === 'postgres') {
    tool = `psql -v ON_ERROR_STOP=1 -q ${u ? `-U ${u} ` : ''}${password ? '-h 127.0.0.1 ' : ''}-d ${q(p.database || 'postgres')}`
    if (password) envVar = 'PGPASSWORD'
  } else {
    tool = `mongorestore --archive --gzip --quiet ${u ? `--username=${u} --authenticationDatabase=admin ` : ''}${password ? '--password "$SERVERHUB_DBPW"' : ''}`.trim()
  }
  if (p.container) tool = `docker exec -i ${envVar ? `-e ${envVar} ` : ''}${q(p.container)} ${p.runAs === 'postgres' ? `runuser -u postgres -- ${tool}` : tool}`
  else if (p.runAs === 'postgres') tool = `runuser -u postgres -- ${tool}`
  // Mongo archives are read as they are (mongorestore unzips itself).
  const source = p.engine === 'mongodb' ? `cat ${q(file)}` : read
  let cmd = `( ${source} ${fail} ) | ( ${tool} ${fail} )`
  if (!password) return { cmd }
  cmd = `IFS= read -r SERVERHUB_DBPW; ${envVar ? `${envVar}="$SERVERHUB_DBPW"; export ${envVar}; ` : ''}${cmd}`
  return { cmd, input: password + '\n' }
}

/** Upload a backup file and load it into the job's database (replacing what the dump contains). */
export async function restoreBackup(serverId: string, profileId: string, localFile: string): Promise<{ ok: boolean; error?: string; output?: string }> {
  const p = store.backupWithPassword(serverId, profileId)
  if (!p) throw new Error('Backup job not found')
  if (running.has(profileId)) throw new Error('A backup or restore of this job is already running')
  await fsp.access(localFile)
  running.add(profileId)
  emit({ serverId, profileId, status: 'running', message: 'Connecting…' })
  let sid: string | undefined
  let own = false
  let tmp = ''
  try {
    ;({ sid, own } = await acquire(serverId))
    const mk = await ssh.exec(sid, 'umask 077; mktemp /tmp/serverhub-restore-XXXXXX')
    tmp = mk.stdout.trim()
    if (mk.code !== 0 || !tmp.startsWith('/tmp/serverhub-restore-')) throw new Error(`Cannot create a temporary file: ${mk.stderr.trim()}`)
    emit({ serverId, profileId, status: 'running', message: 'Uploading…' })
    await ssh.pushFile(sid, localFile, tmp)
    emit({ serverId, profileId, status: 'running', message: 'Restoring…' })
    // Keep the extension so the right reader is used.
    const { cmd, input } = restoreCommand(p, /\.gz$/i.test(localFile) ? tmp + '.gz' : tmp, p.password)
    const script = /\.gz$/i.test(localFile) ? `mv ${q(tmp)} ${q(tmp + '.gz')} && ${cmd}` : cmd
    if (/\.gz$/i.test(localFile)) tmp += '.gz'
    const r = p.runAs === 'user' ? await ssh.exec(sid, script, { timeoutMs: 3 * 3600_000, input }) : await runPriv(sid, script, 3 * 3600_000, input)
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
    running.delete(profileId)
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
/** Every minute: run scheduled jobs whose time has passed today and that have not run since. */
export function startBackupScheduler(): void {
  timer ??= setInterval(() => {
    const now = new Date()
    const runs = store.backupRuns()
    for (const server of store.list()) {
      for (const p of server.backups ?? []) {
        const due = dueAt(p, now)
        if (due === null || now.getTime() < due || running.has(p.id)) continue
        const last = runs.find((r) => r.profileId === p.id && r.scheduled)
        if (last && last.at >= due) continue
        runBackup(server.id, p.id, true).catch(() => undefined)
      }
    }
  }, 60_000)
}
