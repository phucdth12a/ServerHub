# ServerHub

ServerHub is a desktop app for macOS and Windows that manages Linux servers over SSH, with a focus on Node.js apps. It brings files, PM2, deploys, logs, a terminal, nginx, services, database backups and monitoring together in one window.

Built with Electron, React, TypeScript and [`ssh2`](https://github.com/mscdex/ssh2).

## Features

### Servers

- Add, edit, duplicate and delete servers. Servers can be grouped and searched, and you can import them from `~/.ssh/config` or from an exported file.
- Log in with an **SSH key** (a file or pasted text, with an optional passphrase) or with a **username and password**. Connections can go through a **jump server**.
- **Test connection** explains a failure in plain words: wrong host, port closed, login refused, wrong key…
- **Set up key login** creates an ed25519 key or uses one you already have, installs it on the server and tests it.
- Give each server a **color**. Mark a server as **Production** and ServerHub asks you to type its name before deletes, risky commands (`rm -rf`, `reboot`, `DROP TABLE`…) and restores.
- Sessions to several servers stay open in tabs. They reconnect by themselves when the connection drops, and can be reopened when the app starts.
- A red **!** next to a server in the sidebar means a disk is nearly full, a PM2 app has errored, or the last backup failed. The number on **Dashboard** counts websites that are down.

### Server tabs

You can hide the tabs you do not need for a server: right-click a tab, or use **⋯** → **Choose tabs…**.

| Tab | What it does |
| --- | --- |
| **Overview** | Live CPU and RAM charts, hostname, OS, uptime, load, RAM and swap, disk usage, Node and PM2 versions, and the top processes by CPU. **History** charts show CPU, memory and disk over the last 1, 6, 24 or 48 hours; a sample is taken every minute while the server is connected. **System updates** lists pending package updates (apt, dnf, yum, apk), installs them and can reboot the server; ServerHub reconnects when the server is back. |
| **Files** | Two panes: **this computer** on the left and the **server** on the right. Upload or download by button, by double-click or by dragging between panes. When names clash you choose to overwrite, skip, overwrite only older files, or keep both. Transfers run in parallel and each file is listed with its progress. The path bar shows clickable folders; click empty space or press ⌘/Ctrl+L to type a path. Bookmark folders (⌘/Ctrl+B). **Find** searches file names or **the text inside files** (grep, with regex, match case and file filters); you can search another folder than the open one, and past searches and folders are offered again (↓ in the box). Double-click a result to open the file at that line. Edit text files in place, with **Review changes** to see a diff before saving. `.env` files open as a table of variables. You can preview images, change permissions and see folder sizes. **Sync** keeps a local folder uploaded to the server while you edit; syncs restart by themselves when the server connects again. **Run command** runs a command in the current folder and offers the commands run there before, and those typed in the terminal (↓); **Terminal here** opens a terminal there. Right-click an `ecosystem.config.js` (or another pm2 file) to start or reload its apps, or any script to start it with PM2. |
| **PM2** | Process list with status, CPU, memory, uptime and restart count, refreshed every 5 s. Actions: reload, restart, stop, start, delete, flush logs and reset counters, plus reload all, restart all and `pm2 save`. A **pm2 command box** runs any pm2 command (`pm2 start ecosystem.config.js --env production`, `pm2 scale web 4`…); every pm2 command run in the tab, typed or by a button, is kept per server so you can pick it again with ↓. While you type, the box completes pm2 sub-commands and app names. App details have **Describe**, **Environment** and, for cluster apps, **Scale…**, plus a **CPU and memory chart** of the app over 1 to 48 hours (the table shows a memory sparkline of the last hour); command output can be copied. The tab warns when apps were started but not saved with `pm2 save` (they would be gone after a reboot), when `pm2 startup` is not set up, and when logs are not rotated, each with a button to fix it. Each app has buttons that open its logs or only its errors. |
| **Deploy** | Deploy profiles saved per server. Each one runs: ① an optional local build (e.g. `npm run build`) → ② upload, either the whole folder or only listed paths, skipping `node_modules`, `.git`, `.env`… → ③ optional commands on the server, run in the target folder and stopped at the first failure (e.g. `npm ci --omit=dev`) → ④ PM2 reload or restart. Shows a live log and step status, and can be cancelled (cancelling also stops the command on the server). Templates: Node API, Build on server, Build locally, Static site. Two strategies: **overwrite in place**, optionally deleting server files that no longer exist locally (the list is shown before anything is deleted), or **releases** with one-click rollback. |
| **Backups** | Database backup jobs for MySQL/MariaDB, PostgreSQL and MongoDB, also inside Docker containers. The dump runs at low CPU and disk priority, is compressed on the server (with `pigz` on every core when it is installed), checked, downloaded to a folder on this computer and removed from the server. The temporary file goes to `/tmp`, or to `/var/tmp` or the home folder when `/tmp` is too small. Backups of one server run one after another. Jobs can run daily at a set time (a missed run happens at the next start, and a failed one is tried again up to 3 times, 15 minutes apart), and only the newest N files are kept. **Restore…** loads a backup file back into the database. Database passwords never appear on the command line: they go through stdin, or for MongoDB a private config file (needs MongoDB Database Tools 100.3+). |
| **Nginx** | Lists the sites (`sites-available`/`sites-enabled` or `conf.d`) with their domains, listen ports and proxy targets. Turn sites on or off, edit configs, create a site from a template (reverse proxy, SPA, static), delete a site (a backup is kept in `/tmp`), and test, reload, restart, start or stop nginx. Every change is checked with `nginx -t`, and **if the test fails the previous file is restored automatically**. **HTTPS** gets a free Let's Encrypt certificate with certbot, and the certificate list shows when each one expires. |
| **Services** | **systemd** services (start, stop, restart, enable, view logs). **Docker** containers and compose projects. **Cron jobs** as a list in plain words ("Every day at 03:00") with the next run time, on/off switches and a schedule builder, or as raw text. **Ports** that are listening and which process owns them. **Processes**, which you can stop or force-kill. **Firewall** (ufw): rules, allow or deny a port, turn it on (the SSH port is allowed first). **SSH keys** lists `~/.ssh/authorized_keys` (type, name, fingerprint, options, and which key ServerHub itself logs in with), adds a pasted key or one of this computer's keys, and removes keys; the old file is kept as `authorized_keys.serverhub-bak`. |
| **Tunnels** | Opens a port of the server (for example a database that only listens on 127.0.0.1) on this computer through the SSH connection. Tunnels can start automatically when the server connects. |
| **Logs** | **Live tail** (`tail -F`) shows PM2 logs or any log file. It highlights errors and warnings, filters while you type, and has an errors-only mode and a pause button. **Search** runs `grep` on the server, so large logs stay fast. It supports regex, ignore-case, context lines, a result limit, rotated or `.gz` logs, and quick searches (error, exception, ECONNREFUSED, HTTP 5xx…). Recent search terms and log paths are remembered per server and offered in a drop-down. |
| **Terminal** | A full xterm terminal with several tabs, split view, search (⌘F on macOS, Ctrl+Shift+F on Windows) and adjustable font size. **Saved commands** can be typed into it. **History** keeps the command lines you type, per server: search them, type one in again, run it (⌘/Ctrl+Enter) or save it as a saved command. In split view, **Type in both** sends what you type to both terminals. **Record** saves everything a terminal shows to a text file on your computer (without colour codes). Lines typed with echo off (passwords), lines starting with a space and lines that look like they hold a secret (`TOKEN=…`, `mysql -p…`) are not kept. |
| **History** | Everything ServerHub did on the server (uploads, deletes, deploys, commands, backups…), with a filter and an only-failures view. Stored on this computer only. |

### Across servers

- **Dashboard**: every connected server at a glance (CPU, RAM, disk, PM2), plus **website checks** that load your sites at an interval you choose and notify you when one goes down or comes back. A check can also require a word on the page.
- **Multi-run**: run one command on several servers at once and compare the output.
- **Saved commands**, for one server or for all of them. They can contain blanks such as `pm2 restart {{app}}` or `{{app=api}}`; ServerHub asks for the values before running and remembers the last ones.
- **Alerts**: high disk usage, PM2 apps that errored or restart in a loop, lost connections, expiring TLS certificates, failed backups and websites that are down. They show as system notifications and can also be sent to **Telegram, Slack, Discord or a webhook**. The 🔔 in the sidebar keeps the alert history.
- **Command palette** (⌘/Ctrl+K) to jump to any server, tab or saved command. Most actions have keyboard shortcuts (press ⌘/Ctrl+/ to see them) and right-click menus.
- **App lock**: lock ServerHub with a password or Touch ID, after some minutes of inactivity, when the screen locks, or with ⌘/Ctrl+Shift+L.
- Closing the app while uploads, deploys or backups are running asks first.

## Development

```bash
npm install
npm run dev        # run with hot reload
npm run typecheck
npm run build      # build into out/
```

> With npm ≥ 11, if `npm install` reports blocked install scripts, Electron still downloads its binary the first time it runs. You can also fetch it yourself with `node node_modules/electron/install.js`.

## Building the app

### Requirements

- Node.js 20 or newer, and npm
- About 1 GB of free disk space (Electron and the build tools are downloaded the first time)
- **macOS builds must run on a Mac. Windows builds should run on Windows** (see [Building on CI](#building-on-ci-both-platforms) to build both from GitHub)

### 1. Install dependencies

```bash
git clone <repo-url> ServerHub
cd ServerHub
npm install
```

### 2. Build

| Command | Output | Run on |
| --- | --- | --- |
| `npm run dist:mac` | `.dmg` for Apple Silicon **and** Intel | macOS |
| `npm run dist:mac:arm64` | `.dmg` for Apple Silicon (M1/M2/M3/M4) only, faster | macOS |
| `npm run dist:mac:x64` | `.dmg` for Intel Macs only | macOS |
| `npm run dist:win` | `.exe` installer (x64) | Windows |

Everything ends up in `release/<version>/`:

```
release/0.1.0/
  ServerHub-0.1.0-arm64.dmg      # macOS Apple Silicon installer (~115 MB)
  ServerHub-0.1.0.dmg            # macOS Intel installer (~128 MB)
  ServerHub Setup 0.1.0.exe      # Windows installer
  mac-arm64/ServerHub.app        # unpacked Apple Silicon app, can be run directly
  mac/ServerHub.app              # unpacked Intel app
  win-unpacked/ServerHub.exe     # unpacked Windows app
```

The `.blockmap`, `latest-*.yml` and `builder-debug.yml` files are build metadata; only the `.dmg` / `.exe` files need to be shared.

### 3. Install

- **macOS**: open the `.dmg` and drag ServerHub into Applications. The build is not signed, so the first launch is blocked with "cannot be opened because the developer cannot be verified". Right-click the app → **Open** → **Open**. If macOS says the app "is damaged", run this once:
  ```bash
  xattr -cr /Applications/ServerHub.app
  ```
- **Windows**: run `ServerHub Setup <version>.exe`. SmartScreen warns about an unknown publisher: click **More info** → **Run anyway**.

### Signing (optional, for sharing with other people)

If your Keychain contains an Apple certificate (for example an "Apple Development" one from Xcode), electron-builder picks it up and signs the macOS build automatically. That kind of certificate is only for development, so other Macs still show the warning. To build without signing, run:

```bash
CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist:mac
```

The warnings above disappear once the app is signed with a distribution certificate:

- **macOS**: needs an Apple Developer account ($99/year). Install the "Developer ID Application" certificate in Keychain and set `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` before running `npm run dist:mac`. electron-builder signs and notarizes the app automatically. Then add `notarize: true` under `mac:` in `electron-builder.yml`.
- **Windows**: needs a code-signing certificate. Set `CSC_LINK` (path or base64 of the `.pfx`) and `CSC_KEY_PASSWORD` before running `npm run dist:win`.

### App icon

Put `build/icon.icns` (macOS) and `build/icon.ico` (Windows), or a single 1024×1024 `build/icon.png`, in the `build/` folder. Without them the default Electron icon is used.

### Changing the version

Bump `"version"` in `package.json` (e.g. `npm version 0.2.0 --no-git-tag-version`). The installer names and the `release/` folder follow it.

### Building on CI (both platforms)

To get the macOS and Windows installers without owning both machines, add `.github/workflows/build.yml`:

```yaml
name: build
on:
  workflow_dispatch:
  push:
    tags: ['v*']
jobs:
  build:
    strategy:
      matrix:
        include:
          - os: macos-latest
            script: dist:mac
          - os: windows-latest
            script: dist:win
    runs-on: ${{ matrix.os }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npm run ${{ matrix.script }}
        env:
          CSC_IDENTITY_AUTO_DISCOVERY: false # remove once you add signing secrets
      - uses: actions/upload-artifact@v4
        with:
          name: ServerHub-${{ matrix.os }}
          path: |
            release/*/*.dmg
            release/*/*.exe
```

Run it from the **Actions** tab (or push a tag like `v0.1.0`) and download the installers from the run's artifacts.

### Troubleshooting

- **`npm install` reports blocked install scripts** (npm ≥ 11): this is fine. Electron downloads its binary when first needed, or you can run `node node_modules/electron/install.js`.
- **The build is slow or stuck the first time**: electron-builder is downloading Electron and its tools. Later builds use the cache (`~/Library/Caches/electron-builder` on macOS, `%LOCALAPPDATA%\electron-builder\Cache` on Windows).
- **Start over from a clean state**: `rm -rf out release node_modules && npm install`.

## Server notes

- **pm2 / node not found**: non-interactive SSH sessions often skip `.bashrc`, so nvm never loads. ServerHub already tries `~/.nvm/nvm.sh` and the usual paths (`/usr/local/bin`, `~/.npm-global/bin`, volta, bun…). If that is not enough, fill in **Environment setup** in the server's settings, for example `source ~/.nvm/nvm.sh` or `export PATH=$PATH:/opt/node/bin`.
- Commands run through `bash -lc`, so the server needs bash. Almost every Linux distribution has it.
- Admin tasks (nginx, services, firewall, updates, some backups) need root, passwordless `sudo`, or `sudo` with the password saved in the server's settings.
- Data is stored in the app data folder (`~/Library/Application Support/serverhub` on macOS, `%APPDATA%\serverhub` on Windows):

  | File | Contents |
  | --- | --- |
  | `servers.json` | Servers, deploy profiles, saved commands, tunnels, backup jobs (secrets encrypted) |
  | `settings.json` | App settings, alert options and channels, website checks |
  | `activity.jsonl` | The History tab |
  | `alerts.json` | Alert history (the last 500) |
  | `backup-runs.json`, `deploy-history.json` | Backup and deploy results |
  | `syncs.json` | Folder syncs to restart when a server connects |
  | `metrics/` | Samples for the History charts |
  | `lock.json` | App lock settings (password hash only) |

- **Forgot the app lock password?** Quit ServerHub and delete `lock.json` from the folder above. The lock keeps other people out of the app on an unlocked computer; it does not encrypt your data.

## Structure

```
src/
  main/       Electron main process
              ssh.ts (sessions, SFTP, transfers, PM2, logs, grep), deploy.ts, nginx.ts, services.ts (systemd, Docker,
              cron, ports, firewall, updates), backup.ts, sync.ts, tunnels.ts, monitor.ts + health.ts (alerts, sidebar
              badges), metrics.ts, uptime.ts, channels.ts, lock.ts, keys.ts, store.ts (storage), ipc.ts
  preload/    Safe bridge (contextBridge) exposing window.api
  renderer/   React UI: App, Workspace and one component per tab (FileBrowser, Pm2Panel, DeployPanel, BackupsPanel,
              NginxPanel, ServicesPanel, TunnelsPanel, LogsPanel, TerminalPanel, HistoryPanel, Overview), Dashboard,
              MultiRun, SettingsModal, AppLock…; cron.ts, diff.ts; i18n.tsx + i18n-vi.ts
  shared/     Types shared by main and renderer
```

The renderer runs with `contextIsolation` and `sandbox` turned on and has no access to Node. All SSH work happens in the main process, and secrets never reach the UI.

## Security

- Passwords, passphrases and pasted keys are encrypted with the OS keychain (`safeStorage`) and never sent to the UI.
- Host keys are pinned on first connect; a changed key shows a warning and is refused unless you accept it.
- The UI runs sandboxed with a strict Content-Security-Policy; only `http(s)` links open, in the default browser.
- Every value placed in a remote command is shell-quoted. Names that come from the server (file names, `find` output) are checked so they can't escape the folder being downloaded or synced.
- nginx edits only touch files inside the nginx config folder. `sudo` and database passwords go through stdin, not the command line.
- Alert channel URLs and tokens are encrypted like passwords.
- Servers marked **Production** need their name typed before destructive actions.
- The optional app lock stores only a salted scrypt hash of its password.
- Packaged builds disable Electron's `RunAsNode`, `--inspect` and `NODE_OPTIONS` fuses and only load code from the integrity-checked `app.asar`.

## Language

The interface is in English by default. Switch between English and Vietnamese (Tiếng Việt) at the bottom of the sidebar; the choice is remembered. Strings live in `src/renderer/src/i18n-vi.ts`, keyed by the English text.

## Deploy notes

- **Releases** layout on the server:
  ```
  /var/www/app/
    releases/20261208-092230/   one folder per deploy
    current -> releases/…       the live version
    shared/.env                 kept across deploys, symlinked into every release
  ```
  Start the PM2 app from `current` (`pm2 start /var/www/app/current/dist/main.js --name app`). If any step fails, the new release is removed and `current` is left unchanged. Only the newest N releases are kept.

- An upload **overwrites** files but **does not delete** files on the server that no longer exist locally.
- Paths in the skip list (`.env` by default) are never uploaded, so the server's `.env` stays untouched.
- The local build runs through your login shell (macOS/Linux) or `cmd` (Windows), so nvm and Homebrew are on PATH.
