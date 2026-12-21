import { Modal } from '../ui'
import { useT } from '../i18n'
import { fmtKey, isMac } from '../keys'

/** Every shortcut, for the cheat sheet. Keys use the spelling of keys.ts (Mod = ⌘ / Ctrl). */
const GROUPS: { title: string; items: [keys: string[], label: string][] }[] = [
  {
    title: 'Anywhere',
    items: [
      [['Mod+K'], 'Command palette: jump to a server, tab or saved command'],
      [['Mod+1', 'Mod+9'], 'Go to server tab 1–8 / the last one'],
      [['Ctrl+Tab', 'Mod+Shift+BracketRight'], 'Next server tab'],
      [['Ctrl+Shift+Tab', 'Mod+Shift+BracketLeft'], 'Previous server tab'],
      [['Mod+W'], 'Close the server tab'],
      [['Mod+Alt+1', 'Mod+Alt+0'], 'Go to tab 1–9 of the server / the last tab'],
      [['Mod+T'], 'Terminal of the server'],
      [['Mod+Shift+R'], 'Reconnect now'],
      [['Mod+N'], 'Add server'],
      [['Mod+Shift+D'], 'Dashboard'],
      [['Mod+Comma'], 'Settings'],
      [['Mod+Shift+L'], 'Lock ServerHub'],
      [['Mod+Slash'], 'This list of shortcuts']
    ]
  },
  {
    title: 'Files (click the list first)',
    items: [
      [['ArrowUp', 'ArrowDown'], 'Move; with Shift, add to the selection'],
      [['a…z'], 'Type the start of a name to jump to it'],
      [['Enter'], 'Open the folder or file'],
      [['Backspace', 'Mod+ArrowUp'], 'Up one folder'],
      [['Mod+A'], 'Select all'],
      [['Escape'], 'Clear the selection'],
      [['F2'], 'Rename'],
      [[isMac ? 'Mod+Backspace' : 'Delete'], 'Delete'],
      [['Mod+D'], 'Download (into the local pane when it is open)'],
      [['Mod+U', 'Mod+Shift+U'], 'Upload files / a folder'],
      [['Mod+Shift+N', 'Mod+Alt+N'], 'New folder / new file'],
      [['Mod+E'], 'Open in editor on this computer'],
      [['Mod+I'], 'Permissions'],
      [['Mod+Shift+C'], 'Copy path'],
      [['Mod+F'], 'Filter this folder'],
      [['Mod+Shift+F'], 'Find files in subfolders'],
      [['Mod+L'], 'Type a path'],
      [['Mod+Shift+Period'], 'Show or hide hidden files'],
      [['Mod+B'], 'Bookmark / remove bookmark of the current folder'],
      [['F5', 'Mod+R'], 'Refresh']
    ]
  },
  {
    title: 'Editor and terminal',
    items: [
      [['Mod+S'], 'Save the file'],
      [[isMac ? 'Mod+C' : 'Ctrl+Shift+C'], 'Copy the selected text in the terminal'],
      [[isMac ? 'Mod+F' : 'Ctrl+Shift+F'], 'Find in the terminal'],
      [['Mod+=', 'Mod+-', 'Mod+0'], 'Terminal font size bigger / smaller / reset'],
      [['Escape'], 'Close a dialog']
    ]
  }
]

/** Keys that are not combos of keys.ts (typed names, Ctrl+Tab). */
function show(k: string): string {
  if (k === 'a…z') return k
  if (k.startsWith('Ctrl+')) return isMac ? `⌃${k.slice(5).replace('Shift+', '⇧').replace('Tab', '⇥')}` : k
  return fmtKey(k)
}

export function ShortcutsHelp({ onClose }: { onClose: () => void }): React.JSX.Element {
  const t = useT()
  return (
    <Modal title={t('Keyboard shortcuts')} onClose={onClose} wide>
      <p className="muted small">{t('Right-click files, servers and tabs for more actions.')}</p>
      <div className="shortcuts">
        {GROUPS.map((g) => (
          <section key={g.title}>
            <h4>{t(g.title)}</h4>
            {g.items.map(([keys, label]) => (
              <div key={label} className="shortcut-row">
                <span>{t(label)}</span>
                <span className="shortcut-keys">
                  {keys.map((k, i) => (
                    <kbd key={i}>{show(k)}</kbd>
                  ))}
                </span>
              </div>
            ))}
          </section>
        ))}
      </div>
    </Modal>
  )
}
