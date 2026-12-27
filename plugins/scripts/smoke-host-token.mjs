// smoke-host-token.mjs：模拟 DSH 0.4 启动链（fake ctx + webServer.inject + webserver/entry-url 事件），
// 验证 host 半边：inject 注册、从 entry-url 取 launch token、端口记忆、重复注入不崩溃。
// DSH 0.4 起旧的 connection.authenticatedUrl 已移除；本测试断言它不再被调用。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const stateDir = mkdtempSync(join(tmpdir(), "dshmobile-host-"));
process.env.DSHMOBILE_STATE_DIR = stateDir;
process.env.DSHMOBILE_HTTP_PORT = "17999";
process.env.DSHMOBILE_DSH_URL = "http://127.0.0.1:17998";
// enabled=false：不启动桥（不 spawn 子进程），但 token 获取逻辑照跑
writeFileSync(join(stateDir, "panel.json"), JSON.stringify({ relayUrl: "http://127.0.0.1:9", enabled: false }));

const { apply } = await import("../lib/index.js");

let capturedCb = null;
let tokenSeq = 0;
let oldAuthCalls = 0;
const emitted = [];
const fakeCtx = {
  inject(services, cb) {
    if (JSON.stringify(services) === JSON.stringify(["connection", "webServer"])) capturedCb = cb;
  },
  on() { /* 全局 entry-url 监听器（applyToken 另有主动 emit 路径，测试走主动 emit） */ },
  emit(subject, name, base, entries) {
    if (name === "webserver/entry-url" && Array.isArray(entries)) {
      emitted.push({ subject, base });
      entries.push({ label: "fake-web", url: `${base}?token=TOKEN_${++tokenSeq}` });
    }
  },
};

const dispose = apply(fakeCtx, {});
await new Promise((r) => setTimeout(r, 300));

let failures = 0;
const check = (n, c, e = "") => {
  if (c) console.log("  PASS", n);
  else { failures += 1; console.log("  FAIL", n, e); }
};

check("ctx.inject 注册 connection+webServer 回调", typeof capturedCb === "function");

// 模拟 DSH 0.4 启动完成 → webServer 服务就绪（没有 authenticatedUrl）
capturedCb({
  webServer: { port: 17998 },
  connection: { authenticatedUrl() { oldAuthCalls++; return "http://127.0.0.1:17998?token=OLD_BAD"; } },
});
await new Promise((r) => setTimeout(r, 100));
check("通过 webserver/entry-url 取 token（不调用旧 authenticatedUrl）", emitted.length === 1 && oldAuthCalls === 0, JSON.stringify({ emitted: emitted.length, oldAuthCalls }));
check("entry-url 使用 DSHMOBILE_DSH_URL 的 base", emitted[0]?.base === "http://127.0.0.1:17998", JSON.stringify(emitted[0]));

// 第二次注入（连接重载场景）不崩溃，且再次拿到新 token
capturedCb({ webServer: { port: 17998 } });
check("重复注入不崩溃并再次经 entry-url 取 token", emitted.length === 2, JSON.stringify(emitted));

// 无 env 覆盖时沿用注入回调学到的 webServer 端口
delete process.env.DSHMOBILE_DSH_URL;
capturedCb({ webServer: { port: 17998 } });
check("端口记忆：无 env 时沿用上次端口", emitted[2]?.base === "http://127.0.0.1:17998", JSON.stringify(emitted[2]));

dispose();
const hostLogText = readFileSync(join(stateDir, "host.log"), "utf8");
check("host.log 已落盘并记录 entry-url token", hostLogText.includes("plugin applied") && hostLogText.includes("acquired via webserver/entry-url"), hostLogText.split("\n").slice(0, 4).join(" | "));
rmSync(stateDir, { recursive: true, force: true });
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
