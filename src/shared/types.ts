export type AuthType = 'password' | 'key'

/** Server profile as seen by the renderer. Secrets never leave the main process. */
export interface ServerProfile {
  id: string
  name: string
  host: string
  port: number
  username: string
  authType: AuthType
  /** Absolute path to a private key file on this machine (authType = key). */
  privateKeyPath?: string
  /** Whether a password / key passphrase is stored (encrypted). */
  hasSecret: boolean
  /** Whether a sudo password is stored (key logins). */
  hasSudoSecret?: boolean
  /** Directory opened first in the file browser. */
  defaultPath?: string
  /**
   * Shell snippet run before every command (e.g. `source ~/.nvm/nvm.sh`).
   * Needed because non-interactive SSH sessions often lack node/pm2 on PATH.
   */
  envSetup?: string
  group?: string
  /** Label color shown on the server, its tab and its terminal (see SERVER_COLORS). */
  color?: string
  /** Production: dangerous actions ask to type the server name. */
  production?: boolean
  /** SHA256 host key fingerprint pinned on first connect (trust on first use). */
  hostFingerprint?: string
  deploys?: DeployProfile[]
  snippets?: Snippet[]
  /** Saved server to hop through first (ProxyJump). */
  jumpServerId?: string
  /** Free-form notes: what the server is for, who to call… */
  notes?: string
  tunnels?: TunnelSpec[]
  /** Database backup jobs. */
  backups?: BackupProfile[]
}

/** A local port forwarded to host:port as seen from the server (ssh -L). */
export interface TunnelSpec {
  id: string
  name: string
  localPort: number
  remoteHost: string
  remotePort: number
  /** Start it whenever the server is connected. */
  autoStart?: boolean
}

export interface TunnelStatus {
  id: string
  running: boolean
  /** Open connections through the tunnel right now. */
  connections: number
  error?: string
}

/** Connection state pushed by the main process. */
export interface SessionState {
  sessionId: string
  state: 'connected' | 'reconnecting' | 'closed'
  attempt?: number
  /** ms until the next attempt (reconnecting). */
  retryIn?: number
  error?: string
}

/** One line of the per-server activity history. */
export interface ActivityEntry {
  at: number
  serverId: string
  action: string
  detail?: string
  ok?: boolean
}

export interface DeployHistoryEntry {
  id: string
  deployId: string
  name: string
  startedAt: number
  ms: number
  ok: boolean
  error?: string
  release?: string
  source?: string
  rolledBack?: boolean
}

/** App-wide settings (not per server). */
export interface AppSettings {
  alerts: {
    enabled: boolean
    /** Disk usage % that triggers an alert. */
    diskPercent: number
    /** Notify when a PM2 app is errored / stopped or restarts repeatedly. */
    pm2: boolean
    /** Notify when a connection drops. */
    connection: boolean
    /** Days before a TLS certificate expiry to warn. */
    certDays: number
  }
  globalSnippets: Snippet[]
  /** Ask before closing the app while servers are connected (tasks in progress always ask). */
  confirmCloseWithSessions: boolean
  /** Open files from the server in: the system's default app, or VS Code. */
  externalEditor: 'default' | 'vscode'
  /** On start, reconnect the servers that were open when the app was closed. */
  restoreSessions: boolean
  /** Where alerts are sent besides the desktop notification (stored encrypted). */
  channels: AlertChannels
  /** Websites checked from this computer. */
  sites: SiteCheck[]
}

export type ChannelKind = 'telegram' | 'slack' | 'discord' | 'webhook'
export interface AlertChannels {
  telegram?: { enabled: boolean; token: string; chatId: string }
  slack?: { enabled: boolean; url: string }
  discord?: { enabled: boolean; url: string }
  /** Generic: POSTs {title, body, at} as JSON. */
  webhook?: { enabled: boolean; url: string }
}

/** App lock, as the renderer sees it (the password hash stays in the main process). */
export interface LockConfig {
  enabled: boolean
  /** Lock after this many idle minutes. */
  minutes: number
  touchId: boolean
  canTouchId: boolean
  locked: boolean
}

/** A notification that was shown (kept for the alert history). */
export interface AlertEntry {
  at: number
  title: string
  body: string
  /** problem: something broke; recovered: it is fine again. */
  kind: 'problem' | 'recovered'
  serverId?: string
}

/** One sample of a server's load, taken every minute while it is connected. */
export interface MetricPoint {
  t: number
  cpu: number | null
  mem: number | null
  /** Fullest disk, %. */
  disk: number | null
  load: number | null
  /** Per PM2 app: [cpu %, memory bytes], instances added up. Stripped before sending charts of the server. */
  apps?: Record<string, [number, number]>
}

export interface SiteCheck {
  id: string
  name: string
  url: string
  /** Page must contain this text. */
  keyword?: string
  intervalSec: number
  enabled: boolean
}

export interface SiteStatus {
  id: string
  status: 'up' | 'down' | 'unknown'
  /** When the current status started. */
  since: number
  lastCheck: number
  ms?: number
  code?: number
  error?: string
  /** Recent checks, oldest first. */
  history: { t: number; ok: boolean; ms: number }[]
}

export interface BackupProfile {
  id: string
  name: string
  engine: 'mysql' | 'postgres' | 'mongodb'
  /** Empty: every database. */
  database: string
  user?: string
  hasPassword?: boolean
  /** As the SSH user, as root (sudo), or as the postgres system user. */
  runAs: 'user' | 'sudo' | 'postgres'
  /** Run inside this Docker container. */
  container?: string
  /** Folder on this computer. */
  localDir: string
  /** Backups kept in localDir (older ones deleted). */
  keep: number
  /** Daily at "HH:MM" (while the app runs; a missed one runs at the next start, a failed one is retried). Empty: manual only. */
  schedule?: string
}

export interface BackupProfileInput extends Omit<BackupProfile, 'hasPassword'> {
  /** '' clears, undefined keeps the stored one. */
  password?: string
}

/** Server id → problems to show next to it (disk full, PM2 errored, backup failed). */
export type ServerHealth = Record<string, string[]>

export interface BackupRun {
  profileId: string
  serverId: string
  at: number
  ok: boolean
  file?: string
  size?: number
  ms: number
  error?: string
  scheduled?: boolean
}

export interface BackupEvent {
  serverId: string
  profileId: string
  status: 'running' | 'done' | 'error'
  message?: string
  run?: BackupRun
}

/** A folder sync remembered across restarts. */
export interface SavedSync {
  serverId: string
  localDir: string
  remoteDir: string
  ignore: string[]
}

/** A local folder whose changes are uploaded to the server as they happen. */
export interface SyncStatus {
  id: string
  sessionId: string
  localDir: string
  remoteDir: string
  ignore: string[]
  running: boolean
  /** Files uploaded since it started. */
  uploaded: number
  lastFile?: string
  lastAt?: number
  error?: string
}

export interface FirewallRule {
  num: number
  to: string
  action: string
  dir: string
  from: string
}

export interface FirewallStatus {
  tool: 'ufw' | 'firewalld' | 'none'
  active: boolean
  rules: FirewallRule[]
  /** Full text (firewalld, or ufw verbose status). */
  raw: string
  /** Not root and sudo not available: nothing can be read or changed. */
  needRoot: boolean
  /** Port of this SSH connection (kept open when enabling the firewall). */
  sshPort?: number
}

export interface UpdatesInfo {
  manager: 'apt' | 'dnf' | 'yum' | 'apk' | 'none'
  packages: { name: string; version: string; security: boolean }[]
  /** When the package lists were last refreshed (apt). */
  lastRefresh?: number
  rebootRequired: boolean
  rebootPkgs: string[]
  error?: string
}

/** What is still running: shown before closing the app or a server tab. */
export interface BusySummary {
  transfers: number
  deploys: number
  tunnels: number
  tunnelConnections: number
  editing: number
  sessions: number
  /** Folder syncs running. */
  syncing: number
  backups: number
}

/** Light stats for dashboards and alerts. */
export interface QuickStats {
  cpu: number | null
  memUsed: number
  memTotal: number
  disks: { mount: string; used: number; size: number }[]
  load: string
  uptime: number
  pm2: { total: number; online: number; errored: number; stopped: number; restarts: number } | null
  /** Per PM2 app (not modules): [cpu %, memory bytes], instances added up. */
  pm2Apps?: Record<string, [number, number]>
  error?: string
}

export interface ServiceUnit {
  name: string
  load: string
  active: string
  sub: string
  description: string
  enabled?: string
}

export interface DockerContainer {
  id: string
  name: string
  image: string
  status: string
  state: string
  ports: string
  project?: string
}

export interface DockerProject {
  name: string
  status: string
  configFiles: string
}

export interface CertInfo {
  name: string
  domains: string[]
  expiry: string
  daysLeft: number | null
}

/** One matching line from a search inside files. */
export interface GrepHit {
  path: string
  line: number
  text: string
}

export interface FindResult {
  path: string
  type: 'dir' | 'file' | 'link' | 'other'
  size: number
}

/** A host found in ~/.ssh/config, resolved like `ssh` would. */
export interface SshConfigHost {
  alias: string
  host: string
  port: number
  user: string
  /** Private key to use (IdentityFile, else the first default key that exists). */
  identityFile?: string
  /** ok, missing file, needs a passphrase, unreadable, or no key at all (password login). */
  keyStatus: 'ok' | 'missing' | 'encrypted' | 'invalid' | 'none'
  /** ProxyJump / ProxyCommand value. */
  proxy?: string
  /** ProxyJump resolved to one host alias (or user@host:port) that can be imported as a jump server. */
  jump?: string
  /** A saved server with the same host, port and user. */
  existingId?: string
  existingName?: string
}

export interface SshConfigScan {
  path: string
  hosts: SshConfigHost[]
  error?: string
}

/** A saved command for a server (Run command → quick pick). */
export interface Snippet {
  id: string
  name: string
  command: string
}

/**
 * A per-server deploy recipe: optional local build, upload, optional remote commands, PM2 action.
 * Every step is optional so it fits API servers, build-on-server apps and static sites alike.
 */
export interface DeployProfile {
  id: string
  name: string
  /** Project folder on this machine. */
  localDir: string
  /** Runs locally in localDir before upload, e.g. `npm run build`. */
  localBuild?: string
  /** Paths inside localDir to upload (e.g. `dist`, `package.json`). Empty = whole folder. */
  include?: string[]
  /** Names or simple globs skipped anywhere in the tree (e.g. `node_modules`, `*.log`). */
  exclude?: string[]
  /** Destination folder on the server; contents of localDir land directly inside it. */
  remoteDir: string
  /** Shell lines run on the server in remoteDir after upload, e.g. `npm ci --omit=dev`. */
  remoteCommands?: string
  pm2Action?: 'reload' | 'restart' | 'none'
  pm2Target?: string
  /**
   * inplace: upload straight into remoteDir.
   * releases: upload into remoteDir/releases/<time>, then point remoteDir/current at it (rollback-able).
   */
  strategy?: 'inplace' | 'releases'
  /** releases: how many releases to keep (default 5). */
  keepReleases?: number
  /** releases: paths kept across releases in remoteDir/shared and symlinked into each release (e.g. .env, uploads). */
  sharedPaths?: string[]
  /** inplace: delete server files that no longer exist locally (inside the uploaded paths, never excluded ones). */
  deleteRemoved?: boolean
  /** Where the code comes from: this machine (default) or a git repository cloned on the server. */
  source?: 'local' | 'git'
  gitRepo?: string
  /** Branch or tag (default: the repository's default branch). */
  gitRef?: string
  /** URL checked from the server after deploy (curl), e.g. http://127.0.0.1:3000/health. */
  healthUrl?: string
  /** Seconds to keep retrying the health check (default 30). */
  healthTimeout?: number
  /** releases: point `current` back at the previous release if the health check fails. */
  autoRollback?: boolean
}

export interface DeployPreview {
  files: number
  bytes: number
  /** inplace + deleteRemoved: remote paths (relative to remoteDir) that would be deleted. */
  deletions: string[]
  /** Set when the remote folder could not be inspected. */
  warning?: string
  /** Git deploys: what will be fetched (nothing is uploaded). */
  git?: string
}

export interface ReleaseList {
  current: string | null
  releases: string[]
}

// ---------------------------------------------------------------- nginx

export type PrivMode = 'root' | 'sudo' | 'sudo-password' | 'none'

export interface NginxStatus {
  installed: boolean
  version: string
  active: boolean
  /** Folder that holds nginx.conf, e.g. /etc/nginx. */
  confDir: string
  /** Debian style sites-available/sites-enabled, or conf.d only. */
  layout: 'sites' | 'confd'
  priv: PrivMode
}

export interface NginxSite {
  name: string
  path: string
  kind: 'sites' | 'confd'
  enabled: boolean
  serverNames: string[]
  listen: string[]
  proxyPass: string[]
  root: string[]
}

export interface NginxResult {
  ok: boolean
  output: string
}

export type DeployStep = 'build' | 'upload' | 'remote' | 'switch' | 'pm2' | 'health'
export type StepStatus = 'pending' | 'running' | 'ok' | 'failed' | 'skipped'

export interface DeployEvent {
  runId: string
  type: 'log' | 'step' | 'progress' | 'done'
  step?: DeployStep
  status?: StepStatus
  text?: string
  /** upload progress */
  transferred?: number
  total?: number
  ok?: boolean
  error?: string
}

/** Payload used to create/update a profile. `secret` undefined = keep existing. */
export interface ServerProfileInput extends Omit<ServerProfile, 'id' | 'hasSecret' | 'hasSudoSecret' | 'hostFingerprint' | 'deploys' | 'snippets' | 'tunnels' | 'backups'> {
  id?: string
  secret?: string
  /** Password for sudo when logging in with a key ('' clears, undefined keeps). */
  sudoSecret?: string
  /** Host key fingerprint the user trusted in "Test connection": pinned if none is. */
  pinFingerprint?: string
  /** Pasted private key content (alternative to privateKeyPath). */
  privateKeyText?: string
}

export interface ExecResult {
  stdout: string
  stderr: string
  code: number | null
}

export interface RemoteEntry {
  name: string
  path: string
  type: 'dir' | 'file' | 'link' | 'other'
  size: number
  mtime: number
  mode: number
  permissions: string
}

export interface LocalEntry {
  name: string
  path: string
  type: 'dir' | 'file' | 'link' | 'other'
  size: number
  mtime: number
}

export interface LocalListing {
  path: string
  /** null at a filesystem root. */
  parent: string | null
  sep: '/' | '\\'
  entries: LocalEntry[]
}

export interface Pm2Process {
  pm_id: number
  name: string
  status: string
  cpu: number
  memory: number
  uptime: number | null
  restarts: number
  mode: string
  instances?: number
  cwd?: string
  script?: string
  outLog?: string
  errLog?: string
  version?: string
  namespace?: string
}

/** Whether pm2 survives a reboot and keeps its logs in check (PM2 tab banner). */
export interface Pm2Health {
  /** Apps running now (not pm2 modules). null when pm2 could not be read. */
  running: string[] | null
  /** Apps in the saved list (~/.pm2/dump.pm2) that `pm2 resurrect` restores after a reboot. null when unreadable. */
  saved: string[] | null
  /** `pm2 save` was never run. */
  neverSaved: boolean
  /** Running but not saved, and saved but not running. */
  unsaved: string[]
  missing: string[]
  /** Boot scripts made by `pm2 startup`, e.g. pm2-deploy (enabled). */
  startup: { name: string; enabled: boolean }[]
  /** pm2-logrotate module, or a /etc/logrotate.d/pm2-* file from `pm2 logrotate`. */
  logrotate: 'module' | 'system' | null
  /** Size of ~/.pm2/logs in bytes, null when unknown. */
  logBytes: number | null
  user: string
}

/** One minute of an app's usage (all its instances together). */
export interface AppMetricPoint {
  t: number
  cpu: number
  /** Bytes. */
  mem: number
}

/** A line of ~/.ssh/authorized_keys. */
export interface AuthorizedKey {
  type: string
  /** SHA256:… as `ssh-keygen -l` prints it. */
  fingerprint: string
  comment: string
  /** from="…", command="…", no-pty… */
  options: string
  /** The key ServerHub logs in with on this server. */
  current: boolean
}

export interface Pm2BatchResult {
  /** Per app: exit status of its pm2 command. */
  results: { name: string; ok: boolean }[]
  output: string
}

export interface LogSearchOptions {
  /** Individual log files. */
  files: string[]
  /** Folders to search; every file matching `glob` inside is searched. */
  dirs?: string[]
  /** Space-separated file name patterns for folders, e.g. "*.log *.gz". Default "*". */
  glob?: string
  /** Also search subfolders. */
  recursive?: boolean
  pattern: string
  regex?: boolean
  ignoreCase?: boolean
  context?: number
  maxResults?: number
  /** Also search rotated siblings of `files` (file.1, file-2024..., *.gz). */
  includeRotated?: boolean
}

export interface LogSearchResult {
  /** grep-style lines: `file:12:text` for matches, `file-12-text` for context. Oldest first. */
  output: string
  filesTotal: number
  filesSearched: number
  bytesSearched: number
  /** Enough results were found in newer files, so older files were skipped. */
  stoppedEarly: boolean
  tool: 'rg' | 'grep'
  error?: string
}

export interface TransferLogEntry {
  file: string
  size: number
  /** Time spent on this file. */
  ms: number
  error?: string
  /** Left alone: it already existed (upload with "skip" / "only newer"). */
  skipped?: boolean
}

export interface TransferProgress {
  transferId: string
  /** File most recently started (or finished). */
  file: string
  transferred: number
  total: number
  filesDone?: number
  filesTotal?: number
  /** Files being transferred right now. */
  active?: string[]
  /** Files finished since the previous event. */
  log?: TransferLogEntry[]
  done?: boolean
  error?: string
  cancelled?: boolean
  /** Files skipped because they already existed. */
  skipped?: number
}

/** A private key found in ~/.ssh. */
export interface LocalKey {
  path: string
  type: string
  comment: string
  /** Needs a passphrase. */
  encrypted: boolean
}

export interface KeySetupResult {
  ok: boolean
  /** The public key is in authorized_keys on the server. */
  installed: boolean
  /** Login with the key (failed: the server stays on password login). */
  test: ConnectionTest
}

/** A listening port on the server. */
export interface PortInfo {
  proto: 'tcp' | 'udp'
  port: number
  addresses: string[]
  /** Reachable from outside, or only from the server itself. */
  scope: 'public' | 'local'
  processes: { name: string; pid: number }[]
}

export interface ProcessInfo {
  pid: number
  user: string
  cpu: number
  mem: number
  /** Resident memory, bytes. */
  rss: number
  /** Running for, seconds. */
  elapsed: number
  command: string
}

/** What to do when an uploaded file already exists on the server. */
export type ConflictPolicy = 'overwrite' | 'skip' | 'newer' | 'rename'

/** Result of "Test connection" in the server form. */
export interface ConnectionTest {
  ok: boolean
  /** Time to connect and log in. */
  ms: number
  user?: string
  system?: string
  /** Root commands: logged in as root, passwordless sudo, or neither. */
  sudo?: 'root' | 'sudo' | 'none'
  /** Host key fingerprint seen, and whether it is not pinned yet (pin it on save). */
  fingerprint?: string
  newFingerprint?: boolean
  reason?: 'refused' | 'dns' | 'timeout' | 'unreachable' | 'auth' | 'key' | 'keyfile' | 'passphrase' | 'hostkey' | 'jump' | 'handshake' | 'other'
  detail?: string
}

export interface SessionInfo {
  sessionId: string
  serverId: string
  home: string
}

export interface HostKeyPrompt {
  serverId: string
  fingerprint: string
  /** Previously pinned fingerprint if this is a mismatch. */
  previous?: string
}
