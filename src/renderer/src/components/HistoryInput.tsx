import { useCallback, useEffect, useRef, useState } from 'react'
import { useT } from '../i18n'
import { Icon } from '../icons'

const EVENT = 'serverhub:recent'

function read<T>(key: string): T[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(v) ? (v as T[]) : []
  } catch {
    return []
  }
}

function write<T>(key: string, next: T[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(next))
  } catch {
    /* storage full: history is best effort */
  }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: key }))
}

/** Add an entry to a recent list from outside React (e.g. a terminal); hooks on the key update. */
export function addRecent<T>(key: string, v: T, max = 20, same: (a: T, b: T) => boolean = (a, b) => JSON.stringify(a) === JSON.stringify(b)): void {
  write(key, [v, ...read<T>(key).filter((x) => !same(x, v))].slice(0, max))
}

/**
 * A most-recent-first list kept in localStorage (search terms, folders, commands).
 * Adding an entry that is already there moves it to the top. Every hook using the same
 * key sees changes at once.
 */
export function useRecent<T>(key: string, opts: { max?: number; same?: (a: T, b: T) => boolean } = {}): {
  items: T[]
  add: (v: T) => void
  remove: (v: T) => void
  clear: () => void
} {
  const max = opts.max ?? 20
  const sameRef = useRef(opts.same ?? ((a: T, b: T) => JSON.stringify(a) === JSON.stringify(b)))
  const [items, setItems] = useState<T[]>(() => read<T>(key))

  useEffect(() => {
    setItems(read<T>(key))
    const onChange = (e: Event): void => {
      if ((e as CustomEvent<string>).detail === key) setItems(read<T>(key))
    }
    window.addEventListener(EVENT, onChange)
    return () => window.removeEventListener(EVENT, onChange)
  }, [key])

  const add = useCallback((v: T): void => addRecent(key, v, max, sameRef.current), [key, max])
  const remove = useCallback((v: T): void => write(key, read<T>(key).filter((x) => !sameRef.current(x, v))), [key])
  const clear = useCallback((): void => write(key, []), [key])
  return { items, add, remove, clear }
}

/** Forget the recent lists of a server (when it is deleted). */
export function clearRecentOf(serverId: string): void {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i)
    if (k?.startsWith('serverhub.recent.') && k.endsWith(`.${serverId}`)) localStorage.removeItem(k)
  }
}

export const recentKey = (what: string, serverId: string): string => `serverhub.recent.${what}.${serverId}`

/**
 * A text box that offers recent entries in a drop-down: on focus, on click or with ↓.
 * ↑/↓ pick, Enter takes the highlighted entry (otherwise Enter goes on to onKeyDown / the form),
 * × forgets an entry. The list narrows to entries containing what is typed.
 */
export function HistoryInput(props: {
  value: string
  onChange: (v: string) => void
  /** Recent entries, newest first. `fixed`: a suggestion, not history, so it cannot be removed. */
  items: { text: string; hint?: string; fixed?: boolean }[]
  /** An entry was taken. Defaults to onChange(text). */
  onPick?: (index: number) => void
  onRemove?: (index: number) => void
  onClear?: () => void
  onKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void
  className?: string
  placeholder?: string
  autoFocus?: boolean
  title?: string
  /** Shown before the input, inside the same box (e.g. "pm2"). */
  prefix?: string
  inputRef?: React.Ref<HTMLInputElement>
}): React.JSX.Element {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [hi, setHi] = useState(-1)
  const listRef = useRef<HTMLDivElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  // Fixed to the window, so a dialog's scrolling body never clips the list.
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null)
  const q = props.value.trim().toLowerCase()
  // Exact match = the box holds an entry already: show them all, so another one can be chosen.
  const exact = props.items.some((x) => x.text.toLowerCase() === q)
  const shown = props.items.map((x, i) => ({ ...x, i })).filter((x) => !q || exact || x.text.toLowerCase().includes(q))
  const visible = open && shown.length > 0

  useEffect(() => setHi(-1), [props.value, open])
  useEffect(() => {
    if (!visible) return
    const place = (): void => {
      const r = boxRef.current?.getBoundingClientRect()
      if (r) setPos({ left: r.left, top: r.bottom + 4, width: Math.max(260, r.width) })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [visible])
  useEffect(() => {
    if (hi >= 0) listRef.current?.children[hi]?.scrollIntoView({ block: 'nearest' })
  }, [hi])

  const pick = (i: number): void => {
    if (props.onPick) props.onPick(i)
    else props.onChange(props.items[i].text)
    setOpen(false)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown' && props.items.length) {
      e.preventDefault()
      if (!open) setOpen(true)
      else setHi((h) => Math.min(shown.length - 1, h + 1))
      return
    }
    if (e.key === 'ArrowUp' && visible) {
      e.preventDefault()
      setHi((h) => Math.max(-1, h - 1))
      return
    }
    if (e.key === 'Escape' && visible) {
      // Close the list, not the dialog around it.
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      return
    }
    if (e.key === 'Enter' && visible && hi >= 0) {
      e.preventDefault()
      pick(shown[hi].i)
      return
    }
    if (e.key === 'Enter') setOpen(false)
    props.onKeyDown?.(e)
  }

  return (
    <div ref={boxRef} className={`hist-input ${props.className ?? ''}`} title={props.title}>
      {props.prefix && <span className="hist-prefix mono">{props.prefix}</span>}
      <input
        ref={props.inputRef}
        className="hist-field"
        value={props.value}
        placeholder={props.placeholder}
        autoFocus={props.autoFocus}
        spellCheck={false}
        onChange={(e) => {
          props.onChange(e.target.value)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
      />
      {props.items.length > 0 && (
        <button
          type="button"
          className="hist-toggle"
          tabIndex={-1}
          title={t('Recent')}
          onMouseDown={(e) => {
            e.preventDefault()
            setOpen((o) => !o)
            ;(e.currentTarget.parentElement?.querySelector('input') as HTMLInputElement | null)?.focus()
          }}
        >
          <Icon name="chevron-down" size={13} />
        </button>
      )}
      {visible && pos && (
        // mousedown is cancelled so the input keeps focus (and the list stays) while clicking.
        <div
          className="hist-menu"
          style={{ left: pos.left, top: pos.top, width: Math.min(pos.width, window.innerWidth - pos.left - 8) }}
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className="hist-list" ref={listRef}>
            {shown.map((x, n) => (
              <div key={x.i} className={`hist-item ${n === hi ? 'active' : ''}`} onMouseEnter={() => setHi(n)} onClick={() => pick(x.i)}>
                <span className="hist-text mono">{x.text}</span>
                {x.hint && <span className="hist-hint muted">{x.hint}</span>}
                {props.onRemove && !x.fixed && (
                  <button
                    type="button"
                    className="hist-x"
                    title={t('Remove from history')}
                    onClick={(e) => {
                      e.stopPropagation()
                      props.onRemove?.(x.i)
                    }}
                  >
                    <Icon name="x" size={12} />
                  </button>
                )}
              </div>
            ))}
          </div>
          {props.onClear && (
            <div className="hist-foot">
              <span className="muted">{t('↑↓ to choose, Enter to use')}</span>
              <button type="button" className="link" onClick={() => (props.onClear?.(), setOpen(false))}>
                {t('Clear history')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
