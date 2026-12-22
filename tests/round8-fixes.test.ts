import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { exportStudioBackup, restoreStudioBackup } from '../src/server/backup.js';
import { LlmAgentManager } from '../src/server/llm-agent.js';
import type { SubscriptionStatus } from '../src/server/novelai.js';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import type { StylePreset } from '../src/shared/types.js';

async function fixture(t: TestContext, options: ConstructorParameters<typeof Studio>[1] = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-round8-'));
  const store = new Store(dir, Buffer.alloc(32, 88));
  const studio = new Studio(store, { startWorker: false, ...options });
  t.after(async () => {
    await studio.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store, studio };
}

async function exportBackupZip(studio: Studio): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const out = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
  await exportStudioBackup(studio, out, { includeSecrets: false });
  return Buffer.concat(chunks);
}

test('saveAsset rejects truncated image files that pass header-only metadata validation', async t => {
  const { studio, store } = await fixture(t);
  const project = studio.createProject({ name: 'ImageCheck', sheet: 'test' });
  const valid = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
  const truncated = valid.subarray(0, 90);
  await assert.rejects(() => studio.saveAsset(project.id, project.presets[0]!.id, truncated, 'imported', 'broken.png'), /손상/);
  assert.equal(store.list('assets').length, 0);
});

test('backup restore rejects truncated image entries and orphan assets whose project is missing', async t => {
  const { studio, store } = await fixture(t);
  const project = studio.createProject({ name: 'BackupCheck', sheet: 'test', characterTags: '1girl' });
  const valid = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 128, b: 255, alpha: 1 } } }).png().toBuffer();
  const asset = await studio.saveAsset(project.id, project.presets[0]!.id, valid, 'imported', 'ok.png');
  const rawZip = await exportBackupZip(studio);

  const truncatedZip = new AdmZip(rawZip);
  truncatedZip.updateFile(`assets/${asset.id}.png`, valid.subarray(0, 90));
  const truncatedPath = path.join(store.dataDir, 'truncated-backup.zip');
  await writeFile(truncatedPath, truncatedZip.toBuffer());
  await assert.rejects(() => restoreStudioBackup(studio, truncatedPath, { mode: 'replace' }), /손상/);

  const orphanZip = new AdmZip(rawZip);
  const manifest = JSON.parse(orphanZip.readAsText('studio-backup.json')) as { assets: Array<Record<string, unknown>> };
  manifest.assets[0]!.projectId = 'ghost-project';
  orphanZip.updateFile('studio-backup.json', Buffer.from(JSON.stringify(manifest), 'utf8'));
  const orphanPath = path.join(store.dataDir, 'orphan-backup.zip');
  await writeFile(orphanPath, orphanZip.toBuffer());
  await assert.rejects(() => restoreStudioBackup(studio, orphanPath, { mode: 'replace' }), /존재하지 않는 캐릭터/);
});

test('clearRuns prevents a still-unwinding cancelled run from resurrecting in memory or SQLite', async t => {
  const { studio, store } = await fixture(t);
  const profile = store.addLlmProfile({
    name: 'Hang', provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'mock', apiKey: 'sk-mock',
  });
  const origFetch = globalThis.fetch;
  let release!: () => void;
  let started = false;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    started = true;
    const signal = init?.signal as AbortSignal | undefined;
    await new Promise<void>(resolve => {
      release = resolve;
      signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  }) as typeof fetch;

  try {
    const manager = new LlmAgentManager({ selfPort: 3210, retryDelaysMs: [1] });
    const run = manager.startRun(studio, { mode: 'chat', profileId: profile.id, instruction: 'hang' });
    for (let i = 0; i < 100 && !started; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(started, 'fetch should start');
    manager.cancelRun(studio, run.id);
    manager.clearRuns(studio);
    release();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(studio.store.listLlmRuns(1000).some(item => item.id === run.id), false);
    assert.equal(manager.listRuns(studio).some(item => item.id === run.id), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('chat run fails on abnormal final finish even when an earlier tool turn produced text', async t => {
  const { studio, store } = await fixture(t);
  const profile = store.addLlmProfile({
    name: 'Abnormal', provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'mock', apiKey: 'sk-mock',
  });
  let calls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({
        choices: [{
          finish_reason: 'tool_calls',
          message: { role: 'assistant', content: 'checking', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'list_folders', arguments: '{}' } }] },
        }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '' } }],
      usage: { prompt_tokens: 6, completion_tokens: 0, total_tokens: 6 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const manager = new LlmAgentManager({ selfPort: 3210, retryDelaysMs: [1] });
    const started = manager.startRun(studio, { mode: 'chat', profileId: profile.id, instruction: 'list folders' });
    let done = started;
    for (let i = 0; i < 100 && done.status === 'running'; i++) {
      await new Promise(resolve => setTimeout(resolve, 15));
      done = manager.getRun(studio, started.id);
    }
    assert.equal(done.status, 'failed');
    assert.match(done.error ?? '', /length/);
    assert.ok(!(done.reply ?? '').includes('checking'), `stale earlier text must not become the final reply: ${done.reply}`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('studio.tick does not start generation when closed during account lookup', async t => {
  let releaseSubscription!: (status: SubscriptionStatus) => void;
  let subscriptionCalled = false;
  let generateCalls = 0;
  const { studio, store } = await fixture(t, {
    subscription: async () => {
      subscriptionCalled = true;
      return new Promise<SubscriptionStatus>(resolve => { releaseSubscription = resolve; });
    },
    generate: async () => {
      generateCalls += 1;
      throw new Error('generation must not run after close');
    },
  });
  store.addAccount('Opus', 'test-token-12345678');
  const project = studio.createProject({ name: 'TickClose', characterTags: '1girl' });
  studio.updatePreset(project.id, project.presets[0]!.id, { prompt: 'smile' });
  studio.enqueue({ projectIds: [project.id], presetIds: [project.presets[0]!.id] });
  const tickPromise = studio.tick();
  for (let i = 0; i < 100 && !subscriptionCalled; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(subscriptionCalled, 'tick should await subscription lookup');
  const closePromise = studio.close();
  releaseSubscription({ active: true, tier: 3, quota: 100, unavailable: false, anlas: 100 });
  await Promise.all([tickPromise, closePromise]);
  assert.equal(generateCalls, 0);
});

test('folder bundle export/import preserves folder and per-character style presets', async t => {
  const { studio, store } = await fixture(t);
  const folderStyle: StylePreset = store.put('styles', {
    id: 'style-folder', name: 'Folder Style', stylePrompt: 'folder style', qualityPrompt: '', suffixPrompt: '', negativePrompt: '',
  });
  const characterStyle: StylePreset = store.put('styles', {
    id: 'style-character', name: 'Character Style', stylePrompt: 'character style', qualityPrompt: '', suffixPrompt: '', negativePrompt: '',
  });
  const folder = studio.createFolder({ name: 'Styled Folder' });
  const project = studio.createProject({ name: 'Styled Char', sheet: 'sheet', folderId: folder.id });
  studio.updateProject(project.id, { stylePresetId: characterStyle.id });
  studio.applyFolderStyle(folder.id, { stylePresetId: folderStyle.id, overwriteExisting: false });

  const bundle = await studio.exportFolderBundle(folder.id);
  const imported = await studio.importFile(bundle.filename, bundle.buffer);
  assert.deepEqual(imported.styles.map(style => style.name).sort(), ['Character Style', 'Folder Style']);
  const importedProject = imported.projects[0]!;
  const assigned = imported.styles.find(style => style.id === importedProject.stylePresetId);
  assert.equal(assigned?.name, 'Character Style');
});
