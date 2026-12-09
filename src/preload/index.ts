import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type {
  DeployEvent,
  DeployPreview,
  DeployProfile,
  NginxResult,
  NginxSite,
  NginxStatus,
  ReleaseList,
  ExecResult,
  LocalListing,
  LogSearchOptions,
  LogSearchResult,
  Pm2BatchResult,
  Pm2Process,
  RemoteEntry,
  ServerProfile,
  ServerProfileInput,
  SessionInfo,
  Snippet,
  SshConfigScan,
  TransferProgress
} from '../shared/types'


function on<T extends unknown[]>(channel: string, cb: (...args: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, ...args: unknown[]): void => cb(...(args as T))
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api = {
  platform: process.platform,

  servers: {
    list: (): Promise<ServerProfile[]> => ipcRenderer.invoke('servers:list'),
    save: (p: ServerProfileInput): Promise<ServerProfile> => ipcRenderer.invoke('servers:save', p),
    remove: (id: string): Promise<void> => ipcRenderer.invoke('servers:remove', id),
    /** Hosts from ~/.ssh/config (or another config file). */
    scanSshConfig: (path?: string): Promise<SshConfigScan> => ipcRenderer.invoke('servers:scanSshConfig', path),
    pickSshConfig: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickSshConfig'),
    setExtras: (id: string, extras: { deploys?: DeployProfile[]; snippets?: Snippet[] }): Promise<ServerProfile | undefined> =>
      ipcRenderer.invoke('servers:setExtras', id, extras)
  },

  deploy: {
    start: (sid: string, serverId: string, deployId: string): Promise<string> => ipcRenderer.invoke('deploy:start', sid, serverId, deployId),
    cancel: (runId: string): Promise<void> => ipcRenderer.invoke('deploy:cancel', runId),
    onEvent: (cb: (e: DeployEvent) => void) => on<[DeployEvent]>('deploy:event', cb),
    preview: (sid: string, serverId: string, deployId: string): Promise<DeployPreview> => ipcRenderer.invoke('deploy:preview', sid, serverId, deployId),
    releases: (sid: string, serverId: string, deployId: string): Promise<ReleaseList> => ipcRenderer.invoke('deploy:releases', sid, serverId, deployId),
    activate: (sid: string, serverId: string, deployId: string, name: string): Promise<ExecResult> =>
      ipcRenderer.invoke('deploy:activate', sid, serverId, deployId, name)
  },

  nginx: {
    status: (sid: string): Promise<NginxStatus> => ipcRenderer.invoke('nginx:status', sid),
    sites: (sid: string): Promise<NginxSite[]> => ipcRenderer.invoke('nginx:sites', sid),
    read: (sid: string, path: string): Promise<string> => ipcRenderer.invoke('nginx:read', sid, path),
    save: (sid: string, path: string, content: string): Promise<NginxResult> => ipcRenderer.invoke('nginx:save', sid, path, content),
    create: (sid: string, name: string, content: string): Promise<NginxResult> => ipcRenderer.invoke('nginx:create', sid, name, content),
    setEnabled: (sid: string, site: NginxSite, enable: boolean): Promise<NginxResult> => ipcRenderer.invoke('nginx:setEnabled', sid, site, enable),
    remove: (sid: string, site: NginxSite): Promise<NginxResult> => ipcRenderer.invoke('nginx:delete', sid, site),
    control: (sid: string, action: string): Promise<NginxResult> => ipcRenderer.invoke('nginx:control', sid, action)
  },

  ssh: {
    connect: (serverId: string): Promise<SessionInfo> => ipcRenderer.invoke('ssh:connect', serverId),
    disconnect: (sid: string): Promise<void> => ipcRenderer.invoke('ssh:disconnect', sid),
    exec: (sid: string, command: string, cwd?: string): Promise<ExecResult> => ipcRenderer.invoke('ssh:exec', sid, command, cwd),
    stream: (sid: string, command: string): Promise<string> => ipcRenderer.invoke('ssh:stream', sid, command),
    stop: (sid: string, channelId: string): Promise<void> => ipcRenderer.invoke('ssh:stopChannel', sid, channelId),
    onClosed: (cb: (sid: string) => void) => on<[string]>('session:closed', cb),
    onStreamData: (cb: (id: string, data: string) => void) => on<[string, string]>('stream:data', cb),
    onStreamClosed: (cb: (id: string) => void) => on<[string]>('stream:closed', cb)
  },

  shell: {
    open: (sid: string, cols: number, rows: number, cwd?: string): Promise<string> => ipcRenderer.invoke('shell:open', sid, cols, rows, cwd),
    write: (sid: string, id: string, data: string): void => ipcRenderer.send('shell:write', sid, id, data),
    resize: (sid: string, id: string, cols: number, rows: number): void => ipcRenderer.send('shell:resize', sid, id, cols, rows),
    onData: (cb: (id: string, data: string) => void) => on<[string, string]>('shell:data', cb),
    onClosed: (cb: (id: string) => void) => on<[string]>('shell:closed', cb)
  },

  sftp: {
    list: (sid: string, path: string): Promise<{ path: string; entries: RemoteEntry[] }> => ipcRenderer.invoke('sftp:list', sid, path),
    read: (sid: string, path: string): Promise<string> => ipcRenderer.invoke('sftp:read', sid, path),
    write: (sid: string, path: string, content: string): Promise<void> => ipcRenderer.invoke('sftp:write', sid, path, content),
    mkdir: (sid: string, path: string): Promise<void> => ipcRenderer.invoke('sftp:mkdir', sid, path),
    rename: (sid: string, from: string, to: string): Promise<void> => ipcRenderer.invoke('sftp:rename', sid, from, to),
    remove: (sid: string, path: string): Promise<void> => ipcRenderer.invoke('sftp:remove', sid, path),
    upload: (sid: string, localPaths: string[], remoteDir: string): Promise<string> => ipcRenderer.invoke('sftp:upload', sid, localPaths, remoteDir),
    download: (sid: string, remotePath: string): Promise<string | null> => ipcRenderer.invoke('sftp:download', sid, remotePath),
    /** Download files/folders into a local folder without a save dialog. */
    downloadTo: (sid: string, remotePaths: string[], localDir: string): Promise<string> =>
      ipcRenderer.invoke('sftp:downloadTo', sid, remotePaths, localDir),
    cancelTransfer: (transferId: string): Promise<void> => ipcRenderer.invoke('sftp:cancelTransfer', transferId),
    onProgress: (cb: (p: TransferProgress) => void) => on<[TransferProgress]>('transfer:progress', cb)
  },

  pm2: {
    list: (sid: string): Promise<Pm2Process[]> => ipcRenderer.invoke('pm2:list', sid),
    action: (sid: string, action: string, target?: string, flags?: string[]): Promise<ExecResult> =>
      ipcRenderer.invoke('pm2:action', sid, action, target, flags),
    /** Same action on several apps, one after another. */
    batch: (sid: string, action: string, names: string[], flags?: string[]): Promise<Pm2BatchResult> =>
      ipcRenderer.invoke('pm2:batch', sid, action, names, flags)
  },

  logs: {
    search: (sid: string, opts: LogSearchOptions): Promise<LogSearchResult> => ipcRenderer.invoke('logs:search', sid, opts),
    tail: (sid: string, file: string, lines: number): Promise<ExecResult> => ipcRenderer.invoke('logs:tail', sid, file, lines),
    follow: (sid: string, files: string[], lines: number): Promise<string> => ipcRenderer.invoke('logs:follow', sid, files, lines)
  },

  local: {
    pick: (directories = false): Promise<string[]> => ipcRenderer.invoke('dialog:openFiles', { directories }),
    list: (dir?: string): Promise<LocalListing> => ipcRenderer.invoke('local:list', dir),
    mkdir: (dir: string, name: string): Promise<string> => ipcRenderer.invoke('local:mkdir', dir, name),
    reveal: (p: string): Promise<void> => ipcRenderer.invoke('local:reveal', p),
    open: (p: string): Promise<string> => ipcRenderer.invoke('local:open', p),
    /** Absolute path of a File dropped from the OS (replacement for the removed File.path). */
    pathOf: (file: File): string => webUtils.getPathForFile(file)
  }
}

export type Api = typeof api

contextBridge.exposeInMainWorld('api', api)
