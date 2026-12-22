/** Isolated HTTP MCP integration UI check; no real profiles, clipboard writes or provider calls. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.resolve(root, process.env.NAI_UI_BUILD_DIR ?? 'dist');
const executable = process.env.NAI_UI_BROWSER ?? ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find(existsSync);
if (!executable) throw new Error('Set NAI_UI_BROWSER to an installed Chromium browser.');
const [{ createApp }, { Store }, { Studio }] = await Promise.all(['index', 'store', 'studio'].map(name => import(pathToFileURL(path.join(buildDir, 'server', `${name}.js`)).href)));
const temp = await mkdtemp(path.join(os.tmpdir(), 'nai-risu-ui-'));
let store, studio, server, browser, socket, sessionId, providerCalls = 0, nextId = 0;
const pending = new Map(), errors = [], checks = [];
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
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}
async function until(expression) {
  for (let i = 0; i < 70; i++) { if (await evaluate(`Boolean(${expression})`)) return; await pause(100); }
  throw new Error(`UI condition timed out: ${expression}`);
}
async function clickText(text, scope = 'document') {
  await evaluate(`(() => { const b = [...${scope}.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)}); if (!b) throw new Error('Missing button ' + ${JSON.stringify(text)}); b.click(); })()`);
}
async function closeDialog() {
  await evaluate(`document.querySelector('dialog[open] .dialog-header button[aria-label="닫기"]')?.click()`);
  await until(`!document.querySelector('dialog[open]')`);
}
async function screenshot(name) {
  await mkdir(path.join(root, 'docs', 'qa'), { recursive: true });
  const result = await send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(root, 'docs', 'qa', name), Buffer.from(result.data, 'base64'));
}
const addressSelector = 'section[aria-labelledby="tool-connection-title"] input[readonly]';
const risuSection = `document.querySelector('section[aria-labelledby="tool-connection-title"]')`;
try {
  store = new Store(path.join(temp, 'data'), Buffer.alloc(32, 91));
  studio = new Studio(store, { startWorker: false, generate: async () => { providerCalls++; throw new Error('No provider calls'); }, subscription: async () => { providerCalls++; throw new Error('No provider calls'); } });
  studio.createProject({ name: 'RisuAI 연결 확인', sheet: '격리된 UI 검증용 캐릭터입니다.' });
  const before = structuredClone(store.state());
  const app = createApp(studio);
  // A staging build can be checked without replacing the running studio's web assets.
  const handler = process.env.NAI_UI_BUILD_DIR ? express().use(express.static(path.join(buildDir, 'web'))).use(app) : app;
  server = handler.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const configs = await fetch(`${base}/api/integration`).then(response => response.json());
  assert.equal((await fetch(`${base}/api/integration/risuai`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  checks.push('connection-url-requires-csrf');
  const profile = path.join(temp, 'browser'); await mkdir(profile);
  browser = spawn(executable, ['--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-extensions', '--disable-sync', '--disable-gpu', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  await once(browser, 'spawn');
  let endpoint;
  for (let i = 0; i < 400; i++) {
    try { const active = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/); endpoint = `ws://127.0.0.1:${active[0]}${active[1]}`; break; } catch {}
    if (browser.exitCode !== null) throw new Error('Browser exited');
    await pause(100);
  }
  if (!endpoint) throw new Error('Browser did not expose DevTools');
  socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
    const request = pending.get(message.id); if (!request) return;
    pending.delete(message.id); clearTimeout(request.timer);
    message.error ? request.reject(new Error(message.error.message)) : request.resolve(message.result);
  });
  const target = await send('Target.createTarget', { url: 'about:blank' }, null);
  sessionId = (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, null)).sessionId;
  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__copied = []; window.__rejectClipboard = false; window.__failRisuOnce = false; window.__risuRequests = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { if (window.__rejectClipboard) throw new Error('Clipboard denied in isolated UI test'); window.__copied.push(text); } } });
    const originalFetch = window.fetch.bind(window);
    window.fetch = (url, options) => {
      if (url === '/api/integration/risuai') {
        window.__risuRequests.push({ method: options?.method, csrf: !!options?.headers?.['x-studio-csrf'] });
        if (window.__failRisuOnce) { window.__failRisuOnce = false; return Promise.resolve(new Response(JSON.stringify({ error: '격리 검증: 연결 정보를 불러오지 못했어요.' }), { status: 503, headers: { 'Content-Type': 'application/json' } })); }
      }
      return originalFetch(url, options);
    };
  ` });
  await send('Page.navigate', { url: base }); await until(`document.querySelector('[aria-label="스튜디오 설정 열기"]')`);
  await evaluate(`document.querySelector('[aria-label="스튜디오 설정 열기"]').click()`);
  await until(`document.querySelector('dialog[open] [role="tablist"]')`);
  await clickText('AI 연동', `document.querySelector('dialog[open] [role="tablist"]')`);
  await until(`document.querySelector(${JSON.stringify(addressSelector)})?.value`);
  assert.equal(await evaluate(`document.querySelector('dialog[open] [role="tab"][aria-selected="true"]').textContent.trim()`), 'AI 연동');
  assert.deepEqual(await evaluate('window.__risuRequests'), [{ method: 'POST', csrf: true }]);
  const connectionUrl = await evaluate(`document.querySelector(${JSON.stringify(addressSelector)}).value`);
  const parsed = new URL(connectionUrl);
  assert.equal(parsed.origin, base, 'copied address must use the ephemeral server port');
  assert.match(parsed.pathname, /^\/mcp\/[a-f0-9]{64}$/u);
  const init = await fetch(connectionUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'ui-check', version: '1' } } }) });
  assert.equal(init.status, 200); assert.equal((await init.json()).result.serverInfo.name, 'nai-studio');
  checks.push('settings-opens-ai-integration', 'authenticated-url-uses-listening-port-and-initializes-mcp');
  await clickText('연결 주소 복사'); await until('window.__copied.length === 1');
  assert.equal(await evaluate('window.__copied[0]'), connectionUrl);
  await until(`${risuSection}.querySelector('[role="status"]').textContent.includes('연결 주소를 복사했어요')`);
  checks.push('copy-exact-url-and-success-message');
  await evaluate('window.__rejectClipboard = true'); await clickText('연결 주소 복사');
  await until(`${risuSection}.querySelector('[role="status"]').textContent.includes('Ctrl+C')`);
  assert.deepEqual(await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(addressSelector)}); return { focused: document.activeElement === e, start: e.selectionStart, end: e.selectionEnd, length: e.value.length }; })()`), { focused: true, start: 0, end: connectionUrl.length, length: connectionUrl.length });
  assert.equal(await evaluate('window.__copied.length'), 1); checks.push('denied-clipboard-selects-manual-copy');
  await evaluate('window.__rejectClipboard = false');
  for (const [label, value] of [['Codex MCP 설정', configs.codexConfig], ['Antigravity MCP 설정', configs.antigravityConfig]]) {
    await until(`[...document.querySelectorAll('.section-heading h3')].some(e => e.textContent === ${JSON.stringify(label)})`);
    await evaluate(`(() => { const h = [...document.querySelectorAll('.section-heading h3')].find(e => e.textContent === ${JSON.stringify(label)}); h.parentElement.querySelector('button').click(); })()`);
    await until(`window.__copied.at(-1) === ${JSON.stringify(value)}`);
  }
  checks.push('existing-codex-and-antigravity-config-copy-preserved');
  await closeDialog(); await evaluate('window.__failRisuOnce = true');
  await evaluate(`document.querySelector('[aria-label="스튜디오 설정 열기"]').click()`);
  await until(`document.querySelector('dialog[open] [role="tablist"]')`);
  await clickText('AI 연동', `document.querySelector('dialog[open] [role="tablist"]')`);
  await until(`${risuSection}?.querySelector('[role="alert"]')`);
  assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(addressSelector)})`), false);
  await until(`[...document.querySelectorAll('.section-heading h3')].some(e => e.textContent === 'Codex MCP 설정')`);
  await clickText('툴 연결 주소 다시 불러오기'); await until(`document.querySelector(${JSON.stringify(addressSelector)})?.value`);
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(addressSelector)}).value`), connectionUrl);
  assert.equal(await evaluate(`!!${risuSection}.querySelector('[role="alert"]')`), false);
  checks.push('connection-fetch-failure-retry-keeps-other-integrations-available');
  await evaluate(`document.querySelector('.dialog-body').scrollTop = 0`); await screenshot('risu-integration-desktop.png');
  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: false }); await pause(150);
  const dims = await evaluate(`(() => { const dialog = document.querySelector('dialog[open]'), body = dialog.querySelector('.dialog-body'); return { viewport: innerWidth, html: document.documentElement.scrollWidth, body: document.body.scrollWidth, dialog: dialog.clientWidth, dialogScroll: dialog.scrollWidth, content: body.clientWidth, contentScroll: body.scrollWidth }; })()`);
  assert.ok(dims.body <= dims.viewport + 1 && dims.html <= dims.viewport + 1 && dims.dialogScroll <= dims.dialog + 1 && dims.contentScroll <= dims.content + 1, JSON.stringify(dims));
  await screenshot('risu-integration-mobile.png'); checks.push('mobile-375px-no-horizontal-overflow');
  assert.deepEqual(errors, []); assert.equal(providerCalls, 0); assert.deepEqual(store.state(), before);
  checks.push('no-runtime-errors-provider-calls-or-studio-data-changes');
  console.log(JSON.stringify({ passed: true, checks, runtimeErrors: errors.length, providerCalls }));
} finally {
  if (socket?.readyState === WebSocket.OPEN) { await send('Browser.close', {}, null).catch(() => {}); socket.close(); }
  if (browser && browser.exitCode === null) { await Promise.race([once(browser, 'exit'), pause(3000)]); if (browser.exitCode === null) browser.kill(); }
  for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('UI check cleanup')); } pending.clear();
  if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  if (studio) await studio.close(); if (store) store.close();
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir())); assert.ok(path.basename(temp).startsWith('nai-risu-ui-'));
  await rm(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}
