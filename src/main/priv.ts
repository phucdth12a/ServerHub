import type { ExecResult, PrivMode } from '../shared/types'
import * as ssh from './ssh'
import { store } from './store'

const privCache = new Map<string, PrivMode>()

/** How to run root commands: as root, passwordless sudo, sudo with the saved password, or plain. */
export async function priv(sid: string): Promise<PrivMode> {
  const cached = privCache.get(sid)
  if (cached) return cached
  let mode: PrivMode = 'none'
  const id = await ssh.exec(sid, 'id -u; sudo -n true 2>/dev/null && echo SUDO_OK')
  if (id.stdout.trim().split('\n')[0] === '0') mode = 'root'
  else if (id.stdout.includes('SUDO_OK')) mode = 'sudo'
  else {
    const pw = password(sid)
    if (pw) {
      const t = await ssh.exec(sid, `sudo -S -p '' true 2>&1 && echo SUDO_OK`, { input: pw + '\n' })
      if (t.stdout.includes('SUDO_OK')) mode = 'sudo-password'
    }
  }
  privCache.set(sid, mode)
  return mode
}

function password(sid: string): string | undefined {
  const s = store.getWithSecrets(ssh.sessionServerId(sid))
  if (!s) return undefined
  // Key logins can store a separate sudo password.
  return s.authType === 'password' ? s.secret || s.sudoSecret : s.sudoSecret
}

/** Run a script as root when possible (see priv), else as the SSH user. */
/** `input` goes to the script's stdin (after the sudo password, which sudo reads line by line). */
export async function runPriv(sid: string, script: string, timeoutMs = 120000, input?: string): Promise<ExecResult> {
  const mode = await priv(sid)
  if (mode === 'sudo') return ssh.exec(sid, `sudo -n sh -c ${ssh.q(script)}`, { timeoutMs, input })
  if (mode === 'sudo-password') {
    return ssh.exec(sid, `sudo -S -p '' sh -c ${ssh.q(script)}`, { input: (password(sid) ?? '') + '\n' + (input ?? ''), timeoutMs })
  }
  return ssh.exec(sid, script, { timeoutMs, input })
}

export function forgetPriv(sid: string): void {
  privCache.delete(sid)
}
