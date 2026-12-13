# dsh-tailscale-access

A DeepSeek Harness (`dsh`) bundle that publishes this machine's Web GUI to **your own** tailnet devices via Tailscale Serve — tailnet-only HTTPS, never public — and manages that single Serve entry from a settings page and an agent tool.

English | [中文](README.zh.md)

- **Status at a glance**: five status rows (daemon / login / Serve / runtime / trusted-host). First sign-in on another device goes through the panel's Taildrop send or QR code — the panel never displays a token URL. Hints name the exact fix (restart command, daemon start, login) when something is missing.
- **Enable/disable in one click**: enable publishes the loopback backend (`serve --bg --yes http://127.0.0.1:<port>`); disable surgically removes only this plugin's entry (`serve --yes --https=443 off`) and refuses when other mounts share the host:port. Never a node-wide reset.
- **Token stays out of sight**: status/tool outputs never contain a launch-token URL. The panel (only) can Taildrop the full sign-in link to another of your devices — or show it as a QR code — so you don't have to type the long token: it exists only transiently in a throwaway `0600` temp file / QR image, is deleted/cleared after use, and never appears as text in results or logs. The signed cookie does the rest.
- **Same controller, two callers**: the settings panel and the `tailscale_access` tool (`status` / `enable` / `disable`, plus panel-gated `login`/`logout`) share one implementation.

## Prerequisites (owner-run, once)

**Requirements**: DeepSeek Harness (`dsh`) 0.3 line (`engines.dsh: >=0.3.0-0 <0.4.0-0`) with the web profile, and Node.js `^24.22.3 || >=26.13.1` (DSH 0.3's own runtime baseline). Developed and tested against `dsh 0.3.0-rc.1` and Tailscale 1.106.4. The 0.2.2-rc.5 line is served by the final 0.2-line build, v0.6.1 (`engines.dsh: >=0.2.2-rc.5 <0.3.0-0`); install that tag on a 0.2 profile (see [Compatibility](#compatibility)). The plugin reaches host services (`subprocess`, `webServer`, `connection`, `tools`, `configEditor`) through structural interfaces only — if a future DSH reshapes any of them, the affected surface degrades to explanatory hints instead of failing the load.

Two runtimes are supported; **`tailscaleMode: 'auto'` (the code default) uses the system install when present and falls back to the bundled daemon otherwise** — the machine does not need Tailscale pre-installed. **Note:** this bundle's shipped `cordis.patch.yml` pins `tailscaleMode: 'bundled'` for new installs, so a fresh install runs its own bundled node until you change that line to `'system'`/`'auto'`.

**System Tailscale** (zero setup beyond the install itself):

```sh
sudo systemctl enable --now tailscaled    # if the daemon is down (Linux example)
sudo tailscale set --operator=$USER       # once: lets the plugin write Serve config
tailscale up                              # only if not logged in
```

**Bundled tailscaled** (Linux/macOS): nothing to install. On first use the plugin downloads the official tarball (current pin `1.106.4`, ~40 MB) from `pkgs.tailscale.com`, verifies it against the sha256 pinned in the plugin source for that version (a custom `tailscaleVersion` falls back to the published `.sha256` file), and unpacks it under `$DSH_HOME/tailscale-access/`. It then runs `tailscaled` unprivileged in userspace-networking mode with its own state/socket there — no root, no systemd, no operator grant — and logs in through the panel's **Log in to Tailscale** button (it shows the browser URL; finish login there). Note the bundled daemon is a *separate node* in your tailnet (its own device entry and DNS name) from any system-installed Tailscale on the same machine. On Windows the bundled tarball model does not apply (the panel then reports the runtime as unavailable; use a system install).

No special startup flags are required anymore: start DSH normally (`dsh --profile web`), open the local panel, and click **Enable Serve** once. With the default `autoTrustHost: true`, that click also writes this node's DNS name into the profile's `trustedHosts` (and the advertised URL into `publicUrl`) via the config editor — preserving any `--trusted-host`/`--public-url` you pass later — hot-reloads, and persists, so every later default-flag launch is remote-ready. (Prefer explicit flags? They still work exactly as before; or set `autoTrustHost: false` to return to hint-only behavior.)

```sh
dsh --profile web --public-url https://<DNSName>/ --trusted-host <DNSName>   # optional, equivalent
```

## Use

1. Open **Settings → Tailscale access**. Five status rows show daemon / login / Serve / runtime / trusted-host; or fix anything the hints list.
2. **Enable Serve** publishes the GUI; **Disable Serve** asks for a second confirming click and removes only this plugin's entry. **Refresh** re-reads state (the panel polls only while a login is pending — each read spawns two CLI subprocesses).
3. On another tailnet device, open the clean URL. The first visit needs the `?token=…` URL printed by the local DSH startup line — paste it by hand once; afterwards the clean URL stays signed in. Confirm a chat round-trip and a tool call work before relying on it remotely.

The agent can do the same through the `tailscale_access` tool — sparingly: `status` runs two CLI subprocesses per call, so only when the user asks about remote access. Set `allowAgentControl: false` to make enable/disable panel-only; login/logout are panel-only by default (`allowAgentLoginControl: false`) because the login URL is a credential — it stays out of tool results unless you opt in.

**Login/logout**: when not logged in, the panel's **Log in to Tailscale** starts `tailscale up` and shows the browser URL to open (the page auto-refreshes while pending; **Cancel login** aborts). **Log out** (two-step confirm) runs `tailscale logout` and ends any pending login; afterwards the node is off the tailnet until you log in again — re-login may register as a fresh device in the admin console.

## How it works

| Piece | File | Role |
|---|---|---|
| CLI runner + parsers | `src/host/tailscale.ts` | Fixed argv through `ctx.subprocess` (no shell), defensive `status --json` / `serve status --json` parsers, failure classification, disable planner |
| Controller | `src/host/controller.ts` | Status assembly, hints matrix, enable/disable flows with recheck; backend-port resolution probe → config → 3080 |
| Transport | `src/host/routes.ts` | `/tailscale-access/*` behind DSH's required route authentication (`auth: 'required'`); GET read-only, POST mutations |
| Tool | `src/host/tool.ts` | `tailscale_access` agent tool over the same controller |
| Web | `src/web/client.js` | Settings page: five status rows, hints with copy buttons, two-step disable/logout, Taildrop + QR sign-in |

Service access is defensive throughout: a missing subprocess, web server, connection, or tools service degrades one surface (the tool/panel still explain why) instead of failing the load.

## Screenshots

Mockups of the plugin detail page and the settings page, rendered with example data only (`example.tailnet.ts.net`, `my-phone.example.tailnet.ts.net`) — no real devices, addresses, or tokens:

![Plugin detail page (mockup with example data)](docs/detail-page.en.svg)
![Settings page (mockup with example data)](docs/settings-page.en.svg)

## Install

Install it from the repository:

```
Plugins → Add plugin → https://github.com/Jacendev/dsh-tailscale-access
```

or, with the plugin manager available:

```
plugin_manager install_bundle https://github.com/Jacendev/dsh-tailscale-access
```

The plugin manager takes a hosted repository URL as above, its `github:Jacendev/dsh-tailscale-access` shorthand, an npm spec, a tarball, or an absolute path. A relative path, and a `~/` form, is refused — to develop against a local clone, pass that clone's absolute path.

The Host modules are TypeScript in `src/`, compiled to plain JavaScript in `dist/` by `tsc` — and the compiled output is committed to this repository, so installing from the URL above needs no build step and no build permission. (Compiled entry matters: an installed bundle lives under the profile's `node_modules`, where Node refuses to strip types from `.ts` files.)

## Compatibility

| Plugin build | DSH line (`engines.dsh`) | Admission and sign-in |
| --- | --- | --- |
| v0.7.0 and later (this branch) | `>=0.3.0-0 <0.4.0-0` | Route admission is platform-owned (`auth: 'required'` → Connection + Token); browser sign-in links come from DSH's `webserver/entry-url` providers. |
| v0.6.1 (tag) | `>=0.2.2-rc.5 <0.3.0-0` | Last 0.2-line build; the plugin keeps its own Connection fence. |

The plugin manager's `engines.dsh` gate skips a bundle whose build does not match the running DSH, so a 0.2 profile never loads the 0.3 build and vice versa. **Do not grant a version exemption to run v0.7.0 on the 0.2 line**: DSH 0.2 has no route-level authentication, and this build therefore skips the panel route there (the browser panel bundle still loads, but the panel's Host route stays disabled and only the agent tool remains usable), instead of exposing it unauthenticated. On a 0.2.2 profile install the tag instead of the default branch:

```
Plugins → Add plugin → https://github.com/Jacendev/dsh-tailscale-access#v0.6.1
```

DSH 0.3 moved browser-login URL minting into its Token provider and removed the Connection methods the plugin used before. The panel's Taildrop/QR helpers therefore collect the signed URL through the `webserver/entry-url` event that DSH's providers contribute to; status and tool output still never contain a token URL.

## Configuration

`cordis.patch.yml` inserts one Host row. Its `config` accepts:

| Field | Default | Meaning |
|---|---|---|
| `backendPort` | probe → 3080 | DSH listen port Serve forwards to |
| `tailscalePath` | `'tailscale'` | System-mode CLI executable name or absolute path |
| `tailscaleMode` | `'auto'` (shipped patch pins `'bundled'`) | `'auto'` \| `'system'` \| `'bundled'` runtime selection |
| `tailscaleVersion` | `'1.106.4'` | Bundled tarball version pin |
| `bundledDir` | `$DSH_HOME/tailscale-access` | Bundled binaries/state directory |
| `language` | `'zh'` | Host-side hint/tool copy language (`'zh'` \| `'en'`) |
| `allowAgentControl` | `true` | Whether the agent tool may enable/disable (panel unaffected) |
| `allowAgentLoginControl` | `false` | Whether the agent tool may login/logout; `false` = panel-only and the login URL never enters tool results |
| `autoTrustHost` | `true` | On enable, persist this node's DNS name into the profile's `trustedHosts`/`publicUrl` (hot-reloaded, flag contributions preserved). `false` = hint-only manual restart command |

Invalid `backendPort` values are ignored with a warning, never fatal.

## Limits

- Until `--trusted-host` is configured, remote devices get 403 even for the panel; read hints in the local GUI.
- In system mode the plugin never starts the system daemon and never uses sudo/funnel/reset; login/logout only happen on your explicit panel/tool action and complete in a browser. Device admission is your tailnet ACL, maintained in the Tailscale console.
- Bundled mode (Linux/macOS) downloads ~40 MB on first use; its daemon runs only while the plugin is loaded (state persists under `bundledDir`, Serve resumes on restart). Windows is system-mode only.
- Disable is refused (with the foreign entries named) when any other handler — proxy, Text, or Redirect — shares an affected Serve host:port; if ours spans multiple authorities, all are checked and turned off together.

## License

[MIT](LICENSE) © 2026 Jacendev
