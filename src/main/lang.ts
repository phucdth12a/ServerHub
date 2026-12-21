import { app } from 'electron'

/** UI language chosen in the app (the renderer reports it), used for dialogs and notifications. */
let lang: 'vi' | 'en' | null = null

export function setLang(l: string): void {
  lang = l === 'vi' ? 'vi' : 'en'
}

export function isVi(): boolean {
  return lang ? lang === 'vi' : app.getLocale().toLowerCase().startsWith('vi')
}

/** Pick the Vietnamese or English text. */
export function tr(en: string, vi: string): string {
  return isVi() ? vi : en
}
