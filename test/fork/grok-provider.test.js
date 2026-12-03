const test=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('child_process');
const http=require('http');
const {mkdtempSync,mkdirSync,writeFileSync,rmSync}=require('fs');
const {tmpdir}=require('os');
const {join,dirname}=require('path');
const {grokProvider,transcriptPath,latestReply}=require('../../src/fork/grok-provider');
const {createCustomCommandProvider}=require('../../src/custom-command');

test('Grok launch keeps account flags, injects guide, resumes and uses minimal touch UI',t=>{
 const root=mkdtempSync(join(tmpdir(),'grok-provider-test-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const provider=createCustomCommandProvider({providerId:'grok',command:'grok --permission-mode bypassPermissions --sandbox off',env:{ACCOUNT:'fixture'}});
 const launch=provider.createLaunch({port:1234,grokConfigRoot:root,agentGuide:'guide',touchUi:true,resumeHandle:'old-id',hookToken:'fresh'});
 assert.deepEqual(launch.args,['--permission-mode','bypassPermissions','--sandbox','off','--minimal','--resume','old-id','--rules','guide']);
 assert.equal(launch.nativeScroll,true);
 assert.equal(launch.env.ACCOUNT,'fixture');assert.equal(launch.env.CLIDECK_GROK_LAUNCH,'fresh');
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

test('Grok ignores missing and stale launch tokens after restart',async()=>{
 const {handleLegacyHook}=require('../../src/fork/grok-provider');let calls=0;
 const archived=[];
 const session={provider:{id:'grok'},hookToken:'new-launch',cwd:'/tmp',launchOptions:{},handleHook:()=>calls++,recordResumeMetadata:()=>{}};
 const server={host:'127.0.0.1',sessions:new Map([['pane',session]]),persistence:{recordResumeMetadata:()=>{}},archive:{hook:(...args)=>archived.push(args)}};
 for(const token of [undefined,'old-launch','new-launch']){
  const req={socket:{remoteAddress:'127.0.0.1'},headers:{host:'127.0.0.1:4000',...(token&&{'x-clideck-launch':token})}};
  const res={writeHead(){return this;},end(){}};
  await handleLegacyHook(server,req,res,'start',async()=>({clideck_id:'pane',session_id:'00000000-0000-0000-0000-000000000001'}));
 }
 assert.equal(calls,1);
 assert.equal(archived.length,1);
 assert.equal(archived[0][1],'start');
 assert.equal(grokProvider.interruptInput,'\x03');
});

test('Grok legacy hook rejects non-loopback remotes, guards non-object payloads, and skips latestReply for non-end_turn stops',async t=>{
 const {handleLegacyHook}=require('../../src/fork/grok-provider');
 const root=mkdtempSync(join(tmpdir(),'grok-hook-sec-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const sid='00000000-0000-0000-0000-000000000002';
 const path=transcriptPath('/tmp/work',sid,root);mkdirSync(dirname(path),{recursive:true});
 writeFileSync(path,JSON.stringify({type:'assistant',content:'Transcript answer'})+'\n');
 const seen=[];
 const session={id:'pane',provider:{id:'grok'},hookToken:'secret-token',cwd:'/tmp/work',launchOptions:{grokConfigRoot:root},handleHook:(route,payload)=>seen.push({route,payload}),recordResumeMetadata:()=>{}};
 const server={host:'127.0.0.1',sessions:new Map([['pane',session]]),persistence:{recordResumeMetadata:()=>{}}};
 const makeRes=()=>{const r={status:0,writeHead(code){this.status=code;return this;},end(){}};return r;};

 // Non-loopback remote address is rejected with 403.
 const remoteRes=makeRes();
 await handleLegacyHook(server,{socket:{remoteAddress:'192.0.2.1'},headers:{host:'127.0.0.1:4000','x-clideck-launch':'secret-token'}},remoteRes,'stop',async()=>({clideck_id:'pane',session_id:sid}));
 assert.equal(remoteRes.status,403);
 assert.equal(seen.length,0);

 // Non-object raw payload (e.g. "null") is safely defaulted, and non-end_turn reason skips latestReply.
 const cancelRes=makeRes();
 await handleLegacyHook(server,{socket:{remoteAddress:'127.0.0.1'},headers:{host:'127.0.0.1:4000','x-clideck-launch':'secret-token'}},cancelRes,'stop',async()=>({clideck_id:'pane',session_id:sid,reason:'cancelled',payload:'null'}));
 assert.equal(cancelRes.status,204);
 assert.equal(seen.at(-1).payload.last_assistant_message,'');

 // end_turn stop reads latestReply from transcript.
 const endTurnRes=makeRes();
 await handleLegacyHook(server,{socket:{remoteAddress:'127.0.0.1'},headers:{host:'127.0.0.1:4000','x-clideck-launch':'secret-token'}},endTurnRes,'stop',async()=>({clideck_id:'pane',session_id:sid,reason:'end_turn',payload:'{}'}));
 assert.equal(endTurnRes.status,204);
 assert.equal(seen.at(-1).payload.last_assistant_message,'Transcript answer');
});

test('bin/grok-hook.js exits silently for standalone Grok without session/launch env and posts when launched by CliDeck',async t=>{
 const hits=[];
 const server=http.createServer((req,res)=>{
  let body='';req.setEncoding('utf8');req.on('data',c=>{body+=c;});
  req.on('end',()=>{hits.push({url:req.url,launch:req.headers['x-clideck-launch'],body:JSON.parse(body)});res.writeHead(204).end();});
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>server.close());
 const {port}=server.address();
 const script=join(__dirname,'../../bin/grok-hook.js');

 const runHook=(args,input,env)=>new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[script,...args],{env});
  child.on('error',reject);
  child.on('close',status=>resolve({status}));
  child.stdin.end(input);
 });

 // Standalone Grok (missing CLIDECK_SESSION_ID or CLIDECK_GROK_LAUNCH) must exit 0 without sending anything.
 const standalone=await runHook([String(port),'stop'],JSON.stringify({prompt:'private standalone prompt'}),
  {PATH:process.env.PATH,CLIDECK_URL:`http://127.0.0.1:${port}`});
 assert.equal(standalone.status,0);
 assert.equal(hits.length,0);

 // Managed Grok with session id and launch token posts cleanly.
 const managed=await runHook([String(port),'stop'],JSON.stringify({sessionId:'00000000-0000-0000-0000-000000000003',reason:'end_turn'}),
  {PATH:process.env.PATH,CLIDECK_URL:`http://127.0.0.1:${port}`,CLIDECK_SESSION_ID:'pane-1',CLIDECK_GROK_LAUNCH:'tok-1'});
 assert.equal(managed.status,0);
 assert.equal(hits.length,1);
 assert.equal(hits[0].url,'/hook/grok/stop');
 assert.equal(hits[0].launch,'tok-1');
 assert.equal(hits[0].body.clideck_id,'pane-1');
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
