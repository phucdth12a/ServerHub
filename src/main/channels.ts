import { net } from 'electron'
import type { AlertChannels, ChannelKind } from '../shared/types'
import { store } from './store'

async function post(url: string, body: unknown): Promise<void> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 15000)
  try {
    const res = await net.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`)
  } finally {
    clearTimeout(timer)
  }
}

async function sendOne(kind: ChannelKind, c: AlertChannels, title: string, body: string): Promise<void> {
  const text = `${title}\n${body}`
  if (kind === 'telegram') {
    const tg = c.telegram
    if (!tg?.token || !tg.chatId) throw new Error('Bot token and chat id are required')
    if (!/^\d+:[\w-]+$/.test(tg.token)) throw new Error('That does not look like a bot token (123456:ABC…)')
    await post(`https://api.telegram.org/bot${tg.token}/sendMessage`, { chat_id: tg.chatId, text, disable_web_page_preview: true })
  } else if (kind === 'slack') {
    if (!c.slack?.url) throw new Error('Webhook URL is required')
    await post(c.slack.url, { text: `*${title}*\n${body}` })
  } else if (kind === 'discord') {
    if (!c.discord?.url) throw new Error('Webhook URL is required')
    await post(c.discord.url, { content: `**${title}**\n${body}` })
  } else {
    if (!c.webhook?.url) throw new Error('Webhook URL is required')
    await post(c.webhook.url, { title, body, at: new Date().toISOString(), source: 'ServerHub' })
  }
}

const KINDS: ChannelKind[] = ['telegram', 'slack', 'discord', 'webhook']

/** Send an alert to every enabled channel. Failures are ignored (the desktop notification already showed). */
export function sendAlert(title: string, body: string): void {
  const c = store.settings().channels
  for (const k of KINDS) if (c[k]?.enabled) sendOne(k, c, title, body).catch(() => undefined)
}

/** "Send test" in the settings: with the channel settings as typed (not yet saved). */
export async function testChannel(kind: ChannelKind, channels: AlertChannels): Promise<void> {
  await sendOne(kind, channels, 'ServerHub', 'Test message: alerts will arrive here.')
}
