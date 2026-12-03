const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { existsSync, mkdtempSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { WorkerManager, parseSpawn, canAskSession } = require('../../src/fork-workers');
const { AskCoordinator } = require('../../src/ask');

function fixture({ answer = true, ready = true } = {}) {
  let counter = 0;
  const caller = { id:'parent', name:'Parent', cwd:'/tmp', provider:{id:'claude-code',supportsAsk:true}, cols:80, rows:24, closed:false, menu:[], status:'idle' };
  const records = [{...caller, provider:'claude-code'}];
  const sessions = new Map([['parent',caller]]);
  const server = { sessions, persistence:{dataDir:'/tmp',list:()=>records},
    configStore:{get:()=>({projects:[{id:'test',name:'Test',path:'/tmp'}]})},
    commands:{},providerLaunchOptions:()=>({}),findNameConflict:()=>false,
    askCoordinator:new AskCoordinator(), broadcastSessionError:()=>{},
    startSession(options) {
      const worker = new EventEmitter();
      Object.assign(worker,options,{id:`worker-${++counter}`,sessionStarted:ready,status:ready?'idle':null,menu:[],closed:false,turnOpen:false,prompts:[]});
      worker.sendPrompt = text => {worker.prompts.push(text);worker.turnOpen=true;if(answer)setImmediate(()=>{worker.turnOpen=false;worker.emit('event',{type:'agent.final',text:'FINISHED'});});return true;};
      worker.close = () => {worker.closed=true;worker.emit('event',{type:'session.closed'});};
      worker.waitForClose = async()=>{};
      records.push({...worker,provider:'claude-code'});sessions.set(worker.id,worker);return worker;
    },
  };
  return {server,manager:new WorkerManager(server),caller};
}
const request = {callerSessionId:'parent',project:'Test',name:'Worker',prompt:'Do a bounded task',wait:true,timeoutMs:1000};

test('spawn requires explicit project choice, rejects malformed prompts, and protects user sessions',()=>{
  assert.equal(parseSpawn({...request,project:undefined}),null);
  assert.equal(parseSpawn({...request,prompt:''}),null);
  assert.equal(parseSpawn({...request,timeoutMs:Infinity}),null);
  assert.equal(parseSpawn({...request,noProject:true}),null);
  assert.ok(parseSpawn({...request,project:undefined,noProject:true}));
  assert.equal(canAskSession({id:'parent'},{id:'peer'}),false);
  assert.equal(canAskSession({id:'parent'},{spawnedBySessionId:'parent'}),true);
  assert.equal(canAskSession({id:'other'},{spawnedBySessionId:'parent'}),false);
  assert.equal(canAskSession({id:'parent'},{id:'peer'},true),true);
});

test('waiting worker returns its first answer and closes without retaining an empty pane',async()=>{
  const {manager,server}=fixture();
  const result=await manager.spawn(request);
  assert.equal(result.answer,'FINISHED');
  const worker=server.sessions.get(result.sessionId);
  assert.equal(worker.spawnedBySessionId,'parent');
  assert.equal(worker.prompts.length,1);
  assert.equal(worker.closed,true);
  assert.equal(worker.removePersistenceOnClose,true);
  assert.equal(worker.deleteTranscriptOnClose,true);
  assert.equal(server.askCoordinator.isActive(worker.id),false);
});

test('unready workers receive no prompt; timed-out workers stay running with their ask for worker wait',async()=>{
  const unready=fixture({ready:false});
  const result=await unready.manager.spawn({...request,timeoutMs:20});
  assert.equal(result.error,'worker_not_ready');
  assert.deepEqual(unready.server.sessions.get(result.sessionId).prompts,[]);
  assert.equal(unready.server.sessions.get(result.sessionId).closed,true);
  const timeout=fixture({answer:false});
  const expired=await timeout.manager.spawn({...request,timeoutMs:20});
  assert.equal(expired.error,'timeout');
  // fork.2: a timeout stops waiting but keeps the worker and its ask reservation for `clideck worker wait`.
  assert.equal(timeout.server.sessions.get(expired.sessionId).closed,false);
  assert.equal(timeout.server.askCoordinator.isActive(expired.sessionId),true);
  assert.match(expired.message,/clideck worker wait/);
});

test('server limits visible workers to three and refuses recursive spawning',async()=>{
  const {manager,server}=fixture({answer:false});
  const workers=await Promise.all([1,2,3].map(n=>manager.spawn({...request,name:`Worker ${n}`,wait:false})));
  assert.ok(workers.every(r=>r.ok));
  assert.equal((await manager.spawn({...request,wait:false})).error,'worker_limit');
  assert.equal((await manager.spawn({...request,callerSessionId:workers[0].sessionId})).error,'recursive_spawn_forbidden');
  for (const result of workers)server.sessions.get(result.sessionId).close();
});

 test('workers retain the caller custom launcher identity for later resume',async()=>{
  const {manager,server,caller}=fixture();
  caller.command='codex --dangerously-bypass-approvals-and-sandbox';
  Object.assign(server.persistence.list()[0],{commandId:'codex-yolo',commandLabel:'Codex Yolo'});
  const result=await manager.spawn({...request,wait:false});
  const worker=server.sessions.get(result.sessionId);
  assert.equal(worker.command,caller.command);
  assert.equal(worker.commandId,'codex-yolo');
  assert.equal(worker.commandLabel,'Codex Yolo');
  worker.close();
});

test('finished uncollected workers close PTY immediately, stay collectible for TTL, and expire afterward',async()=>{
  const {server}=fixture();
  const manager=new WorkerManager(server,{finishedTtlMs:40});
  const workers=await Promise.all([1,2,3].map(n=>manager.spawn({...request,name:`Worker ${n}`,wait:false})));
  await new Promise(resolve=>setImmediate(resolve));
  const fourth=await manager.spawn({...request,name:'Worker 4',wait:false});
  assert.equal(fourth.ok,true);
  const first=server.sessions.get(workers[0].sessionId);
  // PTY closes right on finish to release RAM while retaining only the in-memory result payload.
  assert.equal(first.closed,true);
  assert.equal(first.removePersistenceOnClose,true);
  assert.equal(first.deleteTranscriptOnClose,true);
  assert.equal((await manager.control({action:'status',callerSessionId:'parent',sessionId:workers[0].sessionId})).state,'finished');
  const listed=await manager.control({action:'list',callerSessionId:'parent'});
  assert.equal(listed.workers.find(w=>w.sessionId===workers[0].sessionId)?.collection,'ready');
  // Collecting a finished worker within TTL still returns its answer.
  const collected=await manager.control({action:'wait',callerSessionId:'parent',sessionId:workers[1].sessionId});
  assert.equal(collected.ok,true);
  assert.equal(collected.answer,'FINISHED');
  // Uncollected finished worker expires after finishedTtlMs.
  await new Promise(resolve=>setTimeout(resolve,70));
  assert.equal((await manager.control({action:'status',callerSessionId:'parent',sessionId:workers[0].sessionId})).error,'unknown_worker');
});

test('list inspects liveSession status when no task is tracked, and post-timeout failures broadcast errors',async()=>{
  const errors=[];
  const {manager,server}=fixture({answer:false});
  server.broadcastSessionError=(id,err)=>errors.push({id,err});
  // Spawn a non-waiting worker with a very short timeout so ask times out, then fail the turn afterwards.
  const spawned=await manager.spawn({...request,wait:false,timeoutMs:15});
  assert.equal(spawned.ok,true);
  await new Promise(resolve=>setTimeout(resolve,35));
  const worker=server.sessions.get(spawned.sessionId);
  worker.emit('event',{type:'turn.failed',error:'agent crashed'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(errors.length,1);
  assert.equal(errors[0].id,spawned.sessionId);

  // A live worker without a tracked task reports idle/working from liveSession instead of always working.
  const orphan=server.startSession({name:'Orphan',spawnedBySessionId:'parent',cwd:'/tmp'});
  orphan.status='idle';
  orphan.turnOpen=false;
  let listed=await manager.control({action:'list',callerSessionId:'parent'});
  assert.equal(listed.workers.find(w=>w.sessionId===orphan.id)?.state,'idle');
  orphan.turnOpen=true;
  listed=await manager.control({action:'list',callerSessionId:'parent'});
  assert.equal(listed.workers.find(w=>w.sessionId===orphan.id)?.state,'working');
  orphan.close();
});

test('failed worktree spawns clean up the created git worktree and branch',async t=>{
  const root=mkdtempSync(join(tmpdir(),'clideck-worker-wt-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const repo=join(root,'repo');
  const dataDir=join(root,'data');
  execFileSync('git',['init','-q',repo]);
  execFileSync('git',['-C',repo,'config','user.email','test@example.com']);
  execFileSync('git',['-C',repo,'config','user.name','Test']);
  writeFileSync(join(repo,'README.md'),'hi\n');
  execFileSync('git',['-C',repo,'add','README.md']);
  execFileSync('git',['-C',repo,'commit','-q','-m','init']);

  // Case 1: startSession throws after worktree creation.
  const {manager,server}=fixture({ready:false});
  server.persistence.dataDir=dataDir;
  server.configStore={get:()=>({projects:[{id:'repo',name:'Repo',path:repo}]})};
  const origStart=server.startSession.bind(server);
  server.startSession=()=>{throw new Error('boom');};
  const failed=await manager.spawn({...request,project:'Repo',worktree:true,timeoutMs:5000});
  assert.equal(failed.ok,false);
  assert.equal(failed.error,'spawn_failed');
  assert.equal(execFileSync('git',['-C',repo,'branch','--list','clideck/worker-*'],{encoding:'utf8'}).trim(),'');

  // Case 2: waitUntilReady fails after worktree creation.
  server.startSession=origStart;
  const unready=await manager.spawn({...request,project:'Repo',worktree:true,timeoutMs:30});
  assert.equal(unready.ok,false);
  assert.equal(unready.error,'worker_not_ready');
  assert.equal(existsSync(unready.worktree),false);
  assert.equal(execFileSync('git',['-C',repo,'branch','--list','clideck/worker-*'],{encoding:'utf8'}).trim(),'');
});
