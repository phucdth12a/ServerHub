import { useEffect, useMemo, useRef, useState } from 'react'
import { useT } from '../i18n'

export interface PaletteItem {
  id: string
  label: string
  /** Shown on the right, e.g. the server address or the group of the action. */
  hint?: string
  run: () => void
}

/** Subsequence match with a score: consecutive and word-start hits rank higher. */
function score(text: string, q: string): number {
  if (!q) return 1
  const s = text.toLowerCase()
  let i = 0
  let sc = 0
  let prev = -2
  for (const ch of q.toLowerCase()) {
    const j = s.indexOf(ch, i)
    if (j < 0) return 0
    sc += j === prev + 1 ? 3 : 1
    if (j === 0 || /[\s:/._-]/.test(s[j - 1])) sc += 2
    prev = j
    i = j + 1
  }
  return sc - s.length * 0.01
}

/** ⌘K / Ctrl+K: jump to a server or tab, connect, or run a saved command. */
export function CommandPalette({ items, onClose }: { items: PaletteItem[]; onClose: () => void }): React.JSX.Element {
  const t = useT()
  const [q, setQ] = useState('')
  const [sel, setSel] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  const shown = useMemo(
    () =>
      items
        .map((it) => ({ it, s: score(`${it.label} ${it.hint ?? ''}`, q) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .slice(0, 50)
        .map((x) => x.it),
    [items, q]
  )

  useEffect(() => setSel(0), [q])
  useEffect(() => {
    listRef.current?.querySelector('.pal-item.active')?.scrollIntoView({ block: 'nearest' })
  }, [sel])

  const pick = (it?: PaletteItem): void => {
    if (!it) return
    onClose()
    it.run()
  }

  return (
    <div className="modal-backdrop palette-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette">
        <input
          className="input palette-input"
          autoFocus
          placeholder={t('Type a server, tab or command…')}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose()
            else if (e.key === 'ArrowDown') {
              e.preventDefault()
              setSel((i) => Math.min(shown.length - 1, i + 1))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setSel((i) => Math.max(0, i - 1))
            } else if (e.key === 'Enter') pick(shown[sel])
          }}
        />
        <div className="palette-list" ref={listRef}>
          {shown.map((it, i) => (
            <div key={it.id} className={`pal-item ${i === sel ? 'active' : ''}`} onMouseEnter={() => setSel(i)} onMouseDown={() => pick(it)}>
              <span>{it.label}</span>
              {it.hint && <span className="muted small">{it.hint}</span>}
            </div>
          ))}
          {!shown.length && <div className="empty">{t('Nothing found')}</div>}
        </div>
        <div className="palette-foot muted small">↑↓ {t('choose')} · ↵ {t('open')} · esc {t('close')}</div>
      </div>
    </div>
  )
}
