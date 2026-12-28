import { BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import type { AlertChannels, AppSettings, BackupProfileInput, BusySummary, ChannelKind, ConflictPolicy, DeployProfile, LogSearchOptions, NginxSite, ServerProfileInput, Snippet, TunnelSpec } from '../shared/types'
import { activateRelease, activeDeploys, cancelDeploy, deployHistory, listReleases, previewDeploy, startDeploy } from './deploy'
import * as backup from './backup'
import * as health from './health'
import { testChannel } from './channels'
import * as edit from './edit'
import * as lock from './lock'
import * as metrics from './metrics'
import * as sync from './sync'
import * as uptime from './uptime'
import * as keys from './keys'
import { setLang } from './lang'
import { quickStats } from './monitor'
import * as nginx from './nginx'
import { runPriv } from './priv'
import * as services from './services'
import * as ssh from './ssh'
import * as local from './local'
import * as sshconfig from './sshconfig'
import { store } from './store'
import * as tunnels from './tunnels'
import * as pm2tools from './pm2tools'
import * as termlog from './termlog'

/** Everything still running (in one session, or anywhere), for the close warnings. */
export function busySummary(sessionId?: string): BusySummary {
  const tn = tunnels.activeCount(sessionId)
  return {
    transfers: ssh.activeTransfers(sessionId),
    deploys: activeDeploys(sessionId),
    tunnels: tn.tunnels,
    tunnelConnections: tn.connections,
    editing: edit.activeWatches(sessionId),
    sessions: sessionId ? 1 : ssh.sessionIds().length,
    syncing: sync.activeSyncs(sessionId),
    backups: sessionId ? 0 : backup.activeBackups()
  }
}

/** Run an action and record it in the server's history, success or not. */
async function logged<T>(sid: string, action: string, detail: string | undefined, run: () => Promise<T>, ok?: (r: T) => boolean): Promise<T> {
  try {
    const r = await run()
    ssh.logActivity(sid, action, detail, ok ? ok(r) : true)
    return r
  } catch (e) {
    ssh.logActivity(sid, action, `${detail ?? ''}${detail ? ': ' : ''}${(e as Error).message}`, false)
    throw e
  }
}

export function registerIpc(): void {
  // ---- server profiles
  ipcMain.handle('servers:list', () => store.list())
  ipcMain.handle('servers:save', (_e, input: ServerProfileInput) => store.upsert(input))
  // The page may only write the clipboard; reading goes through here (terminal "Paste").
  ipcMain.handle('clipboard:read', () => clipboard.readText())
  ipcMain.handle('servers:duplicate', (_e, id: string) => store.duplicate(id))
  ipcMain.handle('servers:test', (_e, input: ServerProfileInput) => ssh.testConnection(input))
  ipcMain.handle('keys:list', () => keys.listLocalKeys())
  ipcMain.handle('keys:generate', (_e, label: string, passphrase?: string) => keys.generateKey(label, passphrase))
  ipcMain.handle('keys:authorized', (_e, sid: string) => keys.listAuthorizedKeys(sid))
  ipcMain.handle('keys:authorize', (_e, sid: string, line: string) => logged(sid, 'add SSH key', line.trim().split(/\s+/).slice(2).join(' ') || line.trim().slice(0, 30), () => keys.addAuthorizedKey(sid, line)))
  ipcMain.handle('keys:authorizeLocal', (_e, sid: string, keyPath: string) => logged(sid, 'add SSH key', keyPath, () => keys.authorizeLocalKey(sid, keyPath)))
  ipcMain.handle('keys:revoke', (_e, sid: string, fingerprint: string, label: string) => logged(sid, 'remove SSH key', `${label} ${fingerprint}`.trim(), () => keys.removeAuthorizedKey(sid, fingerprint)))
  ipcMain.handle('keys:setup', (_e, serverId: string, keyPath: string, passphrase: string | undefined, keepSudo: boolean) =>
    keys.setupKeyLogin(serverId, keyPath, passphrase, keepSudo)
  )
  ipcMain.handle('servers:remove', (_e, id: string) => store.remove(id))
  ipcMain.handle('servers:scanSshConfig', (_e, path?: string) => sshconfig.scan(path))
  ipcMain.handle('dialog:pickSshConfig', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts: Electron.OpenDialogOptions = { defaultPath: sshconfig.defaultConfigPath(), properties: ['openFile', 'showHiddenFiles'] }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return res.canceled ? null : res.filePaths[0]
  })
  ipcMain.handle('servers:setExtras', (_e, id: string, extras: { deploys?: DeployProfile[]; snippets?: Snippet[]; tunnels?: TunnelSpec[] }) =>
    store.setExtras(id, extras)
  )
  ipcMain.handle('servers:export', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts: Electron.SaveDialogOptions = { defaultPath: 'serverhub-servers.json', filters: [{ name: 'JSON', extensions: ['json'] }] }
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (res.canceled || !res.filePath) return null
    const data = store.exportServers()
    await writeFile(res.filePath, JSON.stringify(data, null, 2), { mode: 0o600 })
    return { path: res.filePath, count: data.servers.length }
  })
  ipcMain.handle('servers:import', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts: Electron.OpenDialogOptions = { properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (res.canceled || !res.filePaths[0]) return null
    let raw: unknown
    try {
      raw = JSON.parse(await readFile(res.filePaths[0], 'utf8'))
    } catch {
      throw new Error('The file is not valid JSON')
    }
    return store.importServers(raw)
  })

  // ---- app settings, history, close warnings
  ipcMain.on('app:setLang', (_e, lang: string) => setLang(lang))
  ipcMain.handle('settings:get', () => store.settings())
  ipcMain.handle('settings:save', (_e, patch: Partial<AppSettings>) => store.saveSettings(patch))
  ipcMain.handle('activity:list', (_e, serverId?: string, limit?: number) => store.activity(serverId, limit))
  ipcMain.handle('app:busy', (_e, sessionId?: string) => busySummary(sessionId))

  // charts, alert channels, website checks
  ipcMain.handle('metrics:history', (_e, serverId: string, sinceMs: number) => metrics.history(serverId, sinceMs))
  ipcMain.handle('channels:test', (_e, kind: ChannelKind, channels: AlertChannels) => testChannel(kind, channels))
  ipcMain.handle('uptime:status', () => uptime.siteStatus())
  ipcMain.handle('alerts:list', () => store.alerts())
  ipcMain.handle('lock:config', () => lock.config())
  ipcMain.handle('lock:now', () => lock.lockNow())
  ipcMain.handle('lock:unlock', (_e, pw: string) => lock.unlock(pw))
  ipcMain.handle('lock:touchId', () => lock.unlockTouchId())
  ipcMain.handle('lock:setPassword', (_e, current: string, next: string) => lock.setPassword(current, next))
  ipcMain.handle('lock:disable', (_e, current: string) => lock.disable(current))
  ipcMain.handle('lock:options', (_e, o: { minutes?: number; touchId?: boolean }) => lock.setOptions(o))
  ipcMain.handle('alerts:clear', () => store.clearAlerts())
  ipcMain.handle('uptime:check', (_e, id: string) => {
    const site = store.settings().sites.find((s) => s.id === id)
    if (!site) throw new Error('Website not found')
    return uptime.checkSite(site)
  })

  // database backups
  ipcMain.handle('backup:save', (_e, serverId: string, list: BackupProfileInput[]) => {
    const r = store.saveBackups(serverId, list)
    health.changed()
    return r
  })
  ipcMain.handle('health:get', () => health.health())
  ipcMain.handle('backup:run', (_e, serverId: string, id: string) => backup.runBackup(serverId, id))
  ipcMain.handle('backup:runs', (_e, serverId: string) => store.backupRuns(serverId))
  ipcMain.handle('backup:files', (_e, serverId: string, id: string) => backup.backupFiles(serverId, id))
  ipcMain.handle('backup:restore', (_e, serverId: string, id: string, file: string) => backup.restoreBackup(serverId, id, file))

  // folder sync
  ipcMain.handle('sync:start', (e, sid: string, localDir: string, remoteDir: string, ignore: string[], initial: boolean) =>
    sync.startSync(sid, localDir, remoteDir, ignore, e.sender, initial)
  )
  ipcMain.handle('sync:stop', (_e, id: string) => sync.stopSync(id))
  ipcMain.handle('sync:status', (_e, sid: string) => sync.syncStatus(sid))

  // firewall, updates
  ipcMain.handle('fw:status', (_e, sid: string) => services.firewallStatus(sid))
  ipcMain.handle('fw:add', (_e, sid: string, action: string, port: string, proto: string, from: string) => services.firewallAdd(sid, action, port, proto, from))
  ipcMain.handle('fw:delete', (_e, sid: string, num: number) => services.firewallDelete(sid, num))
  ipcMain.handle('fw:enable', (_e, sid: string, on: boolean) => services.firewallEnable(sid, on))
  ipcMain.handle('updates:check', (_e, sid: string) => services.checkUpdates(sid))
  ipcMain.handle('updates:run', (_e, sid: string, manager: string, what: 'refresh' | 'upgrade') => services.runUpdates(sid, manager, what))
  ipcMain.handle('sys:reboot', (_e, sid: string) => services.reboot(sid))
  ipcMain.handle('sftp:readBase64', (_e, sid: string, path: string) => ssh.readBase64(sid, path))
  ipcMain.handle('deploy:history', (_e, serverId: string) => deployHistory(serverId))

  // ---- deploy
  ipcMain.handle('deploy:start', (e, sessionId: string, serverId: string, deployId: string) =>
    startDeploy(sessionId, serverId, deployId, e.sender)
  )
  ipcMain.handle('deploy:cancel', (_e, runId: string) => cancelDeploy(runId))
  ipcMain.handle('deploy:preview', (_e, sid: string, serverId: string, deployId: string) => previewDeploy(sid, serverId, deployId))
  ipcMain.handle('deploy:releases', (_e, sid: string, serverId: string, deployId: string) => listReleases(sid, serverId, deployId))
  ipcMain.handle('deploy:activate', (_e, sid: string, serverId: string, deployId: string, name: string) =>
    activateRelease(sid, serverId, deployId, name)
  )

  // ---- nginx
  ipcMain.handle('nginx:status', (_e, sid: string) => nginx.status(sid))
  ipcMain.handle('nginx:sites', (_e, sid: string) => nginx.listSites(sid))
  ipcMain.handle('nginx:read', (_e, sid: string, path: string) => nginx.readConf(sid, path))
  ipcMain.handle('nginx:save', (_e, sid: string, path: string, content: string) =>
    logged(sid, 'nginx save', path, () => nginx.saveConf(sid, path, content), (r) => r.ok)
  )
  ipcMain.handle('nginx:create', (_e, sid: string, name: string, content: string) =>
    logged(sid, 'nginx create site', name, () => nginx.createSite(sid, name, content), (r) => r.ok)
  )
  ipcMain.handle('nginx:setEnabled', (_e, sid: string, site: NginxSite, enable: boolean) =>
    logged(sid, enable ? 'nginx enable site' : 'nginx disable site', site.name, () => nginx.setEnabled(sid, site, enable), (r) => r.ok)
  )
  ipcMain.handle('nginx:delete', (_e, sid: string, site: NginxSite) =>
    logged(sid, 'nginx delete site', site.name, () => nginx.deleteSite(sid, site), (r) => r.ok)
  )
  ipcMain.handle('nginx:control', (_e, sid: string, action: string) =>
    action === 'test' ? nginx.control(sid, action) : logged(sid, `nginx ${action}`, undefined, () => nginx.control(sid, action), (r) => r.ok)
  )
  ipcMain.handle('nginx:certs', (_e, sid: string) => nginx.certificates(sid))
  ipcMain.handle('nginx:issueCert', (_e, sid: string, domains: string[], email: string) => nginx.issueCertificate(sid, domains, email))
  ipcMain.handle('nginx:renewCerts', (_e, sid: string, force?: boolean) => nginx.renewCertificates(sid, force))

  // ---- services: systemd, cron, docker
  ipcMain.handle('svc:list', (_e, sid: string) => services.listServices(sid))
  ipcMain.handle('svc:action', (_e, sid: string, unit: string, action: string) => services.serviceAction(sid, unit, action))
  ipcMain.handle('svc:status', (_e, sid: string, unit: string) => services.serviceStatus(sid, unit))
  ipcMain.handle('svc:journal', (_e, sid: string, unit: string, lines: number) => services.journal(sid, unit, lines))
  ipcMain.handle('sys:ports', (_e, sid: string) => services.listPorts(sid))
  ipcMain.handle('sys:processes', (_e, sid: string) => services.listProcesses(sid))
  ipcMain.handle('sys:kill', (_e, sid: string, pid: number, force: boolean) => services.killProcess(sid, pid, force))
  ipcMain.handle('cron:read', (_e, sid: string) => services.readCrontab(sid))
  ipcMain.handle('cron:write', (_e, sid: string, content: string) => services.writeCrontab(sid, content))
  ipcMain.handle('docker:list', (_e, sid: string) => services.dockerList(sid))
  ipcMain.handle('docker:action', (_e, sid: string, id: string, action: string) => services.dockerAction(sid, id, action))
  ipcMain.handle('docker:logs', (_e, sid: string, id: string, lines: number) => services.dockerLogs(sid, id, lines))
  ipcMain.handle('docker:compose', (_e, sid: string, project: string, files: string, action: string) =>
    services.composeAction(sid, project, files, action)
  )

  // ---- tunnels
  ipcMain.handle('tunnel:status', (_e, sid: string) => tunnels.status(sid))
  ipcMain.handle('tunnel:start', (e, sid: string, id: string) => tunnels.start(sid, id, e.sender))
  ipcMain.handle('tunnel:stop', (_e, sid: string, id: string) => tunnels.stop(sid, id))

  // ---- stats (dashboard)
  ipcMain.handle('stats:quick', (_e, sid: string) => quickStats(sid))

  // ---- sessions
  ipcMain.handle('ssh:connect', async (e, serverId: string) => {
    const info = await ssh.connect(serverId, e.sender)
    void tunnels.autoStart(info.sessionId, e.sender)
    void sync.resumeSyncs(info.sessionId, e.sender)
    return info
  })
  ipcMain.handle('ssh:reconnectNow', (_e, sessionId: string) => ssh.reconnectNow(sessionId))
  ipcMain.handle('ssh:disconnect', (_e, sessionId: string) => {
    nginx.forget(sessionId)
    ssh.disconnect(sessionId)
  })
  ipcMain.handle('ssh:exec', (_e, sessionId: string, command: string, cwd?: string) =>
    ssh.exec(sessionId, command, { cwd, timeoutMs: 300000 })
  )
  /** A command typed by the user (Run command, multi-server run): recorded in the history. */
  ipcMain.handle('ssh:run', (_e, sessionId: string, command: string, cwd?: string) =>
    logged(sessionId, 'run', `${cwd ? `[${cwd}] ` : ''}${command}`, () => ssh.exec(sessionId, command, { cwd, timeoutMs: 300000 }), (r) => r.code === 0)
  )
  ipcMain.handle('ssh:stream', (_e, sessionId: string, command: string) => ssh.startStream(sessionId, command))
  ipcMain.handle('ssh:stopChannel', (_e, sessionId: string, channelId: string) => ssh.stopChannel(sessionId, channelId))

  // ---- shell
  ipcMain.handle('shell:open', (_e, sessionId: string, cols: number, rows: number, cwd?: string) =>
    ssh.openShell(sessionId, cols, rows, cwd)
  )
  ipcMain.on('shell:write', (_e, sessionId: string, shellId: string, data: string) => ssh.shellWrite(sessionId, shellId, data))
  ipcMain.handle('termlog:start', (e, name: string, header: string) => termlog.startLog(e.sender, name, header))
  ipcMain.on('termlog:write', (_e, id: string, text: string) => termlog.writeLog(id, text))
  ipcMain.on('termlog:stop', (_e, id: string, footer?: string) => termlog.stopLog(id, footer))
  ipcMain.on('shell:resize', (_e, sessionId: string, shellId: string, cols: number, rows: number) =>
    ssh.shellResize(sessionId, shellId, cols, rows)
  )

  // ---- sftp
  ipcMain.handle('sftp:list', (_e, sessionId: string, path: string) => ssh.list(sessionId, path))
  ipcMain.handle('sftp:read', (_e, sessionId: string, path: string) => ssh.readFile(sessionId, path))
  ipcMain.handle('sftp:write', (_e, sessionId: string, path: string, content: string) =>
    logged(sessionId, 'save file', path, () => ssh.writeFile(sessionId, path, content))
  )
  ipcMain.handle('sftp:mkdir', (_e, sessionId: string, path: string) => logged(sessionId, 'new folder', path, () => ssh.mkdir(sessionId, path)))
  ipcMain.handle('sftp:rename', (_e, sessionId: string, from: string, to: string) =>
    logged(sessionId, 'rename', `${from} → ${to}`, () => ssh.rename(sessionId, from, to))
  )
  ipcMain.handle('sftp:remove', (_e, sessionId: string, path: string) => logged(sessionId, 'delete', path, () => ssh.remove(sessionId, path)))
  ipcMain.handle('sftp:chmod', (_e, sessionId: string, paths: string[], mode: number, recursive: boolean) => ssh.chmod(sessionId, paths, mode, recursive))
  ipcMain.handle('sftp:chown', (_e, sessionId: string, paths: string[], owner: string, recursive: boolean) =>
    ssh.chown(sessionId, paths, owner, recursive, (script) => runPriv(sessionId, script, 600000))
  )
  ipcMain.handle('sftp:archive', (_e, sessionId: string, dir: string, names: string[], name: string, format: 'tar.gz' | 'zip') =>
    ssh.archive(sessionId, dir, names, name, format)
  )
  ipcMain.handle('sftp:extract', (_e, sessionId: string, file: string, dest: string) => ssh.extract(sessionId, file, dest))
  ipcMain.handle('sftp:grep', (_e, sessionId: string, dir: string, text: string, opts: { regex?: boolean; caseSensitive?: boolean; include?: string }) =>
    ssh.grepFiles(sessionId, dir, text, opts)
  )
  ipcMain.handle('sftp:find', (_e, sessionId: string, dir: string, pattern: string) => ssh.findFiles(sessionId, dir, pattern))
  ipcMain.handle('sftp:dirSizes', (_e, sessionId: string, dir: string) => ssh.dirSizes(sessionId, dir))
  ipcMain.handle('sftp:retryFailed', (_e, transferId: string) => ssh.retryFailed(transferId))
  ipcMain.handle('edit:open', (e, sessionId: string, remotePath: string, app?: 'default' | 'vscode') =>
    edit.openExternal(sessionId, remotePath, app ?? store.settings().externalEditor, e.sender)
  )
  ipcMain.handle('edit:stop', (_e, id: string) => edit.stopWatch(id))
  ipcMain.handle('sftp:upload', async (_e, sessionId: string, localPaths: string[], remoteDir: string, policy?: ConflictPolicy) => {
    ssh.logActivity(sessionId, 'upload', `${localPaths.length} item(s) → ${remoteDir}`)
    const transferId = randomUUID()
    // Fire and forget: progress/errors are reported through `transfer:progress`.
    ssh.upload(sessionId, localPaths, remoteDir, transferId, policy).catch(() => undefined)
    return transferId
  })
  ipcMain.handle('sftp:download', async (e, sessionId: string, remotePath: string) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const name = remotePath.split('/').pop() || 'download'
    const res = win
      ? await dialog.showSaveDialog(win, { defaultPath: name })
      : await dialog.showSaveDialog({ defaultPath: name })
    if (res.canceled || !res.filePath) return null
    const transferId = randomUUID()
    const localPath = res.filePath
    ssh
      .download(sessionId, remotePath, localPath, transferId)
      .then(() => shell.showItemInFolder(localPath))
      .catch((err: Error) => {
        if (!e.sender.isDestroyed()) {
          e.sender.send('transfer:progress', { transferId, file: name, transferred: 0, total: 0, done: true, error: err.message })
        }
      })
    return transferId
  })

  ipcMain.handle('sftp:cancelTransfer', (_e, transferId: string) => ssh.cancelTransfer(transferId))
  ipcMain.handle('sftp:downloadTo', async (_e, sessionId: string, remotePaths: string[], localDir: string) => {
    ssh.logActivity(sessionId, 'download', `${remotePaths.join(', ')} → ${localDir}`)
    const transferId = randomUUID()
    ssh.downloadTo(sessionId, remotePaths, localDir, transferId).catch(() => undefined)
    return transferId
  })

  // ---- local filesystem (Files tab, local pane)
  ipcMain.handle('local:list', (_e, dir?: string) => local.list(dir))
  ipcMain.handle('local:mkdir', (_e, dir: string, name: string) => local.mkdir(dir, name))
  ipcMain.handle('local:reveal', (_e, p: string) => shell.showItemInFolder(p))
  ipcMain.handle('local:open', async (_e, p: string) => {
    if (!(await stat(p)).isDirectory()) throw new Error('Only folders can be opened')
    return shell.openPath(p)
  })

  // ---- pm2 / logs
  ipcMain.handle('pm2:list', (_e, sessionId: string) => ssh.pm2List(sessionId))
  ipcMain.handle('pm2:action', (_e, sessionId: string, action: string, target?: string, flags?: string[]) =>
    logged(sessionId, `pm2 ${action}`, target, () => ssh.pm2Action(sessionId, action, target, flags), (r) => r.code === 0)
  )
  ipcMain.handle('pm2:batch', (_e, sessionId: string, action: string, names: string[], flags?: string[]) =>
    logged(sessionId, `pm2 ${action}`, names.join(', '), () => ssh.pm2Batch(sessionId, action, names, flags), (r) => r.results.every((x) => x.ok))
  )
  ipcMain.handle('pm2:health', (_e, sessionId: string) => pm2tools.pm2Health(sessionId))
  ipcMain.handle('pm2:startup', (_e, sessionId: string) => logged(sessionId, 'pm2 startup', undefined, () => pm2tools.pm2Startup(sessionId), (r) => r.code === 0))
  ipcMain.handle('pm2:installLogrotate', (_e, sessionId: string) =>
    logged(sessionId, 'pm2 install pm2-logrotate', undefined, () => pm2tools.pm2InstallLogrotate(sessionId), (r) => r.code === 0)
  )
  ipcMain.handle('metrics:apps', (_e, serverId: string, sinceMs: number, only?: string) => metrics.appHistory(serverId, sinceMs, only))
  ipcMain.handle('logs:search', (_e, sessionId: string, opts: LogSearchOptions) => ssh.logSearch(sessionId, opts))
  ipcMain.handle('logs:tail', (_e, sessionId: string, file: string, lines: number) => ssh.logTail(sessionId, file, lines))
  ipcMain.handle('logs:follow', (_e, sessionId: string, files: string[], lines: number) => ssh.logFollow(sessionId, files, lines))

  // ---- local dialogs
  ipcMain.handle('dialog:openFiles', async (e, opts: { directories?: boolean }) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const props: ('openFile' | 'openDirectory' | 'multiSelections')[] = [opts?.directories ? 'openDirectory' : 'openFile', 'multiSelections']
    const res = win ? await dialog.showOpenDialog(win, { properties: props }) : await dialog.showOpenDialog({ properties: props })
    return res.canceled ? [] : res.filePaths
  })
}
