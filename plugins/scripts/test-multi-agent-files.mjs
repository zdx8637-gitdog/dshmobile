// Offline regression for Superagent files (DSH 0.4): local-file validation, 10 MiB budgets,
// files payload in agent_run/agent_steer and the bridge's fileUploads/upload → receipt flow.
// Run: node scripts/test-multi-agent-files.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const work = mkdtempSync(path.join(os.tmpdir(), 'dshmobile-files-test-'));
const bundle = path.join(work, 'multi-agent.test-bundle.mjs');
await build({ entryPoints: [path.join(ROOT, 'src/multi-agent.ts')], bundle: true, platform: 'node', format: 'esm', outfile: bundle, logLevel: 'silent' });
writeFileSync(path.join(work, 'config.json'), JSON.stringify({ relay: { url: 'http://relay.test' } }));
writeFileSync(path.join(work, 'session.json'), JSON.stringify({ accessToken: 'test-access', refreshToken: 'test-refresh', username: 'u' }));
const smallFile = path.join(work, 'note-你好.txt');
const SMALL = 'hello file 你好\n';
writeFileSync(smallFile, SMALL);
const bigFile = path.join(work, 'too-big.bin');
writeFileSync(bigFile, Buffer.alloc(10 * 1024 * 1024 + 1, 1));
const exactFile = path.join(work, 'exact-10mib.bin');
writeFileSync(exactFile, Buffer.alloc(10 * 1024 * 1024, 2));
const pngData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZQAAAABJRU5ErkJggg==';

const mod = await import(pathToFileURL(bundle).href);
const tools = new Map();
let jobSpec = null;
let jobHooks = null;
const jobs = {
  start(spec) { jobSpec = spec; jobHooks = spec.run({ append: () => {}, updateProgress: () => {} }); return 'job-files-1'; },
  list() { return []; },
};
const c = {
  get(name) {
    if (name === 'tools') return { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } };
    if (name === 'jobs') return jobs;
    if (name === 'agents') return { get: () => undefined };
    return undefined;
  },
};
assert.equal(mod.installMultiAgent({ inject(_n, cb) { cb(c); return () => {}; } }, { stateDir: work, log: () => {} }), true);

let requests = [];
const reply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const body = init.body ? JSON.parse(String(init.body)) : null;
  if (url === 'http://relay.test/devices' && (!init.method || init.method === 'GET')) {
    return reply({ ok: true, data: [{ id: 'dev-b', label: 'B', platform: 'windows', status: 'online' }] });
  }
  if (url === 'http://relay.test/devices/dev-b/rpc') {
    requests.push(body);
    if (body.type === 'sessions.create') return reply({ ok: true, data: { ok: true, data: { sessionId: 'session-new-1' } } });
    if (body.type === 'sessions.history') return reply({ ok: true, data: { ok: true, data: { events: [] } } });
    if (body.type === 'sessions.tail') return reply({ ok: true, data: { ok: true, data: { seq: 0, running: false, lastTurnEndSeq: 0 } } });
    return reply({ ok: true, data: { ok: true, data: { accepted: true } } });
  }
  throw new Error('unexpected fetch ' + url);
};

try {
  // 1) agent_steer: local file → files payload → result count
  requests = [];
  const r1 = await tools.get('agent_steer').execute({ computer: 'B', sessionId: 'session-1', prompt: 'see file', files: [smallFile] });
  assert.equal(r1.files, 1);
  assert.equal(r1.images, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].type, 'sessions.steer');
  assert.deepEqual(requests[0].payload.files, [{ name: 'note-你好.txt', data: Buffer.from(SMALL).toString('base64') }]);
  assert.equal(requests[0].payload.content.at(-1).text, 'see file');

  // 2) validation happens before networking
  requests = [];
  await assert.rejects(() => tools.get('agent_steer').execute({ computer: 'B', sessionId: 's', prompt: 'x', files: [path.join(work, 'missing.txt')] }), /file not found/);
  assert.equal(requests.length, 0);
  await assert.rejects(() => tools.get('agent_steer').execute({ computer: 'B', sessionId: 's', prompt: 'x', files: [bigFile] }), /files total too large/);
  assert.equal(requests.length, 0);
  await assert.rejects(() => tools.get('agent_steer').execute({ computer: 'B', sessionId: 's', prompt: 'x', files: [smallFile, smallFile, smallFile, smallFile, smallFile, smallFile] }), /too many files/);
  await assert.rejects(() => tools.get('agent_steer').execute({ computer: 'B', sessionId: 's', prompt: 'x', files: [exactFile], images: [pngData] }), /attachments total too large/);

  // 3) exactly 10 MiB files alone is accepted
  requests = [];
  const rExact = await tools.get('agent_steer').execute({ computer: 'B', sessionId: 's', prompt: 'exact', files: [exactFile] });
  assert.equal(rExact.files, 1);
  assert.equal(requests[0].payload.files[0].name, 'exact-10mib.bin');
  assert.equal(Buffer.from(requests[0].payload.files[0].data, 'base64').length, 10 * 1024 * 1024);

  // 4) agent_run also forwards files to sessions.run
  requests = [];
  const rRun = await tools.get('agent_run').execute({ computer: 'B', sessionId: 'session-1', prompt: 'run with file', files: [smallFile] }, { agent: { id: 'owner-session-1' } });
  assert.equal(rRun.files, 1);
  for (let i = 0; i < 200 && ![rRun.jobId, ...requests].some((x) => x?.type === 'sessions.run'); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(requests.some((r) => r.type === 'sessions.run' && r.payload.files?.[0]?.name === 'note-你好.txt'), JSON.stringify(requests.map((r) => r.type)));
  jobHooks.cancel();
  await jobHooks.done;

  // 5) bridge: files → fileUploads/upload(agentId, request) → receipt in session/prompt
  const { Adapter } = await import(pathToFileURL(path.join(ROOT, 'bridge/adapter.js')).href);
  let dshCalls = [];
  let responses = [];
  const makeAdapter = (impl) => {
    dshCalls = []; responses = [];
    const dsh = { unary: async (endpoint, args) => { dshCalls.push({ endpoint, args }); return impl(endpoint, args); } };
    const relay = { respond: (requestId, type, payload) => responses.push({ requestId, type, payload }), forwardEvent: () => {} };
    return new Adapter({ dsh, relay, workspaceRoot: path.join(work, 'deliveries'), e2ee: null });
  };
  const uploadReply = (receiptId) => ({ ok: true, value: { receiptId, file: { name: 'note-你好.txt' } } });
  const smallData = Buffer.from(SMALL).toString('base64');
  let adapter = makeAdapter(async (ep) => {
    if (ep === 'fileUploads/upload') return uploadReply('receipt-1');
    if (ep === 'session/prompt') return { ok: true, value: { accepted: true } };
    throw new Error('unexpected endpoint ' + ep);
  });
  await adapter.handleRequest({ requestId: 'ad1', type: 'sessions.run', payload: { sessionId: 'sess-x', content: [{ type: 'text', text: 'hi' }], files: [{ name: 'note-你好.txt', data: smallData }] } });
  assert.deepEqual(dshCalls.map((x) => x.endpoint), ['fileUploads/upload', 'session/prompt']);
  assert.deepEqual(dshCalls[0].args, { agentId: 'sess-x', request: { data: smallData, name: 'note-你好.txt' } });
  assert.deepEqual(dshCalls[1].args.request.content, [{ type: 'file', receiptId: 'receipt-1' }, { type: 'text', text: 'hi' }]);
  assert.equal(responses.at(-1).payload.ok, true);

  // 6) steer + same receipt flow
  adapter = makeAdapter(async (ep) => ep === 'fileUploads/upload' ? uploadReply('receipt-s') : { ok: true, value: { accepted: true } });
  await adapter.handleRequest({ requestId: 'ad2', type: 'sessions.steer', payload: { sessionId: 'sess-x', content: [{ type: 'text', text: 'steer file' }], files: [{ name: 'note-你好.txt', data: smallData }] } });
  assert.deepEqual(dshCalls.map((x) => x.endpoint), ['fileUploads/upload', 'session/prompt']);
  assert.deepEqual(dshCalls[1].args.request.content, [{ type: 'file', receiptId: 'receipt-s' }, { type: 'text', text: 'steer file' }]);

  // 7) session/not-found → recreate → MUST re-upload (receipt is Session-scoped)
  let prompts = 0; let uploads = 0;
  adapter = makeAdapter(async (ep) => {
    if (ep === 'fileUploads/upload') { uploads++; return uploadReply('receipt-' + uploads); }
    if (ep === 'session/prompt') { prompts++; return prompts === 1 ? { ok: false, error: { code: 'session/not-found', message: 'gone' } } : { ok: true, value: { accepted: true } }; }
    if (ep === 'session/create') return { ok: true, value: { sessionId: 'sess-x' } };
    throw new Error('unexpected endpoint ' + ep);
  });
  await adapter.handleRequest({ requestId: 'ad3', type: 'sessions.run', payload: { sessionId: 'sess-x', content: [{ type: 'text', text: 'retry' }], files: [{ name: 'note-你好.txt', data: smallData }] } });
  assert.equal(uploads, 2); assert.equal(prompts, 2);
  assert.ok(dshCalls.some((x) => x.endpoint === 'session/create'));
  assert.equal(dshCalls.at(-1).args.request.content[0].receiptId, 'receipt-2');
  assert.equal(responses.at(-1).payload.ok, true);

  // 8) upload failure is returned and prompt is never sent
  dshCalls = []; responses = [];
  adapter = makeAdapter(async () => ({ ok: false, error: { code: 'session/attachment-invalid', message: 'bad file' } }));
  await adapter.handleRequest({ requestId: 'ad4', type: 'sessions.run', payload: { sessionId: 'sess-x', content: [{ type: 'text', text: 'x' }], files: [{ name: 'bad.txt', data: smallData }] } });
  assert.equal(dshCalls.length, 1); assert.equal(dshCalls[0].endpoint, 'fileUploads/upload');
  assert.equal(responses.at(-1).payload.ok, false);
  assert.equal(responses.at(-1).payload.error.code, 'session/attachment-invalid');

  console.log('PASS: Superagent files (validation, 10 MiB budget, agent_run/agent_steer payload, upload receipts, retry)');
} finally {
  globalThis.fetch = realFetch;
  try { rmSync(work, { recursive: true, force: true }); } catch {}
}
