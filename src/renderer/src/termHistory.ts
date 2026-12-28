import type { IMarker, Terminal } from '@xterm/xterm'

/** Lines that look like they carry a secret are not kept. */
const SECRET = /\b(password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\b\S*\s*[=:]|\bmysql(dump)?\b.*\s-p\S|\bsshpass\b|\bAuthorization:/i

/** Whether a command line is worth keeping in the history. */
export function keepCommand(raw: string): boolean {
  // A leading space means "keep this out of history", as bash's HISTCONTROL=ignorespace does.
  if (/^\s/.test(raw)) return false
  const cmd = raw.trim()
  if (cmd.length < 2 || cmd.length > 2000) return false
  // A line continued on the next one: only its first part is visible here.
  if (cmd.endsWith('\\')) return false
  return !SECRET.test(cmd)
}

interface Line {
  /** Follows the line as the buffer scrolls and trims; disposed when it leaves the scrollback. */
  marker: IMarker
  /** What was on the line before the first key: the shell prompt. Empty when unknown. */
  prompt: string
  /** The line was redrawn (Ctrl+L) or edited in a way that cannot be read back reliably. */
  broken: boolean
}

/**
 * Picks out the command lines typed in a terminal, so they can be kept per server.
 *
 * Keystrokes alone cannot say what was run (Tab completion, ↑ recall and Ctrl+R all happen in the
 * shell), so the line is read back from the screen: on the first key the prompt in front of the
 * cursor is noted, and once the shell has echoed Enter, the text after that prompt is the command.
 * Full-screen programs (vim, htop…) and lines typed with echo off (passwords) give nothing.
 */
export function commandTracker(term: Terminal, onCommand: (cmd: string) => void): { input: (d: string) => void; output: () => void; dispose: () => void } {
  let current: Line | null = null
  let pending: Line | null = null

  const drop = (l: Line | null): void => l?.marker.dispose()

  /** The text of a logical line: the marked row and the rows it wrapped onto. */
  const read = (l: Line): { text: string; end: number } | null => {
    if (l.marker.isDisposed || l.marker.line < 0) return null
    // Markers live in the normal buffer, also while a full-screen program shows the other one.
    const b = term.buffer.normal
    let y = l.marker.line
    let text = b.getLine(y)?.translateToString(false) ?? ''
    while (b.getLine(y + 1)?.isWrapped) text += b.getLine(++y)!.translateToString(false)
    return { text: text.replace(/\s+$/, ''), end: y }
  }

  const commit = (l: Line): void => {
    const r = read(l)
    drop(l)
    if (!r || l.broken || !l.prompt.trim()) return
    let rest: string
    if (r.text.startsWith(l.prompt)) rest = r.text.slice(l.prompt.length)
    else if (r.text.startsWith(l.prompt.trimEnd())) rest = r.text.slice(l.prompt.trimEnd().length).replace(/^ /, '')
    else return // the prompt changed under us (Ctrl+R search, a program asking something…)
    if (keepCommand(rest)) onCommand(rest.trim())
  }

  return {
    /** A chunk the user typed or pasted, as sent to the shell. */
    input(d: string): void {
      const b = term.buffer.active
      if (b.type === 'alternate') {
        drop(current)
        current = null
        return
      }
      // Ctrl+C, Ctrl+D, Ctrl+G: the line is abandoned.
      if (d === '\x03' || d === '\x04' || d === '\x07') {
        drop(current)
        current = null
        return
      }
      if (!current) {
        const marker = term.registerMarker(0)
        if (!marker) return
        current = { marker, prompt: b.getLine(b.baseY + b.cursorY)?.translateToString(false, 0, b.cursorX) ?? '', broken: false }
      }
      if (d === '\x0c') current.broken = true // Ctrl+L redraws the line at the top
      if (d.includes('\r')) {
        drop(pending)
        pending = current
        current = null
      }
    },
    /** Shell output was written to the screen: once the shell moved past the line, read it. */
    output(): void {
      if (!pending) return
      const r = read(pending)
      if (!r) {
        drop(pending)
        pending = null
        return
      }
      const b = term.buffer.normal
      if (term.buffer.active.type === 'alternate' || b.baseY + b.cursorY > r.end) {
        const l = pending
        pending = null
        commit(l)
      }
    },
    dispose(): void {
      drop(current)
      drop(pending)
    }
  }
}
