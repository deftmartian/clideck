// IT — socket and store edges of the transport: a reconnect does not wait for a half-dead socket's close
// handshake, a create that was never sent does not arm the focus one-shot, an inventory frame without ids
// closes nothing, one throwing store subscriber does not silence the rest, replayed output does not bump
// "last activity", and a path probe lost with the socket is asked again.
import assert from 'node:assert/strict';
import { installFakeDom } from './fakedom.mjs';

installFakeDom();
globalThis.location = { protocol: 'http:', host: '127.0.0.1:0' };
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
globalThis.fetch = async () => { throw new Error('offline'); };

const sockets = [];
// A socket whose close() never completes by itself: the half-dead connection of a phone back from the background.
class HalfDeadSocket {
  constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { if (this.readyState < 2) this.readyState = 2; }   // CLOSING until the (never arriving) handshake ends
  finishClose() { this.readyState = 3; this.onclose?.(); }
}
HalfDeadSocket.OPEN = 1;
globalThis.WebSocket = HalfDeadSocket;

const { store } = await import('../public/js/store.js');
const ws = await import('../public/js/ws.js');
const paths = await import('../public/js/ui/paths.js');
const { __resetPathCache } = paths;

let pass = 0;
const ok = (condition, name) => { assert.ok(condition, name); pass++; console.log('  ok   ' + name); };
const created = (id, extra = {}) => store.applyEvent({ type: 'session.created', sessionId: id, provider: 'claude-code', name: id, pid: 1, cwd: '/x', live: true, projectId: null, ...extra });

// ── a reconnect replaces a CLOSING socket at once ──
ws.connectWs();
sockets[0].open();
ok(store.connected === true, 'the first socket connects');
created('A');
const disconnected = [];
store.on('connection', (up) => disconnected.push(up));
ws.reconnectWs();
ok(sockets.length === 2, 'reconnectWs opens the new socket without waiting for the old one to finish closing');
ok(disconnected.at(-1) === false && store.connected === false, 'and the old socket\'s close cleanup ran at once');
sockets[1].open();
ok(store.connected === true, 'the new socket connects');
sockets[0].finishClose();
ok(store.connected === true && sockets.length === 2, 'the old socket\'s late close event does nothing');

// reconnectWs while the old socket is already CLOSING (offline then online in quick succession)
sockets[1].close();
ok(sockets[1].readyState === 2, 'precondition: the socket is CLOSING');
ws.reconnectWs();
ok(sockets.length === 3 && store.connected === false, 'a CLOSING socket is cleaned up and replaced too');
sockets[2].open();

// ── an inventory frame without ids closes nothing ──
sockets[2].onmessage({ data: JSON.stringify({ type: 'sessions.inventory' }) });
ok(store.sessions.has('A'), 'an inventory frame without ids closes no session');
sockets[2].onmessage({ data: JSON.stringify({ type: 'sessions.inventory', ids: [] }) });
ok(!store.sessions.has('A'), 'an inventory with an empty list still closes the sessions the engine no longer has');

// ── the create one-shot is armed only when the request is on its way ──
const focused = [];
store.on('active', (id) => focused.push(id));
created('B');
store.select('B');
ws.createSession('claude-code', '/x', 'new');
created('C');
ok(store.activeId === 'C', 'a create that was sent takes focus when its session arrives');
sockets[2].readyState = 3; sockets[2].onclose();        // the socket drops
ws.createSession('claude-code', '/x', 'queued');          // queued for the reconnect: still a local create
store.select('B');
created('E');
ok(store.activeId === 'E', 'a create queued while offline still takes focus when its session arrives');
for (let i = 0; i < 200; i++) ws.renameSession('B', 'n' + i);   // fill the offline queue: the next action is dropped
ws.createSession('claude-code', '/x', 'dropped');
store.select('B');
created('D');
ok(store.activeId === 'B', 'a create that was dropped does not take focus for a later session');
ws.createSession('claude-code', '/x', 'x');                      // also dropped (queue still full)
store.expectLocalCreate();                                        // armed by something else, then the engine looks stale
store.setStale(true, 'engine');
created('F');
ok(store.activeId === 'B', 'a stale engine disarms the one-shot');
store.setStale(false, '');

// ── one throwing subscriber does not stop the rest ──
const seen = [];
const errors = [];
console.error = (...args) => errors.push(args);
store.on('session:update', () => { throw new Error('bad subscriber'); });
store.on('session:update', (id) => seen.push(id));
created('B', { name: 'renamed' });
ok(seen.includes('B'), 'a subscriber after a throwing one still runs');
ok(errors.length >= 1, 'the failure is reported to the console');

// ── last activity: unchanged snapshots and replayed output are not activity ──
const row = store.sessions.get('B');
row.lastActivity = 1000;
created('B', { name: 'renamed' });
ok(row.lastActivity === 1000, 'an unchanged session.created snapshot leaves lastActivity alone');
store.applyEvent({ type: 'output', sessionId: 'B', data: 'x', replay: true });
ok(row.lastActivity === 1000, 'replayed output leaves lastActivity alone');
store.applyEvent({ type: 'output', sessionId: 'B', data: 'x' });
ok(row.lastActivity > 1000, 'live output moves it');
row.lastActivity = 1000;
created('B', { name: 'again' });
ok(row.lastActivity > 1000, 'a snapshot that changes something moves it');

// ── output kept in the browser: the search tail for the snapshot transport, the old cap otherwise ──
const big = 'x'.repeat(100 * 1024);
store.applyEvent({ type: 'output', sessionId: 'B', data: big, streamed: true });
ok(store.sessions.get('B').outputBuf.length <= 32 * 1024, 'streamed output keeps only the 32 KB search tail');
store.sessions.get('B').outputBuf = '';
store.applyEvent({ type: 'output', sessionId: 'B', data: big });
ok(store.sessions.get('B').outputBuf.length === big.length, 'output from an older transport keeps its offline repaint buffer');

// ── a path probe lost with the socket is asked again ──
__resetPathCache();
const probes = [];
sockets.at(-1).readyState = 1;
const lastSocket = sockets.at(-1);
const send = lastSocket.send.bind(lastSocket);
lastSocket.send = (data) => { probes.push(JSON.parse(data)); send(data); };
paths.probe('B', ['see docs/a.md']);
ok(probes.filter((m) => m.type === 'content.resolve').length === 1, 'the first probe is sent');
paths.probe('B', ['see docs/a.md']);
ok(probes.filter((m) => m.type === 'content.resolve').length === 1, 'and not repeated while it is pending');
store.setConnected(false);
store.setConnected(true);
paths.probe('B', ['see docs/a.md']);
ok(probes.filter((m) => m.type === 'content.resolve').length === 2, 'after a disconnect the unanswered probe is sent again');

console.log(`\n${pass}/${pass} transport checks passed`);
process.exit();
