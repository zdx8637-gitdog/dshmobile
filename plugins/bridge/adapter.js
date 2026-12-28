// relay 信封 ↔ DSH API 适配器。写权限模型：进入会话即可对话（与桌面 GUI 一致）。
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, createWriteStream } from "node:fs";
import { mkdir, opendir, open, readFile, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { supportsRequireE2ee } from "./e2ee-policy.js";

/** E2EE 握手诊断日志（bridge stdio=ignore，故落盘；仅打点握手/降级关键事件，不含密钥）。 */
const E2EE_DEBUG_LOG = join(homedir(), ".dsh-mobile", "e2ee-debug.log");
function e2eeDebug(msg) {
  try {
    appendFileSync(E2EE_DEBUG_LOG, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* 诊断日志失败不影响主流程 */
  }
}

const READ_ONLY_TYPES = new Set(["sessions.list", "sessions.history", "sessions.tail", "session.models", "commands.list", "events.subscribe", "events.unsubscribe", "workspace.list", "host.listDirectory", "host.listDrives", "speech.status", "speech.chunk", "speech.transcribe", "jobs.list", "jobs.follow"]);
const WRITE_TYPES = new Set(["sessions.create", "sessions.run", "sessions.interrupt", "sessions.steer", "session.selectModel", "commands.execute", "approvals.respond", "questions.respond", "sessions.rename", "sessions.fork", "sessions.archive", "sessions.updateQueue", "host.createDirectory", "sessions.markSeen", "jobs.kill"]);

/** 语音：单次转写暂存音频的硬上限 4 MiB；分片 60s 未被触碰即过期（懒清理）。 */
const SPEECH_MAX_TRANSFER_BYTES = 4 * 1024 * 1024;
const SPEECH_TRANSFER_TTL_MS = 60000;
/** 语音 bundle 未挂载时 DSH 回的错误码：只用来区分「PC 没开语音」与「PC 内部故障」。 */
const SPEECH_NOT_MOUNTED_CODES = new Set(["gateway/invocation-unavailable", "gateway/definition-unavailable", "gateway/method-unavailable"]);

/** Superagent files：单次 session/prompt 附件的原始字节上限（与调用方 images 共享 10 MiB 预算）。 */
const PROMPT_FILES_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const PROMPT_FILES_MAX_COUNT = 5;

/**
 * `inbox` 投影 → 手机端**队列帧的 items（旧形状）**。
 *
 * **为什么需要**：DSH `0.1.7-rc.2` 把「排队」从独立帧搬进了 `inbox` 投影 ——
 * `SessionControlFrame` 现在**只剩 `baseline` / `projection` 两种**，原来的 `queue` 帧类型没了。
 * 而手机端（`ConversationScreen.kt` 的 `session/queue` 分支）读的是旧形状
 * `{ id, placement: queued|steering|context, message: { content } }`。
 * 这里做一对一适配，**帧名与 item 形状都不变** ⇒ 手机端一行都不用改。
 *
 * 依据：
 * - `@deepseek-ai/dsh-agent` `lib/types/types.d.ts`：
 *   `InboxState = { 'next-turn': UserMessage[]; 'next-step': UserMessage[] }`
 * - `@deepseek-ai/dsh-agent-loop` `lib/index.js`：`inboxProjectionDefinition` 带
 *   `wire: { viewSchema, view }` ⇒ 该投影**会对客户端下发**（实测桥确实收到 `key=inbox` 的帧）
 * - **语义映射的依据**：官方客户端自己的"队列"**只读 `next-turn`**
 *   （`@deepseek-ai/dsh-client-ui-conversation/lib/client.js` 的 14125 / 14285 / 15303 三处）
 *   ⇒ `next-turn` = 排队；`next-step` = 当轮内注入 = 引导。
 *
 * ⚠ `content` **原样透传、不拍平成字符串** —— 手机端 `textOf()` 吃的就是**内容块数组**。
 * ⚠ 旧的 `context` 这个 placement 在新协议里没有对应物；手机端**两边都不渲染它**，故省略。
 */
function inboxToQueueItems(inbox) {
  if (!inbox || typeof inbox !== "object") return [];
  const out = [];
  for (const [target, placement] of [["next-turn", "queued"], ["next-step", "steering"]]) {
    const rows = Array.isArray(inbox[target]) ? inbox[target] : [];
    for (const row of rows) {
      if (!row || typeof row.id !== "string") continue;
      // ★ 2026-09-29：把 `source.rpcId` 一并带给 App —— 它是 DSH 为这条提交铸的**身份**，
      //   与 `sessions.run` 回传的 `promptId` 同源 ⇒ App 可以**按身份**撤乐观气泡，不再靠文本。
      //   ⚠ 缺失时给 null（老 DSH / 非 user 来源），App 退回旧的文本匹配。
      out.push({
        id: row.id,
        placement,
        message: { content: row.content ?? [] },
        rpcId: row.source && typeof row.source.rpcId === "string" ? row.source.rpcId : null,
      });
    }
  }
  return out;
}

/** 读取文件头部若干字节用于魔数嗅探（避免为非图片的大文件整体读入内存）。 */
async function readFileHeader(path, len = 16) {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** 从字节魔数嗅探图片 mediaType（png/jpeg/webp/gif），非图片返回 null。 */
function sniffImageMediaType(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "image/gif";
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return "image/webp";
  return null;
}

// ---------- DSH 0.3.0 Markdown 本地图片 → 手机 image 块 ----------
// DSH 0.3.0 桌面端新增：assistant Markdown 里的本地图片路径（`![alt](D:/x.png)` 或相对 Session cwd 的路径）
// 会经 `/api/file` 内联渲染（模型因此常把图写成 Markdown）。手机端 Markdown 只认链接、不认图片语法，
// 会退化成 `!alt` 文字。这里在桥出口把「本地图片 Markdown」改写成手机已支持的 image 块：
//   attachmentId = `local:<base64url(绝对路径)>`；字节由 attachment.resolve 现读本机文件 → reverse transfer。
// 注意：不处理 http(s)/data 等 URL（手机端暂不加载网络图），也不碰 ``` 代码块里的示例。
const LOCAL_IMG_PREFIX = "local:";
const LOCAL_IMG_MAX_BYTES = 25 * 1024 * 1024;
const LOCAL_IMG_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;
const MD_IMAGE_RE = /!\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^)\s\n]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;

function isWindowsDrivePath(p) {
  return /^[A-Za-z]:[\\/]/.test(p);
}

/** Markdown 图片目标 → 本机路径（支持 `D:/...`、`D:\...`、相对路径、`file:///...`、`<...>`）。
 *  URL（http/data/blob/dsh-app 等）返回 null —— 只改写本机文件图片。 */
function markdownImageLocalPath(rawDest) {
  let p = String(rawDest ?? "").trim();
  if (p.startsWith("<") && p.endsWith(">")) p = p.slice(1, -1).trim();
  if (!p || p.includes("\0")) return null;
  if (/^file:\/\//i.test(p)) {
    try {
      p = decodeURIComponent(new URL(p).pathname).replace(/^\/([A-Za-z]:)/, "$1");
    } catch {
      return null;
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(p) && !isWindowsDrivePath(p)) return null;
  if (/%[0-9A-Fa-f]{2}/.test(p)) {
    try {
      p = decodeURIComponent(p);
    } catch {
      /* 保留原串 */
    }
  }
  if (!LOCAL_IMG_EXT_RE.test(p)) return null;
  return p;
}

/** 绝对路径原样归一化；相对路径按 Session cwd 解析（cwd 未知则返回 null）。 */
function resolveMarkdownImageAbs(rawPath, cwd) {
  if (isWindowsDrivePath(rawPath) || /^[\\/]{2}[^\\/]/.test(rawPath)) return resolve(rawPath);
  if (!cwd) return null;
  return resolve(cwd, rawPath);
}

/** 从一段 Markdown 文本抽取本地图片：返回清理后的文本 + 图片列表（跳过 ``` 代码块）。 */
export function extractLocalMarkdownImages(text, cwd) {
  if (typeof text !== "string" || !text.includes("![")) return { text, images: [] };
  const images = [];
  const seen = new Set();
  const lines = text.split("\n");
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const replaced = line.replace(MD_IMAGE_RE, (whole, alt, dest) => {
      const raw = markdownImageLocalPath(dest);
      if (!raw) return whole;
      const abs = resolveMarkdownImageAbs(raw, cwd);
      if (!abs) return whole;
      const key = abs.toLowerCase();
      if (seen.has(key)) return "";
      seen.add(key);
      images.push({ path: abs, name: (typeof alt === "string" && alt.trim()) || basename(abs) });
      return "";
    });
    out.push(replaced);
  }
  if (!images.length) return { text, images: [] };
  const cleaned = out
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text: cleaned, images };
}

function makeLocalImageBlock(img) {
  return {
    type: "image",
    attachment: {
      attachmentId: LOCAL_IMG_PREFIX + Buffer.from(img.path, "utf8").toString("base64url"),
      name: img.name,
    },
  };
}

/** 手机出口投影：把 assistant/user 消息文本里的本地图片 Markdown 改写成 image 块。
 *  返回新事件（不改原对象）；没有可改写的图片时原样返回。 */
export function rewriteLocalMarkdownImagesInEvent(event, cwd) {
  if (!event || (event.type !== "assistant/message" && event.type !== "user/message")) return event;
  const isUser = event.type === "user/message";
  const container = isUser ? event.data : event.data?.message;
  const content = container?.content;
  if (!Array.isArray(content) || content.length === 0) return event;
  const added = [];
  let changed = false;
  const next = content.map((b) => {
    if (b?.type !== "text" || typeof b.text !== "string" || !b.text.includes("![")) return b;
    const { text, images } = extractLocalMarkdownImages(b.text, cwd);
    if (!images.length) return b;
    changed = true;
    for (const img of images) added.push(makeLocalImageBlock(img));
    return { ...b, text };
  });
  if (!changed) return event;
  const newContent = [...next, ...added];
  if (isUser) return { ...event, data: { ...event.data, content: newContent } };
  return { ...event, data: { ...event.data, message: { ...event.data.message, content: newContent } } };
}

/** 严格 base64 校验：只接受规范编码（标准字母表、正确填充、尾位为零）。
 *  Node 的解码器非常宽松（会忽略非法字符/错误填充），所以必须「解码后再编码」与原串逐字比对。 */
function isCanonicalBase64(value) {
  if (typeof value !== "string" || value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  return Buffer.from(value, "base64").toString("base64") === value;
}

/** 祖先链（从文件系统根到 target，含盘符根）——手机端面包屑回退/换盘用。 */
function ancestryCrumbs(target) {
  const crumbs = [];
  let current = target;
  for (;;) {
    const parent = dirname(current);
    crumbs.unshift({ name: parent === current ? current : basename(current), path: current, hidden: false });
    if (parent === current) return crumbs;
    current = parent;
  }
}

const TOOL_TEXT_LIMIT = 8192;
/** 单个 tool/result 跨网传输的总字节预算（超出部分截断；全文仍可由 toolResult.full 取回）。 */
const TOOL_TOTAL_LIMIT = 256 * 1024;

/** 在 {content:[...]} 容器里剥掉 reasoning；无 reasoning 时返回 null 表示无需改动。 */
function stripReasoningIn(container) {
  const content = container?.content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const kept = content.filter((b) => b?.type !== "reasoning");
  return kept.length === content.length ? null : kept;
}

/** B1：剥离 assistant/message 的 reasoning 块。
 * 手机端从不渲染思考（实测占 content 字节 63%~70%），白传；桌面端不受影响（桥只做下行投影）。
 * v2 形状是 data.message.content；legacy 存在 data.content 变体，两种都处理。 */
function stripReasoning(event) {
  if (!event || event.type !== "assistant/message") return event;
  const message = event.data?.message;
  const keptInMessage = stripReasoningIn(message);
  if (keptInMessage) {
    return { ...event, data: { ...event.data, message: { ...message, content: keptInMessage } } };
  }
  const keptInData = stripReasoningIn(event.data);
  if (keptInData) return { ...event, data: { ...event.data, content: keptInData } };
  return event;
}

/**
 * B2：tool/result 压缩。真实结构（会话日志 + 实时 API 双向确认）：
 *   data.message.content = [{ type:'tool-result', toolCallId, content:[{ type:'text', text }] }]
 * 旧实现只判断顶层 type==='text'（与真实结构不符、却与 smoke 夹具的扁平形状一致）→ 从未生效，
 * 导致工具输出"全文传输 + 手机一个字也显示不出来"。
 * 这里按真实层级截断内层文本，并附加 data.toolSummary 摘要字段（新 App 渲染用，老 App 忽略）。
 * 被截断的全文交给 remember() 存入桥内 LRU，供 toolResult.full 按需取回。
 */
function compactToolResult(message, meta, remember) {
  const content = message?.content;
  if (!Array.isArray(content)) return { message, summary: null };
  let bytes = 0;
  let preview = "";
  let truncated = false;
  let callId =
    typeof meta?.callId === "string"
      ? meta.callId
      : typeof message?.source?.callId === "string"
        ? message.source.callId
        : typeof message?.toolCallId === "string"
          ? message.toolCallId
          : null;
  const full = [];
  let budget = TOOL_TOTAL_LIMIT;

  /** 单块截断 + 总预算；返回要下发的文本。 */
  const capText = (text) => {
    const size = Buffer.byteLength(text);
    bytes += size;
    full.push(text);
    if (!preview) preview = text.slice(0, TOOL_TEXT_LIMIT);
    const cap = Math.min(TOOL_TEXT_LIMIT, Math.max(0, budget));
    if (text.length > cap) {
      truncated = true;
      budget = 0;
      return text.slice(0, cap) + "\n…[截断]";
    }
    budget = Math.max(0, budget - size);
    return text;
  };

  const next = content.map((block) => {
    // 形态 1：嵌套 tool-result（旧版 DSH / 部分工具）
    if (block?.type === "tool-result" && Array.isArray(block.content)) {
      if (!callId && typeof block.toolCallId === "string") callId = block.toolCallId;
      const inner = block.content.map((b) =>
        b?.type === "text" && typeof b.text === "string" ? { ...b, text: capText(b.text) } : b,
      );
      return { ...block, content: inner };
    }
    // 形态 2：扁平 text 块（当前 DSH 的 tool/result 实际形态）
    if (block?.type === "text" && typeof block.text === "string") {
      return { ...block, text: capText(block.text) };
    }
    return block;
  });
  if (bytes === 0) return { message, summary: null };
  if (truncated && typeof remember === "function") {
    remember({ callId, seq: meta?.seq, sessionId: meta?.sessionId, text: full.join("\n") });
  }
  return { message: { ...message, content: next }, summary: { callId, bytes, truncated, preview } };
}

/**
 * history wire 投影：剥离 UI 不渲染的海量流式碎片（assistant/chunk、step/*）、
 * 剥掉 reasoning、压缩工具输出。4.3MB 大会话压到 ~50KB，解决服务器 1Mbps 带宽下的传输瓶颈。
 */
function compactHistoryEvents(events, opts = {}) {
  const { sessionId, remember, cwd } = opts;
  const kept = [];
  for (const event of events) {
    const t = event?.type;
    if (t === "assistant/chunk" || t === "step/start" || t === "step/end") continue;
    if (t === "tool/result") {
      const { message, summary } = compactToolResult(
        event.data?.message,
        { sessionId, seq: event?.seq, callId: event.data?.message?.source?.callId },
        remember,
      );
      kept.push(summary ? { ...event, data: { ...event.data, message, toolSummary: summary } } : event);
      continue;
    }
    kept.push(stripReasoning(rewriteLocalMarkdownImagesInEvent(event, cwd)));
  }
  return kept;
}


/**
 * 在 workspaceRoot 内解析相对路径：拒绝绝对路径、`..` 穿越、空字节，
 * 规范化后必须仍在 root 内（防符号链接/拼接逃逸）。
 */
export function resolveInRoot(root, rel) {
  const base = resolve(root);
  if (typeof rel !== "string" || !rel.trim() || rel.includes("\0")) {
    throw new Error("empty or invalid target path");
  }
  if (isAbsolute(rel)) throw new Error("absolute paths not allowed");
  const target = resolve(base, rel);
  const relResolved = relative(base, target);
  if (relResolved === ".." || relResolved.startsWith(".." + sep) || isAbsolute(relResolved)) {
    throw new Error("path escapes workspace root");
  }
  return target;
}

/**
 * 在一条 session 事件里找 image 块的 attachment 元数据。
 *
 * DSH 0.2.2 的 `session/attachment` 要求 mediaType/bytes/width/height 齐全，
 * 而老 App 只发 attachmentId —— 这时从会话日志里把元数据捞出来补上。
 */
export function findAttachmentInEvent(event, attachmentId) {
  const data = event?.data;
  if (!data) return null;
  const pools = [];
  if (Array.isArray(data.content)) pools.push(data.content);
  if (Array.isArray(data.message?.content)) pools.push(data.message.content);
  if (Array.isArray(data.blocks)) pools.push(data.blocks);
  for (const blocks of pools) {
    for (const b of blocks) {
      const att = b?.attachment;
      if (att?.attachmentId !== attachmentId) continue;
      if (typeof att.mediaType !== "string" || !(Number(att.bytes) > 0)) continue;
      return {
        attachmentId: att.attachmentId,
        mediaType: att.mediaType,
        bytes: Number(att.bytes),
        width: Number(att.width) || 1,
        height: Number(att.height) || 1,
        ...(typeof att.name === "string" && att.name ? { name: att.name } : {}),
      };
    }
  }
  return null;
}

export class Adapter {
  constructor({ dsh, relay, workspaceRoot, e2ee = null }) {
    this.dsh = dsh;
    this.relay = relay;
    this.e2ee = e2ee;
    // Data plane 落盘根目录（默认由 main.js 注入 <stateDir>/deliveries）
    this.workspaceRoot = workspaceRoot || join(homedir(), "dsh-deliveries");
    // sessionId -> Set<订阅标记>（MVP: 仅记录，事件 fanout 给全部客户端由 relay 完成）
    this.subscribed = new Map();
    // 待应答请求暂存：question/requested、approval/requested 帧到达时如果没有客户端订阅，
    // 先存下来；客户端随后 events.subscribe 时重放（手机随时断连，不能丢提问/审批）。
    // sessionId -> [{rpcId, payload}]
    this.pendingRequests = new Map();
    // sessionId -> cwd（从 sessions.list 缓存，供 session-not-found 时按原 cwd 重建/恢复）
    this.sessionCwd = new Map();
    // sessionId -> SessionSummary（subagent 会话需按 origin/parentSessionId 构造地址）
    this.sessionMeta = new Map();
    // 归档集合缓存（workspace/follow 基线 + 增量更新）
    this.archivedSessionIds = [];
    // sessionId -> 最近一次 session/queue 帧（客户端订阅时重放，保证 QueueDock 状态不丢）
    this.queueFrames = new Map();
    // control 流里出现过的**未识别帧类型**（每种只警告一次，见 handleControlFrame 末尾）
    this.warnedControlTypes = new Set();
    // App 内提醒：sessionId -> 有「已完成但未查看」的对话（绿点）
    this.completedSessions = new Set();
    // 当前回合出过 assistant 消息的会话（用于区分 turn/end 是「完成」还是「等待审批/提问」）
    this.turnProducedResponse = new Set();
    // 上次推给手机的 host/session-flags 快照（内容相同则不重复推帧）
    this.lastSessionFlags = null;

    // ---- E2EE 默认强制 + 显式降级（全部只在内存，桥重启即回到"要求加密"）----
    this.clientAppVersions = new Map();       // clientId -> 最近上报的 appVersion（§5 版本闸门）
    this.plaintextSessionAllowed = new Set(); // clientId 本次进程内被临时放行明文（e2ee.allowPlaintext mode=session）
    this.lastE2eeState = null;                // 上次推过的 host/e2ee-state 快照（内容相同则不重复推帧）
    // pin/策略变化（配对成功、e2ee.allowPlaintext、e2ee.clear、策略被外部改写）→ 主动推 host/e2ee-state 帧
    if (this.e2ee) this.e2ee.onStateChange = () => this.#emitE2eeState();
    // 明文强制拒绝的判定权在本类（策略 + 版本闸门 + 临时放行）；自注册给 relay，
    // 避免 relay 反向 import adapter 造成循环依赖。未注册 → relay 一律放行（裸用/旧测试语义不变）。
    this.relay?.setPlaintextGuard?.((env) => this.isPlaintextAllowed(env));

    // ---- 新版 DSH（v0.1.5+）流层状态 ----
    this.mux = null;                 // /api/remote.mux 物理连接
    this.eventsClientId = "";        // $events 流 ready 帧下发的 clientId（$events/result 应答用）
    this.sessionFollows = new Map(); // sessionId -> { handle, cursor, projections, snapshot }
    // 每个会话的**最新投影值**（control 流权威）：sessionId -> { asOfSeq, values: {key: rawValue} }
    // ⚠ 为什么要单独存：投影更新走 `session/control` 流，而 `session/follow` 只在订阅那一刻给一份
    //   snapshot 投影 —— 目标从 active 变 complete 这种**订阅之后的变更**在 follow 流上根本不出现。
    this.sessionProjections = new Map();
    this.workspaceBaseline = null;   // workspace/follow 基线 { items, archivedSessionIds }
    this.workspaceEnvironments = new Map(); // DSH 0.4：environmentId -> EnvironmentView（仅桥内保存）
    this.pinnedSessionIds = [];            // DSH 0.4：workspace/follow 的 pinned 增量
    this.workspaceWaiter = null;     // 等待首个 workspace 基线的 promise
    // eventId（$events waterfall rpcId）-> { sessionId, frame, request }，供 cancel 应答与重放
    this.waterfallStash = new Map();
    // 工具输出全文缓存（toolResult.full 按需取回）：被截断的 tool/result 存这里，LRU 逐出
    this.toolFullCache = new Map();
    this.toolFullCacheBytes = 0;
    // 语音分片暂存：transferId -> { chunks: Map<index, Buffer>, bytes, at }（内存中，转写后即删）
    this.speechTransfers = new Map();
  }


  /**
   * 挂载 /api/remote.mux：重开全部常驻流（$events、session/control、workspace/follow）
   * 与所有已订阅会话的 session/follow。物理连接重建后由 main.js 再次调用。
   */
  attachMux(mux) {
    this.mux = mux;
    this.eventsClientId = "";
    this.workspaceBaseline = null;
    this.workspaceEnvironments = new Map();
    this.pinnedSessionIds = [];
    this.workspaceWaiter = null;
    this.sessionProjections = new Map();   // 物理连接重建 → 投影基线会重来一份
    const log = (what) => (err) => console.warn(`[dsh] stream ${what}:`, err?.message ?? err);
    mux.openStream("$events", {}, {
      onItem: (v) => this.handleRemoteEvent(v),
      onError: log("$events error"),
    }).catch(log("$events open"));
    mux.openStream("session/control", {}, {
      onItem: (v) => this.handleControlFrame(v),
      onError: log("session/control error"),
    }).catch(log("session/control open"));
    mux.openStream("workspace/follow", {}, {
      onItem: (v) => this.handleWorkspaceFrame(v),
      onError: log("workspace/follow error"),
    }).catch(log("workspace/follow open"));
    for (const sessionId of [...this.sessionFollows.keys()]) {
      this.#openSessionFollow(sessionId).catch(log(`session/follow(${sessionId}) reopen`));
    }
  }

  /** workspace 基线就绪（首帧 snapshot）；超时返回 null，不阻塞请求。 */
  ensureWorkspaceBaseline() {
    if (this.workspaceBaseline) return Promise.resolve(this.workspaceBaseline);
    if (!this.workspaceWaiter) {
      this.workspaceWaiter = new Promise((resolve) => {
        const t = setTimeout(() => {
          if (!this.workspaceBaseline) {
            this.workspaceWaiter = null;
            resolve(null);
          }
        }, 15000);
        this.workspaceWaiterDone = (v) => {
          clearTimeout(t);
          this.workspaceWaiter = null;
          resolve(v);
        };
      });
    }
    return this.workspaceWaiter;
  }

  /** 确保某会话的 session/follow 流存在，并等待首个 snapshot（拿 cursor/projections）。 */
  async ensureSessionFollow(sessionId) {
    const existing = this.sessionFollows.get(sessionId);
    if (existing && existing.handle && existing.snapshot) return existing;
    const entry = existing ?? { handle: null, cursor: -1, projections: null, snapshot: null, running: false, lastTurnEndSeq: 0, lastEventAt: 0 };
    if (!this.sessionFollows.has(sessionId)) this.sessionFollows.set(sessionId, entry);
    if (!entry.handle) await this.#openSessionFollow(sessionId);
    if (!entry.snapshot) {
      // 等 snapshot 首帧（最多 15s，超时按空会话处理）
      entry.snapshotPromise ??= new Promise((resolve) => {
        const t = setTimeout(() => resolve(null), 15000);
        entry.snapshotDone = (v) => { clearTimeout(t); resolve(v); };
      });
      await entry.snapshotPromise;
    }
    return entry;
  }

  /** 按 SessionSummary 构造 follow/page 地址：subagent 会话需带父会话与模式。 */
  #addressFor(sessionId) {
    const meta = this.sessionMeta.get(sessionId);
    if (meta?.origin === "subagent" && typeof meta.parentSessionId === "string") {
      const mode = meta.projections?.values?.subagent?.mode;
      if (mode === "one-shot" || mode === "continuable") {
        return { kind: "subagent", parentSessionId: meta.parentSessionId, childSessionId: sessionId, mode };
      }
    }
    return { kind: "session", sessionId };
  }

  async #openSessionFollow(sessionId) {
    const entry = this.sessionFollows.get(sessionId);
    if (!entry || !this.mux) return;
    if (entry.handle) { try { entry.handle.cancel(); } catch { /* 换新 */ } }
    const handle = await this.mux.openStream("session/follow", {
      request: { address: this.#addressFor(sessionId) },
    }, {
      onItem: (v) => this.handleSessionFollowFrame(sessionId, v),
      onError: (err) => {
        const cur = this.sessionFollows.get(sessionId);
        if (cur?.handle === handle) {
          console.warn(`[dsh] session/follow(${sessionId}) error:`, err?.message ?? err);
          cur.snapshotDone?.(null); // 唤醒等待 snapshot 的 history 调用（按空会话继续）
          this.sessionFollows.delete(sessionId);
        }
      },
      onEnd: () => {
        const cur = this.sessionFollows.get(sessionId);
        if (cur?.handle === handle) {
          cur.snapshotDone?.(null);
          this.sessionFollows.delete(sessionId);
        }
      },
    });
    entry.handle = handle;
  }

  /** session/follow 帧：snapshot 记游标/投影；event 帧按旧协议转发为 session/event。
   *  关键：每条 live event 都要推进 entry.cursor——历史请求以它作 throughSeq 分页，
   *  不推进会导致手机刷新历史时只能看到订阅时刻之前的旧对话。 */
  handleSessionFollowFrame(sessionId, value) {
    if (!value || typeof value.type !== "string") return;
    if (value.type === "snapshot") {
      const entry = this.sessionFollows.get(sessionId);
      if (entry) {
        entry.cursor = value.cursor ?? -1;
        entry.projections = value.projections ?? null;
        entry.snapshot = value;
        entry.snapshotDone?.(value);
      }
      return;
    }
    if (value.type === "event") {
      const entry = this.sessionFollows.get(sessionId);
      if (entry && Number.isInteger(value.event?.seq) && value.event.seq > (entry.cursor ?? -1)) {
        entry.cursor = value.event.seq;
      }
      // sessions.tail 用：回合边界与最近事件时间（跨机主叫只需轮询这几个字段）
      const tailEv = value.event;
      if (entry && tailEv) {
        entry.lastEventAt = Date.now();
        if (tailEv.type === "turn/start") entry.running = true;
        else if (tailEv.type === "turn/end") {
          entry.running = false;
          if (Number.isInteger(tailEv.seq)) entry.lastTurnEndSeq = tailEv.seq;
        }
      }
      // ⚠ 2026-09-26（目标条不显示的真因）：snapshot 的 projections 是**订阅开始那一刻**的，
      //   而 `ensureSessionFollow` 复用旧订阅就不再刷新 → 历史响应里发的是旧快照。
      //   例：会话里后来 create_goal，但订阅是建目标之前开的 → 一律发 goal:null，App 永远看不到目标条。
      //   修法：把 live 的 session/projection 合并进 entry.projections，让历史响应用最新值。
      const ev = value.event;
      if (entry && ev?.type === "session/projection" && typeof ev.key === "string" && ev.value !== undefined) {
        const p = entry.projections ?? (entry.projections = { asOfSeq: 0, values: {} });
        if (!p.values || typeof p.values !== "object") p.values = {};
        p.values[ev.key] = ev.value;
        if (Number.isInteger(ev.seq)) p.asOfSeq = ev.seq;
      }
      this.#forwardSessionEvent(sessionId, value.event);
    }
    // assistant-stream 帧不转发（手机不渲染流式碎片）
  }

  /** 旧协议 session/event 帧转发：压缩碎片 + 绿点状态跟踪。 */
  #forwardSessionEvent(sid, event) {
    if (!event || typeof event.type !== "string") return;
    const et = event.type;
    if (typeof sid === "string") {
      if (et === "turn/start") this.turnProducedResponse.delete(sid);
      else if (et === "assistant/message") this.turnProducedResponse.add(sid);
      else if (et === "turn/end") {
        if (this.turnProducedResponse.has(sid)) {
          this.completedSessions.add(sid);
          this.turnProducedResponse.delete(sid);
          this.#emitSessionFlags(); // 绿点出现：实时推帧
        }
      }
    }
    if (et === "assistant/chunk" || et === "step/start" || et === "step/end") {
      this._chunkDropped = (this._chunkDropped ?? 0) + 1;
      if (this._chunkDropped % 500 === 1) console.log("[adapter] live chunks dropped (unrendered):", this._chunkDropped);
      return;
    }
    this.relay.forwardEvent({
      sessionId: typeof sid === "string" ? sid : undefined,
      frame: { type: "session/event", sessionId: sid, event: this.#projectLiveEvent(sid, event) },
    });
  }

  /** 实时事件下行投影：剥 reasoning + 压缩工具输出（与 history 投影同口径）。 */
  #projectLiveEvent(sid, event) {
    if (event.type === "tool/result") {
      const { message, summary } = compactToolResult(
        event.data?.message,
        { sessionId: sid, seq: event?.seq, callId: event.data?.message?.source?.callId },
        (info) => this.#rememberToolFull(info),
      );
      return summary ? { ...event, data: { ...event.data, message, toolSummary: summary } } : event;
    }
    // 手机出口：把 assistant/user 消息里的本地 Markdown 图片改写成 image 块（见文件上方说明）
    return stripReasoning(rewriteLocalMarkdownImagesInEvent(event, this.sessionCwd.get(sid)));
  }

  /** 记录被截断的工具输出全文（供 toolResult.full 按需取回）。键优先 callId，其次 sessionId+seq。 */
  #rememberToolFull({ callId, seq, sessionId, text }) {
    if (typeof text !== "string" || text.length === 0) return;
    const key = typeof callId === "string" && callId
      ? `c:${callId}`
      : Number.isInteger(seq) ? `s:${typeof sessionId === "string" ? sessionId : ""}:${seq}` : null;
    if (!key || this.toolFullCache.has(key)) return;
    const bytes = Buffer.byteLength(text);
    this.toolFullCache.set(key, { text, bytes, at: Date.now() });
    this.toolFullCacheBytes += bytes;
    // LRU：最多 80 条 / 6MB，超出逐出最旧
    while (this.toolFullCache.size > 80 || this.toolFullCacheBytes > 6 * 1024 * 1024) {
      const oldest = this.toolFullCache.keys().next().value;
      if (oldest === undefined) break;
      this.toolFullCacheBytes -= this.toolFullCache.get(oldest)?.bytes ?? 0;
      this.toolFullCache.delete(oldest);
    }
  }

  /** 工具输出全文按需取回：{sessionId, callId?, seq?} → 完整文本；未命中回 not-cached。 */
  #toolResultFull(payload, requestId) {
    const { sessionId, callId, seq } = payload ?? {};
    const keys = [];
    if (typeof callId === "string" && callId) keys.push(`c:${callId}`);
    if (Number.isInteger(seq)) keys.push(`s:${typeof sessionId === "string" ? sessionId : ""}:${seq}`);
    for (const k of keys) {
      const hit = this.toolFullCache.get(k);
      if (hit) {
        // LRU 触达：移到队尾
        this.toolFullCache.delete(k);
        this.toolFullCache.set(k, hit);
        return this.relay.respond(requestId, "toolResult.full", { ok: true, data: { text: hit.text, bytes: hit.bytes } });
      }
    }
    return this.relay.respond(requestId, "toolResult.full", {
      ok: false,
      error: { code: "not-cached", message: "tool output not cached (bridge restarted or evicted); view it on the desktop" },
    });
  }

  /** $events 流：ready 记 clientId；waterfall=审批/提问；emit=会话元数据广播；cancel=他端已应答。 */
  handleRemoteEvent(value) {
    if (!value || typeof value.type !== "string") return;
    if (value.type === "ready") {
      this.eventsClientId = value.clientId ?? "";
      console.log("[dsh] $events ready, clientId:", this.eventsClientId);
      return;
    }
    if (value.type === "waterfall") return this.#handleWaterfall(value);
    if (value.type === "emit") return this.#handleEmit(value);
    if (value.type === "cancel") return this.#handleEventCancel(value);
  }

  #handleWaterfall(f) {
    const sid = typeof f.agentId === "string" ? f.agentId : undefined;
    const stash = { sessionId: sid, request: f.request ?? {} };
    if (f.event === "approval/request") {
      const p = f.request ?? {};
      // 新版 ApprovalRequestEvent 无独立 id（id 只存在于 session 的 approval/asked 事件）：
      // 用瀑布 eventId 充当展示/关联 id，并兼容手机旧字段 approvalId。
      // 帧内必须带 sessionId：App 按 frame.sessionId 过滤事件，缺了卡片不会弹出。
      const frame = {
        type: "approval/requested",
        sessionId: sid,
        id: f.eventId,
        approvalId: f.eventId,
        toolName: p.toolName,
        ...(typeof p.callId === "string" ? { callId: p.callId } : {}),
        ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
      };
      this.waterfallStash.set(f.eventId, stash);
      if (typeof sid === "string") this.#stashPending(sid, f.eventId, frame);
      this.relay.forwardEvent({ sessionId: sid, frame, rpcId: f.eventId });
    } else if (f.event === "user-questions/request") {
      const p = f.request ?? {};
      const frame = { type: "question/requested", sessionId: sid, questions: Array.isArray(p.questions) ? p.questions : [] };
      this.waterfallStash.set(f.eventId, stash);
      if (typeof sid === "string") this.#stashPending(sid, f.eventId, frame);
      this.relay.forwardEvent({ sessionId: sid, frame, rpcId: f.eventId });
    }
    // 其余 waterfall 事件（暂无）不处理
  }

  #handleEmit(f) {
    const [a, b] = Array.isArray(f.args) ? f.args : [];
    switch (f.event) {
      case "api-session/added": {
        if (a?.sessionId) {
          this.sessionMeta.set(a.sessionId, a);
          if (typeof a.cwd === "string") this.sessionCwd.set(a.sessionId, a.cwd);
        }
        this.relay.forwardEvent({ frame: { type: "host/session-added", ...(a ?? {}) } });
        return;
      }
      case "api-session/removed": {
        this.sessionFollows.delete(a);
        this.relay.forwardEvent({ frame: { type: "host/session-removed", sessionId: a } });
        return;
      }
      case "api-session/status":
        this.relay.forwardEvent({ frame: { type: "host/session-status", sessionId: a, running: b === true } });
        return;
      case "api-session/error":
        this.relay.forwardEvent({ frame: { type: "host/session-error", sessionId: a, message: String(b ?? "") } });
        return;
      case "api-session/activity":
        this.relay.forwardEvent({ frame: { type: "host/session-activity", sessionId: a, updatedAt: b } });
        return;
      default:
        return; // 其余 emit 事件不转发
    }
  }

  #handleEventCancel(f) {
    const eventId = f.eventId;
    if (typeof eventId !== "string") return;
    const stash = this.waterfallStash.get(eventId);
    this.waterfallStash.delete(eventId);
    if (!stash) return;
    const { sessionId, request } = stash;
    const isApproval = Boolean(request?.toolName);
    // 帧内带 sessionId（App 按 frame.sessionId 过滤，缺了卡片不消失）
    const frame = isApproval
      ? { type: "approval/resolved", sessionId, id: request?.id }
      : { type: "question/resolved", sessionId, rpcId: eventId };
    if (typeof sessionId === "string") this.clearPendingRequest(eventId, sessionId);
    this.relay.forwardEvent({ sessionId, frame, rpcId: eventId });
  }

  /**
   * session/control 流：队列快照/增量 → session/queue 帧（重放缓存）；
   * **投影快照/增量 → 缓存 + session/projection 帧**。
   *
   * ⚠ 2026-09-26 真因（用户报"电脑上目标已经没了，手机还看得见"）：
   *   投影更新是 **control 流**的 `projection` 帧（`{sessionId, key, value, seq}`，
   *   见 `dsh-api-session-controller/lib/types/types.d.ts` 的 `SessionControlFrame`），
   *   而这里原来只处理 `queue`，**projection 帧被直接丢掉**。
   *   于是：follow 流的 snapshot 表示"订阅那一刻"的投影（本项目里 = goal 刚建、phase=active），
   *   之后 goal 变 complete / 被清掉，手机永远收不到 → 目标条一直显示"进行中的目标"。
   *   副证：桥日志里 `live goal merged` 计数为 0（那处合并挂在 follow 流上，永远不会命中）。
   */
  handleControlFrame(value) {
    if (!value || typeof value.type !== "string") return;
    if (value.type === "baseline") {
      // 旧协议（DSH < 0.1.7）的 baseline 直接带 queues 字典；新版已删，留着兼容旧 DSH
      for (const [sid, items] of Object.entries(value.value?.queues ?? {})) this.#forwardQueue(sid, items);
      // 基线里带了**每个会话**的完整投影快照：全部登记（后面 sessions.history 就直接发新鲜值）
      for (const [sid, proj] of Object.entries(value.value?.projections ?? {})) {
        if (!proj || typeof proj !== "object") continue;
        this.sessionProjections.set(sid, {
          asOfSeq: Number.isInteger(proj.asOfSeq) ? proj.asOfSeq : 0,
          values: { ...(proj.values ?? {}) },
        });
        // ⚠ 新协议：排队数据在 `inbox` 投影里 —— 基线里也有一份，立刻补发队列帧，
        //   否则"订阅那一刻已经在排队"的消息要等下一次 inbox 变更才显示。
        if (proj.values?.inbox) this.#forwardQueue(sid, inboxToQueueItems(proj.values.inbox));
      }
      console.log("[adapter] control baseline: projections for", this.sessionProjections.size, "sessions");
      return;
    }
    if (value.type === "queue" && typeof value.sessionId === "string") {
      // 旧协议的独立队列帧（新版已无此类型；留着兼容旧 DSH）
      this.#forwardQueue(value.sessionId, value.items);
      return;
    }
    // ⚠ 2026-11-21 DSH 0.2.2-rc.5：投影增量从"一条一个 key"改成**批量帧**
    //   旧：{type:'projection', sessionId, key, value, seq}
    //   新：{type:'projection', sessionId, seq, changes:[{key, val}, …]}
    //   只认旧形状会把**所有实时投影更新静默丢掉**（任务条/队列/统计停在订阅那一刻），
    //   和 2026-09-26 丢掉 projection 帧是同一类回归。两种形状都接。
    const projected = typeof value.sessionId === "string"
      ? (Array.isArray(value.changes)
        ? value.changes.map((ch) => [ch?.key, ch && "val" in ch ? ch.val : ch?.value])
        : typeof value.key === "string"
          ? [[value.key, value.value]]
          : [])
      : [];
    if (projected.length > 0) {
      const batched = Array.isArray(value.changes);
      if (batched && !this.projectionBatchLogged) {
        this.projectionBatchLogged = true;
        console.log("[adapter] projection batch frame (rc.5+), keys:", projected.map(([k]) => k).join(","));
      }
      for (const [k, v] of projected) {
        if (typeof k !== "string") continue;
        this.#applyProjection(value.sessionId, k, v, value.seq, /* forward */ true);
        // ⚠ **2026-09-28 断链修复**：DSH `0.1.7-rc.2` 起「排队」不再是独立帧，而是 `inbox` 投影。
        //   不在这里翻译，`session/queue` 帧就**永远不会发**（`#forwardQueue` 成为死代码），
        //   手机端队列坞（`DshQueueBar`）整条不显示。
        //   实测依据：桥日志里 `session/queue` 转发恒为 0；App 侧 logcat 有 `projection key=inbox`。
        if (k === "inbox") this.#forwardQueue(value.sessionId, inboxToQueueItems(v));
      }
      return;
    }
    // ⚠ 上游每搬一次协议，这里就会**静默漏掉一条路**（2026-09-26 的 projection、2026-09-28 的 queue
    //   都是这么发现的）。未知帧类型必须留痕，且**每种只报一次**，否则会把日志刷爆。
    if (!this.warnedControlTypes.has(value.type)) {
      this.warnedControlTypes.add(value.type);
      console.warn(
        "[adapter] control frame: 未识别的类型（已忽略，只报一次）:",
        value.type,
        "keys=" + Object.keys(value).join(","),
        "sample=" + JSON.stringify(value).slice(0, 400),
      );
    }
  }

  /**
   * 登记一条投影增量（并可选转推给手机）。
   *
   * `values[key]` 存**裸值**（与 follow snapshot 的 `projections.values[key]` 同形状，
   * 因为 `sessions.history` 直接把这份快照透传给 App）；
   * 转推给 App 时套上宿主那层的 `{ver, seq, val}` 信封 —— App 的 `goalNodeOf` 就是按信封解析的。
   */
  #applyProjection(sid, key, value, seq, forward) {
    const cur = this.sessionProjections.get(sid) ?? { asOfSeq: 0, values: {} };
    // 只接受更新的帧（基线可能与 follow snapshot 交错到达）
    if (Number.isInteger(seq) && cur.asOfSeq > seq) return;
    cur.values[key] = value;
    if (Number.isInteger(seq)) cur.asOfSeq = seq;
    this.sessionProjections.set(sid, cur);

    // follow 缓存里那份快照也同步一份：history 读的是它（保留原有"snapshot 优先"的语义）
    const entry = this.sessionFollows.get(sid);
    if (entry && entry.projections) {
      if (!entry.projections.values || typeof entry.projections.values !== "object") entry.projections.values = {};
      entry.projections.values[key] = value;
      if (Number.isInteger(seq) && seq > (entry.projections.asOfSeq ?? -1)) entry.projections.asOfSeq = seq;
    }

    if (!forward) return;
    this.relay.forwardEvent({
      sessionId: sid,
      frame: {
        type: "session/projection",
        sessionId: sid,
        key,
        seq,
        value: { ver: 1, seq, val: value },
      },
    });
  }

  #forwardQueue(sid, items) {
    const frame = { type: "session/queue", sessionId: sid, items: Array.isArray(items) ? items : [] };
    // 诊断：**只报条数、不打内容**。上游每把"排队"搬一次家（2026-09-28 从独立帧搬进 `inbox` 投影），
    // 这里就会静默变成死代码 —— 这条日志是判断"帧到底有没有发出去"的唯一现场。
    console.log("[adapter] queue frame:", sid, "items=", frame.items.length);
    this.queueFrames.set(sid, frame);
    this.relay.forwardEvent({ sessionId: sid, frame });
  }

  /** workspace/follow 流：基线/增量维护工作区列表与归档集合。
   *  DSH 0.4：baseline / replace 还携带 environments（以及 pinnedSessionIds）；
   *  环境数据只保存在桥内，不改变 App 现有的 workspace.list 响应形状。 */
  handleWorkspaceFrame(value) {
    if (!value || typeof value.type !== "string") return;
    const setBaseline = (v) => {
      this.workspaceBaseline = {
        items: Array.isArray(v?.items) ? v.items : [],
        archivedSessionIds: Array.isArray(v?.archivedSessionIds) ? v.archivedSessionIds : [],
      };
      this.workspaceEnvironments = new Map(
        (Array.isArray(v?.environments) ? v.environments : [])
          .filter((e) => e && typeof e.environmentId === "string")
          .map((e) => [e.environmentId, e]),
      );
      this.pinnedSessionIds = Array.isArray(v?.pinnedSessionIds) ? [...v.pinnedSessionIds] : [];
      this.archivedSessionIds = [...this.workspaceBaseline.archivedSessionIds];
      // 基线也要转推给手机：否则刷新后只能等下一次 upsert 才有工作区数据，
      // 会话列表的项目分组会整片消失（直到某个 workspace 恰好被更新）。
      this.relay.forwardEvent({
        frame: {
          type: "host/workspace-baseline",
          items: this.workspaceBaseline.items,
          archivedSessionIds: this.workspaceBaseline.archivedSessionIds,
        },
      });
    };
    if (value.type === "baseline") {
      setBaseline(value.value);
      this.workspaceWaiterDone?.(this.workspaceBaseline);
      return;
    }
    // 0.4 的一代流里，replace 是覆盖前序状态的完整 baseline（不是新一代的开场帧）。
    if (value.type === "replace") { setBaseline(value.value); return; }
    const base = this.workspaceBaseline ?? { items: [], archivedSessionIds: [] };
    if (value.type === "upsert" && value.workspace?.workspaceId) {
      const idx = base.items.findIndex((w) => w.workspaceId === value.workspace.workspaceId);
      if (idx >= 0) base.items[idx] = value.workspace; else base.items.push(value.workspace);
      this.workspaceBaseline = base;
      // 转推给手机：会话列表按工作区分组用（新增帧类型，不改既有响应字段）
      this.relay.forwardEvent({ frame: { type: "host/workspace-changed", workspace: value.workspace } });
    } else if (value.type === "remove") {
      base.items = base.items.filter((w) => w.workspaceId !== value.workspaceId);
      this.workspaceBaseline = base;
      this.relay.forwardEvent({ frame: { type: "host/workspace-changed", removedWorkspaceId: value.workspaceId } });
    } else if (value.type === "order" && Array.isArray(value.workspaceIds)) {
      base.items.sort((a, b) => {
        const ai = value.workspaceIds.indexOf(a.workspaceId);
        const bi = value.workspaceIds.indexOf(b.workspaceId);
        return (ai < 0 ? 1e9 : ai) - (bi < 0 ? 1e9 : bi);
      });
      this.workspaceBaseline = base;
      this.relay.forwardEvent({ frame: { type: "host/workspace-order", workspaceIds: value.workspaceIds } });
    } else if (value.type === "archived" && Array.isArray(value.archivedSessionIds)) {
      base.archivedSessionIds = value.archivedSessionIds;
      this.workspaceBaseline = base;
      this.archivedSessionIds = [...value.archivedSessionIds];
      this.relay.forwardEvent({ frame: { type: "host/archived-sessions-changed", archivedSessionIds: value.archivedSessionIds } });
    } else if (value.type === "pinned" && Array.isArray(value.pinnedSessionIds)) {
      this.pinnedSessionIds = [...value.pinnedSessionIds];
    } else if (value.type === "environment" && value.environment?.environmentId) {
      this.workspaceEnvironments.set(value.environment.environmentId, value.environment);
    } else if (value.type === "environmentRemoved" && typeof value.environmentId === "string") {
      this.workspaceEnvironments.delete(value.environmentId);
    }
  }

  /** 暂存无人订阅时的提问/审批帧（客户端 events.subscribe 时重放）。 */
  #stashPending(sessionId, rpcId, frame) {
    const entry = { rpcId, payload: frame };
    const stash = this.pendingRequests.get(sessionId) ?? [];
    const idx = stash.findIndex((e) => e.rpcId === rpcId && e.payload.type === frame.type);
    if (idx >= 0) stash[idx] = entry; else stash.push(entry);
    this.pendingRequests.set(sessionId, stash);
    this.#emitSessionFlags();
  }

  /**
   * 绿点（completedSessions）/ 黄点（pendingRequests）状态变化 → 主动推一帧 host/session-flags，
   * App 不必等下一次 sessions.list 刷新即可实时更新点状态。
   * 与上次推送过的快照完全相同则不推（避免重复帧）；只增帧、不改动集合与既有响应字段。
   */
  #emitSessionFlags() {
    const completedSessionIds = [...this.completedSessions];
    const pendingSessionIds = [...this.pendingRequests.keys()];
    const snapshot = JSON.stringify({
      completedSessionIds: [...completedSessionIds].sort(),
      pendingSessionIds: [...pendingSessionIds].sort(),
    });
    if (snapshot === this.lastSessionFlags) return;
    this.lastSessionFlags = snapshot;
    this.relay.forwardEvent({
      frame: { type: "host/session-flags", completedSessionIds, pendingSessionIds },
    });
  }

  // ---- E2EE 明文策略（默认强制 + 用户显式降级）----

  /** 本机 E2EE 状态快照：响应（e2ee.state / sessions.list）与帧（host/e2ee-state）共用同一口径。 */
  #e2eeState() {
    const pin = this.e2ee?.pinState ?? {};
    return {
      // 2026-10-18：E2EE 整层停用时 e2ee === null → 明确告诉客户端"本桥不支持加密"，
      // 客户端据此隐藏入口（而不是把 require:false 误读成"可选但不加密"）。
      enabled: this.e2ee != null,
      require: this.e2ee?.require === true,
      pinned: pin.pinned === true,
      bridgeKeyId: typeof pin.bridgeKeyId === "string" ? pin.bridgeKeyId : "",
    };
  }

  /** pin/策略变化 → 推一帧 host/e2ee-state（与上次推过的快照相同则不推）。只加帧，不改任何既有帧。 */
  #emitE2eeState() {
    const state = this.#e2eeState();
    const snapshot = JSON.stringify(state);
    if (snapshot === this.lastE2eeState) return;
    this.lastE2eeState = snapshot;
    this.relay?.forwardEvent?.({ frame: { type: "host/e2ee-state", ...state } });
  }

  /**
   * §2 明文强制拒绝的判定入口（relay.decryptEnvelope 在「未建立 E2EE + 收到明文业务请求」时回调）。
   * 返回 false = 拒绝（relay 回 E2EE_REQUIRED）；true = 放行。三个条件必须**同时**满足才拒绝，
   * 任一不满足都 fail-open（宁可放明文也不把用户卡死）：
   *   ① 本机策略要求加密（e2ee-policy.json 的 require，默认 true）；
   *   ② 该客户端被确认支持新协议：上报过 appVersion 且 ≥ 0.2.21（**未知版本的老 App 一律放行**）；
   *   ③ 该 clientId 本次进程内没有被临时放行（e2ee.allowPlaintext mode=session）。
   * 控制类类型（心跳/握手/配对/e2ee.clear/e2ee.state/e2ee.allowPlaintext/transfer.deliver）
   * 在 relay 的 PLAINTEXT_TYPES 里已提前放行，根本不会走到这里。
   */
  isPlaintextAllowed(env) {
    if (!this.e2ee) return true; // 没启用 E2EE：无从要求
    // 明文判定发生在 handleRequest 之前，版本只能从当前信封读（只记在 handleRequest 会让客户端**第一条**
    // 带 appVersion 的明文请求因"版本未知"被放行）。handleRequest 入口同样会记一次（§5 契约）。
    this.#noteAppVersion(env);
    if (this.e2ee.require !== true) return true; // 用户已明确选择永久非加密（或本机不要求）
    const clientId = typeof env?.actor?.clientId === "string" ? env.actor.clientId : "";
    if (this.plaintextSessionAllowed.has(clientId)) return true;
    const version = this.clientAppVersions.get(clientId);
    if (!supportsRequireE2ee(version)) return true; // 未上报/过低/解析不出 → 老 App，放行
    return false; // 三条件全满足：拒绝明文，让 App 提示"重新配对 或 明确选择降级"
  }

  /**
   * 记住客户端上报的 appVersion（§5 版本闸门的数据来源；仅内存，桥重启即清空）。
   * 首次看到某 clientId 的版本（或版本变化）时顺手推一帧 host/e2ee-state，让 App 立刻知道本机状态。
   */
  #noteAppVersion(env) {
    const clientId = typeof env?.actor?.clientId === "string" ? env.actor.clientId : "";
    const version = env?.appVersion;
    if (!clientId || typeof version !== "string" || version === "") return;
    const prev = this.clientAppVersions.get(clientId);
    this.clientAppVersions.set(clientId, version);
    if (prev === version) return;
    this.#emitE2eeState();
  }

  /**
   * e2ee.state（明文控制面）：手机一上线就问「这台 PC 是否要求加密 / 是否已配对」。
   * 会话列表可能已被 E2EE_REQUIRED 拒掉，所以这个入口必须永远可用。
   */
  #e2eeStateRequest(payload, requestId) {
    return this.relay.respond(requestId, "e2ee.state", { ok: true, data: this.#e2eeState() });
  }

  /**
   * e2ee.allowPlaintext（明文控制面）：用户**明确选择**降级到明文。
   *  - mode="session"：只在桥内存里对该 clientId 放行明文业务请求（桥重启即失效），不清 pin、不改策略；
   *  - mode="permanent"：清 pin + setRequire(false)（落盘）——与老的 e2ee.clear 等价。
   * 人在外地（碰不到电脑面板）也能靠它自救；没有这一步，"默认强制"会变成"永久卡死"。
   */
  #e2eeAllowPlaintext(payload, requestId, env) {
    const mode = payload?.mode;
    if (mode !== "session" && mode !== "permanent") {
      return this.relay.respond(requestId, "e2ee.allowPlaintext", {
        ok: false,
        error: { code: "bad-request", message: "mode must be session | permanent" },
      });
    }
    if (!this.e2ee) {
      // E2EE 已整层停用：这是"功能不存在"，不是"用户操作失败"。
      // 回 ok 让老版本 App 静默接受（它会收到 enabled:false 并隐藏入口），避免弹错误条。
      return this.relay.respond(requestId, "e2ee.allowPlaintext", {
        ok: true,
        data: { enabled: false, mode, ...this.#e2eeState() },
      });
    }
    if (mode === "session") {
      const clientId = typeof env?.actor?.clientId === "string" ? env.actor.clientId : "";
      this.plaintextSessionAllowed.add(clientId);
      e2eeDebug(`e2ee.allowPlaintext session -> clientId=${clientId || "(none)"} 临时放行明文（不持久化）`);
      this.#emitE2eeState(); // 状态未变时会被去重掉（不改策略/不清 pin）
      return this.relay.respond(requestId, "e2ee.allowPlaintext", { ok: true, data: { mode, ...this.#e2eeState() } });
    }
    this.e2ee.clearPin();
    this.e2ee.setRequire(false);
    e2eeDebug("e2ee.allowPlaintext permanent -> pin cleared + policy require=false (persisted)");
    this.#emitE2eeState();
    return this.relay.respond(requestId, "e2ee.allowPlaintext", { ok: true, data: { mode, ...this.#e2eeState() } });
  }

  /** relay 请求入口。envelope: canonical request。 */
  async handleRequest(env) {
    const { requestId, type, payload = {} } = env;
    if (typeof requestId !== "string") return;
    // 只记「谁发什么类型」用于多设备路由诊断；**故意不打 payload** ——
    // relay 是先解密再进这里（relay.js:262），打 payload 等于把明文正文
    // （sessions.run 的消息文本、questions.respond 的选择）追写进 <stateDir>/bridge.log。
    console.log("[adapter] request:", type, "from", env.actor?.clientId ?? "?");
    // §5 版本闸门的数据来源：记住该 clientId 上报的 appVersion（决定它是否会被"明文强制拒绝"）。
    this.#noteAppVersion(env);

    if (type === "transfer.deliver") {
      // 投递指令只接受 relay 发起（relay→桥 控制面）；手机从不发此类型，拒绝伪装明文。
      if (env.actor?.role !== "relay") {
        return this.relay.respond(requestId, type, { ok: false, error: { code: "forbidden", message: "transfer.deliver is relay-only" } });
      }
      return this.#deliver(payload, requestId);
    }
    if (type === "upload.commit") return this.#commitUpload(payload, requestId);
    if (type === "toolResult.full") return this.#toolResultFull(payload, requestId);
    if (type === "attachment.resolve") return this.#resolveAttachment(payload, requestId);
    if (type === "key.exchange") return this.#keyExchange(payload, requestId, env);
    if (type === "e2ee.hello") return this.#e2eeHello(payload, requestId);
    if (type === "e2ee.clear") return this.#e2eeClear(payload, requestId);
    if (type === "e2ee.state") return this.#e2eeStateRequest(payload, requestId);
    if (type === "e2ee.allowPlaintext") return this.#e2eeAllowPlaintext(payload, requestId, env);

    if (READ_ONLY_TYPES.has(type)) return this.#read(type, payload, requestId);
    if (WRITE_TYPES.has(type)) return this.#write(type, payload, requestId);

    this.relay.respond(requestId, type, {
      ok: false,
      error: { code: "UNSUPPORTED", message: `message type '${type}' is not implemented by this bridge` },
    });
  }

  /** 取消 E2EE 配对：清 pin + setRequire(false)（等价于老的"永久非加密"入口，语义与 allowPlaintext permanent 一致）。 */
  #e2eeClear(payload, requestId) {
    // E2EE 停用：没有 pin 可清。回 ok 让老版本 App 的"取消加密"路径正常收尾（不弹错）。
    if (!this.e2ee) return this.relay.respond(requestId, "e2ee.clear", { ok: true, data: { cleared: true, enabled: false } });
    this.e2ee.clearPin();
    this.e2ee.setRequire(false); // 用户明确取消加密 = 永久非加密（否则一重启又变成"要求加密"）
    e2eeDebug("e2ee.clear -> pin cleared + policy require=false, back to legacy plaintext");
    this.#emitE2eeState();
    return this.relay.respond(requestId, "e2ee.clear", { ok: true, data: { cleared: true } });
  }

  /** E2EE 配对握手：按 pairingId 查 secret，校验 phone auth，pin 其身份公钥。 */
  #keyExchange(payload, requestId, env) {
    const { pairingId, deviceId, pub, auth } = payload ?? {};
    const fail = (code, message) =>
      this.relay.respond(requestId, "key.exchange", { ok: false, error: { code, message } });
    if (!this.e2ee) return fail("disabled", "e2ee not available");
    if (typeof pairingId !== "string" || typeof deviceId !== "string" || typeof pub !== "string" || typeof auth !== "string") {
      return fail("bad-request", "pairingId/deviceId/pub/auth required");
    }
    const r = this.e2ee.completePairing({ pairingId, deviceId, phonePubB64url: pub, authB64url: auth });
    e2eeDebug(`key.exchange pairingId=${pairingId} deviceId=${deviceId} result=${r.ok ? "ok(pinned keyId=" + r.data?.peerKeyId + ")" : "fail(" + r.error?.code + ")"}`);
    if (!r.ok) return this.relay.respond(requestId, "key.exchange", { ok: false, error: r.error });
    // 配对成功 = 端到端加密回来了：撤销该 clientId 本次进程内的「临时明文放行」。
    // 否则刚配完对的客户端仍能继续静默走明文——正是本轮要消除的行为（用户不知道自己在明文）。
    const clientId = typeof env?.actor?.clientId === "string" ? env.actor.clientId : "";
    if (this.plaintextSessionAllowed.delete(clientId)) {
      e2eeDebug(`key.exchange -> 撤销 clientId=${clientId} 的临时明文放行（配对成功）`);
    }
    // 配对成功 = 重新要求 E2EE（completePairing 内部已 setRequire(true) 并经状态钩子推帧；
    // 这里再显式推一次兜底，快照相同会被去重）。
    this.#emitE2eeState();
    return this.relay.respond(requestId, "key.exchange", { ok: true, data: r.data });
  }

  /** E2EE 每连接 hello：派生本连接密钥，回本端 keyId+cNonce。 */
  #e2eeHello(payload, requestId) {
    const fail = (code, message, data) =>
      this.relay.respond(requestId, "e2ee.hello", { ok: false, error: { code, message, ...(data ? { data } : {}) } });
    if (!this.e2ee) return fail("disabled", "e2ee not available");
    if (typeof payload?.keyId !== "string" || typeof payload?.cNonce !== "string") {
      return fail("bad-request", "keyId/cNonce required");
    }
    const hello = this.e2ee.beginConnection();
    if (!this.e2ee.establishConnection({ peerKeyIdHex: payload.keyId, peerCNonceB64url: payload.cNonce })) {
      const pin = this.e2ee.pinState ?? { pinned: this.e2ee.isPinned ?? false, bridgeKeyId: "", peerKeyId: null };
      // 错误码保持 "key-mismatch" 不变（老版 App 只认这个码，换码会让它们静默卡住、连提示都没有）；
      // 但把"为什么"放进 data：pinned=false 表示本机 E2EE 绑定已丢（重装/状态目录变化/身份文件损坏），
      // 新版 App 据此**自动丢弃过期 pin 并回退明文**，不再需要用户手动「取消加密」。
      const reason = pin.pinned ? "peer-key-changed" : "no-pin";
      const message = pin.pinned
        ? "peer keyId does not match pinned key"
        : "bridge has no E2EE pin (identity/pin lost); clear local pin and continue in plaintext, or re-pair with the ② QR";
      e2eeDebug(`e2ee.hello keyId=${payload.keyId} -> FAIL(key-mismatch reason=${reason} pinned=${pin.pinned} peer=${pin.peerKeyId} bridge=${pin.bridgeKeyId})`);
      return fail("key-mismatch", message, { reason, pinned: pin.pinned, bridgeKeyId: pin.bridgeKeyId, peerKeyId: pin.peerKeyId });
    }
    e2eeDebug(`e2ee.hello keyId=${payload.keyId} -> OK (connection keys derived)`);
    return this.relay.respond(requestId, "e2ee.hello", { ok: true, data: hello });
  }

  /**
   * Data plane 投递：从 relay 拉流下载 → 流式 SHA-256 校验 → workspace 内落盘。
   * 进度经控制面事件转发（节流 1s）。
   */
  async #deliver(payload, requestId) {
    const { transferId, fileId, name, size, sha256, targetPath } = payload ?? {};
    const fail = (code, message) =>
      this.relay.respond(requestId, "transfer.deliver", { ok: false, error: { code, message } });
    if (typeof transferId !== "string" || typeof name !== "string") {
      return fail("bad-request", "transferId/name required");
    }
    let target;
    try {
      target = resolveInRoot(this.workspaceRoot, targetPath || name);
    } catch (err) {
      return fail("bad-path", String(err?.message ?? err));
    }
    const tmp = `${target}.part-${randomUUID()}`;
    let lastProgress = 0;
    try {
      const res = await fetch(
        `${this.relay.url}/transfers/${encodeURIComponent(transferId)}/download`,
        { headers: { authorization: `Bearer ${this.relay.deviceToken}` } },
      );
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({}));
        throw new Error(`download failed: HTTP ${res.status} ${body?.error?.message ?? ""}`);
      }
      await mkdir(dirname(target), { recursive: true });
      const hash = createHash("sha256");
      const out = createWriteStream(tmp);
      let received = 0;
      for await (const chunk of res.body) {
        const buf = Buffer.from(chunk);
        hash.update(buf);
        received += buf.length;
        out.write(buf);
        const now = Date.now();
        if (now - lastProgress >= 1000) {
          lastProgress = now;
          this.relay.forwardEvent({ transferId, fileId, received, total: size }, "transfer.progress");
        }
      }
      await new Promise((r, j) => { out.end(r); out.on("error", j); });
      if (Number.isInteger(size) && received !== size) {
        throw new Error(`size mismatch: got ${received}, want ${size}`);
      }
      const digest = hash.digest("hex");
      if (sha256 && digest !== sha256) {
        throw new Error(`sha256 mismatch: got ${digest}, want ${sha256}`);
      }
      await rename(tmp, target);
      this.relay.forwardEvent({ transferId, fileId, received, total: size }, "transfer.progress");
      console.log("[adapter] deliver ok:", target);
      return this.relay.respond(requestId, "transfer.deliver", { ok: true, data: { path: target } });
    } catch (err) {
      try { await rename(tmp, `${tmp}.failed`); } catch {}
      console.error("[adapter] deliver failed:", err?.message);
      return fail("deliver-failed", String(err?.message ?? err));
    }
  }

  /**
   * Data plane 上传进会话：复核 relay 已投递落盘的文件，然后按 L1 发会话提及。
   * L2（视觉模型 image 块注入）依赖 DSH 附件公共 API 侦查结果，见 TODO 锚点。
   */
  /** 单次 session/prompt（queue 模式），带会话释放后的原位重建重试。 */
  async #promptOnce(sessionId, content) {
    const req = () => ({
      request: { requestId: randomUUID(), sessionId, mode: "queue", content },
    });
    let r = await this.dsh.unary("session/prompt", req(), { timeoutMs: 30000 });
    if (!r.ok && r.error?.code === "session/not-found") {
      // 与 sessions.run 同款重保障：DSH 释放会话后按原 cwd 原位重建再重试一次
      const cwd = this.sessionCwd.get(sessionId);
      const re = await this.dsh.unary(
        "session/create",
        { request: { sessionId, ...(cwd ? { cwd } : {}) } },
        { timeoutMs: 30000 },
      );
      if (re.ok) {
        r = await this.dsh.unary("session/prompt", req(), { timeoutMs: 30000 });
      }
    }
    return r;
  }

  async #commitUpload(payload, requestId) {
    const { transferId, name, size, targetPath, sessionId, text } = payload ?? {};
    const fail = (code, message) =>
      this.relay.respond(requestId, "upload.commit", { ok: false, error: { code, message } });
    if (typeof transferId !== "string" || typeof name !== "string") {
      return fail("bad-request", "transferId/name required");
    }
    let target;
    try {
      target = resolveInRoot(this.workspaceRoot, targetPath || name);
    } catch (err) {
      return fail("bad-path", String(err?.message ?? err));
    }
    // 复核落盘：文件必须已在 workspace 边界内，且大小一致
    let st;
    try {
      st = await stat(target);
    } catch {
      return fail("not-landed", `file not landed yet: ${target}`);
    }
    if (Number.isInteger(size) && st.size !== size) {
      return fail("size-mismatch", `size mismatch: disk ${st.size}, want ${size}`);
    }
    // 单条消息：文字与附件合并为一次 session.prompt，杜绝「两条 prompt 先后到」。
    // 图片 → 原生 image 块注入（DSH apiproxy 自动 admit 落库，text-only 模型由 DSH 降级为省略提示）；
    // 非图片 → 路径提及，任何模型可用工具读文件。
    let noticeFailed = null;
    let injectedAsImage = false;
    if (typeof sessionId === "string" && sessionId) {
      try {
        const note = `[附件已上传: ${name} → ${target}]`;
        const textBlock = {
          type: "text",
          text: typeof text === "string" && text.trim() ? `${text.trim()}\n\n${note}` : note,
        };
        let mediaType = null;
        let imageData = null;
        try {
          mediaType = sniffImageMediaType(await readFileHeader(target));
          if (mediaType) imageData = (await readFile(target)).toString("base64");
        } catch {
          mediaType = null;
        }
        if (mediaType && imageData) {
          const imageBlock = { type: "image", mediaType, data: imageData, name };
          let r = await this.#promptOnce(sessionId, [imageBlock, textBlock]);
          if (!r.ok) {
            // 图片注入失败（字节/类型不符、超限等）→ 降级为纯文本提及，并把原因带回给手机
            const imageErr = String(r.error?.message ?? JSON.stringify(r.error ?? r));
            r = await this.#promptOnce(sessionId, [textBlock]);
            if (!r.ok) noticeFailed = String(r.error?.message ?? "session.prompt failed");
            else noticeFailed = `图片注入失败（${imageErr}），已降级为文字提及`;
          } else {
            injectedAsImage = true;
          }
        } else {
          const r = await this.#promptOnce(sessionId, [textBlock]);
          if (!r.ok) noticeFailed = String(r.error?.message ?? "session.prompt failed");
        }
      } catch (err) {
        noticeFailed = String(err?.message ?? err);
      }
    }
    return this.relay.respond(requestId, "upload.commit", {
      ok: true,
      data: { path: target, noticeFailed, injectedAsImage },
    });
  }

  /** 以用户身份调用 relay REST（反向传输专用）。 */
  async #restAsUser(token, method, path, body) {
    const res = await fetch(`${this.relay.url}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.ok !== true) {
      throw new Error(`${path} failed: HTTP ${res.status} ${JSON.stringify(j.error ?? j)}`);
    }
    return j;
  }

  /** 以用户身份分块上传（反向传输）。 */
  async #chunkAsUser(token, transferId, offset, buf) {
    const res = await fetch(
      `${this.relay.url}/transfers/${encodeURIComponent(transferId)}/chunks`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          "x-chunk-offset": String(offset),
          authorization: `Bearer ${token}`,
        },
        body: new Uint8Array(buf),
      },
    );
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.ok !== true) {
      throw new Error(`chunk failed: HTTP ${res.status} ${JSON.stringify(j.error ?? j)}`);
    }
    return Number(j.data?.received ?? 0);
  }

  /**
   * 反向传输：以用户身份把字节送入 relay spool（direction=download，ready 即终态）。
   * 幂等：同 fileId 复用已 ready 的 spool。返回 transferId。
   */
  async #reverseTransferAsUser(bytes, name, targetPath) {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const token = await this.relay.userAccessToken();
    const ann = await this.#restAsUser(token, "POST", "/transfers", {
      deviceId: this.relay.deviceId,
      fileId: sha256,
      name,
      size: bytes.length,
      sha256,
      targetPath,
      direction: "download",
    });
    const transferId = ann.data.transferId;
    if (ann.data.status !== "ready" && ann.data.received < bytes.length) {
      let offset = Number(ann.data.received ?? 0);
      const chunkSize = 4 * 1024 * 1024;
      while (offset < bytes.length) {
        const end = Math.min(offset + chunkSize, bytes.length);
        offset = await this.#chunkAsUser(token, transferId, offset, bytes.subarray(offset, end));
      }
      await this.#restAsUser(token, "POST", `/transfers/${transferId}/complete`, {});
    }
    return transferId;
  }

  /**
   * Data plane 附件回显（Phase B）：手机请求桥代取 DSH 附件字节 →
   * 反向传输进 relay spool → 回 transferId。
   */
  /**
   * 附件字节回显。
   *
   * ⚠ 2026-11-09：DSH **0.2.2** 把 `session/attachment` 的请求体从 `{sessionId, attachmentId}`
   *   改成了 `{sessionId, attachment:{attachmentId, mediaType, bytes, width, height, ...}}`
   *   （strict codec，`required:["sessionId","attachment"]`）。旧请求会被 gateway 以
   *   `gateway/input-invalid` 拒掉 ⇒ 手机端所有图片都显示"加载失败"。
   *
   * 兼容策略（三个方向都兜住）：
   *   ① App 带了完整元数据 → 先发新形状；被 `input-invalid` 拒（0.2.1 老 DSH）→ 退回旧形状；
   *   ② App 只给 attachmentId（老 App）→ 先发旧形状；被拒（0.2.2）→ 从会话日志里查出该附件的
   *      元数据再发新形状；
   *   ③ 都失败 → 明确回 `attachment-unavailable`（不再静默）。
   */
  async #resolveAttachment(payload, requestId) {
    const { sessionId, attachmentId, attachment } = payload ?? {};
    const id = typeof attachment?.attachmentId === "string"
      ? attachment.attachmentId
      : (typeof attachmentId === "string" ? attachmentId : "");
    const fail = (code, message) =>
      this.relay.respond(requestId, "attachment.resolve", { ok: false, error: { code, message } });
    if (typeof sessionId !== "string" || !id) {
      return fail("bad-request", "sessionId/attachmentId required");
    }
    // 本地 Markdown 图片（DSH 0.3.0 桌面端 ![alt](本地路径) 的桥端改写）：直接读本机文件回传
    if (id.startsWith(LOCAL_IMG_PREFIX)) {
      return this.#resolveLocalMarkdownImage(sessionId, id, fail, requestId);
    }
    const num = (v) => (Number.isFinite(v) ? Number(v) : 0);
    const meta = attachment && typeof attachment.mediaType === "string" &&
      num(attachment.bytes) > 0 && num(attachment.width) > 0 && num(attachment.height) > 0
      ? {
        attachmentId: id,
        mediaType: attachment.mediaType,
        bytes: num(attachment.bytes),
        width: num(attachment.width),
        height: num(attachment.height),
        ...(typeof attachment.name === "string" && attachment.name ? { name: attachment.name } : {}),
      }
      : null;
    console.log(`[adapter] attachment.resolve ${id.slice(0, 18)}… meta=${meta ? "full" : "id-only"}`);
    const isInputInvalid = (x) =>
      !x?.ok && (x?.error?.code === "gateway/input-invalid" ||
        String(x?.error?.message ?? "").includes("boundary validation"));

    try {
      let r;
      if (meta) {
        r = await this.dsh.unary("session/attachment", { request: { sessionId, attachment: meta } }, { timeoutMs: 30000 });
        if (isInputInvalid(r)) {
          r = await this.dsh.unary("session/attachment", { request: { sessionId, attachmentId: id } }, { timeoutMs: 30000 });
        }
      } else {
        r = await this.dsh.unary("session/attachment", { request: { sessionId, attachmentId: id } }, { timeoutMs: 30000 });
        if (isInputInvalid(r)) {
          const found = await this.#findAttachmentMeta(sessionId, id);
          if (found) {
            r = await this.dsh.unary("session/attachment", { request: { sessionId, attachment: found } }, { timeoutMs: 30000 });
          }
        }
      }
      if (!r.ok || !r.value?.attachment || typeof r.value?.data !== "string") {
        return fail("attachment-unavailable", String(r.error?.message ?? "attachment not found"));
      }
      const { attachment: got, data } = r.value;
      const bytes = Buffer.from(data, "base64");
      const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
      const name = got.name || `${id}.${EXT[got.mediaType] ?? "bin"}`;
      const transferId = await this.#reverseTransferAsUser(bytes, name, `attachments/${id}`);
      return this.relay.respond(requestId, "attachment.resolve", {
        ok: true,
        data: { transferId, width: got.width, height: got.height, mediaType: got.mediaType, bytes: bytes.length },
      });
    } catch (err) {
      console.error("[adapter] attachment.resolve failed:", err?.message);
      return fail("resolve-failed", String(err?.message ?? err));
    }
  }

  /**
   * 本地 Markdown 图片字节回显：attachmentId = `local:<base64url(路径)>`。
   * 绝对路径按原样读取；相对路径按该 Session 的 cwd 解析（与 DSH 桌面端 Markdown 图片一致）。
   * 只允许图片（png/jpeg/webp/gif/bmp，按魔数判定），单张上限 25MB。
   */
  async #resolveLocalMarkdownImage(sessionId, id, fail, requestId) {
    try {
      let raw = "";
      try {
        raw = Buffer.from(id.slice(LOCAL_IMG_PREFIX.length), "base64url").toString("utf8");
      } catch {
        raw = "";
      }
      if (!raw || raw.includes("\0")) return fail("bad-request", "invalid local image id");
      const cwd = this.sessionCwd.get(sessionId) || "";
      const abs = resolveMarkdownImageAbs(raw, cwd);
      if (!abs) return fail("attachment-unavailable", "relative image path but session cwd is unknown");
      let st;
      try {
        st = await stat(abs);
      } catch {
        return fail("attachment-unavailable", `local image not found: ${basename(abs)}`);
      }
      if (!st.isFile()) return fail("attachment-unavailable", "not a file");
      if (st.size <= 0) return fail("attachment-unavailable", "empty image file");
      if (st.size > LOCAL_IMG_MAX_BYTES) {
        return fail("attachment-unavailable", `image too large (${st.size} bytes; max ${LOCAL_IMG_MAX_BYTES})`);
      }
      const head = await readFileHeader(abs, 16);
      let mediaType = sniffImageMediaType(head);
      if (!mediaType && head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) mediaType = "image/bmp";
      if (!mediaType) return fail("attachment-unavailable", "not a supported image (png/jpeg/webp/gif/bmp)");
      const bytes = await readFile(abs);
      const name = basename(abs);
      const transferId = await this.#reverseTransferAsUser(bytes, name, `local-images/${name}`);
      console.log(`[adapter] local image resolve ${name} ${bytes.length}B ${mediaType}`);
      return this.relay.respond(requestId, "attachment.resolve", {
        ok: true,
        data: { transferId, width: 0, height: 0, mediaType, bytes: bytes.length },
      });
    } catch (err) {
      console.error("[adapter] local image resolve failed:", err?.message ?? err);
      return fail("resolve-failed", String(err?.message ?? err));
    }
  }

  /**
   * DSH 0.4 的文件附件通道：把 base64 文件上传到目标 Session 的 attachment store，
   * 返回可放进同一条 session/prompt 的 `{type:"file", receiptId}` 块。
   * receipt 只属于准确的 Session（会话被重建后要重新上传）。
   */
  async uploadPromptFiles(sessionId, files) {
    if (!Array.isArray(files) || files.length === 0) return { ok: true, blocks: [] };
    if (files.length > PROMPT_FILES_MAX_COUNT) {
      return { ok: false, error: { code: "bad-request", message: `too many files: ${files.length} (max ${PROMPT_FILES_MAX_COUNT})` } };
    }
    let total = 0;
    const blocks = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!f || typeof f.name !== "string" || !f.name || typeof f.data !== "string" || !f.data) {
        return { ok: false, error: { code: "bad-request", message: `files[${i}]: name and data are required` } };
      }
      total += Buffer.byteLength(f.data, "base64");
      if (total > PROMPT_FILES_MAX_TOTAL_BYTES) {
        return { ok: false, error: { code: "file-too-large", message: `files total exceeds ${PROMPT_FILES_MAX_TOTAL_BYTES} bytes` } };
      }
      const r = await this.dsh.unary("fileUploads/upload", {
        agentId: sessionId,
        request: { data: f.data, name: f.name },
      }, { timeoutMs: 60000 });
      if (!r.ok) return { ok: false, error: r.error };
      const receiptId = r.value?.receiptId;
      if (typeof receiptId !== "string" || receiptId.length === 0) {
        return { ok: false, error: { code: "file-upload-failed", message: "fileUploads/upload returned no receiptId" } };
      }
      blocks.push({ type: "file", receiptId });
    }
    return { ok: true, blocks };
  }

  /**
   * 手机 Agent 多附件（v1.0.12）：文件已由 transfer.deliver 落盘在 workspaceRoot 里。
   * 图片 → 原生 image block；普通文件 → DSH 0.4 fileUploads/upload 的 receipt block。
   * 单次所有附件原始字节合计 ≤10 MiB（与 App 端一致）。
   */
  async uploadedAttachmentBlocks(sessionId, attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) return { ok: true, blocks: [] };
    const root = resolve(this.workspaceRoot);
    let total = 0;
    const items = [];
    for (let i = 0; i < attachments.length; i++) {
      const a = attachments[i];
      if (!a || typeof a.path !== "string" || !a.path) {
        return { ok: false, error: { code: "bad-request", message: `attachments[${i}].path is required` } };
      }
      let full; let st;
      try {
        full = resolve(a.path);
        const rel = relative(root, full);
        if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new Error("path escapes workspace root");
        st = await stat(full);
      } catch (err) {
        return { ok: false, error: { code: "attachment-unavailable", message: `attachments[${i}]: ${String(err?.message ?? err)}` } };
      }
      if (!st.isFile() || st.size === 0) {
        return { ok: false, error: { code: "attachment-unavailable", message: `attachments[${i}] is not a non-empty file` } };
      }
      total += st.size;
      if (total > PROMPT_FILES_MAX_TOTAL_BYTES) {
        return { ok: false, error: { code: "attachments-too-large", message: `attachments total exceeds ${PROMPT_FILES_MAX_TOTAL_BYTES} bytes` } };
      }
      items.push({ full, name: typeof a.name === "string" && a.name.trim() ? a.name.trim() : basename(full) });
    }
    const blocks = [];
    for (const { full, name } of items) {
      const mediaType = sniffImageMediaType(await readFileHeader(full));
      const bytes = await readFile(full);
      if (mediaType) {
        blocks.push({ type: "image", mediaType, data: bytes.toString("base64"), name });
      } else {
        const up = await this.uploadPromptFiles(sessionId, [{ name, data: bytes.toString("base64") }]);
        if (!up.ok) return up;
        blocks.push(...up.blocks);
      }
    }
    return { ok: true, blocks };
  }

  /**
   * 从会话日志里找某个 attachmentId 的元数据（老 App 只给 id 时用）。
   * 只翻最近几页（最多 4 页 × 100 条），找不到就返回 null —— 不做全量扫描。
   */
  async #findAttachmentMeta(sessionId, attachmentId) {
    try {
      const entry = await this.ensureSessionFollow(sessionId);
      let cursor = Number.isInteger(entry.cursor) ? entry.cursor : -1;
      for (let page = 0; page < 4; page++) {
        const r = await this.dsh.unary("session/events", {
          request: {
            address: this.#addressFor(sessionId),
            throughSeq: cursor,
            ...(page > 0 ? { beforeSeq: cursor } : {}),
            maxMessages: 100,
          },
        }, { timeoutMs: 30000 });
        if (!r.ok) return null;
        const records = r.value?.records ?? [];
        let minSeq = null;
        for (const rec of records) {
          const ev = rec?.event;
          if (Number.isInteger(ev?.seq) && (minSeq === null || ev.seq < minSeq)) minSeq = ev.seq;
          const found = findAttachmentInEvent(ev, attachmentId);
          if (found) return found;
        }
        if (minSeq === null) return null;
        cursor = minSeq;
        if (r.value?.hasMore !== true) return null;
      }
    } catch (err) {
      console.warn("[adapter] attachment meta lookup failed:", err?.message);
    }
    return null;
  }

  /** 丢弃 60s 未被触碰的语音分片（懒清理：每次 speech.chunk / speech.transcribe 调用时顺带跑一遍）。 */
  #pruneSpeechTransfers() {
    const now = Date.now();
    for (const [transferId, entry] of this.speechTransfers) {
      if (now - entry.at > SPEECH_TRANSFER_TTL_MS) this.speechTransfers.delete(transferId);
    }
  }

  /**
   * DSH `job/list` 是流：首帧带当前 job 集合，取到即取消订阅。
   * 仅新版桥提供；老桥对 `jobs.*` 回 UNSUPPORTED，多 Agent 工具需优雅降级。
   */
  async #jobsList(sessionId, timeoutMs = 15000) {
    return await new Promise((resolve) => {
      let handle = null;
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        try { handle?.cancel(); } catch {}
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => finish({ type: "rows", jobs: [] }), timeoutMs);
      this.mux.openStream("job/list", { request: { sessionId } }, {
        onItem: (frame) => finish(frame ?? { type: "rows", jobs: [] }),
        onError: () => finish({ type: "rows", jobs: [] }),
        onEnd: () => finish({ type: "rows", jobs: [] }),
      }).then((h) => { handle = h; }).catch(() => finish({ type: "rows", jobs: [] }));
    });
  }

  /** DSH `job/follow`：读该 job 的保留输出；**空闲 1.2s 即返回**（不阻塞到任务结束）。 */
  async #jobsFollow(sessionId, jobId, offset = 0, timeoutMs = 15000) {
    return await new Promise((resolve, reject) => {
      let handle = null;
      let done = false;
      const parts = [];
      let job = null;
      let status = null;
      let idle = null;
      const finish = (err) => {
        if (done) return;
        done = true;
        try { handle?.cancel(); } catch {}
        clearTimeout(timer);
        if (idle) clearTimeout(idle);
        if (err) reject(err);
        else resolve({ job, text: parts.join(""), status });
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      this.mux.openStream("job/follow", { request: { sessionId, jobId, ...(offset ? { offset } : {}) } }, {
        onItem: (f) => {
          if (!f || typeof f !== "object") return;
          if (idle) clearTimeout(idle);
          idle = setTimeout(() => finish(null), 1200);
          if (f.type === "opened") {
            job = f.job ?? job;
            status = job?.status ?? status;
          }
          if (typeof f.text === "string") parts.push(f.text);
          if (f.type === "settled" || f.type === "terminal") {
            status = f.job?.status ?? f.status ?? status;
            finish(null);
          }
        },
        onError: (e) => finish(new Error(e?.message ?? "job/follow failed")),
        onEnd: () => finish(null),
      }).then((h) => { handle = h; }).catch((e) => finish(e));
    });
  }

  /** 跨机轻量轮询：只回游标/运行态/最近回合结束 seq（约 100 字节），不取历史。 */
  async #sessionTail(sessionId) {
    const entry = await this.ensureSessionFollow(sessionId).catch(() => null);
    if (!entry) throw new Error("session follow unavailable");
    return {
      seq: Number.isInteger(entry.cursor) ? entry.cursor : 0,
      running: entry.running === true,
      lastTurnEndSeq: Number.isInteger(entry.lastTurnEndSeq) ? entry.lastTurnEndSeq : 0,
      lastEventAt: entry.lastEventAt || 0,
    };
  }

  async #read(type, payload, requestId) {
    switch (type) {
      case "sessions.tail": {
        const { sessionId } = payload ?? {};
        if (typeof sessionId !== "string") {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId required" } });
        }
        const tail = await this.#sessionTail(sessionId);
        return this.relay.respond(requestId, type, { ok: true, data: tail });
      }
      case "jobs.list": {
        const { sessionId } = payload ?? {};
        if (typeof sessionId !== "string") {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId required" } });
        }
        const frame = await this.#jobsList(sessionId);
        return this.relay.respond(requestId, type, { ok: true, data: { jobs: frame?.jobs ?? [] } });
      }
      case "jobs.follow": {
        const { sessionId, jobId, offset } = payload ?? {};
        if (typeof sessionId !== "string" || typeof jobId !== "string") {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId and jobId required" } });
        }
        const out = await this.#jobsFollow(sessionId, jobId, Number(offset) || 0);
        return this.relay.respond(requestId, type, { ok: true, data: out });
      }
      case "sessions.list": {
        // 归档集合来自 workspace/follow 基线（新版无 workspace/list unary）
        const ws = await this.ensureWorkspaceBaseline();
        if (ws?.archivedSessionIds) this.archivedSessionIds = ws.archivedSessionIds;
        const r = await this.dsh.unary("session/list", { _request: {} }, { timeoutMs: 30000 });
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        // 标题在 projections.values.title；提到顶层兼容手机端旧渲染
        const items = (r.value.items ?? []).map((s) => ({
          ...s,
          ...(typeof s.projections?.values?.title === "string" ? { title: s.projections.values.title } : {}),
        }));
        // 缓存 cwd/summary：session 被 DSH 释放后可用 session/create {sessionId, cwd} 原位恢复；
        // summary 供 subagent 会话构造 follow/page 地址
        for (const s of items) {
          if (typeof s.sessionId === "string") {
            this.sessionMeta.set(s.sessionId, s);
            if (typeof s.cwd === "string") this.sessionCwd.set(s.sessionId, s.cwd);
          }
        }
        // 修剪已不在列表中的会话 follow（会话被释放/移除后不再订阅其事件）
        const live = new Set(items.map((s) => s.sessionId).filter(Boolean));
        for (const [sid, entry] of this.sessionFollows) {
          if (!live.has(sid)) {
            try { entry.handle?.cancel(); } catch { /* 忽略 */ }
            this.sessionFollows.delete(sid);
          }
        }
        // 投影缓存同样修剪（control 基线只覆盖存活会话，但会话被释放后这份缓存会一直留着）
        for (const sid of [...this.sessionProjections.keys()]) {
          if (!live.has(sid)) this.sessionProjections.delete(sid);
        }
        return this.relay.respond(requestId, type, {
          ok: true,
          data: {
            sessions: items,
            archivedSessionIds: [...this.archivedSessionIds],
            // App 内提醒：绿点（完成未查看）/ 黄点（等待审批或提问）
            completedSessionIds: [...this.completedSessions],
            pendingSessionIds: [...this.pendingRequests.keys()],
            // 这份列表数据的生成时间（毫秒时间戳），供 App 显示「何时拉的」
            servedAt: Date.now(),
            // E2EE 状态（只增字段）：本机是否要求加密 / 是否已配对 / 本端身份 keyId
            e2ee: this.#e2eeState(),
          },
        });
      }
      case "sessions.history": {
        const { sessionId, beforeSeq, maxMessages } = payload;
        if (typeof sessionId !== "string") return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId is required" } });
        // 默认只取最近 20 条消息；上限 100 防止大会话打爆中继
        const capped = Math.min(Math.max(1, Number.isInteger(maxMessages) ? maxMessages : 10), 100);
        // session/events 需要真实 throughSeq（-1 恒为空页）：先用 follow 拿 cursor
        let cursor = -1;
        let projections = null;
        try {
          const entry = await this.ensureSessionFollow(sessionId);
          cursor = Number.isInteger(entry.cursor) ? entry.cursor : -1;
          projections = entry.projections ?? null;
        } catch (err) {
          console.warn("[adapter] session/follow for history failed:", err?.message ?? err);
        }
        // ⚠ 投影以 **control 流**为准（follow 的 snapshot 只代表订阅那一刻；见 #applyProjection 的说明）。
        //   两边都有时取 asOfSeq 更大的那份，避免"control 先到、follow 快照后到"把新鲜值盖回旧的。
        const liveProj = this.sessionProjections.get(sessionId);
        if (liveProj && (!projections || (liveProj.asOfSeq ?? 0) > (projections.asOfSeq ?? -1))) {
          projections = liveProj;
        }
        const t0 = Date.now();
        const r = await this.dsh.unary("session/events", {
          request: {
            address: this.#addressFor(sessionId),
            throughSeq: cursor,
            ...(Number.isInteger(beforeSeq) ? { beforeSeq } : {}),
            maxMessages: capped,
          },
        }, { timeoutMs: 60000 });
        console.log("[adapter] history unary done in", Date.now() - t0, "ms, ok=", r.ok, "records=", r.value?.records?.length);
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        // 新版 records = [{type:"event", event: SessionWireEvent}]，投影到旧 events 数组
        const events = (r.value.records ?? [])
          .filter((rec) => rec?.type === "event" && rec.event)
          .map((rec) => rec.event);
        const compacted = compactHistoryEvents(events, {
          sessionId,
          cwd: this.sessionCwd.get(sessionId),
          remember: (info) => this.#rememberToolFull(info),
        });
        // DSH 条目的 seq 在 event 信封内；补到顶层作为客户端分页游标（beforeSeq）
        const wire = compacted.map((event) => ({ event, seq: event?.seq }));
        const dropped = events.length - wire.length;
        // projections 块（sessionStats/tokenUsage/contextPressure 等）原样透传，供客户端渲染统计条
        const data = { events: wire, hasMore: r.value.hasMore === true };
        if (projections) data.projections = projections;
        const size = JSON.stringify(data).length;
        console.log("[adapter] history compacted:", wire.length, "events (dropped", dropped, "chunks),", size, "bytes");
        const ts = Date.now();
        this.relay.respond(requestId, type, { ok: true, data });
        console.log("[adapter] history response sent in", Date.now() - ts, "ms");
        return;
      }
      case "events.subscribe": {
        const { sessionId } = payload;
        if (typeof sessionId !== "string") return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId is required" } });
        if (!this.subscribed.has(sessionId)) this.subscribed.set(sessionId, new Set());
        // 订阅即打开该会话的 session/follow 流（snapshot 记游标，后续事件转发手机）
        this.ensureSessionFollow(sessionId).catch((err) => {
          console.warn("[adapter] session/follow on subscribe failed:", err?.message ?? err);
        });
        this.relay.respond(requestId, type, { ok: true, data: { subscriptionId: sessionId } });
        // 重放未应答的提问/审批（帧到达时无人订阅 → 暂存；现在有人订阅了 → 补发）
        const stash = this.pendingRequests.get(sessionId);
        if (stash?.length) {
          console.log("[adapter] replaying", stash.length, "pending request(s) to session", sessionId);
          for (const { rpcId, payload: p } of stash) {
            this.relay.forwardEvent({ sessionId, frame: p, rpcId });
          }
        }
        // 重放最近一次收件箱快照（排队信息条状态）
        const q = this.queueFrames.get(sessionId);
        if (q) {
          this.relay.forwardEvent({ sessionId, frame: q });
        }
        return;
      }
      case "events.unsubscribe": {
        const { sessionId } = payload;
        if (typeof sessionId === "string") this.subscribed.delete(sessionId);
        return this.relay.respond(requestId, type, { ok: true, data: {} });
      }
      case "session.models": {
        const { sessionId } = payload;
        if (typeof sessionId !== "string") return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId is required" } });
        // DSH 0.4.0：模型目录只走 models/catalog（旧 session/modelCatalog 已移除）。
        const r = await this.dsh.unary("models/catalog", {}, { timeoutMs: 30000 });
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        // v2 ModelCatalog {default, routableProviders, groups, failures} → App 期望的 {current, routable, groups, failures}
        const c = r.value ?? {};
        return this.relay.respond(requestId, type, {
          ok: true,
          data: {
            current: c.default,
            routable: Array.isArray(c.routableProviders) && c.routableProviders.includes(c.default?.provider),
            groups: Array.isArray(c.groups) ? c.groups : [],
            failures: Array.isArray(c.failures) ? c.failures : [],
          },
        });
      }
      case "commands.list": {
        const { sessionId } = payload;
        if (typeof sessionId !== "string") return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId is required" } });
        const r = await this.dsh.unary("commands/list", { agentId: sessionId }, { timeoutMs: 30000 });
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        return this.relay.respond(requestId, type, { ok: true, data: { commands: r.value } });
      }
      case "workspace.list": {
        // 工作区列表：新建会话选目录 + 会话列表按项目分组用。
        // ⚠ 基线迟到时**不能报错**（一次刷新就丢掉全部分组，直到某个 workspace 被 upsert 才回来）：
        //   最多等 3s；仍未到 → 回空列表 + pending:true，App 先渲染，等 host/workspace-baseline 帧补齐。
        const ws = await Promise.race([
          this.ensureWorkspaceBaseline(),
          new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
        ]);
        if (!ws) {
          return this.relay.respond(requestId, type, {
            ok: true,
            data: { items: [], archivedSessionIds: [], pending: true },
          });
        }
        return this.relay.respond(requestId, type, { ok: true, data: ws });
      }
      case "host.listDirectory": {
        // 直接读本机文件系统（DSH 部署常挂 native 目录选择器，远程 browse API 不可用）。
        // 与 DSH browse 语义一致：只返回子目录（含目录符号链接），最多 1000 条。
        const home = homedir();
        const target = resolve(payload?.path ?? home);
        try {
          const dir = await opendir(target);
          const names = [];
          // for await 完成后 Node 会自动关闭目录句柄；不要再手动 close（否则抛 ERR_DIR_CLOSED）
          for await (const dirent of dir) {
            if (dirent.isDirectory() || dirent.isSymbolicLink()) names.push(dirent.name);
          }
          names.sort((a, b) => a.localeCompare(b));
          const entries = [];
          let truncated = false;
          for (const name of names) {
            let enterable = false;
            try {
              const st = await stat(join(target, name));
              enterable = st.isDirectory();
            } catch { /* 损坏的符号链接等：跳过 */ }
            if (!enterable) continue;
            if (entries.length >= 1000) { truncated = true; break; }
            entries.push({ name, path: join(target, name), hidden: name.startsWith(".") });
          }
          return this.relay.respond(requestId, type, {
            ok: true,
            data: { path: target, home, crumbs: ancestryCrumbs(target), entries, truncated },
          });
        } catch (error) {
          return this.relay.respond(requestId, type, {
            ok: false,
            error: { code: "directory-unreadable", message: `cannot list ${target}: ${error?.message ?? error}`, details: {} },
          });
        }
      }
      case "host.listDrives": {
        // 「此电脑」层级：本机探测存在的盘符
        const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
        const results = await Promise.all(letters.map(async (letter) => {
          try {
            const st = await stat(`${letter}:\\`);
            return st.isDirectory() ? `${letter}:\\` : null;
          } catch {
            return null;
          }
        }));
        const drives = results.filter(Boolean);
        return this.relay.respond(requestId, type, { ok: true, data: { drives } });
      }
      case "speech.status": {
        // 语音转写可用性：把「PC 没装/没开语音」与「PC 内部故障」区分开，
        // App 只看 available/reason，无需解析 DSH 的 gateway/* 错误码。
        try {
          const r = await this.dsh.unary("speech/catalog", {}, { timeoutMs: 5000 });
          if (r.ok) {
            return this.relay.respond(requestId, type, { ok: true, data: { available: true, catalog: r.value } });
          }
          if (SPEECH_NOT_MOUNTED_CODES.has(r.error?.code)) {
            return this.relay.respond(requestId, type, { ok: true, data: { available: false, reason: "not-mounted" } });
          }
          return this.relay.respond(requestId, type, { ok: true, data: { available: true, reason: "error", error: r.error } });
        } catch (err) {
          // 网络/超时等异常同样不能把整个请求打成失败：按「PC 内部故障」上报。
          return this.relay.respond(requestId, type, {
            ok: true,
            data: { available: true, reason: "error", error: { code: "internal", message: String(err?.message ?? err) } },
          });
        }
      }
      case "speech.chunk": {
        // 语音分片：App 把录音切成 base64 分片逐片送上来，桥按 transferId 暂存，转写时按 index 拼回。
        const { transferId, index, data } = payload ?? {};
        if (typeof transferId !== "string" || transferId === "" || !Number.isInteger(index) || index < 0 || !isCanonicalBase64(data)) {
          return this.relay.respond(requestId, type, {
            ok: false,
            error: { code: "bad-request", message: "transferId, a non-negative integer index and canonical base64 data are required" },
          });
        }
        this.#pruneSpeechTransfers();
        const buf = Buffer.from(data, "base64");
        const existing = this.speechTransfers.get(transferId);
        const projected = (existing?.bytes ?? 0) - (existing?.chunks.get(index)?.length ?? 0) + buf.length;
        if (projected > SPEECH_MAX_TRANSFER_BYTES) {
          // 超限：**不写入**（保留原有分片），App 收到明确错误后可换更短的音频重来。
          return this.relay.respond(requestId, type, {
            ok: false,
            error: { code: "too-large", message: `speech transfer exceeds ${SPEECH_MAX_TRANSFER_BYTES} bytes` },
          });
        }
        const entry = existing ?? { chunks: new Map(), bytes: 0, at: Date.now() };
        entry.chunks.set(index, buf);
        entry.bytes = projected;
        entry.at = Date.now();
        this.speechTransfers.set(transferId, entry);
        return this.relay.respond(requestId, type, { ok: true, data: { received: entry.bytes } });
      }
      case "speech.transcribe": {
        // 按 index 拼回分片 → 校验 WAV 头 → 调 DSH 转写。无论成败，这个 transfer 都从内存中删除。
        // totalChunks 只是 App 侧提示，桥不强制校验（缺失分片由 WAV 头/长度校验兜底）。
        const { transferId, providerId, language } = payload ?? {};
        if (typeof transferId !== "string" || transferId === "") {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "transferId is required" } });
        }
        this.#pruneSpeechTransfers();
        const entry = this.speechTransfers.get(transferId);
        this.speechTransfers.delete(transferId);
        if (!entry || entry.chunks.size === 0 || entry.bytes === 0) {
          return this.relay.respond(requestId, type, {
            ok: false,
            error: { code: "no-transfer", message: "no audio chunks for this transfer (expired or never uploaded)" },
          });
        }
        const indices = [...entry.chunks.keys()].sort((a, b) => a - b);
        // 分片必须从 0 连续：缺片时静默拼出来的 WAV 头仍然合法、但内容是错的，
        // 这种"看起来成功、转写结果却是乱的"必须挡在送模型之前。
        for (let i = 0; i < indices.length; i++) {
          if (indices[i] !== i) {
            return this.relay.respond(requestId, type, {
              ok: false,
              error: { code: "missing-chunk", message: `audio chunk ${i} is missing (expired or dropped)` },
            });
          }
        }
        const buf = Buffer.concat(indices.map((i) => entry.chunks.get(i)));
        const isWav = buf.length > 44
          && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 // "RIFF"
          && buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45; // "WAVE"
        if (!isWav) {
          return this.relay.respond(requestId, type, {
            ok: false,
            error: { code: "bad-audio", message: "reassembled audio is not a WAV (need RIFF/WAVE, > 44 bytes)" },
          });
        }
        try {
          const r = await this.dsh.unary("speech/transcribe", {
            request: {
              audioBase64: buf.toString("base64"),
              ...(typeof providerId === "string" && providerId ? { providerId } : {}),
              ...(typeof language === "string" && language ? { language } : {}),
            },
          }, { timeoutMs: 120000 });
          if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
          return this.relay.respond(requestId, type, { ok: true, data: r.value });
        } catch (err) {
          return this.relay.respond(requestId, type, {
            ok: false,
            error: { code: "transcribe-failed", message: String(err?.message ?? err) },
          });
        }
      }
      default:
        return this.relay.respond(requestId, type, { ok: false, error: { code: "UNSUPPORTED", message: type } });
    }
  }

  async #write(type, payload, requestId) {
    switch (type) {
      case "jobs.kill": {
        const { sessionId, jobId, reason } = payload ?? {};
        if (typeof sessionId !== "string" || typeof jobId !== "string") {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId and jobId required" } });
        }
        const r = await this.dsh.unary("job/kill", {
          request: { sessionId, jobId, ...(typeof reason === "string" && reason ? { reason } : {}) },
        }, { timeoutMs: 15000 });
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        return this.relay.respond(requestId, type, { ok: true, data: r.value ?? {} });
      }
      case "sessions.markSeen": {
        // 清除「完成未查看」标记（绿点）：手机端打开会话后调用
        const { sessionId } = payload ?? {};
        if (typeof sessionId === "string") {
          this.completedSessions.delete(sessionId);
          this.#emitSessionFlags(); // 绿点消失：实时推帧
        }
        return this.relay.respond(requestId, type, { ok: true, data: { accepted: true } });
      }
      case "sessions.create": {
        // workspaceId（优先）或 cwd。cwd 路径先尝试注册/解析工作区：
        // web 端只按工作区分组（workspace.sessionIds），cwd-only 会话必然落「未分组」——
        // workspace.create 对已存在目录幂等（不 mkdir），成功后用 workspaceId 建会话即可
        // 既在指定目录运行、又被归入同名工作区；注册失败则回退纯 cwd（功能不受影响）。
        // 盘符根目录（D:\）DSH 无法作为项目目录（EPERM），跳过注册直接让 DSH 报错；
        // 为本次新建的工作区在会话创建失败时回滚，避免留下孤儿工作区。
        const requestedCwd = typeof payload?.cwd === "string" ? payload.cwd : undefined;
        const requestedWs = typeof payload?.workspaceId === "string" ? payload.workspaceId : undefined;
        let createPayload;
        let createdWorkspaceForCwd;
        if (requestedWs) {
          createPayload = { workspaceId: requestedWs };
        } else if (requestedCwd) {
          const isDriveRoot = /^[A-Za-z]:[\\/]$/.test(requestedCwd);
          if (isDriveRoot) {
            createPayload = { cwd: requestedCwd };
          } else {
            const w = await this.dsh.unary("workspace/create", { request: { path: requestedCwd } }, { timeoutMs: 30000 });
            if (w.ok) {
              createPayload = { workspaceId: w.value.workspace.workspaceId };
              if (w.value.created) createdWorkspaceForCwd = w.value.workspace.workspaceId;
              console.log("[adapter] sessions.create: cwd mapped to workspace", w.value.workspace.workspaceId, "(created:", w.value.created + ")", "for", requestedCwd);
            } else {
              console.warn("[adapter] sessions.create: workspace/create failed, falling back to cwd:", w.error?.message);
              createPayload = { cwd: requestedCwd };
            }
          }
        } else {
          createPayload = {};
        }
        const r = await this.dsh.unary("session/create", { request: createPayload });
        if (!r.ok) {
          if (createdWorkspaceForCwd) {
            const d = await this.dsh.unary("workspace/delete", { request: { workspaceId: createdWorkspaceForCwd } }, { timeoutMs: 30000 }).catch(() => ({ ok: false }));
            console.log("[adapter] sessions.create: rolled back workspace", createdWorkspaceForCwd, "after session/create failure:", d.ok ? "ok" : (d.error?.message ?? "unreachable"));
          }
          return this.relay.respond(requestId, type, { ok: false, error: r.error });
        }
        console.log("[adapter] created session:", r.value?.sessionId, "payload:", JSON.stringify(createPayload));
        return this.relay.respond(requestId, type, { ok: true, data: r.value });
      }
      case "host.createDirectory": {
        const { path, name } = payload ?? {};
        if (typeof path !== "string" || typeof name !== "string" || name.trim() === "" || /[/\\]/.test(name)) {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "path and a single-segment name are required" } });
        }
        const target = join(resolve(path), name.trim());
        try {
          await mkdir(target);
          return this.relay.respond(requestId, type, { ok: true, data: { path: target } });
        } catch (error) {
          return this.relay.respond(requestId, type, {
            ok: false,
            error: {
              code: error?.code === "EEXIST" ? "directory-exists" : "directory-create-failed",
              message: `cannot create ${target}: ${error?.message ?? error}`,
              details: {},
            },
          });
        }
      }
      case "sessions.run": {
        const { sessionId, content, files, attachments } = payload ?? {};
        if (typeof sessionId !== "string" || !Array.isArray(content) || content.length === 0) {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId and content are required" } });
        }
        // ⚠ 斜杠命令路由：恰好一个 text 块且以 / 开头 → commands/execute（实测 session.prompt 不会自动执行）
        const isSlash = content.length === 1 && content[0]?.type === "text" && typeof content[0].text === "string" && content[0].text.trim().startsWith("/");
        const fileInputs = Array.isArray(files) ? files : [];
        const attachmentInputs = Array.isArray(attachments) ? attachments : [];
        if (isSlash && (fileInputs.length > 0 || attachmentInputs.length > 0)) {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "attachments/files cannot be used with slash commands" } });
        }
        // ★★ 2026-09-29：**requestId 只 mint 一次**（原来写在 `run()` 里），并**随响应回传给 App**。
        //
        //   两个原因：
        //   ① **重试会换 id**：`session/not-found` 时会再调一次 `run()`，原来的写法等于把同一条消息
        //      变成两条不同身份的消息（DSH 侧的 `source.rpcId` 也跟着变）。
        //   ② **更要紧**：这个 id **从来不回传** ⇒ App 手里没有身份 ⇒ 只能按**文本**做去重，
        //      用户连发 "3"/"1"/"2" 这类短文本时必然失配 ⇒ **排队消息被渲染两次**。
        //      DSH 会把这个 id 作为 `source.rpcId` 写进**持久的 `user/message`** ⇒ 精确配对是可行的。
        //   官方同构：`beginSubmission()` 铸造身份 → `prompt(..., requestId)`（见 dsh-api-session-controller）。
        //   ⚠ 斜杠命令走 `commands/execute`，**没有 prompt 回声** ⇒ 回传 null（App 退回旧行为）。
        const promptId = randomUUID();
        const makeExtraBlocks = async () => {
          const blocks = [];
          if (attachmentInputs.length > 0) {
            const a = await this.uploadedAttachmentBlocks(sessionId, attachmentInputs);
            if (!a.ok) return a;
            blocks.push(...a.blocks);
          }
          if (fileInputs.length > 0) {
            const up = await this.uploadPromptFiles(sessionId, fileInputs);
            if (!up.ok) return up;
            blocks.push(...up.blocks);
          }
          return { ok: true, blocks };
        };
        let extra = await makeExtraBlocks();
        if (!extra.ok) return this.relay.respond(requestId, type, { ok: false, error: extra.error });
        let promptContent = [...extra.blocks, ...content];
        const promptTimeout = attachmentInputs.length + fileInputs.length > 0 ? 120_000 : 30_000;
        const run = () => isSlash
          ? this.dsh.unary("commands/execute", { agentId: sessionId, line: content[0].text.trim(), submittedAttachments: [] }, { timeoutMs: 30000 })
          : this.dsh.unary("session/prompt", { request: { requestId: promptId, sessionId, mode: "queue", content: promptContent } }, { timeoutMs: promptTimeout });
        let r = await run();
        if (!r.ok && r.error?.code === "session/not-found") {
          // DSH 释放了该会话（空白会话被清理或 host 重启）：用原 id + 原 cwd 原位重建/恢复后重试一次
          console.log("[adapter] session-not-found on run; re-ensuring session", sessionId);
          const cwd = this.sessionCwd.get(sessionId);
          const re = await this.dsh.unary("session/create", { request: { sessionId, ...(cwd ? { cwd } : {}) } }, { timeoutMs: 30000 });
          if (!re.ok) {
            return this.relay.respond(requestId, type, { ok: false, error: r.error });
          }
          // receipt 属于旧 Agent；重建同一 sessionId 后必须重新上传文件（图片块也一起重建）
          extra = await makeExtraBlocks();
          if (!extra.ok) return this.relay.respond(requestId, type, { ok: false, error: extra.error });
          promptContent = [...extra.blocks, ...content];
          r = await run();
        }
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        // ★ 2026-09-29：把 `promptId` 一并回传（App 用它把"乐观气泡"与 DSH 回声的 `source.rpcId` 精确配对）。
        //   ⚠ 纯增量：App 原来完全不读 `data`（只判 `ok`）⇒ 老 App 收到也不会变，无兼容问题。
        //   ⚠ `r.value` 若不是对象（有的端点回原始值），退化成 `{ promptId }`，别把非对象展开炸掉。
        //   ⚠ 斜杠命令没有 prompt 回声 ⇒ 回 null，App 退回旧的文本去重。
        const runValue = r.value && typeof r.value === "object" && !Array.isArray(r.value) ? r.value : {};
        return this.relay.respond(requestId, type, { ok: true, data: { ...runValue, promptId: isSlash ? null : promptId } });
      }
      case "sessions.rename": {
        const { sessionId, title } = payload ?? {};
        if (typeof sessionId !== "string" || typeof title !== "string" || title.trim() === "") {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId and non-blank title are required" } });
        }
        const r = await this.dsh.unary("session/rename", { request: { sessionId, title: title.trim() } }, { timeoutMs: 30000 });
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        return this.relay.respond(requestId, type, { ok: true, data: r.value });
      }
      case "sessions.fork": {
        const { sessionId } = payload ?? {};
        if (typeof sessionId !== "string") {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId is required" } });
        }
        // 默认分叉点 = 最后完成的轮次（DSH atSeq 省略语义）
        const r = await this.dsh.unary("session/fork", { request: { sessionId } }, { timeoutMs: 60000 });
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        return this.relay.respond(requestId, type, { ok: true, data: r.value });
      }
      case "sessions.archive": {
        const { sessionId } = payload ?? {};
        if (typeof sessionId !== "string") {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId is required" } });
        }
        const r = await this.dsh.unary("workspace/archiveSession", { request: { sessionId } }, { timeoutMs: 30000 });
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        if (Array.isArray(r.value?.archivedSessionIds)) this.archivedSessionIds = r.value.archivedSessionIds;
        return this.relay.respond(requestId, type, { ok: true, data: r.value });
      }
      case "sessions.updateQueue": {
        // 排队消息管理（web 端语义）：edit 改文本 / remove 删除 / steer 提升为插话（仅运行中、仅 next-turn 项）
        const { sessionId, itemId, action } = payload ?? {};
        if (typeof sessionId !== "string" || typeof itemId !== "string" || typeof action !== "object" || action === null) {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId, itemId and action are required" } });
        }
        if (!["edit", "remove", "steer"].includes(action.kind)) {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "action.kind must be edit | remove | steer" } });
        }
        const wireAction = action.kind === "edit"
          ? { kind: "edit", content: (Array.isArray(action.content) ? action.content : []).map((b) => ({ type: "text", text: String(b?.text ?? "") })) }
          : { kind: action.kind };
        const r = await this.dsh.unary("session/updateQueue", { request: { sessionId, itemId, action: wireAction } }, { timeoutMs: 30000 });
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        return this.relay.respond(requestId, type, { ok: true, data: r.value });
      }
      case "sessions.interrupt": {
        const { sessionId } = payload ?? {};
        const r = await this.dsh.unary("session/cancel", { request: { sessionId } }, { timeoutMs: 30000 });
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        return this.relay.respond(requestId, type, { ok: true, data: r.value });
      }
      case "sessions.steer": {
        // 中途介入：对运行中的会话插入引导消息（mode=steer）
        const { sessionId, content, files, attachments } = payload ?? {};
        if (!Array.isArray(content) || content.length === 0) {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "content is required" } });
        }
        const fileInputs = Array.isArray(files) ? files : [];
        const attachmentInputs = Array.isArray(attachments) ? attachments : [];
        const makeExtraBlocks = async () => {
          const blocks = [];
          if (attachmentInputs.length > 0) {
            const a = await this.uploadedAttachmentBlocks(sessionId, attachmentInputs);
            if (!a.ok) return a;
            blocks.push(...a.blocks);
          }
          if (fileInputs.length > 0) {
            const up = await this.uploadPromptFiles(sessionId, fileInputs);
            if (!up.ok) return up;
            blocks.push(...up.blocks);
          }
          return { ok: true, blocks };
        };
        let extra = await makeExtraBlocks();
        if (!extra.ok) return this.relay.respond(requestId, type, { ok: false, error: extra.error });
        let promptContent = [...extra.blocks, ...content];
        const promptTimeout = attachmentInputs.length + fileInputs.length > 0 ? 120_000 : 30_000;
        const req = () => ({ request: { requestId: randomUUID(), sessionId, mode: "steer", content: promptContent } });
        let r = await this.dsh.unary("session/prompt", req(), { timeoutMs: promptTimeout });
        if (!r.ok && r.error?.code === "session/not-found") {
          const cwd = this.sessionCwd.get(sessionId);
          const re = await this.dsh.unary("session/create", { request: { sessionId, ...(cwd ? { cwd } : {}) } }, { timeoutMs: 30000 });
          if (!re.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
          // receipt 属于旧 Agent；重建同一 sessionId 后必须重新上传文件
          extra = await makeExtraBlocks();
          if (!extra.ok) return this.relay.respond(requestId, type, { ok: false, error: extra.error });
          promptContent = [...extra.blocks, ...content];
          r = await this.dsh.unary("session/prompt", req(), { timeoutMs: promptTimeout });
        }
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        return this.relay.respond(requestId, type, { ok: true, data: r.value });
      }
      case "session.selectModel": {
        const { sessionId, provider, model, reasoningEffort } = payload ?? {};
        if (typeof sessionId !== "string" || typeof provider !== "string" || typeof model !== "string") {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId/provider/model are required" } });
        }
        const r = await this.dsh.unary("session/selectModel", {
          request: {
            sessionId, provider, model,
            ...(typeof reasoningEffort === "string" ? { reasoningEffort } : {}),
          },
        }, { timeoutMs: 30000 });
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        return this.relay.respond(requestId, type, { ok: true, data: r.value });
      }
      case "commands.execute": {
        // DSH 斜杠命令（/plan、/permission 等）走 commands/execute 通道
        const { sessionId, line } = payload ?? {};
        if (typeof sessionId !== "string" || typeof line !== "string" || !line.startsWith("/")) {
          return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "sessionId and line (starting with /) are required" } });
        }
        const r = await this.dsh.unary("commands/execute", { agentId: sessionId, line, submittedAttachments: [] }, { timeoutMs: 30000 });
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        return this.relay.respond(requestId, type, { ok: true, data: r.value });
      }
      case "approvals.respond": {
        const { approvalId, outcome, rpcId, sessionId } = payload ?? {};
        if (!rpcId) return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "rpcId (waterfall eventId) is required" } });
        // 新版审批：$events/result 上报瀑布监听器返回值（'allowed-once' | 'rejected'）
        const value = outcome === "rejected" ? "rejected" : "allowed-once";
        const r = await this.#answerEvent(rpcId, value);
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        if (typeof sessionId === "string") this.clearPendingRequest(rpcId, sessionId);
        return this.relay.respond(requestId, type, { ok: true, data: { accepted: true } });
      }
      case "questions.respond": {
        const { sessionId, answer, rpcId, cancel } = payload ?? {};
        if (!rpcId) return this.relay.respond(requestId, type, { ok: false, error: { code: "bad-request", message: "rpcId (waterfall eventId) is required" } });
        // cancel=true：跳过整个提问批次（全部问题回空选中，等价旧语义 ok:false + cancelled）
        let value = answer;
        if (cancel) {
          const stash = this.waterfallStash.get(rpcId);
          const questions = Array.isArray(stash?.request?.questions) ? stash.request.questions : [];
          value = { answers: questions.map((q) => ({ id: q?.id, selected: [] })) };
        }
        const r = await this.#answerEvent(rpcId, value);
        if (!r.ok) return this.relay.respond(requestId, type, { ok: false, error: r.error });
        if (typeof sessionId === "string") this.clearPendingRequest(rpcId, sessionId);
        return this.relay.respond(requestId, type, { ok: true, data: { accepted: true } });
      }
      default:
        return this.relay.respond(requestId, type, { ok: false, error: { code: "UNSUPPORTED", message: type } });
    }
  }

  /** $events 瀑布应答：经 $events/result unary 回报监听器返回值。 */
  async #answerEvent(eventId, value) {
    if (!this.eventsClientId) {
      return { ok: false, error: { code: "events-unavailable", message: "$events stream not ready (no clientId)" } };
    }
    return this.dsh.unary("$events/result", {
      clientId: this.eventsClientId,
      eventId,
      outcome: { kind: "result", value },
    }, { timeoutMs: 30000 });
  }

  /** 应答成功后清除对应的暂存请求（question/requested 或 approval/requested）。 */
  clearPendingRequest(rpcId, sessionId) {
    const stash = this.pendingRequests.get(sessionId);
    if (!stash) return;
    const kept = stash.filter((e) => e.rpcId !== rpcId);
    if (kept.length) this.pendingRequests.set(sessionId, kept); else this.pendingRequests.delete(sessionId);
    this.waterfallStash.delete(rpcId);
    this.#emitSessionFlags(); // 黄点消失：实时推帧
  }

  // 端点用点号名、payload 裸传；事件走 events.mux/host；审批/提问走 /api/respond。




















}
