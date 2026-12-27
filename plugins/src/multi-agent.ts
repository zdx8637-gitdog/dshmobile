/**
 * 跨机协作（多 Agent）——P1b：只读工具。
 *
 * ⚠ 设计约束（用户拍板）：
 *  - **默认关闭**：`~/.dsh-mobile/multi-agent.json` 存在且 `{enabled:true}` 才安装；
 *  - 关闭时：不注册工具、不发请求、不建定时器 —— 对现有桥/App 零影响；
 *  - 只新增工具，不改动插件既有的任何代码路径。
 *
 * 依赖的既有设施（都不改动）：
 *  - relay `GET /devices`（用户 JWT）
 *  - relay `POST /devices/:id/rpc`（需服务端 `REMOTE_RPC=on`）
 *  - `~/.dsh-mobile/session.json` 的 access/refresh token（与 App/桥同一份）
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

type Deps = { stateDir: string; log: (msg: string) => void };

type SessionFile = { accessToken?: string; refreshToken?: string; username?: string };

const TIMEOUT_MS = 15_000;

function readJson(file: string): any | null {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function loadSession(stateDir: string): SessionFile | null {
  return readJson(path.join(stateDir, "session.json"));
}

function saveSession(stateDir: string, s: SessionFile): void {
  try {
    writeFileSync(path.join(stateDir, "session.json"), JSON.stringify(s));
  } catch {
    /* 写不进去就只在内存用；下次刷新再说 */
  }
}

function relayFromConfig(stateDir: string): string {
  const cfg = readJson(path.join(stateDir, "config.json"));
  const url = typeof cfg?.relay?.url === "string" ? cfg.relay.url : typeof cfg?.relayUrl === "string" ? cfg.relayUrl : "";
  return String(url).replace(/\/$/, "");
}

// ---------- 图片附件（agent_run images 参数） ----------
// DSH `session/prompt` 的 image 块：{type:"image", mediaType, data(base64), name?}，只接受 png/jpeg/webp/gif。
// 跨机时 base64 走 relay RPC JSON：relay/nginx 对 /devices 放宽到 16MB；这里再设单张/合计上限。
const IMAGE_MIME_SNIFFERS: Array<{ mime: string; match: (b: Buffer) => boolean }> = [
  { mime: "image/png", match: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mime: "image/jpeg", match: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: "image/webp", match: (b) => b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP" },
  { mime: "image/gif", match: (b) => b.length > 6 && /^GIF8[79]a$/.test(b.toString("ascii", 0, 6)) },
];
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGES_TOTAL_BYTES = 9 * 1024 * 1024;
const MAX_IMAGES_COUNT = 5;
const MAX_FILES_COUNT = 5;
const MAX_FILES_TOTAL_BYTES = 10 * 1024 * 1024;
/** files 与 images 共用同一调用预算，保证 base64 JSON 不越过 relay /devices 16 MiB 的请求体上限。 */
const MAX_ATTACHMENTS_TOTAL_BYTES = 10 * 1024 * 1024;
const ATTACHMENT_RPC_TIMEOUT_MS = 120_000;

/** 按魔数识别图片类型（不信任文件名/扩展名）。 */
function sniffImageMime(buf: Buffer): string | null {
  for (const s of IMAGE_MIME_SNIFFERS) if (s.match(buf)) return s.mime;
  return null;
}

/** 读取本机图片（本地文件路径或 data:image/...;base64,...）→ DSH image 内容块。
 *  ⚠ 路径解析在调用方这台电脑上；建议传绝对路径，相对路径按插件进程 cwd 解析。 */
function loadImageBlocks(images: unknown): Array<{ type: "image"; mediaType: string; data: string; name?: string }> {
  if (images === undefined || images === null) return [];
  const list = Array.isArray(images) ? images : [images];
  if (list.length === 0) return [];
  if (list.length > MAX_IMAGES_COUNT) throw new Error(`too many images: ${list.length} (max ${MAX_IMAGES_COUNT})`);
  const blocks: Array<{ type: "image"; mediaType: string; data: string; name?: string }> = [];
  let total = 0;
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    if (typeof raw !== "string" || !raw.trim()) {
      throw new Error(`images[${i}] must be a non-empty local file path or data:image/...;base64,...`);
    }
    const spec = raw.trim();
    let bytes: Buffer;
    let name = `image-${i + 1}`;
    if (/^data:image\//i.test(spec)) {
      const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(spec);
      if (!m) throw new Error(`images[${i}]: unsupported data URL (expect data:image/...;base64,...)`);
      bytes = Buffer.from(m[2], "base64");
    } else {
      const file = path.resolve(spec);
      let st;
      try {
        st = statSync(file);
      } catch {
        throw new Error(`images[${i}]: file not found: ${file}`);
      }
      if (!st.isFile()) throw new Error(`images[${i}]: not a file: ${file}`);
      if (st.size > MAX_IMAGE_BYTES) {
        throw new Error(`images[${i}]: ${path.basename(file)} is ${st.size} bytes; max ${MAX_IMAGE_BYTES} bytes per image`);
      }
      bytes = readFileSync(file);
      name = path.basename(file);
    }
    if (bytes.length === 0) throw new Error(`images[${i}]: empty image`);
    if (bytes.length > MAX_IMAGE_BYTES) {
      throw new Error(`images[${i}]: ${name} is ${bytes.length} bytes; max ${MAX_IMAGE_BYTES} bytes per image`);
    }
    const mediaType = sniffImageMime(bytes);
    if (!mediaType) throw new Error(`images[${i}]: ${name} is not a supported image (png/jpeg/webp/gif)`);
    total += bytes.length;
    if (total > MAX_IMAGES_TOTAL_BYTES) {
      throw new Error(`images total too large: ${total} bytes (max ${MAX_IMAGES_TOTAL_BYTES}); resize/compress first`);
    }
    blocks.push({ type: "image", mediaType, data: bytes.toString("base64"), name });
  }
  return blocks;
}

/** 读取本机普通文件 → DSH 0.4 `fileUploads/upload` 的请求块（base64 + name）。
 *  路径解析在调用方电脑上；只接受本地路径。每个文件由目标机桥上传到同一 Session 的附件库，
 *  取得 receiptId 后再并入 session/prompt（见 bridge/adapter.js uploadPromptFiles）。 */
type FileUploadPayload = { name: string; data: string; bytes: number };
function loadFileUploads(files: unknown): FileUploadPayload[] {
  if (files === undefined || files === null) return [];
  const list = Array.isArray(files) ? files : [files];
  if (list.length === 0) return [];
  if (list.length > MAX_FILES_COUNT) throw new Error(`too many files: ${list.length} (max ${MAX_FILES_COUNT})`);
  const out: FileUploadPayload[] = [];
  let total = 0;
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    if (typeof raw !== "string" || !raw.trim()) {
      throw new Error(`files[${i}] must be a non-empty local file path`);
    }
    const file = path.resolve(raw.trim());
    let st;
    try { st = statSync(file); } catch { throw new Error(`files[${i}]: file not found: ${file}`); }
    if (!st.isFile()) throw new Error(`files[${i}]: not a file: ${file}`);
    if (st.size === 0) throw new Error(`files[${i}]: empty file: ${file}`);
    total += st.size;
    if (total > MAX_FILES_TOTAL_BYTES) {
      throw new Error(`files total too large: ${total} bytes (max ${MAX_FILES_TOTAL_BYTES})`);
    }
    const bytes = readFileSync(file);
    out.push({ name: path.basename(file), data: bytes.toString("base64"), bytes: bytes.length });
  }
  return out;
}

/** 一次调用所有附件（images + files）的原始字节；上限由调用方传入，默认两者共享 10 MiB。 */
function checkAttachmentBudget(imageBlocks: Array<{ data: string }>, fileUploads: FileUploadPayload[]): void {
  const imageBytes = imageBlocks.reduce((n, b) => n + Buffer.byteLength(b.data, "base64"), 0);
  const fileBytes = fileUploads.reduce((n, f) => n + f.bytes, 0);
  if (imageBytes + fileBytes > MAX_ATTACHMENTS_TOTAL_BYTES) {
    throw new Error(`attachments total too large: ${imageBytes + fileBytes} bytes (max ${MAX_ATTACHMENTS_TOTAL_BYTES}); images and files share this budget`);
  }
}

/** 带 refresh 的 JSON 请求：401 时用 refreshToken 换一次再重试。 */
async function relayJson(
  stateDir: string,
  base: string,
  pathname: string,
  init: { method?: string; body?: unknown } = {},
  log?: (msg: string) => void,
  timeoutMs = TIMEOUT_MS,
): Promise<any> {
  const session = loadSession(stateDir);
  let token = session?.accessToken ?? "";
  const doFetch = async (bearer: string) => {
    const res = await fetch(base + pathname, {
      method: init.method ?? "GET",
      headers: {
        "content-type": "application/json",
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res;
  };

  let res = await doFetch(token);
  if (res.status === 401 && session?.refreshToken) {
    try {
      const rf = await fetch(base + "/auth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken: session.refreshToken }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const rj = await rf.json().catch(() => null);
      const next = rj?.data;
      if (rf.ok && next?.accessToken) {
        token = next.accessToken;
        saveSession(stateDir, {
          accessToken: next.accessToken,
          refreshToken: next.refreshToken ?? session.refreshToken,
          username: session.username,
        });
        log?.("multi-agent: access token refreshed");
        res = await doFetch(token);
      }
    } catch (err: any) {
      log?.(`multi-agent: token refresh failed: ${err?.message ?? err}`);
    }
  }

  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!res.ok) {
    const msg = json?.error?.message ?? json?.message ?? text.slice(0, 200);
    const err = new Error(`${pathname} -> HTTP ${res.status}: ${msg}`);
    (err as any).status = res.status;
    throw err;
  }
  return json;
}

/** 把桥返回的会话列表映射成模型好读的字段（兼容 title 在 projections.values.title）。 */
function mapSessions(raw: any[]): Array<Record<string, unknown>> {
  return (Array.isArray(raw) ? raw : []).map((s: any) => {
    const values = s?.projections?.values ?? {};
    const title =
      (typeof values.title === "string" && values.title) ||
      (typeof s?.title === "string" && s.title) ||
      "(未命名)";
    return {
      sessionId: String(s?.sessionId ?? ""),
      title,
      /** 项目所在文件夹：新建会话/复用会话都要靠它 */
      cwd: typeof s?.cwd === "string" ? s.cwd : "",
      running: s?.running === true,
      updatedAt: typeof s?.updatedAt === "number" ? s.updatedAt : 0,
    };
  });
}

/** 从会话历史里取最后一条 assistant 文本（副 Agent 的"最终报告"）。
 *  ⚠ 桥下行的事件是**信封** `{ event: {type,data}, seq }`，不是扁平 `{type,data}`。 */
/** 最终 assistant 消息的模型结束原因（max-tokens = 输出触顶，报告可能被截断）。 */
function assistantFinishKind(items: any[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const e = items[i]?.event ?? items[i];
    if (e?.type !== "assistant/message") continue;
    const stream = e?.data?.stream;
    if (!Array.isArray(stream)) continue;
    for (let j = stream.length - 1; j >= 0; j--) {
      const chunk = stream[j]?.chunk;
      if (chunk?.type === "finish") return String(chunk?.reason?.kind ?? "stop");
    }
  }
  return "stop";
}

function lastAssistantText(items: any[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const e = items[i]?.event ?? items[i];
    if (e?.type !== "assistant/message") continue;
    const content = e?.data?.message?.content ?? e?.data?.content;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return "";
}

/** 跨机能力默认**开启**；只有显式写 `{"enabled":false}` 才关闭。 */
export function crossMachineEnabled(stateDir: string): boolean {
  const cfgPath = path.join(stateDir, "multi-agent.json");
  if (!existsSync(cfgPath)) return true;
  try {
    return readJson(cfgPath)?.enabled !== false;
  } catch {
    return true;
  }
}

export function setCrossMachineEnabled(stateDir: string, enabled: boolean): void {
  try {
    writeFileSync(path.join(stateDir, "multi-agent.json"), JSON.stringify({ enabled }));
  } catch (err: any) {
    /* 写不进去时下次启动仍按旧状态；调用方负责提示 */
    void err;
  }
}

let installed = false;
const disposers: Array<() => void> = [];

/** 注销全部跨机工具（面板"关闭"或插件卸载时调用）。 */
export function disposeMultiAgent(): void {
  for (const d of disposers.splice(0)) {
    try {
      d();
    } catch {
      /* 单个 dispose 失败不影响其它 */
    }
  }
  installed = false;
}

export function isMultiAgentInstalled(): boolean {
  return installed;
}

export function installMultiAgent(ctx: any, deps: Deps): boolean {
  if (installed) return true;
  if (!crossMachineEnabled(deps.stateDir)) return false;

  /** relay 地址**调用时**再读：插件启动时配置可能还没保存（YC 实测踩过这个坑）。 */
  const currentRelayUrl = () => {
    let fromToggle = "";
    try {
      const f = path.join(deps.stateDir, "multi-agent.json");
      if (existsSync(f)) fromToggle = String(readJson(f)?.relayUrl || "");
    } catch {
      /* 坏文件忽略 */
    }
    return String(fromToggle || relayFromConfig(deps.stateDir) || "").replace(/\/$/, "");
  };
  const requireRelay = () => {
    const u = currentRelayUrl();
    if (!u) throw new Error("relay URL 未配置：请先在插件面板保存 relay 地址");
    return u;
  };

  /** 一次跨机 RPC（relay 代理 → 桥），统一超时与错误。 */
  const rpc = (deviceId: string, type: string, payload: unknown = {}, timeoutMs = 20_000): Promise<any> =>
    relayJson(
      deps.stateDir,
      requireRelay(),
      `/devices/${encodeURIComponent(deviceId)}/rpc`,
      { method: "POST", body: { type, payload, timeoutMs } },
      deps.log,
      timeoutMs,
    );

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** 幂等键 → jobId（进程内；插件重启后失效，符合 MVP 预期）。 */
  const idem = new Map<string, string>();

  const install = (c: any) => {
    try {
      const tools = c?.get?.("tools") ?? c?.tools;
      // ⚠ cordis 服务属性的直接访问受 inject 约束（`ctx.jobs` 未注入会抛 "cannot get property"）；
      //   这里统一用 `c.get("jobs")` 取句柄。
      const jobs = c?.get?.("jobs") ?? c?.jobs;
      /** 用于软超时提醒主 Agent。⚠ `c.get(name)` 也受 inject 约束：未注入时抛错，
       *  所以必须 try/catch —— agents 只是增强项，不能让它拖垮整个工具注册。 */
      let agents: any;
      try {
        agents = c?.get?.("agents") ?? c?.agents;
      } catch {
        agents = undefined;
      }
      if (!tools?.register) {
        deps.log("multi-agent: tools service unavailable; tools not installed");
        return;
      }
      if (!jobs?.start) {
        deps.log("multi-agent: jobs service unavailable; agent_run not installed");
      }
      /** 统一登记 disposer，面板关闭时能整体注销。 */
      const reg = (def: any) => {
        const d = tools.register(def);
        disposers.push(d);
        return d;
      };

      /** 按 deviceId 或唯一 label 找电脑。 */
      async function resolveComputerDevice(wanted: string): Promise<any> {
        const devJson = await relayJson(deps.stateDir, requireRelay(), "/devices", {}, deps.log);
        const devices: any[] = Array.isArray(devJson?.data) ? devJson.data : [];
        const byId = devices.find((d) => String(d?.id ?? d?.deviceId) === wanted);
        const byLabel = devices.filter((d) => String(d?.label ?? "").toLowerCase() === wanted.toLowerCase());
        const device = byId ?? (byLabel.length === 1 ? byLabel[0] : null);
        if (!device) throw new Error(`computer not found or ambiguous: ${wanted}`);
        return device;
      }

      /** 手机 App 同款会话设置：`/permission` 预设 + `session/selectModel` 模型选择。 */
      async function applySessionSettings(
        deviceId: string,
        sessionId: string,
        opts: { permission?: string; model?: string; reasoningEffort?: string },
        append?: (s: string) => void,
      ): Promise<void> {
        if (opts.permission) {
          const r = unwrap(
            await rpc(deviceId, "commands.execute", { sessionId, line: `/permission ${opts.permission}` }, 30_000),
          );
          if (r?.result?.kind && r.result.kind !== "success") {
            throw new Error(`permission preset failed: ${JSON.stringify(r.result)}`);
          }
          append?.(`[permission] ${opts.permission}\n`);
        }
        if (opts.model) {
          const cat = unwrap(await rpc(deviceId, "session.models", { sessionId }, 20_000));
          const groups: any[] = cat?.groups ?? [];
          let provider = "";
          for (const g of groups) {
            for (const m of g?.models ?? []) {
              if (String(m?.id) === opts.model) provider = String(g?.id ?? g?.provider ?? "");
            }
          }
          if (!provider) throw new Error(`model not found on remote: ${opts.model}`);
          await rpc(
            deviceId,
            "session.selectModel",
            {
              sessionId,
              provider,
              model: opts.model,
              ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
            },
            20_000,
          );
          append?.(`[model] ${provider}/${opts.model}${opts.reasoningEffort ? ` effort=${opts.reasoningEffort}` : ""}\n`);
        }
      }

      reg({
        name: "computers_list",
        description:
          "List the computers (DSH hosts) under this relay account, with online status. Use the returned deviceId or label as the `computer` argument of other cross-machine tools.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        output: { schema: { type: "array" }, render: (_a: any, v: any) => [{ type: "text", text: JSON.stringify(v) }] },
        execute: async () => {
          const j = await relayJson(deps.stateDir, requireRelay(), "/devices", {}, deps.log);
          const list = Array.isArray(j?.data) ? j.data : [];
          return list.map((d: any) => ({
            deviceId: String(d?.id ?? d?.deviceId ?? ""),
            label: String(d?.label ?? ""),
            platform: String(d?.platform ?? ""),
            status: String(d?.status ?? ""),
            lastSeenAt: d?.lastSeenAt ?? null,
          }));
        },
      });

      reg({
        name: "sessions_list",
        description:
          "List conversations of one of this account's computers. Pass `computer` as a deviceId (preferred) or a unique label from computers_list.",
        parameters: {
          type: "object",
          properties: {
            computer: { type: "string", description: "deviceId or unique computer label" },
            limit: { type: "number", description: "Max sessions to return (default 50, newest first)" },
          },
          required: ["computer"],
        },
        output: { schema: { type: "object" }, render: (_a: any, v: any) => [{ type: "text", text: JSON.stringify(v) }] },
        execute: async (args: any) => {
          const wanted = String(args?.computer ?? "").trim();
          if (!wanted) throw new Error("computer is required");

          const devJson = await relayJson(deps.stateDir, requireRelay(), "/devices", {}, deps.log);
          const devices: any[] = Array.isArray(devJson?.data) ? devJson.data : [];
          const byId = devices.find((d) => String(d?.id ?? d?.deviceId) === wanted);
          const byLabel = devices.filter((d) => String(d?.label ?? "").toLowerCase() === wanted.toLowerCase());
          const device = byId ?? (byLabel.length === 1 ? byLabel[0] : null);
          if (!device) {
            const labels = devices.map((d) => `${String(d?.label ?? "")}(${String(d?.id ?? "")})`);
            throw new Error(
              byLabel.length > 1
                ? `computer label "${wanted}" is ambiguous; use deviceId: ${labels.join(", ")}`
                : `computer not found: ${wanted}; available: ${labels.join(", ")}`,
            );
          }
          const deviceId = String(device.id ?? device.deviceId);

          const j = await relayJson(
            deps.stateDir,
            requireRelay(),
            `/devices/${encodeURIComponent(deviceId)}/rpc`,
            { method: "POST", body: { type: "sessions.list", payload: {}, timeoutMs: 15_000 } },
            deps.log,
          );
          // relay 包裹：{ok,data:{ok,data:{sessions}}}；兼容桥直接返回 {ok,data}
          const inner = j?.data ?? j;
          const all = mapSessions(inner?.data?.sessions ?? inner?.sessions ?? []);
          const limitRaw = Number(args?.limit);
          const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, limitRaw)) : 50;
          all.sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt));
          return {
            computer: { deviceId, label: String(device.label ?? "") },
            total: all.length,
            sessions: all.slice(0, limit),
          };
        },
      });

      reg({
        name: "agent_run",
        description:
          "Run a prompt on another computer of this account as a background job and collect that conversation's final answer. Supports attaching local images via `images` and local files via `files` (files ≤10 MiB; images+files shared ≤10 MiB budget). Returns a jobId; when the job settles you get a completion notice — read the report with job_output.",
        parameters: {
          type: "object",
          properties: {
            computer: { type: "string", description: "deviceId or unique computer label" },
            prompt: { type: "string", description: "Instruction for the remote agent" },
            images: {
              type: "array",
              items: { type: "string" },
              description:
                "Optional: images to attach to the prompt. Each item is a local file path on THIS computer (absolute recommended) or a data:image/...;base64,... URL. Formats: png/jpeg/webp/gif; up to 5 images, ≤8 MB each, ≤9 MB total. The remote session receives native image blocks (text+image in one prompt).",
            },
            files: {
              type: "array",
              items: { type: "string" },
              description:
                "Optional: up to 5 local files to attach to this prompt. Each item is a local file path on THIS computer (absolute recommended). The remote session receives native file attachments via DSH fileUploads. Total files ≤10 MiB; images + files together share the same 10 MiB budget. Use images for images; ordinary files only here.",
            },
            sessionId: { type: "string", description: "Reuse this conversation; omit to create a new one (cwd required)" },
            cwd: { type: "string", description: "Project folder for a new conversation" },
            permission: {
              type: "string",
              enum: ["read-only", "workspace-write", "danger-full-access"],
              description:
                "Optional: switch the session's permission preset before dispatch (danger-full-access avoids approval prompts; only for trusted machines)",
            },
            model: {
              type: "string",
              description: "Optional: select the session's model before dispatch (model id from the remote catalog)",
            },
            reasoningEffort: {
              type: "string",
              description: "Optional: reasoning effort id to pair with model selection",
            },
            idemKey: {
              type: "string",
              description: "Idempotency key: the same key returns the existing job instead of dispatching again",
            },
            softTimeoutMs: {
              type: "number",
              description:
                "Soft timeout in ms (default 30 min). When reached the job keeps running and the main agent gets a notice to check in, then decides to keep waiting or call job_kill.",
            },
            depth: {
              type: "number",
              description:
                "Chain depth (default 0). Remote agents must pass depth+1 when they delegate again; values above 3 are refused.",
            },
            chain: {
              type: "string",
              description:
                "Comma-separated deviceId:sessionId entries already visited in this delegation chain; a target already present is refused.",
            },
          },
          required: ["computer", "prompt"],
        },
        output: { schema: { type: "object" }, render: (_a: any, v: any) => [{ type: "text", text: JSON.stringify(v) }] },
        execute: async (args: any, exec: any) => {
          const wanted = String(args?.computer ?? "").trim();
          const prompt = String(args?.prompt ?? "").trim();
          if (!wanted || !prompt) throw new Error("computer and prompt are required");
          // 图片在本机（调用方）读取并编码；校验失败直接拒绝调用，不建会话/不派活
          const imageBlocks = loadImageBlocks(args?.images);
          const fileUploads = loadFileUploads(args?.files);
          checkAttachmentBudget(imageBlocks, fileUploads);
          const reuse = typeof args?.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : "";
          const cwd = typeof args?.cwd === "string" ? args.cwd.trim() : "";
          const permission = ["read-only", "workspace-write", "danger-full-access"].includes(String(args?.permission ?? ""))
            ? String(args.permission)
            : "";
          if (args?.permission && !permission) throw new Error(`invalid permission: ${String(args.permission)}`);
          const model = typeof args?.model === "string" ? args.model.trim() : "";
          const reasoningEffort = typeof args?.reasoningEffort === "string" ? args.reasoningEffort.trim() : "";
          if (!reuse && !cwd) throw new Error("provide sessionId (reuse) or cwd (create)");
          // 软超时：只用于"提醒主 Agent 来看"，不终止任务（agent 本身可能有长任务）
          const softTimeoutMs = Math.min(
            Math.max(Number(args?.softTimeoutMs) || 1_800_000, 10_000),
            86_400_000,
          );

          const device = await resolveComputerDevice(wanted);
          const deviceId = String(device.id ?? device.deviceId);
          // 防环：depth 上限 3；目标已在 chain 里则拒绝
          const depth = Math.max(0, Math.floor(Number(args?.depth) || 0));
          if (depth > 3) throw new Error("multi-agent chain depth limit reached (max 3)");
          const chainKeys = String(args?.chain ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          const targetKey = `${deviceId}:${reuse || "new"}`;
          if (chainKeys.includes(targetKey) || chainKeys.includes(`${deviceId}:new`)) {
            throw new Error(
              `multi-agent cycle detected: ${targetKey} already in chain (${chainKeys.join(",")})`,
            );
          }

          const owner = String(exec?.agent?.id ?? "");
          if (!owner) throw new Error("no owning session for the background job");

          // 并发上限：每个主会话同时最多 2 个 remote-agent job
          try {
            const active = (jobs.list?.(owner) ?? []).filter(
              (j: any) =>
                String(j.kind) === "remote-agent" &&
                ["running", "stopping"].includes(String(j.status)),
            );
            if (active.length >= 2) {
              throw new Error(
                `too many active remote jobs for this session (max 2): ${active
                  .map((j: any) => String(j.id))
                  .join(", ")}`,
              );
            }
          } catch (err: any) {
            if (/too many active/.test(String(err?.message ?? err))) throw err;
          }

          // 幂等：同 idemKey 且任务仍存活 → 返回原 jobId，避免重复派发把远端跑两遍
          const idemKey = typeof args?.idemKey === "string" ? args.idemKey.trim() : "";
          if (idemKey) {
            const prev = idem.get(idemKey);
            if (prev) {
              let alive = false;
              try {
                alive = (jobs.list?.(owner) ?? []).some((j: any) => String(j.id) === prev);
              } catch {
                alive = false;
              }
              if (alive) {
                return {
                  jobId: prev,
                  reused: true,
                  computer: { deviceId, label: String(device.label ?? "") },
                  sessionId: null,
                  files: fileUploads.length,
                };
              }
              idem.delete(idemKey);
            }
          }
          let activeSid = reuse;
          /** 新建会话的 id 是异步创建回来的；resolve 后 execute 可以把它直接返回给调用方
           *  （sessionId 是之后 agent_steer 的必需入参，不能等 job 跑完才知道）。 */
          let noteSessionReady: ((sid: string) => void) | null = null;
          const sessionReady = new Promise<string>((resolve) => {
            noteSessionReady = resolve;
          });

          let jobIdRef = "";
          const jobId = jobs.start({
            owner,
            kind: "remote-agent",
            label: `remote-agent → ${String(device.label ?? deviceId)}`,
            run: (handle: any) => {
              const ac = new AbortController();
              const done = (async () => {
                try {
                  if (!activeSid) {
                    const cj = await rpc(deviceId, "sessions.create", { cwd });
                    const innerC = cj?.data ?? cj;
                    activeSid = String(innerC?.data?.sessionId ?? innerC?.sessionId ?? "");
                    if (!activeSid) throw new Error("sessions.create returned no sessionId");
                    noteSessionReady?.(activeSid);
                    handle.append(`[session] ${activeSid} (${cwd})\n`);
                  } else {
                    handle.append(`[session] reuse ${activeSid}\n`);
                  }
                  // 可选：派活前切换权限预设 / 模型（与手机 App 的会话设置同源）
                  if (permission || model) {
                    await applySessionSettings(
                      deviceId,
                      activeSid,
                      { permission, model, reasoningEffort },
                      (s) => handle.append(s),
                    );
                  }
                  // 基线：复用会话时历史里可能已有旧回复 → 只认 seq 大于基线的新消息
                  const baseHistory = await rpc(deviceId, "sessions.history", {
                    sessionId: activeSid,
                    maxMessages: 1,
                  }).catch(() => null);
                  const innerB = baseHistory?.data ?? baseHistory;
                  const baseEvents: any[] = innerB?.data?.events ?? innerB?.events ?? [];
                  const baseSeq = baseEvents.reduce((m, e) => Math.max(m, Number(e?.seq) || 0), 0);

                  const chainEntry = `${deviceId}:${activeSid}`;
                  const marker =
                    `\n\n[multi-agent] depth=${depth + 1} chain=${[...chainKeys, chainEntry].join(",")}` +
                    `\n（若你要继续派活给其它电脑，请把本行原样传给 agent_run 的 depth/chain 参数）`;
                  if (imageBlocks.length > 0) handle.append(`[images] ${imageBlocks.length} attached\n`);
                  if (fileUploads.length > 0) {
                    handle.append(`[files] ${fileUploads.length} attached: ${fileUploads.map((f) => f.name).join(", ")}\n`);
                  }
                  await rpc(
                    deviceId,
                    "sessions.run",
                    {
                      sessionId: activeSid,
                      content: [...imageBlocks, { type: "text", text: prompt + marker }],
                      ...(fileUploads.length > 0
                        ? { files: fileUploads.map(({ name, data }) => ({ name, data })) }
                        : {}),
                    },
                    imageBlocks.length + fileUploads.length > 0 ? ATTACHMENT_RPC_TIMEOUT_MS : 20_000,
                  );
                  handle.append("[dispatch] accepted; waiting for turn to finish…\n");

                  const dispatchedAt = Date.now();
                  let softNotified = false;
                  let consecutiveErrors = 0;
                  let tailSupported = true;

                  /** 回合结束后取一次历史，解析最终报告；未结束返回 null。 */
                  const finishFromHistory = async (maxMessages: number): Promise<any | null> => {
                    const hj = await rpc(deviceId, "sessions.history", {
                      sessionId: activeSid,
                      maxMessages,
                    });
                    const innerH = hj?.data ?? hj;
                    const events: any[] = innerH?.data?.events ?? innerH?.events ?? [];
                    const fresh = events.filter((e) => Number(e?.seq) > baseSeq);
                    const endItem = [...fresh].reverse().find((e) => (e?.event ?? e)?.type === "turn/end");
                    if (!endItem) {
                      const partial = lastAssistantText(fresh);
                      if (partial) {
                        handle.updateProgress(`running; last: ${partial.slice(0, 60).replace(/\s+/g, " ")}`);
                      }
                      return null;
                    }
                    const endEv = endItem?.event ?? endItem;
                    const reason = String(endEv?.data?.reason?.kind ?? "unknown");
                    const report = lastAssistantText(fresh);
                    const finish = assistantFinishKind(fresh);
                    if (report) {
                      handle.append("\n" + report);
                      // 全文落盘：job_output 是一次性消费，主 Agent 可再按 offset/limit 读文件
                      try {
                        const dir = path.join(deps.stateDir, "reports");
                        mkdirSync(dir, { recursive: true });
                        const saved = path.join(dir, `${jobIdRef || "job"}.md`);
                        writeFileSync(saved, report);
                        handle.append(
                          `\n[report] chars=${report.length} finish=${finish} saved=${saved}\n`,
                        );
                      } catch {
                        handle.append(`\n[report] chars=${report.length} finish=${finish}\n`);
                      }
                      if (finish === "max-tokens") {
                        handle.append(
                          "⚠ 模型输出达到上限（finish=max-tokens），报告可能在句子中间被截断；建议让副 Agent 分多条发送或写文件。\n",
                        );
                      }
                    }
                    if (reason === "completed") {
                      if (!report) handle.append("\n(本轮没有文本回复)\n");
                      return { status: "completed" };
                    }
                    return { status: "failed", detail: `turn-${reason}` };
                  };

                  // 优先 sessions.tail（约 100 字节/次）；老桥不支持时退回历史轮询（10s / 6 条）。
                  while (true) {
                    if (ac.signal.aborted) {
                      await rpc(deviceId, "sessions.interrupt", { sessionId: activeSid }).catch(() => {});
                      return { status: "failed", detail: "cancelled" };
                    }
                    if (!softNotified && Date.now() - dispatchedAt >= softTimeoutMs) {
                      softNotified = true;
                      const softLabel =
                        softTimeoutMs >= 60_000
                          ? `${Math.round(softTimeoutMs / 60_000)} 分钟`
                          : `${Math.round(softTimeoutMs / 1000)} 秒`;
                      handle.updateProgress(`soft timeout after ${softLabel}; still running`);
                      try {
                        const ownerAgent = agents?.get?.(owner);
                        if (ownerAgent?.inject) {
                          ownerAgent.inject({
                            id: randomUUID(),
                            role: "user",
                            content: [
                              {
                                type: "text",
                                text: `[remote-agent] 远端任务已运行超过 ${softLabel}，仍在进行（会话 ${activeSid}）。你可以继续等待，或调用 job_kill 取消。`,
                              },
                            ],
                            source: { kind: "multi-agent", form: "notice" },
                          });
                        } else {
                          handle.append(`[soft-timeout] ${softLabel} elapsed; still running\n`);
                        }
                      } catch (err: any) {
                        handle.append(`[soft-timeout] notify failed: ${String(err?.message ?? err)}\n`);
                      }
                    }

                    if (tailSupported) {
                      try {
                        const tail = unwrap(await rpc(deviceId, "sessions.tail", { sessionId: activeSid }, 15000));
                        if (
                          tail?.error?.code === "UNSUPPORTED" ||
                          /not implemented|UNSUPPORTED/i.test(String(tail?.error?.message ?? ""))
                        ) {
                          tailSupported = false;
                          handle.append("[tail] remote bridge does not support sessions.tail; fallback to history polling\n");
                        } else {
                          consecutiveErrors = 0;
                          const endSeq = Number(tail?.lastTurnEndSeq) || 0;
                          const tailSeq = Number(tail?.seq) || 0;
                          // 快回合可能在订阅前就结束：seq 前进且已空闲时也校一次历史
                          const maybeDone =
                            endSeq > baseSeq || (tail?.running === false && tailSeq > baseSeq);
                          if (maybeDone) {
                            const res = await finishFromHistory(12);
                            if (res) return res;
                          }
                          await sleep(3000);
                          continue;
                        }
                      } catch (err: any) {
                        consecutiveErrors += 1;
                        const msg = String(err?.message ?? err);
                        const offline = /device is offline|HTTP 409/i.test(msg);
                        handle.updateProgress(`${offline ? "device offline" : "tail error"} x${consecutiveErrors}; waiting`);
                        if (consecutiveErrors >= 15) {
                          return { status: "failed", detail: `remote-unreachable: ${msg}` };
                        }
                        await sleep(3000);
                        continue;
                      }
                    }

                    // 老桥兜底：10 秒一次、6 条消息
                    await sleep(10000);
                    try {
                      const res = await finishFromHistory(6);
                      if (res) return res;
                      consecutiveErrors = 0;
                    } catch (err: any) {
                      consecutiveErrors += 1;
                      const msg = String(err?.message ?? err);
                      if (consecutiveErrors >= 15) {
                        return { status: "failed", detail: `remote-unreachable: ${msg}` };
                      }
                    }
                  }
                } catch (err: any) {
                  noteSessionReady?.("");
                  return { status: "failed", detail: String(err?.message ?? err) };
                }
              })();
              return {
                cancel: () => {
                  ac.abort();
                  if (activeSid) rpc(deviceId, "sessions.interrupt", { sessionId: activeSid }).catch(() => {});
                },
                done,
              };
            },
          });

          jobIdRef = String(jobId);
          if (idemKey) idem.set(idemKey, String(jobId));
          let knownSid = activeSid;
          if (!knownSid) {
            // jobs.start 同步调用 run() 后立即返回：此时新会话还在 await rpc("sessions.create")。
            // 等它最多 8 秒，把 sessionId 一并交回主 Agent（否则它拿不到可 steer 的目标）。
            knownSid = await new Promise<string>((resolve) => {
              const timer = setTimeout(() => resolve(""), 8000);
              void sessionReady.then((sid) => {
                clearTimeout(timer);
                resolve(sid);
              });
            });
          }
          return {
            jobId,
            computer: { deviceId, label: String(device.label ?? "") },
            sessionId: knownSid || null,
            files: fileUploads.length,
          };
        },
      });

      reg({
        name: "agent_steer",
        description:
          "Steer a remote conversation: insert an additional prompt into a task you already dispatched with agent_run. The remote agent receives it at its next step as a DSH steering message, without cancelling the current turn. Supports attaching images and files. Use this when the user adds to or changes the requirements after dispatch — no new job is needed. Pass the target sessionId returned by agent_run (or found via sessions_list / job_output). If the session is already idle, the steer wakes it.",
        parameters: {
          type: "object",
          properties: {
            computer: { type: "string", description: "deviceId or unique computer label" },
            sessionId: { type: "string", description: "Target remote conversation id (from agent_run, sessions_list, or job_output)" },
            prompt: { type: "string", description: "The steering prompt to deliver to the remote agent" },
            images: {
              type: "array",
              items: { type: "string" },
              description:
                "Optional: images to attach to the steering prompt. Each item is a local file path on THIS computer (absolute recommended) or a data:image/...;base64,... URL. Formats: png/jpeg/webp/gif; up to 5 images, ≤8 MB each, ≤9 MB total.",
            },
            files: {
              type: "array",
              items: { type: "string" },
              description:
                "Optional: up to 5 local files to attach to the steering prompt. Each item is a local file path on THIS computer (absolute recommended). Uploaded as native file attachments on the target DSH session. Total files ≤10 MiB; images + files together share the same 10 MiB budget. Use images for images; ordinary files only here.",
            },
          },
          required: ["computer", "sessionId", "prompt"],
        },
        output: { schema: { type: "object" }, render: (_a: any, v: any) => [{ type: "text", text: JSON.stringify(v) }] },
        execute: async (args: any) => {
          const wanted = String(args?.computer ?? "").trim();
          const sessionId = String(args?.sessionId ?? "").trim();
          const prompt = String(args?.prompt ?? "").trim();
          if (!wanted || !sessionId || !prompt) throw new Error("computer, sessionId and prompt are required");
          const imageBlocks = loadImageBlocks(args?.images);
          const fileUploads = loadFileUploads(args?.files);
          checkAttachmentBudget(imageBlocks, fileUploads);
          const device = await resolveComputerDevice(wanted);
          const deviceId = String(device.id ?? device.deviceId);
          const j = await rpc(
            deviceId,
            "sessions.steer",
            {
              sessionId,
              content: [...imageBlocks, { type: "text", text: prompt }],
              ...(fileUploads.length > 0
                ? { files: fileUploads.map(({ name, data }) => ({ name, data })) }
                : {}),
            },
            imageBlocks.length + fileUploads.length > 0 ? ATTACHMENT_RPC_TIMEOUT_MS : 20_000,
          );
          const inner = unwrap(j);
          if (inner && typeof inner === "object" && inner.ok === false) {
            throw new Error(
              `sessions.steer failed: ${String(inner.error?.code ?? "error")}: ${String(inner.error?.message ?? JSON.stringify(inner.error ?? inner))}`,
            );
          }
          return {
            steered: true,
            computer: { deviceId, label: String(device.label ?? "") },
            sessionId,
            images: imageBlocks.length,
            files: fileUploads.length,
          };
        },
      });

      const resolveDevice = async (wanted: string) => {
        const devJson = await relayJson(deps.stateDir, requireRelay(), "/devices", {}, deps.log);
        const devices: any[] = Array.isArray(devJson?.data) ? devJson.data : [];
        const byId = devices.find((d) => String(d?.id ?? d?.deviceId) === wanted);
        const byLabel = devices.filter((d) => String(d?.label ?? "").toLowerCase() === wanted.toLowerCase());
        const device = byId ?? (byLabel.length === 1 ? byLabel[0] : null);
        if (!device) throw new Error(`computer not found or ambiguous: ${wanted}`);
        return { deviceId: String(device.id ?? device.deviceId), label: String(device.label ?? "") };
      };
      const unwrap = (j: any) => {
        const a = j?.data ?? j;
        return a?.data ?? a;
      };

      reg({
        name: "session_update",
        description:
          "Update an existing conversation on another computer: permission preset and/or model selection (same controls as the phone app). Does not send a prompt.",
        parameters: {
          type: "object",
          properties: {
            computer: { type: "string", description: "deviceId or unique computer label" },
            sessionId: { type: "string", description: "Conversation to update" },
            permission: {
              type: "string",
              enum: ["read-only", "workspace-write", "danger-full-access"],
              description: "Permission preset (sandbox + approval policy)",
            },
            model: { type: "string", description: "Model id from the remote catalog" },
            reasoningEffort: { type: "string", description: "Optional reasoning effort id" },
          },
          required: ["computer", "sessionId"],
        },
        output: { schema: { type: "object" }, render: (_a: any, v: any) => [{ type: "text", text: JSON.stringify(v) }] },
        execute: async (args: any) => {
          const wanted = String(args?.computer ?? "").trim();
          const sessionId = String(args?.sessionId ?? "").trim();
          if (!wanted || !sessionId) throw new Error("computer and sessionId are required");
          const permission = ["read-only", "workspace-write", "danger-full-access"].includes(String(args?.permission ?? ""))
            ? String(args.permission)
            : "";
          if (args?.permission && !permission) throw new Error(`invalid permission: ${String(args.permission)}`);
          const model = typeof args?.model === "string" ? args.model.trim() : "";
          const reasoningEffort = typeof args?.reasoningEffort === "string" ? args.reasoningEffort.trim() : "";
          if (!permission && !model) throw new Error("provide permission and/or model");
          const device = await resolveComputerDevice(wanted);
          await applySessionSettings(String(device.id ?? device.deviceId), sessionId, {
            permission,
            model,
            reasoningEffort,
          });
          return {
            ok: true,
            computer: String(device.label ?? ""),
            sessionId,
            permission: permission || null,
            model: model || null,
          };
        },
      });

      reg({
        name: "remote_jobs",
        description:
          "List background jobs of a conversation on another computer. Needs the updated bridge on that computer; older bridges answer unsupported.",
        parameters: {
          type: "object",
          properties: {
            computer: { type: "string", description: "deviceId or unique label" },
            sessionId: { type: "string", description: "Target conversation id" },
          },
          required: ["computer", "sessionId"],
        },
        output: { schema: { type: "object" }, render: (_a: any, v: any) => [{ type: "text", text: JSON.stringify(v) }] },
        execute: async (args: any) => {
          const wanted = String(args?.computer ?? "").trim();
          const sid = String(args?.sessionId ?? "").trim();
          if (!wanted || !sid) throw new Error("computer and sessionId are required");
          const { deviceId, label } = await resolveComputerDevice(wanted);
          const j = await rpc(deviceId, "jobs.list", { sessionId: sid });
          return { computer: { deviceId, label }, jobs: unwrap(j)?.jobs ?? [] };
        },
      });

      reg({
        name: "remote_job_output",
        description:
          "Read retained output of one background job on another computer, from a byte offset (default 0). Returns {job, text, status}.",
        parameters: {
          type: "object",
          properties: {
            computer: { type: "string" },
            sessionId: { type: "string" },
            jobId: { type: "string" },
            offset: { type: "number", description: "Byte offset to resume from; default 0" },
          },
          required: ["computer", "sessionId", "jobId"],
        },
        output: { schema: { type: "object" }, render: (_a: any, v: any) => [{ type: "text", text: JSON.stringify(v) }] },
        execute: async (args: any) => {
          const wanted = String(args?.computer ?? "").trim();
          const sid = String(args?.sessionId ?? "").trim();
          const jobId = String(args?.jobId ?? "").trim();
          if (!wanted || !sid || !jobId) throw new Error("computer, sessionId and jobId are required");
          const { deviceId, label } = await resolveComputerDevice(wanted);
          const j = await rpc(deviceId, "jobs.follow", {
            sessionId: sid,
            jobId,
            offset: Number(args?.offset) || 0,
          });
          return { computer: { deviceId, label }, ...unwrap(j) };
        },
      });

      reg({
        name: "remote_job_kill",
        description: "Kill a background job on another computer (newer bridges only).",
        parameters: {
          type: "object",
          properties: {
            computer: { type: "string" },
            sessionId: { type: "string" },
            jobId: { type: "string" },
            reason: { type: "string" },
          },
          required: ["computer", "sessionId", "jobId"],
        },
        output: { schema: { type: "object" }, render: (_a: any, v: any) => [{ type: "text", text: JSON.stringify(v) }] },
        execute: async (args: any) => {
          const wanted = String(args?.computer ?? "").trim();
          const sid = String(args?.sessionId ?? "").trim();
          const jobId = String(args?.jobId ?? "").trim();
          if (!wanted || !sid || !jobId) throw new Error("computer, sessionId and jobId are required");
          const { deviceId, label } = await resolveComputerDevice(wanted);
          const j = await rpc(deviceId, "jobs.kill", {
            sessionId: sid,
            jobId,
            ...(typeof args?.reason === "string" ? { reason: args.reason } : {}),
          });
          return { computer: { deviceId, label }, killed: true, result: unwrap(j) };
        },
      });

      installed = true;
      deps.log("multi-agent: tools registered (computers_list, sessions_list, agent_run, agent_steer)");
    } catch (err: any) {
      deps.log(`multi-agent: registration failed: ${err?.message ?? err}`);
    }
  };

  try {
    // agents 是软超时提醒用的；它是 DSH 核心服务，正常组合里一定存在。
    if (typeof ctx.inject === "function") ctx.inject(["tools", "jobs", "agents"], install);
    else install(ctx);
  } catch (err: any) {
    deps.log(`multi-agent: inject failed: ${err?.message ?? err}`);
    return false;
  }
  return true;
}
