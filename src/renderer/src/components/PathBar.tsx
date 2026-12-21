import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useT } from '../i18n'

/**
 * The current folder as clickable crumbs; clicking the empty part (or calling `editRef`, e.g. on ⌘L)
 * turns it into a text field to type a path. Enter opens it, Esc or leaving the field cancels.
 */
export function PathBar(props: {
  path: string
  crumbs: { label: string; path: string }[]
  onGo: (path: string) => void
  editRef?: React.MutableRefObject<(() => void) | null>
  hint?: string
}): React.JSX.Element {
  const t = useT()
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(props.path)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)

  const edit = (): void => {
    setValue(props.path)
    setEditing(true)
    requestAnimationFrame(() => input.current?.select())
  }
  useEffect(() => {
    if (props.editRef) props.editRef.current = edit
  })
  // Deep folders: keep the last crumbs in view.
  useLayoutEffect(() => {
    if (list.current) list.current.scrollLeft = list.current.scrollWidth
  }, [props.path, editing])

  if (editing)
    return (
      <form
        className="path-form"
        onSubmit={(e) => {
          e.preventDefault()
          setEditing(false)
          if (value.trim() && value.trim() !== props.path) props.onGo(value.trim())
        }}
      >
        <input
          ref={input}
          className="input mono"
          value={value}
          autoFocus
          onChange={(e) => setValue(e.target.value)}
          onBlur={() => setEditing(false)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              e.preventDefault()
              setEditing(false)
            }
          }}
        />
      </form>
    )
  return (
    <div className="path-bar input mono" ref={list} onClick={(e) => e.target === e.currentTarget && edit()} title={props.hint ?? t('Click to type a path')}>
      {props.crumbs.map((c, i) => (
        <button key={c.path + i} type="button" onClick={() => props.onGo(c.path)} className={i === props.crumbs.length - 1 ? 'current' : ''}>
          {c.label}
        </button>
      ))}
      <span className="path-bar-fill" onClick={edit} />
    </div>
  )
}

/** Crumbs of a POSIX path. */
export function posixCrumbs(p: string): { label: string; path: string }[] {
  const parts = p.split('/').filter(Boolean)
  return [{ label: '/', path: '/' }, ...parts.map((c, i) => ({ label: c + (i < parts.length - 1 ? '/' : ''), path: '/' + parts.slice(0, i + 1).join('/') }))]
}
