import type { Dispatch, SetStateAction } from 'react'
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
