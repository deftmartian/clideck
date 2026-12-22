// IT — what the draft store leaves in localStorage. Viewing a session stores nothing, an emptied draft removes its
// key, the old (pre-v2) draft keys are no longer read, an inventory sweeps keys of sessions that no longer exist,
// and a send that finishes after its session was removed does not bring a draft back.
import assert from 'node:assert/strict';
import { installFakeDom } from './fakedom.mjs';

installFakeDom();
const storage = new Map();
globalThis.localStorage = {
  get length() { return storage.size; }, key: (i) => [...storage.keys()][i] ?? null,
  getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => { storage.set(k, String(v)); }, removeItem: (k) => { storage.delete(k); },
};
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.location = { protocol: 'http:', host: '127.0.0.1:0' };
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
globalThis.fetch = async () => { throw new Error('offline'); };
const sockets = [];
class Socket {
  constructor() { this.readyState = 1; this.sent = []; sockets.push(this); setTimeout(() => this.onopen?.(), 0); }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.onclose?.(); }
}
Socket.OPEN = 1;
globalThis.WebSocket = Socket;

const { store } = await import('../public/js/store.js');
const { connectWs } = await import('../public/js/ws.js');
const drafts = await import('../public/js/ui/terminal-draft.js');

let pass = 0;
const ok = (condition, name) => { assert.ok(condition, name); pass++; console.log('  ok   ' + name); };
const keys = () => [...storage.keys()].filter((k) => k.startsWith('clideck.draft.v2:'));
const session = (id) => store.applyEvent({ type: 'session.created', sessionId: id, provider: 'shell', name: id, pid: 1, cwd: '/x', live: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

connectWs(); await sleep(5);
session('A'); session('B'); store.select('A');

drafts.getDraft('A'); drafts.getDraft('B');
ok(keys().length === 0, 'viewing sessions stores nothing');
drafts.setDraft('A', 'hello');
ok(keys().join() === 'clideck.draft.v2:A', 'a draft with text is stored');
drafts.setDraft('A', '');
ok(keys().length === 0, 'emptying it removes the key');

storage.set('clideck.composerDraft.B', 'old v1 text');
ok(drafts.getDraft('B').draft === '' && typeof drafts.recoverDraft === 'undefined', 'the old draft keys are not read, and there is no recovery list');

// ── the inventory sweeps keys of sessions that are gone ──
const day = 24 * 3600 * 1000;
storage.set('clideck.draft.v2:GONE', JSON.stringify({ savedAt: Date.now() - 20 * day, text: 'orphan', pending: 0, attachments: [] }));
storage.set('clideck.draft.v2:RECENT', JSON.stringify({ savedAt: Date.now() - 2 * day, text: 'recent', pending: 0, attachments: [] }));
storage.set('clideck.draft.v2:OLDFORMAT', JSON.stringify({ text: 'fork.15 record', pending: 0, attachments: [] }));
drafts.setDraft('A', 'keep me');
store.applyEvent({ type: 'sessions.inventory', ids: ['A', 'B'] });
ok(!keys().includes('clideck.draft.v2:GONE'), 'a draft of a session no engine lists, untouched for weeks, is removed');
ok(keys().includes('clideck.draft.v2:RECENT') && keys().includes('clideck.draft.v2:A'), 'a recent one stays: a different engine answering must not wipe drafts');
ok(JSON.parse(storage.get('clideck.draft.v2:OLDFORMAT')).savedAt > 0, 'a record without a stamp is kept and stamped, to age from now');
for (const k of ['RECENT', 'OLDFORMAT']) storage.delete('clideck.draft.v2:' + k);

// ── a send that finishes after its session was removed ──
const ticket = drafts.beginDraftAttachment('B', { name: 'a.png', type: 'image/png' });
drafts.finishDraftAttachment(ticket, '/p/a.png');
store.select('B');
ok(drafts.submitDraft('B') === true, 'a draft with an attachment is sent and waits for the engine\'s receipt');
const frame = sockets[0].sent.find((m) => m.type === 'input' && m.requestId);
ok(!!frame, 'the frame carries a request id');
store.applyEvent({ type: 'session.closed', sessionId: 'B' });
sockets[0].onmessage({ data: JSON.stringify({ type: 'input.accepted', requestId: frame.requestId, ok: true }) });
ok(!keys().includes('clideck.draft.v2:B'), 'its late receipt does not bring a draft for the removed session back');

// a refused send for a session that was removed meanwhile says nothing about a draft that is gone
{
  session('C');
  const t2 = drafts.beginDraftAttachment('C', { name: 'c.png', type: 'image/png' });
  drafts.finishDraftAttachment(t2, '/p/c.png');
  store.select('C');
  drafts.submitDraft('C');
  const f2 = sockets[0].sent.filter((m) => m.type === 'input' && m.requestId).at(-1);
  store.applyEvent({ type: 'session.closed', sessionId: 'C' });
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input.accepted', requestId: f2.requestId, ok: false, error: 'nope' }) });
  const shown = document.querySelectorAll('.toast-t').map((n) => n.textContent);
  ok(!shown.includes('Draft kept') && !keys().includes('clideck.draft.v2:C'), 'a refusal that arrives after its session was removed shows no "Draft kept" toast and stores nothing');
}

console.log(`\n${pass}/${pass} draft storage checks passed`);
process.exit();
