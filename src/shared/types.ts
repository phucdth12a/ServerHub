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
  /** Directory opened first in the file browser. */
  defaultPath?: string
  /**
   * Shell snippet run before every command (e.g. `source ~/.nvm/nvm.sh`).
   * Needed because non-interactive SSH sessions often lack node/pm2 on PATH.
   */
  envSetup?: string
  group?: string
  /** SHA256 host key fingerprint pinned on first connect (trust on first use). */
  hostFingerprint?: string
  deploys?: DeployProfile[]
  snippets?: Snippet[]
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
  /** ProxyJump / ProxyCommand value: not supported by ServerHub yet. */
  proxy?: string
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
}

export interface DeployPreview {
  files: number
  bytes: number
  /** inplace + deleteRemoved: remote paths (relative to remoteDir) that would be deleted. */
  deletions: string[]
  /** Set when the remote folder could not be inspected. */
  warning?: string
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

export type DeployStep = 'build' | 'upload' | 'remote' | 'switch' | 'pm2'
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
export interface ServerProfileInput extends Omit<ServerProfile, 'id' | 'hasSecret' | 'hostFingerprint' | 'deploys' | 'snippets'> {
  id?: string
  secret?: string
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
