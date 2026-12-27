// @zdx8637/dshmobile-bridge 的 client 半壳
// 更名记录：@liustack/dshmobile-bridge → @zdx8637/dshmobile-bridge（改用自有 scope 以便发布 npm 社区）
// 左侧栏弹窗卡片：桥状态、连接配置（可编辑保存）、扫码配对（二维码 + 6 位码 + 倒计时 + 刷新）。
// 数据面（两条通道，运行时能力探测决定用哪条 —— 不看 DSH 版本号）：
//   ★ 首选：官方连接服务 `ctx.connection.rpc.call("/dshmobile", endpoint, payload)`
//     —— 同源相对路径，由载体（桌面版壳 / Host 的 web 服务）转发并代持鉴权，**不受页面 origin 影响**；
//   ☆ 兜底：1.0.x 起的本地 HTTP（宿主 127.0.0.1:17653 的 GET /state + POST /action）
//     —— 只在探测失败时使用（例如没有该服务的老版 DSH）。
// UI v3（2026-09-20）：入口按钮换成 App 图标 + 状态点；面板改为「状态 / 登录 / 二维码」三块结构；
// 二维码自绘加固（整数模块 + 内建 4 模块静区 + 两码同尺寸 + DPR 感知）。
// UI v3.1（2026-09-29）：面板加「通道」指示 + 失败提示带通道/页面来源；版本号取不到时显示「版本未知」。
// UI v4（2026-12-12）：按「纯设计资产 panel-v4.html」重做面板 ——
//   · 三栏 → 两栏（左连接 / 右常驻二维码），E2EE 栏从界面移除（桥与协议保留）；
//   · 动作分三层：连接层（主按钮 + 断开）/ 账号层（页脚 退出登录）/ 身份层（页脚 清除本机凭据），全部常驻、不可用置灰；
//   · 二维码方向跟 mode 走（grant = 手机授权本机；pair = 让手机登录）；
//   · 令牌全部换成 DSH 0.2.0 实测值；面板自带「外观」三态（浅/深/跟随系统，localStorage）。
import * as React from "react";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
// qrcode-generator 会被构建进本 bundle（非 external）；CJS 库用默认导入 + 兜底
import qrcodeDefault from "qrcode-generator";
const qrcode: any = (qrcodeDefault as any)?.default ?? qrcodeDefault;

/* ============================ 数据通道 ============================
   ★ 首选：官方连接服务（Cordis 服务名 "connection"，包 @deepseek-ai/dsh-client-connection）。
     能力探测（唯一判据，不看版本号）：`typeof ctx.connection?.rpc?.call === "function"`。
     探测通过 ⇒ `rpc.call("/dshmobile", "state" | "action", payload)`，拿到官方信封
       { ok: true, value } | { ok: false, error: { code, message, details } }。
     为什么它是"对的那条路"：它走**同源相对路径**（Web 版是 /dshmobile/...，桌面版是
     dsh-app://app/dshmobile/...，由 main 进程转发给 Host 并代持 cookie），没有 CORS、没有预检、
     不依赖 origin —— 官方桌面版 0.2.0 的窗口 origin 是自定义 scheme `dsh-app://app`，
     旧的跨源 fetch 在那里会被浏览器直接拦掉（面板只看到 `TypeError: Failed to fetch`）。
   ☆ 兜底：本地 HTTP（宿主 127.0.0.1:17653 的 GET /state + POST /action）。
     探测失败、或 rpc 调用在**传输层**失败（通道没注册 ⇒ 404 / 连接层未就绪 / 网络中断）时使用；
     失败后进入静默期（RPC_RETRY_MS），静默期内只走 HTTP，过期后自动再试一次 rpc。
     ⚠ 业务错误（信封 {ok:false}）**不回退**：那说明请求已经到达宿主 handler，回退只会掩盖真实原因。 */
type Channel = "rpc" | "http";

/** 官方 RPC 通道名。⚠ 必须带前导斜杠（官方 assertChannel 正则 `^\/[A-Za-z0-9._~-]+$`）；
 *  "/api" 是官方保留通道，不能用；客户端内部会 slice(1) 变成相对路径。 */
const RPC_CHANNEL = "/dshmobile";
/** 传输层失败后的静默期：这段时间内直接用 HTTP 兜底，过期后自动再探测一次 rpc。 */
const RPC_RETRY_MS = 30_000;

/**
 * 旧兜底通道（本地 HTTP）的基址。
 *
 * ★ 2026-09-29：**不再写死 `127.0.0.1`**，改成跟随当前页面的 hostname。
 *
 * 起因：官方**桌面版 DSH（0.2.0）**里登录直接报 `TypeError: Failed to fetch` ✗ ——
 * 而同一个插件在 `dsh web`（浏览器访问 `http://127.0.0.1:3080`）里一切正常。
 * 两者的差别就是**渲染进程的 origin** ✗：写死 `127.0.0.1` 时，只要宿主页面不是从
 * `127.0.0.1` 打开的（`localhost` / 自定义 scheme / 别的回环地址），请求就会失败，
 * 而且浏览器出于安全**故意不告诉你原因** ✗（只给一句 `Failed to fetch`）。
 *
 * 现在：同源推导；推导不出来时退回 127.0.0.1（行为与旧版一致）。
 * ⚠ 端口仍固定 17653（与宿主 `DSHMOBILE_HTTP_PORT` 默认值一致）；
 *   面板与宿主同机，hostname 只是回环写法的差异。
 * ⚠ 这条只是**兜底**了：首选已经是官方 rpc 通道（不受 origin 影响）。
 */
const PANEL_PORT = 17653;
const PANEL_HTTP = (() => {
  try {
    const h = globalThis.location?.hostname;
    // 只接受回环写法；其他情况（自定义 scheme、file://）一律退回 127.0.0.1
    if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]") {
      return `http://${h}:${PANEL_PORT}`;
    }
  } catch {
    /* 取不到 location（非浏览器环境）→ 退回默认 */
  }
  return `http://127.0.0.1:${PANEL_PORT}`;
})();

/** 诊断用：把"面板当前看到的页面来源"暴露给错误提示（Failed to fetch 时唯一能自证的信息）。 */
function pageOrigin(): string {
  try {
    return globalThis.location?.origin ?? "(取不到 location)";
  } catch {
    return "(取不到 location)";
  }
}

/**
 * 能力探测：官方 connection 服务是否真的提供了 rpc.call（**不看 DSH 版本号**）。
 * @returns 调用器（endpoint, payload）→ Promise<信封>；探测不通过返回 null（调用方转 HTTP 兜底）。
 */
function rpcCaller(ctx: any): ((endpoint: string, payload: any) => Promise<any>) | null {
  let conn: any;
  // ① 声明式注入（本插件 inject 里已声明 connection）；服务缺失/未激活时 cordis 会抛 → 吞掉再试 ②
  try { conn = ctx?.connection; } catch { conn = undefined; }
  // ② 不依赖 inject 的读取（兜底：作用域/时序导致 ① 拿不到时）
  if (!conn) {
    try { conn = ctx?.get?.("connection") ?? ctx?.root?.get?.("connection"); } catch { conn = undefined; }
  }
  const rpc = conn?.rpc;
  if (!rpc || typeof rpc.call !== "function") return null;
  return (endpoint: string, payload: any) => rpc.call.call(rpc, RPC_CHANNEL, endpoint, payload);
}

/** 面板上的通道标签（配合"一眼看出是哪条通道在跑"）。 */
function channelText(ch: Channel | null | undefined): string {
  if (ch === "rpc") return "rpc（官方）";
  if (ch === "http") return "http（本地兜底）";
  return "探测中…";
}

/* 【兜底自检】万一本插件被 cordis 挂起（inject 的服务没到齐 ⇒ apply 根本不会执行），
   面板会**完全不出现**，而"没装上"和"被挂起"从界面上分不出来。
   模块副作用在 bundle 物化时就会跑，所以这里留一个一次性自检：3 秒后若 apply 还没执行，
   就往控制台打一条能自证的线索（F12 可见）。
   ⚠ 这只在异常环境下才会打印（0.1.7-rc.2 与 0.2.0 都提供 connection 服务）。 */
let pluginApplied = false;
try {
  if (typeof setTimeout === "function") {
    setTimeout(() => {
      if (pluginApplied) return;
      console.warn(
        "[dshmobile] 面板未挂载：插件仍在等待注入的服务（slots / connection）。\n" +
        "  说明宿主没有提供 connection 服务（0.1.7-rc.2 与 0.2.0 都提供；更老的版本可能没有）。\n" +
        "  宿主侧的本地 HTTP 兜底仍在运行（127.0.0.1:17653），但它只在面板挂载后才会被使用。",
      );
    }, 3000);
  }
} catch { /* 自检失败不影响任何功能 */ }

/** 客户端插件声明的服务依赖（**服务名**，不是 package.json 里的包名）：
 *  - "slots"：官方槽位服务，面板注册点（必需）；
 *  - "connection"：官方连接服务，提供 rpc.call —— 与官方 in-tree 客户端插件（如
 *    dsh-client-ui-settings-general）同形；服务缺席时 cordis 会挂起本插件（面板不出现）。 */
export const inject = ["slots", "connection"];


/* ============================ 快照类型 ============================ */
interface CardSnapshot {
  status: string;
  /** 当前实际使用的数据通道（rpc = 官方；http = 本地兜底；null/缺省 = 还没探测）。 */
  channel?: Channel | null;
  value: {
    enabled?: boolean;
    relayUrl?: string;
    username?: string;
    password?: string;
    deviceLabel?: string;
    /** 宿主**自己**推导的"本机已登录"（会话在手 或 本次填了密码）。缺省(undefined)=老宿主 → 退回旧判据。 */
    loggedIn?: boolean;
    /** 是否随宿主启动自动连桥（默认 true）。 */
    autoConnect?: boolean;
    /** Superagent（跨机 Agent）开关；缺省视为开启。 */
    multiAgentEnabled?: boolean;
    bridgeStatus?: string;
    mode?: string;
    pairingCode?: string;
    pairingExpiresAt?: string;
    grantPairingId?: string;
    pairError?: string;
    registerError?: string;
    // E2EE 字段保留在快照里（宿主仍下发），v4 面板不再展示
    e2eePubKey?: string;
    e2eePairingSecret?: string;
    e2eeCryptoVersion?: number;
    e2eePairingId?: string;
    e2eePairingExpiresAt?: string;
    e2eeDeviceId?: string;
    e2eeRequire?: boolean;
    e2eePinned?: boolean;
    e2eePeerKeyId?: string;
    bridgeVersion?: string;
  } | null;
  actions: Record<string, (...args: any[]) => Promise<any>>;
}

/** 面板宽度：仅用于「遮罩被祖先裁剪」时的锚定兜底定位。 */
const T = { panelW: 920 } as const;

/* ============================ 二维码 ============================
   规范要求：静区 ≥ 4 模块；模块必须是整数像素（否则暗底上发灰发糊）。
   cell 按真实模块数算 → canvas 像素 = cell×(n+8)×DPR，CSS = cell×(n+8)
   ⇒ 任意 DPR 下都是整数模块、不变形、静区恒为 4 模块。 */
const QR_QUIET = 4;
const QR_TARGET = 147;
const QR_CELL_MIN = 3;
const QR_CELL_MAX = 6;

interface QrPlan { qr: any | null; cell: number; side: number; }

function buildQr(text: string): any | null {
  if (!text) return null;
  try {
    const q = qrcode(0, "M");
    q.addData(text);
    q.make();
    return q;
  } catch {
    return null;
  }
}

function qrPlan(text: string): QrPlan | null {
  const qr = buildQr(text);
  if (!qr) return null;
  const n = qr.getModuleCount();
  const cell = Math.min(QR_CELL_MAX, Math.max(QR_CELL_MIN, Math.floor(QR_TARGET / (n + QR_QUIET * 2))));
  return { qr, cell, side: cell * (n + QR_QUIET * 2) };
}

/** 把码画进 canvas：纯白底 + 纯黑模块 + 内建静区；空数据只清成白色。 */
function paintQr(canvas: HTMLCanvasElement | null, plan: QrPlan | null) {
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const side = plan ? plan.side : QR_TARGET;
  const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
  const px = Math.max(1, Math.round(side * dpr));
  const cell = Math.max(1, Math.round((plan ? plan.cell : QR_CELL_MIN) * dpr));
  if (canvas.width !== px || canvas.height !== px) { canvas.width = px; canvas.height = px; }
  canvas.style.width = side + "px";
  canvas.style.height = side + "px";
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, px, px);
  if (!plan || !plan.qr) return;
  const n = plan.qr.getModuleCount();
  const off = Math.floor((px - n * cell) / 2);
  ctx.fillStyle = "#000000";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (plan.qr.isDark(r, c)) ctx.fillRect(off + c * cell, off + r * cell, cell, cell);
    }
  }
}

/* ============================ 样式（hover/focus 只能靠 CSS） ============================ */
const STYLE_ID = "dshmobile-panel-style";

const CSS = `/* 调色板：与 DSH 0.2.0 设计平台实测值对齐（浅/暗两套）。
   主题来源：body + body[data-ds-dark-theme]（DSH 的切换机制）；
   面板自己的「外观」设置用 .dsm-shell[data-appearance] 覆盖，实现"只改这块面板"。 */
body {
  --dsm-page:#ffffff;
  --dsm-bg:#ffffff; --dsm-raised:#f5f6f7; --dsm-raised2:#ebeef2; --dsm-fill:#f5f6f7;
  --dsm-line1:#0000000a; --dsm-line2:#0000001a; --dsm-line3:#0000001f; --dsm-line4:#00000029;
  --dsm-t1:#0f1115; --dsm-t2:#61666b; --dsm-t3:#81858c; --dsm-t4:#adb2b8;
  --dsm-btn:#0f1115; --dsm-btn-fg:#ffffff; --dsm-btn-h:#43454a;
  --dsm-sel:#adb2b8; --dsm-ok:#22c55e; --dsm-warn:#f59e0b; --dsm-err:#ec1313; --dsm-idle:#d4d4d4;
  --dsm-ring:rgba(15,17,21,.14);
  --dsm-whale-tile:#0f1115; --dsm-whale:#f9fafb;
}
body[data-ds-dark-theme] {
  --dsm-page:#17171a;
  --dsm-bg:#232324; --dsm-raised:#2c2c2e; --dsm-raised2:#353638; --dsm-fill:#ffffff0a;
  --dsm-line1:#ffffff0f; --dsm-line2:#ffffff1f; --dsm-line3:#ffffff29; --dsm-line4:#fff3;
  --dsm-t1:#f9fafb; --dsm-t2:#cfd3d6; --dsm-t3:#adb2b8; --dsm-t4:#81858c;
  --dsm-btn:#f9fafb; --dsm-btn-fg:#0f1115; --dsm-btn-h:#ebeef2;
  --dsm-sel:#adb2b8; --dsm-ok:#22c55e; --dsm-warn:#f59e0b; --dsm-err:#f25a5a; --dsm-idle:#545557;
  --dsm-ring:rgba(173,178,184,.22);
  --dsm-whale-tile:#ffffff; --dsm-whale:#0f1115;
}
/* 面板级「外观」覆盖：只影响这块面板，不碰 DSH 的全局主题 */
.dsm-shell[data-appearance="light"] {
  --dsm-bg:#ffffff; --dsm-raised:#f5f6f7; --dsm-raised2:#ebeef2; --dsm-fill:#f5f6f7;
  --dsm-line1:#0000000a; --dsm-line2:#0000001a; --dsm-line3:#0000001f; --dsm-line4:#00000029;
  --dsm-t1:#0f1115; --dsm-t2:#61666b; --dsm-t3:#81858c; --dsm-t4:#adb2b8;
  --dsm-btn:#0f1115; --dsm-btn-fg:#ffffff; --dsm-btn-h:#43454a;
  --dsm-sel:#adb2b8; --dsm-ok:#22c55e; --dsm-warn:#f59e0b; --dsm-err:#ec1313; --dsm-idle:#d4d4d4;
  --dsm-ring:rgba(15,17,21,.14);
  --dsm-whale-tile:#0f1115; --dsm-whale:#f9fafb;
}
.dsm-shell[data-appearance="dark"] {
  --dsm-bg:#232324; --dsm-raised:#2c2c2e; --dsm-raised2:#353638; --dsm-fill:#ffffff0a;
  --dsm-line1:#ffffff0f; --dsm-line2:#ffffff1f; --dsm-line3:#ffffff29; --dsm-line4:#fff3;
  --dsm-t1:#f9fafb; --dsm-t2:#cfd3d6; --dsm-t3:#adb2b8; --dsm-t4:#81858c;
  --dsm-btn:#f9fafb; --dsm-btn-fg:#0f1115; --dsm-btn-h:#ebeef2;
  --dsm-sel:#adb2b8; --dsm-ok:#22c55e; --dsm-warn:#f59e0b; --dsm-err:#f25a5a; --dsm-idle:#545557;
  --dsm-ring:rgba(173,178,184,.22);
  --dsm-whale-tile:#ffffff; --dsm-whale:#0f1115;
}

body { --dsm-font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif;
  --dsm-mono: "SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", Menlo, monospace; }

/* ---------- 侧栏入口（沿用 v3 结构） ---------- */
.dsm-entry { display:flex; align-items:center; gap:9px; height:36px; padding:0 10px; width:calc(100% - 24px);
  margin:0 12px; border:1px solid transparent; border-radius:10px; background:transparent; color:var(--dsm-t1);
  font-size:13.5px; font-weight:500; cursor:pointer; text-align:left; transition:background .16s, border-color .16s; }
.dsm-entry:hover { background:var(--dsm-fill); }
.dsm-entry:focus-visible { outline:none; border-color:var(--dsm-sel); box-shadow:0 0 0 3px var(--dsm-ring); }
.dsm-entry[data-open="true"] { background:var(--dsm-raised); border-color:var(--dsm-line2); }
.dsm-entry__label { flex:1 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dsm-entry__status { display:flex; align-items:center; gap:5px; font-size:11.5px; font-weight:400; color:var(--dsm-t3); flex:none; }
.dsm-entry__chev { flex:none; transition:transform .2s cubic-bezier(.4,0,.2,1); }
.dsm-entry[data-open="true"] .dsm-entry__chev { transform:rotate(180deg); }
.dsm-entry--rail { width:36px; height:36px; padding:0; margin:0; justify-content:center; position:relative; }
.dsm-entry__badge { position:absolute; right:4px; bottom:4px; width:8px; height:8px; border-radius:50%;
  box-shadow:0 0 0 1.5px var(--dsm-page); }

/* ---------- 遮罩与面板 ---------- */
.dsm-overlay { position:fixed; inset:0; z-index:9999; background:rgba(0,0,0,.45);
  display:flex; align-items:center; justify-content:center; padding:24px; }
.dsm-overlay--anchored { background:transparent; padding:0; display:block; }
.dsm-panel { position:relative; box-sizing:border-box; width:440px; max-width:100%; max-height:100%;
  overflow-y:auto; overscroll-behavior:contain; outline:none; padding:0; background:transparent; border:0;
  border-radius:28px; color:var(--dsm-t1); font-family:var(--dsm-font); font-size:14px; line-height:22px;
  box-shadow:0 32px 80px rgba(0,0,0,.45), 0 2px 10px rgba(0,0,0,.3); }
.dsm-panel--wide { width:920px; }
.dsm-panel--anchored { position:fixed; max-width:none; }
.dsm-shell { display:flex; flex-direction:column; background:var(--dsm-bg); border:.5px solid var(--dsm-line2);
  border-radius:28px; color:var(--dsm-t1); }
.dsm-i { display:block; flex:none; }

/* ---------- 头部 ---------- */
.dsm-head { display:flex; align-items:center; justify-content:space-between; gap:16px; height:56px; box-sizing:border-box;
  padding:0 16px 0 20px; border-bottom:.5px solid var(--dsm-line1); flex:none; }
.dsm-brand { display:flex; align-items:center; gap:10px; min-width:0; }
.dsm-brand__name { font-size:14px; font-weight:500; line-height:22px; white-space:nowrap; }
.dsm-status { display:inline-flex; align-items:center; gap:6px; font-size:12px; line-height:18px;
  color:var(--dsm-t3); white-space:nowrap; }
.dsm-dot { width:6px; height:6px; border-radius:50%; background:var(--dsm-idle); flex:none; }
.dsm-dot--ok { background:var(--dsm-ok); } .dsm-dot--warn { background:var(--dsm-warn); }
.dsm-dot--err { background:var(--dsm-err); }
.dsm-account { font-size:12px; line-height:18px; color:var(--dsm-t4); padding-left:10px;
  border-left:.5px solid var(--dsm-line2); margin-left:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.dsm-head__actions { display:flex; align-items:center; gap:6px; flex:none; }
.dsm-iconbtn { width:30px; height:30px; border:0; border-radius:8px; background:transparent; color:var(--dsm-t2);
  display:grid; place-items:center; cursor:pointer; transition:background .14s, color .14s; }
.dsm-iconbtn:hover { background:var(--dsm-fill); color:var(--dsm-t1); }
.dsm-iconbtn--sm { width:26px; height:26px; border-radius:7px; }

/* ---------- 主体两栏 ---------- */
.dsm-body { display:grid; grid-template-columns:minmax(0,1fr) 336px; gap:24px; padding:22px 24px 24px; }
.dsm-col { min-width:0; }
.dsm-col--form { display:flex; flex-direction:column; gap:14px; }
.dsm-sect { margin:0; font-size:12px; line-height:18px; font-weight:500; color:var(--dsm-t3); }

/* relay 行 */
.dsm-relay { display:flex; align-items:center; gap:7px; min-width:0; color:var(--dsm-t3);
  font-size:12px; line-height:18px; }
.dsm-relay .dsm-i { color:var(--dsm-t4); }
.dsm-relay__url { color:var(--dsm-t2); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dsm-relay .dsm-link { margin-left:auto; }
.dsm-input-inline { height:28px; flex:1 1 auto; }

/* 错误条 */
.dsm-alert { display:flex; gap:9px; align-items:flex-start; padding:10px 12px; border-radius:12px;
  border:.5px solid color-mix(in srgb, var(--dsm-err) 34%, transparent);
  background:color-mix(in srgb, var(--dsm-err) 9%, transparent); }
.dsm-alert .dsm-i { color:var(--dsm-err); margin-top:2px; }
.dsm-alert__body { min-width:0; flex:1 1 auto; }
.dsm-alert__body p { margin:0; font-size:13px; line-height:20px; color:var(--dsm-t1); word-break:break-word; }
.dsm-alert__body small { display:block; font-size:12px; line-height:18px; color:var(--dsm-t3); }
.dsm-alert .dsm-link { align-self:center; }

/* 表单 */
.dsm-fields { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
.dsm-field { display:flex; flex-direction:column; gap:6px; min-width:0; }
.dsm-field > span { font-size:12px; line-height:18px; color:var(--dsm-t3); }
.dsm-input { width:100%; box-sizing:border-box; height:38px; padding:0 12px; border-radius:10px;
  border:.5px solid var(--dsm-line2); background:var(--dsm-fill); color:var(--dsm-t1);
  font-family:inherit; font-size:14px; line-height:22px; outline:none;
  transition:border-color .14s, box-shadow .14s; }
.dsm-input::placeholder { color:var(--dsm-t4); }
.dsm-input:hover { border-color:var(--dsm-line3); }
.dsm-input:focus { border-color:var(--dsm-sel); box-shadow:0 0 0 3px var(--dsm-ring); }

/* 自动连接开关行 */
.dsm-opt { display:flex; align-items:center; justify-content:space-between; gap:12px;
  padding-top:12px; border-top:.5px solid var(--dsm-line1); }
.dsm-opt__text { display:flex; flex-direction:column; gap:1px; min-width:0; }
.dsm-opt__text b { font-weight:400; font-size:13px; line-height:20px; color:var(--dsm-t1); }
.dsm-opt__text span { font-size:11px; line-height:16px; color:var(--dsm-t4); }
/* DSH 的 corner_shape.css 用 * 把 corner-shape 设成 superellipse(1.5)（实测 --dsw-corner-shape）。
   圆点 / 胶囊必须显式回正，否则 6px 状态点、34×20 开关与 16px 滑钮都会渲染成"圆角方块"
   （2026-12-12 用户在真机截图里发现：开关看起来是方的）。矩形（卡片 / 按钮 / 输入框）
   继续保持 DSH 的 superellipse，和宿主自己的组件一致。 */
.dsm-switch, .dsm-switch i, .dsm-dot, .dsm-meta i, .dsm-entry__badge { corner-shape: round; }
.dsm-switch { width:34px; height:20px; border-radius:999px; border:0; background:var(--dsm-line3);
  position:relative; cursor:pointer; flex:none; padding:0; transition:background .16s; }
.dsm-switch i { position:absolute; top:2px; left:2px; width:16px; height:16px; border-radius:50%;
  background:var(--dsm-bg); transition:left .16s, background .16s; }
.dsm-switch[aria-checked="true"] { background:var(--dsm-btn); }
.dsm-switch[aria-checked="true"] i { left:16px; background:var(--dsm-btn-fg); }

.dsm-hint { margin:0; font-size:12px; line-height:18px; color:var(--dsm-t3); }
.dsm-hint--center { text-align:center; max-width:236px; }
.dsm-hint-link { border:0; background:none; padding:0; font:inherit; color:var(--dsm-t1); cursor:pointer;
  text-decoration:underline; text-underline-offset:2px; }
.dsm-hint-link:hover { color:var(--dsm-t2); }

/* 动作行（常驻，不可用置灰） */
.dsm-actions { display:flex; align-items:center; gap:8px; margin-top:auto; padding-top:2px; }
.dsm-btn { height:36px; padding:0 16px; border-radius:10px; cursor:pointer;
  border:.5px solid var(--dsm-line3); background:transparent; color:var(--dsm-t1);
  font-family:inherit; font-size:13px; line-height:20px; font-weight:500;
  display:inline-flex; align-items:center; justify-content:center; gap:6px;
  white-space:nowrap; transition:background .14s, border-color .14s, color .14s; }
.dsm-btn:hover { background:var(--dsm-fill); }
.dsm-btn--primary { min-width:118px; background:var(--dsm-btn); border-color:transparent; color:var(--dsm-btn-fg); }
.dsm-btn--primary:hover { background:var(--dsm-btn-h); }
.dsm-btn--block { width:100%; }
.dsm-btn--danger { background:var(--dsm-err); border-color:transparent; color:#fff; }
.dsm-btn--danger:hover { background:var(--dsm-err); filter:brightness(1.08); }
.dsm-btn:disabled { opacity:.42; cursor:not-allowed; }
.dsm-btn:disabled:hover { background:transparent; }
.dsm-btn--primary:disabled:hover { background:var(--dsm-btn); }
.dsm-link { border:0; background:none; padding:0; font-family:inherit; font-size:12px; line-height:18px;
  color:var(--dsm-t3); cursor:pointer; text-decoration:none; transition:color .14s; }
.dsm-link:hover { color:var(--dsm-t1); }
.dsm-link:disabled { opacity:.4; cursor:not-allowed; }
.dsm-link--danger:hover { color:var(--dsm-err); }

/* ---------- 二维码卡 ---------- */
.dsm-qr-card { background:var(--dsm-raised); border:.5px solid var(--dsm-line1); border-radius:20px;
  padding:16px 18px; display:flex; flex-direction:column; gap:12px; }
.dsm-qr-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.dsm-qr-head b { font-size:13px; line-height:20px; font-weight:500; }
.dsm-ttl { font-family:var(--dsm-mono); font-size:12px; line-height:18px; color:var(--dsm-t3); }
.dsm-qr-wrap { display:flex; flex-direction:column; align-items:center; gap:10px; }
.dsm-qr-tile { position:relative; width:172px; height:172px; border-radius:14px; background:#fff;
  border:.5px solid rgba(0,0,0,.06); display:grid; place-items:center;
  box-shadow:0 1px 2px rgba(0,0,0,.10), 0 6px 20px rgba(0,0,0,.08); }
.dsm-qr-tile canvas { display:block; border-radius:2px; }
.dsm-qr-tile--dead { background:transparent; border:.5px dashed var(--dsm-line3); box-shadow:none; }
.dsm-qr-tile--dead canvas { opacity:.06; filter:blur(2px); }
.dsm-qr-dead { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center;
  justify-content:center; gap:4px; color:var(--dsm-t3); font-size:12px; line-height:18px; }
.dsm-qr-dead b { font-size:13px; line-height:20px; font-weight:500; color:var(--dsm-t2); }
.dsm-code { display:flex; align-items:center; gap:2px; }
.dsm-code b { font-family:var(--dsm-mono); font-size:16px; line-height:24px; font-weight:600; letter-spacing:.16em; }
.dsm-code--dead b { color:var(--dsm-t4); letter-spacing:.3em; }
.dsm-qr-card .dsm-btn { margin-top:2px; }

/* ---------- 偏好条（外观 + Superagent） ---------- */
.dsm-prefs { display:flex; align-items:center; gap:24px; padding:14px 24px; border-top:.5px solid var(--dsm-line1); }
.dsm-prefs__label { font-size:12px; line-height:18px; color:var(--dsm-t3); flex:none; }
.dsm-cubes { display:flex; gap:8px; flex:1 1 auto; max-width:430px; }
.dsm-cube { flex:1 1 0; height:58px; padding:0; border-radius:14px; cursor:pointer;
  border:.5px solid var(--dsm-line4); background:transparent; color:var(--dsm-t1);
  display:flex; flex-direction:column; align-items:center; justify-content:center; gap:3px;
  font-family:inherit; font-size:12.5px; line-height:18px; transition:background .14s, border-color .14s; }
.dsm-cube:hover { background:var(--dsm-raised); }
.dsm-cube[aria-pressed="true"] { background:var(--dsm-raised2); border-color:var(--dsm-sel); }
.dsm-prefs__right { margin-left:auto; display:flex; align-items:center; gap:10px; }

/* ---------- 页脚 ---------- */
.dsm-foot { display:flex; align-items:center; justify-content:space-between; gap:16px;
  padding:10px 24px 12px; border-top:.5px solid var(--dsm-line1); }
.dsm-meta { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:12px; line-height:18px; color:var(--dsm-t3); }
.dsm-meta i { width:2px; height:2px; border-radius:50%; background:var(--dsm-t4); display:block; }
.dsm-mono { font-family:var(--dsm-mono); font-size:11.5px; }
.dsm-foot-actions { display:flex; align-items:center; gap:14px; }

/* ---------- 确认框 ---------- */
.dsm-dialog { position:fixed; inset:0; z-index:10000; display:grid; place-items:center; background:rgba(0,0,0,.45); }
.dsm-dialog__card { width:404px; max-width:calc(100vw - 48px); background:var(--dsm-bg);
  border:.5px solid var(--dsm-line2); border-radius:20px; padding:20px;
  box-shadow:0 32px 80px rgba(0,0,0,.45); }
.dsm-dialog__card h3 { margin:0 0 8px; font-size:15px; line-height:24px; font-weight:500; color:var(--dsm-t1); }
.dsm-dialog__card p { margin:0; font-size:12.5px; line-height:20px; color:var(--dsm-t3); }
.dsm-dialog__actions { display:flex; justify-content:flex-end; gap:8px; margin-top:18px; }

/* ---------- 窄窗口：单列 ---------- */
.dsm-shell--narrow .dsm-head { height:auto; min-height:56px; padding:8px 12px 8px 14px; flex-wrap:wrap; }
.dsm-shell--narrow .dsm-account { display:none; }
.dsm-shell--narrow .dsm-body { grid-template-columns:minmax(0,1fr); gap:18px; padding:18px 16px 20px; }
.dsm-shell--narrow .dsm-prefs { flex-wrap:wrap; gap:12px; padding:12px 16px; }
.dsm-shell--narrow .dsm-cubes { flex:1 1 100%; max-width:none; }
.dsm-shell--narrow .dsm-prefs__right { margin-left:0; }
.dsm-shell--narrow .dsm-foot { padding:10px 16px 12px; flex-wrap:wrap; gap:8px; }`;

function ensureStyle() {
  if (typeof document === "undefined") return;
  const existing = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
  if (!existing) {
    const el = document.createElement("style");
    el.id = STYLE_ID;
    el.textContent = CSS;
    document.head.appendChild(el);
    return;
  }
  // ⚠ 只按 id 判"已注入"是错的：热更新（HMR）或旧 bundle 留下的同名 <style> 会挡住新样式，
  //   实测现象 = DOM 是 v4、皮肤还是 v3（面板被拉成 360、二维码卡没有了）。
  //   每次渲染都对一遍内容，保证"源码换了一份，样式也跟着换"。
  if (existing.textContent !== CSS) existing.textContent = CSS;
}

/* ============================ 图标（取自 DSH 官方图标集） ============================ */
const ICONS: Record<string, string> = {
  close: '<path d="M2.5 2.5L13.5 13.5" stroke="currentColor"></path><path d="M13.5 2.5L2.5 13.5" stroke="currentColor"></path>',
  copy: '<rect x="1.52075" y="4.07373" width="10.3932" height="10.3932" rx="2" stroke="currentColor"></rect><path d="M11.9792 1.53296C13.36 1.53296 14.4792 2.65225 14.4792 4.03296V9.42847C14.4792 10.3756 13.9521 11.1987 13.1755 11.6228V10.3298C13.3652 10.0787 13.4792 9.7674 13.4792 9.42847V4.03296C13.4792 3.20453 12.8077 2.53296 11.9792 2.53296H6.58374C6.27966 2.53301 5.99684 2.6235 5.7605 2.77905H4.42358C4.93086 1.97872 5.83457 1.45961 6.85889 1.45961H11.9792C12.8077 1.45961 13.4792 1.45961 13.4792 1.45961Z" stroke="currentColor" fill="none"></path><path d="M3.52075 1.5H11.9792" stroke="currentColor" opacity="0"></path>',
  refresh: '<path d="M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5C9.9001 1.5 11.5046 2.45587 12.5001 3.5" stroke="currentColor"></path><path d="M13.5 1.5V4.5H10.5" stroke="currentColor"></path>',
  check: '<path d="M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4" stroke="currentColor"></path>',
  warning: '<path d="M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z" stroke="currentColor"></path><path d="M8 4.29199V9.79199" stroke="currentColor"></path><path d="M8 10.708V11.708" stroke="currentColor"></path>',
  link: '<path d="M6.59961 9.40051C6.82779 9.6334 7.10015 9.81842 7.40074 9.94472C7.70132 10.071 8.02409 10.1361 8.35013 10.1361C8.67618 10.1361 8.99894 10.071 9.29953 9.94472C9.60011 9.81842 9.87247 9.6334 10.1007 9.40051L12.9015 6.59967C13.3658 6.13541 13.6266 5.50572 13.6266 4.84915C13.6266 4.19258 13.3658 3.56289 12.9015 3.09863C12.4373 2.63436 11.8076 2.37354 11.151 2.37354C10.4944 2.37354 9.86472 2.63436 9.40046 3.09863L8.40046 4.09863" stroke="currentColor"></path><path d="M9.40039 6.59949C9.17221 6.3666 8.89985 6.18158 8.59926 6.05528C8.29868 5.92902 7.97591 5.86389 7.64987 5.86389C7.32382 5.86389 7.00106 5.92902 6.70047 6.05528C6.39989 6.18158 6.12753 6.3666 5.89935 6.59949L3.09855 9.40033C2.63428 9.86459 2.37347 10.4943 2.37347 11.1509C2.37347 11.8074 2.63428 12.4371 3.09855 12.9014C3.56281 13.3656 4.1925 13.6265 4.84907 13.6265C5.50564 13.6265 6.13533 13.3656 6.59959 12.9014L7.59959 11.9014" stroke="currentColor"></path>',
  sun: '<path d="M8.00007 11.8117C10.1052 11.8117 11.8117 10.1052 11.8117 8.00007C11.8117 5.89499 10.1052 4.18848 8.00007 4.18848C5.89499 4.18848 4.18848 5.89499 4.18848 8.00007C4.18848 10.1052 5.89499 11.8117 8.00007 11.8117Z" stroke="currentColor"></path><path d="M13.3899 8H15.1499" stroke="currentColor"></path><path d="M11.8115 11.8115L13.0556 13.0556" stroke="currentColor"></path><path d="M8 13.3901V15.1501" stroke="currentColor"></path><path d="M4.18868 11.8115L2.94458 13.0556" stroke="currentColor"></path><path d="M2.6101 8H0.850098" stroke="currentColor"></path><path d="M4.18868 4.18856L2.94458 2.94446" stroke="currentColor"></path><path d="M8 2.6101V0.850098" stroke="currentColor"></path><path d="M11.8115 4.18856L13.0556 2.94446" stroke="currentColor"></path>',
  moon: '<path d="M14.1127 8.70663C14.2576 8.60602 14.4627 8.71355 14.4386 8.88834C14.2901 9.96567 13.8731 10.9912 13.2229 11.8692C12.479 12.8735 11.4613 13.6421 10.2917 14.0829C9.1222 14.5236 7.85038 14.6179 6.62865 14.3543C5.40692 14.0907 4.28709 13.4805 3.40332 12.5967C2.51955 11.7129 1.90931 10.5931 1.64572 9.37135C1.38212 8.14962 1.47635 6.87779 1.91711 5.70825C2.35787 4.5387 3.12647 3.52103 4.13083 2.77714C5.13518 2.03325 6.3346 1.60158 7.58055 1.53714C7.73591 1.52946 7.8437 1.68044 7.79953 1.82921C7.34465 3.39972 7.43531 5.08493 8.05493 6.59554C8.67455 8.10616 9.785 9.35163 11.2047 10.1264C11.8366 10.4719 12.5073 10.7122 13.195 10.8426C13.3489 10.8713 13.3822 11.0577 13.2598 11.1535C12.9499 11.3965 12.6228 11.6117 12.2812 11.7975" stroke="currentColor"></path>',
  monitor: '<path d="M13.5 2.5H2.5C1.94772 2.5 1.5 2.94772 1.5 3.5V11.5C1.5 12.0523 1.94772 12.5 2.5 12.5H13.5C14.0523 12.5 14.5 12.0523 14.5 11.5V3.5C14.5 2.94772 14.0523 2.5 13.5 2.5Z" stroke="currentColor"></path><path d="M5 14.5H11" stroke="currentColor"></path>',
};

function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg className="dsm-i" width={size} height={size} viewBox="0 0 16 16" fill="none" strokeWidth={1.3}
      aria-hidden="true" dangerouslySetInnerHTML={{ __html: ICONS[name] ?? "" }} />
  );
}

const WHALE_PATH = "M31.659 6.777L31.898 6.840L32.068 7.018L32.686 8.373L32.962 8.772L33.214 9.023L33.732 9.385L35.766 10.440L36.204 10.748L36.660 11.164L37.128 11.882L37.440 12.794L38.477 11.907L39.447 11.404L40.470 11.117L42.384 10.867L42.943 10.667L43.541 10.266L44.557 9.211L44.856 9.039L45.096 9.039L45.255 9.117L45.496 9.490L45.585 10.088L45.544 11.005L45.343 12.121L44.922 13.317L44.314 14.394L43.504 15.351L42.783 15.963L41.746 16.593L40.431 17.163L38.716 17.691L38.506 17.863L38.451 18.062L38.470 19.298L38.284 20.654L37.923 22.010L37.400 23.393L36.284 23.158L35.486 23.233L35.048 23.387L34.569 23.674L34.038 24.242L30.672 31.459L28.549 35.865L27.831 35.415L26.914 34.702L25.997 33.858L25.349 33.174L23.993 31.459L21.075 27.113L19.678 25.279L18.630 24.123L17.863 23.393L16.786 22.512L15.869 21.872L14.633 21.163L13.317 20.560L11.523 19.974L10.008 19.652L8.174 19.500L6.499 19.608L5.861 19.736L5.268 19.936L5.040 20.136L4.922 20.375L4.872 21.292L4.970 22.608L5.208 24.043L5.488 25.199L5.966 26.675L6.523 28.030L7.244 29.426L7.967 30.582L8.886 31.818L9.766 32.815L10.766 33.783L11.643 34.505L12.799 35.302L13.796 35.857L14.952 36.339L15.869 36.574L16.746 36.631L17.384 36.534L17.863 36.298L18.163 35.925L18.226 35.566L18.159 35.207L17.375 33.772L17.212 33.293L17.157 32.855L17.210 32.416L17.424 32.023L17.783 31.805L18.102 31.778L18.541 31.846L19.219 32.084L20.574 32.766L22.249 33.762L25.040 35.540L26.316 36.257L27.632 36.819L28.509 37.057L28.971 37.121L29.247 36.324L34.609 24.883L34.758 24.641L35.088 24.308L35.407 24.109L35.925 23.953L36.603 23.986L41.826 25.665L42.145 25.827L42.559 26.236L42.843 26.874L42.872 27.352L42.798 27.751L40.623 32.496L40.989 32.636L41.188 32.774L41.521 33.293L41.656 34.011L41.597 34.809L41.400 35.447L41.081 36.085L40.723 36.603L40.271 37.092L39.793 37.457L39.195 37.766L38.636 37.924L37.919 37.997L37.121 39.663L36.722 40.076L36.204 40.358L35.845 40.444L35.327 40.439L31.818 39.417L30.981 40.040L29.984 40.677L29.027 41.194L28.030 41.637L27.033 41.999L25.598 42.399L24.163 42.674L23.166 42.795L20.813 42.879L18.740 42.713L16.627 42.318L14.394 41.638L12.440 40.798L10.486 39.683L8.692 38.369L6.962 36.762L6.061 35.760L5.368 34.888L4.202 33.134L3.262 31.300L2.541 29.346L2.225 28.150L2.030 27.153L1.827 25.080L1.823 23.884L1.909 22.687L2.225 20.734L2.623 19.258L3.187 17.743L3.904 16.268L4.581 15.152L5.574 13.836L6.539 12.796L7.735 11.756L8.892 10.963L10.008 10.359L10.845 10.001L11.922 9.638L12.919 9.400L14.354 9.204L15.750 9.162L17.225 9.278L18.780 9.570L20.574 8.806L21.970 8.321L23.126 8.039L24.203 7.912L25.040 7.924L25.558 8.003L26.037 8.170L26.253 8.413L26.246 8.533L26.156 8.660L25.478 9.081L25.108 9.410L24.863 9.729L24.671 10.128L24.592 10.566L24.631 11.005L24.787 11.443L25.070 11.882L25.558 12.344L27.113 13.504L28.509 14.738L29.466 15.696L31.459 17.899L32.097 18.531L32.775 19.071L33.333 19.430L33.892 19.711L34.051 19.720L34.230 19.498L34.537 18.740L34.866 17.584L34.863 17.225L34.769 17.094L32.974 15.878L32.297 15.290L31.725 14.673L31.287 14.035L31.003 13.477L30.718 12.719L30.527 11.962L30.407 11.005L30.394 10.167L30.564 8.772L30.799 7.935L31.092 7.257L31.380 6.878L31.644 6.778ZM42.783 19.969L43.222 19.965L43.780 20.051L44.498 20.251L45.056 20.482L45.654 20.809L46.212 21.201L47.056 22.010L47.419 22.488L47.816 23.166L48.098 23.844L48.286 24.482L48.410 25.279L48.414 25.797L48.296 26.077L48.006 26.248L47.648 26.216L47.386 25.957L47.173 24.721L46.970 24.092L46.614 23.365L46.095 22.648L45.455 22.039L44.657 21.523L43.979 21.238L42.743 20.981L42.584 20.894L42.413 20.654L42.409 20.335L42.544 20.110L42.761 19.976ZM26.515 20.288L26.954 20.277L27.472 20.362L28.349 20.727L28.907 21.122L29.346 21.526L30.154 22.488L30.554 23.126L30.905 23.844L31.112 24.442L31.263 25.239L31.232 25.638L31.100 25.867L30.861 26.045L30.463 26.171L29.785 26.171L29.226 26.001L28.668 25.646L28.263 25.199L28.061 24.801L27.945 24.322L28.014 23.206L27.971 22.807L27.839 22.488L27.592 22.165L27.313 21.952L26.954 21.795L25.877 21.664L25.678 21.557L25.506 21.372L25.464 21.013L25.638 20.705L25.997 20.442L26.479 20.295ZM42.424 21.959L42.743 21.952L43.182 22.031L44.019 22.319L44.737 22.754L45.422 23.405L45.698 23.764L45.984 24.282L46.295 25.199L46.391 26.077L46.294 26.316L46.132 26.446L45.933 26.490L45.774 26.457L45.552 26.276L45.380 25.399L45.191 24.841L44.829 24.203L44.454 23.764L44.059 23.433L43.501 23.110L42.943 22.914L42.384 22.819L42.185 22.678L42.093 22.488L42.096 22.289L42.185 22.112L42.401 21.970ZM26.236 22.636L26.595 22.665L26.794 22.805L26.895 22.967L26.925 23.365L26.794 23.603L26.635 23.727L26.396 23.788L26.116 23.734L25.948 23.604L25.824 23.405L25.790 23.166L25.864 22.927L25.997 22.759L26.209 22.648ZM42.225 23.761L42.663 23.785L43.222 24.000L43.740 24.349L44.059 24.690L44.399 25.279L44.552 25.797L44.561 26.196L44.418 26.410L44.179 26.488L43.939 26.411L43.784 26.196L43.600 25.518L43.301 25.088L42.823 24.714L42.186 24.522L42.026 24.395L41.942 24.163L41.968 24.003L42.080 23.844L42.220 23.764ZM35.925 24.958L36.404 24.946L41.348 26.546L41.642 26.794L41.760 27.033L41.791 27.273L41.678 27.671L39.220 33.014L39.197 33.134L39.593 33.158L39.640 33.174L39.609 33.214L39.155 33.421L38.716 33.544L37.281 33.722L36.284 33.961L35.526 34.369L35.242 34.649L35.073 34.928L34.959 35.287L34.956 35.646L35.043 36.005L35.202 36.324L35.553 36.762L35.925 37.097L36.898 37.679L36.340 38.955L36.030 39.234L35.726 39.324L35.367 39.279L30.423 37.811L30.091 37.560L29.972 37.161L30.048 36.842L30.764 35.287L35.395 25.399L35.621 25.120L35.921 24.960ZM36.404 25.627L36.643 25.632L36.922 25.751L37.101 25.957L37.172 26.156L37.179 26.396L37.083 26.675L36.922 26.852L36.683 26.965L36.364 26.976L36.164 26.896L35.959 26.715L35.844 26.435L35.844 26.196L35.952 25.917L36.124 25.745L36.366 25.638ZM38.078 26.188L38.261 26.236L38.364 26.396L38.318 26.595L38.198 26.687L37.998 26.685L37.851 26.515L37.885 26.316L38.047 26.196ZM37.520 26.983L37.839 26.980L38.038 27.061L38.265 27.273L38.359 27.472L38.373 27.751L38.292 27.990L38.118 28.194L37.879 28.317L37.600 28.340L37.400 28.276L37.183 28.110L37.041 27.871L37.007 27.592L37.073 27.352L37.264 27.113L37.487 26.994ZM35.766 27.263L36.005 27.274L36.244 27.378L36.421 27.552L36.528 27.791L36.536 28.070L36.448 28.309L36.284 28.490L36.045 28.613L35.766 28.634L35.526 28.556L35.326 28.389L35.203 28.150L35.193 27.831L35.279 27.592L35.486 27.382L35.726 27.273ZM37.201 28.588L37.383 28.589L37.523 28.708L37.558 28.907L37.440 29.083L37.241 29.131L37.038 28.987L37.029 28.748L37.200 28.589Z";
function WhaleTile({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 50 50" fill="none" aria-hidden="true" style={{ display: "block", flex: "none" }}>
      <rect width="50" height="50" rx="11" fill="var(--dsm-whale-tile)" />
      <path d={WHALE_PATH} fill="var(--dsm-whale)" />
    </svg>
  );
}

function Chevron({ open }: { open: boolean }) {
  void open;
  return (
    <svg className="dsm-entry__chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
      <path d="M6 15l6-6 6 6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/* ============================ 状态映射 ============================ */
type DotKind = "ok" | "warn" | "off" | "err";

function bridgeState(snap: CardSnapshot | null): { kind: DotKind; text: string } {
  const v: any = snap?.value ?? {};
  const err = String(v.pairError ?? "") + " " + String(v.registerError ?? "");
  const logged = v.loggedIn === true || (v.loggedIn === undefined && Boolean(v.username));
  // 「登录失效」只认令牌类错误（Token expired / unauthorized / revoked）；密码错走「登录失败」
  if (/token\s*expired|unauthori|revoked|令牌|已过期/i.test(err)) return { kind: "err", text: "登录失效" };
  if (err.trim()) return { kind: "err", text: "登录失败" };
  if (snap?.status !== "ok") {
    return /connecting/.test(String(snap?.status ?? "")) ? { kind: "warn", text: "连接中…" } : { kind: "off", text: "未连接" };
  }
  if (v.loggedIn === false && !v.username) {
    if (v.bridgeStatus === "running") return { kind: "warn", text: "桥运行中" };
    return { kind: "off", text: "未连接" };
  }
  if (/另一个桥实例|已让位/.test(String(v.bridgeStatus ?? ""))) return { kind: "warn", text: "另一个桥实例在运行" };
  if (v.bridgeStatus === "running" && v.username) return { kind: "ok", text: "已连接" };
  if (logged && v.username) return { kind: "off", text: "已断开" };
  if (v.username) return { kind: "warn", text: "连接中…" };
  return { kind: "off", text: "未连接" };
}

function StatusDot({ kind, badge = false }: { kind: DotKind; badge?: boolean }) {
  return <span className={"dsm-dot dsm-dot--" + kind + (badge ? " dsm-entry__badge" : "")} />;
}

/* ============================ 面板（v4） ============================ */
const APPEARANCE_KEY = "dshmobile-panel-appearance";
type Appearance = "system" | "light" | "dark";

function readAppearance(): Appearance {
  try {
    const s = localStorage.getItem(APPEARANCE_KEY);
    if (s === "light" || s === "dark" || s === "system") return s;
  } catch { /* 忽略 */ }
  return "system";
}

function DshmobileCard(props: any) {
  const wide = props.layout === "wide";
  const snap: CardSnapshot | null = props.useDshmobileCard((s: CardSnapshot) => s);
  const value: any = snap?.value ?? {};
  const actions: Record<string, any> = snap?.actions ?? {};

  const [form, setForm] = React.useState<Record<string, string> | null>(null);
  const [left, setLeft] = React.useState(-1);
  const [localError, setLocalError] = React.useState("");
  const [copied, setCopied] = React.useState(false);
  const [appearance, setAppearance] = React.useState<Appearance>(readAppearance);
  const [dialog, setDialog] = React.useState<null | "logout" | "clear">(null);
  const [editingRelay, setEditingRelay] = React.useState(false);
  const [connectAsked, setConnectAsked] = React.useState(false);
  const qrRef = React.useRef<HTMLCanvasElement | null>(null);
  ensureStyle();

  // 表单与宿主值同步（仅初始化一次，避免覆盖用户输入）。密码**不回填明文**。
  React.useEffect(() => {
    if (value && form === null) {
      setForm({
        relayUrl: value.relayUrl ?? "",
        username: value.username ?? "",
        password: "",
        deviceLabel: value.deviceLabel ?? "",
      });
    }
  }, [value, form]);

  const relay = String((form?.relayUrl || value.relayUrl || "")).trim().replace(/\/$/, "");
  const code = String(value.pairingCode || "");
  const mode = value.mode === "grant" ? "grant" : "pair";

  // 常驻二维码：方向由宿主决定（grant = 手机授权本机；pair = 让手机登录）
  const url = code
    ? mode === "grant"
      ? relay + "/dshmobile/?mode=grant&code=" + encodeURIComponent(code) + "&pid=" + encodeURIComponent(value.grantPairingId ?? "")
      : relay + "/dshmobile/?mode=pair&code=" + encodeURIComponent(code)
    : "";

  React.useEffect(() => {
    paintQr(qrRef.current, qrPlan(url));
  }, [url, wide]);

  React.useEffect(() => {
    if (!value.pairingExpiresAt) { setLeft(-1); return; }
    const tick = () => setLeft(Math.max(0, Math.round((new Date(value.pairingExpiresAt as string).getTime() - Date.now()) / 1000)));
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [value.pairingExpiresAt]);

  React.useEffect(() => {
    try { localStorage.setItem(APPEARANCE_KEY, appearance); } catch { /* 忽略 */ }
  }, [appearance]);

  React.useEffect(() => {
    if (!dialog) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setDialog(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialog]);

  // 编辑时以「已保存值 + 草稿」兜底
  const edit = (k: string, v: string) =>
    setForm((f) => ({
      relayUrl: (value as any)?.relayUrl ?? "",
      username: (value as any)?.username ?? "",
      password: "",
      deviceLabel: (value as any)?.deviceLabel ?? "",
      ...(f ?? {}),
      [k]: v,
    }));

  const save = async () => {
    if (!form) return;
    const patch: Record<string, unknown> = {};
    for (const k of ["relayUrl", "username", "password", "deviceLabel"]) {
      const cur = (value as any)?.[k] ?? "";
      const next = form[k] ?? "";
      if (k === "password" && next === "") continue; // 留空 = 不修改
      if (next !== cur) patch[k] = next.trim();
    }
    if (Object.keys(patch).length > 0) {
      try { await actions.save(patch); } catch (e) { setLocalError(String(e)); }
    }
  };

  const connect = async () => {
    await save();
    setLocalError("");
    setConnectAsked(true);
    try { await actions.connect(); } catch (e) { setLocalError(String(e)); }
  };
  const disconnect = async () => {
    setLocalError("");
    setConnectAsked(false);
    try { await actions.disconnect(); } catch (e) { setLocalError(String(e)); }
  };
  const refresh = async () => {
    setLocalError("");
    try { await actions.refreshPairing(); } catch (e) { setLocalError(String(e)); }
  };
  const register = async () => {
    const u = String(form?.username ?? value.username ?? "").trim();
    const p = String(form?.password ?? "");
    if (u.length < 3) { setLocalError("账号至少 3 个字符（字母 / 数字 / 下划线 / 横线）"); return; }
    if (p.length < 6) { setLocalError("密码至少 6 位"); return; }
    setLocalError("");
    await save();
    try { await actions.register({ username: u, password: p }); } catch (e) { setLocalError(String(e)); }
  };
  const setAuto = async (on: boolean) => {
    setLocalError("");
    try { await actions.save({ autoConnect: on }); } catch (e) { setLocalError(String(e)); }
  };
  const setMulti = async (on: boolean) => {
    setLocalError("");
    try { await actions.setMultiAgent(on); } catch (e) { setLocalError(String(e)); }
  };
  const confirmDialog = async () => {
    const kind = dialog;
    setDialog(null);
    if (!kind) return;
    setLocalError("");
    try {
      if (kind === "logout") { await actions.logout(); setConnectAsked(false); }
      else { await actions.clearCredentials(); setConnectAsked(false); }
    } catch (e) { setLocalError(String(e)); }
  };
  const copyCode = () => {
    if (!code) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
    try { void navigator.clipboard?.writeText(code); } catch { /* 忽略 */ }
  };

  const st = bridgeState(snap);
  const logged = value.loggedIn === true || (value.loggedIn === undefined && Boolean(value.username));
  const running = value.bridgeStatus === "running";
  const autoOn = value.autoConnect !== false;
  const multiOn = value.multiAgentEnabled !== false;
  const errText = String(localError || value.registerError || value.pairError || "").trim();
  const errLines = errText ? errText.split("\n") : [];
  const canDisconnect = (running || connectAsked) && st.kind !== "err";
  const canLogout = logged;
  const hasTtl = Boolean(value.pairingExpiresAt);
  const dead = hasTtl && left === 0;
  const ttlText = !hasTtl ? "未生成" : (left > 0 ? "剩余 " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") : "已过期");
  const spacedCode = code ? (code.length === 6 ? code.slice(0, 3) + " " + code.slice(3) : code) : "------";
  const primaryLabel = st.kind === "err" ? "重新登录" : !logged ? "登录并连接" : running ? "重新连接" : "连接";
  const qrTitle = mode === "grant" ? "手机扫码授权" : "手机扫码登录";
  const qrHint = mode === "grant"
    ? "手机（已登录同一账号）扫码，即可授权这台电脑登录。"
    : "手机扫这个码，直接登录同一账号（新手机或重装后最省事）。";

  return (
    <div className={"dsm-shell" + (wide ? "" : " dsm-shell--narrow")} data-appearance={appearance}>
      {/* ------------------------------ 头部 ------------------------------ */}
      <div className="dsm-head">
        <div className="dsm-brand">
          <WhaleTile size={26} />
          <span className="dsm-brand__name">DSH Mobile</span>
          <span className="dsm-status"><StatusDot kind={st.kind} />{st.text}</span>
          {logged && value.username ? <span className="dsm-account">{value.username}</span> : null}
        </div>
        <div className="dsm-head__actions">
          <a className="dsm-link" href="https://github.com/zdx8637-gitdog/dshmobile#readme" target="_blank" rel="noreferrer">帮助</a>
          {props.onClose ? (
            <button type="button" className="dsm-iconbtn" onClick={props.onClose} title="关闭" aria-label="关闭"><Icon name="close" /></button>
          ) : null}
        </div>
      </div>

      {/* ------------------------------ 主体 ------------------------------ */}
      <div className="dsm-body">
        <div className="dsm-col dsm-col--form">
          <p className="dsm-sect">连接</p>

          <div className="dsm-relay">
            <Icon name="link" />
            {editingRelay ? (
              <input
                className="dsm-input dsm-input-inline"
                autoFocus
                value={form?.relayUrl ?? ""}
                placeholder="https://www.deepseek-claudex.cn"
                onChange={(e) => edit("relayUrl", e.target.value)}
                onBlur={() => setEditingRelay(false)}
                onKeyDown={(e) => { if (e.key === "Enter") setEditingRelay(false); }}
              />
            ) : (
              <>
                <span className="dsm-relay__url">{relay || "未设置 relay 地址"}</span>
                <button type="button" className="dsm-link" onClick={() => setEditingRelay(true)}>更改</button>
              </>
            )}
          </div>

          {errText ? (
            <div className="dsm-alert">
              <Icon name="warning" />
              <div className="dsm-alert__body">
                <p>{errLines[0]}</p>
                {errLines.length > 1 ? <small>{errLines.slice(1).join("  ·  ")}</small> : null}
              </div>
              <button type="button" className="dsm-link" onClick={connect}>重试</button>
            </div>
          ) : null}

          <div className="dsm-fields">
            <label className="dsm-field">
              <span>账号</span>
              <input className="dsm-input" value={form?.username ?? ""} placeholder="至少 3 位"
                onChange={(e) => edit("username", e.target.value)} autoComplete="off" />
            </label>
            <label className="dsm-field">
              <span>密码</span>
              <input className="dsm-input" type="password" value={form?.password ?? ""}
                placeholder={logged ? "留空表示不修改" : "至少 6 位"}
                onChange={(e) => edit("password", e.target.value)} autoComplete="off" />
            </label>
          </div>

          <label className="dsm-field">
            <span>设备名</span>
            <input className="dsm-input" value={form?.deviceLabel ?? ""} placeholder="手机端显示的名称"
              onChange={(e) => edit("deviceLabel", e.target.value)} autoComplete="off" />
          </label>

          <div className="dsm-opt">
            <div className="dsm-opt__text">
              <b>自动连接</b>
              <span>DSH 启动或重启后自动登录并连桥</span>
            </div>
            <button type="button" role="switch" aria-checked={autoOn} aria-label="自动连接"
              className="dsm-switch" onClick={() => { void setAuto(!autoOn); }}><i /></button>
          </div>

          <p className="dsm-hint">
            {logged
              ? (autoOn ? "改动保存后立即生效，不影响手机上已登录的状态。" : "自动连接已关闭：账号只做预填，点「连接」才会启动桥。")
              : value.username
                ? "登录已失效：重新输入密码，或用手机扫码重新授权。"
                : (
                  <>
                    账号 ≥3 位、密码 ≥6 位。没有账号？
                    <button type="button" className="dsm-hint-link" onClick={() => { void register(); }}>自动创建</button>
                  </>
                )}
          </p>

          <div className="dsm-actions">
            <button type="button" className="dsm-btn dsm-btn--primary" onClick={() => { void connect(); }}>{primaryLabel}</button>
            <button type="button" className="dsm-btn" disabled={!canDisconnect}
              title={canDisconnect ? "只停桥，登录凭据保留，随时可再连" : "未连接，无需断开"}
              onClick={() => { void disconnect(); }}>断开</button>
          </div>
        </div>

        {/* ------------------------------ 二维码 ------------------------------ */}
        <div className="dsm-col dsm-col--qr">
          <div className="dsm-qr-card">
            <div className="dsm-qr-head">
              <b>{qrTitle}</b>
              <span className="dsm-ttl">{ttlText}</span>
            </div>
            <div className="dsm-qr-wrap">
              <div className={"dsm-qr-tile" + (dead ? " dsm-qr-tile--dead" : "")}>
                <canvas ref={qrRef} />
                {dead ? (
                  <div className="dsm-qr-dead"><b>二维码已过期</b><span>重新获取一张</span></div>
                ) : null}
              </div>
              <div className={"dsm-code" + (dead ? " dsm-code--dead" : "")}>
                <b>{dead ? "— — —" : spacedCode}</b>
                {!dead && code ? (
                  <button type="button" className="dsm-iconbtn dsm-iconbtn--sm" onClick={copyCode}
                    title="复制二维码内容" aria-label="复制二维码内容">
                    <Icon name={copied ? "check" : "copy"} />
                  </button>
                ) : null}
              </div>
              <p className="dsm-hint dsm-hint--center">{qrHint}</p>
            </div>
            <button type="button" className="dsm-btn dsm-btn--block" onClick={() => { void refresh(); }}>
              <Icon name="refresh" size={14} />{dead ? "重新获取二维码" : "刷新二维码"}
            </button>
          </div>
        </div>
      </div>

      {/* ------------------------------ 偏好条 ------------------------------ */}
      <div className="dsm-prefs">
        <span className="dsm-prefs__label">外观</span>
        <div className="dsm-cubes" role="group" aria-label="外观">
          {(["light", "dark", "system"] as const).map((k) => (
            <button key={k} type="button" className="dsm-cube" aria-pressed={appearance === k}
              onClick={() => setAppearance(k)}>
              <Icon name={k === "light" ? "sun" : k === "dark" ? "moon" : "monitor"} />
              {k === "light" ? "浅色" : k === "dark" ? "深色" : "跟随系统"}
            </button>
          ))}
        </div>
        <div className="dsm-prefs__right">
          <span className="dsm-prefs__label">Superagent</span>
          <button type="button" role="switch" aria-checked={multiOn} className="dsm-switch"
            aria-label="Superagent" title="跨机 Agent：一个对话指挥账号下多台电脑上的 Agent"
            onClick={() => { void setMulti(!multiOn); }}><i /></button>
        </div>
      </div>

      {/* ------------------------------ 页脚 ------------------------------ */}
      <div className="dsm-foot">
        <span className="dsm-meta">
          <span className="dsm-mono">{value.bridgeVersion ? "v" + value.bridgeVersion : "版本未知"}</span>
          <i />
          <span>通道 {channelText(snap?.channel)}</span>
        </span>
        <span className="dsm-foot-actions">
          <button type="button" className="dsm-link" disabled={!canLogout}
            title={canLogout ? "删掉本机登录令牌（设备身份保留，下次扫码还是这一台）" : "登录后才能退出"}
            onClick={() => setDialog("logout")}>退出登录</button>
          <button type="button" className="dsm-link dsm-link--danger"
            onClick={() => setDialog("clear")}>清除本机凭据</button>
        </span>
      </div>

      {/* ------------------------------ 确认框 ------------------------------ */}
      {dialog ? (
        <div className="dsm-dialog" role="presentation"
          onMouseDown={(e) => { if (e.target === e.currentTarget) setDialog(null); }}>
          <div className="dsm-dialog__card" role="dialog" aria-modal="true">
            <h3>{dialog === "logout" ? "退出登录？" : "清除本机凭据？"}</h3>
            <p>
              {dialog === "logout"
                ? "会删掉这台电脑上保存的登录令牌，之后要重新输入密码、或用手机扫码才能再连。设备身份保留 —— 手机上「设备」里还是这一台。"
                : "会删掉这台电脑上的登录令牌与设备身份 —— 相当于「换一台新机器」，之后要重新登录、或用手机扫码。手机上的登录不受影响。"}
            </p>
            <div className="dsm-dialog__actions">
              <button type="button" className="dsm-btn" onClick={() => setDialog(null)}>取消</button>
              <button type="button" className={"dsm-btn " + (dialog === "clear" ? "dsm-btn--danger" : "dsm-btn--primary")}
                onClick={() => { void confirmDialog(); }}>
                {dialog === "clear" ? "清除" : "退出登录"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function apply(ctx: any) {
  ensureStyle();
  pluginApplied = true; // 自检用：apply 跑到了（没被 cordis 挂起）

  /* ---- 通道状态：探测是**每次调用现探**（服务可能后到、也可能中途消失） ---- */
  let channel: Channel | null = null; // 最近一次实际使用的通道（面板上显示它）
  let rpcRetryAt = 0;                 // rpc 传输层失败后的静默期截止时间戳
  let warnedRpcFallback = false;      // 回退原因只往控制台打一次，避免 1s 一条刷屏

  /** 通道标签（错误提示里自证用）。 */
  const channelLabel = () =>
    channel === "rpc" ? `官方 rpc（${RPC_CHANNEL}）`
      : channel === "http" ? `本地 HTTP（${PANEL_HTTP}）`
        : "未探测";

  /** 失败提示必须能自证：报出"在调什么" + "当前通道" + "页面来源"（Failed to fetch 时唯一线索）。 */
  const transportError = (e: any, target: string) =>
    new Error(`${e?.message ?? String(e)}\n调用: ${target}\n通道: ${channelLabel()}\n页面来源: ${pageOrigin()}`);

  /** 业务错误标记：信封 {ok:false} / HTTP 200 但 ok:false —— 说明请求**已经到达宿主**，不该回退通道。 */
  const businessError = (msg: string) => {
    const e: any = new Error(msg);
    e.dsmBusiness = true;
    return e;
  };

  /** 兜底路径：本地 HTTP（宿主 127.0.0.1:17653；行为与 1.0.x 一致，一字未删）。 */
  async function httpRequest(endpoint: "state" | "action", payload: any): Promise<any> {
    if (endpoint === "state") {
      const url = `${PANEL_HTTP}/state`;
      let res: Response;
      try {
        res = await fetch(url, { cache: "no-store" });
      } catch (e: any) {
        // ★ fetch 抛错时浏览器**故意不给细节**（只说 "Failed to fetch"）→ 把 URL/通道/页面来源一起报出来
        throw transportError(e, `fetch(${url})`);
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.ok !== true) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
      return body?.data ?? null;
    }
    const url = `${PANEL_HTTP}/action`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (e: any) {
      throw transportError(e, `fetch(${url})`);
    }
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.ok === false) throw new Error(j?.error?.message ?? `HTTP ${res.status}`);
    return null;
  }

  /**
   * 统一出口：★首选官方 rpc → 传输层失败静默期内退 ☆本地 HTTP。
   * @param endpoint "state" | "action"（与宿主 handler 的 endpoint 同名）
   * @returns state → 面板快照；action → null
   */
  async function request(endpoint: "state" | "action", payload: any): Promise<any> {
    const caller = Date.now() >= rpcRetryAt ? rpcCaller(ctx) : null;
    if (caller) {
      channel = "rpc";
      try {
        const res = await caller(endpoint, payload);
        if (res && res.ok === true) return res.value ?? null;
        // 信封失败 ⇒ 已经到宿主 handler：业务错误，直接上抛（回退只会掩盖真实原因）
        throw businessError(`rpc ${RPC_CHANNEL}/${endpoint} 失败: ${res?.error?.message ?? "unknown"}`);
      } catch (err: any) {
        if (err?.dsmBusiness) throw err;
        // 传输层失败（通道未注册 ⇒ 404 "transport failure" / 连接层未就绪 / 网络中断）⇒ 回退 HTTP
        rpcRetryAt = Date.now() + RPC_RETRY_MS;
        channel = "http";
        if (!warnedRpcFallback) {
          warnedRpcFallback = true;
          console.warn(
            `[dshmobile] 官方 rpc 通道调用失败，已回退本地 HTTP（${RPC_RETRY_MS / 1000}s 后自动重试官方通道）\n` +
            `调用: rpc ${RPC_CHANNEL}/${endpoint}\n原因: ${err?.message ?? err}\n页面来源: ${pageOrigin()}`,
          );
        }
      }
    } else {
      // 探测不通过（没有 connection.rpc.call）或在静默期内 ⇒ 直接用兜底
      channel = "http";
    }
    return httpRequest(endpoint, payload);
  }

  // 动作：两条通道共用同一个 request()，所以业务代码与旧版完全一致（宿主 endpoint 也没变）
  const actions = {
    refreshPairing: async () => { await request("action", { action: "refreshPairing" }); },
    save: async (patch: Record<string, unknown>) => { await request("action", { action: "save", payload: patch }); },
    // ③ 显式连接（1.0.4 起宿主不再自动连桥/连 relay）：面板「保存并连接」调用它
    connect: async () => { await request("action", { action: "connect" }); },
    // 断开：只停桥（保留本机凭据），可随时再点连接
    disconnect: async () => { await request("action", { action: "disconnect" }); },
    // 清除本机凭据：只清本机、不再主动连（与 logout 严格区分）
    clearCredentials: async () => { await request("action", { action: "clearCredentials" }); },
    // Superagent Harness：默认开启，面板一键关闭/开启（写 ~/.dsh-mobile/multi-agent.json）
    setMultiAgent: async (enabled: boolean) => {
      await request("action", { action: "setMultiAgent", payload: { enabled } });
    },
    register: async (req: { username: string; password: string }) => {
      await request("action", { action: "register", payload: req });
    },
    logout: async () => { await request("action", { action: "logout" }); },
    // E2EE 策略切换：require=false 时一并解除配对（clearPin），与手机端"永久改用非加密"等价
    e2eePolicy: async (payload: { require: boolean; clearPin?: boolean }) => {
      await request("action", { action: "e2eePolicy", payload });
    },
  };

  const store = createSnapshotStore<CardSnapshot>({
    status: "connecting",
    channel: null,
    value: null,
    actions,
  });

  // 轮询宿主状态（1s）；失败保留上次快照并显示原因（含"在调什么 + 当前通道 + 页面来源"）
  let alive = true;
  let lastValue: CardSnapshot["value"] = null;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  (async () => {
    while (alive) {
      try {
        lastValue = (await request("state", undefined)) as CardSnapshot["value"];
        store.set({ status: "ok", channel, value: lastValue, actions });
      } catch (e: any) {
        store.set({ status: `unavailable: ${e?.message ?? e}`, channel, value: lastValue, actions });
      }
      await sleep(1000);
    }
  })();

  // 左侧栏底部的可折叠入口：图标 + 名称 + 状态点 + 箭头 → 点开浮层面板
  ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register(
    {
      name: "sidebar.footer.action",
      id: "dshmobile",
      order: 10,
      inject: () => ({
        hooks: { dshmobileCard: store },
      }),
    },
    DshmobileSidebarAction,
  ));

  return () => {
    alive = false;
  };
}

/** 宽窗口用横版三栏（920px 面板），窄窗口回退竖排；阈值 1040 = 面板 960 + 遮罩内边距 48 + 余量。 */
const WIDE_MIN = 1000;
function usePanelWide(): boolean {
  const [wide, setWide] = React.useState(
    () => typeof window !== "undefined" && window.innerWidth >= WIDE_MIN
  );
  React.useEffect(() => {
    const on = () => setWide(window.innerWidth >= WIDE_MIN);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return wide;
}

/** 侧栏动作：入口按钮；点开后在**屏幕中央弹出模态面板**（点遮罩空白处或 Esc 关闭）。 */
function DshmobileSidebarAction(props: any) {
  const [open, setOpen] = React.useState(false);
  const wide = Boolean(props.wide);      // 侧栏是否展开（宽栏/窄轨）
  const panelWide = usePanelWide();      // 面板用横版还是竖排
  const btnRef = React.useRef<HTMLButtonElement | null>(null);
  const overlayRef = React.useRef<HTMLDivElement | null>(null);
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  // 兜底定位：仅当遮罩被祖先的包含块（transform 等）裁掉时才启用
  const [anchored, setAnchored] = React.useState<{ left: number; top: number; maxH: number } | null>(null);
  const snap: CardSnapshot | null = props.useDshmobileCard?.((s: CardSnapshot) => s);
  const st = bridgeState(snap ?? null);
  const title = `${open ? "关闭" : "打开"} DSH Mobile 远程桥接 · ${st.text}`;
  ensureStyle();

  // Esc 关闭 + 焦点处理
  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    const prev = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKey);
      try { prev?.focus?.(); } catch { /* 忽略 */ }
    };
  }, [open]);

  // 自检：遮罩必须铺满视口。若祖先建了包含块 → 退回锚定定位（宁可贴边也不被裁）
  React.useLayoutEffect(() => {
    if (!open) return;
    const check = () => {
      const el = overlayRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const clipped = Math.abs(r.left) > 1 || Math.abs(r.top) > 1 ||
        Math.abs(r.width - window.innerWidth) > 2 || Math.abs(r.height - window.innerHeight) > 2;
      if (!clipped) { setAnchored(null); return; }
      console.warn("[dshmobile] 弹窗遮罩被祖先裁剪（含 transform 的包含块），已退回锚定定位");
      const b = btnRef.current?.getBoundingClientRect();
      const vh = window.innerHeight;
      const maxH = Math.max(200, vh - 32);
      const left = Math.min(Math.max(8, b ? b.right + 12 : 8), Math.max(8, window.innerWidth - T.panelW - 8));
      const top = Math.max(8, Math.min(b ? b.top - 8 : 8, vh - 200));
      setAnchored({ left, top, maxH });
    };
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, [open]);

  return (
    <div style={{ position: "relative" }}>
      <button
        ref={btnRef}
        type="button"
        className={wide ? "dsm-entry" : "dsm-entry dsm-entry--rail"}
        data-open={open ? "true" : "false"}
        onClick={() => setOpen((v) => !v)}
        title={title}
        aria-expanded={open}
      >
        <WhaleTile size={wide ? 22 : 24} />
        {wide ? (
          <>
            <span className="dsm-entry__label">DSH Mobile</span>
            <span className="dsm-entry__status">
              <StatusDot kind={st.kind} />
              {st.text}
            </span>
            <Chevron open={open} />
          </>
        ) : (
          <StatusDot kind={st.kind} badge />
        )}
      </button>
      {open ? (
        <div
          ref={overlayRef}
          className={anchored ? "dsm-overlay dsm-overlay--anchored" : "dsm-overlay"}
          onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}
        >
          <div
            ref={panelRef}
            tabIndex={-1}
            role="dialog"
            aria-modal={anchored ? undefined : true}
            aria-label="DSH Mobile 远程桥接"
            className={"dsm-panel" + (panelWide ? " dsm-panel--wide" : "") + (anchored ? " dsm-panel--anchored" : "")}
            style={anchored ? { left: anchored.left, top: anchored.top, maxHeight: anchored.maxH } : undefined}
          >
            <DshmobileCard {...props} layout={panelWide ? "wide" : "stack"} onClose={() => setOpen(false)} />
          </div>
        </div>
      ) : null}
    </div>
  );
}
