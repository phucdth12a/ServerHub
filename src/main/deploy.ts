import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { posix } from 'node:path'
import type { WebContents } from 'electron'
import type { DeployEvent, DeployHistoryEntry, DeployPreview, DeployProfile, DeployStep, ExecResult, ReleaseList, StepStatus } from '../shared/types'
import * as ssh from './ssh'
import { store } from './store'

interface Run extends ssh.Cancellable {
  owner: WebContents
  sessionId: string
}

const runs = new Map<string, Run>()
const RELEASE_RE = /^[\w.-]+$/

function getProfile(serverId: string, deployId: string): DeployProfile {
  const p = store.list().find((s) => s.id === serverId)?.deploys?.find((d) => d.id === deployId)
  if (!p) throw new Error('Deploy profile not found')
  return p
}

/**
 * Run a command on this machine. GUI apps on macOS start with a minimal PATH (no nvm, no
 * Homebrew), so on POSIX we go through the user's interactive login shell to get their real PATH.
 */
function runLocal(command: string, cwd: string, onData: (s: string) => void, token: ssh.Cancellable): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    if (process.platform === 'win32') {
      child = spawn(command, { cwd, shell: true, windowsHide: true })
    } else {
      const sh = process.env.SHELL || '/bin/bash'
      child = spawn(sh, ['-ilc', command], { cwd, detached: true, env: { ...process.env, CI: '1', FORCE_COLOR: '0' } })
    }
    token.onCancel = () => {
      if (!child.pid) return
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'])
      else {
        try {
          process.kill(-child.pid, 'SIGTERM') // whole process group
        } catch {
          child.kill('SIGTERM')
        }
      }
    }
    child.stdout?.on('data', (d: Buffer) => onData(d.toString('utf8')))
    child.stderr?.on('data', (d: Buffer) => onData(d.toString('utf8')))
    child.on('error', reject)
    child.on('close', (code) => {
      token.onCancel = undefined
      resolve(token.cancelled ? null : code)
    })
  })
}

function releaseName(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function cleanRel(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '')
}

// ---------------------------------------------------------------- delete sync

/**
 * Files on the server (inside the uploaded scope) that no longer exist locally.
 * Excluded names are never touched, so `.env`, `node_modules`, uploads etc. stay put.
 */
async function computeDeletions(sessionId: string, p: DeployProfile, local: ssh.TreeFile[]): Promise<string[]> {
  const exclude = (p.exclude ?? []).map((e) => e.trim()).filter(Boolean)
  const names = exclude.filter((e) => !e.includes('/'))
  const prune = names.length ? `\\( ${names.map((n) => `-name ${ssh.q(n)}`).join(' -o ')} \\) -prune -o ` : ''
  const r = await ssh.exec(sessionId, `cd ${ssh.q(p.remoteDir)} 2>/dev/null || exit 0; find . ${prune}\\( -type f -o -type l \\) -print0`, {
    timeoutMs: 120000
  })
  if (r.code !== 0) throw new Error(`Cannot list ${p.remoteDir}: ${r.stderr.trim()}`)
  const res = exclude.map(ssh.globToRegExp)
  const isExcluded = (rel: string): boolean => {
    const parts = rel.split('/')
    return res.some((re) => re.test(rel) || parts.some((seg) => re.test(seg)))
  }
  const roots = (p.include ?? []).map(cleanRel).filter(Boolean)
  const inScope = (rel: string): boolean => !roots.length || roots.some((root) => rel === root || rel.startsWith(root + '/'))
  const have = new Set(local.map((f) => f.rel))
  // NUL-separated: a file name containing a newline can't be split into a different path.
  return r.stdout
    .split('\0')
    .map((l) => l.replace(/^\.\//, ''))
    .filter((rel) => rel && rel !== '.' && !rel.startsWith('/') && !rel.split('/').includes('..'))
    .filter((rel) => inScope(rel) && !have.has(rel) && !isExcluded(rel))
    .sort()
}

async function deleteRemote(sessionId: string, root: string, rels: string[]): Promise<void> {
  for (let i = 0; i < rels.length; i += 100) {
    const batch = rels.slice(i, i + 100).map((r) => ssh.q(r))
    const r = await ssh.exec(sessionId, `cd ${ssh.q(root)} && rm -f -- ${batch.join(' ')}`)
    if (r.code !== 0) throw new Error(`Delete failed: ${r.stderr.trim()}`)
  }
}

export async function previewDeploy(sessionId: string, serverId: string, deployId: string): Promise<DeployPreview> {
  const p = getProfile(serverId, deployId)
  if (p.source === 'git') return { files: 0, bytes: 0, deletions: [], git: `${p.gitRepo}${p.gitRef ? ` @ ${p.gitRef}` : ''}` }
  const tree = await ssh.collectTree(p.localDir, p.include ?? [], p.exclude ?? [])
  const preview: DeployPreview = { files: tree.files.length, bytes: tree.files.reduce((a, f) => a + f.size, 0), deletions: [] }
  if ((p.strategy ?? 'inplace') === 'inplace' && p.deleteRemoved) {
    try {
      preview.deletions = await computeDeletions(sessionId, p, tree.files)
    } catch (e) {
      preview.warning = (e as Error).message
    }
  }
  return preview
}

// ---------------------------------------------------------------- releases

export async function listReleases(sessionId: string, serverId: string, deployId: string): Promise<ReleaseList> {
  const p = getProfile(serverId, deployId)
  const base = ssh.q(p.remoteDir)
  const r = await ssh.exec(sessionId, `ls -1 ${base}/releases 2>/dev/null | sort -r; echo "@@CURRENT"; readlink ${base}/current 2>/dev/null || true`)
  const [list, cur] = r.stdout.split('@@CURRENT')
  return {
    releases: list.split('\n').map((x) => x.trim()).filter((x) => RELEASE_RE.test(x)),
    current: cur.trim() ? posix.basename(cur.trim()) : null
  }
}

/** Point `current` at an existing release (rollback / roll forward), then run the PM2 action. */
export async function activateRelease(sessionId: string, serverId: string, deployId: string, name: string): Promise<ExecResult> {
  const p = getProfile(serverId, deployId)
  const { releases } = await listReleases(sessionId, serverId, deployId)
  if (!RELEASE_RE.test(name) || !releases.includes(name)) throw new Error(`Release ${name} not found`)
  const r = await ssh.exec(sessionId, `cd ${ssh.q(p.remoteDir)} && ln -sfn ${ssh.q('releases/' + name)} current && echo "current -> releases/${name}"`)
  ssh.logActivity(sessionId, 'activate release', `${p.name}: ${name}`, r.code === 0)
  if (r.code !== 0 || !p.pm2Target || p.pm2Action === 'none') return r
  const pm = await ssh.pm2Action(sessionId, p.pm2Action ?? 'reload', p.pm2Target, ['--update-env'])
  return { stdout: r.stdout + pm.stdout, stderr: r.stderr + pm.stderr, code: pm.code }
}

// ---------------------------------------------------------------- run

export function cancelDeploy(runId: string): void {
  const r = runs.get(runId)
  if (!r) return
  r.cancelled = true
  r.onCancel?.()
}

export function deployHistory(serverId: string): DeployHistoryEntry[] {
  return store.deployHistory(serverId)
}

/** Deploys running now (of one session, or all), for the close warnings. */
export function activeDeploys(sessionId?: string): number {
  let n = 0
  for (const r of runs.values()) if (!sessionId || r.sessionId === sessionId) n++
  return n
}

/** A git URL or path we are willing to pass to `git clone` (no options smuggled in). */
function checkGit(p: DeployProfile): void {
  if (!p.gitRepo?.trim() || p.gitRepo.trim().startsWith('-')) throw new Error('Set the git repository URL')
  if (p.gitRef && !/^[\w./-]+$/.test(p.gitRef)) throw new Error('Invalid branch or tag name')
}

/** Shell that fetches the repository into dir: a fresh shallow clone, or an update of an existing checkout. */
function gitFetchScript(p: DeployProfile, dir: string, fresh: boolean): string {
  const repo = ssh.q(p.gitRepo!.trim())
  const ref = p.gitRef?.trim()
  const d = ssh.q(dir)
  const clone = `git clone --depth 1 ${ref ? `--branch ${ssh.q(ref)} ` : ''}${repo} ${d}`
  const lines = ['command -v git >/dev/null 2>&1 || { echo "git is not installed on the server"; exit 3; }', 'export GIT_TERMINAL_PROMPT=0']
  if (fresh) lines.push(`mkdir -p "$(dirname ${d})"`, clone)
  else
    lines.push(
      `if [ -d ${d}/.git ]; then`,
      `  cd ${d}`,
      `  git remote set-url origin ${repo}`,
      ref ? `  git fetch --depth 1 origin ${ssh.q(ref)}` : '  git fetch --depth 1 origin',
      ref ? '  git reset --hard FETCH_HEAD' : '  git reset --hard "origin/$(git rev-parse --abbrev-ref HEAD)"',
      `elif [ ! -e ${d} ] || [ -z "$(ls -A ${d} 2>/dev/null)" ]; then`,
      `  mkdir -p "$(dirname ${d})"`,
      `  ${clone}`,
      'else',
      `  echo "${dir} exists but is not a git checkout. Empty it or use the releases strategy."; exit 4`,
      'fi'
    )
  lines.push(`cd ${d} && echo "commit: $(git log -1 --format='%h %s (%an, %cr)')"`)
  return lines.join('\n')
}

/** curl (or wget) the URL from the server until it answers 2xx/3xx or the time is up. */
function healthScript(url: string, seconds: number): string {
  const tries = Math.max(1, Math.ceil(seconds / 3))
  return [
    `U=${ssh.q(url)}`,
    `for i in $(seq 1 ${tries}); do`,
    '  if command -v curl >/dev/null 2>&1; then',
    `    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$U")`,
    '  else',
    `    code=$(wget -q -S -O /dev/null -T 5 "$U" 2>&1 | awk '/HTTP\\//{c=$2} END{print c}')`,
    '  fi',
    '  case "$code" in 2*|3*) echo "HTTP $code from $U"; exit 0 ;; esac',
    `  echo "attempt $i/${tries}: HTTP \${code:-no answer}"`,
    '  sleep 2',
    'done',
    'exit 1'
  ].join('\n')
}

export async function startDeploy(sessionId: string, serverId: string, deployId: string, owner: WebContents): Promise<string> {
  const profile = getProfile(serverId, deployId)
  const runId = randomUUID()
  const run: Run = { owner, cancelled: false, sessionId }
  runs.set(runId, run)
  execute(sessionId, profile, runId, run).finally(() => runs.delete(runId))
  return runId
}

async function execute(sessionId: string, p: DeployProfile, runId: string, run: Run): Promise<void> {
  const emit = (e: Omit<DeployEvent, 'runId'>): void => {
    if (!run.owner.isDestroyed()) run.owner.send('deploy:event', { runId, ...e } satisfies DeployEvent)
  }
  const log = (text: string): void => emit({ type: 'log', text })
  const step = (s: DeployStep, status: StepStatus): void => emit({ type: 'step', step: s, status })
  const checkCancel = (): void => {
    if (run.cancelled) throw new Error('Cancelled')
  }
  const started = Date.now()
  let current: DeployStep | null = null
  const begin = (s: DeployStep, title: string): void => {
    current = s
    step(s, 'running')
    log(`\n━━ ${title}\n`)
  }
  const releases = p.strategy === 'releases'
  const git = p.source === 'git'
  const name = releaseName()
  let previousRelease: string | null = null
  let commit = ''
  let rolledBack = false
  const releaseDir = posix.join(p.remoteDir, 'releases', name)
  const targetDir = releases ? releaseDir : p.remoteDir
  let releaseCreated = false

  const record = (ok: boolean, error?: string): void => {
    try {
      const serverId = ssh.sessionServerId(sessionId)
      store.addDeployHistory(serverId, {
        id: runId,
        deployId: p.id,
        name: p.name,
        startedAt: started,
        ms: Date.now() - started,
        ok,
        error,
        release: releases ? name : undefined,
        source: git ? `git ${p.gitRepo}${p.gitRef ? ` @ ${p.gitRef}` : ''}${commit ? ` · ${commit}` : ''}` : p.localDir,
        rolledBack
      })
      ssh.logActivity(sessionId, 'deploy', `${p.name}${error ? `: ${error}` : ''}`, ok)
    } catch {
      /* session gone */
    }
  }

  /** Run a script on the server with live output; throws on failure. */
  const remote = async (script: string, cwd: string, what: string): Promise<void> => {
    const code = await ssh.execStream(sessionId, script, cwd, (t) => log(t.replace(/\r\n/g, '\n')), run)
    checkCancel()
    if (code !== 0) throw new Error(`${what} failed (exit code ${code})`)
  }

  try {
    if (git) checkGit(p)
    if (releases) {
      const cur = await ssh.exec(sessionId, `readlink ${ssh.q(posix.join(p.remoteDir, 'current'))} 2>/dev/null || true`)
      const prev = posix.basename(cur.stdout.trim())
      previousRelease = RELEASE_RE.test(prev) ? prev : null
    }

    // 1. local build (git deploys build on the server, in the remote commands)
    if (p.localBuild?.trim() && !git) {
      begin('build', `Local build: ${p.localBuild} (in ${p.localDir})`)
      await fsp.access(p.localDir).catch(() => {
        throw new Error(`Local folder not found: ${p.localDir}`)
      })
      const code = await runLocal(p.localBuild, p.localDir, log, run)
      checkCancel()
      if (code !== 0) throw new Error(`Local build failed (exit code ${code})`)
      step('build', 'ok')
    } else step('build', 'skipped')

    // 2. upload, or fetch the code with git on the server
    if (git) {
      begin('upload', `git ${releases ? 'clone' : 'pull'} ${p.gitRepo}${p.gitRef ? ` (${p.gitRef})` : ''} → ${targetDir}`)
      releaseCreated = releases
      let fetched = ''
      const code = await ssh.execStream(sessionId, gitFetchScript(p, targetDir, releases), undefined, (t) => {
        fetched += t
        log(t.replace(/\r\n/g, '\n'))
      }, run)
      checkCancel()
      if (code !== 0) throw new Error(`git failed (exit code ${code}). For a private repository, the server needs a deploy key with access.`)
      commit = /commit: (.*)/.exec(fetched)?.[1]?.trim() ?? ''
    }
    const tree: { files: ssh.TreeFile[]; dirs: string[] } = git ? { files: [], dirs: [] } : await ssh.collectTree(p.localDir, p.include ?? [], p.exclude ?? [])
    if (!git) {
      begin('upload', `Upload ${p.localDir} → ${targetDir}`)
      if (!tree.files.length) throw new Error('Nothing to upload (check the include / exclude lists)')
      const bytes = tree.files.reduce((a, f) => a + f.size, 0)
      log(`${tree.files.length} files, ${(bytes / 1024 / 1024).toFixed(2)} MB\n`)
      const t0 = Date.now()
      releaseCreated = releases
      await ssh.uploadTree(sessionId, tree, targetDir, (transferred, total, file) => emit({ type: 'progress', transferred, total, text: file }), run)
      checkCancel()
      log(`Uploaded in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`)
    }
    if (!releases && p.deleteRemoved && !git) {
      const gone = await computeDeletions(sessionId, p, tree.files)
      if (gone.length) {
        log(`Deleting ${gone.length} file(s) that no longer exist locally:\n${gone.slice(0, 50).map((g) => `  - ${g}`).join('\n')}${gone.length > 50 ? `\n  … and ${gone.length - 50} more` : ''}\n`)
        await deleteRemote(sessionId, p.remoteDir, gone)
      } else log('No stale files to delete\n')
    }

    // Shared paths: keep them in remoteDir/shared and symlink into the new release.
    if (releases && p.sharedPaths?.length) {
      const base = p.remoteDir
      const lines = p.sharedPaths.map(cleanRel).filter(Boolean).map((sp) => {
        const shared = ssh.q(posix.join(base, 'shared', sp))
        const inRel = ssh.q(posix.join(releaseDir, sp))
        return [
          `mkdir -p "$(dirname ${shared})" "$(dirname ${inRel})"`,
          // First deploy: seed shared/ from the uploaded copy if there is one.
          `if [ ! -e ${shared} ] && [ -e ${inRel} ]; then mv ${inRel} ${shared}; fi`,
          `[ -e ${shared} ] || echo ${ssh.q(`warning: shared/${sp} does not exist yet, create it on the server`)}`,
          `rm -rf ${inRel} && ln -s ${shared} ${inRel} && echo ${ssh.q(`linked ${sp} -> shared/${sp}`)}`
        ].join('\n')
      })
      await remote(lines.join('\n'), base, 'Linking shared paths')
    }
    step('upload', 'ok')

    // 3. remote commands, run as one script with `set -e` so the first failure stops it
    const cmds = (p.remoteCommands ?? '').trim()
    if (cmds) {
      begin('remote', `On server (in ${targetDir})`)
      const script = `set -e\n${cmds
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => `echo ${ssh.q('$ ' + l.trim())}\n${l}`)
        .join('\n')}`
      await remote(script, targetDir, 'Remote command')
      step('remote', 'ok')
    } else step('remote', 'skipped')

    // 4. switch release
    if (releases) {
      begin('switch', `Activate release ${name}`)
      const keep = Math.max(1, Math.min(50, p.keepReleases ?? 5))
      await remote(
        [
          `ln -sfn ${ssh.q('releases/' + name)} current`,
          `echo "current -> releases/${name}"`,
          `cd releases`,
          `cur=$(basename "$(readlink ../current)")`,
          `for r in $(ls -1 | sort -r | tail -n +${keep + 1}); do [ "$r" != "$cur" ] && rm -rf -- "$r" && echo "removed old release $r"; done; true`
        ].join('\n'),
        p.remoteDir,
        'Switching release'
      )
      releaseCreated = false // it is live now, never clean it up
      step('switch', 'ok')
    } else step('switch', 'skipped')

    // 5. pm2
    if (p.pm2Action && p.pm2Action !== 'none' && p.pm2Target) {
      begin('pm2', `pm2 ${p.pm2Action} ${p.pm2Target}`)
      const r = await ssh.pm2Action(sessionId, p.pm2Action, p.pm2Target, ['--update-env'])
      log(r.stdout + r.stderr)
      if (r.code !== 0) throw new Error(`pm2 ${p.pm2Action} failed (exit code ${r.code})`)
      step('pm2', 'ok')
    } else step('pm2', 'skipped')

    // 6. health check, with automatic rollback for releases
    if (p.healthUrl?.trim()) {
      begin('health', `Health check ${p.healthUrl}`)
      const code = await ssh.execStream(sessionId, healthScript(p.healthUrl.trim(), p.healthTimeout ?? 30), undefined, (t) => log(t), run)
      checkCancel()
      if (code !== 0) {
        if (releases && p.autoRollback && previousRelease) {
          log(`\nHealth check failed: rolling back to ${previousRelease}\n`)
          const rb = await activateRelease(sessionId, ssh.sessionServerId(sessionId), p.id, previousRelease)
          log(rb.stdout + rb.stderr)
          rolledBack = rb.code === 0
          throw new Error(rolledBack ? `Health check failed; rolled back to ${previousRelease}` : 'Health check failed and the rollback failed too')
        }
        throw new Error('Health check failed')
      }
      step('health', 'ok')
    } else step('health', 'skipped')

    log(`\n✔ Deploy finished in ${((Date.now() - started) / 1000).toFixed(1)}s\n`)
    emit({ type: 'done', ok: true })
    record(true)
  } catch (e) {
    const msg = (e as Error).message
    record(false, msg)
    if (current) step(current, 'failed')
    // A release that never went live is useless: remove it so it can't be activated by mistake.
    if (releaseCreated) {
      await ssh.exec(sessionId, `rm -rf -- ${ssh.q(releaseDir)}`).catch(() => undefined)
      log(`\nRemoved unfinished release ${name}; the live version was not changed.`)
    }
    log(`\n✖ ${msg}\n`)
    emit({ type: 'done', ok: false, error: msg })
  }
}
