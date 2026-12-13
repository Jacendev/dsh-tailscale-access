/**
 * The Host <-> Web transport for the panel.
 *
 * A third-party plugin has no generated Remote namespace, so the channel
 * is one exact HTTP route on the Host web server — the same shape the
 * timewindow plugin uses. The browser half fetches it document-relative;
 * the Host registers the absolute form with `auth: 'required'`, so the
 * platform (webServer -> Connection) authenticates the request and applies
 * the Host/Origin fence before the handler runs. Mutating ops are POST-only.
 *
 * Note: from a remote device this route is only reachable once
 * DSH itself trusts the tailnet host (`--trusted-host`); before that the
 * platform answers 403 even for the panel, and the local panel's hints are
 * the way to see why. That is the intended behavior.
 *
 * This module intentionally registers no authentication of its own. DSH 0.3
 * retired `connection.requestRejection()` and owns route admission; a
 * second, plugin-local fence would duplicate the platform's decision.
 */

import type { AccessController } from './controller.ts';
import { routeCopy } from './copy.ts';

export interface RouteLoggerLike {
  warn(message: string, ...rest: unknown[]): void;
}

interface ServerRequestLike {
  method?: string;
  url?: string;
  headers?: unknown;
  /** Caller cancellation, when the carrier exposes it (panel abort). */
  signal?: AbortSignal;
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array>;
}

interface ServerResponseLike {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
}

export interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix';
    path: string;
    /** Platform-authenticated route; Connection admits the request before the handler. */
    auth?: 'required';
    handler: (req: never, res: never) => unknown;
  }): () => void;
}

export interface RoutesDeps {
  controller: AccessController;
  webServer: WebServerLike;
  logger?: RouteLoggerLike;
  basePath?: string;
}

export const DEFAULT_ROUTE_PREFIX = '/tailscale-access';

const MAX_BODY_BYTES = 128 * 1024;

/** Operations that mutate Serve/login state; these require POST (GET stays read-only). */
const MUTATING_OPS: ReadonlySet<string> = new Set(['enable', 'disable', 'login', 'logout', 'cancel-login', 'send-login-link', 'login-qr']);

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('request body too large');
    this.name = 'PayloadTooLargeError';
  }
}

function sendJson(res: ServerResponseLike, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}

async function readJson(req: ServerRequestLike): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBufferLike);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) throw new PayloadTooLargeError();
    chunks.push(buffer);
  }
  if (size === 0) return {};
  const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ValidationError('request body is not valid JSON');
  }
}

/**
 * Register the panel route and return its disposer.
 */
export function registerRoutes(deps: RoutesDeps): () => void {
  const { controller, webServer } = deps;
  // Normalize once: the registered prefix and the op slice must agree, and a
  // trailing slash in the config must not shift every operation name by one.
  const basePath = (deps.basePath ?? DEFAULT_ROUTE_PREFIX).replace(/\/+$/, '') || DEFAULT_ROUTE_PREFIX;
  const logger = deps.logger;

  const dispatchOperation = async (op: string, raw: unknown, signal?: AbortSignal): Promise<unknown> => {
    const body = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    switch (op) {
      case 'state':
        return controller.status(signal);
      case 'enable':
        return controller.enable(signal);
      case 'disable':
        return controller.disable(signal);
      case 'login':
        return controller.login(signal);
      case 'logout':
        return controller.logout(signal);
      case 'cancel-login':
        return controller.cancelLogin();
      case 'send-login-link': {
        // Panel-only by design (no agent-tool action): the token URL must
        // never enter model-visible results. The controller's result for
        // this op carries only a human message, never the URL.
        const device = typeof body.device === 'string' ? body.device : '';
        if (!device) {
          throw new ValidationError(routeCopy(controller.language).missingDevice);
        }
        return controller.sendLoginLink(device, signal);
      }
      case 'login-qr':
        // Panel-only for the same reason as send-login-link: the value
        // is an SVG rendering of the token URL (no plain token text).
        return controller.loginQr(signal);
      default:
        throw new ValidationError(routeCopy(controller.language).unknownOperation(op));
    }
  };

  const handler = async (req: ServerRequestLike, res: ServerResponseLike): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('allow', 'GET, POST');
      res.end();
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(String(req.url ?? '/'), 'http://localhost');
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad url' });
      return;
    }
    const op = parsed.pathname.slice(basePath.length + 1).replace(/\/+$/, '') || 'state';
    if (MUTATING_OPS.has(op) && method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('allow', 'POST');
      res.end();
      return;
    }
    try {
      const body = method === 'POST' ? await readJson(req) : {};
      const value = await dispatchOperation(op, body, req.signal);
      sendJson(res, 200, { ok: true, value });
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const status =
        error instanceof PayloadTooLargeError ? 413 : error instanceof ValidationError || error instanceof SyntaxError ? 400 : 500;
      if (status === 500) logger?.warn(`dsh-tailscale-access: ${op} failed`, error);
      // Neutral-English sentinel messages from readJson render in the
      // controller's language (no hardcoded Chinese for `en`).
      const copy = routeCopy(controller.language);
      const message =
        error instanceof PayloadTooLargeError
          ? copy.bodyTooLarge
          : rawMessage === 'request body is not valid JSON'
            ? copy.bodyNotJson
            : rawMessage;
      sendJson(res, status, { ok: false, error: message });
    }
  };

  return webServer.register({
    kind: 'prefix',
    // The web server matches `path === prefix || path.startsWith(`${prefix}/`)`,
    // so the registered prefix never carries a trailing slash.
    path: basePath,
    // Platform-owned admission: rejects unauthenticated and untrusted-source
    // requests before the handler runs.
    auth: 'required',
    handler: handler as never,
  });
}
