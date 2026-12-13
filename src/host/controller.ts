/**
 * Access controller: one implementation behind the panel routes and the
 * `tailscale_access` agent tool (one operation, two callers).
 *
 * Runtimes: `system` uses the OS-installed tailscale
 * CLI/daemon exactly as before. `bundled` downloads the official
 * tailscaled tarball into `$DSH_HOME/tailscale-access/` (see
 * `bundled.ts`), runs it unprivileged in userspace-networking mode with
 * its own state/socket there, and drives every command through
 * `--socket`. `auto` (default) picks system when its CLI resolves and
 * bundled otherwise. Login/logout work in both modes: login spawns
 * `tailscale up`, surfaces the browser URL it prints (or `AuthURL` in
 * status), and waits as a managed long-running process owned here.
 *
 * Availability stays defensive: every Host service is fetched through a
 * provider at call time and every probe degrades to `null`.
 *
 * Red line: status/tool outputs never build, return, or log a URL
 * carrying the DSH launch token; `accessUrl` is the clean tailnet URL.
 * The exceptions are `sendLoginLink` and `loginQr` (both panel-only, no
 * tool action): they materialize the token URL transiently — a 0600 file
 * in a random 0700 temp dir shipped via Taildrop and deleted afterwards,
 * or QR SVG path data — never as result text or log lines. (The tailscale
 * *login* URL is a different credential flow: panel-shown by default; the
 * tool only surfaces it when `allowAgentLoginControl` is opted in.)
 */

import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { bundledBinariesPresent, bundledLayout, ensureBundledBinaries } from './bundled.ts';
import type { BundledLayout } from './bundled.ts';
import { AutoTrustAbort, isValidDnsHost, nextPublicUrl, nextTrustedHosts } from './autotrust.ts';
import type { ConfigEditorLike, ConfigTransform } from './autotrust.ts';
// Re-exported for compatibility (tests and index.ts still import from here).
export { isValidDnsHost, nextPublicUrl, nextTrustedHosts };
export type { ConfigEditorLike, ConfigTransform };
import { advertisedHost, buildHints, restartCommand } from './hints.ts';
import { COPY } from './copy.ts';
import type { HintInputs, PortSource } from './hints.ts';
export { buildHints, restartCommand };
export type { HintInputs, PortSource };
import { qrSvg } from './qrcode.ts';
import type {
  AccessFailure,
  AccessHint,
  AccessLanguage,
  AccessResult,
  AccessStatus,
} from '../shared/types.ts';
import {
  buildDaemonArgs,
  buildDisableArgs,
  buildEnableArgs,
  buildLoginArgs,
  buildLogoutArgs,
  buildNodeStatusArgs,
  buildSendFileArgs,
  buildServeStatusArgs,
  bundledArch,
  DEFAULT_BUNDLED_VERSION,
  DEFAULT_BACKEND_PORT,
  describeServeEntry,
  extractAuthUrl,
  isLoopbackProxyTo,
  isOursServeEntry,
  loginLinkHtml,
  normalizePort,
  parseNodeStatus,
  parseServeStatus,
  planDisable,
  planEnable,
  portFromOrigin,
  runTailscale,
  spawnLongRunning,
  withSocket,
} from './tailscale.ts';
import type { BundledArch, CliRunResult, LongRunningHandle, NodeStatusView, ServeStatusView, SubprocessLike } from './tailscale.ts';

export type TailscaleMode = 'auto' | 'system' | 'bundled';

export interface AccessConfig {
  backendPort?: unknown;
  tailscalePath?: string;
  tailscaleMode?: TailscaleMode;
  tailscaleVersion?: string;
  bundledDir?: string;
  /**
   * On enable, automatically add this node's DNS name to the connection
   * row's `trustedHosts` (and the web-runtime row's `publicUrl`) in the
   * profile config, preserving any `--trusted-host`/`--public-url` flag
   * contribution via `!!js` expressions. Default true; set false to only
   * ever show the manual restart command.
   */
  autoTrustHost?: boolean;
  language?: AccessLanguage;
  allowAgentControl?: boolean;
  /**
   * Whether the agent tool may drive interactive login/logout.
   * Default **false** — panel-only, like the Taildrop token link: the
   * login URL is a bearer credential and must not enter model
   * context by default, and logout deserves the panel's two-step
   * confirm rather than a one-step tool call. Set true to opt the tool
   * back in (knowingly accepting both). Independent of
   * `allowAgentControl`, which gates enable/disable.
   */
  allowAgentLoginControl?: boolean;
}

export interface DshProbes {
  origin(): string | null;
  advertisedUrl(): string | null;
  allowsRemoteAuthorities(): boolean | null;
  /**
   * Build the launch-token URL for a clean base URL from DSH's entry-URL
   * providers. SENSITIVE: callers must never log or return the result —
   * its only sanctioned use is the Taildrop send path below.
   */
  authenticatedUrl?(baseUrl: string): string | null;
}

export interface ControllerDeps {
  getSubprocess(): SubprocessLike | undefined;
  /** Profile config editor, when the host provides it (autoTrust). */
  getConfigEditor?(): ConfigEditorLike | undefined;
  probes: DshProbes;
  config: AccessConfig;
  logger?: { warn(message: string, ...rest: unknown[]): void };
  now?: () => number;
  /** Base dir for bundled assets when config has no bundledDir. */
  bundledDirDefault?: string;
  /** Test seam: replace the real download/extract step. */
  downloadBundled?: (layout: BundledLayout, version: string, arch: BundledArch) => Promise<void>;
  /** Test seam: override platform/arch detection for bundled support. */
  platformArch?: { platform: string; arch: string };
}


interface Runtime {
  mode: 'system' | 'bundled' | 'none';
  layout: BundledLayout | null;
  arch: BundledArch | null;
  /** Bundled mode could not become ready (download/unsupported). */
  failure: AccessFailure | null;
}

interface Collected {
  status: AccessStatus;
  runtime: Runtime;
  nodeFailure: AccessFailure | null;
  serveFailure: AccessFailure | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * BackendState → loggedIn tri-state. Only `Running` is logged in; the
 * known logged-out states are false; transitional/unknown states
 * (`Starting`, `NeedsMachineAuth`, garbage) stay null (unknown) instead
 * of being misreported as logged out.
 */
export function loggedInForBackendState(state: string | null): boolean | null {
  if (state === 'Running') return true;
  if (state === 'NeedsLogin' || state === 'NoState' || state === 'Stopped') return false;
  return null;
}

function hasOursEntry(entries: AccessStatus['serve']['entries'], backendPort: number): boolean {
  return entries.some((entry) => isOursServeEntry(entry, backendPort));
}

export class AccessController {
  readonly language: AccessLanguage;
  readonly allowAgentControl: boolean;
  readonly allowAgentLoginControl: boolean;
  readonly autoTrustHost: boolean;
  private readonly deps: ControllerDeps;
  private readonly tailscalePath: string;
  private readonly modeConfig: TailscaleMode;
  private readonly bundledVersion: string;
  private readonly bundledBaseDir: string;
  private readonly configuredPort: number | undefined;
  private readonly now: () => number;

  private systemCliFound: boolean | null = null;
  private bundledEnsure: Promise<void> | null = null;
  private bundledDownloaded = false;
  private daemonHandle: LongRunningHandle | null = null;
  private loginHandle: LongRunningHandle | null = null;
  private loginUrl: string | null = null;
  private loginCancelled = false;
  private authError: string | null = null;
  /** In-flight Taildrop temp dirs (excluded from stale sweeps). */
  private readonly activeLoginDirs = new Set<string>();
  private lastLoginSweepAt = 0;
  /** Promise-chain mutex serializing every mutating operation (M3). */
  private opChain: Promise<void> = Promise.resolve();
  /** Synchronous claim that a login spawn flow is in progress. */
  private loginStarting = false;
  /** In-flight bundled-daemon ensure, shared by concurrent collects. */
  private daemonEnsurePromise: Promise<void> | null = null;
  private disposed = false;

  constructor(deps: ControllerDeps) {
    this.deps = deps;
    this.language = deps.config.language === 'en' ? 'en' : 'zh';
    this.allowAgentControl = deps.config.allowAgentControl !== false;
    this.allowAgentLoginControl = deps.config.allowAgentLoginControl === true;
    this.autoTrustHost = deps.config.autoTrustHost !== false;
    this.tailscalePath =
      typeof deps.config.tailscalePath === 'string' && deps.config.tailscalePath.length > 0
        ? deps.config.tailscalePath
        : 'tailscale';
    this.modeConfig =
      deps.config.tailscaleMode === 'system' || deps.config.tailscaleMode === 'bundled'
        ? deps.config.tailscaleMode
        : 'auto';
    if (deps.config.tailscaleMode !== undefined && this.modeConfig === 'auto' && deps.config.tailscaleMode !== 'auto') {
      deps.logger?.warn(`dsh-tailscale-access: invalid tailscaleMode ${JSON.stringify(deps.config.tailscaleMode)}; using auto`);
    }
    const version = deps.config.tailscaleVersion;
    this.bundledVersion =
      typeof version === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(version) ? version : DEFAULT_BUNDLED_VERSION;
    if (version !== undefined && this.bundledVersion === DEFAULT_BUNDLED_VERSION && version !== DEFAULT_BUNDLED_VERSION) {
      deps.logger?.warn(`dsh-tailscale-access: invalid tailscaleVersion ${JSON.stringify(version)}; using ${DEFAULT_BUNDLED_VERSION}`);
    }
    this.bundledBaseDir =
      typeof deps.config.bundledDir === 'string' && deps.config.bundledDir.length > 0
        ? deps.config.bundledDir
        : deps.bundledDirDefault ?? path.join(homedir(), '.dsh', 'tailscale-access');
    this.now = deps.now ?? (() => Date.now());

    const configured = normalizePort(deps.config.backendPort);
    if (deps.config.backendPort !== undefined && configured === undefined) {
      deps.logger?.warn(
        `dsh-tailscale-access: invalid backendPort ${JSON.stringify(deps.config.backendPort)}; ignoring it`,
      );
    }
    this.configuredPort = configured;
  }

  private copy() {
    return COPY[this.language];
  }

  /** Platform/runtime-appropriate daemon-start hint (undefined = none to show). */
  private daemonDownHintCommand(runtimeMode: Runtime['mode']): string | undefined {
    return process.platform === 'linux' && runtimeMode !== 'bundled'
      ? 'sudo systemctl enable --now tailscaled'
      : undefined;
  }

  /**
   * Serialize mutating operations (enable/disable/login/logout/cancel/
   * send) on one promise chain: panel and tool (or two tabs) can no
   * longer double-spawn `tailscale up` or interleave enable/disable in
   * await gaps. The chain itself never rejects.
   */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(operation, operation);
    this.opChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private resolvePort(): { port: number; source: PortSource } {
    const probed = portFromOrigin(this.deps.probes.origin());
    if (probed !== null) return { port: probed, source: 'probe' };
    if (this.configuredPort !== undefined) return { port: this.configuredPort, source: 'config' };
    return { port: DEFAULT_BACKEND_PORT, source: 'default' };
  }

  /**
   * Cache only the positive result (M5): a transient failure (subprocess
   * service briefly unavailable, CLI just installed) must be retried next
   * operation, not pin auto mode to bundled — a different tailnet node —
   * forever. A cached positive is dropped when a run actually gets
   * CLI_NOT_FOUND (see runCli), so an uninstalled CLI falls back too.
   */
  private async systemCliResolves(): Promise<boolean> {
    if (this.systemCliFound === true) return true;
    const subprocess = this.deps.getSubprocess();
    if (!subprocess) return false;
    try {
      await subprocess.resolveExecutable(this.tailscalePath);
      this.systemCliFound = true;
      return true;
    } catch {
      return false;
    }
  }

  private bundledArchNow(): BundledArch | null {
    const p = this.deps.platformArch ?? { platform: process.platform, arch: process.arch };
    return bundledArch(p.platform, p.arch);
  }

  private layoutNow(): BundledLayout | null {
    const arch = this.bundledArchNow();
    return arch ? bundledLayout(this.bundledBaseDir, this.bundledVersion, arch) : null;
  }

  private async ensureBundled(): Promise<Runtime> {
    const arch = this.bundledArchNow();
    const layout = this.layoutNow();
    if (!arch || !layout) {
      return {
        mode: 'none',
        layout: null,
        arch: null,
        failure: { code: 'UNSUPPORTED_PLATFORM', message: this.copy().unsupportedPlatform },
      };
    }
    try {
      // Re-validate on every resolve (M5): if a previous download's
      // binaries were deleted or lost their executable bit, download
      // again instead of trusting the settled promise forever. While a
      // download is still in flight (`bundledDownloaded` false) callers
      // share it as before.
      if (await bundledBinariesPresent(layout)) {
        this.bundledEnsure = null;
        this.bundledDownloaded = false;
        return { mode: 'bundled', layout, arch, failure: null };
      }
      if (this.bundledDownloaded) {
        this.bundledEnsure = null;
        this.bundledDownloaded = false;
      }
      this.bundledEnsure ??= (async () => {
        if (this.deps.downloadBundled) {
          await this.deps.downloadBundled(layout, this.bundledVersion, arch);
        } else {
          await ensureBundledBinaries(layout, this.bundledVersion, arch, {
            logger: this.deps.logger,
          });
        }
        this.bundledDownloaded = true;
      })();
      await this.bundledEnsure;
      if (!(await bundledBinariesPresent(layout))) {
        throw new Error('bundled binaries missing or not executable after download');
      }
    } catch (error) {
      this.bundledEnsure = null; // allow a later retry
      this.bundledDownloaded = false;
      const message = error instanceof Error ? error.message : String(error);
      return {
        mode: 'none',
        layout,
        arch,
        failure: { code: 'DOWNLOAD_FAILED', message: `${this.copy().downloadFailedPrefix}${message}` },
      };
    }
    return { mode: 'bundled', layout, arch, failure: null };
  }

  /** Resolve once per operation; in auto mode a missing system CLI falls back to bundled. */
  private async resolveRuntime(): Promise<Runtime> {
    if (this.modeConfig === 'bundled') return this.ensureBundled();
    const found = await this.systemCliResolves();
    if (found || this.modeConfig === 'system') {
      return { mode: 'system', layout: null, arch: null, failure: null };
    }
    return this.ensureBundled();
  }

  private async runCli(
    runtime: Runtime,
    args: readonly string[],
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<CliRunResult> {
    const subprocess = this.deps.getSubprocess();
    const options = {
      ...(signal ? { signal } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      language: this.language,
    };
    const result =
      runtime.mode === 'bundled' && runtime.layout
        ? await runTailscale(subprocess, runtime.layout.cliPath, withSocket(args, runtime.layout.socketPath), options)
        : await runTailscale(subprocess, this.tailscalePath, args, options);
    if (!result.ok && result.failure.code === 'CLI_NOT_FOUND') {
      // The executable we believed in is gone: drop the cached verdict
      // (M5) so the next resolve re-probes / re-downloads instead of
      // failing forever on a stale assumption.
      this.systemCliFound = null;
      if (runtime.mode === 'bundled') {
        this.bundledEnsure = null;
        this.bundledDownloaded = false;
      }
    }
    return result;
  }

  /** Ready means the backend finished warming up (not merely socket-up). */
  private async bundledDaemonReady(runtime: Runtime, signal?: AbortSignal, timeoutMs = 2_000): Promise<boolean> {
    const probe = await this.runCli(runtime, buildNodeStatusArgs(), signal, timeoutMs).catch(() => null);
    if (!probe?.ok) return false;
    const view = parseNodeStatus(probe.stdout);
    return view !== null && (view.backendState === 'Running' || view.backendState === 'NeedsLogin');
  }

  /**
   * Start (or reuse) the bundled tailscaled; concurrent collects/system
   * retries share one in-flight ensure instead of racing spawns (M3).
   */
  private async ensureBundledDaemon(runtime: Runtime, signal?: AbortSignal): Promise<void> {
    if (this.daemonEnsurePromise) return this.daemonEnsurePromise;
    const pending = this.ensureBundledDaemonInner(runtime, signal);
    this.daemonEnsurePromise = pending;
    try {
      await pending;
    } finally {
      if (this.daemonEnsurePromise === pending) this.daemonEnsurePromise = null;
    }
  }

  /**
   * Terminate every process this controller spawned (bundled tailscaled
   * and a pending `tailscale up`). Wired into plugin unload by
   * `index.ts` so disabling/reloading the plugin never leaves orphans
   * holding the socket/state or an interactive login.
   */
  dispose(): void {
    this.disposed = true;
    for (const handle of [this.daemonHandle, this.loginHandle]) {
      try {
        handle?.terminate();
      } catch {
        // Best effort: disposal is already in progress.
      }
    }
    this.daemonHandle = null;
    this.loginHandle = null;
    this.loginUrl = null;
  }

  private async ensureBundledDaemonInner(runtime: Runtime, signal?: AbortSignal): Promise<void> {
    if (runtime.mode !== 'bundled' || !runtime.layout || this.disposed) return;
    if (await this.bundledDaemonReady(runtime, signal)) return;

    const subprocess = this.deps.getSubprocess();
    if (!subprocess) return;
    if (!(await bundledBinariesPresent(runtime.layout))) {
      // Deleted/corrupted since resolve: re-download before spawning.
      const fresh = await this.ensureBundled();
      if (fresh.mode !== 'bundled' || !fresh.layout) return;
    }

    // Probes carry a short 2s timeout and the whole wait has a 10s
    // deadline: a hung socket can no longer stretch one status request
    // toward ~3 minutes of full-length CLI runs (M4). If the handle
    // settles while waiting, respawn once instead of giving up.
    let spawnCount = 0;
    const trySpawn = (): boolean => {
      if (this.disposed) return false;
      if (this.daemonHandle && !this.daemonHandle.settled()) return true;
      if (spawnCount >= 2) return false;
      this.daemonHandle = null;
      try {
        this.daemonHandle = spawnLongRunning(
          subprocess,
          [runtime.layout!.daemonPath, ...buildDaemonArgs(runtime.layout!.statePath, runtime.layout!.socketPath)],
          { cwd: runtime.layout!.baseDir },
        );
        spawnCount += 1;
        return true;
      } catch (error) {
        // ENOENT/exec failure: the binaries are gone or broken — force
        // the download path to re-validate on the next resolve (M5).
        this.bundledEnsure = null;
        this.bundledDownloaded = false;
        const message = error instanceof Error ? error.message : String(error);
        this.deps.logger?.warn(`dsh-tailscale-access: bundled daemon spawn failed: ${message}`);
        return false;
      }
    };

    if (!trySpawn()) return;
    // Wait briefly for the backend to finish warming up before the real
    // status runs (an exit-0 status during NoState is not readiness).
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      await sleep(300);
      if (!this.daemonHandle || this.daemonHandle.settled()) {
        if (!trySpawn()) return;
      }
      if (await this.bundledDaemonReady(runtime, signal)) return;
    }
  }

  /** Fold a settled login process into auth state (called on every collect). */
  private async harvestLogin(loggedIn: boolean | null): Promise<void> {
    if (loggedIn === true) this.authError = null;
    const handle = this.loginHandle;
    if (!handle || !handle.settled()) return;
    // Claim synchronously before any await: concurrent collects harvesting
    // the same settled handle must fold it in exactly once (M3).
    this.loginHandle = null;
    const wasCancelled = this.loginCancelled;
    this.loginCancelled = false;
    const outcome = await handle.done.catch(() => null);
    this.loginUrl = null;
    if (loggedIn) {
      this.authError = null;
    } else if (wasCancelled) {
      this.authError = this.copy().loginCancelled;
    } else if (outcome && outcome.exitCode !== 0) {
      const tail = (handle.stderrText() || handle.stdoutText()).trim().slice(-300);
      this.authError = tail || `exit ${outcome.exitCode ?? '?'}`;
    }
  }

  private async collect(signal?: AbortSignal): Promise<Collected> {
    await this.maybeSweepLoginLinks();
    const { port, source } = this.resolvePort();
    const runtime = await this.resolveRuntime();
    if (runtime.mode === 'bundled') await this.ensureBundledDaemon(runtime, signal);

    const [nodeRun, serveRun] =
      runtime.mode === 'none'
        ? [
            { ok: false as const, failure: runtime.failure ?? { code: 'SERVE_FAILED' as const, message: 'runtime unavailable' } },
            { ok: false as const, failure: runtime.failure ?? { code: 'SERVE_FAILED' as const, message: 'runtime unavailable' } },
          ]
        : await Promise.all([
            this.runCli(runtime, buildNodeStatusArgs(), signal),
            this.runCli(runtime, buildServeStatusArgs(), signal),
          ]);

    const node: NodeStatusView | null = nodeRun.ok ? parseNodeStatus(nodeRun.stdout) : null;
    const serveParsed: ServeStatusView | null = serveRun.ok ? parseServeStatus(serveRun.stdout) : null;
    const serve: ServeStatusView = serveParsed ?? { entries: [], parseOk: false };
    // An exit-0 run whose output cannot be parsed (garbage, or truncated
    // past the collection cap — the lossy flag) is a *failure to read*,
    // never an empty state: entries/DNS must not silently vanish, and
    // disable must not mistake it for "already off".
    let nodeFailure: AccessFailure | null = nodeRun.ok ? null : nodeRun.failure;
    if (nodeRun.ok && node === null) {
      nodeFailure = {
        code: 'SERVE_FAILED',
        message: `${this.copy().nodeParseFailed}${nodeRun.lossy ? this.copy().truncatedNote : 'invalid JSON'}`,
      };
    }
    // In 'none' mode both runs are the same synthetic runtime failure; the
    // dedicated runtimeFailure hint carries it, so don't double-report.
    let serveFailure: AccessFailure | null = runtime.mode === 'none' ? null : serveRun.ok ? null : serveRun.failure;
    if (serveRun.ok && serveParsed && !serveParsed.parseOk) {
      serveFailure = {
        code: 'SERVE_FAILED',
        message: `${this.copy().serveParseFailed}${serveRun.lossy ? this.copy().truncatedNote : 'invalid JSON'}`,
      };
    }
    const subprocess = this.deps.getSubprocess();

    const cliFound =
      runtime.mode !== 'none' &&
      subprocess !== undefined &&
      nodeFailure?.code !== 'CLI_NOT_FOUND' &&
      serveFailure?.code !== 'CLI_NOT_FOUND';
    const daemon: AccessStatus['tailscale']['daemon'] =
      node !== null || (serveRun.ok && serveParsed?.parseOk === true)
        ? 'running'
        : nodeFailure?.code === 'DAEMON_DOWN' || serveFailure?.code === 'DAEMON_DOWN'
          ? 'down'
          : 'unknown';
    const loggedIn = loggedInForBackendState(node?.backendState ?? null);
    const ours = serve.entries.some((entry) => isOursServeEntry(entry, port));

    await this.harvestLogin(loggedIn);
    // A harvest that raced a transient unknown probe may have recorded an
    // error for a login that actually succeeded; a confirmed login clears it.
    if (loggedIn === true) this.authError = null;
    const loginPending = this.loginHandle !== null && !this.loginHandle.settled();
    if (node?.authUrl) this.loginUrl = node.authUrl;
    if (loginPending && !this.loginUrl && this.loginHandle) {
      this.loginUrl = extractAuthUrl(`${this.loginHandle.stdoutText()}\n${this.loginHandle.stderrText()}`);
    }

    const dnsName = node?.dnsName ?? null;
    const advertisedUrl = this.deps.probes.advertisedUrl();
    const allowsRemoteAuthorities = this.deps.probes.allowsRemoteAuthorities();

    const status: AccessStatus = {
      tailscale: {
        found: cliFound,
        daemon,
        loggedIn,
        dnsName,
        backendState: node?.backendState ?? null,
      },
      serve: {
        ours,
        entries: serve.entries,
      },
      dsh: {
        origin: this.deps.probes.origin(),
        backendPort: port,
        backendPortSource: source,
        advertisedUrl,
        allowsRemoteAuthorities,
      },
      accessUrl: dnsName ? `https://${dnsName}/` : null,
      peers: node?.peers ?? [],
      runtime: {
        mode: runtime.mode,
        bundledReady: runtime.mode === 'bundled' && daemon === 'running',
        bundledVersion: runtime.layout ? this.bundledVersion : null,
      },
      auth: {
        pending: loginPending,
        url: loginPending ? this.loginUrl : null,
        error: loginPending ? null : this.authError,
      },
      hints: buildHints({
        language: this.language,
        cliFound,
        daemon,
        loggedIn,
        dnsName,
        serveOurs: ours,
        allowsRemoteAuthorities,
        advertisedUrl,
        portSource: source,
        serveFailure,
        runtimeFailure: runtime.failure,
        authError: loginPending ? null : this.authError,
        autoTrust: this.autoTrustHost,
        backendState: node?.backendState ?? null,
        nodeFailure,
        runtimeMode: runtime.mode,
        platform: process.platform,
      }),
      checkedAt: new Date(this.now()).toISOString(),
    };

    return { status, runtime, nodeFailure, serveFailure };
  }

  async status(signal?: AbortSignal): Promise<AccessStatus> {
    return (await this.collect(signal)).status;
  }

  /**
   * Best-effort auto-trust during enable: append this node's DNS name to
   * the connection row's trustedHosts and set web-runtime's publicUrl
   * default in the profile config (hot-reloaded by the Loader, persisted
   * for future default-flag launches). Flag contributions are preserved
   * via `!!js` expressions. Any failure is logged and left to the
   * manual restart-command hint — enabling Serve is never blocked by it.
   */
  private async ensureAutoTrust(before: AccessStatus, signal?: AbortSignal): Promise<void> {
    if (!this.autoTrustHost) return;
    const dnsName = before.tailscale.dnsName;
    if (!dnsName || !isValidDnsHost(dnsName)) return;
    const needTrust = before.dsh.allowsRemoteAuthorities === false;
    const needPublicUrl =
      advertisedHost(before.dsh.advertisedUrl) !== null && advertisedHost(before.dsh.advertisedUrl) !== dnsName;
    if (!needTrust && !needPublicUrl) return;

    const editor = this.deps.getConfigEditor?.();
    if (!editor) {
      this.deps.logger?.warn('dsh-tailscale-access: autoTrustHost on but configEditor unavailable; skipping auto-trust');
      return;
    }
    const accessUrl = `https://${dnsName}/`;

    const patchRow = async (
      entryId: string,
      key: string,
      transform: (current: unknown) => ConfigTransform,
    ): Promise<boolean> => {
      const entry = editor.entries().find((candidate) => candidate.options.id === entryId);
      if (!entry) {
        this.deps.logger?.warn(`dsh-tailscale-access: auto-trust entry "${entryId}" not addressable; skipping`);
        return false;
      }
      const noteRefused = (outcome: ConfigTransform): void => {
        if (outcome.action === 'refuse') {
          this.deps.logger?.warn(`dsh-tailscale-access: auto-trust refused for ${entryId}.${key}: ${outcome.reason}`);
        }
      };

      // Phase 1 (M7): decide from a *read* when the editor offers one.
      // The real configEditor.edit() writes + reconciles (hot-reload)
      // even when the change returns the current config unchanged, so
      // skip/refuse must never reach `edit` at all. The effective value
      // is the override layer's own key when present, else inherited.
      let decided: ConfigTransform | null = null;
      if (typeof editor.configuration === 'function') {
        try {
          const row = editor.configuration().find((candidate) => candidate.entry.options.id === entryId);
          if (row) {
            const currentValue = Object.prototype.hasOwnProperty.call(row.override ?? {}, key)
              ? row.override[key]
              : row.inherited?.[key];
            decided = transform(currentValue);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.deps.logger?.warn(`dsh-tailscale-access: auto-trust configuration read failed for ${entryId}.${key}: ${message}`);
        }
      }
      if (decided && decided.action !== 'set') {
        noteRefused(decided);
        return false;
      }

      // Phase 2: the only path that may write. When phase 1 could not
      // decide (no read API / row missing), the edit callback doubles as
      // the read — but a non-`set` verdict aborts via sentinel *before*
      // the editor persists anything (the callback runs before write).
      const holder: { outcome: ConfigTransform } = { outcome: decided ?? { action: 'skip' } };
      try {
        await editor.edit(entry, (current) => {
          holder.outcome = transform(current[key]);
          if (holder.outcome.action !== 'set') throw new AutoTrustAbort(holder.outcome);
          return { ...current, [key]: holder.outcome.value };
        });
      } catch (error) {
        if (error instanceof AutoTrustAbort) {
          noteRefused(error.outcome);
          return false;
        }
        throw error;
      }
      return holder.outcome.action === 'set';
    };

    // Each row independently: one row's failure never skips the other (M7).
    let changed = false;
    const attemptRow = async (
      entryId: string,
      key: string,
      transform: (current: unknown) => ConfigTransform,
    ): Promise<void> => {
      try {
        changed = (await patchRow(entryId, key, transform)) || changed;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.logger?.warn(`dsh-tailscale-access: auto-trust edit failed for ${entryId}.${key}: ${message}`);
      }
    };
    if (needTrust) {
      await attemptRow('connection', 'trustedHosts', (current) => nextTrustedHosts(current, dnsName, this.language));
    }
    if (needPublicUrl) {
      await attemptRow('web-runtime', 'publicUrl', (current) => nextPublicUrl(current, accessUrl, this.language));
    }
    if (!changed) return;

    // The Loader reconcile is awaited by edit(); poll briefly in case the
    // reloaded services settle asynchronously.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const fresh = (await this.collect(signal)).status;
      const trustOk = !needTrust || fresh.dsh.allowsRemoteAuthorities === true;
      const publicOk = !needPublicUrl || advertisedHost(fresh.dsh.advertisedUrl) === dnsName;
      if (trustOk && publicOk) return;
      await sleep(500);
    }
    this.deps.logger?.warn('dsh-tailscale-access: auto-trust applied but not yet visible in status probes');
  }

  async enable(signal?: AbortSignal): Promise<AccessResult> {
    return this.enqueue(() => this.enableInner(signal));
  }

  private async enableInner(signal?: AbortSignal): Promise<AccessResult> {
    const before = await this.collect(signal);
    const { nodeFailure, runtime } = before;
    if (runtime.mode === 'none' && runtime.failure) {
      return { ok: false, ...runtime.failure, status: before.status };
    }
    if (nodeFailure?.code === 'CLI_NOT_FOUND') {
      return { ok: false, code: 'CLI_NOT_FOUND', message: nodeFailure.message, status: before.status };
    }
    if (before.status.tailscale.daemon === 'down' || nodeFailure?.code === 'DAEMON_DOWN') {
      return {
        ok: false,
        code: 'DAEMON_DOWN',
        message: nodeFailure?.message ?? this.copy().daemonDown,
        hintCommand: this.daemonDownHintCommand(runtime.mode),
        status: before.status,
      };
    }
    if (before.status.tailscale.loggedIn !== true) {
      // Known logged-out (`false`) is NEEDS_LOGIN; transitional states
      // (null: Starting/NeedsMachineAuth/unknown) get their own wording
      // instead of a misleading "not logged in" (Minor).
      if (before.status.tailscale.loggedIn === false) {
        return {
          ok: false,
          code: 'NEEDS_LOGIN',
          message: this.copy().needsLogin,
          hintCommand: 'tailscale up',
          status: before.status,
        };
      }
      const backendState = before.status.tailscale.backendState;
      return {
        ok: false,
        code: 'SERVE_FAILED',
        message:
          backendState === 'Starting'
            ? this.copy().startingWait
            : backendState === 'NeedsMachineAuth'
              ? this.copy().machineAuth
              : this.copy().needsLogin,
        ...(backendState === 'NeedsMachineAuth' ? { hintCommand: 'tailscale up' } : {}),
        status: before.status,
      };
    }

    // The enable plan (M1) and its recheck are only as good as this read:
    // never write Serve config on the basis of an unread state.
    if (before.serveFailure) {
      return { ok: false, ...before.serveFailure, status: before.status };
    }

    const port = before.status.dsh.backendPort ?? this.resolvePort().port;
    // M1: plan before any write (including autoTrust config edits) — a
    // foreign backend on the target authority refuses outright, and an
    // already-ours target is an idempotent no-write success.
    const plan = planEnable(before.status.serve.entries, before.status.tailscale.dnsName, port);
    if (plan.kind === 'refuse') {
      const conflicts = plan.conflicts.map((entry) => describeServeEntry(entry)).join('; ');
      return {
        ok: false,
        code: 'ENABLE_REFUSED',
        message: `${this.copy().enableRefusedPrefix}${conflicts}`,
        status: before.status,
      };
    }

    await this.ensureAutoTrust(before.status, signal);

    if (plan.kind === 'already-ours') {
      const after = await this.collect(signal);
      if (after.serveFailure || !hasOursEntry(after.status.serve.entries, port)) {
        return { ok: false, code: 'SERVE_FAILED', message: this.copy().enableVerifyFailed, status: after.status };
      }
      return { ok: true, status: after.status };
    }

    const run = await this.runCli(runtime, buildEnableArgs(port), signal);
    if (!run.ok) {
      const fresh = await this.collect(signal);
      return { ok: false, ...run.failure, status: fresh.status };
    }
    const after = await this.collect(signal);
    if (after.serveFailure || !hasOursEntry(after.status.serve.entries, port)) {
      return { ok: false, code: 'SERVE_FAILED', message: this.copy().enableVerifyFailed, status: after.status };
    }
    return { ok: true, status: after.status };
  }

  async disable(signal?: AbortSignal): Promise<AccessResult> {
    return this.enqueue(() => this.disableInner(signal));
  }

  private async disableInner(signal?: AbortSignal): Promise<AccessResult> {
    const before = await this.collect(signal);
    const { runtime } = before;
    // C2: "already off" is only meaningful when Serve state was actually
    // read. A missing CLI, a down daemon, runtime `none`, or unparsable
    // output must fail classified — never fake success while the entry
    // may still be live in the daemon.
    if (runtime.mode === 'none' && runtime.failure) {
      return { ok: false, ...runtime.failure, status: before.status };
    }
    if (before.serveFailure) {
      return { ok: false, ...before.serveFailure, status: before.status };
    }
    if (before.nodeFailure?.code === 'CLI_NOT_FOUND') {
      return { ok: false, code: 'CLI_NOT_FOUND', message: before.nodeFailure.message, status: before.status };
    }
    if (before.status.tailscale.daemon === 'down' || before.nodeFailure?.code === 'DAEMON_DOWN') {
      return {
        ok: false,
        code: 'DAEMON_DOWN',
        message: before.nodeFailure?.message ?? this.copy().daemonDown,
        hintCommand: this.daemonDownHintCommand(runtime.mode),
        status: before.status,
      };
    }

    // Plan/verify against the port captured in the before-status, not a
    // fresh probe that could flip mid-operation.
    const port = before.status.dsh.backendPort ?? this.resolvePort().port;
    const plan = planDisable(before.status.serve.entries, port);

    if (plan.kind === 'already-off') {
      return { ok: true, status: before.status };
    }
    if (plan.kind === 'refuse') {
      const others = plan.others.map((entry) => describeServeEntry(entry)).join('; ');
      return {
        ok: false,
        code: 'DISABLE_REFUSED',
        message: `${this.copy().disableRefusedPrefix}${others}`,
        status: before.status,
      };
    }

    for (const httpsPort of plan.httpsPorts) {
      const run = await this.runCli(runtime, buildDisableArgs(httpsPort), signal);
      if (!run.ok) {
        const fresh = await this.collect(signal);
        return { ok: false, ...run.failure, status: fresh.status };
      }
    }
    const after = await this.collect(signal);
    if (after.serveFailure || hasOursEntry(after.status.serve.entries, port)) {
      return { ok: false, code: 'SERVE_FAILED', message: this.copy().disableVerifyFailed, status: after.status };
    }
    return { ok: true, status: after.status };
  }

  /**
   * Start interactive login (`tailscale up`) and return as soon as the
   * browser URL is known (or the short wait elapses). Idempotent while a
   * login is pending; a no-op once logged in.
   */
  async login(signal?: AbortSignal): Promise<AccessResult> {
    return this.enqueue(() => this.loginInner(signal));
  }

  /**
   * Claim the login spawn synchronously, before any await in the flow:
   * even if the mutex were bypassed, a second caller observes the claim
   * instead of double-spawning `tailscale up` (M3).
   */
  private async loginInner(signal?: AbortSignal): Promise<AccessResult> {
    if (this.loginStarting) {
      const current = await this.collect(signal);
      return { ok: true, status: current.status };
    }
    this.loginStarting = true;
    try {
      return await this.loginFlow(signal);
    } finally {
      this.loginStarting = false;
    }
  }

  private async loginFlow(signal?: AbortSignal): Promise<AccessResult> {
    const before = await this.collect(signal);
    const { runtime } = before;
    if (runtime.mode === 'none' && runtime.failure) {
      return { ok: false, ...runtime.failure, status: before.status };
    }
    if (before.status.tailscale.loggedIn === true) {
      return { ok: true, status: before.status };
    }
    if (before.status.auth.pending) {
      return { ok: true, status: before.status };
    }
    if (before.nodeFailure?.code === 'CLI_NOT_FOUND') {
      return { ok: false, code: 'CLI_NOT_FOUND', message: before.nodeFailure.message, status: before.status };
    }
    if (before.status.tailscale.daemon === 'down' && runtime.mode === 'system') {
      return {
        ok: false,
        code: 'DAEMON_DOWN',
        message: before.nodeFailure?.message ?? this.copy().daemonDown,
        hintCommand: this.daemonDownHintCommand(runtime.mode),
        status: before.status,
      };
    }

    const subprocess = this.deps.getSubprocess();
    if (!subprocess) {
      return { ok: false, code: 'CLI_NOT_FOUND', message: this.copy().cliMissingService, status: before.status };
    }

    try {
      const argv =
        runtime.mode === 'bundled' && runtime.layout
          ? [runtime.layout.cliPath, ...buildLoginArgs(runtime.layout.socketPath)]
          : [await subprocess.resolveExecutable(this.tailscalePath), 'up'];
      this.loginCancelled = false;
      this.authError = null;
      this.loginUrl = null;
      this.loginHandle = spawnLongRunning(subprocess, argv, {
        cwd: runtime.layout?.baseDir ?? process.cwd(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, code: 'SERVE_FAILED', message: message, status: before.status };
    }

    // Give `up` a moment to print its URL (or status to expose AuthURL).
    for (let attempt = 0; attempt < 8 && this.loginHandle && !this.loginHandle.settled(); attempt += 1) {
      const url =
        extractAuthUrl(`${this.loginHandle.stdoutText()}\n${this.loginHandle.stderrText()}`) ?? this.loginUrl;
      if (url) break;
      await sleep(350);
      const probe = await this.runCli(runtime, buildNodeStatusArgs(), signal).catch(() => null);
      if (probe?.ok) {
        const view = parseNodeStatus(probe.stdout);
        if (view?.authUrl) {
          this.loginUrl = view.authUrl;
          break;
        }
      }
    }

    const after = await this.collect(signal);
    // Derive ok from the post-state (Minor): a fast-failing `up` (non-zero
    // exit harvested into auth.error) must not be reported as success —
    // neither here nor by the tool's "already logged in" wording.
    if (after.status.tailscale.loggedIn === true || after.status.auth.pending) {
      return { ok: true, status: after.status };
    }
    const detail = after.status.auth.error ?? this.copy().loginExitedNotLoggedIn;
    return {
      ok: false,
      code: 'LOGIN_FAILED',
      message: `${this.copy().loginFailedPrefix}${detail}`,
      status: after.status,
    };
  }

  /** Terminate a pending interactive login (panel cancel). */
  async cancelLogin(): Promise<AccessStatus> {
    return this.enqueue(async () => this.cancelLoginInner());
  }

  private async cancelLoginInner(): Promise<AccessStatus> {
    if (this.loginHandle && !this.loginHandle.settled()) {
      this.loginCancelled = true;
      this.loginHandle.terminate();
    }
    return this.status();
  }

  /** Ensure the plugin base dir exists and is owner-only (0700). */
  private async ensurePrivateBaseDir(): Promise<void> {
    await mkdir(this.bundledBaseDir, { recursive: true, mode: 0o700 });
    try {
      await chmod(this.bundledBaseDir, 0o700);
    } catch {
      // Best effort (e.g. FS without chmod): the per-send mkdtemp dir is
      // still 0700 and the file write is O_EXCL 0600.
    }
  }

  /**
   * Remove stale `login-link-*` temp dirs left by a crashed/killed send
   * Entries modified in the last 10s and currently-active
   * send dirs are left alone, so a sweep can never delete the file a
   * concurrent `file cp` is reading. Symlinks are unlinked, never
   * followed. Warnings never contain file contents.
   */
  async sweepStaleLoginLinks(nowMs: number = Date.now()): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.bundledBaseDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!/^login-link-/.test(name)) continue;
      const full = path.join(this.bundledBaseDir, name);
      if (this.activeLoginDirs.has(full)) continue;
      try {
        const info = await lstat(full);
        if (nowMs - info.mtimeMs < 10_000) continue;
        await rm(full, { recursive: true, force: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.logger?.warn(`dsh-tailscale-access: stale login-link sweep failed for ${name}: ${message}`);
      }
    }
  }

  /** Throttled sweep from the read path (at most once a minute). */
  private async maybeSweepLoginLinks(): Promise<void> {
    const nowMs = Date.now();
    if (nowMs - this.lastLoginSweepAt < 60_000) return;
    this.lastLoginSweepAt = nowMs;
    await this.sweepStaleLoginLinks(nowMs);
  }

  /**
   * Send the full launch-token login URL to one of the owner's own
   * devices via Taildrop (`tailscale file cp`). Panel-only by design —
   * there is deliberately no agent-tool action for this, so the token
   * never enters model context. Guardrails: the target must match an
   * online peer from the current status view; the URL exists only in a
   * 0600 temp file that is deleted in `finally`; neither the result
   * objects nor any log line contain the URL or token.
   */
  async sendLoginLink(device: string, signal?: AbortSignal): Promise<AccessResult> {
    return this.enqueue(() => this.sendLoginLinkInner(device, signal));
  }

  private async sendLoginLinkInner(device: string, signal?: AbortSignal): Promise<AccessResult> {
    const copy = this.copy();
    const before = await this.collect(signal);
    const { runtime } = before;
    if (runtime.mode === 'none' && runtime.failure) {
      return { ok: false, ...runtime.failure, status: before.status };
    }
    const baseUrl = before.status.accessUrl;
    if (!baseUrl) {
      return { ok: false, code: 'SEND_FAILED', message: copy.sendNoDns, status: before.status };
    }
    // Match priority: full DNS name, then IP, then short name — and prefer
    // an online peer within the winning tier over an offline same-name one.
    // The echoed device string is truncated (route bodies can be huge).
    const peers = before.status.peers;
    const byDns = peers.filter((candidate) => candidate.dnsName === device);
    const byIp = byDns.length ? [] : peers.filter((candidate) => candidate.ip === device);
    const pool = byDns.length ? byDns : byIp.length ? byIp : peers.filter((candidate) => candidate.name === device);
    const peer = pool.find((candidate) => candidate.online) ?? pool[0];
    if (!peer) {
      const shown = device.length > 80 ? `${device.slice(0, 80)}…` : device;
      return { ok: false, code: 'SEND_FAILED', message: `${copy.sendDeviceNotFound}${shown}`, status: before.status };
    }
    if (!peer.online || (!peer.ip && !peer.dnsName)) {
      return { ok: false, code: 'SEND_FAILED', message: `${copy.sendDeviceOffline}${peer.name}`, status: before.status };
    }
    const sendTarget = peer.ip ?? peer.dnsName!;

    const authenticatedUrl = this.deps.probes.authenticatedUrl?.(baseUrl) ?? null;
    if (!authenticatedUrl) {
      return { ok: false, code: 'SEND_FAILED', message: copy.sendNoLink, status: before.status };
    }

    // M2: never a predictable path. The base dir is forced 0700, the send
    // lives in a fresh mkdtemp (0700) dir, and the file is created O_EXCL
    // (`wx`) 0600 — a pre-planted symlink or 0644 file cannot capture the
    // token URL, and concurrent sends never share a path.
    await this.sweepStaleLoginLinks();
    await this.ensurePrivateBaseDir();
    const tmpDir = await mkdtemp(path.join(this.bundledBaseDir, 'login-link-'));
    this.activeLoginDirs.add(tmpDir);
    const tmpPath = path.join(tmpDir, 'link.html');
    try {
      await writeFile(tmpPath, loginLinkHtml(authenticatedUrl, this.language), { mode: 0o600, flag: 'wx' });
      let run = await this.runCli(runtime, buildSendFileArgs(tmpPath, sendTarget), signal);
      if (!run.ok && run.failure.code === 'DAEMON_DOWN') {
        // Transient: the daemon may have been mid-restart (e.g. plugin
        // reload). Wait for readiness and retry the send once.
        await this.ensureBundledDaemon(runtime, signal);
        await sleep(600);
        run = await this.runCli(runtime, buildSendFileArgs(tmpPath, sendTarget), signal);
      }
      if (!run.ok) {
        const fresh = await this.collect(signal);
        return {
          ok: false,
          code: 'SEND_FAILED',
          message: `${copy.sendFailed}${run.failure.message}`,
          status: fresh.status,
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const fresh = await this.collect(signal).catch(() => before);
      return { ok: false, code: 'SEND_FAILED', message: `${copy.sendFailed}${message}`, status: fresh.status };
    } finally {
      this.activeLoginDirs.delete(tmpDir);
      try {
        await rm(tmpDir, { recursive: true, force: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.logger?.warn(`dsh-tailscale-access: failed to remove login-link temp dir: ${message}`);
      }
    }

    const after = await this.collect(signal);
    return {
      ok: true,
      status: after.status,
      message: copy.sendDone.replace('{device}', peer.name),
    };
  }

  /**
   * Render the full launch-token login URL as a QR code (SVG) for the
   * owner to scan with another device's camera. Panel-only, like the
   * Taildrop send: the response carries only SVG path data — the token
   * URL itself is never returned or logged in text form.
   */
  async loginQr(
    signal?: AbortSignal,
  ): Promise<{ ok: true; svg: string } | { ok: false; code: 'SEND_FAILED'; message: string }> {
    const copy = this.copy();
    const before = await this.collect(signal);
    const baseUrl = before.status.accessUrl;
    if (!baseUrl) {
      return { ok: false, code: 'SEND_FAILED', message: copy.sendNoDns };
    }
    const authenticatedUrl = this.deps.probes.authenticatedUrl?.(baseUrl) ?? null;
    if (!authenticatedUrl) {
      return { ok: false, code: 'SEND_FAILED', message: copy.sendNoLink };
    }
    try {
      return { ok: true, svg: qrSvg(authenticatedUrl) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, code: 'SEND_FAILED', message: `${copy.sendFailed}${message}` };
    }
  }

  /**
   * Log this node out of its tailnet (`tailscale logout`). Any pending
   * login is terminated first. Serve state is left as the daemon keeps
   * it; re-login is required before Serve answers again.
   */
  async logout(signal?: AbortSignal): Promise<AccessResult> {
    return this.enqueue(() => this.logoutInner(signal));
  }

  private async logoutInner(signal?: AbortSignal): Promise<AccessResult> {
    if (this.loginHandle && !this.loginHandle.settled()) {
      this.loginCancelled = true;
      this.loginHandle.terminate();
      this.loginHandle = null;
    }
    const before = await this.collect(signal);
    const { runtime } = before;
    if (runtime.mode === 'none' && runtime.failure) {
      return { ok: false, ...runtime.failure, status: before.status };
    }
    const run = await this.runCli(runtime, buildLogoutArgs(), signal);
    if (!run.ok) {
      const fresh = await this.collect(signal);
      return { ok: false, ...run.failure, status: fresh.status };
    }
    this.authError = null;
    const after = await this.collect(signal);
    return { ok: true, status: after.status };
  }
}
