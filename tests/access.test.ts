/**
 * Unit + fixture tests: parsers against sanitized real CLI output,
 * the surgical-disable planner, the hints matrix, controller flows over
 * a stateful fake subprocess, the fail-closed routes, and the tool gate.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AccessController,
  buildHints,
  isValidDnsHost,
  loggedInForBackendState,
  nextPublicUrl,
  nextTrustedHosts,
} from '../src/host/controller.ts';
import { apply as applyPlugin, authenticatedUrlFromEntryUrl } from '../src/host/index.ts';
import { registerRoutes } from '../src/host/routes.ts';
import {
  buildDaemonArgs,
  buildDisableArgs,
  buildEnableArgs,
  buildLogoutArgs,
  buildNodeStatusArgs,
  buildSendFileArgs,
  buildServeStatusArgs,
  bundledArch,
  bundledDirName,
  classifyCliFailure,
  extractAuthUrl,
  isLoopbackProxyTo,
  loginLinkHtml,
  normalizePort,
  parseNodeStatus,
  parseServeStatus,
  planDisable,
  planEnable,
  portFromOrigin,
  runTailscale,
  tarballUrl,
} from '../src/host/tailscale.ts';
import { qrModules, qrSvg, qrVersionForBytes } from '../src/host/qrcode.ts';
import { createTailscaleAccessTool } from '../src/host/tool.ts';

async function fixture(name: string): Promise<string> {
  return readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

/* ------------------------------------------------------------------ *
 * Fake subprocess                                                     *
 * ------------------------------------------------------------------ */

interface FakeState {
  cliFound: boolean;
  daemonUp: boolean;
  loggedIn: boolean;
  serveOn: boolean;
  mixed: boolean;
  rootForeign: boolean;
  textMixed: boolean;
  multiAuthority: boolean;
  serveGarbage: boolean;
  removedServeAuthorities: Set<string>;
  denyServe: boolean;
  calls: string[][];
  downloads: number;
  releaseLogin: (() => void) | null;
  crashDaemon: (() => void) | null;
  loginOutput: string;
  loginFailsFast: boolean;
  allowRemote: boolean;
  advertised: string;
  edits: Array<{ id: string; next: Record<string, unknown> }>;
  cfg: Record<string, Record<string, unknown>>;
  sendFailuresLeft: number;
  capturedSend: { content: string; mode: number; dirMode: number; path: string } | null;
  terminated: string[];
  editCalls: string[];
  editorThrowFor: string[];
  editorWithoutConfiguration: boolean;
  nodeGarbage: boolean;
  garbageLossy: boolean;
  backendStateOverride: string | null;
  editorMissingEntry: string | null;
  dnsNameOverride: string | null;
}

function fakeState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    cliFound: true,
    daemonUp: true,
    loggedIn: true,
    serveOn: false,
    mixed: false,
    rootForeign: false,
    textMixed: false,
    multiAuthority: false,
    serveGarbage: false,
    removedServeAuthorities: new Set(),
    denyServe: false,
    calls: [],
    downloads: 0,
    releaseLogin: null,
    crashDaemon: null,
    loginOutput: 'To authenticate, visit:\n\n\thttps://login.tailscale.com/a/EXAMPLETEST\n',
    loginFailsFast: false,
    allowRemote: true,
    advertised: 'https://example.tailnet.ts.net/',
    edits: [],
    cfg: {
      connection: { trustedHosts: { __jsExpr: 'ctx.webStartup.trustedHosts' } },
      'web-runtime': { publicUrl: { __jsExpr: 'ctx.webStartup.publicUrl' } },
    },
    sendFailuresLeft: 0,
    capturedSend: null,
    terminated: [],
    editCalls: [],
    editorThrowFor: [],
    editorWithoutConfiguration: false,
    nodeGarbage: false,
    garbageLossy: false,
    backendStateOverride: null,
    editorMissingEntry: null,
    dnsNameOverride: null,
    ...overrides,
  };
}

function serveAuthorities(state: FakeState): Record<string, Record<string, unknown>> {
  const handlers: Record<string, unknown> = {
    '/': { Proxy: state.rootForeign ? 'http://127.0.0.1:9999' : 'http://127.0.0.1:3080' },
  };
  if (state.mixed) handlers['/other'] = { Proxy: 'http://127.0.0.1:9999' };
  if (state.textMixed) handlers['/other'] = { Text: 'someone else text' };
  const web: Record<string, Record<string, unknown>> = {
    'example.tailnet.ts.net:443': { Handlers: handlers },
  };
  if (state.multiAuthority) {
    web['example.tailnet.ts.net:8443'] = { Handlers: { '/': { Proxy: 'http://127.0.0.1:3080' } } };
  }
  return web;
}

function serveJson(state: FakeState): string {
  if (state.serveGarbage) return 'this is not json {{{';
  if (!state.serveOn) return '{}';
  const web = serveAuthorities(state);
  for (const authority of state.removedServeAuthorities) delete web[authority];
  return JSON.stringify({
    TCP: { '443': { HTTPS: true } },
    Web: web,
  });
}

function fakeSubprocess(state: FakeState) {
  const reader = (text: string, lossy = false) => ({
    readFrom: () => ({ text, nextOffset: text.length, lossy }),
  });
  return {
    async resolveExecutable(command: string): Promise<string> {
      // Only the bare system CLI name can be "missing"; bundled absolute
      // paths resolve regardless (their presence is the downloader's job).
      if (!state.cliFound && command === 'tailscale') throw new Error(`not found: ${command}`);
      return command;
    },
    spawn(spec: { argv: string[] }) {
      const rawArgv = spec.argv;
      // Bundled tailscaled: long-lived daemon handle.
      if (rawArgv[0]?.endsWith('tailscaled')) {
        state.daemonUp = true;
        state.calls.push(['tailscaled', ...rawArgv.slice(1)]);
        let resolveDone: (value: { exitCode: number | null; signal: string | null }) => void = () => undefined;
        const done = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
          resolveDone = resolve;
        });
        state.crashDaemon = () => {
          state.daemonUp = false;
          resolveDone({ exitCode: 1, signal: null });
        };
        return {
          done,
          terminate: () => {
            state.terminated.push('tailscaled');
            resolveDone({ exitCode: null, signal: 'SIGTERM' });
          },
          collected: { stdout: reader(''), stderr: reader('') },
        };
      }
      // Interactive login (`tailscale up`): pending until released.
      const strippedForLogin = rawArgv.slice(1).filter((token) => !token.startsWith('--socket='));
      if (strippedForLogin.length === 1 && strippedForLogin[0] === 'up') {
        state.calls.push(strippedForLogin);
        if (state.loginFailsFast) {
          return {
            done: Promise.resolve({ exitCode: 1, signal: null }),
            terminate: () => undefined,
            collected: { stdout: reader(''), stderr: reader('boom-auth-failed') },
          };
        }
        let resolveDone: (value: { exitCode: number | null; signal: string | null }) => void = () => undefined;
        const done = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
          resolveDone = resolve;
        });
        state.releaseLogin = () => resolveDone({ exitCode: 0, signal: null });
        return {
          done,
          terminate: () => {
            state.terminated.push('up');
            resolveDone({ exitCode: null, signal: 'SIGTERM' });
          },
          collected: { stdout: reader(state.loginOutput), stderr: reader('') },
        };
      }
      const argv = strippedForLogin;
      state.calls.push(argv);
      let stdout = '';
      let stderr = '';
      let exitCode = 0;
      const joined = argv.join(' ');
      if (joined === 'status --json') {
        if (!state.daemonUp) {
          exitCode = 1;
          stderr = 'failed to connect to local tailscaled (dial unix /var/run/tailscale/tailscaled.sock: connect: no such file)';
        } else if (state.nodeGarbage) {
          stdout = 'garbage-not-json{';
        } else {
          stdout = JSON.stringify({
            BackendState: state.backendStateOverride ?? (state.loggedIn ? 'Running' : 'NeedsLogin'),
            Self: {
              HostName: 'my-host',
              DNSName: state.dnsNameOverride ?? (state.loggedIn ? 'example.tailnet.ts.net.' : ''),
            },
            Peer: {
              'nodekey:phone': {
                HostName: 'my-phone',
                DNSName: 'my-phone.example.tailnet.ts.net.',
                TailscaleIPs: ['100.0.0.2'],
                Online: true,
              },
              'nodekey:off': {
                HostName: 'offline-host',
                DNSName: 'offline-host.example.tailnet.ts.net.',
                TailscaleIPs: ['100.0.0.3'],
                Online: false,
              },
            },
          });
        }
      } else if (joined === 'serve status --json') {
        if (!state.daemonUp) {
          exitCode = 1;
          stderr = 'failed to connect to local tailscaled';
        } else {
          stdout = serveJson(state);
        }
      } else if (argv[0] === 'serve' && argv.includes('--bg')) {
        if (state.denyServe) {
          exitCode = 1;
          stderr = 'sending serve config: Access denied: serve config denied';
        } else {
          state.serveOn = true;
          state.removedServeAuthorities.delete('example.tailnet.ts.net:443');
          stdout = 'Available within your tailnet';
        }
      } else if (argv[0] === 'serve' && argv[argv.length - 1] === 'off') {
        if (state.denyServe) {
          exitCode = 1;
          stderr = 'Access denied: serve config denied';
        } else {
          const httpsArg = argv.find((token) => token.startsWith('--https='));
          const port = httpsArg ? httpsArg.slice('--https='.length) : '443';
          const authorities = Object.keys(serveAuthorities(state));
          for (const authority of authorities) {
            if (authority.endsWith(`:${port}`)) state.removedServeAuthorities.add(authority);
          }
          if (authorities.every((authority) => state.removedServeAuthorities.has(authority))) {
            state.serveOn = false;
          }
        }
      } else if (joined === 'logout') {
        state.loggedIn = false;
      } else if (argv[0] === 'file' && argv[1] === 'cp') {
        // Capture what a real `file cp` would read: content + permissions
        // at send time (the key assertion for the temp-file hardening).
        const localPath = argv[3]!;
        try {
          state.capturedSend = {
            content: readFileSync(localPath, 'utf8'),
            mode: statSync(localPath).mode & 0o777,
            dirMode: statSync(path.dirname(localPath)).mode & 0o777,
            path: localPath,
          };
        } catch {
          state.capturedSend = null;
        }
        if (state.sendFailuresLeft > 0) {
          state.sendFailuresLeft -= 1;
          exitCode = 1;
          stderr = 'failed to connect to local tailscaled (dial unix ts.sock: connect: connection refused)';
        } else if (state.denyServe) {
          exitCode = 1;
          stderr = 'Taildrop: peer is not accepting files';
        }
      } else {
        exitCode = 99;
        stderr = `unexpected argv: ${joined}`;
      }
      return {
        done: Promise.resolve({ exitCode, signal: null }),
        collected: { stdout: reader(stdout, state.garbageLossy), stderr: reader(stderr) },
      };
    },
  };
}

let bundledDirCounter = 0;

function fakeConfigEditor(state: FakeState) {
  const entries = () =>
    [{ options: { id: 'connection' } }, { options: { id: 'web-runtime' } }].filter(
      (entry) => entry.options.id !== state.editorMissingEntry,
    );
  const configuration = () =>
    entries().map((entry) => ({
      entry,
      inherited: structuredClone(state.cfg[entry.options.id] ?? {}),
      override: {} as Record<string, unknown>,
    }));
  return {
    entries,
    ...(state.editorWithoutConfiguration ? {} : { configuration }),
    async edit(
      entry: { options: { id: string } },
      change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
    ): Promise<void> {
      state.editCalls.push(entry.options.id);
      if (state.editorThrowFor.includes(entry.options.id)) throw new Error(`edit boom for ${entry.options.id}`);
      const current = state.cfg[entry.options.id] ?? {};
      // Like the real editor: the change callback runs before any write;
      // a throw aborts the edit with nothing persisted.
      const next = change(structuredClone(current), {});
      state.edits.push({ id: entry.options.id, next });
      if (JSON.stringify(next) !== JSON.stringify(current)) {
        state.cfg[entry.options.id] = next;
        if (entry.options.id === 'connection') state.allowRemote = true;
        if (entry.options.id === 'web-runtime') state.advertised = 'https://example.tailnet.ts.net/';
      }
    },
  };
}

function makeController(state: FakeState, overrides: {
  origin?: string | null;
  advertisedUrl?: string | null;
  allowsRemoteAuthorities?: boolean | null;
  config?: Record<string, unknown>;
  platformArch?: { platform: string; arch: string };
  downloadBundled?: (layout: { binDir: string; cliPath: string; daemonPath: string }) => Promise<void>;
  noConfigEditor?: boolean;
  authenticatedUrl?: string | null;
} = {}): AccessController {
  const warned: string[] = [];
  bundledDirCounter += 1;
  const bundledDir = path.join(tmpdir(), `dsh-tsa-test-${process.pid}-${bundledDirCounter}`);
  const controller = new AccessController({
    getSubprocess: () => fakeSubprocess(state) as never,
    getConfigEditor: () => (overrides.noConfigEditor ? undefined : (fakeConfigEditor(state) as never)),
    probes: {
      origin: () => ('origin' in overrides ? overrides.origin : 'http://127.0.0.1:3080') ?? null,
      advertisedUrl: () => ('advertisedUrl' in overrides ? overrides.advertisedUrl : state.advertised) ?? null,
      allowsRemoteAuthorities: () =>
        ('allowsRemoteAuthorities' in overrides ? overrides.allowsRemoteAuthorities : state.allowRemote) ?? null,
      authenticatedUrl: () =>
        ('authenticatedUrl' in overrides
          ? overrides.authenticatedUrl
          : 'https://example.tailnet.ts.net/?token=SECRETTESTTOKEN') ?? null,
    },
    config: overrides.config ?? {},
    logger: { warn: (message) => warned.push(message) },
    now: () => 0,
    bundledDirDefault: bundledDir,
    downloadBundled:
      overrides.downloadBundled ??
      (async (layout) => {
        state.downloads += 1;
        await mkdir(layout.binDir, { recursive: true });
        await writeFile(layout.cliPath, '', { mode: 0o755 });
        await writeFile(layout.daemonPath, '', { mode: 0o755 });
      }),
    ...(overrides.platformArch ? { platformArch: overrides.platformArch } : {}),
  });
  // Test-only handle on the (otherwise private) bundled base dir + warnings.
  Object.assign(controller, { testBundledDir: bundledDir, testWarned: warned });
  return controller;
}

function bundledDirOf(controller: AccessController): string {
  return (controller as unknown as { testBundledDir: string }).testBundledDir;
}

/* ------------------------------------------------------------------ *
 * Fixture parsers                                                     *
 * ------------------------------------------------------------------ */

describe('fixture parsers', () => {
  it('parses status.json (trailing dot stripped)', async () => {
    const view = parseNodeStatus(await fixture('status.json'));
    assert.equal(view?.dnsName, 'example.tailnet.ts.net');
    assert.equal(view?.hostName, 'my-host');
    assert.equal(view?.backendState, 'Running');
  });

  it('parses serve-on.json entries', async () => {
    const view = parseServeStatus(await fixture('serve-on.json'));
    assert.deepEqual(view.entries, [
      {
        authority: 'example.tailnet.ts.net:443',
        mount: '/',
        proxy: 'http://127.0.0.1:3080',
        kind: 'proxy',
        target: 'http://127.0.0.1:3080',
      },
    ]);
    assert.equal(view.parseOk, true);
  });

  it('serve-off.json yields no entries', async () => {
    assert.deepEqual(parseServeStatus(await fixture('serve-off.json')).entries, []);
  });

  it('services get-config is not node Serve config (empty version only)', async () => {
    // Field-verified on 1.106.4: get-config --all lists services only, so
    // the surgical disable must not be built on it.
    assert.deepEqual(parseServeStatus(await fixture('get-config.json')).entries, []);
  });

  it('malformed JSON degrades instead of throwing', () => {
    assert.equal(parseNodeStatus('not json'), null);
    assert.deepEqual(parseServeStatus('not json').entries, []);
    assert.equal(parseServeStatus('not json').parseOk, false);
    assert.equal(parseServeStatus('{}').parseOk, true);
  });

  it('Text/Redirect/unknown handlers are retained, never dropped (C1)', () => {
    const view = parseServeStatus(
      '{"Web":{"a:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3080"},"/t":{"Text":"hi"},"/r":{"Redirect":"https://example.com/"},"/u":{}}}}}',
    );
    assert.equal(view.parseOk, true);
    assert.deepEqual(
      view.entries.map((entry) => [entry.mount, entry.proxy, entry.kind]),
      [
        ['/', 'http://127.0.0.1:3080', 'proxy'],
        ['/t', null, 'text'],
        ['/r', null, 'redirect'],
        ['/u', null, 'unknown'],
      ],
    );
  });
});

/* ------------------------------------------------------------------ *
 * Ports and proxy matching                                            *
 * ------------------------------------------------------------------ */

describe('ports', () => {
  it('normalizePort accepts only 1–65535 integers', () => {
    assert.equal(normalizePort(3080), 3080);
    assert.equal(normalizePort('8080'), 8080);
    assert.equal(normalizePort(0), undefined);
    assert.equal(normalizePort(65536), undefined);
    assert.equal(normalizePort(3.5), undefined);
    assert.equal(normalizePort('abc'), undefined);
    assert.equal(normalizePort(undefined), undefined);
    assert.equal(normalizePort(null), undefined);
  });

  it('portFromOrigin extracts the explicit port', () => {
    assert.equal(portFromOrigin('http://127.0.0.1:3080'), 3080);
    assert.equal(portFromOrigin('http://127.0.0.1'), null);
    assert.equal(portFromOrigin(':::'), null);
    assert.equal(portFromOrigin(null), null);
  });

  it('loopback proxy matching tolerates localhost, rejects other ports/hosts', () => {
    assert.equal(isLoopbackProxyTo('http://127.0.0.1:3080', 3080), true);
    assert.equal(isLoopbackProxyTo('http://localhost:3080', 3080), true);
    assert.equal(isLoopbackProxyTo('http://127.0.0.1:9999', 3080), false);
    assert.equal(isLoopbackProxyTo('http://192.168.1.5:3080', 3080), false);
    assert.equal(isLoopbackProxyTo('not a url', 3080), false);
  });
});

/* ------------------------------------------------------------------ *
 * Surgical disable planning                                           *
 * ------------------------------------------------------------------ */

describe('planDisable', () => {
  const ours = {
    authority: 'example.tailnet.ts.net:443',
    mount: '/',
    proxy: 'http://127.0.0.1:3080',
    kind: 'proxy' as const,
    target: 'http://127.0.0.1:3080',
  };

  it('no matching entry is idempotent already-off', () => {
    assert.deepEqual(planDisable([], 3080), { kind: 'already-off' });
    assert.deepEqual(
      planDisable(
        [
          {
            authority: 'example.tailnet.ts.net:443',
            mount: '/',
            proxy: 'http://127.0.0.1:9999',
            kind: 'proxy' as const,
            target: 'http://127.0.0.1:9999',
          },
        ],
        3080,
      ),
      { kind: 'already-off' },
    );
  });

  it('ours-only authority plans an off for that https port', () => {
    assert.deepEqual(planDisable([ours], 3080), {
      kind: 'off',
      httpsPorts: [443],
      authorities: ['example.tailnet.ts.net:443'],
    });
  });

  it('mixed authority is refused with the foreign entries named', () => {
    const other = {
      authority: 'example.tailnet.ts.net:443',
      mount: '/other',
      proxy: 'http://127.0.0.1:9999',
      kind: 'proxy' as const,
      target: 'http://127.0.0.1:9999',
    };
    const plan = planDisable([ours, other], 3080);
    assert.equal(plan.kind, 'refuse');
    if (plan.kind === 'refuse') assert.deepEqual(plan.others, [other]);
  });

  it('a Text handler sharing the authority also refuses (C1 probe)', () => {
    const text = {
      authority: 'example.tailnet.ts.net:443',
      mount: '/other',
      proxy: null,
      kind: 'text' as const,
      target: 'hello',
    };
    const plan = planDisable([ours, text], 3080);
    assert.equal(plan.kind, 'refuse');
    if (plan.kind === 'refuse') assert.deepEqual(plan.others, [text]);
  });

  it('ours on two authorities plans offs for both ports, no partial disable', () => {
    const ours8443 = { ...ours, authority: 'example.tailnet.ts.net:8443' };
    assert.deepEqual(planDisable([ours, ours8443], 3080), {
      kind: 'off',
      httpsPorts: [443, 8443],
      authorities: ['example.tailnet.ts.net:443', 'example.tailnet.ts.net:8443'],
    });
    // A foreign handler on the *second* authority refuses the whole plan.
    const foreign8443 = {
      authority: 'example.tailnet.ts.net:8443',
      mount: '/other',
      proxy: null,
      kind: 'redirect' as const,
      target: 'https://example.com/',
    };
    const plan = planDisable([ours, ours8443, foreign8443], 3080);
    assert.equal(plan.kind, 'refuse');
    if (plan.kind === 'refuse') {
      assert.deepEqual(plan.authorities, ['example.tailnet.ts.net:443', 'example.tailnet.ts.net:8443']);
      assert.deepEqual(plan.others, [foreign8443]);
    }
  });

  it('other authorities with foreign entries do not block', () => {
    const plan = planDisable(
      [
        ours,
        {
          authority: 'other.tailnet.ts.net:8443',
          mount: '/',
          proxy: 'http://127.0.0.1:9999',
          kind: 'proxy' as const,
          target: 'http://127.0.0.1:9999',
        },
      ],
      3080,
    );
    assert.equal(plan.kind, 'off');
  });
});

/* ------------------------------------------------------------------ *
 * Argv surface audit                                                  *
 * ------------------------------------------------------------------ */

describe('argv audit', () => {
  it('built argv contains no forbidden operations', () => {
    const all = [
      ...buildNodeStatusArgs(),
      ...buildServeStatusArgs(),
      ...buildEnableArgs(3080),
      ...buildDisableArgs(443),
    ];
    for (const token of all) {
      assert.ok(!/(^|\s)(funnel|reset|sudo)$/.test(token), `forbidden token: ${token}`);
      assert.notEqual(token, 'up');
    }
    assert.deepEqual(buildEnableArgs(3080), ['serve', '--bg', '--yes', '--https=443', 'http://127.0.0.1:3080']);
    assert.deepEqual(buildDisableArgs(443), ['serve', '--yes', '--https=443', 'off']);
    // Builders must not embed --socket: runCli adds it exactly once. A
    // repeated --socket is a CLI usage error (exit 2 + help text).
    assert.deepEqual(buildSendFileArgs('/tmp/x.html', '100.0.0.1'), [
      'file',
      'cp',
      '--name=dsh-login.html',
      '/tmp/x.html',
      '100.0.0.1:',
    ]);
    // The sent file is an HTML page whose link carries the token URL.
    const html = loginLinkHtml('https://h.example/?token=abc&x=1');
    assert.match(html, /href="https:\/\/h\.example\/\?token=abc&amp;x=1"/);
    assert.match(html, /点此完成 DSH 登录/);
    const htmlEn = loginLinkHtml('https://h.example/?token=abc&x=1', 'en');
    assert.match(htmlEn, /Tap to finish signing in to DSH/);
    assert.doesNotMatch(htmlEn, /点此完成/);
    assert.deepEqual(buildLogoutArgs(), ['logout']);
  });
});

/* ------------------------------------------------------------------ *
 * Failure classification                                              *
 * ------------------------------------------------------------------ */

describe('classifyCliFailure', () => {
  it('daemon down', () => {
    const failure = classifyCliFailure(1, '', 'failed to connect to local tailscaled: no such file');
    assert.equal(failure.code, 'DAEMON_DOWN');
    assert.match(failure.hintCommand ?? '', /systemctl/);
  });

  it('access denied suggests the one-time operator grant', () => {
    const failure = classifyCliFailure(1, '', 'sending serve config: Access denied: serve config denied');
    assert.equal(failure.code, 'ACCESS_DENIED');
    assert.match(failure.hintCommand ?? '', /operator/);
  });

  it('generic failure keeps a stderr tail', () => {
    const failure = classifyCliFailure(2, '', 'boom');
    assert.equal(failure.code, 'SERVE_FAILED');
    assert.match(failure.message, /boom/);
  });

  it('english classification carries no Chinese copy', () => {
    const failure = classifyCliFailure(1, '', 'failed to connect to local tailscaled', 'en');
    assert.equal(failure.code, 'DAEMON_DOWN');
    assert.ok(!/[\u4e00-\u9fa5]/.test(failure.message));
    const generic = classifyCliFailure(2, '', 'boom', 'en');
    assert.match(generic.message, /exit 2/);
    assert.ok(!/[\u4e00-\u9fa5]/.test(generic.message));
  });

  it('unknown target is not masked as daemon down', () => {
    const failure = classifyCliFailure(
      1,
      '',
      "can't send to my-phone.example.tailnet.ts.net: unknown target; 198.18.0.1 is not a Tailscale IP address",
    );
    assert.equal(failure.code, 'SERVE_FAILED');
    assert.match(failure.message, /unknown target/);
  });
});

/* ------------------------------------------------------------------ *
 * Hints matrix                                                        *
 * ------------------------------------------------------------------ */

describe('buildHints', () => {
  const base = {
    language: 'zh' as const,
    cliFound: true,
    daemon: 'running' as const,
    loggedIn: true,
    dnsName: 'example.tailnet.ts.net',
    serveOurs: true,
    allowsRemoteAuthorities: true,
    advertisedUrl: 'https://example.tailnet.ts.net/',
    portSource: 'probe' as const,
    serveFailure: null,
    runtimeFailure: null,
    authError: null,
    autoTrust: false,
  };

  it('healthy state has no hints', () => {
    assert.deepEqual(buildHints(base), []);
  });

  it('daemon down', () => {
    const hints = buildHints({ ...base, daemon: 'down', loggedIn: null, dnsName: null, serveOurs: false });
    assert.ok(hints.some((hint) => hint.code === 'DAEMON_DOWN' && hint.command?.includes('systemctl')));
  });

  it('needs login', () => {
    const hints = buildHints({ ...base, loggedIn: false, dnsName: null, serveOurs: false });
    assert.ok(hints.some((hint) => hint.code === 'NEEDS_LOGIN' && hint.command === 'tailscale up'));
  });

  it('serve off suggests the button, no command', () => {
    const hints = buildHints({ ...base, serveOurs: false });
    const hint = hints.find((entry) => entry.code === 'SERVE_OFF');
    assert.ok(hint);
    assert.equal(hint.command, undefined);
  });

  it('trusted-host missing gives the restart command', () => {
    const hints = buildHints({ ...base, allowsRemoteAuthorities: false });
    const hint = hints.find((entry) => entry.code === 'TRUSTED_HOST_MISSING');
    assert.ok(hint);
    assert.equal(hint.command, 'dsh --profile web --public-url https://example.tailnet.ts.net/ --trusted-host example.tailnet.ts.net');
  });

  it('trusted-host missing with autoTrust points at the enable button instead', () => {
    const hints = buildHints({ ...base, allowsRemoteAuthorities: false, autoTrust: true });
    const hint = hints.find((entry) => entry.code === 'TRUSTED_HOST_MISSING');
    assert.ok(hint);
    assert.equal(hint.command, undefined);
    assert.match(hint.message, /自动/);
  });

  it('public-url mismatch (while serving) gives the restart command', () => {
    const hints = buildHints({ ...base, advertisedUrl: 'http://127.0.0.1:3080/' });
    assert.ok(hints.some((entry) => entry.code === 'PUBLIC_URL_MISMATCH'));
  });

  it('port fallback is disclosed', () => {
    const hints = buildHints({ ...base, portSource: 'default' });
    assert.ok(hints.some((entry) => entry.code === 'BACKEND_PORT_UNKNOWN'));
  });

  it('daemon-down hint is platform/runtime aware (no systemctl on bundled/macOS)', () => {
    const down = { daemon: 'down' as const, loggedIn: null, dnsName: null, serveOurs: false };
    const bundled = buildHints({ ...base, ...down, runtimeMode: 'bundled', platform: 'linux' }).find(
      (hint) => hint.code === 'DAEMON_DOWN',
    );
    assert.ok(bundled);
    assert.equal(bundled.command, undefined);
    const mac = buildHints({ ...base, ...down, runtimeMode: 'system', platform: 'darwin' }).find(
      (hint) => hint.code === 'DAEMON_DOWN',
    );
    assert.equal(mac?.command, undefined);
    const linux = buildHints({ ...base, ...down, runtimeMode: 'system', platform: 'linux' }).find(
      (hint) => hint.code === 'DAEMON_DOWN',
    );
    assert.match(linux?.command ?? '', /systemctl/);
  });

  it('Starting / NeedsMachineAuth get their own hints, not NEEDS_LOGIN', () => {
    const starting = buildHints({ ...base, loggedIn: null, backendState: 'Starting' });
    assert.ok(starting.some((hint) => hint.code === 'STARTING'));
    assert.ok(!starting.some((hint) => hint.code === 'NEEDS_LOGIN'));
    const machine = buildHints({ ...base, loggedIn: null, backendState: 'NeedsMachineAuth' });
    assert.ok(machine.some((hint) => hint.code === 'NEEDS_MACHINE_AUTH'));
  });

  it('loggedInForBackendState is tri-state', () => {
    assert.equal(loggedInForBackendState('Running'), true);
    assert.equal(loggedInForBackendState('NeedsLogin'), false);
    assert.equal(loggedInForBackendState('NoState'), false);
    assert.equal(loggedInForBackendState('Starting'), null);
    assert.equal(loggedInForBackendState('NeedsMachineAuth'), null);
    assert.equal(loggedInForBackendState(null), null);
  });

  it('isValidDnsHost is strict lowercase (label ≤63, no uppercase)', () => {
    assert.equal(isValidDnsHost('example.tailnet.ts.net'), true);
    assert.equal(isValidDnsHost('Example.tailnet.ts.net'), false);
    assert.equal(isValidDnsHost(`${'a'.repeat(64)}.ts.net`), false);
    assert.equal(isValidDnsHost(`${'a'.repeat(63)}.ts.net`), true);
    assert.equal(isValidDnsHost('-bad.ts.net'), false);
    assert.equal(isValidDnsHost('localhost'), false);
  });
});

/* ------------------------------------------------------------------ *
 * Controller flows                                                    *
 * ------------------------------------------------------------------ */

describe('controller', () => {
  it('status: clean URL, no token anywhere', async () => {
    const controller = makeController(fakeState({ serveOn: true }));
    const status = await controller.status();
    assert.equal(status.accessUrl, 'https://example.tailnet.ts.net/');
    assert.equal(status.serve.ours, true);
    assert.equal(status.tailscale.loggedIn, true);
    // Fragile-word guard (test-gap): assert on the actual secret shapes,
    // not the English word "token" appearing in legitimate copy.
    assert.ok(!JSON.stringify(status).includes('SECRETTESTTOKEN'), 'status must never carry the launch token');
    assert.ok(!JSON.stringify(status).includes('?token='), 'status must never carry a token URL');
    assert.ok(!status.hints.some((hint) => hint.code === 'TRUSTED_HOST_MISSING'));
  });

  it('status with CLI missing degrades with CLI_NOT_FOUND hint (system mode)', async () => {
    const controller = makeController(fakeState({ cliFound: false }), {
      config: { tailscaleMode: 'system' },
    });
    const status = await controller.status();
    assert.equal(status.runtime.mode, 'system');
    assert.equal(status.tailscale.found, false);
    assert.ok(status.hints.some((hint) => hint.code === 'CLI_NOT_FOUND'));
  });

  it('enable refuses before login and never runs serve', async () => {
    const state = fakeState({ loggedIn: false });
    const controller = makeController(state);
    const result = await controller.enable();
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'NEEDS_LOGIN');
    assert.ok(!state.calls.some((argv) => argv.includes('--bg')));
  });

  it('enable with daemon down surfaces DAEMON_DOWN', async () => {
    const controller = makeController(fakeState({ daemonUp: false, loggedIn: false }));
    const result = await controller.enable();
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'DAEMON_DOWN');
  });

  it('enable runs the argv and verifies ours afterwards', async () => {
    const state = fakeState();
    const controller = makeController(state);
    const result = await controller.enable();
    assert.equal(result.ok, true);
    assert.ok(state.calls.some((argv) => argv.join(' ') === 'serve --bg --yes --https=443 http://127.0.0.1:3080'));
    if (result.ok) assert.equal(result.status.serve.ours, true);
  });

  it('enable refuses to overwrite a foreign root backend (M1)', async () => {
    const state = fakeState({ serveOn: true, rootForeign: true, allowRemote: false });
    const controller = makeController(state);
    const result = await controller.enable();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'ENABLE_REFUSED');
      assert.match(result.message, /9999/);
    }
    assert.ok(!state.calls.some((argv) => argv.includes('--bg')));
    assert.equal(state.edits.length, 0, 'refusal happens before any autoTrust write');
  });

  it('enable is idempotent when the target mount is already ours (M1)', async () => {
    const state = fakeState({ serveOn: true });
    const controller = makeController(state);
    const result = await controller.enable();
    assert.equal(result.ok, true);
    assert.ok(!state.calls.some((argv) => argv.includes('--bg')));
  });

  it('planEnable: foreign-only authority refuses, unknown DNS proceeds', () => {
    const foreign = {
      authority: 'example.tailnet.ts.net:443',
      mount: '/other',
      proxy: null,
      kind: 'text' as const,
      target: 'hi',
    };
    const plan = planEnable([foreign], 'example.tailnet.ts.net', 3080);
    assert.equal(plan.kind, 'refuse');
    assert.equal(planEnable([foreign], null, 3080).kind, 'proceed');
    assert.equal(planEnable([], 'example.tailnet.ts.net', 3080).kind, 'proceed');
  });

  it('enable access-denied is classified with the operator hint', async () => {
    const controller = makeController(fakeState({ denyServe: true }));
    const result = await controller.enable();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'ACCESS_DENIED');
      assert.match(result.hintCommand ?? '', /operator/);
    }
  });

  it('disable ours-only runs the port-scoped off', async () => {
    const state = fakeState({ serveOn: true });
    const controller = makeController(state);
    const result = await controller.disable();
    assert.equal(result.ok, true);
    assert.ok(state.calls.some((argv) => argv.join(' ') === 'serve --yes --https=443 off'));
  });

  it('disable is idempotent when already off (no CLI write)', async () => {
    const state = fakeState({ serveOn: false });
    const controller = makeController(state);
    const result = await controller.disable();
    assert.equal(result.ok, true);
    assert.ok(!state.calls.some((argv) => argv.includes('off')));
  });

  it('disable refuses a mixed authority and writes nothing', async () => {
    const state = fakeState({ serveOn: true, mixed: true });
    const controller = makeController(state);
    const result = await controller.disable();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'DISABLE_REFUSED');
      assert.match(result.message, /9999/);
    }
    assert.ok(!state.calls.some((argv) => argv[argv.length - 1] === 'off'));
  });

  it('disable refuses a Text handler sharing the authority (C1 probe)', async () => {
    const state = fakeState({ serveOn: true, textMixed: true });
    const controller = makeController(state);
    const result = await controller.disable();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'DISABLE_REFUSED');
      assert.match(result.message, /someone else text/);
    }
    assert.ok(!state.calls.some((argv) => argv[argv.length - 1] === 'off'));
    assert.equal(state.serveOn, true);
  });

  it('disable turns off ours on two authorities, one off per port (C1)', async () => {
    const state = fakeState({ serveOn: true, multiAuthority: true });
    const controller = makeController(state);
    const result = await controller.disable();
    assert.equal(result.ok, true);
    assert.ok(state.calls.some((argv) => argv.join(' ') === 'serve --yes --https=443 off'));
    assert.ok(state.calls.some((argv) => argv.join(' ') === 'serve --yes --https=8443 off'));
    if (result.ok) assert.equal(result.status.serve.ours, false);
  });

  it('disable with daemon down fails classified instead of faking success (C2)', async () => {
    const state = fakeState({ daemonUp: false, serveOn: true });
    const controller = makeController(state);
    const result = await controller.disable();
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'DAEMON_DOWN');
    assert.ok(!state.calls.some((argv) => argv[argv.length - 1] === 'off'));
  });

  it('disable with CLI missing (system mode) fails instead of faking success (C2)', async () => {
    const state = fakeState({ cliFound: false, serveOn: true });
    const controller = makeController(state, { config: { tailscaleMode: 'system' } });
    const result = await controller.disable();
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'CLI_NOT_FOUND');
    assert.ok(!state.calls.some((argv) => argv[argv.length - 1] === 'off'));
  });

  it('disable with garbage serve output fails instead of faking already-off (C2)', async () => {
    const state = fakeState({ serveGarbage: true, serveOn: true });
    const controller = makeController(state);
    const result = await controller.disable();
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'SERVE_FAILED');
    assert.ok(!state.calls.some((argv) => argv[argv.length - 1] === 'off'));
  });

  it('unparsable node output surfaces a named hint; lossy names truncation (Minor)', async () => {
    const plain = makeController(fakeState({ nodeGarbage: true }));
    const plainStatus = await plain.status();
    assert.equal(plainStatus.tailscale.loggedIn, null);
    assert.equal(plainStatus.tailscale.dnsName, null);
    assert.ok(
      plainStatus.hints.some((hint) => /不可解析/.test(hint.message)),
      'garbage node output must be named, not silently running',
    );

    const lossy = makeController(fakeState({ nodeGarbage: true, garbageLossy: true }));
    const lossyStatus = await lossy.status();
    assert.ok(lossyStatus.hints.some((hint) => /截断/.test(hint.message)));
  });

  it('enable while Starting refuses without NEEDS_LOGIN wording (Minor)', async () => {
    const state = fakeState({ backendStateOverride: 'Starting' });
    const controller = makeController(state);
    const result = await controller.enable();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'SERVE_FAILED');
      assert.match(result.message, /正在启动中/);
    }
    assert.ok(!state.calls.some((argv) => argv.includes('--bg')));
    const status = await controller.status();
    assert.ok(status.hints.some((hint) => hint.code === 'STARTING'));
  });

  it('tailscaleVersion with trailing path junk falls back to the pin (Minor)', async () => {
    const controller = makeController(fakeState({ cliFound: false }), {
      config: { tailscaleVersion: '1.106.4/../../x' },
    });
    const status = await controller.status();
    assert.equal(status.runtime.bundledVersion, '1.106.4');
  });

  it('runTailscale: caller abort settling normally is a cancellation (Minor)', async () => {
    const fakeSubprocess = {
      resolveExecutable: async (command: string) => command,
      spawn: (spec: { signal?: AbortSignal }) => ({
        done: new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
          if (spec.signal?.aborted) {
            resolve({ exitCode: null, signal: 'SIGTERM' });
            return;
          }
          spec.signal?.addEventListener('abort', () => resolve({ exitCode: null, signal: 'SIGTERM' }), {
            once: true,
          });
        }),
        collected: {
          stdout: { readFrom: () => ({ text: '', lossy: false }) },
          stderr: { readFrom: () => ({ text: '', lossy: false }) },
        },
      }),
    };
    const abort = new AbortController();
    const pending = runTailscale(fakeSubprocess as never, 'tailscale', ['status', '--json'], {
      signal: abort.signal,
    });
    abort.abort();
    const result = await pending;
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.failure.message, /已取消/);
  });

  it('runTailscale times out a hung CLI promptly', async () => {
    const fakeSubprocess = {
      resolveExecutable: async (command: string) => command,
      spawn: (spec: { signal?: AbortSignal }) => ({
        done: new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
          spec.signal?.addEventListener('abort', () => resolve({ exitCode: null, signal: 'SIGTERM' }), {
            once: true,
          });
        }),
        collected: {
          stdout: { readFrom: () => ({ text: '', lossy: false }) },
          stderr: { readFrom: () => ({ text: '', lossy: false }) },
        },
      }),
    };
    const started = Date.now();
    const result = await runTailscale(fakeSubprocess as never, 'tailscale', ['status', '--json'], {
      timeoutMs: 50,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.failure.message, /超时|timed out/);
    assert.ok(Date.now() - started < 5_000);
  });

  it('runTailscale propagates the lossy collection flag', async () => {
    const fakeSubprocess = {
      resolveExecutable: async (command: string) => command,
      spawn: () => ({
        done: Promise.resolve({ exitCode: 0, signal: null }),
        collected: {
          stdout: { readFrom: () => ({ text: '{}', lossy: true }) },
          stderr: { readFrom: () => ({ text: '', lossy: false }) },
        },
      }),
    };
    const result = await runTailscale(fakeSubprocess as never, 'tailscale', ['status', '--json']);
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.lossy, true);
  });

  it('invalid configured backendPort is ignored (probe wins, no fallback hint)', async () => {
    const controller = makeController(fakeState(), { config: { backendPort: 'banana' } });
    const status = await controller.status();
    assert.equal(status.dsh.backendPort, 3080);
    assert.equal(status.dsh.backendPortSource, 'probe');
  });

  it('no probe and no config falls back to 3080 with a hint', async () => {
    const controller = makeController(fakeState(), { origin: null });
    const status = await controller.status();
    assert.equal(status.dsh.backendPortSource, 'default');
    assert.ok(status.hints.some((hint) => hint.code === 'BACKEND_PORT_UNKNOWN'));
  });

  it('configured backendPort beats the default when the probe is absent', async () => {
    const controller = makeController(fakeState(), { origin: null, config: { backendPort: 4000 } });
    const status = await controller.status();
    assert.equal(status.dsh.backendPort, 4000);
    assert.equal(status.dsh.backendPortSource, 'config');
  });
});

/* ------------------------------------------------------------------ *
 * Tool gate                                                           *
 * ------------------------------------------------------------------ */

describe('tool', () => {
  it('allowAgentControl=false refuses enable/disable at the tool layer only', async () => {
    const state = fakeState();
    const controller = makeController(state, { config: { allowAgentControl: false } });
    const tool = createTailscaleAccessTool(controller) as {
      execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
    const enable = await tool.execute({ action: 'enable' }, {});
    assert.equal(enable.ok, false);
    assert.equal(enable.code, 'AGENT_CONTROL_DISABLED');
    assert.ok(!state.calls.some((argv) => argv.includes('--bg')));

    // The controller itself (panel path) is unaffected by the gate.
    const direct = await controller.enable();
    assert.equal(direct.ok, true);
  });

  it('status summary shows the clean URL and no token', async () => {
    const controller = makeController(fakeState({ serveOn: true }));
    const tool = createTailscaleAccessTool(controller) as {
      execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
    const result = await tool.execute({ action: 'status' }, {});
    assert.equal(result.ok, true);
    assert.match(String(result.summary), /accessUrl: https:\/\/example\.tailnet\.ts\.net\//);
    assert.ok(!String(result.summary).includes('SECRETTESTTOKEN'));
  });
});

/* ------------------------------------------------------------------ *
 * Bundled runtime + login/logout                                      *
 * ------------------------------------------------------------------ */

describe('bundled runtime', () => {
  it('daemon args include --statedir (required for ACME cert storage)', () => {
    assert.deepEqual(buildDaemonArgs('/base/state/tailscaled.state', '/base/ts.sock'), [
      '--state=/base/state/tailscaled.state',
      '--statedir=/base/state',
      '--socket=/base/ts.sock',
      '--tun=userspace-networking',
    ]);
  });

  it('tarball naming and arch mapping', () => {
    assert.equal(bundledArch('linux', 'x64'), 'amd64');
    assert.equal(bundledArch('darwin', 'arm64'), 'arm64');
    assert.equal(bundledArch('win32', 'x64'), null);
    assert.equal(bundledDirName('1.106.4', 'amd64'), 'tailscale_1.106.4_amd64');
    assert.equal(tarballUrl('1.106.4', 'arm64'), 'https://pkgs.tailscale.com/stable/tailscale_1.106.4_arm64.tgz');
  });

  it('extractAuthUrl pulls the browser URL from up output', () => {
    assert.equal(
      extractAuthUrl('To authenticate, visit:\n\n\thttps://login.tailscale.com/a/abc123\n\n'),
      'https://login.tailscale.com/a/abc123',
    );
    assert.equal(extractAuthUrl('nothing here'), null);
  });

  it('parseNodeStatus surfaces AuthURL while login is pending', () => {
    const view = parseNodeStatus(
      JSON.stringify({ BackendState: 'NeedsLogin', AuthURL: 'https://login.tailscale.com/a/xyz', Self: { DNSName: '' } }),
    );
    assert.equal(view?.authUrl, 'https://login.tailscale.com/a/xyz');
    assert.equal(view?.backendState, 'NeedsLogin');
  });

  it('auto mode falls back to bundled when the system CLI is missing', async () => {
    const state = fakeState({ cliFound: false });
    const controller = makeController(state);
    const status = await controller.status();
    assert.equal(state.downloads, 1);
    assert.equal(status.runtime.mode, 'bundled');
    assert.equal(status.runtime.bundledReady, true);
    assert.equal(status.runtime.bundledVersion, '1.106.4');
    assert.equal(status.tailscale.found, true);
    assert.ok(!status.hints.some((hint) => hint.code === 'CLI_NOT_FOUND'));
  });

  it('auto mode does not cache a transient system-CLI miss (M5)', async () => {
    const state = fakeState({ cliFound: false });
    const controller = makeController(state);
    const first = await controller.status();
    assert.equal(first.runtime.mode, 'bundled');
    // System CLI appears later: the next resolve must pick it up instead
    // of being pinned to bundled (a different tailnet node) forever.
    state.cliFound = true;
    const second = await controller.status();
    assert.equal(second.runtime.mode, 'system');
  });

  it('auto mode drops a cached system hit after CLI_NOT_FOUND and falls back (M5)', async () => {
    const state = fakeState({ cliFound: true });
    const controller = makeController(state);
    assert.equal((await controller.status()).runtime.mode, 'system');
    state.cliFound = false;
    const degraded = await controller.status();
    assert.equal(degraded.tailscale.found, false);
    const recovered = await controller.status();
    assert.equal(recovered.runtime.mode, 'bundled');
    assert.equal(recovered.tailscale.found, true);
  });

  it('deleted bundled binaries are re-downloaded on next resolve (M5)', async () => {
    const state = fakeState({ daemonUp: false });
    let downloads = 0;
    const controller = makeController(state, {
      config: { tailscaleMode: 'bundled' },
      downloadBundled: async (layout) => {
        downloads += 1;
        await mkdir(layout.binDir, { recursive: true });
        await writeFile(layout.cliPath, '', { mode: 0o755 });
        await writeFile(layout.daemonPath, '', { mode: 0o755 });
      },
    });
    await controller.status();
    assert.equal(downloads, 1);
    const layoutBin = path.join(bundledDirOf(controller), 'bin');
    const [versionDir] = await (async () => {
      const { readdir } = await import('node:fs/promises');
      return readdir(layoutBin);
    })();
    await rm(path.join(layoutBin, versionDir!, 'tailscale'));
    await rm(path.join(layoutBin, versionDir!, 'tailscaled'));
    const status = await controller.status();
    assert.equal(downloads, 2, 'missing binaries must trigger a fresh download');
    assert.equal(status.runtime.mode, 'bundled');
  });

  it('explicit bundled mode spawns its own tailscaled when none answers', async () => {
    const state = fakeState({ daemonUp: false });
    const controller = makeController(state, { config: { tailscaleMode: 'bundled' } });
    const status = await controller.status();
    assert.equal(status.runtime.mode, 'bundled');
    // The daemon spawn proves the bundled layout path was used; a second
    // status must not spawn again (the handle is retained).
    const spawns = state.calls.filter((argv) => argv[0] === 'tailscaled').length;
    assert.equal(spawns, 1);
    await controller.status();
    assert.equal(state.calls.filter((argv) => argv[0] === 'tailscaled').length, 1);
    assert.equal(state.downloads, 1);
  });

  it('bundled daemon crash is respawned on the next status (M4)', async () => {
    const state = fakeState({ daemonUp: false });
    const controller = makeController(state, { config: { tailscaleMode: 'bundled' } });
    await controller.status();
    assert.equal(state.calls.filter((argv) => argv[0] === 'tailscaled').length, 1);
    state.crashDaemon?.();
    await new Promise((resolve) => setImmediate(resolve));
    const revived = await controller.status();
    assert.equal(state.calls.filter((argv) => argv[0] === 'tailscaled').length, 2, 'settled handle must respawn');
    assert.equal(revived.tailscale.daemon, 'running');
  });

  it('dispose terminates the bundled daemon handle (M4)', async () => {
    const state = fakeState({ daemonUp: false });
    const controller = makeController(state, { config: { tailscaleMode: 'bundled' } });
    await controller.status();
    assert.equal(state.calls.filter((argv) => argv[0] === 'tailscaled').length, 1);
    controller.dispose();
    assert.deepEqual(state.terminated, ['tailscaled']);
  });

  it('dispose terminates a pending login handle (M4)', async () => {
    const state = fakeState({ loggedIn: false });
    const controller = makeController(state);
    await controller.login();
    controller.dispose();
    assert.deepEqual(state.terminated, ['up']);
  });

  it('download failure degrades to mode none with a DOWNLOAD_FAILED hint', async () => {
    const state = fakeState({ cliFound: false });
    const controller = makeController(state, {
      downloadBundled: async () => {
        throw new Error('network unreachable');
      },
    });
    const status = await controller.status();
    assert.equal(status.runtime.mode, 'none');
    assert.equal(status.tailscale.found, false);
    const hint = status.hints.find((entry) => entry.code === 'DOWNLOAD_FAILED');
    assert.ok(hint);
    assert.match(hint.message, /network unreachable/);
  });

  it('unsupported platform degrades with UNSUPPORTED_PLATFORM hint', async () => {
    const controller = makeController(fakeState({ cliFound: false }), {
      platformArch: { platform: 'win32', arch: 'x64' },
    });
    const status = await controller.status();
    assert.equal(status.runtime.mode, 'none');
    assert.ok(status.hints.some((hint) => hint.code === 'UNSUPPORTED_PLATFORM'));
  });
});

describe('login/logout', () => {
  it('login spawns up, surfaces the URL, and completes when the browser login finishes', async () => {
    const state = fakeState({ loggedIn: false });
    const controller = makeController(state);
    const started = await controller.login();
    assert.equal(started.ok, true);
    if (started.ok) {
      assert.equal(started.status.auth.pending, true);
      assert.equal(started.status.auth.url, 'https://login.tailscale.com/a/EXAMPLETEST');
    }
    assert.ok(state.calls.some((argv) => argv.length === 1 && argv[0] === 'up'));

    // Owner finishes login in the browser; `up` exits 0.
    state.loggedIn = true;
    state.releaseLogin?.();
    await new Promise((resolve) => setImmediate(resolve));
    const status = await controller.status();
    assert.equal(status.tailscale.loggedIn, true);
    assert.equal(status.auth.pending, false);
    assert.equal(status.auth.error, null);
  });

  it('concurrent logins spawn exactly one up (M3)', async () => {
    const state = fakeState({ loggedIn: false });
    const controller = makeController(state);
    const [first, second] = await Promise.all([controller.login(), controller.login()]);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(state.calls.filter((argv) => argv.length === 1 && argv[0] === 'up').length, 1);
  });

  it('concurrent enable+disable serialize in call order (M3)', async () => {
    const state = fakeState();
    const controller = makeController(state);
    const [enabled, disabled] = await Promise.all([controller.enable(), controller.disable()]);
    assert.equal(enabled.ok, true);
    assert.equal(disabled.ok, true);
    const bgIndex = state.calls.findIndex((argv) => argv.includes('--bg'));
    const offIndex = state.calls.findIndex((argv) => argv[argv.length - 1] === 'off');
    assert.ok(bgIndex >= 0 && offIndex > bgIndex, 'off must run after bg completes');
    assert.equal(state.serveOn, false);
  });

  it('login is a no-op when already logged in (no up spawned)', async () => {
    const state = fakeState({ loggedIn: true });
    const controller = makeController(state);
    const result = await controller.login();
    assert.equal(result.ok, true);
    assert.ok(!state.calls.some((argv) => argv[0] === 'up'));
  });

  it('logout runs the CLI logout and clears login state', async () => {
    const state = fakeState({ loggedIn: true, serveOn: true });
    const controller = makeController(state);
    const result = await controller.logout();
    assert.equal(result.ok, true);
    assert.ok(state.calls.some((argv) => argv.length === 1 && argv[0] === 'logout'));
    if (result.ok) assert.equal(result.status.tailscale.loggedIn, false);
  });

  it('cancel-login terminates the pending up process', async () => {
    const state = fakeState({ loggedIn: false });
    const controller = makeController(state);
    await controller.login();
    const cancelled = await controller.cancelLogin();
    assert.equal(cancelled.auth.pending, false);
  });

  it('tool gates login/logout behind allowAgentControl', async () => {
    const state = fakeState({ loggedIn: false });
    const controller = makeController(state, { config: { allowAgentControl: false } });
    const tool = createTailscaleAccessTool(controller) as {
      execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
    for (const action of ['login', 'logout']) {
      const result = await tool.execute({ action }, {});
      assert.equal(result.ok, false, action);
      assert.equal(result.code, 'AGENT_CONTROL_DISABLED', action);
    }
    assert.ok(!state.calls.some((argv) => argv[0] === 'up'));
    assert.ok(!state.calls.some((argv) => argv[0] === 'logout'));
  });

  it('tool login returns the browser URL for the owner when opted in (M8)', async () => {
    const state = fakeState({ loggedIn: false });
    const controller = makeController(state, { config: { allowAgentLoginControl: true } });
    const tool = createTailscaleAccessTool(controller) as {
      execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
    const result = await tool.execute({ action: 'login' }, {});
    assert.equal(result.ok, true);
    assert.match(String(result.summary), /login\.tailscale\.com\/a\/EXAMPLETEST/);
  });

  it('tool login/logout are panel-only by default; panel path unaffected (M8)', async () => {
    const state = fakeState({ loggedIn: false });
    const controller = makeController(state);
    assert.equal(controller.allowAgentLoginControl, false);
    const tool = createTailscaleAccessTool(controller) as {
      execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
    for (const action of ['login', 'logout']) {
      const result = await tool.execute({ action }, {});
      assert.equal(result.ok, false, action);
      assert.equal(result.code, 'AGENT_CONTROL_DISABLED', action);
    }
    assert.ok(!state.calls.some((argv) => argv[0] === 'up'));
    assert.ok(!state.calls.some((argv) => argv[0] === 'logout'));
    // The controller (panel) path still starts login.
    const direct = await controller.login();
    assert.equal(direct.ok, true);
    if (direct.ok) assert.equal(direct.status.auth.pending, true);
  });

  it('tool status redacts the login URL unless opted in (M8)', async () => {
    const state = fakeState({ loggedIn: false });
    const controller = makeController(state);
    await controller.login();
    const tool = createTailscaleAccessTool(controller) as {
      execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
    const result = await tool.execute({ action: 'status' }, {});
    assert.equal(result.ok, true);
    assert.ok(!String(result.summary).includes('login.tailscale.com'), 'summary must not carry the login URL');
    assert.ok(!JSON.stringify(result).includes('login.tailscale.com'), 'nested status must be redacted too');
    assert.deepEqual((result.status as { peers: unknown[] }).peers, [], 'tool status must not carry the peer list');
    const panelStatus = await controller.status();
    assert.match(panelStatus.auth.url ?? '', /login\.tailscale\.com/, 'panel status keeps the URL');
    assert.ok(panelStatus.peers.length > 0, 'panel status keeps the peer list for Taildrop picking');
  });

  it('fast-failing login is reported as failure, not success (Minor)', async () => {
    const state = fakeState({ loggedIn: false, loginFailsFast: true });
    const controller = makeController(state, { config: { allowAgentLoginControl: true } });
    const result = await controller.login();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'LOGIN_FAILED');
      assert.match(result.message, /boom-auth-failed/);
    }
    const tool = createTailscaleAccessTool(controller) as {
      execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
    const toolResult = await tool.execute({ action: 'login' }, {});
    assert.equal(toolResult.ok, false);
    assert.ok(!String(toolResult.summary).includes('Already logged in'));
  });
});

/* ------------------------------------------------------------------ *
 * Auto-trust transforms + enable flow                                 *
 * ------------------------------------------------------------------ */

describe('auto-trust transforms', () => {
  const dns = 'example.tailnet.ts.net';

  it('shipped trustedHosts expression gains the DNS name, flags preserved', () => {
    const next = nextTrustedHosts({ __jsExpr: 'ctx.webStartup.trustedHosts' }, dns);
    assert.deepEqual(next, {
      action: 'set',
      value: { __jsExpr: `['${dns}', ...ctx.webStartup.trustedHosts]` },
    });
  });

  it('absent trustedHosts creates an expression with a safe fallback', () => {
    const next = nextTrustedHosts(undefined, dns);
    assert.equal(next.action, 'set');
    if (next.action === 'set') {
      const expr = (next.value as { __jsExpr: string }).__jsExpr;
      assert.match(expr, /example\.tailnet\.ts\.net/);
      assert.match(expr, /ctx\.webStartup\.trustedHosts \?\? \[\]/);
    }
  });

  it('already containing DNS is a skip; custom expressions refuse', () => {
    assert.deepEqual(nextTrustedHosts({ __jsExpr: `['${dns}']` }, dns), { action: 'skip' });
    assert.equal(nextTrustedHosts({ __jsExpr: 'window.__X__' }, dns).action, 'refuse');
    assert.equal(nextTrustedHosts(42, dns).action, 'refuse');
  });

  it('substring lookalikes do not count as containing the DNS name', () => {
    // 'fakeexample.ts.net' contains 'example.ts.net' as a substring.
    assert.equal(nextTrustedHosts({ __jsExpr: `['fake${dns}']` }, dns).action, 'refuse');
    assert.equal(
      nextPublicUrl({ __jsExpr: `ctx.webStartup.publicUrl ?? 'https://fake${dns}/'` }, `https://${dns}/`).action,
      'refuse',
    );
    assert.deepEqual(nextTrustedHosts({ __jsExpr: `["${dns}"]` }, dns), { action: 'skip' });
  });

  it('plain arrays append idempotently', () => {
    assert.deepEqual(nextTrustedHosts(['a.internal'], dns), { action: 'set', value: ['a.internal', dns] });
    assert.deepEqual(nextTrustedHosts([dns], dns), { action: 'skip' });
  });

  it('publicUrl shipped expression gains a fallback; literals are respected', () => {
    const url = `https://${dns}/`;
    assert.deepEqual(nextPublicUrl({ __jsExpr: 'ctx.webStartup.publicUrl' }, url), {
      action: 'set',
      value: { __jsExpr: `ctx.webStartup.publicUrl ?? '${url}'` },
    });
    assert.deepEqual(nextPublicUrl('https://custom.example/', url), { action: 'skip' });
    assert.equal(nextPublicUrl({ __jsExpr: 'ctx.webStartup.somethingElse' }, url).action, 'refuse');
  });

  it('refuse reasons localize with the language argument (zh default)', () => {
    const refused = nextTrustedHosts({ __jsExpr: 'window.__X__' }, dns, 'en');
    assert.equal(refused.action, 'refuse');
    if (refused.action === 'refuse') assert.match(refused.reason, /custom expression/);
    const refusedUrl = nextPublicUrl(42, `https://${dns}/`, 'en');
    assert.equal(refusedUrl.action, 'refuse');
    if (refusedUrl.action === 'refuse') assert.match(refusedUrl.reason, /unrecognized shape/);
  });
});

describe('auto-trust on enable', () => {
  it('patches connection + web-runtime, then enables Serve', async () => {
    const state = fakeState({ allowRemote: false, advertised: 'http://127.0.0.1:3080/' });
    const controller = makeController(state);
    const result = await controller.enable();
    assert.equal(result.ok, true);
    assert.deepEqual(
      state.edits.map((edit) => edit.id),
      ['connection', 'web-runtime'],
    );
    const trustExpr = (state.edits[0]!.next.trustedHosts as { __jsExpr: string }).__jsExpr;
    assert.match(trustExpr, /example\.tailnet\.ts\.net/);
    assert.match(trustExpr, /ctx\.webStartup\.trustedHosts/);
    assert.ok(state.calls.some((argv) => argv.includes('--bg')));
    if (result.ok) {
      assert.equal(result.status.dsh.allowsRemoteAuthorities, true);
      assert.ok(!result.status.hints.some((hint) => hint.code === 'TRUSTED_HOST_MISSING'));
    }
  });

  it('autoTrustHost=false never edits config and keeps the restart hint', async () => {
    const state = fakeState({ allowRemote: false, advertised: 'http://127.0.0.1:3080/' });
    const controller = makeController(state, { config: { autoTrustHost: false } });
    const result = await controller.enable();
    assert.equal(result.ok, true);
    assert.equal(state.edits.length, 0);
    const status = await controller.status();
    const hint = status.hints.find((entry) => entry.code === 'TRUSTED_HOST_MISSING');
    assert.ok(hint);
    assert.match(hint.command ?? '', /--trusted-host example\.tailnet\.ts\.net/);
  });

  it('missing configEditor degrades to enable + manual hint (never blocks)', async () => {
    const state = fakeState({ allowRemote: false, advertised: 'http://127.0.0.1:3080/' });
    const controller = makeController(state, { noConfigEditor: true });
    const result = await controller.enable();
    assert.equal(result.ok, true);
    assert.equal(state.edits.length, 0);
    assert.ok(state.calls.some((argv) => argv.includes('--bg')));
  });

  it('custom trustedHosts expression refuses the edit but still enables', async () => {
    const state = fakeState({ allowRemote: false });
    state.cfg.connection = { trustedHosts: { __jsExpr: 'ctx.webStartup.trustedHosts.concat(window.__TEAM_HOSTS__)' } };
    const controller = makeController(state);
    const result = await controller.enable();
    assert.equal(result.ok, true);
    // M7: refusal is decided from the configuration() read — edit() is
    // never called, so nothing is written or hot-reloaded for this row.
    assert.deepEqual(state.editCalls, []);
    assert.deepEqual(state.cfg.connection.trustedHosts, {
      __jsExpr: 'ctx.webStartup.trustedHosts.concat(window.__TEAM_HOSTS__)',
    });
    assert.equal(state.allowRemote, false);
  });

  it('already-trusted skip never calls edit (M7)', async () => {
    const state = fakeState({ allowRemote: false });
    state.cfg.connection = { trustedHosts: { __jsExpr: `['example.tailnet.ts.net', ...ctx.webStartup.trustedHosts]` } };
    const controller = makeController(state);
    const result = await controller.enable();
    assert.equal(result.ok, true);
    assert.deepEqual(state.editCalls, []);
  });

  it('without configuration(), a refuse verdict aborts the edit before any write (M7)', async () => {
    const state = fakeState({ allowRemote: false, editorWithoutConfiguration: true });
    state.cfg.connection = { trustedHosts: { __jsExpr: 'window.__X__' } };
    const controller = makeController(state);
    const result = await controller.enable();
    assert.equal(result.ok, true);
    // The probe edit ran, but its change threw before persisting: no
    // recorded write, config byte-identical.
    assert.deepEqual(state.editCalls, ['connection']);
    assert.equal(state.edits.length, 0);
    assert.deepEqual(state.cfg.connection.trustedHosts, { __jsExpr: 'window.__X__' });
  });

  it('missing editor entry is skipped with a warning, enable proceeds', async () => {
    const state = fakeState({ allowRemote: false, editorMissingEntry: 'connection' });
    const controller = makeController(state);
    const result = await controller.enable();
    assert.equal(result.ok, true);
    assert.deepEqual(state.editCalls, []);
    assert.ok(state.calls.some((argv) => argv.includes('--bg')));
  });

  it('injection-shaped DNS name never reaches a !!js expression', async () => {
    const state = fakeState({
      allowRemote: false,
      dnsNameOverride: "x';process.exit();//.ts.net.",
    });
    const controller = makeController(state);
    const result = await controller.enable();
    assert.equal(result.ok, true);
    assert.deepEqual(state.editCalls, [], 'invalid DNS host must skip autoTrust entirely');
    assert.ok(state.calls.some((argv) => argv.includes('--bg')), 'enable itself is not blocked');
  });

  it('one row throwing does not skip the other row (M7)', async () => {
    const state = fakeState({
      allowRemote: false,
      advertised: 'http://127.0.0.1:3080/',
      editorThrowFor: ['connection'],
    });
    const controller = makeController(state);
    const result = await controller.enable();
    assert.equal(result.ok, true);
    assert.ok(state.editCalls.includes('connection'));
    assert.ok(state.editCalls.includes('web-runtime'), 'second row must still be attempted');
    assert.deepEqual(
      state.edits.map((edit) => edit.id),
      ['web-runtime'],
    );
  });
});

/* ------------------------------------------------------------------ *
 * Send login link via Taildrop (panel-only; token must never leak)    *
 * ------------------------------------------------------------------ */

describe('sendLoginLink', () => {
  it('sends to an online peer by DNS name and never exposes the token', async () => {
    const state = fakeState();
    const controller = makeController(state);
    const result = await controller.sendLoginLink('my-phone.example.tailnet.ts.net');
    assert.equal(result.ok, true);
    if (result.ok) assert.match(result.message ?? '', /my-phone/);
    assert.ok(!JSON.stringify(result).includes('SECRETTESTTOKEN'), 'result must not contain the token');

    const cpCall = state.calls.find((argv) => argv[0] === 'file' && argv[1] === 'cp');
    assert.ok(cpCall);
    // Targets are peer IPs, not DNS names (OS DNS may resolve the name to
    // a non-Tailscale fake IP and fail as "unknown target").
    assert.equal(cpCall[cpCall.length - 1], '100.0.0.2:');
    assert.ok(cpCall.includes('--name=dsh-login.html'));
    const tmpPath = cpCall.find((token) => token.endsWith('.html'))!;
    await assert.rejects(readFile(tmpPath, 'utf8'), 'temp file must be deleted after send');
  });

  it('accepts the short peer name too', async () => {
    const state = fakeState();
    const controller = makeController(state);
    const result = await controller.sendLoginLink('my-phone');
    assert.equal(result.ok, true);
  });

  it('refuses offline and unknown devices without invoking file cp', async () => {
    const state = fakeState();
    const controller = makeController(state);
    const offline = await controller.sendLoginLink('offline-host.example.tailnet.ts.net');
    assert.equal(offline.ok, false);
    if (!offline.ok) assert.equal(offline.code, 'SEND_FAILED');
    const unknown = await controller.sendLoginLink('not-a-device');
    assert.equal(unknown.ok, false);
    assert.ok(!state.calls.some((argv) => argv[0] === 'file'));
  });

  it('fails cleanly when no authenticated URL can be built', async () => {
    const state = fakeState();
    const controller = makeController(state, { authenticatedUrl: null });
    const result = await controller.sendLoginLink('my-phone');
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'SEND_FAILED');
    assert.ok(!state.calls.some((argv) => argv[0] === 'file'));
  });

  it('retries once when the daemon is transiently unreachable', async () => {
    const state = fakeState({ sendFailuresLeft: 1 });
    const controller = makeController(state);
    const result = await controller.sendLoginLink('my-phone');
    assert.equal(result.ok, true);
    assert.equal(state.calls.filter((argv) => argv[0] === 'file').length, 2);
  });

  it('temp file is 0600 in a 0700 random dir, created wx, removed after (M2)', async () => {
    const state = fakeState();
    const controller = makeController(state);
    const result = await controller.sendLoginLink('my-phone');
    assert.equal(result.ok, true);
    assert.ok(state.capturedSend, 'fake file cp must have read the temp file');
    assert.match(state.capturedSend!.content, /SECRETTESTTOKEN/);
    assert.equal(state.capturedSend!.mode, 0o600);
    assert.equal(state.capturedSend!.dirMode, 0o700);
    const dirName = path.basename(path.dirname(state.capturedSend!.path));
    assert.match(dirName, /^login-link-[A-Za-z0-9]+$/);
    assert.notEqual(path.basename(state.capturedSend!.path), `login-link-${process.pid}.html`);
    // Base dir forced owner-only as well.
    assert.equal(statSync(bundledDirOf(controller)).mode & 0o777, 0o700);
    await assert.rejects(readFile(state.capturedSend!.path, 'utf8'), 'temp file must be deleted after send');
    await assert.rejects(stat(path.dirname(state.capturedSend!.path)), 'temp dir must be deleted after send');
  });

  it('a pre-planted symlink at the old predictable path cannot capture the token (M2)', async () => {
    const state = fakeState();
    const controller = makeController(state);
    const dir = bundledDirOf(controller);
    await mkdir(dir, { recursive: true });
    const victim = path.join(tmpdir(), `dsh-tsa-victim-${process.pid}.txt`);
    await writeFile(victim, 'victim-original');
    await symlink(victim, path.join(dir, `login-link-${process.pid}.html`));
    const result = await controller.sendLoginLink('my-phone');
    assert.equal(result.ok, true);
    assert.equal(await readFile(victim, 'utf8'), 'victim-original');
    assert.ok(state.capturedSend!.content.includes('SECRETTESTTOKEN'));
  });

  it('stale login-link dirs from a crashed send are swept (M2)', async () => {
    const state = fakeState();
    const controller = makeController(state);
    const dir = bundledDirOf(controller);
    const stale = path.join(dir, 'login-link-stale99');
    await mkdir(stale, { recursive: true });
    await writeFile(path.join(stale, 'link.html'), 'old');
    const longAgo = new Date(Date.now() - 3_600_000);
    await utimes(stale, longAgo, longAgo);
    await controller.sweepStaleLoginLinks();
    await assert.rejects(stat(stale), 'stale temp dir must be swept');
  });

  it('route POST returns a token-free envelope', async () => {
    const state = fakeState();
    const { handler } = captureRoute(makeController(state));
    const res = fakeRes();
    await handler(
      fakeReq('POST', '/tailscale-access/send-login-link', JSON.stringify({ device: 'my-phone' })) as never,
      res as never,
    );
    assert.equal(res.statusCode, 200);
    assert.ok(!(res.body ?? '').includes('SECRETTESTTOKEN'));
    const payload = JSON.parse(res.body ?? '{}') as { ok: boolean; value: { ok: boolean } };
    assert.equal(payload.value.ok, true);
  });
});

/* ------------------------------------------------------------------ *
 * QR encoder + loginQr                                                *
 * ------------------------------------------------------------------ */

/** Render modules to a PGM and decode with zbarimg; null = skipped (no zbar). */
async function zbarDecode(payload: string): Promise<string | null> {
  const modules = qrModules(payload);
  const size = modules.length;
  const scale = 8;
  const quiet = 4;
  const dim = (size + quiet * 2) * scale;
  const header = Buffer.from(`P5\n${dim} ${dim}\n255\n`);
  const body = Buffer.alloc(dim * dim, 255);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[y]![x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          body[((y + quiet) * scale + dy) * dim + (x + quiet) * scale + dx] = 0;
        }
      }
    }
  }
  const pgmPath = path.join(tmpdir(), `dsh-tsa-qr-${process.pid}-${payload.length}.pgm`);
  await writeFile(pgmPath, Buffer.concat([header, body]));
  try {
    return execFileSync('zbarimg', ['-q', pgmPath], { encoding: 'utf8' }).trim().replace(/^QR-Code:/, '');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // zbarimg exits non-zero with no output when it cannot decode: that
    // is a real failure for a payload we generated, not a skip.
    if (code === 'ENOENT') return null;
    throw error;
  }
}

describe('qrcode', () => {
  it('version selection respects M-level byte capacity', () => {
    assert.equal(qrVersionForBytes(14), 1);
    assert.equal(qrVersionForBytes(15), 2);
    assert.throws(() => qrVersionForBytes(5000));
  });

  it('version boundaries at V7/V8/V9/V10 capacities (M-level)', () => {
    // V7 max 122, V8 max 152, V9 max 180, V10 max 213 bytes (byte mode).
    assert.equal(qrVersionForBytes(122), 7);
    assert.equal(qrVersionForBytes(123), 8);
    assert.equal(qrVersionForBytes(152), 8);
    assert.equal(qrVersionForBytes(153), 9);
    assert.equal(qrVersionForBytes(180), 9);
    assert.equal(qrVersionForBytes(181), 10);
    assert.equal(qrVersionForBytes(213), 10);
    assert.throws(() => qrVersionForBytes(214));
    assert.equal(qrModules('x'.repeat(122)).length, 45); // V7 size 7*4+17
    assert.equal(qrModules('x'.repeat(213)).length, 57); // V10 size
  });

  it('svg carries no plain payload text', () => {
    const svg = qrSvg('https://example.tailnet.ts.net/?token=SECRETTESTTOKEN');
    assert.match(svg, /^<svg /);
    assert.match(svg, /viewBox=/);
    assert.ok(!svg.includes('SECRETTESTTOKEN'));
    assert.ok(!svg.includes('token='));
  });

  it('modules decode back to the payload (zbarimg, skipped when unavailable)', async (t) => {
    const payload = 'https://example.tailnet.ts.net/?token=AbC123xYz9-ExampleTokenValueForTesting123456';
    const decoded = await zbarDecode(payload);
    if (decoded === null) {
      t.skip('zbarimg not installed');
      return;
    }
    assert.equal(decoded, payload);
  });

  it('decode at V7-capacity, V9, and V10-max payloads (version info + unequal groups + padding)', async (t) => {
    const prefix = 'https://example.tailnet.ts.net/?token=';
    for (const byteLength of [122, 180, 213]) {
      const payload = prefix + 'x'.repeat(byteLength - prefix.length);
      assert.equal(Buffer.byteLength(payload), byteLength);
      const decoded = await zbarDecode(payload);
      if (decoded === null) {
        t.skip('zbarimg not installed');
        return;
      }
      assert.equal(decoded, payload, `${byteLength}-byte payload must round-trip`);
    }
  });

  it('loginQr returns svg without the token text; null link fails cleanly', async () => {
    const okController = makeController(fakeState());
    const ok = await okController.loginQr();
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.match(ok.svg, /^<svg /);
      assert.ok(!ok.svg.includes('SECRETTESTTOKEN'));
    }
    const noLink = makeController(fakeState(), { authenticatedUrl: null });
    const failed = await noLink.loginQr();
    assert.equal(failed.ok, false);
  });

  it('route POST login-qr returns token-free svg; GET is 405', async () => {
    const { handler } = captureRoute(makeController(fakeState()));
    const res = fakeRes();
    await handler(fakeReq('POST', '/tailscale-access/login-qr', '{}') as never, res as never);
    assert.equal(res.statusCode, 200);
    assert.ok(!(res.body ?? '').includes('SECRETTESTTOKEN'));
    const payload = JSON.parse(res.body ?? '{}') as { ok: boolean; value: { ok: boolean; svg?: string } };
    assert.equal(payload.value.ok, true);
    assert.match(payload.value.svg ?? '', /^<svg /);
  });
});

/* ------------------------------------------------------------------ *
 * Routes                                                              *
 * ------------------------------------------------------------------ */

interface FakeRes {
  statusCode: number;
  headers: Map<string, string>;
  body: string | undefined;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
}

function fakeRes(): FakeRes {
  return {
    statusCode: 200,
    headers: new Map(),
    body: undefined,
    setHeader(name, value) {
      this.headers.set(name, value);
    },
    end(body) {
      this.body = body;
    },
  };
}

function fakeReq(method: string, url: string, body = '') {
  const chunks = body ? [new TextEncoder().encode(body)] : [];
  return {
    method,
    url,
    headers: { host: '127.0.0.1:3080' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

function captureRoute(controller: AccessController) {
  let handler: ((req: never, res: never) => unknown) | undefined;
  let auth: unknown;
  const webServer = {
    register(route: { kind: string; path: string; auth?: unknown; handler: never }) {
      assert.equal(route.kind, 'prefix');
      assert.equal(route.path, '/tailscale-access');
      auth = route.auth;
      handler = route.handler;
      return () => undefined;
    },
  };
  const dispose = registerRoutes({ controller, webServer: webServer as never });
  assert.ok(handler);
  return { handler: handler!, dispose, auth };
}

describe('routes', () => {
  it('registers the panel route with platform-required authentication', () => {
    const { auth } = captureRoute(makeController(fakeState()));
    assert.equal(auth, 'required');
  });

  it('dispatches without a plugin-local connection fence', async () => {
    // The route owns no admission code any more: a request that reached the
    // handler has already been admitted by the platform's required auth.
    const { handler } = captureRoute(makeController(fakeState({ serveOn: true })));
    const res = fakeRes();
    await handler(fakeReq('GET', '/tailscale-access/state') as never, res as never);
    assert.equal(res.statusCode, 200);
  });

  it('GET on a mutating op is 405', async () => {
    const { handler } = captureRoute(makeController(fakeState()));
    for (const op of ['enable', 'disable', 'login', 'logout', 'cancel-login', 'send-login-link', 'login-qr']) {
      const res = fakeRes();
      await handler(fakeReq('GET', `/tailscale-access/${op}`) as never, res as never);
      assert.equal(res.statusCode, 405, op);
      assert.equal(res.headers.get('allow'), 'POST', op);
    }
  });

  it('GET state returns the {ok,value} envelope', async () => {
    const { handler } = captureRoute(makeController(fakeState({ serveOn: true })));
    const res = fakeRes();
    await handler(fakeReq('GET', '/tailscale-access/state') as never, res as never);
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body ?? '{}') as { ok: boolean; value: { accessUrl: string } };
    assert.equal(payload.ok, true);
    assert.equal(payload.value.accessUrl, 'https://example.tailnet.ts.net/');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  it('POST disable returns the controller result', async () => {
    const state = fakeState({ serveOn: true });
    const { handler } = captureRoute(makeController(state));
    const res = fakeRes();
    await handler(fakeReq('POST', '/tailscale-access/disable', '{}') as never, res as never);
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.body ?? '{}') as { ok: boolean; value: { ok: boolean } };
    assert.equal(payload.value.ok, true);
    assert.equal(state.serveOn, false);
  });

  it('unknown op is 400', async () => {
    const { handler } = captureRoute(makeController(fakeState()));
    const res = fakeRes();
    await handler(fakeReq('GET', '/tailscale-access/nope') as never, res as never);
    assert.equal(res.statusCode, 400);
  });

  it('oversized body is 413', async () => {
    const { handler } = captureRoute(makeController(fakeState()));
    const res = fakeRes();
    await handler(
      fakeReq('POST', '/tailscale-access/send-login-link', 'x'.repeat(200 * 1024)) as never,
      res as never,
    );
    assert.equal(res.statusCode, 413);
  });

  it('malformed JSON body is 400', async () => {
    const { handler } = captureRoute(makeController(fakeState()));
    const res = fakeRes();
    await handler(fakeReq('POST', '/tailscale-access/enable', '{bad json') as never, res as never);
    assert.equal(res.statusCode, 400);
  });

  it('missing device on send-login-link is 400 (localized)', async () => {
    const { handler } = captureRoute(makeController(fakeState()));
    const res = fakeRes();
    await handler(fakeReq('POST', '/tailscale-access/send-login-link', '{}') as never, res as never);
    assert.equal(res.statusCode, 400);
    assert.match(res.body ?? '', /缺少目标设备/);
  });

  it('english controller localizes route errors', async () => {
    const { handler } = captureRoute(makeController(fakeState(), { config: { language: 'en' } }));
    const res = fakeRes();
    await handler(fakeReq('POST', '/tailscale-access/send-login-link', '{}') as never, res as never);
    assert.equal(res.statusCode, 400);
    assert.match(res.body ?? '', /Missing target device/);
    const badJson = fakeRes();
    await handler(fakeReq('POST', '/tailscale-access/enable', '{nope') as never, badJson as never);
    assert.match(badJson.body ?? '', /not valid JSON/);
  });
});

/* ------------------------------------------------------------------ *
 * Entry-URL login link (DSH 0.3 Token provider contribution)        *
 * ------------------------------------------------------------------ */

describe('entry-url login link', () => {
  const baseUrl = 'https://example.tailnet.ts.net/';

  it('collects the token URL an entry-URL provider contributes', () => {
    const webServer = { kind: 'web server' };
    const ctx = {
      get: () => undefined,
      emit: (subject: unknown, event: string, base: string, entries: Array<Record<string, unknown>>) => {
        assert.equal(event, 'webserver/entry-url');
        assert.equal(base, baseUrl);
        assert.equal(subject, webServer, 'the WebServer instance is the event subject');
        entries.push({ label: 'dsh web', url: `${baseUrl}?token=abc`, open: true });
      },
    };
    assert.equal(authenticatedUrlFromEntryUrl(ctx as never, webServer, baseUrl), `${baseUrl}?token=abc`);
  });

  it('returns null without a WebServer instance or an emit hook', () => {
    assert.equal(authenticatedUrlFromEntryUrl({ get: () => undefined } as never, undefined, baseUrl), null);
    assert.equal(
      authenticatedUrlFromEntryUrl({ get: () => undefined, emit: () => undefined } as never, {}, baseUrl),
      null,
    );
  });

  it('ignores empty or non-string URLs and survives a throwing collector', () => {
    const empty = {
      get: () => undefined,
      emit: (_subject: unknown, _event: string, _base: string, entries: Array<{ url?: unknown }>) => {
        entries.push({ url: '' }, {}, { url: 42 });
      },
    };
    assert.equal(authenticatedUrlFromEntryUrl(empty as never, {}, baseUrl), null);
    const throwing = { get: () => undefined, emit: () => { throw new Error('collector exploded'); } };
    assert.equal(authenticatedUrlFromEntryUrl(throwing as never, {}, baseUrl), null);
  });

  it('returns the first contribution in listener order', () => {
    const ctx = {
      get: () => undefined,
      emit: (_subject: unknown, _event: string, _base: string, entries: Array<{ url?: unknown }>) => {
        entries.push({ url: 'https://first.example/' }, { url: 'https://second.example/' });
      },
    };
    assert.equal(authenticatedUrlFromEntryUrl(ctx as never, {}, baseUrl), 'https://first.example/');
  });

  it('prefers the entry the application would open', () => {
    const ctx = {
      get: () => undefined,
      emit: (_subject: unknown, _event: string, _base: string, entries: Array<Record<string, unknown>>) => {
        entries.push(
          { label: 'clean', url: 'https://clean.example/', open: false },
          { label: 'dsh web', url: `${baseUrl}?token=abc`, open: true },
        );
      },
    };
    assert.equal(authenticatedUrlFromEntryUrl(ctx as never, {}, baseUrl), `${baseUrl}?token=abc`);
  });
});

/* ------------------------------------------------------------------ *
 * Plugin registration waiting (inject) + unload dispose             *
 * ------------------------------------------------------------------ */

describe('plugin registration', () => {
  it('surfaces register when their services appear later, independently (Minor)', () => {
    const services: Record<string, unknown> = {};
    const injectCallbacks: Array<{ deps: string[]; callback: (scoped: never) => void }> = [];
    const routeDisposals: string[] = [];
    let routeRegistered = false;
    let toolRegistered = false;
    const fakeCtx = {
      get: (key: string) => services[key],
      effect: (factory: () => unknown) => factory(),
      inject: (deps: string[], callback: (scoped: never) => void) => {
        injectCallbacks.push({ deps, callback });
      },
      logger: { warn: () => undefined, info: () => undefined },
    };
    const previousDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = path.join(tmpdir(), `dsh-tsa-index-${process.pid}`);
    const dispose = applyPlugin(fakeCtx as never, {});
    process.env.DSH_HOME = previousDshHome;
    // Neither service exists yet: nothing registered eagerly.
    assert.equal(routeRegistered, false);
    assert.equal(toolRegistered, false);
    assert.deepEqual(
      injectCallbacks.map((entry) => entry.deps),
      [['webServer', 'connection'], ['tools']],
    );

    // webServer and the 0.3-style connection appear later; only the panel
    // surface registers. The connection stub has no requestRejection, which is
    // how 0.3 (platform route auth) presents itself.
    services.webServer = {
      register: () => {
        routeRegistered = true;
        return () => routeDisposals.push('route');
      },
    };
    services.connection = {};
    const scoped = { effect: (factory: () => unknown) => factory(), get: fakeCtx.get };
    injectCallbacks.find((entry) => entry.deps.includes('webServer'))!.callback(scoped as never);
    assert.equal(routeRegistered, true);
    assert.equal(toolRegistered, false);

    // tools appears; the tool registers without touching the route.
    services.tools = {
      register: () => {
        toolRegistered = true;
        return () => undefined;
      },
    };
    injectCallbacks.find((entry) => entry.deps.includes('tools'))!.callback(scoped as never);
    assert.equal(toolRegistered, true);

    // Unload cleanup runs without throwing (controller dispose included).
    assert.equal(typeof dispose, 'function');
    dispose!();
  });

  it('refuses the panel route on a pre-0.3 connection (no platform auth)', () => {
    // Only an explicitly version-exempted load can reach this state: the
    // engines gate otherwise refuses the build. The route must stay disabled
    // because that DSH ignores auth: 'required', and the removed fence cannot
    // authenticate requests any more.
    const services: Record<string, unknown> = {};
    const injectCallbacks: Array<{ deps: string[]; callback: (scoped: never) => void }> = [];
    const warnings: string[] = [];
    let routeRegistered = false;
    let toolRegistered = false;
    const fakeCtx = {
      get: (key: string) => services[key],
      effect: (factory: () => unknown) => factory(),
      inject: (deps: string[], callback: (scoped: never) => void) => {
        injectCallbacks.push({ deps, callback });
      },
      logger: { warn: (message: string) => warnings.push(message), info: () => undefined },
    };
    const previousDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = path.join(tmpdir(), `dsh-tsa-guard-${process.pid}`);
    const dispose = applyPlugin(fakeCtx as never, {});
    process.env.DSH_HOME = previousDshHome;

    services.webServer = {
      register: () => {
        routeRegistered = true;
        return () => undefined;
      },
    };
    // 0.2.2 shape: the Connection fence method still exists.
    services.connection = { requestRejection: () => undefined };
    const scoped = { effect: (factory: () => unknown) => factory(), get: fakeCtx.get };
    injectCallbacks.find((entry) => entry.deps.includes('webServer'))!.callback(scoped as never);
    assert.equal(routeRegistered, false, 'the panel route must stay disabled without platform auth');
    assert.ok(
      warnings.some((message) => message.includes('no route authentication')),
      'the refusal must be logged',
    );

    // The tool surface is independent and still registers.
    services.tools = {
      register: () => {
        toolRegistered = true;
        return () => undefined;
      },
    };
    injectCallbacks.find((entry) => entry.deps.includes('tools'))!.callback(scoped as never);
    assert.equal(toolRegistered, true);
    dispose!();
  });
});
