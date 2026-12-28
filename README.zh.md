# dshmobile — DeepSeek Harness 手机远程客户端

[English](./README.md) · **[官网](https://www.deepseek-claudex.cn/dshmobile/)** · [下载 Android App](https://www.deepseek-claudex.cn/dshmobile/#download) · [获取账号](https://www.deepseek-claudex.cn/dshmobile/#register)

<p align="center"><img src="docs/images/banner.png" width="760" alt="dshmobile banner"/></p>

**开箱即用**：在电脑上装一次 DSH 插件，手机扫码就能连上。不需要公网 IP、端口映射、内网穿透，也不用修改 DSH。

在手机上远程使用本机 DeepSeek Harness（DSH）：设备 → 会话树 → 对话、工具调用、审批、提问应答、模型切换和文件。

> **官网：<https://www.deepseek-claudex.cn/dshmobile/>** — 下载 Android 客户端、查看界面截图和常见问题。

**当前版本**：插件 **1.4.0** · Android App **1.0.12**（Android 8.0+）· 已适配 DSH **0.4.0-rc.1**。

> **内测账号**：官网「获取账号」区的自助注册已关闭。需要账号请到[官网「获取账号」区](https://www.deepseek-claudex.cn/dshmobile/#register)扫码联系管理员（备注「DSH Mobile 申请」），由管理员统一分配；已有账号可直接登录。

## 功能

- **原生 Android App**：设备与会话树、流式对话、工具调用/结果、代码高亮、模型与思考强度切换、权限设置、排队消息、审批/提问应答、文件浏览、图片、语音输入。
- **常驻二维码面板**：DSH Web 左侧栏底部打开；登录 / 手机授权 / 设备配对一码搞定，支持浅色、深色和跟随系统外观。
- **多台电脑**：一个账号查看多台电脑的在线状态、会话和子代理树。
- **Superagent Harness**：Agent 跨电脑派活——`agent_run`、`agent_steer`、`agent_run` 的图片与文件附件（`files`，合计 ≤10 MiB），以及 `remote_jobs` / `remote_job_output` / `remote_job_kill`；全部是 DSH 原生工具，仍受沙盒与审批约束。
- **手机多附件**：一次选择多张图片和多个文件，图片走 `image` block、文件走 DSH 原生 file block；同一条消息合计 ≤10 MiB。
- 断线自动重连；上下文增量同步。

## 三步上手

### 1. 电脑：安装 DSH 插件

要求：**DSH 桌面版 0.4.0-rc.1**。插件 1.4.0 起只支持 DSH 0.4，不再兼容 0.3.x 及更早版本。

1. 打开 DSH → 插件管理器 → 点 **「添加插件」**；
2. 粘贴带精确版本号的包名：

   ```
   @zdx8637/dshmobile-bridge@1.4.0
   ```

3. 右侧 **「安装源」** 选 npm 官方源或中国大陆镜像源，点安装；
4. **重启 DSH**，Web 左侧栏底部出现 ▶ 箭头，点开即是插件面板。

> ⚠️ **从旧版升级**：先卸载旧插件，把 DSH 升到 0.4.0-rc.1，再安装插件 1.4.0。
> ⚠️ **务必带上精确版本号。** 插件没有自动更新：升级时先卸载旧版，再安装新版包名。

### 2. 手机：下载 Android App

用手机打开[官网下载区](https://www.deepseek-claudex.cn/dshmobile/#download)（或扫描官网上的二维码）下载 APK：**Android 8.0+，约 17 MB，无需 Google 服务**。本项目仅支持 Android，不支持 iOS。

### 3. 扫码连接

用管理员分配的账号登录 App → 扫描电脑端 DSH 左侧栏底部的二维码 → 连接成功。

## 架构与安全

```
Android App ──WSS──▶ 云 Relay ──WSS──▶ 电脑 Bridge（DSH 插件） ──▶ 127.0.0.1 DSH
```

- 电脑端只是**主动向外建立连接**，不暴露本地端口，不需要公网 IP 或端口映射；DSH 重启、网络抖动后自动重连。
- 会话、工具和子代理都在你自己的电脑上运行；手机是远程客户端。
- 传输全程使用 HTTPS / WSS。**当前版本未启用端到端加密（E2EE 已于 2026-10-18 停用）**：消息经托管 relay 转发，relay 能看到转发内容，请不要把它当作机密信道。仓库中 E2EE 相关文档是停用前的历史设计。
- 本仓库开源的是 DSH 插件（MIT）；Android App 与云端 relay 的源码不在这个仓库里。

## DSH 版本兼容

| DSH 版本 | 状态 |
| :-- | :-- |
| **0.4.0-rc.1**（0.4.0 系列，`next` 标签） | ✅ 支持 |
| 0.3.x 及更早 | ❌ 不再兼容（插件 1.4.0 已移除旧 API 回退） |

## 文档与目录

| 路径 | 内容 |
| :-- | :-- |
| [plugins/README.zh.md](./plugins/README.zh.md) | 插件完整说明、Superagent 工具与开发指南 |
| [landing/](./landing/) | 官网源码（`index.html`）与 `latest.json` |
| [docs/02-protocol.md](./docs/02-protocol.md) | relay 信封、消息类型与 wire-format 协议 |
| [docs/ui-v4-panel.md](./docs/ui-v4-panel.md) | v4 面板设计 |
| [docs/landing-page.md](./docs/landing-page.md) | 官网维护说明 |
| [docs/bridge-singleton.md](./docs/bridge-singleton.md) | 单实例保护与诊断 |
| [docs/dsh-session-archive.md](./docs/dsh-session-archive.md) | 会话归档说明 |

## License

MIT
