import { useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react'
import { useT } from '../i18n'

/**
 * Select-all for a file pane: ⌘A / Ctrl+A selects every visible entry and Esc clears,
 * unless the user is typing in a field. Also provides the checkbox column.
 */
export function usePaneSelection(
  visiblePaths: string[],
  selected: Set<string>,
  setSelected: Dispatch<SetStateAction<Set<string>>>,
  onRefresh?: () => void
) {
  const allSelected = visiblePaths.length > 0 && visiblePaths.every((p) => selected.has(p))
  const someSelected = !allSelected && visiblePaths.some((p) => selected.has(p))

  const toggleAll = (): void => setSelected(allSelected ? new Set() : new Set(visiblePaths))
  const toggleOne = (p: string): void =>
    setSelected((cur) => {
      const next = new Set(cur)
      if (!next.delete(p)) next.add(p)
      return next
    })

  const onKeyDown = (e: React.KeyboardEvent): void => {
    // F5 / ⌘R / Ctrl+R: reload this folder (never the whole app, which would drop the SSH sessions).
    if (onRefresh && (e.key === 'F5' || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'r'))) {
      e.preventDefault()
      onRefresh()
      return
    }
    const el = e.target as HTMLElement
    // Leave text fields alone (⌘A selects their text); checkboxes are fine.
    const typing = el instanceof HTMLInputElement ? !['checkbox', 'radio', 'button'].includes(el.type) : !!el.closest('textarea, select, [contenteditable="true"]')
    if (typing || el.closest('.modal-backdrop')) return
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') {
      e.preventDefault()
      setSelected(new Set(visiblePaths))
    } else if (e.key === 'Escape' && selected.size) {
      setSelected(new Set())
    }
  }

  return { allSelected, someSelected, toggleAll, toggleOne, onKeyDown }
}

export function HeaderCheck(props: { all: boolean; some: boolean; onToggle: () => void }): React.JSX.Element {
  const t = useT()
  return (
    <th className="check-col">
      <input
        type="checkbox"
        checked={props.all}
        ref={(el) => {
          if (el) el.indeterminate = props.some
        }}
        onChange={props.onToggle}
        title={`${t('Select all')} (${window.api.platform === 'darwin' ? '⌘A' : 'Ctrl+A'})`}
      />
    </th>
  )
}

export function RowCheck(props: { checked: boolean; onToggle: () => void }): React.JSX.Element {
  // Stop the click/double-click from reaching the row (which would replace the selection or open the item).
  return (
    <td className="check-col" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <input type="checkbox" checked={props.checked} onChange={props.onToggle} />
    </td>
  )
}

/**
 * Keyboard moves in a file list: ↑/↓ (Shift adds to the selection), Home/End, and typing the start of a
 * name jumps to it. `cursor` is the row the keyboard is on (the last clicked one). Returns whether the key
 * was used. Rows need a data-path attribute so the cursor row can be scrolled into view.
 */
export function useListNav(
  paths: string[],
  names: string[],
  setSelected: Dispatch<SetStateAction<Set<string>>>,
  cursor: MutableRefObject<string | null>,
  container: RefObject<HTMLElement | null>
): (e: React.KeyboardEvent) => boolean {
  const typed = useRef({ buf: '', at: 0 })
  return (e) => {
    if (!paths.length || e.metaKey || e.ctrlKey || e.altKey) return false
    const at = cursor.current ? paths.indexOf(cursor.current) : -1
    let next: number
    if (e.key === 'ArrowDown') next = at < 0 ? 0 : Math.min(paths.length - 1, at + 1)
    else if (e.key === 'ArrowUp') next = at < 0 ? paths.length - 1 : Math.max(0, at - 1)
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = paths.length - 1
    else if (e.key.length === 1 && e.key !== ' ') {
      // Type-ahead: letters typed within a short pause build up the name to find.
      const now = Date.now()
      const t = typed.current
      t.buf = now - t.at > 800 ? e.key.toLowerCase() : t.buf + e.key.toLowerCase()
      t.at = now
      // Same letter again: next match after the current row.
      const repeat = t.buf.length > 1 && [...t.buf].every((c) => c === t.buf[0])
      const q = repeat ? t.buf[0] : t.buf
      const starts = (i: number): boolean => names[i].toLowerCase().startsWith(q)
      const order = [...paths.keys()]
      const from = repeat ? at + 1 : 0
      next = [...order.slice(from), ...order.slice(0, from)].find(starts) ?? -1
      e.preventDefault()
      if (next < 0) return true
    } else return false
    e.preventDefault()
    const p = paths[next]
    if (e.shiftKey && e.key.startsWith('Arrow')) setSelected((cur) => new Set(cur).add(p))
    else setSelected(new Set([p]))
    cursor.current = p
    container.current?.querySelector(`[data-path="${CSS.escape(p)}"]`)?.scrollIntoView({ block: 'nearest' })
    return true
  }
}
