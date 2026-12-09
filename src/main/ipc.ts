import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { DeployProfile, LogSearchOptions, NginxSite, ServerProfileInput, Snippet } from '../shared/types'
import { activateRelease, cancelDeploy, listReleases, previewDeploy, startDeploy } from './deploy'
import * as nginx from './nginx'
import * as ssh from './ssh'
import * as local from './local'
import * as sshconfig from './sshconfig'
import { store } from './store'

export function registerIpc(): void {
  // ---- server profiles
  ipcMain.handle('servers:list', () => store.list())
  ipcMain.handle('servers:save', (_e, input: ServerProfileInput) => store.upsert(input))
  ipcMain.handle('servers:remove', (_e, id: string) => store.remove(id))
  ipcMain.handle('servers:scanSshConfig', (_e, path?: string) => sshconfig.scan(path))
  ipcMain.handle('dialog:pickSshConfig', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts: Electron.OpenDialogOptions = { defaultPath: sshconfig.defaultConfigPath(), properties: ['openFile', 'showHiddenFiles'] }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return res.canceled ? null : res.filePaths[0]
  })
  ipcMain.handle('servers:setExtras', (_e, id: string, extras: { deploys?: DeployProfile[]; snippets?: Snippet[] }) =>
    store.setExtras(id, extras)
  )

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
  ipcMain.handle('nginx:save', (_e, sid: string, path: string, content: string) => nginx.saveConf(sid, path, content))
  ipcMain.handle('nginx:create', (_e, sid: string, name: string, content: string) => nginx.createSite(sid, name, content))
  ipcMain.handle('nginx:setEnabled', (_e, sid: string, site: NginxSite, enable: boolean) => nginx.setEnabled(sid, site, enable))
  ipcMain.handle('nginx:delete', (_e, sid: string, site: NginxSite) => nginx.deleteSite(sid, site))
  ipcMain.handle('nginx:control', (_e, sid: string, action: string) => nginx.control(sid, action))

  // ---- sessions
  ipcMain.handle('ssh:connect', (e, serverId: string) => ssh.connect(serverId, e.sender))
  ipcMain.handle('ssh:disconnect', (_e, sessionId: string) => {
    nginx.forget(sessionId)
    ssh.disconnect(sessionId)
  })
  ipcMain.handle('ssh:exec', (_e, sessionId: string, command: string, cwd?: string) =>
    ssh.exec(sessionId, command, { cwd, timeoutMs: 300000 })
  )
  ipcMain.handle('ssh:stream', (_e, sessionId: string, command: string) => ssh.startStream(sessionId, command))
  ipcMain.handle('ssh:stopChannel', (_e, sessionId: string, channelId: string) => ssh.stopChannel(sessionId, channelId))

  // ---- shell
  ipcMain.handle('shell:open', (_e, sessionId: string, cols: number, rows: number, cwd?: string) =>
    ssh.openShell(sessionId, cols, rows, cwd)
  )
  ipcMain.on('shell:write', (_e, sessionId: string, shellId: string, data: string) => ssh.shellWrite(sessionId, shellId, data))
  ipcMain.on('shell:resize', (_e, sessionId: string, shellId: string, cols: number, rows: number) =>
    ssh.shellResize(sessionId, shellId, cols, rows)
  )

  // ---- sftp
  ipcMain.handle('sftp:list', (_e, sessionId: string, path: string) => ssh.list(sessionId, path))
  ipcMain.handle('sftp:read', (_e, sessionId: string, path: string) => ssh.readFile(sessionId, path))
  ipcMain.handle('sftp:write', (_e, sessionId: string, path: string, content: string) => ssh.writeFile(sessionId, path, content))
  ipcMain.handle('sftp:mkdir', (_e, sessionId: string, path: string) => ssh.mkdir(sessionId, path))
  ipcMain.handle('sftp:rename', (_e, sessionId: string, from: string, to: string) => ssh.rename(sessionId, from, to))
  ipcMain.handle('sftp:remove', (_e, sessionId: string, path: string) => ssh.remove(sessionId, path))
  ipcMain.handle('sftp:upload', async (_e, sessionId: string, localPaths: string[], remoteDir: string) => {
    const transferId = randomUUID()
    // Fire and forget: progress/errors are reported through `transfer:progress`.
    ssh.upload(sessionId, localPaths, remoteDir, transferId).catch(() => undefined)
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
  ipcMain.handle('sftp:downloadTo', async (e, sessionId: string, remotePaths: string[], localDir: string) => {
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
    ssh.pm2Action(sessionId, action, target, flags)
  )
  ipcMain.handle('pm2:batch', (_e, sessionId: string, action: string, names: string[], flags?: string[]) =>
    ssh.pm2Batch(sessionId, action, names, flags)
  )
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
