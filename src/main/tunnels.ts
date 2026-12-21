import { createServer, type Server, type Socket } from 'node:net'
import type { WebContents } from 'electron'
import type { TunnelSpec, TunnelStatus } from '../shared/types'
import * as ssh from './ssh'
import { store } from './store'

/**
 * Local port forwarding (ssh -L): a listener on 127.0.0.1:localPort whose connections are carried over
 * the session's SSH connection to remoteHost:remotePort as seen from the server.
 *
 * Tunnels belong to a session. They survive a reconnect (each new connection uses the live client) and
 * stop when the session is closed.
 */
interface Running {
  spec: TunnelSpec
  server: Server
  sockets: Set<Socket>
  owner: WebContents
  error?: string
}

/** sessionId → tunnel id → running tunnel */
const running = new Map<string, Map<string, Running>>()

function statusOf(r: Running | undefined, id: string, error?: string): TunnelStatus {
  return { id, running: !!r, connections: r?.sockets.size ?? 0, error: error ?? r?.error }
}

function push(sessionId: string, owner: WebContents, st: TunnelStatus): void {
  if (!owner.isDestroyed()) owner.send('tunnel:status', sessionId, st)
}

function specOf(sessionId: string, tunnelId: string): TunnelSpec {
  const server = store.list().find((s) => s.id === ssh.sessionServerId(sessionId))
  const spec = server?.tunnels?.find((t) => t.id === tunnelId)
  if (!spec) throw new Error('Tunnel not found')
  return spec
}

export function status(sessionId: string): TunnelStatus[] {
  const m = running.get(sessionId)
  return [...(m?.values() ?? [])].map((r) => statusOf(r, r.spec.id))
}

export async function start(sessionId: string, tunnelId: string, owner: WebContents): Promise<TunnelStatus> {
  const spec = specOf(sessionId, tunnelId)
  const m = running.get(sessionId) ?? new Map<string, Running>()
  running.set(sessionId, m)
  if (m.has(tunnelId)) return statusOf(m.get(tunnelId), tunnelId)

  const sockets = new Set<Socket>()
  const server = createServer((sock) => {
    sockets.add(sock)
    const r = m.get(tunnelId)
    if (r) push(sessionId, owner, statusOf(r, tunnelId))
    const done = (): void => {
      if (!sockets.delete(sock)) return
      const cur = m.get(tunnelId)
      if (cur) push(sessionId, owner, statusOf(cur, tunnelId))
    }
    sock.on('close', done)
    sock.on('error', () => sock.destroy())
    let client
    try {
      client = ssh.clientOf(sessionId)
    } catch {
      sock.destroy() // reconnecting: the app on this side sees a refused connection and retries
      return
    }
    client.forwardOut(sock.remoteAddress ?? '127.0.0.1', sock.remotePort ?? 0, spec.remoteHost, spec.remotePort, (err, ch) => {
      if (err) {
        const cur = m.get(tunnelId)
        if (cur) {
          cur.error = `${spec.remoteHost}:${spec.remotePort}: ${err.message}`
          push(sessionId, owner, statusOf(cur, tunnelId))
        }
        sock.destroy()
        return
      }
      const cur = m.get(tunnelId)
      if (cur?.error) {
        cur.error = undefined
        push(sessionId, owner, statusOf(cur, tunnelId))
      }
      sock.pipe(ch).pipe(sock)
      ch.on('close', () => sock.destroy())
      ch.on('error', () => sock.destroy())
      sock.on('close', () => ch.close())
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) =>
      reject(new Error(e.code === 'EADDRINUSE' ? `Port ${spec.localPort} is already in use on this computer` : e.message))
    )
    // Loopback only: a tunnel must never be reachable from the network.
    server.listen(spec.localPort, '127.0.0.1', () => resolve())
  })
  server.on('error', () => undefined)
  const r: Running = { spec, server, sockets, owner }
  m.set(tunnelId, r)
  ssh.logActivity(sessionId, 'tunnel start', `localhost:${spec.localPort} → ${spec.remoteHost}:${spec.remotePort}`, true)
  const st = statusOf(r, tunnelId)
  push(sessionId, owner, st)
  return st
}

export function stop(sessionId: string, tunnelId: string): TunnelStatus {
  const m = running.get(sessionId)
  const r = m?.get(tunnelId)
  if (r) {
    m!.delete(tunnelId)
    r.server.close()
    for (const s of r.sockets) s.destroy()
    push(sessionId, r.owner, statusOf(undefined, tunnelId))
  }
  return statusOf(undefined, tunnelId)
}

export function stopAll(sessionId: string): void {
  for (const id of [...(running.get(sessionId)?.keys() ?? [])]) stop(sessionId, id)
  running.delete(sessionId)
}

/** Start the tunnels marked "start automatically". Failures are reported as status, not thrown. */
export async function autoStart(sessionId: string, owner: WebContents): Promise<void> {
  const server = store.list().find((s) => s.id === ssh.sessionServerId(sessionId))
  for (const t of server?.tunnels ?? []) {
    if (!t.autoStart) continue
    try {
      await start(sessionId, t.id, owner)
    } catch (e) {
      push(sessionId, owner, statusOf(undefined, t.id, (e as Error).message))
    }
  }
}

/** Active tunnels and their open connections, for the quit warning. */
export function activeCount(sessionId?: string): { tunnels: number; connections: number } {
  let tunnels = 0
  let connections = 0
  for (const [sid, m] of running)
    for (const r of m.values()) {
      if (sessionId && sid !== sessionId) continue
      tunnels++
      connections += r.sockets.size
    }
  return { tunnels, connections }
}

ssh.sessionEvents.on('ended', (sessionId: string) => stopAll(sessionId))
