/**
 * Host half of `@local/dsh-tailscale-access`.
 *
 * Responsibilities:
 * - own the access controller (`controller.ts`) over the tailscale CLI
 *   runner (`tailscale.ts`), reached only through `ctx.subprocess`;
 * - expose the panel route (`routes.ts`, `/tailscale-access/*`) behind
 *   the web server's required route authentication, and the
 *   `tailscale_access` agent tool.
 *
 * No service is hard-injected: everything is fetched defensively via
 * `ctx.get` at call/registration time, so a missing subprocess, web
 * server, or tools service degrades one surface instead of failing the
 * plugin load.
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
import type { WebServerLike } from './routes.ts';
import type { SubprocessLike } from './tailscale.ts';
import { createTailscaleAccessTool } from './tool.ts';

export const name = 'dsh-tailscale-access';

/** No hard dependencies: each surface degrades independently (see header). */
export const inject: string[] = [];

export type { AccessConfig };

interface HostContextLike {
  get(key: string): unknown;
  effect?(factory: () => unknown, label?: string): unknown;
  /** Cordis: dispatch an event, optionally with `thisArg` as its subject. */
  emit?(thisArg: unknown, event: string, ...args: unknown[]): unknown;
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

/** One entry URL contributed for an advertised base URL. */
interface EntryUrlLike {
  url?: unknown;
  open?: unknown;
}

/**
 * Ask DSH's entry-URL providers for this GUI's signed, token-bearing URL.
 *
 * DSH 0.3 moved browser-login URL minting out of `connection`: the Token
 * provider contributes its signed URL to the `webserver/entry-url` event
 * instead, and exposes no service that mints one. The event is `emit`-mode
 * (listeners only append to the caller's list), so triggering one collection
 * on demand is safe and yields the same URL the app prints at startup.
 *
 * SENSITIVE: the result carries the process launch token. Callers must never
 * log it, return it in tool results, or render it as text.
 *
 * @param ctx - plugin context providing `emit`.
 * @param webServer - the WebServer service, the event's subject.
 * @param baseUrl - clean GUI URL whose token form is wanted.
 * @returns the token-bearing URL, or null when no provider contributed one.
 */
export function authenticatedUrlFromEntryUrl(
  ctx: HostContextLike,
  webServer: unknown,
  baseUrl: string,
): string | null {
  const emit = ctx.emit;
  if (typeof emit !== 'function' || webServer === undefined || webServer === null) return null;
  try {
    const entries: EntryUrlLike[] = [];
    emit.call(ctx, webServer, 'webserver/entry-url', baseUrl, entries);
    const usable = entries.filter((entry): entry is EntryUrlLike & { url: string } =>
      typeof entry?.url === 'string' && entry.url.length > 0);
    // Prefer the entry the application would open (DSH's own handoff choice),
    // falling back to the first usable contribution.
    const url = usable.find((entry) => entry.open === true)?.url ?? usable[0]?.url;
    return typeof url === 'string' ? url : null;
  } catch {
    return null;
  }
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
          return authenticatedUrlFromEntryUrl(ctx, service<unknown>('webServer'), baseUrl);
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
   * — the panel waits for webServer plus connection, the tool for tools).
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

  registerSurface(['webServer', 'connection'], 'dsh-tailscale-access: panel route', () => {
    const webServer = service<WebServerLike>('webServer');
    if (!webServer || typeof webServer.register !== 'function') return () => undefined;
    // Every supported build relies on DSH 0.3 platform admission: the route is
    // registered with auth: 'required'. A pre-0.3 DSH ignores that field and has
    // no route authentication, so a version-exempted load would otherwise expose
    // the panel (and its token-bearing sign-in helpers). Refuse the route there.
    const connection = service<{ requestRejection?: unknown }>('connection');
    if (connection !== undefined && typeof connection.requestRejection === 'function') {
      logger.warn(
        'dsh-tailscale-access: this DSH has no route authentication; the panel route stays disabled (granting a version exemption is unsupported)',
      );
      return () => undefined;
    }
    return registerRoutes({
      controller,
      webServer,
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
