/**
 * Browser half of `@local/dsh-tailscale-access`.
 *
 * Classic script (not an ES module): the Harness module loader evaluates
 * it and calls `window.__ModuleLoader__.load({ id, factory })`. The
 * factory runs lazily, gets React from the browser module table, and
 * returns a Cordis plugin object.
 *
 * Surface: one `settings.section` page ("Tailscale 远程访问") with five
 * status rows, the clean token-free access URL with a copy button, host
 * hints with copy buttons, enable / two-step disable / two-step logout /
 * refresh actions, and the panel-only Taildrop + QR sign-in helpers. Data
 * comes over the document-relative `tailscale-access/...` route; the panel
 * fetches on mount and after each action, polling every 3s only while an
 * interactive login is pending (every read spawns CLI subprocesses).
 *
 * Red line: this file never renders, copies, or builds a URL carrying
 * the DSH launch token. The only URL it touches is the clean
 * `https://<dns>/` from the Host status.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-tailscale-access',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const NS = 'tailscale-access';
    const ROUTE = 'tailscale-access';
    // First status can include a bundled download + autoTrust poll, which
    // legitimately exceeds a short client timeout; 60s covers it while
    // still bounding a truly hung request.
    const FETCH_TIMEOUT_MS = 60000;

    /* ---------------------------------------------------------------- *
     * Localized copy                                                    *
     * ---------------------------------------------------------------- */

    const zh = {
      'nav.title': 'Tailscale 远程访问',
      'panel.title': 'Tailscale 远程访问',
      'panel.subtitle': '仅在你的 tailnet 设备之间可达，绝不发布到公网。DSH 继续只在回环监听，由 Tailscale Serve 反向代理。',
      'state.loading': '正在读取状态…',
      'state.failed': '无法读取状态：{error}',
      'row.daemon': 'Tailscale daemon',
      'row.daemonRunning': '运行中',
      'row.daemonDown': '未运行',
      'row.daemonUnknown': '未知',
      'row.login': '登录（tailnet）',
      'row.loginUnknown': '未知',
      'row.loginOut': '未登录',
      'row.serve': 'Serve 发布',
      'row.serveOn': '已发布 → 127.0.0.1:{port}',
      'row.serveOff': '未发布',
      'row.trusted': 'DSH 远程信任（trusted-host）',
      'row.trustedOn': '已配置',
      'row.trustedOff': '未配置',
      'row.trustedUnknown': '未知',
      'row.accessUrl': '访问地址',
      'row.runtime': '运行模式',
      'runtime.system': '系统 tailscale',
      'runtime.bundled': '内置 tailscaled {version}',
      'runtime.none': '不可用',
      'action.login': '登录 Tailscale',
      'action.logout': '退出登录',
      'action.logoutConfirm': '确认退出登录（本机退出 tailnet）',
      'action.cancelLogin': '取消登录',
      'auth.openPrefix': '在浏览器打开此链接完成登录：',
      'auth.waiting': '等待浏览器登录完成…完成后会自动刷新。',
      'send.title': '通过 Taildrop 发送登录链接到其他设备',
      'send.hint': '把含 token 的完整登录地址写成文件，经 Taildrop 发到所选设备；在目标设备上打开文件即可完成首次登录，之后请删除该文件。链接只存在于发送用的临时文件中（用后即删），不会显示在本页或日志中。',
      'send.button': '发送登录链接',
      'send.confirm': '确认发送（含登录凭据）',
      'send.device': '目标设备',
      'send.emptyTitle': '暂无其他在线设备',
      'send.emptyHint': '请在目标设备（手机、电脑、平板等）上打开 Tailscale 并保持连接，然后点下方「刷新状态」再回来发送。',
      'send.noDns': '登录 Tailscale 后，可把登录链接发送到其他设备。',
      'qr.button': '显示登录二维码',
      'qr.hint': '二维码包含登录凭据：用其他设备的相机扫码即可在浏览器打开登录链接。只在自己屏幕上显示，扫完请关闭并清除。',
      'qr.close': '关闭并清除二维码',
      'action.copy': '复制',
      'action.copied': '已复制',
      'action.enable': '启用 Serve',
      'action.disable': '关闭 Serve',
      'action.disableConfirm': '确认关闭（仅移除本机 DSH 这一条）',
      'action.cancel': '取消',
      'action.refresh': '刷新状态',
      'action.working': '处理中…',
      'error.prefix': '操作失败：',
      'note.token':
        '首次在其他设备打开需要登录一次：可用上方的 Taildrop 把完整登录链接发到目标设备打开（完成后删除文件），或把本机 DSH 启动行打印的带 ?token=… 的地址手动粘贴一次（只通过你自己的可信渠道）。换取 cookie 后长期免登；本面板永远不会在本页显示 token 地址。',
      'hints.title': '处理建议',
      'serve.entries': '当前 Serve 条目',
      'checkedAt': '更新于 {time}',
    };

    const en = {
      'nav.title': 'Tailscale access',
      'panel.title': 'Tailscale access',
      'panel.subtitle': 'Reachable only by your own tailnet devices — never published to the public internet. DSH keeps listening on loopback; Tailscale Serve reverse-proxies it.',
      'state.loading': 'Reading status…',
      'state.failed': 'Could not read status: {error}',
      'row.daemon': 'Tailscale daemon',
      'row.daemonRunning': 'Running',
      'row.daemonDown': 'Not running',
      'row.daemonUnknown': 'Unknown',
      'row.login': 'Login (tailnet)',
      'row.loginUnknown': 'Unknown',
      'row.loginOut': 'Not logged in',
      'row.serve': 'Serve publishing',
      'row.serveOn': 'Published → 127.0.0.1:{port}',
      'row.serveOff': 'Not published',
      'row.trusted': 'DSH remote trust (trusted-host)',
      'row.trustedOn': 'Configured',
      'row.trustedOff': 'Not configured',
      'row.trustedUnknown': 'Unknown',
      'row.accessUrl': 'Access URL',
      'row.runtime': 'Runtime',
      'runtime.system': 'System tailscale',
      'runtime.bundled': 'Bundled tailscaled {version}',
      'runtime.none': 'Unavailable',
      'action.login': 'Log in to Tailscale',
      'action.logout': 'Log out',
      'action.logoutConfirm': 'Confirm logout (this node leaves the tailnet)',
      'action.cancelLogin': 'Cancel login',
      'auth.openPrefix': 'Open this link in a browser to finish login:',
      'auth.waiting': 'Waiting for browser login to finish… this page refreshes automatically.',
      'send.title': 'Send the login link to another device (Taildrop)',
      'send.hint': 'Writes the full token-bearing login URL to a file and sends it via Taildrop to the selected device; open the file on that device to finish first sign-in, then delete it. The link exists only in the throwaway send file (deleted right after sending) and never appears on this page or in logs.',
      'send.button': 'Send login link',
      'send.confirm': 'Confirm — send (includes a credential)',
      'send.device': 'Target device',
      'send.emptyTitle': 'No other devices online',
      'send.emptyHint': 'Open Tailscale on the target device (phone, computer, tablet, …) and keep it connected, then use "Refresh status" below and come back to send.',
      'send.noDns': 'After logging in to Tailscale, you can send the login link to another device.',
      'qr.button': 'Show login QR code',
      'qr.hint': 'The QR code contains a sign-in credential: scan it with another device\'s camera to open the login link in its browser. Show it only on your own screen, and close and clear it after scanning.',
      'qr.close': 'Close and clear QR code',
      'action.copy': 'Copy',
      'action.copied': 'Copied',
      'action.enable': 'Enable Serve',
      'action.disable': 'Disable Serve',
      'action.disableConfirm': 'Confirm — remove only this DSH entry',
      'action.cancel': 'Cancel',
      'action.refresh': 'Refresh',
      'action.working': 'Working…',
      'error.prefix': 'Action failed: ',
      'note.token':
        'The first time you open this on another device it asks you to sign in once: either send the full login link with the Taildrop block above and open it there (then delete the file), or paste the ?token=… URL printed by the local DSH startup line once, by hand, over a channel only you trust. After the cookie exchange you stay signed in; this panel never displays a token URL on the page.',
      'hints.title': 'Suggested fixes',
      'serve.entries': 'Current Serve entries',
      'checkedAt': 'Updated {time}',
    };

    /* ---------------------------------------------------------------- *
     * Host route client                                                 *
     * ---------------------------------------------------------------- */

    async function fetchWithTimeout(url, init) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timerId =
        controller && typeof setTimeout === 'function'
          ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
          : null;
      try {
        return await fetch(url, controller ? { ...init, signal: controller.signal } : init);
      } finally {
        if (timerId !== null && typeof clearTimeout === 'function') clearTimeout(timerId);
      }
    }

    async function fetchState() {
      const response = await fetchWithTimeout(`${ROUTE}/state`, { headers: { accept: 'application/json' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      if (!payload || payload.ok !== true) throw new Error(payload && payload.error ? payload.error : 'state failed');
      return payload.value;
    }

    async function callOp(op, body) {
      const response = await fetchWithTimeout(`${ROUTE}/${op}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const payload = await response.json().catch(() => null);
      if (!payload || payload.ok !== true) {
        throw new Error(payload && payload.error ? payload.error : `HTTP ${response.status}`);
      }
      return payload.value;
    }

    const api = { fetchState, callOp };

    async function copyText(text, refNode) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          return true;
        }
        throw new Error('clipboard unavailable');
      } catch {
        // Fallback: select the rendered text so the owner can copy by hand.
        try {
          const selection = window.getSelection();
          if (selection && refNode) {
            const range = document.createRange();
            range.selectNodeContents(refNode);
            selection.removeAllRanges();
            selection.addRange(range);
            return document.execCommand?.('copy') ?? true;
          }
        } catch {
          // Fall through to manual selection failure.
        }
        return false;
      }
    }

    /* ---------------------------------------------------------------- *
     * Styles (component-local: a <style> element rendered by the       *
     * component leaves the DOM with it)                                *
     * ---------------------------------------------------------------- */

    const STYLES = `
.tsa-panel{display:flex;flex-direction:column;gap:16px;color:var(--dsw-alias-label-primary)}
.tsa-title{font-size:16px;font-weight:600;margin:0}
.tsa-subtitle{font-size:13px;line-height:1.5;color:var(--dsw-alias-label-secondary);margin:0}
.tsa-rows{display:flex;flex-direction:column;border:0.5px solid var(--dsw-alias-border-l1);border-radius:10px;overflow:hidden}
.tsa-row{display:flex;align-items:center;gap:10px;padding:10px 14px;background:var(--dsw-alias-bg-layer-1)}
.tsa-row+.tsa-row{border-top:0.5px solid var(--dsw-alias-border-l1)}
.tsa-dot{width:10px;height:10px;border-radius:50%;flex:none}
.tsa-dot-ok{background:var(--dsw-alias-state-success-primary)}
.tsa-dot-bad{background:var(--dsw-alias-state-error-primary)}
.tsa-dot-warn{background:var(--dsw-alias-state-warn-primary)}
.tsa-dot-idle{background:var(--dsw-alias-state-idle-primary)}
.tsa-row-label{font-size:13px;color:var(--dsw-alias-label-secondary);flex:none;min-width:170px}
.tsa-row-value{font-size:13px;word-break:break-all}
.tsa-url{display:flex;flex-direction:column;gap:8px}
.tsa-url-line{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.tsa-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;background:var(--dsw-alias-bg-layer-2,#f3f5f9);padding:6px 10px;border-radius:6px;word-break:break-all}
.tsa-button{height:28px;padding:0 12px;border-radius:6px;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;flex:none}
.tsa-button:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.tsa-button-primary{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-on-color,#fff);border-color:transparent}
.tsa-button-danger{background:var(--dsw-alias-state-error-primary);color:#fff;border-color:transparent}
.tsa-button-primary:hover{background:var(--dsw-alias-brand-primary);filter:brightness(.92)}
.tsa-button-danger:hover{background:var(--dsw-alias-state-error-primary);filter:brightness(.92)}
.tsa-button:disabled{opacity:.55;cursor:default}
.tsa-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.tsa-hints{display:flex;flex-direction:column;gap:8px}
.tsa-hint{border:0.5px solid var(--dsw-alias-border-l1);border-radius:8px;padding:10px 12px;background:var(--dsw-alias-bg-layer-2,#f3f5f9);display:flex;flex-direction:column;gap:8px}
.tsa-hint-message{font-size:13px;line-height:1.5}
.tsa-hint-command{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.tsa-note{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);border:0.5px dashed var(--dsw-alias-border-l2);border-radius:8px;padding:10px 12px}
.tsa-error{font-size:13px;color:var(--dsw-alias-state-error-primary);border:0.5px solid var(--dsw-alias-state-error-primary);border-radius:8px;padding:10px 12px}
.tsa-section-title{font-size:13px;font-weight:600;margin:0}
.tsa-meta{font-size:12px;color:var(--dsw-alias-label-secondary)}
.tsa-select{height:28px;padding:0 8px;border-radius:6px;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;flex:none}
.tsa-send{display:flex;flex-direction:column;gap:8px}
.tsa-send-empty{border:1px solid var(--dsw-alias-state-warn-primary);border-radius:10px;padding:12px 14px;display:flex;flex-direction:column;gap:6px;background:var(--dsw-alias-bg-layer-2,#f3f5f9)}
.tsa-send-empty-title{font-size:14px;font-weight:600;margin:0;color:var(--dsw-alias-state-warn-primary)}
.tsa-qr{display:flex;flex-direction:column;gap:8px;align-items:flex-start}
.tsa-qr svg{max-width:260px;height:auto}
.tsa-send-empty-hint{font-size:13px;line-height:1.5;margin:0;color:var(--dsw-alias-label-secondary)}
.tsa-entries{font-size:12px;color:var(--dsw-alias-label-secondary);display:flex;flex-direction:column;gap:4px}
`;

    /* ---------------------------------------------------------------- *
     * Panel (settings.section)                                          *
     * ---------------------------------------------------------------- */

    function lightTone(state) {
      // state: 'ok' | 'bad' | 'warn' | 'idle'
      return `tsa-dot tsa-dot-${state}`;
    }

    function Panel(props) {
      const { t } = props;
      const [status, setStatus] = useState(null);
      const [loading, setLoading] = useState(true);
      const [busy, setBusy] = useState(null);
      const [error, setError] = useState(null);
      const [confirmDisable, setConfirmDisable] = useState(false);
      const [confirmLogout, setConfirmLogout] = useState(false);
      const [confirmSend, setConfirmSend] = useState(false);
      const [sendDevice, setSendDevice] = useState(null);
      const [notice, setNotice] = useState(null);
      const [qrSvg, setQrSvg] = useState(null);
      const [qrBusy, setQrBusy] = useState(false);
      const [copiedKey, setCopiedKey] = useState(null);
      const copyTimer = useRef(null);
      const mounted = useRef(true);
      const loadSeq = useRef(0);
      const loadInFlight = useRef(0);
      const prevAccessUrl = useRef(undefined);

      useEffect(() => {
        mounted.current = true;
        return () => {
          mounted.current = false;
          if (copyTimer.current !== null) clearTimeout(copyTimer.current);
        };
      }, []);

      const load = useCallback(async () => {
        // Sequence guard: overlapping loads (3s login polling vs. a slow
        // bundled-mode response) must never let a stale response
        // overwrite a newer status.
        const seq = (loadSeq.current += 1);
        loadInFlight.current += 1;
        try {
          const next = await api.fetchState();
          if (!mounted.current || seq !== loadSeq.current) return;
          setStatus(next);
          setError(null);
        } catch (caught) {
          if (!mounted.current || seq !== loadSeq.current) return;
          setError(caught instanceof Error ? caught.message : String(caught));
        } finally {
          loadInFlight.current -= 1;
          if (mounted.current && seq === loadSeq.current) setLoading(false);
        }
      }, []);

      useEffect(() => {
        void load();
      }, [load]);

      // The one polling exception: while an interactive login is pending,
      // refresh every few seconds so completion (or failure) shows up
      // without a manual click.
      const loginPending = status?.auth?.pending === true;
      useEffect(() => {
        if (!loginPending) return undefined;
        const timer = setInterval(() => {
          if (loadInFlight.current > 0) return; // never stack overlapping polls
          void load();
        }, 3000);
        return () => clearInterval(timer);
      }, [loginPending, load]);

      // An armed send confirmation must never silently retarget: when a
      // refresh removes the chosen device (or the access URL goes away),
      // disarm and clear the selection instead of aiming at the first
      // remaining peer.
      useEffect(() => {
        if (!status) return;
        const peers = (status.peers ?? []).filter((peer) => peer.online && peer.dnsName);
        if (sendDevice && !peers.some((peer) => peer.dnsName === sendDevice)) {
          setSendDevice(null);
          setConfirmSend(false);
        }
        if (!status.accessUrl) setConfirmSend(false);
      }, [status, sendDevice]);

      // QR lifecycle: the code encodes a token URL for one specific
      // access URL — clear it as soon as that URL changes/disappears
      // instead of leaving a stale credential on screen.
      const accessUrlNow = status?.accessUrl ?? null;
      useEffect(() => {
        if (prevAccessUrl.current !== undefined && prevAccessUrl.current !== accessUrlNow) {
          setQrSvg(null);
        }
        prevAccessUrl.current = accessUrlNow;
      }, [accessUrlNow]);

      const act = useCallback(
        async (op, body) => {
          setBusy(op);
          setError(null);
          setNotice(null);
          try {
            const result = await api.callOp(op, body ?? {});
            if (!mounted.current) return;
            setConfirmDisable(false);
            setConfirmLogout(false);
            setConfirmSend(false);
            if (result && result.status) setStatus(result.status);
            if (result && result.ok === true && typeof result.message === 'string') setNotice(result.message);
            if (result && result.ok === false) {
              setError(`${result.code ? `[${result.code}] ` : ''}${result.message ?? ''}${result.hintCommand ? ` — ${result.hintCommand}` : ''}`);
              if (!result.status) await load();
            } else if (!result || !result.status) {
              await load();
            }
          } catch (caught) {
            if (mounted.current) setError(caught instanceof Error ? caught.message : String(caught));
          } finally {
            if (mounted.current) setBusy(null);
          }
        },
        [load],
      );

      const copy = useCallback((text, key, node) => {
        void copyText(text, node).then((done) => {
          if (!mounted.current) return;
          if (done) {
            setCopiedKey(key);
            if (copyTimer.current !== null) clearTimeout(copyTimer.current);
            copyTimer.current = setTimeout(() => {
              if (mounted.current) setCopiedKey(null);
            }, 1600);
          }
        });
      }, []);

      const showQr = useCallback(async () => {
        setQrBusy(true);
        setError(null);
        try {
          const value = await api.callOp('login-qr', {});
          if (!mounted.current) return;
          if (value && value.ok === true && typeof value.svg === 'string') {
            setQrSvg(value.svg);
          } else {
            setError(value && typeof value.message === 'string' ? value.message : 'QR failed');
          }
        } catch (caught) {
          if (mounted.current) setError(caught instanceof Error ? caught.message : String(caught));
        } finally {
          if (mounted.current) setQrBusy(false);
        }
      }, []);

      if (loading && !status) {
        return h('div', { className: 'tsa-panel' }, h('style', null, STYLES), h('p', { className: 'tsa-subtitle' }, t('state.loading')));
      }
      if (!status) {
        return h(
          'div',
          { className: 'tsa-panel' },
          h('style', null, STYLES),
          h('p', { className: 'tsa-error' }, t('state.failed').replace('{error}', error ?? '')),
          h(
            'div',
            { className: 'tsa-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'tsa-button',
                onClick: () => {
                  setLoading(true);
                  void load();
                },
              },
              t('action.refresh'),
            ),
          ),
        );
      }

      const ts = status.tailscale ?? {};
      const serve = status.serve ?? {};
      const dsh = status.dsh ?? {};
      const rows = [
        {
          label: t('row.daemon'),
          tone: ts.daemon === 'running' ? 'ok' : ts.daemon === 'down' ? 'bad' : 'idle',
          value:
            ts.daemon === 'running' ? t('row.daemonRunning') : ts.daemon === 'down' ? t('row.daemonDown') : t('row.daemonUnknown'),
        },
        {
          label: t('row.login'),
          tone: ts.loggedIn === true ? 'ok' : ts.loggedIn === false ? 'bad' : 'idle',
          value: ts.loggedIn === true ? (ts.dnsName ?? '-') : ts.loggedIn === false ? t('row.loginOut') : t('row.loginUnknown'),
        },
        {
          label: t('row.serve'),
          tone: serve.ours ? 'ok' : 'warn',
          value: serve.ours
            ? t('row.serveOn').replace('{port}', String(dsh.backendPort ?? ''))
            : t('row.serveOff'),
        },
        {
          label: t('row.runtime'),
          tone: status.runtime?.mode === 'none' ? 'bad' : 'idle',
          value:
            status.runtime?.mode === 'bundled'
              ? t('runtime.bundled').replace('{version}', status.runtime.bundledVersion ?? '')
              : status.runtime?.mode === 'system'
                ? t('runtime.system')
                : t('runtime.none'),
        },
        {
          label: t('row.trusted'),
          tone: dsh.allowsRemoteAuthorities === true ? 'ok' : dsh.allowsRemoteAuthorities === false ? 'bad' : 'idle',
          value:
            dsh.allowsRemoteAuthorities === true
              ? t('row.trustedOn')
              : dsh.allowsRemoteAuthorities === false
                ? t('row.trustedOff')
                : t('row.trustedUnknown'),
        },
      ];

      const isBusy = busy !== null;
      const children = [
        h('style', { key: 'style' }, STYLES),
        h('h2', { key: 'title', className: 'tsa-title' }, t('panel.title')),
        h('p', { key: 'subtitle', className: 'tsa-subtitle' }, t('panel.subtitle')),
        h(
          'div',
          { key: 'rows', className: 'tsa-rows' },
          rows.map((row) =>
            h(
              'div',
              { key: row.label, className: 'tsa-row' },
              h('span', { className: lightTone(row.tone), 'aria-hidden': true }),
              h('span', { className: 'tsa-row-label' }, row.label),
              h('span', { className: 'tsa-row-value' }, row.value),
            ),
          ),
        ),
      ];

      if (status.accessUrl) {
        const accessNode = { current: null };
        children.push(
          h(
            'div',
            { key: 'access-url', className: 'tsa-url' },
            h(
              'div',
              { className: 'tsa-url-line' },
              h('span', { className: 'tsa-row-label' }, t('row.accessUrl')),
              h('code', { className: 'tsa-code', ref: (node) => { accessNode.current = node; } }, status.accessUrl),
              h(
                'button',
                {
                  type: 'button',
                  className: 'tsa-button',
                  onClick: () => copy(status.accessUrl, 'accessUrl', accessNode.current),
                },
                copiedKey === 'accessUrl' ? t('action.copied') : t('action.copy'),
              ),
            ),
          ),
        );
      }

      const onlinePeers = (status.peers ?? []).filter((peer) => peer.online && peer.dnsName);
      if (!status.accessUrl) {
        children.push(
          h(
            'div',
            { key: 'send', className: 'tsa-send' },
            h('p', { className: 'tsa-section-title' }, t('send.title')),
            h('p', { className: 'tsa-subtitle' }, t('send.noDns')),
          ),
        );
      } else if (onlinePeers.length === 0) {
        children.push(
          h(
            'div',
            { key: 'send', className: 'tsa-send' },
            h('p', { className: 'tsa-section-title' }, t('send.title')),
            h(
              'div',
              { className: 'tsa-send-empty' },
              h('p', { className: 'tsa-send-empty-title' }, t('send.emptyTitle')),
              h('p', { className: 'tsa-send-empty-hint' }, t('send.emptyHint')),
            ),
          ),
        );
      } else {
        const selectedDevice = onlinePeers.some((peer) => peer.dnsName === sendDevice)
          ? sendDevice
          : onlinePeers[0].dnsName;
        children.push(
          h(
            'div',
            { key: 'send', className: 'tsa-send' },
            h('p', { className: 'tsa-section-title' }, t('send.title')),
            h('p', { className: 'tsa-subtitle' }, t('send.hint')),
            h(
              'div',
              { className: 'tsa-actions' },
              h(
                'select',
                {
                  className: 'tsa-select',
                  'aria-label': t('send.device'),
                  disabled: isBusy,
                  value: selectedDevice,
                  onChange: (event) => {
                    setSendDevice(event.target.value);
                    setConfirmSend(false);
                  },
                },
                onlinePeers.map((peer) =>
                  // Full DNS name: short names can collide across devices.
                  h('option', { key: peer.dnsName, value: peer.dnsName }, peer.dnsName ?? peer.name),
                ),
              ),
              confirmSend
                ? [
                    h(
                      'button',
                      {
                        key: 'send-confirm',
                        type: 'button',
                        className: 'tsa-button tsa-button-danger',
                        disabled: isBusy,
                        onClick: () => void act('send-login-link', { device: selectedDevice }),
                      },
                      busy === 'send-login-link' ? t('action.working') : t('send.confirm'),
                    ),
                    h(
                      'button',
                      {
                        key: 'send-cancel',
                        type: 'button',
                        className: 'tsa-button',
                        disabled: isBusy,
                        onClick: () => setConfirmSend(false),
                      },
                      t('action.cancel'),
                    ),
                  ]
                : h(
                    'button',
                    {
                      type: 'button',
                      className: 'tsa-button',
                      disabled: isBusy,
                      onClick: () => setConfirmSend(true),
                    },
                    t('send.button'),
                  ),
            ),
          ),
        );
      }

      if (status.accessUrl) {
        if (qrSvg) {
          children.push(
            h(
              'div',
              { key: 'qr', className: 'tsa-qr' },
              // Trust boundary: qrSvg comes from the Host QR encoder, whose
              // SVG output contains only numeric rects (no interpolated
              // text), so innerHTML here cannot inject markup.
              h('div', { dangerouslySetInnerHTML: { __html: qrSvg } }),
              h('p', { className: 'tsa-subtitle' }, t('qr.hint')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'tsa-button',
                  disabled: isBusy || qrBusy,
                  onClick: () => setQrSvg(null),
                },
                t('qr.close'),
              ),
            ),
          );
        } else {
          children.push(
            h(
              'div',
              { key: 'qr-button', className: 'tsa-send' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'tsa-button',
                  disabled: isBusy || qrBusy,
                  onClick: () => void showQr(),
                },
                qrBusy ? t('action.working') : t('qr.button'),
              ),
            ),
          );
        }
      }

      const auth = status.auth ?? { pending: false, url: null, error: null };
      if (ts.loggedIn !== true) {
        if (auth.pending) {
          children.push(
            h(
              'div',
              { key: 'login-pending', className: 'tsa-note' },
              h('p', { className: 'tsa-hint-message' }, t('auth.waiting')),
              auth.url
                ? h(
                    'p',
                    { className: 'tsa-url-line' },
                    h('span', null, t('auth.openPrefix')),
                    h(
                      'a',
                      { href: auth.url, target: '_blank', rel: 'noopener noreferrer', className: 'tsa-code' },
                      auth.url,
                    ),
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'tsa-button',
                  disabled: isBusy,
                  onClick: () => void act('cancel-login'),
                },
                t('action.cancelLogin'),
              ),
            ),
          );
        } else {
          children.push(
            h(
              'div',
              { key: 'login-row', className: 'tsa-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'tsa-button tsa-button-primary',
                  disabled: isBusy,
                  onClick: () => void act('login'),
                },
                busy === 'login' ? t('action.working') : t('action.login'),
              ),
            ),
          );
        }
      }

      children.push(
        h(
          'div',
          { key: 'actions', className: 'tsa-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'tsa-button tsa-button-primary',
              disabled: isBusy || serve.ours,
              onClick: () => void act('enable'),
            },
            busy === 'enable' ? t('action.working') : t('action.enable'),
          ),
          confirmDisable
            ? [
                h(
                  'button',
                  {
                    key: 'confirm',
                    type: 'button',
                    className: 'tsa-button tsa-button-danger',
                    disabled: isBusy,
                    onClick: () => void act('disable'),
                  },
                  busy === 'disable' ? t('action.working') : t('action.disableConfirm'),
                ),
                h(
                  'button',
                  {
                    key: 'cancel',
                    type: 'button',
                    className: 'tsa-button',
                    disabled: isBusy,
                    onClick: () => setConfirmDisable(false),
                  },
                  t('action.cancel'),
                ),
              ]
            : h(
                'button',
                {
                  type: 'button',
                  className: 'tsa-button',
                  disabled: isBusy || !serve.ours,
                  onClick: () => setConfirmDisable(true),
                },
                t('action.disable'),
              ),
          h(
            'button',
            {
              type: 'button',
              className: 'tsa-button',
              disabled: isBusy,
              onClick: () => {
                setBusy('refresh');
                void load().finally(() => {
                  if (mounted.current) setBusy(null);
                });
              },
            },
            busy === 'refresh' ? t('action.working') : t('action.refresh'),
          ),
          ts.loggedIn === true
            ? confirmLogout
              ? [
                  h(
                    'button',
                    {
                      key: 'logout-confirm',
                      type: 'button',
                      className: 'tsa-button tsa-button-danger',
                      disabled: isBusy,
                      onClick: () => void act('logout'),
                    },
                    busy === 'logout' ? t('action.working') : t('action.logoutConfirm'),
                  ),
                  h(
                    'button',
                    {
                      key: 'logout-cancel',
                      type: 'button',
                      className: 'tsa-button',
                      disabled: isBusy,
                      onClick: () => setConfirmLogout(false),
                    },
                    t('action.cancel'),
                  ),
                ]
              : h(
                  'button',
                  {
                    type: 'button',
                    className: 'tsa-button',
                    disabled: isBusy,
                    onClick: () => setConfirmLogout(true),
                  },
                  t('action.logout'),
                )
            : null,
        ),
      );

      if (error) {
        children.push(h('p', { key: 'error', className: 'tsa-error' }, `${t('error.prefix')}${error}`));
      }

      if (notice) {
        children.push(h('p', { key: 'notice', className: 'tsa-note' }, notice));
      }

      const hints = status.hints ?? [];
      if (hints.length > 0) {
        children.push(
          h(
            'div',
            { key: 'hints', className: 'tsa-hints' },
            h('p', { className: 'tsa-section-title' }, t('hints.title')),
            hints.map((hint, index) => {
              const key = `hint-${index}`;
              const commandNode = { current: null };
              return h(
                'div',
                { key, className: 'tsa-hint' },
                h('div', { className: 'tsa-hint-message' }, hint.message),
                hint.command
                  ? h(
                      'div',
                      { className: 'tsa-hint-command' },
                      h('code', { className: 'tsa-code', ref: (node) => { commandNode.current = node; } }, hint.command),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'tsa-button',
                          onClick: () => copy(hint.command, key, commandNode.current),
                        },
                        copiedKey === key ? t('action.copied') : t('action.copy'),
                      ),
                    )
                  : null,
              );
            }),
          ),
        );
      }

      if ((serve.entries ?? []).length > 0) {
        children.push(
          h(
            'div',
            { key: 'entries', className: 'tsa-entries' },
            h('p', { className: 'tsa-section-title' }, t('serve.entries')),
            serve.entries.map((entry, index) =>
              h(
                'code',
                { key: index, className: 'tsa-code' },
                `${entry.authority}${entry.mount} → ${entry.proxy ?? entry.target ?? entry.kind ?? ''}`,
              ),
            ),
          ),
        );
      }

      children.push(h('p', { key: 'note', className: 'tsa-note' }, t('note.token')));
      if (status.checkedAt) {
        children.push(
          h('p', { key: 'checked', className: 'tsa-meta' }, t('checkedAt').replace('{time}', status.checkedAt)),
        );
      }

      return h('div', { className: 'tsa-panel' }, children);
    }

    /* ---------------------------------------------------------------- *
     * Plugin                                                            *
     * ---------------------------------------------------------------- */

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(NS, { zh, en }),
          'dsh-tailscale-access: dictionaries',
        );

        ctx.effect(
          () =>
            ctx.slots.inject('settings.section', () =>
              ctx.slots.register(
                {
                  name: 'settings.section',
                  id: 'tailscale-access',
                  order: 40,
                  locale: NS,
                  label: () => {
                    try {
                      return ctx.locale.bind(NS)('nav.title');
                    } catch {
                      return zh['nav.title'];
                    }
                  },
                  inject: () => ({ api }),
                },
                Panel,
              ),
            ),
          'dsh-tailscale-access: settings panel',
        );
      },
    };
  },
});
