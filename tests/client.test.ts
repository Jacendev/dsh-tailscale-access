/**
 * Client registration test: evaluate the classic-script browser half in
 * a VM with a stub module loader and fake Cordis client context, then
 * assert the settings.section registration and locale dictionaries.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import vm from 'node:vm';

interface PluginObject {
  inject?: string[];
  apply(ctx: unknown): void;
}

interface FetchCallRecord {
  url: string;
  init: { method?: string; body?: string };
}

async function loadClient(): Promise<{
  plugin: PluginObject;
  registrations: Array<Record<string, unknown>>;
  locales: Array<{ ns: string; dicts: { zh: Record<string, string>; en: Record<string, string> } }>;
  fetchCalls: FetchCallRecord[];
  source: string;
}> {
  const source = await readFile(new URL('../src/web/client.js', import.meta.url), 'utf8');
  let plugin: PluginObject | undefined;
  const registrations: Array<Record<string, unknown>> = [];
  const locales: Array<{ ns: string; dicts: { zh: Record<string, string>; en: Record<string, string> } }> = [];
  const fetchCalls: FetchCallRecord[] = [];

  const reactStub = {
    createElement: (...args: unknown[]) => ({ args }),
    Fragment: 'Fragment',
    useState: (initial: unknown) => [initial, () => undefined],
    useEffect: () => undefined,
    useCallback: (fn: unknown) => fn,
    useRef: (initial: unknown) => ({ current: initial }),
  };

  const ctx = {
    effect(factory: () => unknown) {
      return factory();
    },
    locale: {
      register(ns: string, dicts: { zh: Record<string, string>; en: Record<string, string> }) {
        locales.push({ ns, dicts });
        return () => undefined;
      },
      bind: () => (key: string) => key,
    },
    slots: {
      inject(_slot: string, factory: () => unknown) {
        return factory();
      },
      register(options: Record<string, unknown>, _component: unknown) {
        registrations.push(options);
        return () => undefined;
      },
    },
  };

  const windowStub: Record<string, unknown> = {
    __ModuleLoader__: {
      load(definition: { id: string; factory(require: (name: string) => unknown): PluginObject }) {
        assert.equal(definition.id, '@local/dsh-tailscale-access');
        plugin = definition.factory((name: string) => {
          assert.equal(name, 'react');
          return reactStub;
        });
      },
    },
  };

  const fetchStub = async (url: string, init: FetchCallRecord['init']) => {
    fetchCalls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ ok: true, value: { ok: true, message: 'sent' } }) };
  };

  const context = vm.createContext({
    window: windowStub,
    console,
    fetch: fetchStub,
    AbortController,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(source, context, { filename: 'client.js' });
  assert.ok(plugin);
  plugin!.apply(ctx);
  return { plugin: plugin!, registrations, locales, fetchCalls, source };
}

describe('client registration', () => {
  it('registers exactly the settings.section page', async () => {
    const { registrations } = await loadClient();
    assert.equal(registrations.length, 1);
    assert.equal(registrations[0]!.name, 'settings.section');
    assert.equal(registrations[0]!.id, 'tailscale-access');
    assert.equal(registrations[0]!.locale, 'tailscale-access');
  });

  it('registers zh/en dictionaries with the nav title', async () => {
    const { locales } = await loadClient();
    assert.equal(locales.length, 1);
    assert.equal(locales[0]!.ns, 'tailscale-access');
    assert.match(locales[0]!.dicts.zh['nav.title'] ?? '', /Tailscale/);
    assert.match(locales[0]!.dicts.en['nav.title'] ?? '', /Tailscale/);
    // The disable confirmation wording must stay scoped to our own entry.
    assert.match(locales[0]!.dicts.zh['action.disableConfirm'] ?? '', /仅移除本机 DSH 这一条/);
  });

  it('callOp sends the request body (device reaches the send route)', async () => {
    const { registrations, fetchCalls } = await loadClient();
    const inject = registrations[0]!.inject as () => {
      api: { callOp(op: string, body?: Record<string, unknown>): Promise<unknown> };
    };
    const { api } = inject();
    await api.callOp('send-login-link', { device: 'my-phone.example.tailnet.ts.net' });
    assert.equal(fetchCalls.length, 1);
    assert.match(fetchCalls[0]!.url, /tailscale-access\/send-login-link$/);
    assert.deepEqual(JSON.parse(fetchCalls[0]!.init.body ?? '{}'), {
      device: 'my-phone.example.tailnet.ts.net',
    });
  });

  it('panel guards: load sequencing, confirm reset, QR lifecycle, retry (Minor)', async () => {
    const { source, locales } = await loadClient();
    // 60s fetch timeout (first status may include download + autoTrust poll).
    assert.match(source, /FETCH_TIMEOUT_MS = 60000/);
    assert.ok(!source.includes('FETCH_TIMEOUT_MS = 20000'));
    // Overlapping-load sequence + in-flight guards.
    assert.match(source, /loadSeq\.current/);
    assert.match(source, /loadInFlight\.current > 0/);
    // Armed send confirmation is disarmed when its target disappears.
    assert.match(source, /peer\.dnsName === sendDevice/);
    // Dropdown shows the full DNS name, not the colliding short name.
    assert.match(source, /peer\.dnsName \?\? peer\.name/);
    // QR clears when the access URL changes or disappears.
    assert.match(source, /prevAccessUrl\.current !== accessUrlNow/);
    // dangerouslySetInnerHTML trust boundary is documented at the call site.
    assert.match(source, /Trust boundary: qrSvg/);
    assert.match(source, /only numeric rects/);
    // First-screen failure offers a retry that actually reloads.
    assert.match(source, /state\.failed[\s\S]{0,600}setLoading\(true\)/);
    // The clean access URL is never displayed/copied in the panel: it only
    // gates the Taildrop/QR helpers. No access-URL label keys remain.
    assert.equal(locales[0]!.dicts.zh['row.accessUrl'], undefined);
    assert.equal(locales[0]!.dicts.en['row.accessUrl'], undefined);
    assert.ok(!source.includes("t('row.accessUrl')"), 'panel must not render the access URL row');
  });

  it('danger/primary buttons keep their background on hover (readable text)', async () => {
    const { source } = await loadClient();
    assert.match(source, /\.tsa-button-danger:hover\{background:var\(--dsw-alias-state-error-primary\)/);
    assert.match(source, /\.tsa-button-primary:hover\{background:var\(--dsw-alias-brand-primary\)/);
  });
});

/* ------------------------------------------------------------------ *
 * Stateful hooks harness: actually render the Panel component and    *
 * drive its buttons/effects (REVIEW test-gap: client tests previously *
 * never rendered). The harness implements just enough React-hook     *
 * semantics (state slots, ref identity, memoised callbacks, effects  *
 * with deps + cleanup, queued re-renders) for this one component.    *
 * ------------------------------------------------------------------ */

interface HarnessElement {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
}

function createHooksHarness() {
  interface Slot {
    value?: unknown;
    fn?: (...args: never[]) => unknown;
    deps?: unknown[];
    cleanup?: (() => void) | undefined;
    current?: unknown;
  }
  const slots: Array<Slot | undefined> = [];
  let cursor = 0;
  let effects: Array<{ index: number; fn: () => unknown }> = [];
  let busy = false;
  let queued = false;
  let component: ((props: never) => unknown) | null = null;
  let componentProps: never;
  let tree: unknown = null;

  const depsChanged = (a: unknown[] | undefined, b: unknown[] | undefined): boolean =>
    !a || !b || a.length !== b.length || a.some((value, index) => !Object.is(value, b[index]));

  function schedule(): void {
    if (busy) {
      queued = true;
      return;
    }
    busy = true;
    try {
      do {
        queued = false;
        cursor = 0;
        effects = [];
        tree = component!(componentProps);
        const pendingEffects = effects;
        effects = [];
        for (const effect of pendingEffects) {
          const slot = slots[effect.index]!;
          try {
            slot.cleanup?.();
          } catch {
            // cleanup errors don't stop the harness
          }
          const cleanup = effect.fn();
          slot.cleanup = typeof cleanup === 'function' ? (cleanup as () => void) : undefined;
        }
      } while (queued);
    } finally {
      busy = false;
    }
  }

  const react = {
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
      type,
      props: props ?? {},
      children,
    }),
    Fragment: 'Fragment',
    useState(initial: unknown) {
      const index = cursor++;
      let slot = slots[index];
      if (!slot) {
        slot = { value: typeof initial === 'function' ? (initial as () => unknown)() : initial };
        slots[index] = slot;
      }
      const setState = (next: unknown) => {
        const value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slot.value) : next;
        if (Object.is(value, slot.value)) return;
        slot!.value = value;
        schedule();
      };
      return [slot.value, setState];
    },
    useEffect(fn: () => unknown, deps?: unknown[]) {
      const index = cursor++;
      const prev = slots[index];
      const changed = !prev || deps === undefined || depsChanged(prev.deps, deps);
      slots[index] = { deps: deps ?? [], cleanup: prev?.cleanup };
      if (changed) effects.push({ index, fn });
    },
    useCallback(fn: (...args: never[]) => unknown, deps?: unknown[]) {
      const index = cursor++;
      let slot = slots[index];
      if (!slot || depsChanged(slot.deps, deps)) {
        slot = { fn, deps: deps ?? [] };
        slots[index] = slot;
      }
      return slot.fn;
    },
    useRef(initial: unknown) {
      const index = cursor++;
      let slot = slots[index];
      if (!slot) {
        slot = { current: initial };
        slots[index] = slot;
      }
      return slot as { current: unknown };
    },
  };

  return {
    react,
    mount(comp: (props: never) => unknown, props: never) {
      component = comp;
      componentProps = props;
      schedule();
    },
    unmount() {
      for (const slot of slots) {
        try {
          slot?.cleanup?.();
        } catch {
          // ignore
        }
      }
      slots.length = 0;
      tree = null;
    },
    tree: () => tree,
  };
}

function walkElements(node: unknown, out: HarnessElement[] = []): HarnessElement[] {
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, out);
  } else if (node && typeof node === 'object' && 'type' in (node as HarnessElement)) {
    const element = node as HarnessElement;
    out.push(element);
    walkElements(element.children, out);
  }
  return out;
}

function elementText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(elementText).join('');
  if (node && typeof node === 'object') {
    const element = node as HarnessElement;
    const html = (element.props.dangerouslySetInnerHTML as { __html?: string } | undefined)?.__html;
    if (html) return html;
    return elementText(element.children);
  }
  return '';
}

function findButton(tree: unknown, label: string): HarnessElement {
  const button = walkElements(tree).find(
    (element) => element.type === 'button' && elementText(element).includes(label),
  );
  assert.ok(button, `button containing "${label}" not found`);
  return button;
}

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

function panelStatus(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tailscale: {
      found: true,
      daemon: 'running',
      loggedIn: true,
      dnsName: 'example.tailnet.ts.net',
      backendState: 'Running',
    },
    serve: { ours: false, entries: [] },
    dsh: {
      origin: 'http://127.0.0.1:3080',
      backendPort: 3080,
      backendPortSource: 'probe',
      advertisedUrl: 'https://example.tailnet.ts.net/',
      allowsRemoteAuthorities: true,
    },
    accessUrl: 'https://example.tailnet.ts.net/',
    runtime: { mode: 'system', bundledReady: false, bundledVersion: null },
    peers: [
      {
        name: 'my-phone',
        dnsName: 'my-phone.example.tailnet.ts.net',
        ip: '100.0.0.2',
        online: true,
      },
    ],
    auth: { pending: false, url: null, error: null },
    hints: [],
    checkedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

async function loadPanel() {
  const source = await readFile(new URL('../src/web/client.js', import.meta.url), 'utf8');
  const harness = createHooksHarness();
  const stateDeferreds: Array<{ resolve(status: unknown): void; reject(error: unknown): void }> = [];
  const intervals: Array<{ cb: () => void; ms: number }> = [];
  let component: ((props: never) => unknown) | undefined;
  let zhDict: Record<string, string> = {};

  const jsonResponse = (payload: unknown) => ({
    ok: true,
    status: 200,
    json: async () => payload,
  });
  const fetchStub = (url: string, _init?: unknown) => {
    const target = String(url);
    if (target.includes('/state')) {
      return new Promise((resolve, reject) => {
        stateDeferreds.push({
          resolve: (status: unknown) => resolve(jsonResponse({ ok: true, value: status })),
          reject,
        });
      });
    }
    if (target.includes('/login-qr')) {
      return Promise.resolve(jsonResponse({ ok: true, value: { ok: true, svg: '<svg>qr</svg>' } }));
    }
    return Promise.resolve(jsonResponse({ ok: true, value: { ok: true, status: panelStatus() } }));
  };

  let plugin: PluginObject | undefined;
  const windowStub: Record<string, unknown> = {
    __ModuleLoader__: {
      load(definition: { factory(require: (name: string) => unknown): PluginObject }) {
        plugin = definition.factory(() => harness.react);
      },
    },
  };
  const ctx = {
    effect(factory: () => unknown) {
      return factory();
    },
    locale: {
      register(_ns: string, dicts: { zh: Record<string, string> }) {
        zhDict = dicts.zh;
        return () => undefined;
      },
      bind: () => (key: string) => key,
    },
    slots: {
      inject(_slot: string, factory: () => unknown) {
        return factory();
      },
      register(_options: Record<string, unknown>, comp: (props: never) => unknown) {
        component = comp;
        return () => undefined;
      },
    },
  };
  const context = vm.createContext({
    window: windowStub,
    console,
    fetch: fetchStub,
    AbortController,
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    setInterval: (cb: () => void, ms: number) => {
      intervals.push({ cb, ms });
      return intervals.length;
    },
    clearInterval: () => undefined,
  });
  vm.runInContext(source, context, { filename: 'client.js' });
  assert.ok(plugin);
  plugin!.apply(ctx);
  assert.ok(component);
  const t = (key: string) => zhDict[key] ?? key;
  harness.mount(component!, { t } as never);
  return {
    harness,
    intervals,
    stateCalls: () => stateDeferreds.length,
    resolveState: (index: number, status: unknown) => stateDeferreds[index]!.resolve(status),
    rejectState: (index: number, error: unknown) => stateDeferreds[index]!.reject(error),
  };
}

function click(element: HarnessElement): void {
  (element.props.onClick as () => void)();
}

describe('panel rendering (stateful hooks harness)', () => {
  it('first-screen failure shows a working retry', async () => {
    const panel = await loadPanel();
    panel.rejectState(0, new Error('HTTP 503'));
    await flushTicks();
    let text = elementText(panel.harness.tree());
    assert.match(text, /无法读取状态/);
    click(findButton(panel.harness.tree(), '刷新状态'));
    assert.equal(panel.stateCalls(), 2, 'retry must issue a fresh state request');
    panel.resolveState(1, panelStatus());
    await flushTicks();
    text = elementText(panel.harness.tree());
    assert.match(text, /example\.tailnet\.ts\.net/, 'panel recovers after retry (login row shows the DNS name)');
    assert.ok(!text.includes('https://example.tailnet.ts.net/'), 'access URL itself is never displayed');
    panel.harness.unmount();
  });

  it('renders status + full DNS option (no access URL shown); armed send disarms when target vanishes', async () => {
    const panel = await loadPanel();
    panel.resolveState(0, panelStatus());
    await flushTicks();
    let text = elementText(panel.harness.tree());
    assert.ok(!text.includes('https://example.tailnet.ts.net/'), 'clean access URL must not be displayed in the panel');
    assert.match(text, /my-phone\.example\.tailnet\.ts\.net/, 'dropdown shows the full DNS name');

    click(findButton(panel.harness.tree(), '发送登录链接'));
    await flushTicks();
    assert.ok(elementText(panel.harness.tree()).includes('确认发送'), 'two-step confirm is armed');

    click(findButton(panel.harness.tree(), '刷新状态'));
    panel.resolveState(1, panelStatus({ peers: [] }));
    await flushTicks();
    text = elementText(panel.harness.tree());
    assert.ok(!text.includes('确认发送'), 'confirm must disarm when the target device disappears');
    assert.match(text, /暂无其他在线设备/);
    panel.harness.unmount();
  });

  it('QR code clears when the access URL disappears', async () => {
    const panel = await loadPanel();
    panel.resolveState(0, panelStatus());
    await flushTicks();
    click(findButton(panel.harness.tree(), '显示登录二维码'));
    await flushTicks();
    assert.ok(elementText(panel.harness.tree()).includes('<svg>qr</svg>'), 'QR rendered');

    click(findButton(panel.harness.tree(), '刷新状态'));
    panel.resolveState(1, panelStatus({ accessUrl: null }));
    await flushTicks();
    assert.ok(!elementText(panel.harness.tree()).includes('<svg>qr</svg>'), 'stale QR must be cleared');
    panel.harness.unmount();
  });

  it('login polling does not stack, and stale responses cannot overwrite newer status', async () => {
    const panel = await loadPanel();
    const authPending = { pending: true, url: 'https://login.tailscale.com/a/x', error: null };
    const statusA = panelStatus({
      accessUrl: 'https://a.tailnet.ts.net/',
      auth: authPending,
      tailscale: { found: true, daemon: 'running', loggedIn: false, dnsName: null, backendState: 'NeedsLogin' },
    });
    panel.resolveState(0, statusA);
    await flushTicks();
    const poll = panel.intervals.find((entry) => entry.ms === 3000);
    assert.ok(poll, 'login polling interval registered');

    poll.cb();
    poll.cb(); // in-flight guard: must not start a second overlapping load
    assert.equal(panel.stateCalls(), 2, 'second poll tick is skipped while one is in flight');

    // Manual refresh supersedes the poll (sequence guard).
    click(findButton(panel.harness.tree(), '刷新状态'));
    assert.equal(panel.stateCalls(), 3);
    const statusC = panelStatus({
      accessUrl: 'https://c.tailnet.ts.net/',
      auth: authPending,
      tailscale: { found: true, daemon: 'running', loggedIn: true, dnsName: 'c.tailnet.ts.net', backendState: 'Running' },
    });
    const statusB = panelStatus({
      accessUrl: 'https://b.tailnet.ts.net/',
      auth: authPending,
      tailscale: { found: true, daemon: 'running', loggedIn: true, dnsName: 'b.tailnet.ts.net', backendState: 'Running' },
    });
    panel.resolveState(2, statusC);
    await flushTicks();
    panel.resolveState(1, statusB); // stale poll response arrives late
    await flushTicks();
    const text = elementText(panel.harness.tree());
    assert.match(text, /c\.tailnet\.ts\.net/, 'newest status wins');
    assert.ok(!text.includes('b.tailnet.ts.net'), 'stale response must not overwrite');
    panel.harness.unmount();
  });
});
