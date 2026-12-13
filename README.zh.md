# dsh-tailscale-access

一个 DeepSeek Harness（`dsh`）插件：通过 Tailscale Serve 把本机 Web GUI 发布到你自己的其他 tailnet 设备（仅 tailnet 内 HTTPS，绝不公网），并在设置页与 agent 工具里管理这一条 Serve 条目。

English | [中文](README.zh.md)

- 状态一目了然：五项状态（daemon / 登录 / Serve / 运行模式 / trusted-host）。首次在另一台设备登录走面板的 Taildrop 发送或二维码，面板从不显示 token 地址。缺项时提示给出确切修复命令（重启命令、启动 daemon、登录）。
- 一键启停：启用即发布回环后端（`serve --bg --yes http://127.0.0.1:<port>`）；关闭只外科移除本插件这一条（`serve --yes --https=443 off`），同 host:port 有其他挂载时拒绝执行。绝不整节点 reset。
- token 不外露：状态/工具输出从不包含带 DSH launch token 的 URL。面板（仅此一处）可把完整登录链接用 Taildrop 发到你的其他设备或显示为二维码，免去手输长 token——链接只短暂存在于一次性的 `0600` 临时文件/二维码图中，用后即删/清除，不以文本出现在响应或日志里；之后靠签名 cookie 免登。
- 同一控制器、两个调用方：设置面板与 `tailscale_access` 工具（`status` / `enable` / `disable`，以及默认面板专属的 `login`/`logout`）共用同一实现。

## 前置（机主手工，一次即可）

**要求**：带 web profile 的 DeepSeek Harness（`dsh`）0.3 线（`engines.dsh: >=0.3.0-0 <0.4.0-0`），Node.js `^24.22.3 || >=26.13.1`（DSH 0.3 自身的运行时基线）。开发与测试基线：`dsh 0.3.0-rc.1`、Tailscale 1.106.4。0.2.2-rc.5 线由 0.2 线的最后一个版本 v0.6.1（`engines.dsh: >=0.2.2-rc.5 <0.3.0-0`）继续服务，0.2 profile 上请安装该 tag（见[兼容性](#兼容性)）。插件仅通过结构化接口访问宿主服务（`subprocess`、`webServer`、`connection`、`tools`、`configEditor`）——未来 DSH 若改动其中任一接口，受影响的界面会降级为说明性提示，而不会导致整个插件加载失败。

支持两种运行时；**`tailscaleMode: 'auto'`（代码默认）优先用系统安装、缺失时自动回退内置守护进程**——机器上不装 Tailscale 也能用。**注意：** 本 bundle 自带的 `cordis.patch.yml` 为新装钉了 `tailscaleMode: 'bundled'`，所以全新安装默认用内置节点；把该行改成 `'system'`/`'auto'` 即可回到跟随系统版。

**系统版 Tailscale**（安装后零配置）：

```sh
sudo systemctl enable --now tailscaled    # daemon 未运行时（Linux 示例）
sudo tailscale set --operator=$USER       # 一次即可，让插件可写 Serve 配置
tailscale up                              # 仅未登录时
```

**内置 tailscaled**（Linux/macOS）：无需安装任何东西。首次使用时插件从 `pkgs.tailscale.com` 下载官方 tarball（当前锁定 `1.106.4`，约 40MB）、按插件源码为该版本钉定的 sha256 校验（自定义 `tailscaleVersion` 则回退到发布的 `.sha256` 文件）后解压到 `$DSH_HOME/tailscale-access/`，以当前用户、userspace-networking 模式运行其守护进程（自带 state/socket）——不需要 root、systemd 或 operator 授权——并通过面板的「登录 Tailscale」按钮完成登录（面板会给出浏览器链接，在浏览器里完成）。注意内置守护进程在 tailnet 里是**独立节点**（自己的设备条目与 DNS 名），与同机系统版并存时会是两个节点。Windows 不适用内置 tarball 模式（面板会提示运行时不可用，请用系统版）。

不再需要特殊启动参数：正常启动 DSH（`dsh --profile web`），在本机打开面板点一次「启用 Serve」。默认 `autoTrustHost: true` 时，这次点击会同时把本机 DNS 名写入 profile 配置的 `trustedHosts`、把公告地址写入 `publicUrl`（经配置编辑器落盘并热重载，且保留你之后传的启动参数的贡献），此后每次默认启动都可远程接入。（偏好显式参数也行，仍然有效；或设 `autoTrustHost: false` 回到仅提示重启命令的行为。）

```sh
dsh --profile web --public-url https://<DNS名>/ --trusted-host <DNS名>   # 可选，等价
```

## 用法

1. 打开「设置 → Tailscale 远程访问」：五行状态显示 daemon / 登录 / Serve / 运行模式 / trusted-host；或按提示逐项修复。
2. 「启用 Serve」发布 GUI；「关闭 Serve」需要二次确认点击，且只移除本插件这一条。「刷新状态」重读状态（仅登录 pending 期间轮询——每次读都会起两个 CLI 子进程）。
3. 在另一台 tailnet 设备打开干净 URL。首次访问需要本机 DSH 启动行打印的 `?token=…` 地址，手动粘贴一次；之后干净 URL 直接保持登录。远程使用前先确认一轮对话和一次工具调用都正常。

agent 可通过 `tailscale_access` 工具做同样的事——但要克制：`status` 每次调用起两个 CLI 子进程，只在用户询问远程访问时调用。设 `allowAgentControl: false` 可让启停只走面板；登录/退出默认面板专属（`allowAgentLoginControl: false`）——登录 URL 是凭据，不进工具结果，除非你显式开启。

**登录/退出登录**：未登录时，面板的「登录 Tailscale」会启动 `tailscale up` 并显示要在浏览器打开的链接（pending 期间页面自动刷新；「取消登录」可中止）。「退出登录」需两段式确认，执行 `tailscale logout` 并中止任何 pending 登录；退出后节点离线，需重新登录（重新登录可能在控制台注册为新设备）。

## 工作原理

| 部分 | 文件 | 职责 |
|---|---|---|
| CLI 运行器与解析器 | `src/host/tailscale.ts` | 经 `ctx.subprocess` 以固定 argv（无 shell）运行命令、`status --json` / `serve status --json` 防御式解析、失败分类、关闭规划器 |
| 控制器 | `src/host/controller.ts` | 状态组装、提示矩阵、启用/关闭流程（含复查）；后端端口按探针 → 配置 → 3080 解析 |
| 通道 | `src/host/routes.ts` | `/tailscale-access/*`，由 DSH 的路由级必需认证（`auth: 'required'`）准入；GET 只读、POST 变更 |
| 工具 | `src/host/tool.ts` | 基于同一控制器的 `tailscale_access` agent 工具 |
| Web | `src/web/client.js` | 设置页：五项状态、带复制按钮的提示、两段式关闭/退出确认、Taildrop + 二维码登录 |

服务获取全程防御式：缺 subprocess、webServer、connection 或 tools 时只降级单个界面（工具/面板会说明原因），不会因单项缺失整包加载失败。

## 界面预览

插件详情页与设置页的效果示意，图中均为示例假信息（`example.tailnet.ts.net`、`my-phone.example.tailnet.ts.net`），不含真实设备、地址或 token：

![插件详情页效果图（示例假信息）](docs/detail-page.svg)
![设置页效果图（示例假信息）](docs/settings-page.svg)

## 安装

从仓库直接安装：

```
插件 → 添加插件 → https://github.com/Jacendev/dsh-tailscale-access
```

或使用插件管理器：

```
plugin_manager install_bundle https://github.com/Jacendev/dsh-tailscale-access
```

插件管理器接受托管仓库 URL（如上）、`github:Jacendev/dsh-tailscale-access` 简写、npm 包名、tarball，以及绝对路径。相对路径与 `~/` 形式会被拒绝；用本地克隆开发时请传绝对路径。

Host 模块以 TypeScript 写在 `src/`，由 `tsc` 编译为 `dist/` 下的纯 JavaScript，且编译产物随仓提交，因此按上方从 URL 安装不需要构建步骤或构建权限。（编译入口的原因：已安装 bundle 位于 profile 的 `node_modules` 下，Node 会拒绝剥离 `.ts` 类型。）

## 兼容性

| 插件版本 | DSH 线（`engines.dsh`） | 准入与登录 |
| --- | --- | --- |
| v0.7.0 及以后（当前分支） | `>=0.3.0-0 <0.4.0-0` | 路由准入由平台负责（`auth: 'required'` → Connection + Token）；浏览器登录链接取自 DSH 的 `webserver/entry-url` 提供方。 |
| v0.6.1（tag） | `>=0.2.2-rc.5 <0.3.0-0` | 0.2 线的最后一个版本；保留插件自带的 Connection 栅栏。 |

插件管理器的 `engines.dsh` 闸门会跳过与当前 DSH 不匹配的整包，因此 0.2 profile 不会加载 0.3 构建（反之亦然）。**不要在 0.2 线给 v0.7.0 授版本豁免**：DSH 0.2 没有路由级认证，本构建会因此跳过面板路由（浏览器面板 bundle 仍会加载，但面板的 Host 路由保持禁用，仅 agent 工具可用），而不是把面板裸奔暴露。在 0.2.2 profile 上请安装 tag 而不是默认分支：

```
插件 → 添加插件 → https://github.com/Jacendev/dsh-tailscale-access#v0.6.1
```

DSH 0.3 把浏览器登录 URL 的铸造移入其 Token Provider，并删除了本插件此前使用的 Connection 方法。因此面板的 Taildrop/二维码辅助改为通过 DSH 提供方贡献的 `webserver/entry-url` 事件取回签名 URL；状态与工具输出仍然从不包含 token 地址。

## 配置

`cordis.patch.yml` 插入一行 Host 配置，其 `config` 接受：

| 字段 | 默认 | 说明 |
|---|---|---|
| `backendPort` | 探针 → 3080 | Serve 转发到的 DSH 监听端口 |
| `tailscalePath` | `'tailscale'` | 系统模式 CLI 可执行名或绝对路径 |
| `tailscaleMode` | `'auto'`（自带补丁钉为 `'bundled'`） | `'auto'` \| `'system'` \| `'bundled'` 运行时选择 |
| `tailscaleVersion` | `'1.106.4'` | 内置 tarball 版本锁定 |
| `bundledDir` | `$DSH_HOME/tailscale-access` | 内置二进制/状态目录 |
| `language` | `'zh'` | Host 侧提示/工具文案语言（`'zh'` \| `'en'`） |
| `allowAgentControl` | `true` | agent 工具是否可启停（面板不受影响） |
| `allowAgentLoginControl` | `false` | agent 工具是否可登录/退出登录；`false` = 仅面板，登录 URL 不进工具结果 |
| `autoTrustHost` | `true` | 启用时把本机 DNS 名落盘到 profile 的 `trustedHosts`/`publicUrl`（热重载、保留启动参数贡献）。`false` = 仅提示手动重启命令 |

非法的 `backendPort` 会被忽略并记录警告，不会让插件加载失败。

## 限制

- 未配置 `--trusted-host` 前，远端设备连面板都是 403；请在本机 GUI 看提示修复。
- 系统模式下插件从不启动系统 daemon、从不使用 sudo/funnel/reset；登录/退出仅在你明确点面板/调用工具时发生，并在浏览器中由你完成。设备准入由你在 Tailscale 控制台维护 ACL。
- 内置模式（Linux/macOS）首次使用需下载约 40MB；其守护进程仅在插件加载期间运行（状态保存在 `bundledDir`，重启后 Serve 自动恢复）。Windows 仅支持系统模式。
- 任一受影响 host:port 下有其他 handler（代理/Text/Redirect）时关闭会被拒绝并列名；ours 跨多个 authority 时会先全查再一起关闭。

## 许可

[MIT](LICENSE) © 2026 Jacendev
