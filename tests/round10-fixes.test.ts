import assert from 'node:assert/strict';
import test from 'node:test';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { exportStudioBackup, restoreStudioBackup } from '../src/server/backup.js';
import { evaluateCbs, renderRisuPresetMessages } from '../src/server/risup.js';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import type { RisuPromptPreset } from '../src/shared/types.js';

test('CBS setvar and settempvar enforce per-variable and cumulative memory budgets', () => {
  const seed = 'A'.repeat(2048);
  const doublings = Array.from({ length: 7 }, () => '{{setvar::x::{{getvar::x}}{{getvar::x}}}}').join('');
  const clones = Array.from({ length: 200 }, (_, i) => `{{setvar::k${i}::{{getvar::x}}}}{{settempvar::t${i}::{{getvar::x}}}}`).join('');
  const sharedState = {
    vars: Object.assign(Object.create(null) as Record<string, string>, {}),
    tempVars: Object.assign(Object.create(null) as Record<string, string>, {}),
  };
  evaluateCbs(`{{setvar::x::${seed}}}${doublings}${clones}`, {}, {}, sharedState);

  assert.ok((sharedState.vars.x?.length ?? 0) <= 64 * 1024, 'single variable value must be capped at 64 KB');
  let totalBytes = 0;
  for (const [k, v] of Object.entries(sharedState.vars)) totalBytes += k.length + v.length;
  for (const [k, v] of Object.entries(sharedState.tempVars)) totalBytes += k.length + v.length;
  assert.ok(totalBytes <= 512 * 1024, `cumulative CBS variable bytes (${totalBytes}) must stay within 512 KB`);

  const preset: RisuPromptPreset = {
    id: 'cbs-budget-test',
    name: 'CBS Budget',
    blocks: [
      { type: 'plain', role: 'system', text: `{{setvar::x::${seed}}}${doublings}${clones}DONE` },
    ],
    controls: [],
    variables: {},
    enabled: true,
    createdAt: '',
    updatedAt: '',
  };
  const rendered = renderRisuPresetMessages(preset);
  assert.equal(rendered.beforeChat.length, 1);
  assert.ok(rendered.beforeChat[0]!.content.endsWith('DONE'));
});

test('replace restore aborts an in-flight generation signal even after clearForReplace wipes jobs', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r10-replace-abort-'));
  const backupPath = path.join(dir, 'backup.zip');
  const store = new Store(path.join(dir, 'data'), Buffer.alloc(32, 101));
  const png = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#336699ff' } }).png().toBuffer();

  let genStarted!: () => void;
  const genStartedPromise = new Promise<void>(resolve => { genStarted = resolve; });
  let releaseGen!: () => void;
  const genGate = new Promise<void>(resolve => { releaseGen = resolve; });
  let capturedSignal: AbortSignal | undefined;

  const studio = new Studio(store, {
    startWorker: false,
    subscription: async () => ({ active: true, tier: 3, quota: 100, unavailable: false, anlas: 1000 }),
    generate: async ({ signal }) => {
      capturedSignal = signal;
      genStarted();
      await Promise.race([
        genGate,
        new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true })),
      ]);
      if (signal?.aborted) throw new Error('aborted');
      return { buffer: png, mime: 'image/png' };
    },
  });
  t.after(async () => {
    releaseGen?.();
    await studio.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Create a valid backup ZIP of the clean studio
  const ws = createWriteStream(backupPath);
  await exportStudioBackup(studio, ws, { appVersion: '0.3.11' });
  await new Promise<void>((resolve, reject) => { ws.on('finish', resolve); ws.on('error', reject); ws.end(); });

  // Queue and start an in-flight generation
  const acct = store.addAccount('Active', 'token-replace-abort-123456');
  store.setMeta('activeAccountId', acct.id);
  const proj = studio.createProject({ name: 'Inflight', exportName: 'Inflight', characterTags: '1girl' });
  studio.updatePreset(proj.id, proj.presets[0]!.id, { prompt: 'smile' });
  studio.enqueue({ projectIds: [proj.id], presetIds: [proj.presets[0]!.id] });

  const tickPromise = studio.tick();
  await genStartedPromise;
  assert.ok(capturedSignal, 'generate should receive an AbortSignal');
  assert.equal(capturedSignal.aborted, false);

  await restoreStudioBackup(studio, backupPath, { mode: 'replace', applySettings: true, restoreSecrets: false });
  assert.equal(capturedSignal.aborted, true, 'replace restore must abort the in-flight generation signal');

  releaseGen();
  await tickPromise;
});
