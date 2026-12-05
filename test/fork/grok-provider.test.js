const test=require('node:test');
const assert=require('node:assert/strict');
const {HeadlessServer}=require('../../src/server');
const {existsSync,mkdtempSync,mkdirSync,writeFileSync,rmSync}=require('fs');
const {tmpdir}=require('os');
const {join,dirname}=require('path');
const {grokProvider,transcriptPath,latestReply}=require('../../src/fork/grok-provider');
const {createCustomCommandProvider}=require('../../src/custom-command');
const hooks=require('../../src/fork/grok-hooks');

test('Grok launch keeps account flags, injects guide, resumes and uses minimal touch UI',t=>{
 const root=mkdtempSync(join(tmpdir(),'grok-provider-test-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const provider=createCustomCommandProvider({providerId:'grok',command:'grok --permission-mode bypassPermissions --sandbox off',env:{ACCOUNT:'fixture'}});
 const launch=provider.createLaunch({port:1234,grokConfigRoot:root,agentGuide:'guide',touchUi:true,resumeHandle:'old-id',hookToken:'fresh'});
 assert.deepEqual(launch.args,['--permission-mode','bypassPermissions','--sandbox','off','--minimal','--resume','old-id','--rules','guide']);
 assert.equal(launch.nativeScroll,true);
 assert.equal(launch.env.ACCOUNT,'fixture');assert.equal(launch.env.CLIDECK_HOOK_TOKEN,'fresh');
 assert.equal(existsSync(hooks.configPath(root)),true);
 assert.equal(grokProvider.supportsAsk,true);
});

test('Grok canonical reply ignores tool messages and never reuses the preceding user turn',t=>{
 const root=mkdtempSync(join(tmpdir(),'grok-transcript-test-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const path=transcriptPath('/tmp/work','00000000-0000-0000-0000-000000000001',root);mkdirSync(dirname(path),{recursive:true});
 const rows=[{type:'user',content:'question'},{type:'assistant',content:'tool preamble',tool_calls:[{}]},{type:'tool_result',content:'result'},{type:'assistant',content:'Canonical answer'}];
 const save=()=>writeFileSync(path,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');save();
 assert.equal(latestReply(path),'Canonical answer');rows.push({type:'user',content:'new question'});save();assert.equal(latestReply(path),'');
 assert.equal(transcriptPath('/tmp/work','../../outside',root),'');
});

test('Grok recognizes both the boxed desktop prompt and the minimal mobile footer',()=>{
 assert.equal(grokProvider.screen.hasInputPrompt(['│ ❯                    │']),true);
 assert.equal(grokProvider.screen.hasInputPrompt(['Enter:send  Alt+Enter:newline']),true);
 assert.equal(grokProvider.screen.hasInputPrompt(['Working on a task']),false);
});

test('Grok installs hooks only for a real session launch, never into a config root without a hook token',t=>{
 const root=mkdtempSync(join(tmpdir(),'grok-no-token-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const launch=grokProvider.createLaunch({grokConfigRoot:root,agentGuide:'guide'});
 assert.equal(existsSync(hooks.configPath(root)),false);
 assert.deepEqual(launch.env,{});
 grokProvider.createLaunch({grokConfigRoot:root,agentGuide:'guide',hookToken:'tok'});
 assert.equal(hooks.complete(root),true);
});

// Grok posts through the generic route (/hooks/:id/:route) with the shared helper; this drives the real server.
async function grokServer(t,{cwd='/tmp/work',root}={}){
 const dataDir=mkdtempSync(join(tmpdir(),'grok-hook-server-'));
 const server=new HeadlessServer({port:0,dataDir});
 t.after(async()=>{await server.close();rmSync(dataDir,{recursive:true,force:true});});
 const {httpUrl}=await server.listen();
 const seen=[],archived=[],recorded=[];
 const session={id:'pane',closed:false,provider:grokProvider,hookToken:'secret-token',cwd,launchOptions:{grokConfigRoot:root},
  handleHook:(route,payload)=>seen.push({route,payload}),recordResumeMetadata:m=>recorded.push(m),close(){this.closed=true;},waitForClose:()=>Promise.resolve()};
 server.sessions.set('pane',session);
 server.archive.hook=(...args)=>archived.push(args);
 const post=(route,body,token='secret-token')=>fetch(`${httpUrl}/hooks/pane/${route}`,{method:'POST',
  headers:{'Content-Type':'application/json',...(token&&{'X-Clideck-Launch':token})},body:JSON.stringify(body)});
 return {session,seen,archived,recorded,post};
}

test('Grok hooks ignore missing and stale launch tokens after restart',async t=>{
 const {post,seen,archived}=await grokServer(t);
 const body={sessionId:'00000000-0000-0000-0000-000000000001'};
 for(const token of [null,'old-launch','secret-token'])assert.equal((await post('start',body,token)).status,204);
 assert.equal(seen.length,1);
 assert.equal(archived.length,1);
 assert.equal(archived[0][1],'start');
 assert.equal(grokProvider.interruptInput,'\x03');
});

test('Grok hooks drop subagents and other conversations, guard non-object payloads, and skip latestReply for non-end_turn stops',async t=>{
 const root=mkdtempSync(join(tmpdir(),'grok-hook-sec-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const sid='00000000-0000-0000-0000-000000000002';
 const path=transcriptPath('/tmp/work',sid,root);mkdirSync(dirname(path),{recursive:true});
 writeFileSync(path,JSON.stringify({type:'assistant',content:'Transcript answer'})+'\n');
 const {post,seen,session,recorded}=await grokServer(t,{root});

 await post('stop',{sessionId:sid,subagentType:'explore'});
 assert.equal(seen.length,0);

 await post('stop',{sessionId:sid,reason:'cancelled'});
 assert.equal(seen.at(-1).payload.last_assistant_message,'');

 await post('stop',{sessionId:sid,reason:'end_turn'});
 assert.equal(seen.at(-1).payload.last_assistant_message,'Transcript answer');
 assert.equal(seen.at(-1).payload.transcript_path,path);
 assert.equal(recorded.at(-1).transcriptPath,path);

 // The first session-start adopts the conversation; a later hook for another conversation is dropped.
 await post('session-start',{sessionId:sid});
 const count=seen.length;
 await post('stop',{sessionId:'00000000-0000-0000-0000-000000000009',reason:'end_turn'});
 assert.equal(seen.length,count);
 assert.equal(session.resumeHandle,sid);
});

test('a null hook body is treated as an empty payload',async t=>{
 const {post,seen}=await grokServer(t);
 assert.equal((await post('idle',null)).status,204);
 assert.equal(seen.length,1);
});

test('Grok hook payloads carry the raw hook JSON once, not a second copy as a string',async t=>{
 const {post,archived}=await grokServer(t);
 await post('stop',{sessionId:'00000000-0000-0000-0000-000000000004',reason:'end_turn',last_assistant_message:'x'.repeat(2000)});
 assert.equal(Object.hasOwn(archived[0][2],'payload'),false);
 assert.ok(JSON.stringify(archived[0][2]).length<2600);
});

test('custom Grok rules merge once with integration rules and session flags',t=>{
 const root=mkdtempSync(join(tmpdir(),'grok-rules-test-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const provider=createCustomCommandProvider({providerId:'grok',command:'grok --rules "User project rules" --sandbox off'});
 const launch=provider.createLaunch({port:1234,grokConfigRoot:root,agentGuide:'Integration guide',extraArgs:['--rules=Session rules','--permission-mode','bypassPermissions']});
 assert.deepEqual(launch.extraArgs,[]);
 assert.equal(launch.nativeScroll,false);
 assert.equal(provider.createLaunch({port:1234,grokConfigRoot:root,extraArgs:['--minimal']}).nativeScroll,true);
 assert.equal(launch.args.filter(arg=>arg==='--rules').length,1);
 assert.equal(launch.args[launch.args.indexOf('--rules')+1],'User project rules\n\nSession rules\n\nIntegration guide');
 assert.deepEqual(launch.args.slice(0,4),['--sandbox','off','--permission-mode','bypassPermissions']);
});
