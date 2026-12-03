import assert from 'node:assert/strict';
import {configureTerminalStream,subscribeTerminal,suspendTerminal,handleTerminalFrame,disconnectTerminalStream,resetTerminalStream} from '../public/js/terminal-stream.js';
globalThis.document={visibilityState:'visible'};
const sent=[],parsed=[];
const session={id:'A',live:true,outputBuf:''};
const store={connected:true,activeId:'A',active:()=>session,applyEvent:event=>parsed.push(event.parsed)};
const term={cols:80,rows:24,write:(_,callback)=>callback?.(),reset:()=>{}};
configureTerminalStream({store,term,send:message=>sent.push(message)});
subscribeTerminal();
assert.equal(sent.at(-1).claimResize,true,'visible selection owns the PTY dimensions');
assert.equal(sent.at(-1).strategy,'auto','reconnect uses the cursor protocol');
{
 // A subscribe that claims the PTY size must carry the measured pane size, not the terminal's constructor size.
 const unfitted={...term,cols:120,rows:34},claims=[];
 configureTerminalStream({store,term:unfitted,send:message=>claims.push(message),fit:()=>{unfitted.cols=103;unfitted.rows=30;}});
 subscribeTerminal();
 assert.deepEqual([claims.at(-1).cols,claims.at(-1).rows],[103,30],'subscribe fits before claiming the PTY size');
 resetTerminalStream();configureTerminalStream({store,term,send:message=>sent.push(message)});
}
handleTerminalFrame({type:'session.sync',id:'A',streamId:1,generation:'one',mode:'snapshot',targetSeq:5});
handleTerminalFrame({type:'session.snapshot',id:'A',streamId:1,generation:'one',atSeq:5,part:0,parts:1,data:'hello'});
assert.equal(sent.some(message=>message.type==='session.ack'),false);
parsed.shift()();
assert.equal(sent.at(-1).type,'session.ack');
subscribeTerminal();assert.deepEqual(sent.at(-1).cursor,{generation:'one',seq:5});
handleTerminalFrame({type:'session.sync',id:'A',streamId:1,generation:'one',mode:'current',targetSeq:5});
handleTerminalFrame({type:'output',id:'A',streamId:1,generation:'one',startSeq:5,endSeq:9,data:'more'});
disconnectTerminalStream();
const before=sent.length;parsed.shift()();assert.equal(sent.length,before,'a stale parser callback cannot ACK a disconnected stream');
subscribeTerminal();assert.equal(sent.at(-1).cursor,undefined,'unparsed output forces a fresh snapshot on reconnect');
resetTerminalStream();

// suspendTerminal() with pendingWrites > 0 invalidates cursor (prevents duplicate output on resume)
sent.length = 0; parsed.length = 0;
subscribeTerminal();
handleTerminalFrame({type:'session.sync',id:'A',streamId:2,generation:'two',mode:'current',targetSeq:10});
handleTerminalFrame({type:'output',id:'A',streamId:2,generation:'two',startSeq:10,endSeq:14,data:'unparsed'});
suspendTerminal();
assert.equal(sent.at(-1).type,'session.unsubscribe');
subscribeTerminal();
assert.equal(sent.at(-1).cursor,undefined,'suspend with unparsed output invalidates cursor');

// Resubscribe while pendingWrites > 0 also invalidates cursor before bumping epoch
handleTerminalFrame({type:'session.sync',id:'A',streamId:3,generation:'three',mode:'current',targetSeq:20});
handleTerminalFrame({type:'output',id:'A',streamId:3,generation:'three',startSeq:20,endSeq:25,data:'queued'});
subscribeTerminal();
assert.equal(sent.at(-1).cursor,undefined,'resubscribe with unparsed output invalidates cursor');

// Delta mismatch returns true and requests a fresh snapshot without corrupting receivedSeq
handleTerminalFrame({type:'session.sync',id:'A',streamId:4,generation:'four',mode:'current',targetSeq:30});
const beforeMismatch = sent.length;
const consumed = handleTerminalFrame({type:'session.sync',id:'A',streamId:5,generation:'other',mode:'delta',targetSeq:35});
assert.equal(consumed,true,'delta mismatch is consumed');
assert.equal(sent.length,beforeMismatch + 1,'delta mismatch triggers snapshot resubscribe');
assert.equal(sent.at(-1).strategy,'snapshot');

// Coalesce pending subscribeTerminal() drains so rapid session switches send one subscribe
{
  const drains = [], coalescedSent = [];
  const asyncTerm = { cols: 80, rows: 24, write: (d, cb) => { if (d === '' && cb) drains.push(cb); else cb?.(); } };
  configureTerminalStream({ store, term: asyncTerm, send: (m) => coalescedSent.push(m) });
  subscribeTerminal({ snapshot: true });
  subscribeTerminal();
  subscribeTerminal();
  assert.equal(drains.length, 3);
  for (const cb of drains) cb();
  assert.equal(coalescedSent.length, 1, 'rapid subscribeTerminal calls coalesce into a single subscribe');
  assert.equal(coalescedSent[0].strategy, 'snapshot', 'coalescing preserves snapshot:true');
  resetTerminalStream();
  configureTerminalStream({ store, term, send: (m) => sent.push(m) });
}

// Probe timeout retries main-slot subscribe once before tearing down the WebSocket
{
  const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  const timers = [];
  let reconnects = 0;
  const probeSent = [];
  globalThis.setTimeout = (fn) => { const id = timers.length + 1; timers.push(fn); return id; };
  globalThis.clearTimeout = () => {};
  try {
    configureTerminalStream({ store, term, send: (m) => probeSent.push(m), reconnect: () => { reconnects++; } });
    subscribeTerminal();
    assert.equal(probeSent.length, 1);
    assert.equal(reconnects, 0);
    timers.shift()();
    assert.equal(probeSent.length, 2, 'first probe timeout retries session.subscribe');
    assert.equal(probeSent.at(-1).strategy, 'snapshot');
    assert.equal(reconnects, 0, 'first probe timeout does not tear down WebSocket');
    timers.shift()();
    assert.equal(reconnects, 1, 'second probe timeout falls back to reconnect');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    resetTerminalStream();
    configureTerminalStream({ store, term, send: (m) => sent.push(m) });
  }
}

console.log('PASS: ACK follows parsing; disconnect/suspend/resubscribe invalidate unfinished output; delta mismatch, coalescing, and probe retry work');

// Use real xterm parsing: an old queued write must drain BEFORE the snapshot reset.
const {createRequire}=await import('node:module');
const {Terminal}=createRequire(import.meta.url)('@xterm/headless');
const terminal=new Terminal({cols:80,rows:24,allowProposedApi:true});
try {
 const state={id:'queued',live:true,outputBuf:''};
 configureTerminalStream({term:terminal,send:()=>{},store:{connected:true,activeId:'queued',active:()=>state,applyEvent:event=>terminal.write(event.data,event.parsed)}});
 terminal.write('\x1b[24;1H> OLD');
 handleTerminalFrame({type:'session.sync',id:'queued',streamId:2,generation:'new',mode:'snapshot',targetSeq:10});
 handleTerminalFrame({type:'session.snapshot',id:'queued',streamId:2,generation:'new',atSeq:10,part:0,parts:1,data:'OUTPUT HISTORY\x1b[24;1H> CURSOR'});
 await new Promise(resolve=>terminal.write('',resolve));
 const buffer=terminal.buffer.active;
 assert.equal(buffer.getLine(buffer.baseY).translateToString(true),'OUTPUT HISTORY');
 assert.equal(buffer.getLine(buffer.baseY+23).translateToString(true),'> CURSOR');
 console.log('PASS: queued output cannot cross the snapshot reset boundary');
} finally {resetTerminalStream();terminal.dispose();}

const oldReset=new Terminal({cols:80,rows:24,allowProposedApi:true});
try {
 oldReset.write('\x1b[24;1H> OLD');oldReset.reset();
 await new Promise(resolve=>oldReset.write('OUTPUT HISTORY\x1b[24;1H> CURSOR',resolve));
 assert.notEqual(oldReset.buffer.active.getLine(oldReset.buffer.active.baseY).translateToString(true),'OUTPUT HISTORY','negative control reproduces the old synchronous reset corruption');
} finally {oldReset.dispose();}
