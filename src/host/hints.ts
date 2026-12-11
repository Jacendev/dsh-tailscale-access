/**
 * Status hints and their localized copy: the pure decision matrix
 * behind the panel's "Suggested fixes" (and the tool's hint lines).
 * No I/O, no controller state — inputs in, hints out. The controller
 * (`controller.ts`) assembles the inputs from live probes.
 */

import type { AccessFailure, AccessHint, AccessLanguage } from '../shared/types.ts';
import { COPY } from './copy.ts';

export type PortSource = 'probe' | 'config' | 'default';

export function restartCommand(dnsName: string): string {
  return `dsh --profile web --public-url https://${dnsName}/ --trusted-host ${dnsName}`;
}

export interface HintInputs {
  language: AccessLanguage;
  cliFound: boolean;
  daemon: 'running' | 'down' | 'unknown';
  loggedIn: boolean | null;
  dnsName: string | null;
  serveOurs: boolean;
  allowsRemoteAuthorities: boolean | null;
  advertisedUrl: string | null;
  portSource: PortSource | null;
  serveFailure: AccessFailure | null;
  runtimeFailure: AccessFailure | null;
  authError: string | null;
  autoTrust: boolean;
  /** Raw backend state, for Starting/NeedsMachineAuth guidance. */
  backendState?: string | null;
  /** Node-status read failure (e.g. unparsable output), surfaced verbatim. */
  nodeFailure?: AccessFailure | null;
  /** Runtime mode: bundled manages its own daemon — no systemctl hint. */
  runtimeMode?: 'system' | 'bundled' | 'none' | null;
  /** Host platform for platform-specific daemon hints. */
  platform?: string;
}

export function advertisedHost(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

export function buildHints(inputs: HintInputs): AccessHint[] {
  const copy = COPY[inputs.language];
  const hints: AccessHint[] = [];

  if (inputs.runtimeFailure) {
    hints.push({
      code: inputs.runtimeFailure.code,
      message: inputs.runtimeFailure.message,
      ...(inputs.runtimeFailure.hintCommand ? { command: inputs.runtimeFailure.hintCommand } : {}),
    });
  }
  if (!inputs.cliFound && !inputs.runtimeFailure) {
    hints.push({ code: 'CLI_NOT_FOUND', message: copy.cliNotFound });
  }
  if (inputs.daemon === 'down') {
    // systemctl is a Linux/system-daemon hint only: bundled mode manages
    // its own userspace daemon, and macOS has no systemctl (Minor).
    const platform = inputs.platform ?? process.platform;
    const command =
      platform === 'linux' && inputs.runtimeMode !== 'bundled' ? 'sudo systemctl enable --now tailscaled' : undefined;
    hints.push({
      code: 'DAEMON_DOWN',
      message: copy.daemonDown,
      ...(command ? { command } : {}),
    });
  } else if (inputs.cliFound && inputs.daemon === 'running' && inputs.loggedIn === false) {
    hints.push({ code: 'NEEDS_LOGIN', message: copy.needsLogin, command: 'tailscale up' });
  }

  if (inputs.backendState === 'Starting') {
    hints.push({ code: 'STARTING', message: copy.startingWait });
  } else if (inputs.backendState === 'NeedsMachineAuth') {
    hints.push({ code: 'NEEDS_MACHINE_AUTH', message: copy.machineAuth, command: 'tailscale up' });
  }

  if (
    inputs.nodeFailure &&
    inputs.nodeFailure.code !== 'CLI_NOT_FOUND' &&
    inputs.nodeFailure.code !== 'DAEMON_DOWN'
  ) {
    hints.push({ code: inputs.nodeFailure.code, message: inputs.nodeFailure.message });
  }

  if (inputs.authError) {
    hints.push({ code: 'LOGIN_FAILED', message: `${copy.loginFailedPrefix}${inputs.authError}` });
  }

  if (inputs.serveFailure && inputs.serveFailure.code !== 'CLI_NOT_FOUND' && inputs.serveFailure.code !== 'DAEMON_DOWN') {
    hints.push({ code: inputs.serveFailure.code, message: `${copy.serveReadFailed}${inputs.serveFailure.message}` });
  }

  if (inputs.loggedIn && inputs.dnsName && !inputs.serveOurs) {
    hints.push({ code: 'SERVE_OFF', message: copy.serveOff });
  }

  if (inputs.dnsName && inputs.allowsRemoteAuthorities === false) {
    hints.push(
      inputs.autoTrust
        ? { code: 'TRUSTED_HOST_MISSING', message: copy.trustedMissingAuto }
        : {
            code: 'TRUSTED_HOST_MISSING',
            message: copy.trustedMissing,
            command: restartCommand(inputs.dnsName),
          },
    );
  }

  const host = advertisedHost(inputs.advertisedUrl);
  if (inputs.dnsName && inputs.serveOurs && host && host !== inputs.dnsName) {
    hints.push({
      code: 'PUBLIC_URL_MISMATCH',
      message: copy.publicUrlMismatch,
      command: restartCommand(inputs.dnsName),
    });
  }

  if (inputs.portSource === 'default') {
    hints.push({ code: 'BACKEND_PORT_UNKNOWN', message: copy.portFallback });
  }

  return hints;
}
