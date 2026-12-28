import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type {
  ActivityEntry,
  AppSettings,
  BusySummary,
  AlertChannels,
  AlertEntry,
  AppMetricPoint,
  AuthorizedKey,
  Pm2Health,
  LockConfig,
  ServerHealth,
  BackupEvent,
  BackupProfileInput,
  BackupRun,
  ChannelKind,
  FirewallStatus,
  MetricPoint,
  SiteStatus,
  SyncStatus,
  UpdatesInfo,
  ConflictPolicy,
  ConnectionTest,
  KeySetupResult,
  LocalKey,
  PortInfo,
  ProcessInfo,
  CertInfo,
  DeployHistoryEntry,
  DockerContainer,
  DockerProject,
  FindResult,
  GrepHit,
  QuickStats,
  ServiceUnit,
  SessionState,
  TunnelSpec,
  TunnelStatus,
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
    /** Connect with these settings (saved or not), run one command, disconnect. */
    duplicate: (id: string): Promise<ServerProfile> => ipcRenderer.invoke('servers:duplicate', id),
    test: (p: ServerProfileInput): Promise<ConnectionTest> => ipcRenderer.invoke('servers:test', p),
    remove: (id: string): Promise<void> => ipcRenderer.invoke('servers:remove', id),
    /** Hosts from ~/.ssh/config (or another config file). */
    scanSshConfig: (path?: string): Promise<SshConfigScan> => ipcRenderer.invoke('servers:scanSshConfig', path),
    pickSshConfig: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickSshConfig'),
    setExtras: (id: string, extras: { deploys?: DeployProfile[]; snippets?: Snippet[]; tunnels?: TunnelSpec[] }): Promise<ServerProfile | undefined> =>
      ipcRenderer.invoke('servers:setExtras', id, extras),
    /** Save the server list (without secrets) to a file the user picks. */
    exportFile: (): Promise<{ path: string; count: number } | null> => ipcRenderer.invoke('servers:export'),
    importFile: (): Promise<{ added: number; skipped: number } | null> => ipcRenderer.invoke('servers:import')
  },

  app: {
    setLang: (lang: string): void => ipcRenderer.send('app:setLang', lang),
    readClipboard: (): Promise<string> => ipcRenderer.invoke('clipboard:read'),
    settings: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
    saveSettings: (patch: Partial<AppSettings>): Promise<AppSettings> => ipcRenderer.invoke('settings:save', patch),
    activity: (serverId?: string, limit?: number): Promise<ActivityEntry[]> => ipcRenderer.invoke('activity:list', serverId, limit),
    busy: (sessionId?: string): Promise<BusySummary> => ipcRenderer.invoke('app:busy', sessionId),
    alerts: (): Promise<AlertEntry[]> => ipcRenderer.invoke('alerts:list'),
    clearAlerts: (): Promise<void> => ipcRenderer.invoke('alerts:clear'),
    onAlert: (cb: (a: { title: string; body: string; sessionId?: string; kind?: AlertEntry['kind'] }) => void) =>
      on<[{ title: string; body: string; sessionId?: string; kind?: AlertEntry['kind'] }]>('alert', cb),
    onFocusSession: (cb: (sid: string) => void) => on<[string]>('app:focusSession', cb)
  },

  stats: {
    quick: (sid: string): Promise<QuickStats> => ipcRenderer.invoke('stats:quick', sid)
  },

  lock: {
    config: (): Promise<LockConfig> => ipcRenderer.invoke('lock:config'),
    now: (): Promise<void> => ipcRenderer.invoke('lock:now'),
    unlock: (pw: string): Promise<boolean> => ipcRenderer.invoke('lock:unlock', pw),
    touchId: (): Promise<boolean> => ipcRenderer.invoke('lock:touchId'),
    setPassword: (current: string, next: string): Promise<void> => ipcRenderer.invoke('lock:setPassword', current, next),
    disable: (current: string): Promise<void> => ipcRenderer.invoke('lock:disable', current),
    options: (o: { minutes?: number; touchId?: boolean }): Promise<LockConfig> => ipcRenderer.invoke('lock:options', o),
    onState: (cb: (locked: boolean) => void) => on<[boolean]>('lock:state', cb)
  },

  metrics: {
    history: (serverId: string, sinceMs: number): Promise<MetricPoint[]> => ipcRenderer.invoke('metrics:history', serverId, sinceMs),
    /** Per PM2 app: CPU and memory, one point a minute while connected. */
    apps: (serverId: string, sinceMs: number, only?: string): Promise<Record<string, AppMetricPoint[]>> => ipcRenderer.invoke('metrics:apps', serverId, sinceMs, only)
  },

  channels: {
    test: (kind: ChannelKind, channels: AlertChannels): Promise<void> => ipcRenderer.invoke('channels:test', kind, channels)
  },

  uptime: {
    status: (): Promise<Record<string, SiteStatus>> => ipcRenderer.invoke('uptime:status'),
    check: (id: string): Promise<SiteStatus> => ipcRenderer.invoke('uptime:check', id),
    onStatus: (cb: (s: SiteStatus) => void) => on<[SiteStatus]>('uptime:status', cb)
  },

  health: {
    get: (): Promise<ServerHealth> => ipcRenderer.invoke('health:get'),
    onChange: (cb: (h: ServerHealth) => void) => on<[ServerHealth]>('health', cb)
  },
  backup: {
    save: (serverId: string, list: BackupProfileInput[]): Promise<ServerProfile | undefined> => ipcRenderer.invoke('backup:save', serverId, list),
    run: (serverId: string, id: string): Promise<BackupRun> => ipcRenderer.invoke('backup:run', serverId, id),
    runs: (serverId: string): Promise<BackupRun[]> => ipcRenderer.invoke('backup:runs', serverId),
    files: (serverId: string, id: string): Promise<{ path: string; name: string; size: number; mtime: number }[]> => ipcRenderer.invoke('backup:files', serverId, id),
    restore: (serverId: string, id: string, file: string): Promise<{ ok: boolean; error?: string; output?: string }> =>
      ipcRenderer.invoke('backup:restore', serverId, id, file),
    onEvent: (cb: (e: BackupEvent) => void) => on<[BackupEvent]>('backup:event', cb)
  },

  sync: {
    start: (sid: string, localDir: string, remoteDir: string, ignore: string[], initial: boolean): Promise<{ status: SyncStatus; transferId?: string }> =>
      ipcRenderer.invoke('sync:start', sid, localDir, remoteDir, ignore, initial),
    stop: (id: string): Promise<void> => ipcRenderer.invoke('sync:stop', id),
    status: (sid: string): Promise<SyncStatus[]> => ipcRenderer.invoke('sync:status', sid),
    onEvent: (cb: (s: SyncStatus) => void) => on<[SyncStatus]>('sync:event', cb)
  },

  system: {
    firewall: (sid: string): Promise<FirewallStatus> => ipcRenderer.invoke('fw:status', sid),
    firewallAdd: (sid: string, action: string, port: string, proto: string, from: string): Promise<NginxResult> =>
      ipcRenderer.invoke('fw:add', sid, action, port, proto, from),
    firewallDelete: (sid: string, num: number): Promise<NginxResult> => ipcRenderer.invoke('fw:delete', sid, num),
    firewallEnable: (sid: string, on: boolean): Promise<NginxResult> => ipcRenderer.invoke('fw:enable', sid, on),
    updates: (sid: string): Promise<UpdatesInfo> => ipcRenderer.invoke('updates:check', sid),
    runUpdates: (sid: string, manager: string, what: 'refresh' | 'upgrade'): Promise<NginxResult> => ipcRenderer.invoke('updates:run', sid, manager, what),
    reboot: (sid: string): Promise<void> => ipcRenderer.invoke('sys:reboot', sid)
  },

  tunnels: {
    status: (sid: string): Promise<TunnelStatus[]> => ipcRenderer.invoke('tunnel:status', sid),
    start: (sid: string, id: string): Promise<TunnelStatus> => ipcRenderer.invoke('tunnel:start', sid, id),
    stop: (sid: string, id: string): Promise<TunnelStatus> => ipcRenderer.invoke('tunnel:stop', sid, id),
    onStatus: (cb: (sid: string, st: TunnelStatus) => void) => on<[string, TunnelStatus]>('tunnel:status', cb)
  },

  keys: {
    /** Private keys in ~/.ssh. */
    list: (): Promise<LocalKey[]> => ipcRenderer.invoke('keys:list'),
    /** New ed25519 key in ~/.ssh; returns its path. */
    generate: (label: string, passphrase?: string): Promise<string> => ipcRenderer.invoke('keys:generate', label, passphrase),
    /** Install the key on a password server and switch it to key login. */
    setup: (serverId: string, keyPath: string, passphrase: string | undefined, keepPasswordForSudo: boolean): Promise<KeySetupResult> =>
      ipcRenderer.invoke('keys:setup', serverId, keyPath, passphrase, keepPasswordForSudo),
    /** ~/.ssh/authorized_keys of the SSH user on the server. */
    authorized: (sid: string): Promise<AuthorizedKey[]> => ipcRenderer.invoke('keys:authorized', sid),
    /** Resolves false when the key was there already. */
    authorize: (sid: string, line: string): Promise<boolean> => ipcRenderer.invoke('keys:authorize', sid, line),
    /** Add one of this computer's keys (a path from list()). */
    authorizeLocal: (sid: string, keyPath: string): Promise<boolean> => ipcRenderer.invoke('keys:authorizeLocal', sid, keyPath),
    revoke: (sid: string, fingerprint: string, label: string): Promise<void> => ipcRenderer.invoke('keys:revoke', sid, fingerprint, label)
  },

  services: {
    list: (sid: string): Promise<{ available: boolean; units: ServiceUnit[] }> => ipcRenderer.invoke('svc:list', sid),
    action: (sid: string, unit: string, action: string): Promise<NginxResult> => ipcRenderer.invoke('svc:action', sid, unit, action),
    status: (sid: string, unit: string): Promise<string> => ipcRenderer.invoke('svc:status', sid, unit),
    journal: (sid: string, unit: string, lines: number): Promise<string> => ipcRenderer.invoke('svc:journal', sid, unit, lines),
    ports: (sid: string): Promise<{ ports: PortInfo[]; withProcesses: boolean }> => ipcRenderer.invoke('sys:ports', sid),
    processes: (sid: string): Promise<ProcessInfo[]> => ipcRenderer.invoke('sys:processes', sid),
    kill: (sid: string, pid: number, force: boolean): Promise<NginxResult> => ipcRenderer.invoke('sys:kill', sid, pid, force),
    readCron: (sid: string): Promise<string> => ipcRenderer.invoke('cron:read', sid),
    writeCron: (sid: string, content: string): Promise<NginxResult> => ipcRenderer.invoke('cron:write', sid, content)
  },

  docker: {
    list: (sid: string): Promise<{ available: boolean; containers: DockerContainer[]; projects: DockerProject[]; error?: string }> =>
      ipcRenderer.invoke('docker:list', sid),
    action: (sid: string, id: string, action: string): Promise<NginxResult> => ipcRenderer.invoke('docker:action', sid, id, action),
    logs: (sid: string, id: string, lines: number): Promise<string> => ipcRenderer.invoke('docker:logs', sid, id, lines),
    compose: (sid: string, project: string, files: string, action: string): Promise<NginxResult> =>
      ipcRenderer.invoke('docker:compose', sid, project, files, action)
  },

  edit: {
    /** Open a server file in a desktop editor; saving uploads it back. Returns the watch id. */
    open: (sid: string, remotePath: string, app?: 'default' | 'vscode'): Promise<string> => ipcRenderer.invoke('edit:open', sid, remotePath, app),
    stop: (id: string): Promise<void> => ipcRenderer.invoke('edit:stop', id),
    onEvent: (cb: (e: { id: string; sessionId: string; remotePath: string; status: string; error?: string; at: number }) => void) =>
      on<[{ id: string; sessionId: string; remotePath: string; status: string; error?: string; at: number }]>('edit:event', cb)
  },

  deploy: {
    start: (sid: string, serverId: string, deployId: string): Promise<string> => ipcRenderer.invoke('deploy:start', sid, serverId, deployId),
    cancel: (runId: string): Promise<void> => ipcRenderer.invoke('deploy:cancel', runId),
    onEvent: (cb: (e: DeployEvent) => void) => on<[DeployEvent]>('deploy:event', cb),
    preview: (sid: string, serverId: string, deployId: string): Promise<DeployPreview> => ipcRenderer.invoke('deploy:preview', sid, serverId, deployId),
    releases: (sid: string, serverId: string, deployId: string): Promise<ReleaseList> => ipcRenderer.invoke('deploy:releases', sid, serverId, deployId),
    activate: (sid: string, serverId: string, deployId: string, name: string): Promise<ExecResult> =>
      ipcRenderer.invoke('deploy:activate', sid, serverId, deployId, name),
    history: (serverId: string): Promise<DeployHistoryEntry[]> => ipcRenderer.invoke('deploy:history', serverId)
  },

  nginx: {
    status: (sid: string): Promise<NginxStatus> => ipcRenderer.invoke('nginx:status', sid),
    sites: (sid: string): Promise<NginxSite[]> => ipcRenderer.invoke('nginx:sites', sid),
    read: (sid: string, path: string): Promise<string> => ipcRenderer.invoke('nginx:read', sid, path),
    save: (sid: string, path: string, content: string): Promise<NginxResult> => ipcRenderer.invoke('nginx:save', sid, path, content),
    create: (sid: string, name: string, content: string): Promise<NginxResult> => ipcRenderer.invoke('nginx:create', sid, name, content),
    setEnabled: (sid: string, site: NginxSite, enable: boolean): Promise<NginxResult> => ipcRenderer.invoke('nginx:setEnabled', sid, site, enable),
    remove: (sid: string, site: NginxSite): Promise<NginxResult> => ipcRenderer.invoke('nginx:delete', sid, site),
    control: (sid: string, action: string): Promise<NginxResult> => ipcRenderer.invoke('nginx:control', sid, action),
    certs: (sid: string): Promise<{ installed: boolean; certs: CertInfo[]; output?: string }> => ipcRenderer.invoke('nginx:certs', sid),
    issueCert: (sid: string, domains: string[], email: string): Promise<NginxResult> => ipcRenderer.invoke('nginx:issueCert', sid, domains, email),
    renewCerts: (sid: string, force?: boolean): Promise<NginxResult> => ipcRenderer.invoke('nginx:renewCerts', sid, force)
  },

  ssh: {
    connect: (serverId: string): Promise<SessionInfo> => ipcRenderer.invoke('ssh:connect', serverId),
    disconnect: (sid: string): Promise<void> => ipcRenderer.invoke('ssh:disconnect', sid),
    exec: (sid: string, command: string, cwd?: string): Promise<ExecResult> => ipcRenderer.invoke('ssh:exec', sid, command, cwd),
    /** Like exec, for commands the user typed: recorded in the server's history. */
    run: (sid: string, command: string, cwd?: string): Promise<ExecResult> => ipcRenderer.invoke('ssh:run', sid, command, cwd),
    reconnectNow: (sid: string): Promise<void> => ipcRenderer.invoke('ssh:reconnectNow', sid),
    onState: (cb: (st: SessionState) => void) => on<[SessionState]>('session:state', cb),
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

  /** Terminal session logs: the file is chosen in a save dialog; the page only gets an id. */
  termlog: {
    start: (name: string, header: string): Promise<{ id: string; path: string } | null> => ipcRenderer.invoke('termlog:start', name, header),
    write: (id: string, text: string): void => ipcRenderer.send('termlog:write', id, text),
    stop: (id: string, footer?: string): void => ipcRenderer.send('termlog:stop', id, footer)
  },

  sftp: {
    list: (sid: string, path: string): Promise<{ path: string; entries: RemoteEntry[] }> => ipcRenderer.invoke('sftp:list', sid, path),
    read: (sid: string, path: string): Promise<string> => ipcRenderer.invoke('sftp:read', sid, path),
    /** A small binary file (image preview) as base64. */
    readBase64: (sid: string, path: string): Promise<string> => ipcRenderer.invoke('sftp:readBase64', sid, path),
    write: (sid: string, path: string, content: string): Promise<void> => ipcRenderer.invoke('sftp:write', sid, path, content),
    mkdir: (sid: string, path: string): Promise<void> => ipcRenderer.invoke('sftp:mkdir', sid, path),
    rename: (sid: string, from: string, to: string): Promise<void> => ipcRenderer.invoke('sftp:rename', sid, from, to),
    remove: (sid: string, path: string): Promise<void> => ipcRenderer.invoke('sftp:remove', sid, path),
    upload: (sid: string, localPaths: string[], remoteDir: string, policy?: ConflictPolicy): Promise<string> =>
      ipcRenderer.invoke('sftp:upload', sid, localPaths, remoteDir, policy),
    download: (sid: string, remotePath: string): Promise<string | null> => ipcRenderer.invoke('sftp:download', sid, remotePath),
    /** Download files/folders into a local folder without a save dialog. */
    downloadTo: (sid: string, remotePaths: string[], localDir: string): Promise<string> =>
      ipcRenderer.invoke('sftp:downloadTo', sid, remotePaths, localDir),
    cancelTransfer: (transferId: string): Promise<void> => ipcRenderer.invoke('sftp:cancelTransfer', transferId),
    /** Send again only the files that failed in a finished transfer. Returns the new transfer id. */
    retryFailed: (transferId: string): Promise<string> => ipcRenderer.invoke('sftp:retryFailed', transferId),
    chmod: (sid: string, paths: string[], mode: number, recursive: boolean): Promise<void> => ipcRenderer.invoke('sftp:chmod', sid, paths, mode, recursive),
    chown: (sid: string, paths: string[], owner: string, recursive: boolean): Promise<void> => ipcRenderer.invoke('sftp:chown', sid, paths, owner, recursive),
    archive: (sid: string, dir: string, names: string[], name: string, format: 'tar.gz' | 'zip'): Promise<string> =>
      ipcRenderer.invoke('sftp:archive', sid, dir, names, name, format),
    extract: (sid: string, file: string, dest: string): Promise<void> => ipcRenderer.invoke('sftp:extract', sid, file, dest),
    grep: (sid: string, dir: string, text: string, opts: { regex?: boolean; caseSensitive?: boolean; include?: string }): Promise<{ results: GrepHit[]; truncated: boolean }> =>
      ipcRenderer.invoke('sftp:grep', sid, dir, text, opts),
    find: (sid: string, dir: string, pattern: string): Promise<{ results: FindResult[]; truncated: boolean }> => ipcRenderer.invoke('sftp:find', sid, dir, pattern),
    dirSizes: (sid: string, dir: string): Promise<Record<string, number>> => ipcRenderer.invoke('sftp:dirSizes', sid, dir),
    onProgress: (cb: (p: TransferProgress) => void) => on<[TransferProgress]>('transfer:progress', cb)
  },

  pm2: {
    list: (sid: string): Promise<Pm2Process[]> => ipcRenderer.invoke('pm2:list', sid),
    action: (sid: string, action: string, target?: string, flags?: string[]): Promise<ExecResult> =>
      ipcRenderer.invoke('pm2:action', sid, action, target, flags),
    /** Same action on several apps, one after another. */
    batch: (sid: string, action: string, names: string[], flags?: string[]): Promise<Pm2BatchResult> =>
      ipcRenderer.invoke('pm2:batch', sid, action, names, flags),
    /** Saved list vs running apps, boot script, log rotation. */
    health: (sid: string): Promise<Pm2Health> => ipcRenderer.invoke('pm2:health', sid),
    startup: (sid: string): Promise<ExecResult> => ipcRenderer.invoke('pm2:startup', sid),
    installLogrotate: (sid: string): Promise<ExecResult> => ipcRenderer.invoke('pm2:installLogrotate', sid)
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
