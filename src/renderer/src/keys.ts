/** Keyboard helpers: one spelling of shortcuts for both platforms. */

export const isMac = window.api.platform === 'darwin'

/** ⌘ on macOS, Ctrl elsewhere. */
export function mod(e: KeyboardEvent | React.KeyboardEvent): boolean {
  return isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
}

/** Does `e` match a combo like 'Mod+Shift+N', 'F2', 'Mod+Backspace' or 'Alt+ArrowUp'? */
export function matches(e: KeyboardEvent | React.KeyboardEvent, combo: string): boolean {
  const parts = combo.split('+')
  const key = parts.pop()!
  const want = new Set(parts)
  if (want.has('Mod') !== mod(e)) return false
  if (want.has('Shift') !== e.shiftKey || want.has('Alt') !== e.altKey) return false
  if (!want.has('Mod') && (e.metaKey || e.ctrlKey)) return false
  // Digits by physical key, so ⌥/Shift layouts still work.
  if (/^\d$/.test(key)) return e.code === `Digit${key}`
  if (['Period', 'Comma', 'Slash', 'BracketLeft', 'BracketRight'].includes(key)) return e.code === key
  return e.key.length === 1 ? e.key.toLowerCase() === key.toLowerCase() : e.key === key
}

const MAC_NAMES: Record<string, string> = { Period: '.', Comma: ',', Slash: '/', BracketLeft: '[', BracketRight: ']', Tab: '⇥', Mod: '⌘', Shift: '⇧', Alt: '⌥', Backspace: '⌫', Delete: '⌦', Enter: '↩', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc' }
const WIN_NAMES: Record<string, string> = { Period: '.', Comma: ',', Slash: '/', BracketLeft: '[', BracketRight: ']', Mod: 'Ctrl', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc', Backspace: 'Backspace' }

/** 'Mod+Shift+N' → '⇧⌘N' on macOS, 'Ctrl+Shift+N' elsewhere. */
export function fmtKey(combo: string): string {
  const parts = combo.split('+')
  if (isMac) {
    // macOS order: ⌃⌥⇧⌘ then the key.
    const order = ['Alt', 'Shift', 'Mod']
    const mods = order.filter((m) => parts.includes(m)).map((m) => MAC_NAMES[m])
    const key = parts.filter((p) => !order.includes(p)).map((p) => MAC_NAMES[p] ?? p.toUpperCase())
    return [...mods, ...key].join('')
  }
  return parts.map((p) => WIN_NAMES[p] ?? (p.length === 1 ? p.toUpperCase() : p)).join('+')
}

/** Typing in a field (or the terminal): single-key shortcuts must not fire. */
export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || !el.closest) return false
  if (el instanceof HTMLInputElement) return !['checkbox', 'radio', 'button', 'range'].includes(el.type)
  return !!el.closest('textarea, select, [contenteditable="true"], .xterm')
}
