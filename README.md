# dshmobile — Remote Mobile Client for DeepSeek Harness

[中文文档](./README.zh.md) · **[Official website](https://www.deepseek-claudex.cn/dshmobile/)** · [Download Android App](https://www.deepseek-claudex.cn/dshmobile/#download) · [Get an account](https://www.deepseek-claudex.cn/dshmobile/#register)

<p align="center"><img src="docs/images/banner.png" width="760" alt="dshmobile banner"/></p>

**Zero-friction**: install the DSH plugin once, scan a QR code with your phone, and you are connected. No public IP, port forwarding, tunnels, or DSH modifications required.

Use your local DeepSeek Harness (DSH) from your phone: devices → session tree → chat, tool calls, approvals, questions, model switching and files.

> **Official website: <https://www.deepseek-claudex.cn/dshmobile/>** — download the Android client, see screenshots and read the FAQ.

**Current versions**: plugin **1.3.1** · Android App **1.0.13** (Android 8.0+) · DSH **0.4.0-rc.1** supported.

> **Beta accounts**: self-registration is closed. To get an account, open the [“Get an account” section on the website](https://www.deepseek-claudex.cn/dshmobile/#register) and scan the QR code to contact the administrator (mention “DSH Mobile 申请”). Existing accounts can log in directly.

## Features

- **Native Android app**: devices and session tree, streaming chat, tool calls and results, syntax highlighting, model and reasoning-effort switching, permissions, queued messages, approval/question responses, file browsing, images and voice input.
- **Always-available QR panel**: opened from the bottom of the DSH Web sidebar; login, phone authorization and device pairing all work by scanning. Light, dark and system themes.
- **Multiple computers**: see the online state, sessions and subagent trees of every computer under one account.
- **Superagent Harness**: let an Agent delegate work across computers — `agent_run`, `agent_steer`, image and file attachments (`files`, total ≤10 MiB) for `agent_run`, plus `remote_jobs` / `remote_job_output` / `remote_job_kill`. These are native DSH tools and remain subject to the sandbox and approval policy.
- **Phone attachments**: select multiple images and files at once; images become `image` blocks and files become native DSH file blocks, capped at 10 MiB in total per message.
- Automatic reconnection and incremental context sync.

## Quick start

### 1. Computer: install the DSH plugin

Requires **DSH desktop 0.4.0-rc.1**. Plugin 1.3.0 supports DSH 0.4 only — 0.3.x and older are no longer compatible.

1. Open DSH → plugin manager → **「添加插件」** (Add plugin).
2. Paste the package name with an exact version:

   ```
   @zdx8637/dshmobile-bridge@1.3.1
   ```

3. Pick an **install source** (official npm registry or the Mainland-China mirror) and install.
4. **Restart DSH**. A ▶ arrow appears at the bottom of the Web sidebar; click it to open the plugin panel.

> ⚠️ **Upgrading from an old release**: uninstall the old plugin, upgrade DSH to 0.4.0-rc.1, then install plugin 1.3.1.
> ⚠️ **Always pin the exact version.** Plugins do not auto-update: uninstall the old version first, then install the new package name.

### 2. Phone: install the Android app

Open the [download section of the website](https://www.deepseek-claudex.cn/dshmobile/#download) on your phone (or scan the QR code there) and install the APK: **Android 8.0+, about 17 MB, no Google services required**. Android only — iOS is not supported.

### 3. Scan to connect

Log in to the App with the account provided by the administrator, then scan the QR code at the bottom of the DSH sidebar on your computer.

## Architecture & security

```
Android App ──WSS──▶ Cloud Relay ──WSS──▶ Computer Bridge (DSH plugin) ──▶ 127.0.0.1 DSH
```

- The computer only makes **outbound connections**: no local port is exposed, and no public IP or port forwarding is needed. It reconnects automatically after a DSH restart or a network hiccup.
- Sessions, tools and subagents run on your own computer; the phone is a remote client.
- Transport uses HTTPS / WSS. **End-to-end encryption (E2EE) is currently disabled (turned off on 2026-10-18)**: messages are forwarded through the hosted relay, which can see their content. Do not treat this as a confidential channel. The E2EE documents in this repo are historical design notes from before it was disabled.
- The open-source part of this repo is the DSH plugin (MIT); the Android app and cloud relay source are not part of this repository.

## DSH version compatibility

| DSH version | Status |
| :-- | :-- |
| **0.4.0-rc.1** (0.4.0 line, npm `next` tag) | ✅ Supported |
| 0.3.x and older | ❌ No longer compatible (plugin 1.3.0 removed the old API fallbacks) |

## Docs & directories

| Path | Contents |
| :-- | :-- |
| [plugins/README.md](./plugins/README.md) | Full plugin docs, Superagent tools and development notes |
| [landing/](./landing/) | Official website source (`index.html`) and `latest.json` |
| [docs/02-protocol.md](./docs/02-protocol.md) | Relay envelopes, message types and the wire-format contract |
| [docs/ui-v4-panel.md](./docs/ui-v4-panel.md) | v4 panel design |
| [docs/landing-page.md](./docs/landing-page.md) | Website maintenance notes |
| [docs/bridge-singleton.md](./docs/bridge-singleton.md) | Single-instance protection and diagnostics |
| [docs/dsh-session-archive.md](./docs/dsh-session-archive.md) | Session archiving notes |

## License

MIT
