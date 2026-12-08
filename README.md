# ServerHub

ServerHub is a desktop app for macOS and Windows that manages Node.js servers over SSH. It covers the file browser, PM2, logs and a terminal.

Built with Electron, React, TypeScript and [`ssh2`](https://github.com/mscdex/ssh2).

## Features

| Tab | What it does |
| --- | --- |
| **Servers** (sidebar) | Add, edit and delete servers, grouped and searchable. Auth by **SSH key** (file or pasted, with optional passphrase) or **username/password**. Secrets are encrypted with the OS keychain (Keychain or DPAPI). The host key is pinned on the first connection and checked on every connection after that. |
| **Overview** | CPU and RAM charts for the last 5 minutes, hostname, OS, uptime, load, RAM and swap, disk usage, Node and PM2 versions, and the top processes by CPU. Refreshes every 5 s. |
| **Files** | Two panes: **this computer** on the left and the **server** on the right. Select local files and click **Upload to server →**, drag them across, or double-click a file to upload it into the server folder that is open. Going the other way, **← Download to local** (or dragging) copies server files and whole folders into the local folder that is open. You are asked before anything is overwritten. Hide the local pane with ⇆. The server pane is an SFTP browser with breadcrumbs, filtering and multi-select (⌘/Ctrl, Shift). Upload files or folders with the buttons or by drag and drop. Download, rename and delete. Create new files and folders, and edit text files in place (⌘/Ctrl+S saves). **Run command** runs a command in the current folder, and you can save frequent commands per server; **Terminal here** opens a terminal there. When an upload finishes, a bar offers to **reload or restart** the matching PM2 app. |
| **PM2** | Process list with status, CPU, memory, uptime and restart count. Auto-refreshes every 5 s. Actions: reload, restart, stop, start, delete, flush logs, reset counters. Also reload all, restart all and `pm2 save`. Each app has buttons that open its logs or only its errors. |
| **Deploy** | Deploy profiles saved per server. Each one runs: ① an optional local build (e.g. `npm run build`) → ② upload, either the whole folder or only listed paths, skipping `node_modules`, `.git`, `.env`… → ③ optional commands on the server, run in the target folder and stopped at the first failure (e.g. `npm ci --omit=dev`) → ④ PM2 reload or restart. Shows a live log and step status, and can be cancelled (cancelling also stops the command on the server). Templates: Node API, Build on server, Build locally, Static site. Two strategies: **overwrite in place**, optionally deleting server files that no longer exist locally (the list is shown before anything is deleted), or **releases** with one-click rollback. |
| **Nginx** | Lists the sites (`sites-available`/`sites-enabled` or `conf.d`) with their domains, listen ports and proxy targets. Turn sites on or off, edit configs, create a site from a template (reverse proxy, SPA, static), delete a site (a backup is kept in `/tmp`), and test, reload, restart, start or stop nginx. Every change is checked with `nginx -t`, and **if the test fails the previous file is restored automatically**. Runs as root, with passwordless sudo, or with sudo using the saved SSH password. |
| **Logs** | **Live tail** (`tail -F`) shows PM2 logs or any log file. It highlights errors and warnings, filters while you type, and has an errors-only mode and a pause button. **Search** runs `grep` on the server, so large logs stay fast. It supports regex, ignore-case, context lines, a result limit, rotated or `.gz` logs, and quick searches (error, exception, ECONNREFUSED, HTTP 5xx…). |
| **Terminal** | A full xterm terminal with multiple tabs. |

You can keep sessions to several servers open in tabs at the same time.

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
- Data is stored in `servers.json` inside the app data folder (`~/Library/Application Support/serverhub` on macOS, `%APPDATA%\serverhub` on Windows).

## Structure

```
src/
  main/       Electron main process: SSH sessions, SFTP, PM2, logs (ssh.ts), deploy (deploy.ts), nginx (nginx.ts), profile storage (store.ts), IPC (ipc.ts)
  preload/    Safe bridge (contextBridge) exposing window.api
  renderer/   React UI: App, Workspace, FileBrowser, Pm2Panel, DeployPanel, NginxPanel, LogsPanel, TerminalPanel, Overview, ServerForm; i18n.tsx + i18n-vi.ts
  shared/     Types shared by main and renderer
```

The renderer runs with `contextIsolation` and `sandbox` turned on and has no access to Node. All SSH work happens in the main process, and secrets never reach the UI.

## Security

- Passwords, passphrases and pasted keys are encrypted with the OS keychain (`safeStorage`) and never sent to the UI.
- Host keys are pinned on first connect; a changed key shows a warning and is refused unless you accept it.
- The UI runs sandboxed with a strict Content-Security-Policy; only `http(s)` links open, in the default browser.
- Every value placed in a remote command is shell-quoted. Names that come from the server (file names, `find` output) are checked so they can't escape the folder being downloaded or synced.
- nginx edits only touch files inside the nginx config folder; `sudo` passwords go through stdin, not the command line.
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
