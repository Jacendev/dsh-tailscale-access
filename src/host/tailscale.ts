/**
 * Tailscale CLI runner and parsers.
 *
 * Every command is built as an argv array and run through `ctx.subprocess`
 * (no shell, bounded collected output, abort-driven termination). The
 * command set is closed — status reads, one background enable, one
 * port-scoped `off`, interactive login/logout, and Taildrop send —
 * see the `build*Args` helpers below. Public funnel publishing,
 * `serve reset`, and any privilege escalation are deliberately absent:
 * those stay manual owner actions, and the hints merely *show* their
 * commands for the owner to copy.
 *
 * Field-verified against Tailscale 1.106.4: the node-level
 * Serve config is NOT part of the services file that
 * `serve get-config --all` prints (`{"version":"0.0.1"}` while a node
 * Web entry exists), so the surgical disable is
 * `tailscale serve --yes --https=<port> off`, which removes exactly the
 * handlers under that one host:port. `planDisable` refuses when other
 * mounts share that host:port, so a disable never takes someone else's
 * entry down with it.
 */

import path from 'node:path';
import type { AccessFailure, AccessLanguage, ServeEntryView, ServeHandlerKind } from '../shared/types.ts';

/** Structural slice of the subprocess service this module consumes. */
export interface SubprocessLike {
  resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>;
  spawn(spec: unknown): {
    done: Promise<{ exitCode: number | null; signal: string | null }>;
    terminate?: () => void;
    collected: {
      stdout?: { readFrom(fromByte: number): { text: string; lossy?: boolean } };
      stderr?: { readFrom(fromByte: number): { text: string; lossy?: boolean } };
    };
  };
}

export const DEFAULT_BACKEND_PORT = 3080;
export const DEFAULT_CLI_TIMEOUT_MS = 15_000;

const MAX_STDOUT_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

/* ------------------------------------------------------------------ *
 * Argv construction (the whole command surface)                       *
 * ------------------------------------------------------------------ */

export function buildNodeStatusArgs(): string[] {
  return ['status', '--json'];
}

export function buildServeStatusArgs(): string[] {
  return ['serve', 'status', '--json'];
}

export function buildEnableArgs(backendPort: number): string[] {
  return ['serve', '--bg', '--yes', '--https=443', `http://127.0.0.1:${backendPort}`];
}

export function buildDisableArgs(httpsPort: number): string[] {
  return ['serve', '--yes', `--https=${httpsPort}`, 'off'];
}

/** Prefix every CLI invocation with `--socket=<path>` for a bundled daemon. */
export function withSocket(args: readonly string[], socketPath: string | null): string[] {
  return socketPath ? [`--socket=${socketPath}`, ...args] : [...args];
}

export function buildLoginArgs(socketPath: string | null): string[] {
  return withSocket(['up'], socketPath);
}

export function buildLogoutArgs(): string[] {
  return ['logout'];
}

/**
 * Taildrop target is the peer's Tailscale IP when known: a DNS-name
 * target is resolved through the OS resolver first, which on some
 * networks returns a non-Tailscale fake IP and fails as
 * "unknown target". The IP matches the netmap directly.
 * NOTE: builders must not add `--socket` themselves — `runCli` adds it
 * exactly once for bundled mode (a repeated flag is a CLI usage error).
 */
export function buildSendFileArgs(localPath: string, target: string): string[] {
  return ['file', 'cp', '--name=dsh-login.html', localPath, `${target}:`];
}

/**
 * Body of the Taildrop-sent login file: a tappable link (the receiving
 * app previews HTML, so one tap opens the browser) plus the plain URL
 * as fallback text. The URL carries the launch token — callers must
 * treat the result as sensitive and never log it.
 */
export function loginLinkHtml(url: string, language: AccessLanguage = 'zh'): string {
  const escaped = url.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const en = language === 'en';
  const title = en ? 'DSH sign-in' : 'DSH 登录';
  const linkText = en ? 'Tap to finish signing in to DSH' : '点此完成 DSH 登录';
  return [
    '<!doctype html>',
    `<html><head><meta charset="utf-8"><title>${title}</title></head><body>`,
    '<p style="font-size:18px"><a href="' + escaped + '">' + linkText + '</a></p>',
    '<p style="font-size:12px;word-break:break-all">' + escaped + '</p>',
    '</body></html>',
    '',
  ].join('\n');
}

/* ------------------------------------------------------------------ *
 * Bundled runtime naming (official pkgs.tailscale.com tarballs)       *
 * ------------------------------------------------------------------ */

export const DEFAULT_BUNDLED_VERSION = '1.106.4';

export type BundledArch = 'amd64' | 'arm64';

/** Go arch name for the tarball, or null when bundled mode is unsupported. */
export function bundledArch(platform: string, arch: string): BundledArch | null {
  if (platform !== 'linux' && platform !== 'darwin') return null;
  if (arch === 'x64' || arch === 'amd64') return 'amd64';
  if (arch === 'arm64') return 'arm64';
  return null;
}

export function bundledDirName(version: string, arch: BundledArch): string {
  return `tailscale_${version}_${arch}`;
}

export function tarballUrl(version: string, arch: BundledArch): string {
  return `https://pkgs.tailscale.com/stable/${bundledDirName(version, arch)}.tgz`;
}

export function tarballChecksumUrl(version: string, arch: BundledArch): string {
  return `${tarballUrl(version, arch)}.sha256`;
}

const AUTH_URL_RE = /https:\/\/login\.tailscale\.com\/[^\s"')]+/;

/** Pull the interactive-login URL out of `tailscale up` output, if present. */
export function extractAuthUrl(text: string): string | null {
  const match = AUTH_URL_RE.exec(text);
  return match ? match[0].replace(/[.,]+$/, '') : null;
}

/* ------------------------------------------------------------------ *
 * Ports                                                               *
 * ------------------------------------------------------------------ */

/** Accept only integer ports in 1–65535; anything else is `undefined`. */
export function normalizePort(value: unknown): number | undefined {
  const num = typeof value === 'string' ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isInteger(num) || num < 1 || num > 65535) return undefined;
  return num;
}

/** Port from an origin like `http://127.0.0.1:3080`; null when absent/unparsable. */
export function portFromOrigin(origin: string | null | undefined): number | null {
  if (!origin) return null;
  try {
    return normalizePort(new URL(origin).port) ?? null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Parsing (defensive; fixtures in tests/fixtures lock the shape)      *
 * ------------------------------------------------------------------ */

export interface PeerView {
  name: string;
  dnsName: string | null;
  ip: string | null;
  online: boolean;
}

export interface NodeStatusView {
  dnsName: string | null;
  hostName: string | null;
  backendState: string | null;
  /** Interactive login URL while a `tailscale up` is waiting, else null. */
  authUrl: string | null;
  peers: PeerView[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function parseNodeStatus(stdout: string): NodeStatusView | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  if (!root) return null;
  const self = asRecord(root.Self);
  const dns = asString(self?.DNSName);
  const peers: PeerView[] = [];
  const peerMap = asRecord(root.Peer);
  if (peerMap) {
    for (const value of Object.values(peerMap)) {
      const peer = asRecord(value);
      if (!peer) continue;
      const peerDns = asString(peer.DNSName)?.replace(/\.$/, '') ?? null;
      const ips = peer.TailscaleIPs;
      const ip = Array.isArray(ips) && typeof ips[0] === 'string' ? ips[0] : null;
      const hostName = asString(peer.HostName);
      peers.push({
        name: peerDns ? peerDns.split('.')[0]! : (hostName ?? ip ?? 'unknown'),
        dnsName: peerDns,
        ip,
        online: peer.Online === true,
      });
    }
  }
  return {
    // MagicDNS names arrive with a trailing dot; the public URL drops it.
    dnsName: dns ? dns.replace(/\.$/, '') : null,
    hostName: asString(self?.HostName),
    backendState: asString(root.BackendState),
    authUrl: asString(root.AuthURL),
    peers,
  };
}

export interface ServeStatusView {
  entries: ServeEntryView[];
  /**
   * False when the output could not be interpreted as Serve status JSON
   * at all (garbage/truncated). Callers must not treat that as "no
   * entries" — an empty-but-valid status is `parseOk: true` with none.
   */
  parseOk: boolean;
}

/**
 * Keep **every** handler, not just Proxy ones: `serve --https=<port> off`
 * removes all mounts under a host:port, so a Text/Redirect/unknown handler
 * the parser dropped would be silently deleted by a disable that believed
 * the authority was ours-only.
 */
export function parseServeStatus(stdout: string): ServeStatusView {
  const entries: ServeEntryView[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { entries, parseOk: false };
  }
  const root = asRecord(parsed);
  if (!root) return { entries, parseOk: false };
  if (root.Web === undefined) return { entries, parseOk: true };
  const web = asRecord(root.Web);
  if (!web) return { entries, parseOk: false };
  let parseOk = true;
  for (const [authority, value] of Object.entries(web)) {
    const authorityRecord = asRecord(value);
    if (!authorityRecord) {
      parseOk = false;
      continue;
    }
    if (authorityRecord.Handlers === undefined) continue;
    const handlers = asRecord(authorityRecord.Handlers);
    if (!handlers) {
      parseOk = false;
      continue;
    }
    for (const [mount, handlerValue] of Object.entries(handlers)) {
      const handler = asRecord(handlerValue) ?? {};
      const proxy = asString(handler.Proxy);
      let kind: ServeHandlerKind;
      let target: string | null;
      if (proxy) {
        kind = 'proxy';
        target = proxy;
      } else if (typeof handler.Text === 'string') {
        kind = 'text';
        target = handler.Text;
      } else if (typeof handler.Redirect === 'string') {
        kind = 'redirect';
        target = handler.Redirect;
      } else {
        kind = 'unknown';
        target = null;
      }
      entries.push({ authority, mount, proxy, kind, target });
    }
  }
  return { entries, parseOk };
}

/** True when this entry is this plugin's loopback-backend proxy. */
export function isOursServeEntry(entry: ServeEntryView, backendPort: number): boolean {
  return entry.proxy !== null && isLoopbackProxyTo(entry.proxy, backendPort);
}

/** Human-readable one-line rendering of a Serve entry (any handler kind). */
export function describeServeEntry(entry: ServeEntryView): string {
  const target = entry.proxy ?? entry.target ?? null;
  return `${entry.authority}${entry.mount} → ${target ?? `(handler: ${entry.kind})`}`;
}

/** Port a proxy target points at, or null when unparsable/port-less. */
export function proxyTargetPort(proxy: string): number | null {
  try {
    return normalizePort(new URL(proxy).port) ?? null;
  } catch {
    return null;
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export function isLoopbackProxyTo(proxy: string, backendPort: number): boolean {
  try {
    const url = new URL(proxy);
    return LOOPBACK_HOSTS.has(url.hostname) && proxyTargetPort(proxy) === backendPort;
  } catch {
    return false;
  }
}

export type DisablePlan =
  | { kind: 'already-off' }
  | { kind: 'off'; httpsPorts: number[]; authorities: string[] }
  | { kind: 'refuse'; authorities: string[]; others: ServeEntryView[] };

function httpsPortFromAuthority(authority: string): number {
  const idx = authority.lastIndexOf(':');
  if (idx > 0) {
    const port = normalizePort(authority.slice(idx + 1));
    if (port) return port;
  }
  return 443;
}

/**
 * Decide how to disable our entry. `off` only when **every** handler under
 * **every** affected host:port is ours — `--https=<port> off` removes all
 * mounts on that host:port, so a mixed authority must be refused, never
 * forced. Ours may live under several authorities at once (e.g. :443 and
 * :8443 pointing at the same backend); then every affected authority is
 * checked first, and only a fully-clean set is planned for sequential
 * per-port `off`s (partial disables never happen).
 */
export function planDisable(entries: ServeEntryView[], backendPort: number): DisablePlan {
  const ours = entries.filter((entry) => isOursServeEntry(entry, backendPort));
  if (ours.length === 0) return { kind: 'already-off' };
  const authorities = [...new Set(ours.map((entry) => entry.authority))];
  const affected = new Set(authorities);
  const others = entries.filter((entry) => affected.has(entry.authority) && !isOursServeEntry(entry, backendPort));
  if (others.length > 0) return { kind: 'refuse', authorities, others };
  const httpsPorts = [...new Set(authorities.map(httpsPortFromAuthority))];
  return { kind: 'off', httpsPorts, authorities };
}

export type EnablePlan =
  | { kind: 'proceed' }
  | { kind: 'already-ours' }
  | { kind: 'refuse'; authority: string; conflicts: ServeEntryView[] };

/**
 * Decide whether enabling is safe. The enable command targets
 * `<dns>:443` root; it must never silently overwrite a foreign backend
 * already mounted on that authority. When the root mount is
 * already ours the operation is idempotent (`already-ours`, no write).
 * Unknown DNS (cannot name the target authority) falls back to proceed —
 * the caller has already established a successful Serve read.
 */
export function planEnable(
  entries: ServeEntryView[],
  dnsName: string | null,
  backendPort: number,
): EnablePlan {
  if (!dnsName) return { kind: 'proceed' };
  const authority = `${dnsName}:443`;
  const onAuthority = entries.filter((entry) => entry.authority === authority);
  if (onAuthority.some((entry) => entry.mount === '/' && isOursServeEntry(entry, backendPort))) {
    return { kind: 'already-ours' };
  }
  if (onAuthority.length > 0) return { kind: 'refuse', authority, conflicts: onAuthority };
  return { kind: 'proceed' };
}

/* ------------------------------------------------------------------ *
 * Running                                                           *
 * ------------------------------------------------------------------ */

export type CliRunResult =
  | { ok: true; stdout: string; lossy: boolean }
  | { ok: false; failure: AccessFailure };

function tail(text: string, max = 500): string {
  const trimmed = text.trim();
  return trimmed.length > max ? trimmed.slice(trimmed.length - max) : trimmed;
}

export function classifyCliFailure(
  exitCode: number | null,
  stdout: string,
  stderr: string,
  language: AccessLanguage = 'zh',
): AccessFailure {
  const text = `${stdout}\n${stderr}`;
  const en = language === 'en';
  const exitLabel = en ? String(exitCode ?? 'unknown') : String(exitCode ?? '未知');
  // Unknown-target (e.g. a DNS name that resolved to a non-Tailscale IP)
  // must surface verbatim, not be masked as a daemon outage.
  if (/unknown target|not a Tailscale IP/i.test(text)) {
    return {
      code: 'SERVE_FAILED',
      message: en
        ? `tailscale command failed (exit ${exitLabel}): ${tail(stderr) || tail(stdout)}`
        : `tailscale 命令失败（退出码 ${exitLabel}）：${tail(stderr) || tail(stdout)}`,
    };
  }
  if (/failed to connect to local tailscaled|doesn't appear to be running|tailscaled\.sock.*connect/i.test(text)) {
    return {
      code: 'DAEMON_DOWN',
      message: en
        ? 'The Tailscale daemon is not running (tailscaled unreachable).'
        : 'Tailscale daemon 未运行（tailscaled 不可达）。',
      // systemctl is Linux-only; other platforms get no wrong-platform hint.
      ...(process.platform === 'linux' ? { hintCommand: 'sudo systemctl enable --now tailscaled' } : {}),
    };
  }
  if (/access denied/i.test(text)) {
    return {
      code: 'ACCESS_DENIED',
      message: en
        ? 'The current user cannot write Serve config. Run the operator grant command in a terminal once (see hint), or run the enable command with sudo by hand.'
        : '当前用户无权写入 Serve 配置。请在终端执行输出中的 operator 授权命令一次（见提示），或用 sudo 手工执行启用命令。',
      hintCommand: 'sudo tailscale set --operator=$USER',
    };
  }
  const detail = tail(stderr) || tail(stdout);
  return {
    code: 'SERVE_FAILED',
    message: en
      ? `tailscale command failed (exit ${exitLabel})${detail ? `: ${detail}` : ''}`
      : `tailscale 命令失败（退出码 ${exitLabel}）${detail ? `：${detail}` : ''}`,
  };
}

export interface RunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  language?: AccessLanguage;
}

function runCopy(language: AccessLanguage) {
  return language === 'en'
    ? {
        subprocessUnavailable: 'The subprocess service is unavailable; the tailscale CLI cannot run.',
        cliNotFound: (name: string) =>
          `tailscale executable not found (${name}). Install Tailscale, or set tailscalePath in config.`,
        timeout: (ms: number, args: readonly string[]) => `tailscale command timed out (>${ms}ms): ${args.join(' ')}`,
        cancelled: 'Operation cancelled.',
        spawnFailed: (message: string) => `Failed to start tailscale: ${message}`,
      }
    : {
        subprocessUnavailable: 'subprocess 服务不可用，无法运行 tailscale CLI。',
        cliNotFound: (name: string) => `找不到 tailscale 可执行文件（${name}）。请确认已安装 Tailscale，或在配置中填写 tailscalePath。`,
        timeout: (ms: number, args: readonly string[]) => `tailscale 命令超时（>${ms}ms）：${args.join(' ')}`,
        cancelled: '操作已取消。',
        spawnFailed: (message: string) => `无法启动 tailscale：${message}`,
      };
}

function readCollectedInfo(
  reader: { readFrom(fromByte: number): { text: string; lossy?: boolean } } | undefined,
): { text: string; lossy: boolean } {
  try {
    const result = reader?.readFrom(0);
    return { text: result?.text ?? '', lossy: result?.lossy === true };
  } catch {
    return { text: '', lossy: true };
  }
}

function readCollected(reader: { readFrom(fromByte: number): { text: string; lossy?: boolean } } | undefined): string {
  return readCollectedInfo(reader).text;
}

/**
 * Run one fixed tailscale argv through the subprocess service.
 * Never throws for ordinary CLI failures — they come back classified.
 */
export async function runTailscale(
  subprocess: SubprocessLike | undefined,
  executableName: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<CliRunResult> {
  const copy = runCopy(options.language ?? 'zh');
  if (!subprocess) {
    return {
      ok: false,
      failure: { code: 'CLI_NOT_FOUND', message: copy.subprocessUnavailable },
    };
  }

  let executable: string;
  try {
    executable = await subprocess.resolveExecutable(executableName);
  } catch {
    return {
      ok: false,
      failure: {
        code: 'CLI_NOT_FOUND',
        message: copy.cliNotFound(executableName),
      },
    };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const abortFromCaller = (): void => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', abortFromCaller, { once: true });
  }

  try {
    if (options.signal?.aborted) {
      return { ok: false, failure: { code: 'SERVE_FAILED', message: copy.cancelled } };
    }
    const handle = subprocess.spawn({
      argv: [executable, ...args],
      cwd: process.cwd(),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: MAX_STDOUT_BYTES },
        stderr: { maxBytes: MAX_STDERR_BYTES },
      },
      graceMs: 5000,
      signal: controller.signal,
    });
    const outcome = await handle.done;
    const stdoutInfo = readCollectedInfo(handle.collected.stdout);
    const stderrInfo = readCollectedInfo(handle.collected.stderr);
    const stdout = stdoutInfo.text;
    const stderr = stderrInfo.text;
    if (timedOut) {
      return {
        ok: false,
        failure: { code: 'SERVE_FAILED', message: copy.timeout(timeoutMs, args) },
      };
    }
    // Caller abort that settles normally (exit null / signal) is a
    // cancellation, not a generic CLI failure (Minor).
    if (options.signal?.aborted) {
      return { ok: false, failure: { code: 'SERVE_FAILED', message: copy.cancelled } };
    }
    if (outcome.exitCode === 0) return { ok: true, stdout, lossy: stdoutInfo.lossy || stderrInfo.lossy };
    return { ok: false, failure: classifyCliFailure(outcome.exitCode, stdout, stderr, options.language ?? 'zh') };
  } catch (error) {
    if (timedOut) {
      return {
        ok: false,
        failure: { code: 'SERVE_FAILED', message: copy.timeout(timeoutMs, args) },
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    if (options.signal?.aborted) {
      return { ok: false, failure: { code: 'SERVE_FAILED', message: copy.cancelled } };
    }
    return { ok: false, failure: { code: 'SERVE_FAILED', message: copy.spawnFailed(tail(message)) } };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abortFromCaller);
  }
}

/* ------------------------------------------------------------------ *
 * Long-running processes (bundled tailscaled, interactive login)      *
 * ------------------------------------------------------------------ */

export interface LongRunningHandle {
  /** Settled outcome, once the process exits. */
  done: Promise<{ exitCode: number | null; signal: string | null }>;
  /** True once `done` has settled (successfully or not). */
  settled(): boolean;
  terminate(): void;
  stdoutText(): string;
  stderrText(): string;
}

function wrapHandle(handle: ReturnType<SubprocessLike['spawn']>): LongRunningHandle {
  let settled = false;
  void handle.done.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return {
    done: handle.done,
    settled: () => settled,
    terminate: () => {
      try {
        handle.terminate?.();
      } catch {
        // Best effort: disposal of the subprocess service also terminates.
      }
    },
    stdoutText: () => readCollected(handle.collected.stdout),
    stderrText: () => readCollected(handle.collected.stderr),
  };
}

/**
 * Spawn a process expected to outlive the call (the bundled `tailscaled`,
 * or `tailscale up` waiting for browser login). No timeout abort is
 * attached; the caller owns termination — the controller's `dispose()`
 * terminates both handles on plugin unload. (Subprocess-service disposal
 * would also end them, but that is service-level teardown, not something
 * plugin unload can rely on.)
 */
export function spawnLongRunning(
  subprocess: SubprocessLike,
  argv: readonly string[],
  options: { cwd?: string } = {},
): LongRunningHandle {
  const handle = subprocess.spawn({
    argv: [...argv],
    cwd: options.cwd ?? process.cwd(),
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: MAX_STDOUT_BYTES },
      stderr: { maxBytes: MAX_STDERR_BYTES },
    },
    graceMs: 5000,
  });
  return wrapHandle(handle);
}

export function buildDaemonArgs(statePath: string, socketPath: string): string[] {
  // --statedir is load-bearing, not cosmetic: without it the profile
  // local storage is unavailable and ACME certificate fetching for
  // Serve HTTPS fails (GetCertificate errors → TLS internal_error on
  // every inbound handshake). Verified live against 1.106.4.
  return [
    `--state=${statePath}`,
    `--statedir=${path.dirname(statePath)}`,
    `--socket=${socketPath}`,
    '--tun=userspace-networking',
  ];
}
