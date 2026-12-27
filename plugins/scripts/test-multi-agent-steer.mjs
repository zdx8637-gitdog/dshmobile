// Offline regression test for the Superagent steer tool (agent_steer) and the
// sessionId returned by agent_run for a freshly created remote session.
// Run: node scripts/test-multi-agent-steer.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const work = mkdtempSync(path.join(os.tmpdir(), 'dshmobile-steer-test-'));
const bundle = path.join(work, 'multi-agent.test-bundle.mjs');
await build({ entryPoints: [path.join(ROOT, 'src/multi-agent.ts')], bundle: true, platform: 'node', format: 'esm', outfile: bundle, logLevel: 'silent' });
writeFileSync(path.join(work, 'config.json'), JSON.stringify({ relay: { url: 'http://relay.test' } }));
writeFileSync(path.join(work, 'session.json'), JSON.stringify({ accessToken: 'test-access', refreshToken: 'test-refresh', username: 'u' }));

const mod = await import(pathToFileURL(bundle).href);
const tools = new Map();
const jobs = {
  current: null,
  hooks: null,
  start(spec) {
    this.current = spec;
    this.hooks = spec.run({ append: () => {}, updateProgress: () => {} });
    return 'job-test-1';
  },
  list() { return []; },
};
const toolService = { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } };
const c = {
  get(name) {
    if (name === 'tools') return toolService;
    if (name === 'jobs') return jobs;
    if (name === 'agents') return { get: () => undefined };
    return undefined;
  },
};
const ctx = { inject(_names, cb) { cb(c); return () => {}; } };
assert.equal(mod.installMultiAgent(ctx, { stateDir: work, log: () => {} }), true);
assert.ok(tools.has('agent_steer'), 'agent_steer must be registered');
assert.ok(tools.has('agent_run') && tools.has('remote_job_kill'), 'existing tools remain');

let requests = [];
let rpcReply = null; // override for the next /devices/:id/rpc response body
function reply(body, status = 200) { return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }; }
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const body = init.body ? JSON.parse(String(init.body)) : null;
  if (url === 'http://relay.test/devices' && (!init.method || init.method === 'GET')) {
    return reply({ ok: true, data: [{ id: 'dev-b', label: 'B', platform: 'windows', status: 'online' }] });
  }
  if (url === 'http://relay.test/devices/dev-b/rpc') {
    requests.push(body);
    if (rpcReply) { const r = rpcReply; rpcReply = null; if (r.throw) throw new Error(r.throw); return reply(r.body, r.status ?? 200); }
    if (body.type === 'sessions.create') return reply({ ok: true, data: { ok: true, data: { sessionId: 'session-new-1' } } });
    if (body.type === 'sessions.history') return reply({ ok: true, data: { ok: true, data: { events: [] } } });
    if (body.type === 'sessions.tail') return reply({ ok: true, data: { ok: true, data: { seq: 0, running: true, lastTurnEndSeq: 0 } } });
    return reply({ ok: true, data: { ok: true, data: { accepted: true } } });
  }
  throw new Error('unexpected fetch ' + url);
};

try {
  // 1) text steer: correct RPC type, payload shape and result
  requests = []; rpcReply = null;
  const r1 = await tools.get('agent_steer').execute({ computer: 'B', sessionId: 'session-1', prompt: '  再加一个任务  ' });
  assert.deepEqual(r1, { steered: true, computer: { deviceId: 'dev-b', label: 'B' }, sessionId: 'session-1', images: 0, files: 0 });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].type, 'sessions.steer');
  assert.equal(requests[0].payload.sessionId, 'session-1');
  assert.deepEqual(requests[0].payload.content, [{ type: 'text', text: '再加一个任务' }]);

  // 2) optional images use the same image-block shape as agent_run
  requests = []; rpcReply = null;
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZQAAAABJRU5ErkJggg==';
  const r2 = await tools.get('agent_steer').execute({ computer: 'dev-b', sessionId: 'session-1', prompt: 'see image', images: [png] });
  assert.equal(r2.images, 1);
  assert.equal(requests[0].payload.content[0].type, 'image');
  assert.equal(requests[0].payload.content[0].mediaType, 'image/png');
  assert.equal(requests[0].payload.content[1].text, 'see image');

  // 3) a bridge-level failure must throw (not claim steered:true)
  rpcReply = { body: { ok: true, data: { ok: false, error: { code: 'session/not-found', message: 'gone' } } } };
  await assert.rejects(() => tools.get('agent_steer').execute({ computer: 'B', sessionId: 's', prompt: 'x' }), /session\/not-found/);

  // 4) missing required args are rejected before any network call
  requests = []; rpcReply = null;
  await assert.rejects(() => tools.get('agent_steer').execute({ computer: 'B', sessionId: 's', prompt: '' }), /required/);
  assert.equal(requests.length, 0);

  // 5) agent_run must return the newly created sessionId (previously null because creation is async)
  requests = []; rpcReply = null;
  const runPromise = tools.get('agent_run').execute({ computer: 'B', prompt: 'do it', cwd: 'C:\\work' }, { agent: { id: 'owner-session-1' } });
  const r3 = await runPromise;
  assert.equal(r3.sessionId, 'session-new-1');
  assert.equal(r3.jobId, 'job-test-1');
  // sessionId is returned as soon as create lands; history/run continue in the background.
  for (let i = 0; i < 200 && requests.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(requests[0].type, 'sessions.create');
  assert.equal(requests[1].type, 'sessions.history');
  assert.equal(requests[2].type, 'sessions.run');
  // stop the background loop so the test exits promptly
  jobs.hooks.cancel();
  await jobs.hooks.done;
  console.log('PASS: agent_steer RPC shape + validation + agent_run sessionId');
} finally {
  globalThis.fetch = realFetch;
  try { rmSync(work, { recursive: true, force: true }); } catch {}
}
