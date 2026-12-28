# PC 面板 v4 落地记录（2026-12-12）

> 设计资产：[panel-v4.html](../../dsh-mobile-ui/panel-v4.html)（可点原型 + 规格表）。
> 本文记录**落地与验收**；v3 的三栏记录见 `ui-v3-panel.md`（历史，已被本版取代）。

## 1. 改了什么

| 项 | v3 | v4 |
|---|---|---|
| 布局 | 横版三栏（登录 / 配对码 / E2EE 码） | **两栏**：左「连接」510 · 右「二维码」336 |
| E2EE | 独立一栏 + 状态行 | **从界面下线**（桥 `e2ee.js`、信封字段、`e2ee-policy.json` 一行未动） |
| 动作 | 一行 5 个按钮，谁出现靠条件 | **分三层、全部常驻、不可用置灰**（见 §3） |
| 外观 | 无 | 浅色 / 深色 / 跟随系统（面板级覆盖，`localStorage`） |
| 令牌 | 自有 `--dsm-*`（近似值） | 与 DSH 0.2.0 设计平台**实测值**对齐 |
| 二维码 | 两张（登录码 + 加密配对码） | **一张常驻**，方向跟 `mode` 翻转 |
| 危险操作确认 | `window.confirm` | 面板内模态（退出登录 / 清除本机凭据各一个） |

## 2. 结构

- **头部 56px**：品牌 26 瓦片 · DSH Mobile · 状态点 + 文案 · **已登录时挂账号** · 帮助 · 关闭
- **主体两栏**：
  - 左「连接」：relay 行（可点「更改」就地编辑）→ 错误条（有错才出现，带「重试」）→ 账号 / 密码 → 设备名 → 自动连接开关 → 说明（未登录且无账号时才带「自动创建」链接）→ 动作行
  - 右「二维码」：标题随 `mode` → 倒计时 → 172px 瓦片（147px 码）→ 6 位码 + 复制 → 说明 → 刷新
- **偏好条**：外观三卡（58 高，选中 = 底 + 选中描边）+ Superagent 开关
- **页脚**：版本 · 通道 ｜ 退出登录 · 清除本机凭据
- **窄窗口（<1000px）**：面板 440，单列（二维码落到表单下方），头部/页脚换行

## 3. 动作与可用性（全部常驻，不可用置灰）

| 动作 | 位置 | 何时可点 | 点下去做什么 |
|---|---|---|---|
| 登录并连接 / 连接 / 重新连接 / 重新登录 | 左栏主按钮 | 始终 | 先落盘表单差异，再 `connect`（标签随状态变；宽度锁 118，不挤邻居） |
| 断开 | 左栏次按钮 | 桥在跑 | `disconnect`：只停桥，凭据全留 |
| 退出登录 | 页脚 | 已登录（连没连都行） | 确认框 → `logout`：删本机令牌 + 停桥 + 清表单，回扫码授权态 |
| 清除本机凭据 | 页脚（红） | 始终 | 确认框 → `clearCredentials`：再删设备身份 = 换一台新机器 |
| 自动创建 | 说明里的链接 | 未登录且没有账号 | 校验账号/密码 → `register` → 自动登录 |
| 刷新二维码 | 卡内 | 始终 | `refreshPairing`：清旧码，宿主下一拍重新出码 |

状态矩阵：

| 状态 | 头部 | 主按钮 | 断开 | 退出登录 |
|---|---|---|---|---|
| 未登录 | 灰点 · 未连接 | 登录并连接 | 灰 | 灰 |
| 已登录 · 已断开 | 灰点 · 已断开 · 账号 | 连接 | 灰 | 可用 |
| 已连接 | 绿点 · 已连接 · 账号 | 重新连接 | 可用 | 可用 |
| 登录失效 | 红点 · 登录失效 | 重新登录 | 灰 | 灰 |

> 「登录失效」只认令牌类错误（`Token expired` / unauthorized / revoked）；密码错显示「登录失败」。

## 4. 扫码是双向的

| 方向 | 谁扫谁 | 码 | 何时出现 |
|---|---|---|---|
| grant | 手机（已登录）扫电脑 | `?mode=grant&code&pid`，宿主每 2s 轮询 | 本机没有会话：首次 / 退出登录 / 令牌失效 |
| pair | 手机（未登录）扫电脑 | `?mode=pair&code` | 本机已登录（含桥已停） |

**标题与说明跟 `mode` 走，不能按登录态写死** —— pair 出码失败会回退 grant 并带错误文案。码 15 分钟有效、一次性核销。

## 5. 主题与「外观」

- 令牌统一走 `--dsm-*`，浅/暗两套挂在 `body` / `body[data-ds-dark-theme]`（DSH 的机制）。
- 面板自己的外观：`.dsm-shell[data-appearance="light|dark"]` 覆盖同一批变量，「跟随系统」不覆盖、直接吃 DSH 主题。
- 选择存 `localStorage["dshmobile-panel-appearance"]`（纯显示偏好，不改宿主协议）。
- 二维码瓦片恒为白底（扫码依赖对比度）。

## 6. 代码落点

- `plugins/src/client.tsx`：样式（`STYLE_ID = "dshmobile-panel-style"`）、图标（`ICONS`）、`bridgeState`、`DshmobileCard`。
- **未动**：rpc/http 双通道、宿主 actions、桥与协议、E2EE 相关代码（只是没有 UI 入口）、侧栏入口按钮（`DshmobileSidebarAction`）。

## 7. 验收

```powershell
cd D:\p\dshmobile-plugin ; node scripts/build.mjs
cd D:\p\pw-check\panel-harness ; node bundle.mjs ; node run-panel-tests.mjs
cd D:\p\pw-check ; node check-client-bundle.mjs
```

- **面板 harness（v4）**：布局 / 七种快照的状态与按钮可用性 / 二维码 jsQR 真解码（grant、pair）/ 过期态 / 密码语义 / 六个交互 / 主题与面板外观 / 窄版 / 遮罩关闭 / 零页面异常 —— 全绿。
- **构建产物校验**：v4 文案、动作名、两栏栅格、`min-width:118px`、`data-appearance`、`WIDE_MIN = 1e3` 都在产物里；v3 痕迹（`dsm-cols` / `dsm-bar` / 加密配对）已清零。
- **真实 GUI**：暗/浅两张截图（`pw-check/panel-harness/shots/v4-live-gui*.png`，仅本地留存），本机当场为「已连接 · demo_user · pair 码 000000 · 通道 rpc」（账号与配对码为脱敏占位）。
- 旧 v3 用例备份为 `run-panel-tests-v3.mjs.bak` / `entry-v3.jsx.bak`。

## 8. 本机部署（desktop profile 是**拷贝**，不是 junction）

```powershell
$dst = "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@zdx8637\dshmobile-bridge\lib"
Copy-Item D:\p\dshmobile-plugin\lib\client.js,D:\p\dshmobile-plugin\lib\client.body.js,D:\p\dshmobile-plugin\lib\index.js $dst -Force
node D:\p\dshmobile-private\ops\hot-reload.mjs      # pluginManager/setBundleEnabled（可先 false 再 true）
```

> `profiles/web` 是指向工作区的 junction，无需复制；桌面版必须复制，否则界面还是旧产物。

## 10. 踩坑：热更新下"旧皮肤"残留（2026-12-12）

- **现象**：HMR 把新 JS 推进了已打开的页面，DOM 是新面板，**皮肤还是 v3** —— 面板被拉成 360、二维码卡/偏好条/页脚全散开，像"没加载 CSS"。
- **根因**：`ensureStyle()` 只按 `id` 判断"已注入"就直接 return；页面里已有旧 bundle 留下的同名 `<style id="dshmobile-panel-style">`，新 CSS 永远写不进去。
- **修复**：每次都对比 `textContent` 与模块内的 `CSS`，不同就覆盖（见 `ensureStyle`）。
- **回归断言**：harness 新增一组 —— 把 `<style>` 内容改成 `.dsm-panel{width:360px}`，触发一次渲染后必须恢复（宽度 920、内容含 `--dsm-bg`）。
- **含义**：改客户端皮肤后，热更新也能自愈；刷新（F5）仍然是最保险的。

## 11. 踩坑：DSH 的 corner-shape 把胶囊/圆点渲染成"方块"（2026-12-12）

- **现象**：开关轨道/滑钮、标题旁的状态点看起来是"圆角方块"，与设计资产（正圆 + 胶囊）不一致。
- **根因**：DSH 的 `corner_shape.css`（@deepseek-ai/dsh-client-ui-theme）——
  `@supports (corner-shape: superellipse(1.5)) { :root{--dsw-corner-shape:superellipse(1.5)} *,:before,:after{ corner-shape: var(--dsw-corner-shape) } }`。
  所有 `border-radius:999px` / `50%` 的元素都被画成**超椭圆**（方一点）。
- **修复**：只对"必须是圆/胶囊"的元素显式回正：
  ```css
  .dsm-switch, .dsm-switch i, .dsm-dot, .dsm-meta i, .dsm-entry__badge { corner-shape: round; }
  ```
  Chrome 里 `round` 的计算值会序列化成 `superellipse(1)`（仍是正圆）；矩形（卡片/按钮/输入框）**继续跟随 DSH 的 superellipse**，和宿主自己的组件一致。
- **回归**：harness 的 `index.html` 复刻了 DSH 这条全局规则，断言开关轨道/滑钮/状态点的 `corner-shape` 是 round 而不是 `superellipse(1.5)`。
- **教训**：`border-radius:999px/50%` 在 DSH 里不等于圆 —— 依赖"圆"的形状必须同时锁 `corner-shape`。

## 12. 未做 / 下一步

- 版本号仍是 **1.1.7**（界面大改，发布前建议 bump 到 1.2.0 并同步 README 版本引用）。
- 未 npm publish / 未提交公开仓（`plugins/src/client.tsx` 已同步，工作树待提交）。
- 宿主侧 `logout` 只删本机 `session.json`，没有调用服务端登出 —— 文案据此写「删掉本机令牌」，未写「已在服务端退出」。
