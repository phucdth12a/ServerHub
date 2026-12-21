import { createContext, useCallback, useContext, useState, type ReactNode } from 'react'
import { VI } from './i18n-vi'

export type Lang = 'vi' | 'en'
type Vars = Record<string, string | number>
export type T = (text: string, vars?: Vars) => string

const KEY = 'serverhub.lang'

function fill(s: string, vars?: Vars): string {
  return vars ? s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? `{${k}}`)) : s
}

/** English source text is the key; missing Vietnamese entries fall back to English. */
export function translate(lang: Lang, text: string, vars?: Vars): string {
  return fill(lang === 'vi' ? (VI[text] ?? text) : text, vars)
}

const Ctx = createContext<{ lang: Lang; setLang: (l: Lang) => void; t: T }>({
  lang: 'en',
  setLang: () => undefined,
  t: (s, v) => fill(s, v)
})

export function I18nProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [lang, setLangState] = useState<Lang>(() => {
    const l = (localStorage.getItem(KEY) as Lang | null) ?? 'en'
    window.api.app.setLang(l) // dialogs and notifications from the main process follow the app's language
    return l
  })
  const setLang = useCallback((l: Lang) => {
    localStorage.setItem(KEY, l)
    window.api.app.setLang(l)
    setLangState(l)
  }, [])
  const t = useCallback<T>((text, vars) => translate(lang, text, vars), [lang])
  return <Ctx.Provider value={{ lang, setLang, t }}>{children}</Ctx.Provider>
}

export function useT(): T {
  return useContext(Ctx).t
}

export function useLang(): { lang: Lang; setLang: (l: Lang) => void } {
  const { lang, setLang } = useContext(Ctx)
  return { lang, setLang }
}
