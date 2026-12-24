# @zdx8637/dshmobile-bridge

[中文文档](./README.zh.md) · [Official website](https://www.deepseek-claudex.cn/dshmobile/)

**Zero-friction remote bridge for your phone**: install once, no networking
configuration, no local patches — after restarting dsh, a persistent QR panel appears in the
left sidebar (cross-platform, immune to DSH upgrades).

- **Persistent QR** (arrow popup at the bottom of the web sidebar): always scannable, independent
  of login state —
  · PC logged in → the phone (even logged out) scans to log into the same account;
  · PC logged out → the phone (logged in) scans to grant access and the PC logs in automatically;
- **Bridge daemon**: username/password mode or phone-granted token mode (passwordless, 401
  auto-refresh);
- One QR, three uses: WeChat scan = download the App, camera scan = open the App for pairing,
  in-App scan = direct login / grant.

<p align="center"><img src="https://raw.githubusercontent.com/zdx8637-gitdog/dshmobile/main/docs/images/plugin-panel.jpg" width="480" alt="DSH plugin panel (persistent QR in the left sidebar)"/></p>

## Install

**Pick your path first**: DSH **desktop app 0.2.0 or newer** → §A (GUI, recommended);
legacy `dsh web` (**0.1.7**) → §B (CLI). Both install the same package,
`@zdx8637/dshmobile-bridge` (current version **1.2.3**).

### A. DSH 0.2.0 desktop app — install from the GUI (recommended)

1. Open the DSH desktop app → plugin manager → click **「添加插件」** (Add plugin);
2. Paste the package name **with an exact version** into the input box (its placeholder reads
   「输入插件的包名、GitHub 仓库地址或本地目录路径。」 — a GitHub repository URL or a local directory
   path is accepted there too):

   ```
   @zdx8637/dshmobile-bridge@1.2.3
   ```

3. On the right pick **「安装源」** — `npm 官方源` (official npm registry) or `中国大陆镜像源`
   (Mainland-China mirror) — whichever your network reaches;
4. Click install;
5. **Restart DSH** — the host has to reload the plugin before it takes effect;
6. Open the panel: a ▶ arrow appears at the bottom of the web sidebar — click to open it.

> ⚠️ **Always pin an exact version** (e.g. `@zdx8637/dshmobile-bridge@1.2.3`). The profile directory
> contains a `pnpm-lock.yaml`; when you reinstall by bare package name the lockfile can pin the
> version back to the old one (measured: npm already served 1.0.2, yet a reinstall still left 1.0.0
> installed).

> ⚠️ **Plugins do not auto-update.** The dialog says so outright —
> 「插件安装后，暂不支持自动更新。若需升级，请先卸载再安装新版」. So to upgrade: uninstall in the
> plugin manager first, then repeat the steps above with the new version number.

### B. DSH 0.1.7 (legacy: `dsh web` + CLI) — install from the CLI

```sh
npx -y @deepseek-ai/dsh plugin --profile web add @zdx8637/dshmobile-bridge@latest
# after restarting dsh, a ▶ arrow appears at the bottom of the web sidebar — click to open the panel
```

Prerequisite: `pnpm` (the `dsh plugin` subcommand depends on it; `corepack enable` or
`npm i -g pnpm`).

> Legacy only: npm `latest` for `@deepseek-ai/dsh` points at the 0.1.7 CLI, so this command pulls the
> 0.1.7 `dsh plugin`. **On 0.2.0 or newer use §A (the GUI) instead** — the CLI is not the 0.2.0
> install path.

Phone App: scan the panel QR → download the APK from the landing page (or from the
[releases page](https://github.com/zdx8637-gitdog/dshmobile/releases)).

## Patch-free: official RPC channel first, local HTTP as fallback

DSH 0.1.0-rc.6 does not expose third-party settings namespaces to the browser (upstream marks
this as deferred work). This plugin **does not depend on that channel**: the panel prefers the
**official connection service RPC channel** (`ctx.connection.rpc`, channel `/dshmobile`, a
same-origin relative path with no origin dependency) and automatically falls back to local HTTP at
`127.0.0.1:17653` (status polling + action dispatch, CORS echoes the caller origin) when that
service is unavailable. Both channels share the same payloads and actions, therefore

- install-and-go, **no local patches**;
- Windows/macOS/Linux;
- works in the desktop app (window origin `dsh-app://app`) and in `dsh web`;
- DSH upgrades cannot break it (historical versions ≤ 0.1.0-beta.3 needed the deprecated
  `scripts/expose-settings-namespace.ps1` patch).

## DSH v0.1.5+ adaptation (legacy DSH support removed)

Since v0.1.5 DSH added browser-session auth to the local web service (the URL printed by
`dsh web` carries a process-level launch token → the browser exchanges it for a session Cookie,
and every `/api` request is validated), and upgraded the RPC protocol to Typert endpoints
(`session/list`, `{args}` payloads, `/api/remote.mux` stream multiplexing, `$events`
approval/question waterfalls). The plugin adapts automatically since 0.1.0-beta.17:

- the host half obtains the launch token via `ctx.connection.authenticatedUrl()` and hands it to
  the bridge child process;
- the bridge exchanges the token for a Cookie once (HMAC-signed, valid 30 days), caches it in the
  state directory, re-mints on 401, and attaches it to every `/api` request and WS upgrade;
- session/workspace/command endpoints are mapped to the new protocol; events flow through
  `/api/remote.mux` (`session/follow` + `workspace/follow` + `session/control`); approvals and
  questions flow through `$events` + `$events/result`.

> ⚠️ **Legacy DSH support (≤ v0.1.0-rc.6) was removed in 0.1.0-beta.23**: the former
> dual-protocol auto-detection (dot endpoints, raw payloads, `events.mux`/`events.host`,
> `/api/respond`, no auth) is gone — one protocol path removed: **adapter −283 lines /
> dsh −59 / main −21 / host −8**, plus the whole "simulated legacy DSH" smoke script.
> **DSH ≥ v0.1.5 is now required.** If the bridge cannot reach DSH it logs a clear
> message in `bridge.log`:
> "v2 协议握手失败：请确认 DSH 正在运行（dsh web）；本插件版本已不再支持旧版 DSH（≤0.1.5-rc.6）".

Self-check scripts: `node scripts/smoke-dsh-v2.mjs` (full pipeline against a simulated new DSH),
`node scripts/probe-real-dsh.mjs` (read-only verification against a running real DSH; requires
having logged into the web panel once in this browser to generate the signing secret),
`node scripts/archive-session.mjs --list | --newest-idle` (safely clean idle sessions; refuses to
archive live ones by default), `node scripts/unarchive-session.mjs <id>` and
`node scripts/probe-session-archive.mjs <id>` (DSH has **no** unarchive API: the archive set lives
in the host's memory, so editing the state file only takes effect after a DSH restart — see
[docs/dsh-session-archive.md](https://github.com/zdx8637-gitdog/dshmobile/blob/main/docs/dsh-session-archive.md)).

## Single-instance protection (against two bridges kicking each other)

If two bridges ever run on the same machine (a second DSH instance, an orphaned bridge left behind when
DSH was killed, or a mix of old/new plugin versions) they share the same state directory
`~/.dsh-mobile` ⇒ **the same relay device identity** ⇒ they kick each other off the relay, and the phone
shows "**cannot refresh conversations after login**". Since 0.1.0-beta.23 there are four layers of defence:

- **Bridge-side singleton lock**: a loopback port derived from the state directory acts as the lock
  (released automatically when the process dies); a new instance asks the holder to *yield*, and exits
  with code 42 if the holder refuses — the two never coexist;
- **Host takeover**: before starting the bridge the host terminates any other bridge process on the
  machine (so updating/restarting DSH also cleans up old orphans, and the newest code is the one running);
- **Parent watchdog**: the bridge exits as soon as its host disappears, so orphans are no longer created;
- **Bridge-side self-healing**: if the relay keeps closing this bridge with `4000 duplicate connection`
  (meaning an *older* bridge is still around), it cleans up the other bridge processes.

The panel entry dot then shows "另一个桥实例在运行" (another bridge instance is running); saving once in the
panel (or restarting DSH) takes control back. Diagnostics: `~/.dsh-mobile/bridge.lock.json` and
`bridge.log` (UTF-8). For a **temporary second bridge** (UI verification) use a separate state directory
plus `--state-dir=<that dir>`, or set `DSHMOBILE_BRIDGE_SINGLETON=0`. Details:
[docs/bridge-singleton.md](https://github.com/zdx8637-gitdog/dshmobile/blob/main/docs/bridge-singleton.md).

## relay

The plugin connects to `https://www.deepseek-claudex.cn` by default (author-operated relay:
account registration, device management, message routing). You can also self-host: see the
`relay/` directory and `dsh-remote/docs/04-operations.md` in the main repo, then point the panel
at your own relay URL.

## Development

```sh
npm install
node scripts/build.mjs                  # produces lib/index.js + lib/client.js
node scripts/smoke-host.mjs <u> <p>     # username/password smoke test
node scripts/smoke-grant.mjs <u> <p>    # phone-grant smoke test
```

The complete three-part stack (phone App / relay / protocol) lives in the main repo
[zdx8637-gitdog/dshmobile](https://github.com/zdx8637-gitdog/dshmobile).

## Cross-machine agents (1.1.0+)

Lets an agent delegate tasks to agents on your other computers and get the result back
(same relay account only). **On by default** — disable it from the side panel
(Superagent row → 关闭) or by writing `{"enabled": false}` to
`~/.dsh-mobile/multi-agent.json`.

### Enable / disable

1. Relay: start with `REMOTE_RPC=on` (adds `POST /devices/:id/rpc`; without it the
   route answers 404 and nothing else changes). This is a server-side switch shared
   by every computer.
2. Plugin: on by default. Toggle the **Superagent** row in the side panel, or edit
   `~/.dsh-mobile/multi-agent.json`:

   ```json
   { "enabled": false }
   ```

   Deleting the file returns to the default (enabled).

   The relay URL is resolved **when a tool is called**, so tools register even if the
   relay address is saved after DSH startup (saving or reconnecting the panel also
   retries registration).

### Tools

| Tool | Purpose |
|---|---|
| `computers_list` | Devices of this account with online status |
| `sessions_list(computer, limit?)` | Conversations of one computer (id, title, **cwd**, running) |
| `agent_run(computer, prompt, images?, sessionId?/cwd?, permission?, model?, reasoningEffort?, idemKey?, softTimeoutMs?, depth?, chain?)` | Start a **DSH background job** that dispatches the prompt and collects the final answer; read it with the built-in `job_output` |
| `agent_steer(computer, sessionId, prompt, images?)` | **Steer** the remote conversation: insert an extra prompt at the agent's next step (DSH steer) without cancelling its current turn. Use it to add requirements after `agent_run`; the target `sessionId` comes from that call |
| `remote_jobs(computer, sessionId)` | Background jobs of that conversation (needs the **updated bridge** on that computer) |
| `remote_job_output(computer, sessionId, jobId, offset?)` | Retained output of one remote job |
| `remote_job_kill(computer, sessionId, jobId, reason?)` | Kill one remote job |

### Semantics

- `agent_run` returns a `jobId` immediately. The remote turn is tracked by
  `turn/end` events in the remote history, so transient network failures or
  `409 device is offline` do **not** fail the job; it reports
  `remote-unreachable` only after ~30 s of consecutive history failures.
- **Soft timeout** (default 30 min): the job keeps running and the owning agent
  gets a notice to check in; it may keep waiting or call `job_kill`.
- **Native integration**: the tools belong to DSH's native tool system; tasks run
  as DSH background jobs (they keep running after the conversation closes) and
  remote execution follows the same sandbox and approval policy as local tools.
- `idemKey` makes retries safe: the same key returns the existing job.
- `agent_run` `images`: attach local images to the remote conversation (up to 5; ≤8 MB each; ≤9 MB total; PNG / JPEG / WebP / GIF) as native image blocks. `permission` / `model` / `reasoningEffort` configure the remote session before dispatch. Images only — ordinary file attachments are not supported yet.
- `agent_steer` uses the DSH steer semantics (`sessions.steer` → `session/prompt mode:"steer"`):
  the remote agent sees the prompt at its next step; the current step is not interrupted.
  If the session is already idle the steer wakes it. Images are accepted in the same shape
  and limits as `agent_run` (up to 5; ≤8 MB each, ≤9 MB total).
- Guards: chain `depth` ≤ 3, a target already present in `chain` is refused,
  at most 2 active `remote-agent` jobs per conversation.
- Old bridges (DSH ≤ 0.2.1 era) still work for `computers_list`,
  `sessions_list` and `agent_run`; only the `remote_job_*` tools need the
  updated bridge on the target machine.

## License

MIT
