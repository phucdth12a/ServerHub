import { app, BrowserWindow, dialog, Menu, powerMonitor, session, shell } from 'electron'
import { join } from 'node:path'
import type { BusySummary } from '../shared/types'
import { stopAllWatches } from './edit'
import { stopAllLogs } from './termlog'
import { busySummary, registerIpc } from './ipc'
import { startBackupScheduler } from './backup'
import { flush as flushMetrics, startMetrics } from './metrics'
import { startUptime } from './uptime'
import { startLock } from './lock'
import { isVi as vi } from './lang'
import { startMonitor } from './monitor'
import { disconnectAllFor, reconnectAllNow } from './ssh'
import { store } from './store'

/** Set on ⌘Q / Quit, so that after confirming the close we finish quitting instead of only closing. */
let quitting = false
let allowClose = false


/** Lines like "2 transfers in progress" for the close dialog, in the OS language. */
function busyLines(b: BusySummary): string[] {
  const V = vi()
  const out: string[] = []
  if (b.transfers) out.push(V ? `${b.transfers} lượt upload/download đang chạy` : `${b.transfers} transfer(s) in progress`)
  if (b.deploys) out.push(V ? `${b.deploys} deploy đang chạy` : `${b.deploys} deploy(s) running`)
  if (b.tunnels) out.push(V ? `${b.tunnels} tunnel đang mở (${b.tunnelConnections} kết nối)` : `${b.tunnels} tunnel(s) open (${b.tunnelConnections} connection(s))`)
  if (b.editing) out.push(V ? `${b.editing} file đang mở bằng editor ngoài (thay đổi sau khi tắt sẽ không được upload)` : `${b.editing} file(s) open in an external editor (later saves won't be uploaded)`)
  if (b.backups) out.push(V ? `${b.backups} backup database đang chạy` : `${b.backups} database backup(s) running`)
  return out
}

/** Ask before closing while something is running. Resolves true if the window may close. */
async function confirmClose(win: BrowserWindow): Promise<boolean> {
  const b = busySummary()
  const tasks = busyLines(b)
  const settings = store.settings()
  if (!tasks.length && (!b.sessions || !settings.confirmCloseWithSessions)) return true
  const V = vi()
  const detail = [
    ...tasks.map((l) => `• ${l}`),
    b.sessions ? (V ? `• ${b.sessions} server đang kết nối (terminal, log đang theo dõi sẽ bị đóng)` : `• ${b.sessions} server(s) connected (terminals and live logs will close)`) : ''
  ]
    .filter(Boolean)
    .join('\n')
  const res = await dialog.showMessageBox(win, {
    type: 'warning',
    title: 'ServerHub',
    message: tasks.length ? (V ? 'Vẫn còn tác vụ đang chạy' : 'Some tasks are still running') : V ? 'Đóng ServerHub?' : 'Close ServerHub?',
    detail: detail + (tasks.length ? (V ? '\n\nĐóng bây giờ sẽ huỷ các tác vụ này.' : '\n\nClosing now cancels them.') : ''),
    buttons: V ? ['Huỷ', 'Đóng'] : ['Cancel', 'Close'],
    defaultId: 0,
    cancelId: 0,
    // Only the "connected servers" question can be silenced; running tasks always ask.
    ...(tasks.length ? {} : { checkboxLabel: V ? 'Không hỏi lại khi chỉ có server đang kết nối' : "Don't ask again when only servers are connected" })
  })
  if (res.response !== 1) return false
  if (res.checkboxChecked) store.saveSettings({ confirmCloseWithSessions: false })
  return true
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: 'ServerHub',
    backgroundColor: '#0f1115',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  win.once('ready-to-show', () => win.show())
  const wc = win.webContents
  let asking = false
  win.on('close', (e) => {
    if (allowClose) return
    e.preventDefault()
    const wasQuitting = quitting
    quitting = false
    if (asking) return
    asking = true
    confirmClose(win)
      .then((ok) => {
        if (!ok) return
        allowClose = true
        if (wasQuitting) app.quit()
        else win.close()
      })
      .finally(() => (asking = false))
  })
  win.on('closed', () => disconnectAllFor(wc))

  // Open external links in the default browser, never inside the app.
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  wc.on('will-navigate', (e, url) => {
    if (url !== wc.getURL()) e.preventDefault()
  })

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.on('before-quit', () => {
  quitting = true
})
app.on('will-quit', () => {
  stopAllWatches()
  stopAllLogs()
  flushMetrics()
})

app.whenReady().then(() => {
  // The app needs no camera, microphone, notifications, etc.
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'clipboard-sanitized-write'))
  // Our own menu: the default one binds ⌘R / Ctrl+R / F5 to "reload the page", which would drop
  // every SSH session. Those keys now refresh the file pane instead.
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
      // ⌘W / Ctrl+W close the server tab (handled in the page), so closing the window moves to ⇧⌘W.
      {
        label: 'File',
        submenu: [{ role: 'close', accelerator: 'CmdOrCtrl+Shift+W' }, ...(process.platform === 'darwin' ? [] : [{ role: 'quit' as const }])]
      },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' as const }, { type: 'separator' as const }]),
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' }
        ]
      },
      { role: 'windowMenu' }
    ])
  )
  registerIpc()
  startLock()
  startMonitor()
  startMetrics()
  startUptime()
  startBackupScheduler()
  // After sleep the old TCP connections are dead: reconnect right away instead of waiting for keepalive.
  powerMonitor.on('resume', () => setTimeout(reconnectAllNow, 2000))
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      allowClose = false
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
