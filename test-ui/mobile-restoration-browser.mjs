import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {engineName,launchBrowser,isFirefox,HeadlessServer,assertBundleServed} from './browser-harness.mjs';
const name=engineName;
const dir=mkdtempSync(join(tmpdir(),'clideck-restoration-')),repo=join(dir,'repo'),other=join(dir,'other');mkdirSync(repo);
const git=(...args)=>execFileSync('git',args,{cwd:repo,stdio:'pipe'});
git('init','-b','main');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
writeFileSync(join(repo,'sample.txt'),'first\nsecond\n');git('add','.');git('commit','-m','fixture');git('worktree','add','-b','other',other);
writeFileSync(join(repo,'sample.txt'),'first\nstaged\n');git('add','.');writeFileSync(join(repo,'sample.txt'),'first\nunstaged\n');
writeFileSync(join(repo,'long-name-for-phone-review.txt'),'a very long line '.repeat(60)+'\n');
const beforeIndex=git('diff','--cached').toString(),beforeWork=git('diff').toString();
const server=new HeadlessServer({port:0,dataDir:join(dir,'data'),cwd:repo,requireProtocol:true});
const evidence=process.env.RESTORATION_EVIDENCE;if(evidence)mkdirSync(evidence,{recursive:true});let browser, diagnosticPage;const passed=[],errors=[];
try {
 server.configStore.update({onboarding:{completed:true,seenTips:['about-me','guided-tour']}});const {httpUrl}=await server.listen();await assertBundleServed(httpUrl);
 const input=new Map();const fixture=label=>{const s=server.startSession({provider:{id:'shell',supportsAsk:false,statusFromActivity:true,activityIdleMs:30,createLaunch:()=>({command:process.execPath,args:['-e',"process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',()=>{});process.stdout.write('READY\\r\\n')"]})},cwd:repo,name:label,cols:80,rows:24,port:server.port},true);input.set(s.id,[]);const write=s.terminal.write.bind(s.terminal);s.terminal.write=data=>{input.get(s.id).push(data);write(data);};return s;};
 const a=fixture('A deliberately long session name for a phone'),b=fixture('Second session');
 browser=await launchBrowser();
 const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true,colorScheme:'dark',...(name!=='firefox'?{isMobile:true}:{})});
 let page=await context.newPage();diagnosticPage=page;page.on('pageerror',e=>errors.push(e.message));
 // The phone layout keeps #conn-text in the off-canvas sidebar drawer, so it is never visible there; the
 // user-facing signal is the .connection-status banner, hidden while connected and showing the reason otherwise.
 const connected=async timeout=>{await page.locator('#conn-text').filter({hasText:'live'}).waitFor({state:'attached',timeout});await page.locator('.connection-status').waitFor({state:'hidden',timeout});};
 const disconnected=async()=>{await page.locator('#conn-text').filter({hasText:'offline'}).waitFor({state:'attached'});await page.locator('.connection-status').filter({hasText:'offline'}).waitFor();};
 const ready=async()=>{await page.goto(httpUrl);await connected();};
 const select=async id=>{await page.getByRole('button',{name:'Sessions',exact:true}).tap();await page.locator(`.row[data-id="${id}"]`).tap();};
 const draft=()=>page.getByRole('textbox',{name:'Prompt',exact:true});
 const tools=async()=>{if(await page.locator('#mobile-composer-accessories').isHidden()){await page.getByRole('button',{name:'Terminal tools',exact:true}).tap();await page.locator('#mobile-composer-accessories').waitFor({timeout:2000});}};
 const poll=async(fn,timeout=2000)=>{const end=Date.now()+timeout;while(!fn()&&Date.now()<end)await page.waitForTimeout(20);};
 const check=async(label,fn)=>{await fn();passed.push(label);console.log('PASS:',name,label);};
 await context.route('**/css/app.css',route=>route.request().frame().parentFrame()?route.fulfill({status:403,contentType:'text/html',body:'Sign in required'}):route.continue());
 await ready();await select(a.id);
 await page.evaluate(()=>{window.mobileEvents=[];for(const type of ['pointerdown','pointerup','mousedown','click'])document.querySelector('#mobile-composer').addEventListener(type,e=>window.mobileEvents.push([type,e.target.id,e.defaultPrevented,document.querySelector('#mobile-composer-tools').getAttribute('aria-expanded')]),true);});
 await check('default composer and exclusive input',async()=>{await draft().waitFor();assert.equal(await page.locator('.xterm-helper-textarea').isDisabled(),true);assert.equal(await page.locator('#mobile-composer-accessories').isHidden(),true);});
 await check('send once and keep keyboard',async()=>{await draft().fill('Unicode 日本語 👩🏽‍💻');const before=input.get(a.id).length;await page.getByRole('button',{name:'Send',exact:true}).evaluate(el=>{el.click();el.click();});await poll(()=>input.get(a.id).slice(before).some(x=>x.includes('Unicode')));await page.waitForTimeout(50);assert.equal(input.get(a.id).slice(before).filter(x=>x.includes('Unicode')).length,1);assert.equal(await draft().evaluate(el=>document.activeElement===el),true);});
 await check('IME Enter does not submit',async()=>{await draft().fill('IME draft');const before=input.get(a.id).length;await draft().evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true})));await page.waitForTimeout(50);assert.equal(input.get(a.id).length,before);});
 await check('Enter reported as a line break sends once; Shift+Enter keeps its newline',async()=>{await draft().fill('LINE BREAK');const before=input.get(a.id).length;const result=await draft().evaluate(el=>{const sent=new InputEvent('beforeinput',{inputType:'insertLineBreak',bubbles:true,cancelable:true});el.dispatchEvent(sent);el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',shiftKey:true,bubbles:true,cancelable:true}));const shifted=new InputEvent('beforeinput',{inputType:'insertLineBreak',bubbles:true,cancelable:true});el.dispatchEvent(shifted);return {sent:sent.defaultPrevented,shifted:shifted.defaultPrevented};});await poll(()=>input.get(a.id).slice(before).some(x=>x.includes('LINE BREAK')));assert.equal(result.sent,true);assert.equal(result.shifted,false);assert.equal(input.get(a.id).slice(before).filter(x=>x.includes('LINE BREAK')).length,1);assert.equal(await draft().inputValue(),'');await draft().fill('IME draft');});
 await check('drawer keys preserve draft and keyboard',async()=>{await tools();const before=input.get(a.id).length;for(const label of ['Esc','Tab','Up','Down','Enter','Ctrl+C'])await page.getByRole('button',{name:label,exact:true}).tap();await poll(()=>input.get(a.id).length-before>=6);assert.deepEqual(input.get(a.id).slice(before),['\x1b','\t','\x1b[A','\x1b[B','\r','\x03']);assert.equal(await draft().inputValue(),'IME draft');assert.equal(await draft().evaluate(el=>document.activeElement===el),true);});
 await check('Direct is explicit and reversible',async()=>{await page.getByRole('button',{name:'Direct terminal input'}).tap();assert.equal(await page.locator('.xterm-helper-textarea').isDisabled(),false);await tools();await page.getByRole('button',{name:'Direct terminal input'}).tap();assert.equal(await page.locator('.xterm-helper-textarea').isDisabled(),true);assert.equal(await draft().inputValue(),'IME draft');});
 await check('paste without submit and UTF-8 limit',async()=>{await draft().fill('PASTE_ONLY');await tools();const before=input.get(a.id).length;await page.getByRole('button',{name:'Paste draft',exact:true}).tap();await poll(()=>input.get(a.id).slice(before).some(x=>x.includes('PASTE_ONLY')));const sent=input.get(a.id).slice(before).find(x=>x.includes('PASTE_ONLY'));assert.ok(sent&&!sent.endsWith('\r'));await draft().fill('🦊'.repeat(18000));assert.equal(await page.getByRole('button',{name:'Send',exact:true}).isDisabled(),true);await draft().fill('IME draft');});
 await check('storage denial retains RAM draft',async()=>{await page.evaluate(()=>{window.originalStorageSet=Storage.prototype.setItem;Storage.prototype.setItem=()=>{throw new DOMException('Denied','SecurityError');};});await draft().fill('RAM draft');await select(b.id);await select(a.id);assert.equal(await draft().inputValue(),'RAM draft');await page.evaluate(()=>{Storage.prototype.setItem=window.originalStorageSet;});await draft().fill('IME draft');});
 await check('selection and return to composer',async()=>{await tools();await page.getByRole('button',{name:'Select terminal text',exact:true}).tap();assert.equal(await page.locator('body').evaluate(el=>el.classList.contains('mobile-selection-active')),true);await page.getByRole('button',{name:'Done',exact:true}).tap();assert.equal(await draft().inputValue(),'IME draft');assert.equal(await page.locator('.xterm-helper-textarea').isDisabled(),true);});
 await check('session isolation',async()=>{await select(b.id);assert.equal(await draft().inputValue(),'');await draft().fill('B only');await select(a.id);assert.equal(await draft().inputValue(),'IME draft');});
 await check('persistent draft through tab close',async()=>{await draft().fill('Survives closing this tab');await page.close();page=await context.newPage();diagnosticPage=page;page.on('pageerror',e=>errors.push(e.message));await ready();await select(a.id);assert.equal(await draft().inputValue(),'Survives closing this tab');});
 await check('old draft keys are no longer read and there is no recovery list',async()=>{await page.evaluate(id=>{localStorage.setItem('clideck.composerDraft.'+id,'Old v1 draft');sessionStorage.setItem('clideck.terminal-draft.v1:'+id,JSON.stringify({text:'Old fork4 draft',pending:1}));},a.id);await page.reload();await connected();await select(a.id);await tools();assert.equal(await draft().inputValue(),'Survives closing this tab');assert.equal(await page.getByRole('combobox',{name:'Recovered drafts'}).count(),0);});
 await check('discard leaves nothing to recover',async()=>{await tools();page.once('dialog',d=>d.accept());await page.getByRole('button',{name:'Discard current draft',exact:true}).tap();await page.reload();await connected();await select(a.id);assert.equal(await draft().inputValue(),'');assert.equal(await page.evaluate(id=>localStorage.getItem('clideck.draft.v2:'+id),a.id),null,'an empty draft stores nothing');});
 await check('large PNG preparation preserves attachment flow',async()=>{
  const data=await page.evaluate(()=>{const c=document.createElement('canvas');c.width=4096;c.height=200;const ctx=c.getContext('2d');for(let x=0;x<4096;x++){ctx.fillStyle=`rgb(${x%255},${(x*7)%255},${(x*17)%255})`;ctx.fillRect(x,0,1,200);}return c.toDataURL('image/png').split(',')[1];});
  const response=page.waitForResponse(r=>r.url().includes('/clipboard-image')&&r.request().method()==='POST');await page.locator('#mobile-composer-file').setInputFiles({name:'large.png',mimeType:'image/png',buffer:Buffer.from(data,'base64')});const uploaded=await (await response).json();const body=readFileSync(uploaded.path);assert.equal(body.readUInt32BE(16),2048);assert.equal(body.readUInt32BE(20),100);await page.waitForFunction(path=>[...document.querySelectorAll('#mobile-composer .attachment-item[data-state="ready"]')].some(el=>el.title===path),uploaded.path);
 });
 await check('image picker uses session draft',async()=>{const response=page.waitForResponse(r=>r.url().includes('/clipboard-image'));await page.locator('#mobile-composer-file').setInputFiles({name:'image.png',mimeType:'image/png',buffer:Buffer.from([137,80,78,71,13,10,26,10])});const uploaded=await (await response).json();await page.waitForFunction(path=>[...document.querySelectorAll('#mobile-composer .attachment-item[data-state="ready"]')].some(el=>el.title===path),uploaded.path);assert.equal(input.get(a.id).some(x=>x.includes('.png')),false);});
 await check('offline send keeps text',async()=>{const text=await draft().inputValue();await context.setOffline(true);for(const socket of server.clients)socket.close();await disconnected();await page.getByRole('button',{name:'Send',exact:true}).tap();assert.equal(await draft().inputValue(),text);await context.setOffline(false);await connected(15000);});
 await check('Git phone workspace and read-only state',async()=>{
  const beforeIndex=git('diff','--cached').toString(),beforeWork=git('diff').toString();
  await page.getByRole('button',{name:'Git changes',exact:true}).waitFor();await page.waitForFunction(()=>!document.querySelector('.mobile-git').disabled,{},{timeout:5000});await page.getByRole('button',{name:'Git changes',exact:true}).tap();
  // The Changes view (fork) replaces the plugin's workspace: unified only, the file list is a drawer.
  await page.locator('.chg-root .chg-file').first().waitFor({timeout:15000});assert.equal(await draft().isVisible(),false);
  await page.locator('.chg-files-btn').tap();await page.locator('.chg-row').filter({hasText:'sample.txt'}).first().waitFor();
  await page.locator('.chg-row').filter({hasText:'sample.txt'}).first().tap();
  assert.equal(await page.locator('.chg-mode-seg').isVisible(),false);
  await page.locator('.chg-repo-btn').tap();await page.locator('.chg-repos.pop .chg-repo-row').first().waitFor();assert.ok(await page.locator('.chg-repos.pop .chg-repo-row').first().evaluate(el=>el.getBoundingClientRect().height>=44),'repository rows are touch sized');assert.equal(await page.locator('.chg-bar').evaluate(el=>el.inert),true,'the bar is inert behind the sheet');await page.locator('.chg-repos-close').tap();assert.equal(await page.locator('.chg-repo-btn').evaluate(el=>document.activeElement===el),true,'focus returns to the repository button');
  assert.ok(await page.locator('.chg-root').evaluate(el=>el.scrollWidth<=el.clientWidth+1),'no horizontal overflow in the view');
  if(evidence)await page.screenshot({path:join(evidence,`${name}-git-phone.png`)});
  assert.equal(git('diff','--cached').toString(),beforeIndex);assert.equal(git('diff').toString(),beforeWork);
  await page.getByRole('tab',{name:'Terminal',exact:true}).tap();await draft().waitFor();assert.equal(await draft().evaluate(el=>document.activeElement===el),false);
 });
 await check('drawer dismissal',async()=>{await page.getByRole('button',{name:'Sessions',exact:true}).tap();await page.getByRole('button',{name:'Close sessions',exact:true}).tap({position:{x:385,y:300}});assert.equal(await page.locator('body').evaluate(el=>el.classList.contains('fork-sidebar-open')),false);});
 await check('Files drawer opens from the header menu and closes on outside tap and Escape',async()=>{
  const dock=page.locator('#files-dock'),drawerOpen=()=>dock.evaluate(el=>el.classList.contains('is-drawer-open'));
  assert.equal(await drawerOpen(),false);assert.equal(await dock.isVisible(),false,'the closed drawer is off screen and hidden');
  await page.getByRole('button',{name:'Session actions',exact:true}).tap();await page.getByRole('button',{name:'Files',exact:true}).tap();
  await page.locator('.fdock-row',{hasText:'sample.txt'}).waitFor();assert.equal(await drawerOpen(),true);
  await page.waitForTimeout(350);const box=await dock.boundingBox();assert.ok(box.x>0&&box.x+box.width<=391&&box.width<=360,'the drawer fits the phone');
  assert.ok(await page.locator('.fdock-row').first().evaluate(el=>el.getBoundingClientRect().height>=44),'rows are touch sized');
  const finder=page.locator('.fdock-search-input');
  assert.ok(await finder.evaluate(el=>parseFloat(getComputedStyle(el).fontSize)>=16),'the search field is 16 px so a phone does not zoom');
  await finder.fill('sample');await page.locator('.fdock-res').first().waitFor();
  assert.ok(await page.locator('.fdock-res').first().evaluate(el=>el.getBoundingClientRect().height>=44),'result rows are touch sized');
  assert.ok(await page.locator('.fdock-tree').isHidden(),'the results replace the tree in the drawer');
  await finder.press('Escape');assert.equal(await drawerOpen(),true,'Escape in the field clears the search first, the drawer stays');
  assert.ok(await page.locator('.fdock-tree').isVisible());assert.equal(await finder.inputValue(),'');
  if(evidence)await page.screenshot({path:join(evidence,`${name}-files-drawer.png`)});
  if(evidence){await page.emulateMedia({colorScheme:'light'});await page.waitForTimeout(300);await page.screenshot({path:join(evidence,`${name}-files-drawer-light.png`)});await page.emulateMedia({colorScheme:'dark'});await page.waitForTimeout(300);}
  await page.locator('.fdock-backdrop').tap({position:{x:10,y:400}});assert.equal(await drawerOpen(),false);
  await page.getByRole('button',{name:'Session actions',exact:true}).tap();await page.getByRole('button',{name:'Files',exact:true}).tap();assert.equal(await drawerOpen(),true);
  await page.keyboard.press('Escape');assert.equal(await drawerOpen(),false);
  assert.equal(await page.locator('body').evaluate(el=>el.scrollWidth<=el.clientWidth+1),true,'the off-screen drawer adds no horizontal scroll');
 });
 for(const [label,width,height] of [['small',320,568],['android',360,740],['phone',390,844],['large',430,932],['tablet',768,1024],['landscape',844,390],['keyboard',390,330],['small-keyboard',320,270],['landscape-keyboard',844,240],['tiny-keyboard',320,210]])await check('layout-'+label,async()=>{
  await page.setViewportSize({width,height});await tools();await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));const failures=await page.evaluate(()=>{
   const errors=[];for(const selector of ['.fork-mobile-nav','.th-name','.mobile-git','.mobile-more','#mobile-composer-tools','#mobile-composer-text','#mobile-composer-send']){
    const el=document.querySelector(selector),r=el.getBoundingClientRect();if(r.top<0||r.bottom>visualViewport.height+1||r.left<0||r.right>innerWidth+1)errors.push(selector+' outside viewport');
    for(const [x,y]of [[r.left+6,r.top+6],[r.right-6,r.bottom-6],[r.right-6,r.top+6],[r.left+6,r.bottom-6],[r.left+r.width/2,r.top+r.height/2]]){const hit=document.elementFromPoint(x,y);if(!el.contains(hit))errors.push(selector+' obstructed');}
   }return errors;
  });assert.deepEqual(failures,[]);if(evidence)await page.screenshot({path:join(evidence,`${name}-${label}.png`)});
 });
 await check('keyboard pan and pinch layout stability',async()=>{await page.setViewportSize({width:390,height:420});await page.evaluate(()=>{Object.defineProperty(visualViewport,'height',{configurable:true,value:330});Object.defineProperty(visualViewport,'offsetTop',{configurable:true,value:90});visualViewport.dispatchEvent(new Event('resize'));});await page.waitForFunction(()=>document.querySelector('.app')?.style.getPropertyValue('--mobile-height')==='330px');const r=await page.locator('#mobile-composer-text').boundingBox();assert.ok(r.y>=90&&r.y+r.height<=421);await page.evaluate(()=>{Object.defineProperty(visualViewport,'scale',{configurable:true,value:2});visualViewport.dispatchEvent(new Event('resize'));});await page.waitForFunction(()=>document.querySelector('.app')?.style.getPropertyValue('--mobile-height')==='420px');assert.equal(await page.locator('.app').evaluate(el=>el.style.getPropertyValue('--mobile-height')),'420px');await page.evaluate(()=>{delete visualViewport.scale;delete visualViewport.height;delete visualViewport.offsetTop;visualViewport.dispatchEvent(new Event('resize'));});});
 await check('explicit desktop mode has a return control',async()=>{await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'Session actions',exact:true}).tap();await page.getByRole('combobox',{name:'Interface mode'}).selectOption('desktop');await page.waitForFunction(()=>!document.body.classList.contains('mobile-ui'));await page.getByRole('combobox',{name:'Interface mode'}).selectOption('touch');await draft().waitFor();});
 await check('light theme keeps full phone controls',async()=>{await page.emulateMedia({colorScheme:'light'});if(evidence)await page.screenshot({path:join(evidence,`${name}-light-phone.png`)});assert.equal(await draft().isVisible(),true);});
 if(await page.locator('#mobile-composer-accessories').isVisible())await page.getByRole('button',{name:'Terminal tools',exact:true}).tap();if(evidence)await page.screenshot({path:join(evidence,`${name}-default-composer.png`)});
 assert.deepEqual(errors,[]);if(evidence)writeFileSync(join(evidence,`${name}-results.json`),JSON.stringify(passed,null,2));console.log(`PASS ${name}: ${passed.length} restoration scenarios`);
} catch(error){console.error('Browser events',await diagnosticPage?.evaluate(()=>window.mobileEvents));console.error('Browser errors',errors);console.error(await diagnosticPage?.locator('body').innerText());if(evidence)await diagnosticPage?.screenshot({path:join(evidence,name+'-failure.png')});console.error(error);throw error;}finally{await browser?.close();await server.close();rmSync(dir,{recursive:true,force:true});}
