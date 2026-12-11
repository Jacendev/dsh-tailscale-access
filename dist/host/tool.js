/**
 * The agent-facing tool.
 *
 * The same controller backs the tool and the settings panel, so an enable
 * issued by the model and one clicked by the owner behave identically
 * (one operation, two callers). `allowAgentControl: false` gates only
 * this layer: the panel keeps working for the owner.
 *
 * Login asymmetry (owner's call): interactive login/logout
 * are gated by the *separate* `allowAgentLoginControl` switch, default
 * off (panel-only). The login URL is a bearer-style credential — when
 * the switch is off the tool neither shows it nor returns it in the
 * status object, mirroring the panel-only Taildrop token link; logout
 * keeps the panel's two-step confirm instead of a one-step tool call.
 *
 * Red line: results never contain a launch-token URL. The summary shows
 * the clean tailnet address only.
 */
const ACTION_DESCRIPTIONS = {
    status: 'View daemon/login/Serve/DNS state, runtime (system|bundled), and the clean (token-free) access URL.',
    enable: 'Publish the loopback DSH backend as tailnet-only HTTPS via Tailscale Serve.',
    disable: 'Remove only this plugin\'s Serve entry (never a full reset).',
    login: 'Start interactive Tailscale login; returns the browser URL the owner must open (pending until they finish). Panel-only unless allowAgentLoginControl=true.',
    logout: 'Log this node out of its tailnet and terminate any pending login. Panel-only unless allowAgentLoginControl=true.',
};
function summarize(status) {
    const ts = status.tailscale;
    const lines = [
        `tailscale: found=${ts.found} daemon=${ts.daemon} loggedIn=${ts.loggedIn ?? 'unknown'} dns=${ts.dnsName ?? '-'} backend=${ts.backendState ?? '-'}`,
        `serve: ours=${status.serve.ours} entries=${status.serve.entries.map((e) => `${e.authority}${e.mount}->${e.proxy ?? e.target ?? e.kind}`).join(', ') || '(none)'}`,
        `dsh: backendPort=${status.dsh.backendPort ?? '-'} (${status.dsh.backendPortSource ?? 'unknown'}) advertised=${status.dsh.advertisedUrl ?? '-'} allowsRemoteAuthorities=${status.dsh.allowsRemoteAuthorities ?? 'unknown'}`,
        `runtime: mode=${status.runtime.mode}${status.runtime.bundledVersion ? ` bundledVersion=${status.runtime.bundledVersion}` : ''}`,
        `accessUrl: ${status.accessUrl ?? '(unavailable)'}`,
    ];
    if (status.auth.pending) {
        lines.push(`login: pending${status.auth.url ? ` — open in a browser: ${status.auth.url}` : ' — waiting for the login URL…'}`);
    }
    else if (status.auth.error) {
        lines.push(`login: last attempt failed: ${status.auth.error}`);
    }
    for (const hint of status.hints) {
        lines.push(`hint[${hint.code}]: ${hint.message}${hint.command ? ` | command: ${hint.command}` : ''}`);
    }
    return lines.join('\n');
}
export function createTailscaleAccessTool(controller) {
    const enableDisabled = (action) => ({
        summary: `Agent control of ${action} is disabled by config (allowAgentControl=false). Ask the owner to use the "Tailscale access" settings panel instead.`,
        ok: false,
        code: 'AGENT_CONTROL_DISABLED',
    });
    const loginPanelOnly = (action) => ({
        summary: `Agent ${action} is panel-only by default (allowAgentLoginControl=false): the login URL is a credential that must not enter model context, and logout needs the panel's two-step confirm. Ask the owner to use the "Tailscale access" settings panel.`,
        ok: false,
        code: 'AGENT_CONTROL_DISABLED',
    });
    /**
     * Strip what the tool must not see from status objects (nested ones
     * included, not just summaries): the login URL unless the owner opted
     * the tool into login control, and the peer list always — device
     * names/IPs serve only the panel's Taildrop target picker (there is
     * deliberately no tool action for Taildrop), so they never enter
     * model context.
     */
    const redactForTool = (status) => ({
        ...status,
        peers: [],
        auth: controller.allowAgentLoginControl ? status.auth : { ...status.auth, url: null },
    });
    const fromResult = (result, fallbackSummary) => {
        if (result.ok) {
            return { summary: fallbackSummary, ok: true, status: redactForTool(result.status) };
        }
        const lines = [`${result.code}: ${result.message}`];
        if (result.hintCommand)
            lines.push(`hint command: ${result.hintCommand}`);
        if (result.status)
            lines.push(summarize(redactForTool(result.status)));
        return {
            summary: lines.join('\n'),
            ok: false,
            code: result.code,
            message: result.message,
            hintCommand: result.hintCommand ?? null,
            ...(result.status ? { status: redactForTool(result.status) } : {}),
        };
    };
    return {
        name: 'tailscale_access',
        description: 'Manage publishing this machine\'s DSH Web GUI to the owner\'s own tailnet devices via Tailscale Serve. status reports daemon/login/Serve/DNS state, the runtime (system install or bundled tailscaled), and the clean token-free access URL; enable publishes the loopback backend as tailnet-only HTTPS; disable removes only this plugin\'s Serve entry; login starts interactive login and returns the browser URL for the owner; logout logs this node out. login/logout are panel-only unless allowAgentLoginControl=true (the login URL then stays out of results). Never call this speculatively or on a timer — status runs two CLI subprocesses, so only invoke it when the user asks about remote/tailnet access. It never returns a URL carrying a launch token.',
        parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
                action: {
                    type: 'string',
                    description: Object.entries(ACTION_DESCRIPTIONS)
                        .map(([action, text]) => `${action}: ${text}`)
                        .join(' | '),
                    enum: Object.keys(ACTION_DESCRIPTIONS),
                },
            },
            required: ['action'],
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: true,
                properties: {
                    summary: { type: 'string' },
                },
                required: ['summary'],
            },
            render: (_args, value) => {
                const summary = value?.summary ?? '';
                return [{ type: 'text', text: summary }];
            },
        },
        async execute(args, exec) {
            const action = String(args.action ?? 'status');
            const signal = exec.signal;
            switch (action) {
                case 'status': {
                    const status = redactForTool(await controller.status(signal));
                    return { summary: summarize(status), ok: true, status };
                }
                case 'enable': {
                    if (!controller.allowAgentControl)
                        return enableDisabled('enable');
                    const result = await controller.enable(signal);
                    return fromResult(result, 'Tailscale Serve enabled for the DSH backend.');
                }
                case 'disable': {
                    if (!controller.allowAgentControl)
                        return enableDisabled('disable');
                    const result = await controller.disable(signal);
                    return fromResult(result, 'This plugin\'s Tailscale Serve entry was removed.');
                }
                case 'login': {
                    if (!controller.allowAgentControl)
                        return enableDisabled('login');
                    if (!controller.allowAgentLoginControl)
                        return loginPanelOnly('login');
                    const result = await controller.login(signal);
                    if (!result.ok)
                        return fromResult(result, '');
                    const pendingNote = result.status.auth.pending
                        ? result.status.auth.url
                            ? `Login pending — the owner must open this URL in a browser: ${result.status.auth.url}`
                            : 'Login pending — the browser URL is not available yet; check status again shortly.'
                        : 'Already logged in to Tailscale.';
                    return { summary: pendingNote, ok: true, status: result.status };
                }
                case 'logout': {
                    if (!controller.allowAgentControl)
                        return enableDisabled('logout');
                    if (!controller.allowAgentLoginControl)
                        return loginPanelOnly('logout');
                    const result = await controller.logout(signal);
                    return fromResult(result, 'This node logged out of Tailscale.');
                }
                default:
                    throw new Error(`unknown action ${String(action)}`);
            }
        },
    };
}
