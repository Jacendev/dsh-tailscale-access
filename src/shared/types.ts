/**
 * Types shared by the Host half and the browser panel.
 *
 * Red line: status/tool views never carry the DSH launch
 * token; the clean access URL is always token-free. The sole exceptions are
 * the panel-only Taildrop-send and QR helpers, which materialize the token
 * URL transiently (temp file / SVG) without ever returning it as text; the
 * owner otherwise hands the token URL to the target device by hand, once.
 */

export type AccessLanguage = 'zh' | 'en';

export type AccessErrorCode =
  | 'CLI_NOT_FOUND'
  | 'DAEMON_DOWN'
  | 'NEEDS_LOGIN'
  | 'ACCESS_DENIED'
  | 'AGENT_CONTROL_DISABLED'
  | 'DISABLE_REFUSED'
  | 'ENABLE_REFUSED'
  | 'LOGIN_FAILED'
  | 'DOWNLOAD_FAILED'
  | 'UNSUPPORTED_PLATFORM'
  | 'SEND_FAILED'
  | 'SERVE_FAILED';

export interface AccessHint {
  code: string;
  message: string;
  command?: string;
}

export type ServeHandlerKind = 'proxy' | 'text' | 'redirect' | 'unknown';

export interface ServeEntryView {
  authority: string;
  mount: string;
  /** Proxy target for `kind: 'proxy'` handlers; null for every other kind. */
  proxy: string | null;
  kind: ServeHandlerKind;
  /** Text/redirect payload (or the proxy target) for display/diagnostics. */
  target?: string | null;
}

export interface AccessStatus {
  tailscale: {
    found: boolean;
    daemon: 'running' | 'down' | 'unknown';
    loggedIn: boolean | null;
    dnsName: string | null;
    backendState: string | null;
  };
  serve: {
    ours: boolean;
    entries: ServeEntryView[];
  };
  dsh: {
    origin: string | null;
    backendPort: number | null;
    backendPortSource: 'probe' | 'config' | 'default' | null;
    advertisedUrl: string | null;
    allowsRemoteAuthorities: boolean | null;
  };
  /** Clean tailnet URL (`https://<dns>/`) when known. Never carries a token. */
  accessUrl: string | null;
  /** Which tailscale runtime answered: the system install, the bundled
   * tailscaled, or none (download failed / unsupported platform). */
  runtime: {
    mode: 'system' | 'bundled' | 'none';
    /** Bundled mode **and** its daemon actually answering. */
    bundledReady: boolean;
    bundledVersion: string | null;
  };
  /** Tailnet peers from the daemon's view (for Taildrop target picking). */
  peers: Array<{ name: string; dnsName: string | null; ip: string | null; online: boolean }>;
  /** Interactive login state (`tailscale up` spawned by this plugin). */
  auth: {
    pending: boolean;
    /** Browser URL the owner must open to finish login. Never a token URL. */
    url: string | null;
    error: string | null;
  };
  hints: AccessHint[];
  checkedAt: string;
}

export interface AccessFailure {
  code: AccessErrorCode;
  message: string;
  hintCommand?: string;
}

export type AccessResult =
  | { ok: true; status: AccessStatus; message?: string }
  | { ok: false; code: AccessErrorCode; message: string; hintCommand?: string; status?: AccessStatus };
