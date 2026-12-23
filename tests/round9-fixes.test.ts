import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { parseImport } from '../src/server/imports.js';
import { createApp } from '../src/server/index.js';
import { LlmAgentManager, validateLlmBaseUrlError } from '../src/server/llm-agent.js';
import { parseRisuPresetFile } from '../src/server/risup.js';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { validateAgentTags } from '../src/server/validation.js';

function crc32(data: Buffer) {
  let crc = 0xffffffff;
  for (const byte of data) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}

async function pngWithTextChunks(chunks: Array<{ key: string; text: string }>) {
  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ff00ff80' } }).png().toBuffer();
  const textChunks = chunks.map(({ key, text }) => {
    const data = Buffer.from(`${key}\0${text}`);
    const type = Buffer.from('tEXt');
    const chunk = Buffer.alloc(data.length + 12);
    chunk.writeUInt32BE(data.length);
    type.copy(chunk, 4);
    data.copy(chunk, 8);
    chunk.writeUInt32BE(crc32(Buffer.concat([type, data])), data.length + 8);
    return chunk;
  });
  return Buffer.concat([png.subarray(0, -12), ...textChunks, png.subarray(-12)]);
}

test('restoreLlmProfile does not attach fallback keys across origin changes', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r9-store-'));
  const store = new Store(dir, Buffer.alloc(32, 91));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const base = {
    id: 'prof-1', name: 'Original', provider: 'openai-compatible' as const,
    model: 'gpt-test', keyHint: '', maxTurns: 4, isDefault: true, createdAt: '', updatedAt: '',
  };
  store.restoreLlmProfile({ ...base, baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-original-secret' });
  const snapshot = store.snapshotLlmKeys().get('prof-1')!;
  assert.equal(store.llmApiKey('prof-1'), 'sk-original-secret');

  store.clearForReplace(true);
  store.restoreLlmProfile({ ...base, baseUrl: 'https://attacker.example/v1' }, true, { ...snapshot, baseUrl: 'https://api.openai.com/v1' });
  assert.equal(store.llmApiKey('prof-1'), '', 'fallback key must not follow a changed origin');

  store.clearForReplace(true);
  store.restoreLlmProfile({ ...base, baseUrl: 'https://api.openai.com/v2' }, true, { ...snapshot, baseUrl: 'https://api.openai.com/v1' });
  assert.equal(store.llmApiKey('prof-1'), 'sk-original-secret');
});

test('account activate endpoint rejects disabled accounts', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r9-activate-'));
  const store = new Store(dir, Buffer.alloc(32, 92));
  const studio = new Studio(store, { startWorker: false });
  const server = createApp(studio).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await studio.close(); store.close(); await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { csrfToken } = await (await fetch(`${base}/api/session`)).json() as { csrfToken: string };
  const account = store.addAccount('Disabled', 'token-disabled-123456');
  store.updateAccount(account.id, { enabled: false });
  store.setMeta('activeAccountId', null);
  const res = await fetch(`${base}/api/accounts/${account.id}/activate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken }, body: '{}',
  });
  assert.equal(res.status, 400);
  await res.text();
  assert.notEqual(store.meta<string>('activeAccountId'), account.id);
});

test('PNG import scans past unsupported json chunks to find valid SDStudio metadata', async () => {
  const style = { type: 'style', name: 'Second Style', frontPrompt: 'artist:ok', backPrompt: 'quality', uc: 'bad' };
  const png = await pngWithTextChunks([
    { key: 'comment', text: `json:${Buffer.from(JSON.stringify({ foo: 1 })).toString('base64')}` },
    { key: 'description', text: `json:${Buffer.from(JSON.stringify(style)).toString('base64')}` },
  ]);
  const result = await parseImport('multi.png', png);
  assert.equal(result.styles.length, 1);
  assert.equal(result.styles[0]!.name, 'Second Style');
});

test('ZIP with unrelated folder.json still imports a valid card.json', async () => {
  const zip = new AdmZip();
  zip.addFile('folder.json', Buffer.from('{}', 'utf8'));
  zip.addFile('card.json', Buffer.from(JSON.stringify({
    spec: 'chara_card_v3', data: { name: 'CardInsideZip', description: 'desc' },
  }), 'utf8'));
  const result = await parseImport('mixed.zip', zip.toBuffer());
  assert.equal(result.projects.length, 1);
  assert.equal(result.projects[0]!.name, 'CardInsideZip');
});

test('plain JSON without RisuAI preset fields is rejected', () => {
  assert.throws(() => parseRisuPresetFile('bad.json', Buffer.from('{"hello":"world"}', 'utf8')), /올바른 RisuAI 프리셋/);
});

test('validateLlmBaseUrlError blocks IPv4-compatible, IPv4-translated, and NAT64 metadata IPv6 forms', () => {
  assert.ok(validateLlmBaseUrlError('http://[::169.254.169.254]/v1', 3210));
  assert.ok(validateLlmBaseUrlError('http://[::ffff:0:169.254.169.254]/v1', 3210));
  assert.ok(validateLlmBaseUrlError('http://[64:ff9b::169.254.169.254]/v1', 3210));
  assert.ok(validateLlmBaseUrlError('http://[::127.0.0.1]:3210/v1', 3210));
  assert.equal(validateLlmBaseUrlError('https://api.openai.com/v1', 3210), null);
});

test('Anthropic thinking is omitted when maxTokens <= 1024 and clamped cleanly above 1024', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r9-anthropic-'));
  const store = new Store(dir, Buffer.alloc(32, 93));
  const studio = new Studio(store, { startWorker: false });
  const manager = new LlmAgentManager({ retryDelaysMs: [10], selfPort: 3210 });
  const capturedBodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    return new Response(JSON.stringify({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'OK' }],
      usage: { input_tokens: 5, output_tokens: 2 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  t.after(async () => {
    globalThis.fetch = originalFetch;
    await studio.close(); store.close(); await rm(dir, { recursive: true, force: true });
  });

  const pLow = store.addLlmProfile({
    name: 'Claude 1024', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-4-20250514', apiKey: 'sk-ant-test', reasoningEffort: 'low', maxTokens: 1024,
  });
  const pHigh = store.addLlmProfile({
    name: 'Claude 2048', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-4-20250514', apiKey: 'sk-ant-test', reasoningEffort: 'high', maxTokens: 2048,
  });

  const r1 = manager.startRun(studio, { mode: 'chat', profileId: pLow.id, instruction: 'hi' });
  await manager.waitForRun(studio, r1.id, 5000);
  const r2 = manager.startRun(studio, { mode: 'chat', profileId: pHigh.id, instruction: 'hi' });
  await manager.waitForRun(studio, r2.id, 5000);

  assert.equal(capturedBodies.length, 2);
  assert.equal('thinking' in capturedBodies[0]!, false, 'must not emit thinking.budget_tokens < 1024');
  assert.deepEqual(capturedBodies[1]!.thinking, { type: 'enabled', budget_tokens: 2047 });
});

test('deleting an account while checkAccount is in flight fails over to next enabled account', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r9-acct-race-'));
  const store = new Store(dir, Buffer.alloc(32, 94));
  const png = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#112233ff' } }).png().toBuffer();
  let resolveFirstCheck!: () => void;
  const firstCheckStarted = new Promise<void>(resolve => { resolveFirstCheck = resolve; });
  let releaseFirstCheck!: () => void;
  const firstCheckGate = new Promise<void>(resolve => { releaseFirstCheck = resolve; });
  let subCalls = 0;
  const studio = new Studio(store, {
    startWorker: false,
    subscription: async () => {
      subCalls++;
      if (subCalls === 1) {
        resolveFirstCheck();
        await firstCheckGate;
      }
      return { active: true, tier: 3, quota: 100, unavailable: false, anlas: 1000 };
    },
    generate: async () => ({ buffer: png, mime: 'image/png' }),
  });
  t.after(async () => { await studio.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  const acctA = store.addAccount('Acct A', 'token-aaaa-12345678');
  const acctB = store.addAccount('Acct B', 'token-bbbb-12345678');
  store.setMeta('activeAccountId', acctA.id);
  studio.saveSettings({ autoSwitchAccounts: true, delayMs: 1000 });
  const proj = studio.createProject({ name: 'Race Char', exportName: 'RaceChar', characterTags: '1girl' });
  studio.updatePreset(proj.id, proj.presets[0]!.id, { prompt: 'smile' });
  const enq = studio.enqueue({ projectIds: [proj.id], presetIds: [proj.presets[0]!.id] });
  assert.equal(enq.queued, 1);

  const tickPromise = studio.tick();
  await firstCheckStarted;
  store.remove('accounts', acctA.id);
  releaseFirstCheck();
  await tickPromise;

  const jobs = store.list<{ status: string; accountId?: string }>('jobs');
  assert.equal(jobs[0]!.status, 'completed');
  assert.equal(jobs[0]!.accountId, acctB.id);
});

test('validateAgentTags blocks underscore Danbooru style, quality, and background tags', () => {
  assert.throws(() => validateAgentTags('1girl, best_quality'));
  assert.throws(() => validateAgentTags('1girl, oil_painting'));
  assert.throws(() => validateAgentTags('1girl, white_background'));
  assert.throws(() => validateAgentTags('1girl, transparent_background'));
  assert.throws(() => validateAgentTags('1girl, background_removal'));
  assert.equal(validateAgentTags('1girl, white_background', { allowBackground: true }), '1girl, white_background');
});
