/**
 * Status hints and their localized copy: the pure decision matrix
 * behind the panel's "Suggested fixes" (and the tool's hint lines).
 * No I/O, no controller state — inputs in, hints out. The controller
 * (`controller.ts`) assembles the inputs from live probes.
 */

import type { AccessFailure, AccessHint, AccessLanguage } from '../shared/types.ts';

export type PortSource = 'probe' | 'config' | 'default';

export const COPY = {
  zh: {
    cliMissingService: 'subprocess 服务不可用，无法运行 tailscale CLI。',
    daemonDown: 'Tailscale daemon 未运行（tailscaled 不可达）。',
    startingWait: 'Tailscale 后端正在启动中，请稍等片刻后刷新状态。',
    machineAuth: '节点正在等待管理员在 Tailscale 后台批准（NeedsMachineAuth）。请完成登录/批准后刷新状态。',
    needsLogin: 'Tailscale daemon 正在运行，但尚未登录 tailnet。请在终端完成登录，或在面板中点「登录 Tailscale」。',
    serveOff: 'Serve 尚未发布本机 DSH 后端。登录正常时可直接点击「启用 Serve」（无需命令）。',
    trustedMissing:
      'DSH 未允许远程 authority（--trusted-host 未配置）：远端设备打开干净 URL 会被栅栏拒绝。请由机主用下面命令重启 DSH；插件不会改写启动配置。',
    trustedMissingAuto:
      'DSH 尚未信任本机节点 DNS 名：远端会被栅栏拒绝。点击「启用 Serve」时将自动把该 DNS 名与公告地址写入 profile 配置（保留启动参数的贡献，热重载生效、无需重启，之后默认启动即可用）。',
    publicUrlMismatch:
      'DSH 公告地址（--public-url）的主机名与节点 DNS 名不一致，远端访问可能被栅栏拒绝。请由机主用下面命令重启 DSH。',
    portFallback:
      '无法从 DSH 探针或配置得到监听端口，已回退到 3080。若 DSH 监听其他端口，请在 cordis.patch.yml 的 config 中设置 backendPort。',
    cliNotFound: '未找到 tailscale 可执行文件，且内置运行时不可用。请先安装 Tailscale，或检查内置下载（见提示）。',
    serveReadFailed: '读取 Serve 状态失败：',
    serveParseFailed: 'Serve 状态输出不可解析（可能被截断），无法确认当前条目：',
    nodeParseFailed: 'Tailscale 状态输出不可解析（可能被截断）：',
    truncatedNote: '输出超过收集上限被截断',
    enableRefusedPrefix: '目标 Serve 挂载已指向其他后端，启用会覆盖它，已拒绝：',
    enableVerifyFailed: '启用命令返回成功，但复查未发现指向本机回环后端的 Serve 条目。请运行 tailscale serve status 人工核对。',
    disableVerifyFailed: '关闭命令返回成功，但复查仍发现本机回环后端条目。请运行 tailscale serve status 人工核对。',
    disableRefusedPrefix: '同一 host:port 下还有其他 Serve 条目，自动关闭会一并删除它们，已拒绝：',
    downloadFailedPrefix: '下载内置 tailscaled 失败：',
    unsupportedPlatform: '当前平台不支持内置 tailscaled（仅 Linux/macOS 可下载官方包）。请安装系统版 Tailscale，或将 tailscaleMode 设为 system。',
    loginFailedPrefix: '登录未完成：',
    loginCancelled: '登录已取消。',
    loginExitedNotLoggedIn: '`tailscale up` 已退出，但节点尚未登录。',
    daemonStartFailed: '内置 tailscaled 启动失败：',
    sendNoLink: '无法生成登录链接（connection 服务不可用），无法发送。',
    sendNoDns: '尚无节点 DNS 名，登录后才能生成登录链接。',
    sendDeviceNotFound: '目标设备不在 tailnet 中：',
    sendDeviceOffline: '目标设备当前离线：',
    sendDone: '登录链接已通过 Taildrop 发送到 {device}。请在该设备上打开文件、完成登录后删除文件。',
    sendFailed: 'Taildrop 发送失败：',
  },
  en: {
    cliMissingService: 'The subprocess service is unavailable, so the tailscale CLI cannot run.',
    daemonDown: 'The Tailscale daemon is not running (tailscaled unreachable).',
    startingWait: 'The Tailscale backend is starting; wait a moment, then refresh status.',
    machineAuth: 'This node is waiting for an admin to approve it in the Tailscale console (NeedsMachineAuth). Finish login/approval, then refresh status.',
    needsLogin: 'The Tailscale daemon is running but not logged in to a tailnet. Finish login in a terminal, or use "Login to Tailscale" in the panel.',
    serveOff: 'Serve does not publish this DSH backend yet. When logged in, just click "Enable Serve" (no command needed).',
    trustedMissing:
      'DSH does not allow remote authorities (--trusted-host is not configured): the fence will reject the clean URL from another device. Restart DSH with the command below (owner-run; the plugin never rewrites launch config).',
    trustedMissingAuto:
      'DSH does not trust this node DNS name yet: remote devices will be rejected by the fence. Clicking "Enable Serve" automatically writes it (plus the advertised URL) into the profile config with hot reload — no DSH restart needed, and default-flag launches work from then on.',
    publicUrlMismatch:
      'The DSH advertised URL (--public-url) host does not match the node DNS name, so remote access may be rejected. Restart DSH with the command below.',
    portFallback:
      'Neither the DSH probe nor the config yielded a listen port; falling back to 3080. If DSH listens elsewhere, set backendPort in cordis.patch.yml.',
    cliNotFound: 'The tailscale executable was not found and the bundled runtime is unavailable. Install Tailscale, or check the bundled download (see hints).',
    serveReadFailed: 'Failed to read Serve status: ',
    serveParseFailed: 'Serve status output could not be parsed (possibly truncated); current entries cannot be confirmed: ',
    nodeParseFailed: 'Tailscale status output could not be parsed (possibly truncated): ',
    truncatedNote: 'output exceeded the collection limit and was truncated',
    enableRefusedPrefix: 'The target Serve mount already points at another backend; enabling would overwrite it, so it was refused: ',
    enableVerifyFailed:
      'The enable command succeeded but no Serve entry pointing at the loopback backend was found on recheck. Run tailscale serve status to inspect.',
    disableVerifyFailed:
      'The disable command succeeded but the loopback backend entry is still present on recheck. Run tailscale serve status to inspect.',
    disableRefusedPrefix:
      'Other Serve entries share the same host:port; an automatic disable would remove them too, so it was refused: ',
    downloadFailedPrefix: 'Failed to download the bundled tailscaled: ',
    unsupportedPlatform: 'The bundled tailscaled is not available on this platform (official tarballs cover Linux/macOS). Install system Tailscale, or set tailscaleMode to system.',
    loginFailedPrefix: 'Login did not complete: ',
    loginCancelled: 'Login was cancelled.',
    loginExitedNotLoggedIn: '`tailscale up` exited but the node is not logged in.',
    daemonStartFailed: 'Failed to start the bundled tailscaled: ',
    sendNoLink: 'Cannot build the login link (connection service unavailable); nothing was sent.',
    sendNoDns: 'No node DNS name yet; the login link is available after login.',
    sendDeviceNotFound: 'Target device is not in the tailnet: ',
    sendDeviceOffline: 'Target device is currently offline: ',
    sendDone: 'Login link sent via Taildrop to {device}. Open the file on that device to finish signing in, then delete the file.',
    sendFailed: 'Taildrop send failed: ',
  },
} as const;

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
