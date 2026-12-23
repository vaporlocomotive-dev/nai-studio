/** Folder workflows in an isolated local store/browser; never uses live accounts or images. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const executable=process.env.NAI_UI_BROWSER??['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/google-chrome'].find(existsSync);
if(!executable)throw new Error('Set NAI_UI_BROWSER to an installed Chromium browser.');
const [{createApp},{Store},{Studio}]=await Promise.all(['index','store','studio'].map(n=>import(pathToFileURL(path.join(root,'dist','server',`${n}.js`)).href)));
const temp=await mkdtemp(path.join(os.tmpdir(),'nai-folders-ui-'));
let store,studio,server,browser,socket,sessionId,providerCalls=0,nextId=0;
const pending=new Map(),errors=[],checks=[];
const pause=ms=>new Promise(r=>setTimeout(r,ms));
function send(method,params={},session=sessionId){const id=++nextId;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{pending.delete(id);reject(new Error(`CDP timeout: ${method}`));},45000);pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params,...(session?{sessionId:session}:{})}));});}
async function evaluate(expression){const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;}
async function until(expression){for(let i=0;i<70;i++){if(await evaluate(`Boolean(${expression})`))return;await pause(100);}throw new Error(`UI condition timed out: ${expression}`);}
async function clickText(text,scope='document'){await evaluate(`(()=>{const b=[...${scope}.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)});if(!b)throw new Error('Missing button '+${JSON.stringify(text)});b.click();})()`);}
async function value(selector,value){await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw new Error('Missing input '+${JSON.stringify(selector)});const proto=e.tagName==='SELECT'?HTMLSelectElement.prototype:e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event(e.tagName==='SELECT'?'change':'input',{bubbles:true}));})()`);}
async function closeDialog(){await evaluate(`document.querySelector('dialog[open] .dialog-header button[aria-label="닫기"]')?.click()`);await until(`!document.querySelector('dialog[open]')`);}
async function screenshot(name){await mkdir(path.join(root,'docs','qa'),{recursive:true});const r=await send('Page.captureScreenshot',{format:'png'});await writeFile(path.join(root,'docs','qa',name),Buffer.from(r.data,'base64'));}
try{
  store=new Store(path.join(temp,'data'),Buffer.alloc(32,81));
  studio=new Studio(store,{startWorker:false,generate:async()=>{providerCalls++;throw new Error('No provider calls');},subscription:async()=>{providerCalls++;throw new Error('No provider calls');}});
  const blood=studio.createFolder({name:'혈귀강호'}),space=studio.createFolder({name:'우주 봇'});
  const bloodProjects=Array.from({length:61},(_,i)=>studio.createProject({name:`검증 인물 ${String(i+1).padStart(2,'0')}`,exportName:`Blood ${i+1}`,folderId:blood.id,characterTags:'1girl, brown eyes'}));
  const star=studio.createProject({name:'별의 인물',exportName:'Star Person',folderId:space.id,characterTags:'1girl, green eyes'});
  studio.createProject({name:'미분류 인물'});
  const bytes=await sharp({create:{width:120,height:180,channels:4,background:'#d0d9df'}}).png().toBuffer();
  const source=await studio.saveAsset(bloodProjects[0].id,bloodProjects[0].presets[0].id,bytes,'imported','blood.png');
  await studio.saveAsset(star.id,star.presets[0].id,bytes,'imported','star.png');
  for(const p of [bloodProjects[0],star])studio.updatePreset(p.id,p.presets[1].id,{prompt:'smile'});
  const locked=structuredClone(store.settings);
  server=createApp(studio).listen(0,'127.0.0.1');await once(server,'listening');const url=`http://127.0.0.1:${server.address().port}`;
  const profile=path.join(temp,'browser');await mkdir(profile);
  browser=spawn(executable,['--headless=new',`--user-data-dir=${profile}`,'--remote-debugging-port=0','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-extensions','--disable-sync','--disable-gpu','about:blank'],{windowsHide:true,stdio:'ignore'});await once(browser,'spawn');
  let endpoint;for(let i=0;i<400;i++){try{const a=(await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);endpoint=`ws://127.0.0.1:${a[0]}${a[1]}`;break;}catch{}if(browser.exitCode!==null)throw new Error('Browser exited');await pause(100);}if(!endpoint)throw new Error('Browser did not expose DevTools');
  socket=new WebSocket(endpoint);await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  socket.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.text);const r=pending.get(m.id);if(!r)return;pending.delete(m.id);clearTimeout(r.timer);m.error?r.reject(new Error(m.error.message)):r.resolve(m.result);});
  const target=await send('Target.createTarget',{url:'about:blank'},null);sessionId=(await send('Target.attachToTarget',{targetId:target.targetId,flatten:true},null)).sessionId;
  await send('Runtime.enable');await send('Page.enable');await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.addScriptToEvaluateOnNewDocument',{source:`localStorage.setItem('nai-studio-project',${JSON.stringify(bloodProjects[0].id)});window.__requests=[];const originalFetch=window.fetch.bind(window);window.fetch=(url,options)=>{if(typeof url==='string'&&['/api/generate','/api/export'].includes(url))window.__requests.push({url,body:JSON.parse(options.body)});return originalFetch(url,options);};`});
  await send('Page.navigate',{url});await until(`document.querySelector('[data-folder-id="${blood.id}"]')`);
  assert.equal(await evaluate(`document.querySelectorAll('[data-folder-id="${blood.id}"] [data-project-id]').length`),61);checks.push('legacy-selection-opens-61-character-folder');
  await evaluate(`document.querySelector('[aria-label="혈귀강호 폴더 접기"]').click()`);await until(`!document.querySelector('[data-project-id="${bloodProjects[0].id}"]')`);
  await evaluate(`document.querySelector('[aria-label="혈귀강호 폴더 펼치기"]').click()`);await until(`document.querySelector('[data-project-id="${bloodProjects[60].id}"]')`);
  const scroll=await evaluate(`(()=>{const e=document.querySelector('.project-list');e.scrollTop=e.scrollHeight;return {top:e.scrollTop,scroll:e.scrollHeight,client:e.clientHeight};})()`);assert.ok(scroll.top>0&&scroll.scroll>scroll.client);checks.push('folder-collapse-and-long-list-scroll');
  await evaluate(`document.querySelector('[aria-label="우주 봇 폴더 선택"]').click()`);await until(`document.querySelector('[aria-label="우주 봇 폴더 선택"][aria-current="true"]')`);
  await evaluate(`(()=>{const b=[...document.querySelectorAll('.workspace-bottom-actions button')].find(b=>b.textContent.trim().startsWith('현재 폴더 생성'));if(!b)throw new Error('Missing button 현재 폴더 생성');b.click();})()`);await until(`window.__requests.some(r=>r.url==='/api/generate')`);
  assert.deepEqual((await evaluate(`window.__requests.find(r=>r.url==='/api/generate')`)).body.projectIds,[star.id]);assert.ok(store.list('jobs').every(j=>j.projectId===star.id));checks.push('folder-only-generation');
  await clickText('폴더 내보내기',`document.querySelector('.workspace-bottom-actions')`);await until(`document.querySelector('dialog[open]')`);
  assert.equal(await evaluate(`document.querySelector('dialog[open] select').value`),'folder');
  await clickText('내보내기',`document.querySelector('dialog[open]')`);await until(`window.__requests.some(r=>r.url==='/api/export')`);
  assert.deepEqual((await evaluate(`window.__requests.find(r=>r.url==='/api/export')`)).body.projectIds,[star.id]);await until(`document.querySelector('.export-result')`);await closeDialog();checks.push('folder-only-export');
  await evaluate(`document.querySelector('[aria-label="폴더 만들기"]').click()`);await until(`document.querySelector('dialog[open] input')`);await value('dialog[open] input','새 봇');await evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);await until(`!document.querySelector('dialog[open]')`);
  const createdFolder=studio.listFolders().find(f=>f.name==='새 봇');assert.ok(createdFolder);await until(`document.querySelector('[data-folder-id="${createdFolder.id}"]')`);
  await until(`document.querySelector('.folder-welcome h1')?.textContent==='새 봇'`);assert.equal(await evaluate(`[...document.querySelectorAll('.workspace-bottom-actions button')].find(b=>b.textContent.includes('현재 폴더 생성')).disabled`),true);assert.equal(await evaluate(`[...document.querySelectorAll('.workspace-bottom-actions button')].find(b=>b.textContent.includes('폴더 내보내기')).disabled`),true);checks.push('empty-folder-no-global-fallback');
  await clickText('캐릭터 추가');await until(`document.querySelector('dialog[open] select')`);assert.equal(await evaluate(`document.querySelector('dialog[open] select').value`),createdFolder.id);
  await value('dialog[open] input','새 캐릭터');await clickText('캐릭터 만들기',`document.querySelector('dialog[open]')`);await until(`!document.querySelector('dialog[open]')`);
  const added=store.list('projects').find(p=>p.name==='새 캐릭터');assert.equal(added.folderId,createdFolder.id);checks.push('create-folder-and-character-default');
  await clickText('파일 가져오기');await until(`document.querySelector('dialog[open] input[type="file"]')`);assert.equal(await evaluate(`document.querySelector('dialog[open] select').value`),createdFolder.id);
  await evaluate(`(()=>{const files=new DataTransfer();files.items.add(new File(['차분한 성격과 검은 단발머리.'],'새 시트.txt',{type:'text/plain'}));const input=document.querySelector('dialog[open] input[type="file"]');input.files=files.files;input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await clickText('가져오기',`document.querySelector('dialog[open]')`);await until(`document.querySelector('.import-result')`);const imported=store.list('projects').find(p=>p.name==='새 시트');assert.equal(imported.folderId,createdFolder.id);await closeDialog();checks.push('import-default-folder');
  await evaluate(`document.querySelector('[aria-label="새 봇 폴더 관리"]').click()`);await until(`document.querySelector('dialog[open] input')`);await value('dialog[open] input','다른 봇');await evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);await until(`!document.querySelector('dialog[open]')`);assert.equal(studio.folder(createdFolder.id).name,'다른 봇');checks.push('rename-folder');
  await evaluate(`document.querySelector('[data-project-id="${added.id}"]').click()`);await until(`document.querySelector('.workspace-heading h1')?.textContent==='새 캐릭터'`);
  await evaluate(`document.querySelector('[data-project-id="${added.id}"]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:160,clientY:300}))`);await until(`document.querySelector('.project-quick-menu')`);await clickText('폴더 이동',`document.querySelector('.project-quick-menu')`);await until(`document.querySelector('dialog[open] select')`);await value('dialog[open] select',blood.id);await evaluate(`document.querySelector('dialog[open] button[type="submit"]').click()`);await until(`!document.querySelector('dialog[open]')`);assert.equal(studio.project(added.id).folderId,blood.id);await until(`document.querySelector('[aria-label="혈귀강호 폴더 선택"][aria-current="true"]') && document.querySelector('.workspace-heading h1')?.textContent==='새 캐릭터'`);checks.push('context-move-keeps-selected-character');
  await value('.sidebar-search input','별의 인물');await until(`document.querySelector('[data-project-id="${star.id}"]')`);assert.equal(await evaluate(`document.querySelectorAll('[data-project-id]').length`),1);await value('.sidebar-search input','');checks.push('search-across-folders');
  await evaluate(`document.querySelector('[aria-label="다른 봇 폴더 관리"]').click()`);await until(`document.querySelector('dialog[open]')`);await clickText('폴더만 삭제',`document.querySelector('dialog[open]')`);await until(`!document.querySelector('dialog[open]')`);assert.equal(studio.project(imported.id).folderId,null);assert.ok(!studio.listFolders().some(f=>f.id===createdFolder.id));checks.push('dissolve-folder-retains-characters');
  await evaluate(`document.querySelector('[aria-label="우주 봇 폴더 선택"]').click()`);await until(`document.querySelector('[aria-label="우주 봇 폴더 선택"][aria-current="true"]')`);await send('Page.reload');await until(`document.querySelector('[aria-label="우주 봇 폴더 선택"][aria-current="true"]') && document.querySelector('.workspace-heading h1')?.textContent==='별의 인물'`);checks.push('folder-selection-persists-reload');
  await clickText('폴더 내보내기',`document.querySelector('.workspace-bottom-actions')`);await until(`document.querySelector('dialog[open]')`);studio.deleteFolder(space.id);
  await until(`document.querySelector('dialog[open] option[value="folder"]')?.disabled`);assert.equal(await evaluate(`document.querySelector('dialog[open] .dialog-footer .button.primary').disabled`),true);assert.equal(await evaluate(`document.querySelector('dialog[open] select').value`),'folder');await closeDialog();checks.push('open-export-never-retargets-deleted-folder');
  const disappearing=studio.createFolder({name:'삭제 대상'});await until(`document.querySelector('[data-folder-id="${disappearing.id}"]')`);await evaluate(`document.querySelector('[aria-label="삭제 대상 폴더 선택"]').click()`);await clickText('캐릭터 추가');await until(`document.querySelector('dialog[open] select')`);await value('dialog[open] input','검증 이름');studio.deleteFolder(disappearing.id);
  await until(`document.querySelector('dialog[open] select')?.selectedOptions[0]?.textContent.includes('삭제된 폴더')`);assert.equal(await evaluate(`document.querySelector('dialog[open] button[type="submit"]').disabled`),true);await value('dialog[open] select','');await until(`!document.querySelector('dialog[open] button[type="submit"]').disabled`);await closeDialog();checks.push('deleted-creation-target-requires-new-choice');
  await evaluate(`document.querySelector('[aria-label="혈귀강호 폴더 선택"]').click()`);await evaluate(`document.querySelector('.project-list').scrollTop=0`);await screenshot('folders-desktop.png');
  await send('Emulation.setDeviceMetricsOverride',{width:375,height:812,deviceScaleFactor:1,mobile:false});await evaluate(`document.querySelector('[aria-label="편집 패널 닫기"]')?.click()`);await until(`!document.querySelector('.inspector')`);await evaluate(`document.querySelector('[aria-label="캐릭터 목록 열기"]').click()`);await until(`document.querySelector('.sidebar.open')`);await pause(150);
  assert.equal(await evaluate(`document.activeElement?.getAttribute('aria-label')`),'목록 닫기');
  const dims=await evaluate(`({viewport:innerWidth,body:document.body.scrollWidth,html:document.documentElement.scrollWidth})`);assert.ok(dims.body<=dims.viewport+1&&dims.html<=dims.viewport+1,JSON.stringify(dims));await screenshot('folders-mobile.png');checks.push('mobile-no-overflow');
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27});await until(`!document.querySelector('.sidebar.open')`);await until(`document.activeElement?.getAttribute('aria-label') === '캐릭터 목록 열기'`);checks.push('mobile-sidebar-focus-escape');
  assert.deepEqual(errors,[]);assert.equal(providerCalls,0);assert.deepEqual(store.settings,locked);assert.deepEqual(await readFile(studio.assetPath(source.id)),bytes);assert.equal(store.list('assets').length,2);
  console.log(JSON.stringify({passed:true,checks,runtimeErrors:errors.length,providerCalls}));
}finally{
  if(socket?.readyState===WebSocket.OPEN){await send('Browser.close',{},null).catch(()=>{});socket.close();}
  if(browser&&browser.exitCode===null){await Promise.race([once(browser,'exit'),pause(3000)]);if(browser.exitCode===null)browser.kill();}
  for(const r of pending.values()){clearTimeout(r.timer);r.reject(new Error('UI check cleanup'));}pending.clear();
  if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});if(studio)await studio.close();if(store)store.close();
  assert.equal(path.dirname(path.resolve(temp)),path.resolve(os.tmpdir()));assert.ok(path.basename(temp).startsWith('nai-folders-ui-'));await rm(temp,{recursive:true,force:true,maxRetries:8,retryDelay:250});
}
