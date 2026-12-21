import { app, BrowserWindow, powerMonitor, systemPreferences } from 'electron'
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LockConfig } from '../shared/types'

/**
 * App lock: a password (or Touch ID) is asked when the app starts and after some idle minutes, so
 * someone at an unlocked computer cannot use the saved servers. Kept apart from the other settings:
 * turning it off needs the password.
 */
interface Stored {
  enabled: boolean
  minutes: number
  touchId: boolean
  hash?: string
  salt?: string
}

const file = (): string => join(app.getPath('userData'), 'lock.json')
let locked = false

function read(): Stored {
  try {
    const d = JSON.parse(readFileSync(file(), 'utf8')) as Partial<Stored>
    return { enabled: !!d.enabled && !!d.hash, minutes: Number(d.minutes) || 15, touchId: !!d.touchId, hash: d.hash, salt: d.salt }
  } catch {
    return { enabled: false, minutes: 15, touchId: false }
  }
}

function write(s: Stored): void {
  const tmp = file() + '.tmp'
  writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 })
  renameSync(tmp, file())
}

const hash = (pw: string, salt: string): string => scryptSync(pw, salt, 32).toString('hex')

function verify(s: Stored, pw: string): boolean {
  if (!s.hash || !s.salt) return false
  const a = Buffer.from(hash(pw, s.salt), 'hex')
  const b = Buffer.from(s.hash, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export const canTouchId = (): boolean => process.platform === 'darwin' && systemPreferences.canPromptTouchID()

export function config(): LockConfig {
  const s = read()
  return { enabled: s.enabled, minutes: s.minutes, touchId: s.touchId && canTouchId(), canTouchId: canTouchId(), locked }
}

function broadcast(): void {
  for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('lock:state', locked)
}

export function isLocked(): boolean {
  return locked
}

export function lockNow(): void {
  if (!read().enabled || locked) return
  locked = true
  broadcast()
}

export function unlock(pw: string): boolean {
  if (!locked) return true
  if (!verify(read(), pw)) return false
  locked = false
  broadcast()
  return true
}

export async function unlockTouchId(): Promise<boolean> {
  if (!locked) return true
  if (!read().touchId || !canTouchId()) return false
  try {
    await systemPreferences.promptTouchID('unlock ServerHub')
  } catch {
    return false
  }
  locked = false
  broadcast()
  return true
}

/** Turn the lock on, or change the password (the current one is needed when there is one). */
export function setPassword(current: string, next: string): void {
  const s = read()
  if (s.hash && !verify(s, current)) throw new Error('The current password is wrong')
  if (next.length < 4) throw new Error('Use at least 4 characters')
  const salt = randomBytes(16).toString('hex')
  write({ ...s, enabled: true, hash: hash(next, salt), salt })
}

export function disable(current: string): void {
  const s = read()
  if (s.hash && !verify(s, current)) throw new Error('The password is wrong')
  write({ enabled: false, minutes: s.minutes, touchId: false })
}

export function setOptions(o: { minutes?: number; touchId?: boolean }): LockConfig {
  const s = read()
  write({ ...s, minutes: o.minutes !== undefined ? Math.max(1, Math.min(240, Math.round(o.minutes))) : s.minutes, touchId: o.touchId ?? s.touchId })
  return config()
}

/** Locked from the start when enabled; again after the idle time, when the screen locks or the computer sleeps. */
export function startLock(): void {
  locked = existsSync(file()) && read().enabled
  setInterval(() => {
    const s = read()
    if (s.enabled && !locked && powerMonitor.getSystemIdleTime() >= s.minutes * 60) lockNow()
  }, 15_000)
  powerMonitor.on('lock-screen', lockNow)
  powerMonitor.on('suspend', lockNow)
}
