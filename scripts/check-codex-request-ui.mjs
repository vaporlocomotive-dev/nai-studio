/** Isolated Chromium UI check. No real accounts, clipboard contents or providers. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const executable = process.env.NAI_UI_BROWSER ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].find(existsSync);
if (!executable) throw new Error('Set NAI_UI_BROWSER to an installed Chromium browser executable.');
const [{ createApp }, { Store }, { Studio }] = await Promise.all(['index','store','studio'].map(name => import(pathToFileURL(path.join(root,'dist','server',`${name}.js`)).href)));
const temp = await mkdtemp(path.join(os.tmpdir(), 'nai-codex-ui-'));
let store, studio, server, browser, socket;
let providerCalls = 0, nextId = 0, sessionId;
const pending = new Map(), errors = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function send(method, params = {}, session = sessionId) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 45000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
  });
}
async function evaluate(expression) {
  const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
  return reply.result.value;
}
async function until(expression) {
  for (let i=0;i<50;i++) { if(await evaluate(expression))return;await pause(100); }
  throw new Error(`UI condition timed out: ${expression}`);
}
const screenshotDir = path.join(root,'docs','qa');
async function screenshot(name) {
  await mkdir(screenshotDir,{recursive:true});
  const result = await send('Page.captureScreenshot',{format:'png'});
  await writeFile(path.join(screenshotDir,name),Buffer.from(result.data,'base64'));
}
try {
  store = new Store(path.join(temp,'data'),Buffer.alloc(32,71));
  studio = new Studio(store,{startWorker:false,generate:async()=>{providerCalls++;throw new Error('No provider calls in UI check');},subscription:async()=>{providerCalls++;throw new Error('No provider calls in UI check');}});
  const project = studio.createProject({name:'수정 요청 UI 확인',exportName:'UI Sample',sheet:'합성 이미지로만 버튼 동작을 확인합니다.'});
  const originals=[];
  for(let i=0;i<3;i++) {
    const bytes = await sharp({create:{width:320,height:480,channels:4,background:['#e6bcc9','#bed5de','#d0dac5'][i]}}).png().toBuffer();
    originals.push(await studio.saveAsset(project.id,project.presets[i].id,bytes,'imported',`sample-${i}.png`));
  }
  server = createApp(studio).listen(0,'127.0.0.1');await once(server,'listening');
  const url=`http://127.0.0.1:${server.address().port}`;
  const profile=path.join(temp,'browser');await mkdir(profile);
  browser=spawn(executable,['--headless=new',`--user-data-dir=${profile}`,'--remote-debugging-port=0','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-extensions','--disable-sync','--disable-gpu','--metrics-recording-only','about:blank'],{windowsHide:true,stdio:'ignore'});
  await once(browser,'spawn');
  let endpoint;
  for(let i=0;i<400;i++) {
    try{const active=(await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);endpoint=`ws://127.0.0.1:${active[0]}${active[1]}`;break;}catch{}
    if(browser.exitCode!==null)throw new Error(`Isolated browser exited: ${browser.exitCode}`);
    await pause(100);
  }
  if(!endpoint)throw new Error('Isolated browser did not expose DevTools.');
  socket=new WebSocket(endpoint);await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  socket.addEventListener('message',event=>{
    const message=JSON.parse(event.data);
    if(message.method==='Runtime.exceptionThrown')errors.push(message.params.exceptionDetails.text);
    const request=pending.get(message.id);if(!request)return;pending.delete(message.id);clearTimeout(request.timer);
    if(message.error)request.reject(new Error(message.error.message));else request.resolve(message.result);
  });
  const target=await send('Target.createTarget',{url:'about:blank'},null);
  sessionId=(await send('Target.attachToTarget',{targetId:target.targetId,flatten:true},null)).sessionId;
  await send('Runtime.enable');await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.addScriptToEvaluateOnNewDocument',{source:"window.__copied = []; window.__rejectClipboard = false; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { if (window.__rejectClipboard) throw new Error('Clipboard blocked by UI test'); window.__copied.push(text); } } });"});
  await send('Page.navigate',{url});
  await until("document.querySelectorAll('[data-preset-id]').length === 16");
  assert.equal(await evaluate("!document.querySelector('.selection-actions')"),true,'selection actions hidden when nothing selected');
  const copyButton="[...document.querySelectorAll('.selection-actions button')].find(b => b.textContent.includes('Codex 수정'))";
  for(const preset of project.presets.slice(0,2))await evaluate(`document.querySelector('[data-preset-id="${preset.id}"] input[type="checkbox"]').click()`);
  await until(`!!document.querySelector('.selection-actions') && ${copyButton}?.disabled === false`);
  await evaluate(`${copyButton}.click()`);await until('window.__copied.length === 1');
  const copied=await evaluate('window.__copied[0]');
  const targets=JSON.parse(copied.slice(copied.indexOf('[\n')));
  assert.deepEqual(targets.map(t=>t.assetId),originals.slice(0,2).map(a=>a.id));
  assert.deepEqual(targets.map(t=>t.presetId),project.presets.slice(0,2).map(p=>p.id));
  assert.ok(!copied.includes(originals[2].id));
  await until("document.querySelector('.selection-notice')?.textContent.includes('이미지 2개의 수정 요청을 복사')");
  await screenshot('codex-request-desktop.png');
  await evaluate(`document.querySelector('[data-preset-id="${project.presets[2].id}"]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:700,clientY:600}))`);
  await until("!!document.querySelector('.asset-quick-menu')");
  await evaluate("[...document.querySelectorAll('.asset-quick-menu button')].find(b=>b.textContent.includes('Codex에 수정 요청 복사')).click()");
  await until('window.__copied.length === 2');
  const context=await evaluate('window.__copied[1]');
  assert.deepEqual(JSON.parse(context.slice(context.indexOf('[\n'))).map(t=>t.assetId),[originals[2].id]);
  await evaluate('window.__rejectClipboard = true');await evaluate(`${copyButton}.click()`);
  await until("!!document.querySelector('dialog[open] textarea[aria-label=\"Codex 이미지 수정 요청문\"]')");
  const fallback=await evaluate("({value:document.querySelector('dialog[open] textarea').value,readOnly:document.querySelector('dialog[open] textarea').readOnly})");
  assert.equal(fallback.value,context);assert.equal(fallback.readOnly,true);
  await screenshot('codex-request-fallback.png');
  await evaluate("document.querySelector('dialog[open] .dialog-header button[aria-label=\"닫기\"]').click()");
  await send('Emulation.setDeviceMetricsOverride',{width:375,height:812,deviceScaleFactor:1,mobile:false});
  await evaluate("[...document.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='편집 패널 닫기')?.click()");
  await pause(250);
  const dimensions=await evaluate('({viewport:window.innerWidth,body:document.body.scrollWidth,html:document.documentElement.scrollWidth})');
  assert.ok(dimensions.body<=dimensions.viewport+1&&dimensions.html<=dimensions.viewport+1,JSON.stringify(dimensions));
  await evaluate("document.querySelector('.selection-actions').scrollIntoView({block:'start'})");await pause(100);
  const buttonBounds=await evaluate(`(()=>{const r=${copyButton}.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom};})()`);
  assert.ok(buttonBounds.left>=0&&buttonBounds.right<=375&&buttonBounds.top>=0&&buttonBounds.bottom<=812,JSON.stringify(buttonBounds));
  await screenshot('codex-request-mobile.png');
  assert.deepEqual(errors,[]);assert.equal(providerCalls,0);
  assert.equal(store.list('assets').length,3);assert.equal(store.list('jobs').length,0);
  console.log(JSON.stringify({passed:true,checks:['disabled-empty','two-selected-exact-ids','success-notice','unselected-contextmenu-target','clipboard-fallback','mobile-no-overflow'],runtimeErrors:errors.length,providerCalls,screenshots:['codex-request-desktop.png','codex-request-fallback.png','codex-request-mobile.png']}));
} finally {
  if(socket?.readyState===WebSocket.OPEN){await send('Browser.close',{},null).catch(()=>{});socket.close();}
  if(browser&&browser.exitCode===null){await Promise.race([once(browser,'exit'),pause(3000)]);if(browser.exitCode===null)browser.kill();}
  for(const request of pending.values()){clearTimeout(request.timer);request.reject(new Error('UI test cleanup'));}pending.clear();
  if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  if(studio)await studio.close();if(store)store.close();
  assert.equal(path.dirname(path.resolve(temp)),path.resolve(os.tmpdir()));assert.ok(path.basename(temp).startsWith('nai-codex-ui-'));
  await rm(temp,{recursive:true,force:true,maxRetries:8,retryDelay:250});
}
