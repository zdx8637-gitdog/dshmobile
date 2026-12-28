// Offline regression for phone multi-attachment path (DSH 0.4 receipts), run:
//   node scripts/test-adapter-attachments.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { Adapter } = await import(pathToFileURL(path.join(ROOT, 'bridge/adapter.js')).href);
const work = mkdtempSync(path.join(os.tmpdir(), 'dshmobile-attachments-test-'));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2ZQAAAABJRU5ErkJggg==', 'base64');
const pic = path.join(work, 'pic.png'); writeFileSync(pic, png);
const pic2 = path.join(work, 'pic2.png'); writeFileSync(pic2, png);
const doc = path.join(work, 'doc.txt'); writeFileSync(doc, 'hello file');
const huge = path.join(work, 'huge.bin'); writeFileSync(huge, Buffer.alloc(10 * 1024 * 1024 + 1, 1));

function makeAdapter(impl) {
  const calls = []; const responses = [];
  const dsh = { unary: async (endpoint, args) => { calls.push({ endpoint, args }); return impl(endpoint, args); } };
  const relay = { respond: (requestId, type, payload) => responses.push({ requestId, type, payload }), forwardEvent: () => {} };
  const a = new Adapter({ dsh, relay, workspaceRoot: work, e2ee: null });
  return { a, calls, responses };
}

try {
  // image + ordinary file → image block + native file receipt in ONE prompt
  let x = makeAdapter(async (ep) => ep === 'fileUploads/upload' ? { ok: true, value: { receiptId: 'rcpt-1', file: {} } } : { ok: true, value: { accepted: true } });
  await x.a.handleRequest({ requestId: 'a1', type: 'sessions.run', payload: { sessionId: 'sess-1', content: [{ type: 'text', text: 'hi' }], attachments: [{ name: 'pic.png', path: pic }, { name: 'doc.txt', path: doc }] } });
  assert.deepEqual(x.calls.map(c => c.endpoint), ['fileUploads/upload', 'session/prompt']);
  assert.deepEqual(x.calls[0].args, { agentId: 'sess-1', request: { name: 'doc.txt', data: Buffer.from('hello file').toString('base64') } });
  const content = x.calls[1].args.request.content;
  assert.equal(content.length, 3);
  assert.deepEqual(content[0], { type: 'image', mediaType: 'image/png', data: png.toString('base64'), name: 'pic.png' });
  assert.deepEqual(content[1], { type: 'file', receiptId: 'rcpt-1' });
  assert.equal(content[2].text, 'hi');
  assert.equal(x.responses.at(-1).payload.ok, true);

  // two images no file upload, both in one prompt
  x = makeAdapter(async () => ({ ok: true, value: { accepted: true } }));
  await x.a.handleRequest({ requestId: 'a2', type: 'sessions.run', payload: { sessionId: 'sess-1', content: [{ type: 'text', text: 'two' }], attachments: [{ name: 'p1', path: pic }, { name: 'p2', path: pic2 }] } });
  assert.deepEqual(x.calls.map(c => c.endpoint), ['session/prompt']);
  assert.equal(x.calls[0].args.request.content.filter(b => b.type === 'image').length, 2);

  // total >10 MiB → rejected before prompt or upload
  x = makeAdapter(async () => { throw new Error('must not call dsh'); });
  await x.a.handleRequest({ requestId: 'a3', type: 'sessions.run', payload: { sessionId: 'sess-1', content: [{ type: 'text', text: 'too big' }], attachments: [{ name: 'huge.bin', path: huge }] } });
  assert.equal(x.responses.at(-1).payload.ok, false);
  assert.equal(x.responses.at(-1).payload.error.code, 'attachments-too-large');
  assert.equal(x.calls.length, 0);

  // path escape blocked
  x = makeAdapter(async () => { throw new Error('must not call dsh'); });
  await x.a.handleRequest({ requestId: 'a4', type: 'sessions.run', payload: { sessionId: 'sess-1', content: [{ type: 'text', text: 'escape' }], attachments: [{ name: 'x', path: path.join(work, '..', 'outside.png') }] } });
  assert.equal(x.responses.at(-1).payload.ok, false);
  assert.equal(x.responses.at(-1).payload.error.code, 'attachment-unavailable');

  // session/not-found → recreate → re-upload receipt → one successful prompt
  let uploads = 0, prompts = 0;
  x = makeAdapter(async (ep) => {
    if (ep === 'fileUploads/upload') { uploads++; return { ok: true, value: { receiptId: 'rcpt-' + uploads, file: {} } }; }
    if (ep === 'session/prompt') { prompts++; return prompts === 1 ? { ok: false, error: { code: 'session/not-found', message: 'gone' } } : { ok: true, value: { accepted: true } }; }
    if (ep === 'session/create') return { ok: true, value: { sessionId: 'sess-1' } };
    throw new Error('unexpected ' + ep);
  });
  await x.a.handleRequest({ requestId: 'a5', type: 'sessions.run', payload: { sessionId: 'sess-1', content: [{ type: 'text', text: 'retry' }], attachments: [{ name: 'doc.txt', path: doc }] } });
  assert.equal(uploads, 2); assert.equal(prompts, 2);
  assert.equal(x.calls.at(-1).args.request.content[0].receiptId, 'rcpt-2');
  assert.equal(x.responses.at(-1).payload.ok, true);

  // slash command + attachment is refused before upload
  x = makeAdapter(async () => { throw new Error('must not call dsh'); });
  await x.a.handleRequest({ requestId: 'a6', type: 'sessions.run', payload: { sessionId: 'sess-1', content: [{ type: 'text', text: '/permission x' }], attachments: [{ name: 'doc.txt', path: doc }] } });
  assert.equal(x.responses.at(-1).payload.ok, false);
  assert.equal(x.responses.at(-1).payload.error.code, 'bad-request');
  assert.equal(x.calls.length, 0);

  console.log('PASS: phone multi-attachments → one session/prompt (image blocks + native file receipts, 10 MiB guard, retry, escape guard)');
} finally { rmSync(work, { recursive: true, force: true }); }
