# @zdx8637/dshmobile-bridge

[English version](./README.md) · [官网](https://www.deepseek-claudex.cn/dshmobile/)

**开箱即用的手机远程桥接**：装一次即用，无需任何网络配置、无需本地补丁，
重启 DSH 后左侧栏即出现常驻二维码面板（跨平台；当前适配 DSH 0.4.0-rc.1）。

- **常驻二维码**（Web 左侧栏底部箭头弹窗）：与登录态无关，永远可扫——
  · 电脑已登录 → 手机（哪怕未登录）扫码直接登录同账号；
  · 电脑未登录 → 手机（已登录）扫码授权，电脑自动登录；
- **bridge 子进程守护**：账号密码模式或手机授权 token 模式（无密码直连，401 自动刷新）；
- 手机端一码三用：微信扫=下载 App、相机扫=跳 App 配对、App 内扫=直接登录/授权。

<p align="center"><img src="https://raw.githubusercontent.com/zdx8637-gitdog/dshmobile/main/docs/images/plugin-panel.jpg" width="480" alt="DSH 插件面板（左侧栏常驻二维码）"/></p>

## 安装

**需要 DSH 桌面版 0.4.0-rc.1（0.4.0 系列）。** 插件 1.3.0 起只支持 DSH 0.4，不再兼容 0.3.x 及更早版本。
当前版本：`@zdx8637/dshmobile-bridge` **1.3.1**。

### 升级或安装

1. 打开 DSH 桌面版 → 插件管理器 → 点 **「添加插件」**；
2. 粘贴带精确版本号的包名：

   ```
   @zdx8637/dshmobile-bridge@1.3.1
   ```

3. 右侧 **「安装源」** 按网络情况选 `npm 官方源` 或 `中国大陆镜像源`，点安装；
4. **重启 DSH**（宿主需要重新加载插件才会生效）；
5. Web 左侧栏底部出现 ▶ 箭头，点开即插件面板。

> ⚠️ **从旧版（插件 1.2.3 / DSH 0.3.x）升级**：先在插件管理器卸载旧插件，再把 DSH 升到 0.4.0-rc.1，装插件 1.3.1。旧版 API 已移除，不提供旧版本兼容。
> ⚠️ **务必带上精确版本号**；插件没有自动更新。升级 = 在插件管理器里先卸载旧版，再安装新版包名。

### 手机 App

扫描面板二维码 → [官网](https://www.deepseek-claudex.cn/dshmobile/) → 下载 Android App（当前 **1.0.12**，Android 8.0+）。

## 面板通道

面板优先走 **官方连接服务 RPC 通道**（`ctx.connection.rpc`，通道名 `/dshmobile`，同源相对路径），
探测不到该服务时自动退回 `127.0.0.1:17653` 的本地 HTTP 兜底。两条通道共用同一份数据与同一批动作：

- 装一次即用，**无需任何本地补丁**；
- Windows / macOS / Linux 通用；
- 桌面版（`dsh-app://app`）与 `dsh web` 都能工作。

## DSH 0.4 适配

插件 1.3.0 只走 DSH 0.4 的接口，不再保留旧 API 回退：

- host 半边通过 `webserver/entry-url` 事件取 launch token（旧的 `connection.authenticatedUrl` 分支已删）；
- 会话历史与附件元数据读取用 `session/events`（已删除的 `session/page` 不再调用）；
- 模型目录只调 `models/catalog`（旧 `session/modelCatalog` 回退已删）；
- `workspace/follow` 消费 DSH 0.4 的 `environments` / `pinnedSessionIds` 及 `replace`、`environment`、`environmentRemoved` 帧，但不改变给 App 的 `workspace.list` 响应形状。

自检脚本：`node scripts/smoke-dsh-v2.mjs`（仿 DSH 0.4 全链路）、`node scripts/test-multi-agent-files.mjs`、
`node scripts/probe-real-dsh.mjs`（对运行中真实 DSH 只读验证）、
`node scripts/archive-session.mjs --list | --newest-idle`（安全清理闲置会话；默认拒绝归档活跃会话）。

## 单实例保护（防"两个桥互相顶替"）

同一台机器上如果同时跑着两个桥（多开了一个 DSH、上次 DSH 被强杀留下的孤儿桥、或新旧插件混跑），
它们共用同一份状态目录 `~/.dsh-mobile` ⇒ **同一个 relay 设备身份** ⇒ 在 relay 侧互相把对方踢下线，
手机端表现为"**登录后刷新不出会话**"。自 0.1.0-beta.23 起有四层防护：

- **桥侧单例锁**：按状态目录散列出一个本机回环端口当锁（进程退出即自动释放）；新实例会请旧实例"让位"，
  让位失败则以退出码 42 退出，绝不并存；
- **宿主接管**：每次启动桥之前先结束本机其它桥进程（更新/重启 DSH 时会顺手清掉旧孤儿，保证新代码在跑）；
- **父进程看门狗**：宿主消失时桥立即退出，不再产生孤儿；
- **桥侧自愈**：若被 relay 按 `4000 duplicate connection` 反复顶替（说明本机还有**老版本**桥），
  主动清理其它桥进程。

面板入口的状态点会显示「另一个桥实例在运行」；此时在面板**保存一次**或重启 DSH 即可重新接管。
诊断用 `~/.dsh-mobile/bridge.lock.json` 与 `bridge.log`（UTF-8）。
**临时第二桥**（做 UI 验证时）请用独立状态目录并加 `--state-dir=<该目录>` 参数，或设
`DSHMOBILE_BRIDGE_SINGLETON=0`。细节见
[docs/bridge-singleton.md](https://github.com/zdx8637-gitdog/dshmobile/blob/main/docs/bridge-singleton.md)。

## relay 说明

插件默认连接 `https://www.deepseek-claudex.cn`（作者自营 relay：账号注册、
设备管理、消息路由均走该服务器）。也可自建：见主仓库
[dshmobile](https://github.com/zdx8637-gitdog/dshmobile) 的 `relay/` 目录与
`dsh-remote/docs/04-operations.md`，然后在面板里把 relay 地址改成你自己的。

## 开发

```sh
npm install
node scripts/build.mjs                  # 产出 lib/index.js + lib/client.js
node scripts/smoke-host.mjs <u> <p>     # 账号密码模式冒烟
node scripts/smoke-grant.mjs <u> <p>    # 手机授权模式冒烟
```

完整三端（手机 App / relay / 协议）见主仓库
[zdx8637-gitdog/dshmobile](https://github.com/zdx8637-gitdog/dshmobile)。

## 手机端多附件（App 1.0.12 / 插件 1.3.1）

- App 一次可多选图片和文件；先走现有 `transfers` 把每个文件落到 workspace，再在 `sessions.run` 的 payload 里带 `attachments:[{name,path}]`。
- 桥端逐个校验并读取文件：图片 → `image` block（DSH 原生视觉）；普通文件 → DSH 0.4 `fileUploads/upload` 取 receiptId → `{type:"file",receiptId}`；所有块和文字合并为**同一条** `session/prompt`。
- 单次全部附件（图片 + 文件）原始字节合计 **≤10 MiB**；App 侧选文件时、桥端执行前各校验一次。`session/not-found` 重建同一 Session 后会重新上传文件以换新 receipt。
- 旧的单附件 `upload.commit` 路径保留兼容；App 1.0.12 起实际发送走新的批处理路径。

## 跨机 Superagent（1.1.0+）

让 Agent 把任务派给账号下**其它电脑**上的 Agent，结果自动回传（仅限同账号）。默认开启。

### 开启 / 关闭

1. relay 启动时带 `REMOTE_RPC=on`（新增 `POST /devices/:id/rpc`；不带时该路由 404，其余不变）。这是服务端统一开关。
2. 本插件**默认开启**：可直接在侧边栏面板点 **Superagent → 关闭/开启**，或编辑 `~/.dsh-mobile/multi-agent.json`：

   ```json
   { "enabled": false }
   ```

   删除该文件即回到默认（开启）。关闭时不注册工具、不建定时器、不发请求。

### 工具

| 工具 | 用途 |
|---|---|
| `computers_list` | 本账号电脑与在线状态 |
| `sessions_list(computer, limit?)` | 某台电脑的会话（含 **cwd**、运行状态） |
| `agent_run(computer, prompt, images?, files?, sessionId?/cwd?, permission?, model?, reasoningEffort?, idemKey?, softTimeoutMs?, depth?, chain?)` | 以 **DSH 后台 job** 形式派活并收集最终回复；用内建 `job_output` 读取 |
| `agent_steer(computer, sessionId, prompt, images?, files?)` | 给远端会话**插队引导**一条 prompt（DSH steer）：远端在下一步收到，不取消当前回合。用于 `agent_run` 之后追加/变更要求；`sessionId` 来自该次调用 |
| `remote_jobs(computer, sessionId)` | 远端会话的后台任务（需目标机为新版桥） |
| `remote_job_output(computer, sessionId, jobId, offset?)` | 读远端任务输出 |
| `remote_job_kill(computer, sessionId, jobId, reason?)` | 终止远端任务 |

### 语义

- `agent_run` 立即返回 `jobId`；远端回合以历史里的 `turn/end` 判定，网络抖动/`409` 不会误判失败；连续约 30 秒不可达才报 `remote-unreachable`。
- 原生集成：这组工具属于 DSH 原生工具系统，任务以 DSH 后台 job 运行（关掉对话也会继续），远端执行同样受沙盒与审批策略约束。
- **软超时**（默认 30 分钟）：任务继续跑，主 Agent 收到提醒后自行决定继续等待或 `job_kill`。
- `idemKey` 幂等：同 key 复用同一任务，避免重复派发。
- `agent_run` 的 `images` / `files`：`images` 给远端会话附上本地图片（最多 5 张；单张 ≤8 MB，合计 ≤9 MB；PNG / JPEG / WebP / GIF），作为原生 image 块；`files` 附上本地普通文件（最多 5 个，**单次调用合计 ≤10 MiB**，并与 `images` 共用 10 MiB 总预算）。文件在目标机通过 DSH 0.4 的 `fileUploads/upload` 进入原生附件库，并入同一条 prompt。`permission` / `model` / `reasoningEffort` 可在派发前设置远端会话。
- `agent_steer` 走 DSH 的 steer 语义（`sessions.steer` → `session/prompt mode:"steer"`）：
  远端 Agent 在下一步看到这条 prompt，当前这一步不会被打断；会话已空闲时会唤醒它。
  `images` 的形状与上限和 `agent_run` 相同（最多 5 张；单张 ≤8 MB，合计 ≤9 MB）；`files` 同样可用（最多 5 个，合计 ≤10 MiB，和 `images` 共用预算）。
- 护栏：链式 `depth` ≤ 3、`chain` 命中目标即拒绝、每会话最多 2 个 `remote-agent` 任务。
- 跨机工具要求两端都运行 DSH 0.4.0-rc.1 + 插件 1.3.0；旧桥不再兼容。

## License

MIT
