import type { ConnectionTest } from '@shared/types'
import type { T } from '../i18n'

/** Plain-language cause and fix for a failed connection test. */
export function explainFailure(t: T, r: ConnectionTest, host: string, port: number): string {
  switch (r.reason) {
    case 'refused':
      return t('The server refused the connection on port {port}: SSH is not running there, or the port is wrong.', { port })
    case 'dns':
      return t('Host name not found: check the spelling of {host}.', { host })
    case 'timeout':
      return t('No answer from {host}:{port}: wrong address, the server is off, or a firewall blocks the port.', { host, port })
    case 'unreachable':
      return t('Your network cannot reach {host}: check the internet connection or VPN.', { host })
    case 'auth':
      return t('Login refused: wrong username, password or key. Some servers do not allow password login at all; use a key there.')
    case 'keyfile':
      return t('The private key file was not found.')
    case 'key':
      return t('Cannot read the private key. Choose the private key, not the .pub file.')
    case 'passphrase':
      return t('This key needs a passphrase, or the passphrase is wrong.')
    case 'hostkey':
      return t('The host key was not trusted, so nothing was sent to the server.')
    case 'jump':
      return t('Could not connect through the jump server.')
    case 'handshake':
      return t('The server answered but the SSH handshake failed (an old or unusual SSH server).')
    default:
      return t('Could not connect.')
  }
}

/** Result box under the server form / key setup. */
export function TestResult({ t, r, host, port }: { t: T; r: ConnectionTest; host: string; port: number }): React.JSX.Element {
  if (!r.ok)
    return (
      <div className="test-result is-error">
        <b className="bad">✖ {explainFailure(t, r, host, port)}</b>
        {r.detail && <div className="muted small mono wrap-cell">{r.detail}</div>}
      </div>
    )
  return (
    <div className="test-result is-ok">
      <b className="ok">✔ {t('Connected in {ms} ms as {user}', { ms: r.ms, user: r.user || '?' })}</b>
      {r.system && <span className="muted small"> · {r.system}</span>}
      <div className="small">
        {r.sudo === 'root'
          ? t('Logged in as root: Nginx, services and other admin tasks work.')
          : r.sudo === 'sudo'
            ? t('sudo works without a password: admin tasks work.')
            : t('sudo needs a password (or is not allowed). Admin tasks (Nginx, services) use the saved password if it works for sudo.')}
      </div>
      {r.newFingerprint && r.fingerprint && <div className="muted small mono">{t('Host key trusted: {fp}', { fp: r.fingerprint })}</div>}
    </div>
  )
}
