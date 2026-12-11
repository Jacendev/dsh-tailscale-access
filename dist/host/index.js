/**
 * Host half of `@local/dsh-tailscale-access`.
 *
 * Responsibilities:
 * - own the access controller (`controller.ts`) over the tailscale CLI
 *   runner (`tailscale.ts`), reached only through `ctx.subprocess`;
 * - expose the panel route (`routes.ts`, `/tailscale-access/*`) behind
 *   the connection fence and the `tailscale_access` agent tool.
 *
 * No service is hard-injected: everything is fetched defensively via
 * `ctx.get` at call/registration time, so a missing subprocess, web
 * server, connection, or tools service degrades one surface instead of
 * failing the plugin load.
 *
 * No Harness package is imported: services come from the Cordis context
 * and messages are plain JSON. `tsc` compiles this tree to `dist/`
 * (committed to the repo, rebuilt by `npm test`) because Node refuses
 * type stripping for files under the profile's `node_modules`, where an
 * installed bundle lives.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { AccessController } from "./controller.js";
import { DEFAULT_ROUTE_PREFIX, registerRoutes } from "./routes.js";
import { createTailscaleAccessTool } from "./tool.js";
export const name = 'dsh-tailscale-access';
/** No hard dependencies: each surface degrades independently (see header). */
export const inject = [];
function stringify(value) {
    if (value instanceof Error)
        return value.stack ?? value.message;
    if (typeof value === 'string')
        return value;
    try {
        return JSON.stringify(value);
    }
    catch {
        return String(value);
    }
}
function loggerOf(ctx) {
    // Accessing an uninjected Cordis service throws, so a missing logger must
    // never be fatal for the whole plugin load.
    let raw;
    try {
        raw = ctx.logger;
    }
    catch {
        raw = undefined;
    }
    return {
        warn: (message, ...rest) => {
            if (typeof raw?.warn === 'function')
                raw.warn(message, ...rest.map(stringify));
            else
                console.warn(message, ...rest);
        },
        info: (message, ...rest) => {
            if (typeof raw?.info === 'function')
                raw.info(message, ...rest.map(stringify));
        },
    };
}
export function apply(ctx, config = {}) {
    const logger = loggerOf(ctx);
    function service(key) {
        try {
            return ctx.get(key);
        }
        catch {
            return undefined;
        }
    }
    const controller = new AccessController({
        getSubprocess: () => service('subprocess'),
        getConfigEditor: () => service('configEditor'),
        probes: {
            origin: () => {
                try {
                    const webServer = service('webServer');
                    const origin = webServer?.getOrigin?.();
                    return typeof origin === 'string' && origin.length > 0 ? origin : null;
                }
                catch {
                    return null;
                }
            },
            advertisedUrl: () => {
                try {
                    const webApp = service('webApp');
                    const url = webApp?.getAdvertisedUrl?.();
                    return typeof url === 'string' && url.length > 0 ? url : null;
                }
                catch {
                    return null;
                }
            },
            allowsRemoteAuthorities: () => {
                try {
                    const connection = service('connection');
                    const value = connection?.allowsRemoteAuthorities;
                    return typeof value === 'boolean' ? value : null;
                }
                catch {
                    return null;
                }
            },
            authenticatedUrl: (baseUrl) => {
                try {
                    const connection = service('connection');
                    const url = connection?.authenticatedUrl?.(baseUrl);
                    return typeof url === 'string' && url.length > 0 ? url : null;
                }
                catch {
                    return null;
                }
            },
        },
        config,
        logger,
        bundledDirDefault: path.join(process.env.DSH_HOME?.trim() ? process.env.DSH_HOME.trim() : path.join(homedir(), '.dsh'), 'tailscale-access'),
    });
    const disposers = [];
    /** Run a registration factory inside the plugin's effect chain when possible. */
    function effect(factory, label) {
        if (typeof ctx.effect === 'function') {
            ctx.effect(factory, label);
            return;
        }
        const dispose = factory();
        if (typeof dispose === 'function')
            disposers.push(dispose);
    }
    /**
     * Register one surface, waiting for its own service via Cordis `inject`
     * when available (services absent at apply time are no
     * longer missed forever, and each surface still degrades independently
     * — the panel waits only for webServer, the tool only for tools).
     * Falls back to the one-shot effect registration on contexts without
     * `inject`.
     */
    function registerSurface(deps, label, factory) {
        if (typeof ctx.inject === 'function') {
            ctx.inject(deps, (scoped) => {
                if (typeof scoped.effect === 'function') {
                    scoped.effect(factory, label);
                    return;
                }
                const dispose = factory();
                if (typeof dispose === 'function')
                    disposers.push(dispose);
            });
            return;
        }
        effect(factory, label);
    }
    registerSurface(['webServer'], 'dsh-tailscale-access: panel route', () => {
        const webServer = service('webServer');
        if (!webServer || typeof webServer.register !== 'function')
            return () => undefined;
        return registerRoutes({
            controller,
            webServer,
            getConnection: () => service('connection'),
            logger,
            basePath: DEFAULT_ROUTE_PREFIX,
        });
    });
    registerSurface(['tools'], 'dsh-tailscale-access: agent tool', () => {
        const tools = service('tools');
        if (!tools || typeof tools.register !== 'function')
            return () => undefined;
        return tools.register(createTailscaleAccessTool(controller));
    });
    // Startup sweep for login-link temp dirs orphaned by a crashed send;
    // the age/active guards make this race-free against the first send.
    void controller.sweepStaleLoginLinks().catch(() => undefined);
    return () => {
        for (const dispose of disposers.splice(0).reverse()) {
            try {
                dispose();
            }
            catch {
                // Teardown is best effort.
            }
        }
        // Terminate the bundled tailscaled + any pending login so plugin
        // unload never leaves orphan processes behind (M4).
        controller.dispose();
    };
}
