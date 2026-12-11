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
import { AccessController } from './controller.ts';
import type { AccessConfig } from './controller.ts';
import { DEFAULT_ROUTE_PREFIX, registerRoutes } from './routes.ts';
import type { ConnectionLike, WebServerLike } from './routes.ts';
import type { SubprocessLike } from './tailscale.ts';
import { createTailscaleAccessTool } from './tool.ts';

export const name = 'dsh-tailscale-access';

/** No hard dependencies: each surface degrades independently (see header). */
export const inject: string[] = [];

export type { AccessConfig };

interface HostContextLike {
  get(key: string): unknown;
  effect?(factory: () => unknown, label?: string): unknown;
  /** Cordis: run `callback` once `deps` are provided; its fiber (and any
   * effects registered inside) is disposed when a dependency goes away. */
  inject?(deps: string[], callback: (scoped: HostContextLike) => void): unknown;
  logger?: { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void };
}

type LoggerLike = {
  warn(message: string, ...rest: unknown[]): void;
  info(message: string, ...rest: unknown[]): void;
};

function stringify(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function loggerOf(ctx: HostContextLike): LoggerLike {
  // Accessing an uninjected Cordis service throws, so a missing logger must
  // never be fatal for the whole plugin load.
  let raw: { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void } | undefined;
  try {
    raw = ctx.logger as typeof raw;
  } catch {
    raw = undefined;
  }
  return {
    warn: (message, ...rest) => {
      if (typeof raw?.warn === 'function') raw.warn(message, ...rest.map(stringify));
      else console.warn(message, ...rest);
    },
    info: (message, ...rest) => {
      if (typeof raw?.info === 'function') raw.info(message, ...rest.map(stringify));
    },
  };
}

export function apply(ctx: HostContextLike, config: AccessConfig = {}): () => void {
  const logger = loggerOf(ctx);

  function service<T>(key: string): T | undefined {
    try {
      return ctx.get(key) as T | undefined;
    } catch {
      return undefined;
    }
  }

  const controller = new AccessController({
    getSubprocess: () => service<SubprocessLike>('subprocess'),
    getConfigEditor: () => service<import('./controller.ts').ConfigEditorLike>('configEditor'),
    probes: {
      origin: () => {
        try {
          const webServer = service<{ getOrigin?: () => string }>('webServer');
          const origin = webServer?.getOrigin?.();
          return typeof origin === 'string' && origin.length > 0 ? origin : null;
        } catch {
          return null;
        }
      },
      advertisedUrl: () => {
        try {
          const webApp = service<{ getAdvertisedUrl?: () => string }>('webApp');
          const url = webApp?.getAdvertisedUrl?.();
          return typeof url === 'string' && url.length > 0 ? url : null;
        } catch {
          return null;
        }
      },
      allowsRemoteAuthorities: () => {
        try {
          const connection = service<{ allowsRemoteAuthorities?: unknown }>('connection');
          const value = connection?.allowsRemoteAuthorities;
          return typeof value === 'boolean' ? value : null;
        } catch {
          return null;
        }
      },
      authenticatedUrl: (baseUrl: string) => {
        try {
          const connection = service<{ authenticatedUrl?: (url: string) => string }>('connection');
          const url = connection?.authenticatedUrl?.(baseUrl);
          return typeof url === 'string' && url.length > 0 ? url : null;
        } catch {
          return null;
        }
      },
    },
    config,
    logger,
    bundledDirDefault: path.join(
      process.env.DSH_HOME?.trim() ? process.env.DSH_HOME.trim() : path.join(homedir(), '.dsh'),
      'tailscale-access',
    ),
  });

  const disposers: Array<() => void> = [];

  /** Run a registration factory inside the plugin's effect chain when possible. */
  function effect(factory: () => unknown, label: string): void {
    if (typeof ctx.effect === 'function') {
      ctx.effect(factory, label);
      return;
    }
    const dispose = factory();
    if (typeof dispose === 'function') disposers.push(dispose as () => void);
  }

  /**
   * Register one surface, waiting for its own service via Cordis `inject`
   * when available (services absent at apply time are no
   * longer missed forever, and each surface still degrades independently
   * — the panel waits only for webServer, the tool only for tools).
   * Falls back to the one-shot effect registration on contexts without
   * `inject`.
   */
  function registerSurface(deps: string[], label: string, factory: () => unknown): void {
    if (typeof ctx.inject === 'function') {
      ctx.inject(deps, (scoped) => {
        if (typeof scoped.effect === 'function') {
          scoped.effect(factory, label);
          return;
        }
        const dispose = factory();
        if (typeof dispose === 'function') disposers.push(dispose as () => void);
      });
      return;
    }
    effect(factory, label);
  }

  registerSurface(['webServer'], 'dsh-tailscale-access: panel route', () => {
    const webServer = service<WebServerLike>('webServer');
    if (!webServer || typeof webServer.register !== 'function') return () => undefined;
    return registerRoutes({
      controller,
      webServer,
      getConnection: () => service<ConnectionLike>('connection'),
      logger,
      basePath: DEFAULT_ROUTE_PREFIX,
    });
  });

  registerSurface(['tools'], 'dsh-tailscale-access: agent tool', () => {
    const tools = service<{ register(definition: unknown, options?: unknown): () => void }>('tools');
    if (!tools || typeof tools.register !== 'function') return () => undefined;
    return tools.register(createTailscaleAccessTool(controller));
  });

  // Startup sweep for login-link temp dirs orphaned by a crashed send;
  // the age/active guards make this race-free against the first send.
  void controller.sweepStaleLoginLinks().catch(() => undefined);

  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose();
      } catch {
        // Teardown is best effort.
      }
    }
    // Terminate the bundled tailscaled + any pending login so plugin
    // unload never leaves orphan processes behind (M4).
    controller.dispose();
  };
}
