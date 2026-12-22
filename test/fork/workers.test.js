const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { WorkerManager, parseSpawn, canAskSession } = require('../../src/fork/workers');
const { until } = require('../../test-support/wait');
const { AskCoordinator } = require('../../src/ask');

function fixture({ answer = true, ready = true } = {}) {
  let counter = 0;
  const caller = { id:'parent', name:'Parent', cwd:tmpdir(), provider:{id:'claude-code',supportsAsk:true}, cols:80, rows:24, closed:false, menu:[], status:'idle' };
  const records = [{...caller, provider:'claude-code'}];
  const sessions = new Map([['parent',caller]]);
  const server = { sessions, persistence:{dataDir:tmpdir(),list:()=>records},
    configStore:{get:()=>({projects:[{id:'test',name:'Test',path:tmpdir()}]})},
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

test('finished uncollected workers close PTY immediately, stay collectible for TTL, and expire afterward',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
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
  t.mock.timers.tick(40);
  assert.equal((await manager.control({action:'status',callerSessionId:'parent',sessionId:workers[0].sessionId})).error,'unknown_worker');
});

test('list inspects liveSession status when no task is tracked, and post-timeout failures broadcast errors',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const errors=[];
  const {manager,server}=fixture({answer:false});
  server.broadcastSessionError=(id,err)=>errors.push({id,err});
  // Spawn a non-waiting worker with a very short timeout so ask times out, then fail the turn afterwards.
  const spawned=await manager.spawn({...request,wait:false,timeoutMs:15});
  assert.equal(spawned.ok,true);
  t.mock.timers.tick(15);
  const worker=server.sessions.get(spawned.sessionId);
  worker.emit('event',{type:'turn.failed',error:'agent crashed'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(errors.length,1);
  assert.equal(errors[0].id,spawned.sessionId);

  // A live worker without a tracked task reports idle/working from liveSession instead of always working.
  const orphan=server.startSession({name:'Orphan',spawnedBySessionId:'parent',cwd:tmpdir()});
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
  const unready=await manager.spawn({...request,project:'Repo',worktree:true,timeoutMs:400});
  assert.equal(unready.ok,false);
  assert.equal(unready.error,'worker_not_ready');
  assert.equal(existsSync(unready.worktree),false);
  assert.equal(execFileSync('git',['-C',repo,'branch','--list','clideck/worker-*'],{encoding:'utf8'}).trim(),'');
});

function gitRepo(t) {
  const root=mkdtempSync(join(tmpdir(),'clideck-worker-wt-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const repo=join(root,'repo');
  execFileSync('git',['init','-q',repo]);
  execFileSync('git',['-C',repo,'config','user.email','test@example.com']);
  execFileSync('git',['-C',repo,'config','user.name','Test']);
  writeFileSync(join(repo,'README.md'),'hi\n');
  execFileSync('git',['-C',repo,'add','README.md']);
  execFileSync('git',['-C',repo,'commit','-q','-m','init']);
  return {repo,dataDir:join(root,'data')};
}
const branches=repo=>execFileSync('git',['-C',repo,'branch','--list','clideck/worker-*'],{encoding:'utf8'}).trim();
function worktreeFixture(t,options) {
  const {repo,dataDir}=gitRepo(t);
  const made=fixture(options);
  made.server.persistence.dataDir=dataDir;
  made.server.configStore={get:()=>({projects:[{id:'repo',name:'Repo',path:repo}]})};
  return {...made,repo,dataDir};
}
const wtRequest={...request,project:'Repo',worktree:true,timeoutMs:5000};

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const verdict = async (manager, options = {}) => (await manager.control({ action: 'worktrees', callerSessionId: 'parent', ...options })).worktrees;
async function finishedWorktree(t, options) {
  const made = worktreeFixture(t, options);
  const result = await made.manager.spawn(wtRequest);
  assert.equal(result.ok, true);
  made.server.persistence.list().splice(1);   // the real store drops a closed worker's row
  return { ...made, result };
}

test('worktree spawn reports the branch and records its owner; listing alone removes nothing', async t => {
  const { manager, repo, result } = await finishedWorktree(t);
  assert.equal(result.branch, `clideck/worker-${result.worktree.split('/').at(-1)}`);
  assert.equal(JSON.parse(readFileSync(`${result.worktree}.json`, 'utf8')).parent, 'parent');
  const listed = await verdict(manager);
  assert.deepEqual(listed.map(w => [w.path, w.state, w.branch]), [[result.worktree, 'removable', result.branch]]);
  assert.match(listed[0].reason, /clean/);
  assert.equal(existsSync(result.worktree), true);
  assert.notEqual(branches(repo), '');
});

test('prune removes a finished, clean, merged worktree, its branch and its metadata', async t => {
  const { manager, repo, result } = await finishedWorktree(t);
  const pruned = await manager.control({ action: 'worktrees', prune: true, callerSessionId: 'parent' });
  assert.equal(pruned.pruned, 1);
  assert.equal(existsSync(result.worktree), false);
  assert.equal(existsSync(`${result.worktree}.json`), false);
  assert.equal(branches(repo), '');
  assert.deepEqual(await verdict(manager), []);
});

test('prune refuses uncommitted work', async t => {
  const { manager, repo, result } = await finishedWorktree(t);
  writeFileSync(join(result.worktree, 'notes.txt'), 'unsaved\n');
  const pruned = await manager.control({ action: 'worktrees', prune: true, callerSessionId: 'parent' });
  assert.equal(pruned.pruned, 0);
  assert.match(pruned.worktrees[0].reason, /uncommitted/);
  assert.equal(existsSync(join(result.worktree, 'notes.txt')), true);
  assert.notEqual(branches(repo), '');
});

test('prune refuses a branch with commits no other ref holds, and allows it once they are merged', async t => {
  const { manager, repo, result } = await finishedWorktree(t);
  writeFileSync(join(result.worktree, 'work.txt'), 'done\n');
  git(result.worktree, 'add', 'work.txt'); git(result.worktree, 'commit', '-q', '-m', 'worker change');
  const refused = await manager.control({ action: 'worktrees', prune: true, callerSessionId: 'parent' });
  assert.equal(refused.pruned, 0);
  assert.match(refused.worktrees[0].reason, /1 commit that no other branch or tag holds/);
  assert.equal(git(repo, 'branch', '--list', result.branch).includes('worker'), true);
  git(repo, 'merge', '-q', '--ff-only', result.branch);
  assert.equal((await manager.control({ action: 'worktrees', prune: true, callerSessionId: 'parent' })).pruned, 1);
  assert.equal(readFileSync(join(repo, 'work.txt'), 'utf8'), 'done\n');
});

test('prune leaves another parent worktrees alone unless --all is given', async t => {
  const { manager, result } = await finishedWorktree(t);
  const meta = JSON.parse(readFileSync(`${result.worktree}.json`, 'utf8'));
  writeFileSync(`${result.worktree}.json`, JSON.stringify({ ...meta, parent: 'someone-else' }));
  const refused = await manager.control({ action: 'worktrees', prune: true, callerSessionId: 'parent' });
  assert.equal(refused.pruned, 0);
  assert.match(refused.worktrees[0].reason, /another parent/);
  assert.equal((await manager.control({ action: 'worktrees', prune: true, all: true, callerSessionId: 'parent' })).pruned, 1);
});

test('prune refuses a worktree a session is working in, saved or live', async t => {
  const { manager, server, result } = await finishedWorktree(t);
  server.sessions.set('user-1', { id: 'user-1', closed: false, cwd: join(result.worktree, 'sub'), provider: { id: 'shell' } });
  const refused = await manager.control({ action: 'worktrees', prune: true, callerSessionId: 'parent' });
  assert.match(refused.worktrees[0].reason, /session is working inside/);
  server.sessions.delete('user-1');
  server.persistence.list().push({ id: 'saved-1', cwd: result.worktree, provider: 'shell' });
  assert.match((await verdict(manager))[0].reason, /session is working inside/);
  assert.equal(existsSync(result.worktree), true);
});

test('prune refuses a worker that is starting or running', async t => {
  const { manager, result } = await finishedWorktree(t);
  manager.pending.add(result.worktree);
  assert.match((await verdict(manager))[0].reason, /starting/);
  manager.pending.delete(result.worktree);
  const running = worktreeFixture(t, { answer: false });
  const live = await running.manager.spawn({ ...wtRequest, wait: false });
  const refused = await running.manager.control({ action: 'worktrees', prune: true, callerSessionId: 'parent' });
  assert.equal(refused.pruned, 0);
  assert.match(refused.worktrees[0].reason, /still running/);
  assert.equal(existsSync(live.worktree), true);
  running.server.sessions.get(live.sessionId).close();
});

test('a worktree during spawn is never pruned', async t => {
  const made = worktreeFixture(t);
  const start = made.server.startSession.bind(made.server);
  let during;
  made.server.startSession = (options) => {
    during = made.manager.worktrees('parent', { prune: true });   // runs while the spawn is between git add and the session
    return start(options);
  };
  const result = await made.manager.spawn(wtRequest);
  assert.equal((await during).pruned, 0);
  assert.equal(existsSync(result.worktree), true);
});

test('prune refuses a worktree with no worker metadata', async t => {
  const { manager, result } = await finishedWorktree(t);
  rmSync(`${result.worktree}.json`);
  const refused = await manager.control({ action: 'worktrees', prune: true, callerSessionId: 'parent' });
  assert.equal(refused.pruned, 0);
  assert.match(refused.worktrees[0].reason, /no metadata/);
  assert.equal(existsSync(result.worktree), true);
});

test('cancelling a worker removes its worktree and branch',async t=>{
  const {manager,repo}=worktreeFixture(t,{answer:false});
  const result=await manager.spawn({...wtRequest,wait:false});
  assert.equal(existsSync(result.worktree),true);
  const cancelled=await manager.control({action:'cancel',callerSessionId:'parent',sessionId:result.sessionId});
  assert.equal(cancelled.state,'cancelled');
  assert.equal(existsSync(result.worktree),false);
  assert.equal(branches(repo),'');
});

test('an expired uncollected result removes a pristine worktree but keeps one with changes',async t=>{
  const {server,repo}=worktreeFixture(t);
  const manager=new WorkerManager(server,{finishedTtlMs:30});
  const untouched=await manager.spawn({...wtRequest,name:'Untouched',wait:false});
  const edited=await manager.spawn({...wtRequest,name:'Edited',wait:false});
  await new Promise(resolve=>setImmediate(resolve));
  writeFileSync(join(edited.worktree,'new.txt'),'work\n');
  await until(()=>!existsSync(untouched.worktree),{message:'pristine worktree removed on expiry'});
  assert.equal(existsSync(untouched.worktree),false);
  assert.equal(existsSync(edited.worktree),true);
  assert.match(branches(repo),/clideck\/worker-/);
});

test('cancel never removes a persisted worktree path outside the data directory',async t=>{
  const {manager,server}=worktreeFixture(t,{answer:false});
  const decoy=mkdtempSync(join(tmpdir(),'clideck-decoy-'));
  t.after(()=>rmSync(decoy,{recursive:true,force:true}));
  writeFileSync(join(decoy,'keep.txt'),'x');
  const result=await manager.spawn({...request,project:'Repo',wait:false});
  server.sessions.get(result.sessionId).workerWorktree=decoy;
  await manager.control({action:'cancel',callerSessionId:'parent',sessionId:result.sessionId});
  assert.equal(existsSync(join(decoy,'keep.txt')),true);
});

test('refusals carry a message and worker_not_ready keeps the session id',async()=>{
  const {manager,server}=fixture();
  server.getCustomCommand=()=>null;
  const cases=[
    [await manager.spawn({...request,callerSessionId:'nobody'}),'unknown_caller'],
    [await manager.spawn({...request,commandId:'missing'}),'command_unavailable'],
    [await manager.spawn({...request,project:undefined,noProject:true,preset:'shell'}),'unsupported_provider'],
    [await manager.control({action:'status',callerSessionId:'parent',sessionId:'gone'}),'unknown_worker'],
    [await manager.control({action:'bogus',callerSessionId:'parent'}),'invalid_request'],
  ];
  for (const [result,code] of cases) {
    assert.equal(result.error,code);
    assert.match(result.message,/\S{3,}/,code);
  }
  const unready=fixture({ready:false});
  const result=await unready.manager.spawn({...request,timeoutMs:20});
  assert.equal(result.error,'worker_not_ready');
  assert.ok(result.message.includes(result.sessionId));
});

test('status and cancel ignore timeoutMs, which only wait uses',async()=>{
  const {manager}=fixture({answer:false});
  const spawned=await manager.spawn({...request,wait:false});
  const status=await manager.control({action:'status',callerSessionId:'parent',sessionId:spawned.sessionId,timeoutMs:-5});
  assert.equal(status.ok,true);
  assert.equal((await manager.control({action:'wait',callerSessionId:'parent',sessionId:spawned.sessionId,timeoutMs:-5})).error,'invalid_request');
  assert.equal((await manager.control({action:'cancel',callerSessionId:'parent',sessionId:spawned.sessionId,timeoutMs:-5})).state,'cancelled');
});

test('a failed git worktree add leaves no metadata sidecar behind', async t => {
  const made = worktreeFixture(t);
  const notGit = mkdtempSync(join(tmpdir(), 'clideck-not-git-'));
  t.after(() => rmSync(notGit, { recursive: true, force: true }));
  made.server.configStore = { get: () => ({ projects: [{ id: 'plain', name: 'Plain', path: notGit }] }) };
  const result = await made.manager.spawn({ ...wtRequest, project: 'Plain' });
  assert.equal(result.error, 'spawn_failed');
  const { readdirSync } = require('fs');
  assert.deepEqual(readdirSync(join(made.dataDir, 'worktrees')), []);
});
