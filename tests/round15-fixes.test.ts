import assert from 'node:assert/strict';
import test from 'node:test';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { exportStudioBackup, restoreStudioBackup } from '../src/server/backup.js';
import { Store } from '../src/server/store.js';
import { Studio, StudioError } from '../src/server/studio.js';
import { applyGithubUpdate } from '../src/server/updater.js';

test('waitUntilIdle returns false on timeout and restoreStudioBackup fails closed with 409 without mutating state', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r15-restore-busy-'));
  const backupPath = path.join(dir, 'backup.zip');
  const store = new Store(path.join(dir, 'data'), Buffer.alloc(32, 151));
  const png = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#113355ff' } }).png().toBuffer();

  let subStarted!: () => void;
  const subStartedPromise = new Promise<void>(resolve => { subStarted = resolve; });
  let releaseSub!: () => void;
  const subGate = new Promise<void>(resolve => { releaseSub = resolve; });

  const studio = new Studio(store, {
    startWorker: false,
    subscription: async () => {
      subStarted();
      await subGate;
      return { active: true, tier: 3, quota: 100, unavailable: false, anlas: 1000 };
    },
    generate: async () => ({ buffer: png, mime: 'image/png' }),
  });
  t.after(async () => {
    releaseSub?.();
    await studio.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Export an empty studio backup so a mistaken replace restore would wipe projects/assets.
  const ws = createWriteStream(backupPath);
  await exportStudioBackup(studio, ws, { appVersion: '0.3.11', includeSecrets: false });
  await new Promise<void>((resolve, reject) => { ws.on('finish', resolve); ws.on('error', reject); ws.end(); });

  // Populate studio state and start an in-flight tick() that does not finish quickly.
  const acct = store.addAccount('Active', 'token-r15-busy-123456');
  store.setMeta('activeAccountId', acct.id);
  const proj = studio.createProject({ name: 'KeepMe', exportName: 'KeepMe', characterTags: '1girl' });
  const asset = await studio.saveAsset(proj.id, proj.presets[0]!.id, png, 'imported', 'keep.png', true);
  studio.updatePreset(proj.id, proj.presets[0]!.id, { prompt: 'smile' });
  studio.enqueue({ projectIds: [proj.id], presetIds: [proj.presets[0]!.id], force: true });

  const tickPromise = studio.tick();
  await subStartedPromise;

  assert.equal(await studio.waitUntilIdle(50), false);

  // Force restoreStudioBackup to observe a timeout immediately without waiting 10 seconds.
  const origWaitUntilIdle = studio.waitUntilIdle.bind(studio);
  studio.waitUntilIdle = async () => origWaitUntilIdle(25);
  try {
    await assert.rejects(
      () => restoreStudioBackup(studio, backupPath, { mode: 'replace', applySettings: true, restoreSecrets: false }),
      (err: unknown) => err instanceof StudioError && err.status === 409,
    );
  } finally {
    studio.waitUntilIdle = origWaitUntilIdle;
    releaseSub();
    await tickPromise;
  }

  assert.equal(store.paused, false, 'failed restore before mutation must preserve previous paused state');
  assert.equal(studio.project(proj.id).name, 'KeepMe', 'replace restore must not mutate DB when waitUntilIdle times out');
  assert.ok(store.get('assets', asset.id), 'replace restore must not remove existing assets when waitUntilIdle times out');
  assert.equal(await origWaitUntilIdle(1000), true);
});

test('applyGithubUpdate rejects malformed or unsupported non-null release digest metadata', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r15-updater-digest-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ version: '0.3.11' }), 'utf8');
  await writeFile(path.join(dir, 'README.md'), 'original', 'utf8');

  const zip = new AdmZip();
  zip.addFile('README.md', Buffer.from('updated', 'utf8'));
  const zipBuf = zip.toBuffer();

  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  for (const digest of ['sha1:deadbeef', 'sha256:short', '', '   ', 12345 as unknown]) {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('api.github.com/repos/owner/nai-studio/releases/latest')) {
        return new Response(JSON.stringify({
          tag_name: 'v9.9.9',
          html_url: 'https://github.com/owner/nai-studio/releases/tag/v9.9.9',
          assets: [{
            name: 'nai-studio.zip',
            browser_download_url: 'https://github.com/owner/nai-studio/releases/download/v9.9.9/nai-studio.zip',
            digest,
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('github.com/owner/nai-studio/releases/download/v9.9.9/nai-studio.zip')) {
        return new Response(new Uint8Array(zipBuf), { status: 200, headers: { 'Content-Type': 'application/zip' } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    await assert.rejects(
      () => applyGithubUpdate(dir, 'owner/nai-studio'),
      /무결성\(SHA-256\) 메타데이터 형식/,
      `expected digest=${JSON.stringify(digest)} to fail closed`,
    );
    assert.equal(await readFile(path.join(dir, 'README.md'), 'utf8'), 'original');
  }

  // Older releases without digest (null/omitted) remain supported.
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('api.github.com/repos/owner/nai-studio/releases/latest')) {
      return new Response(JSON.stringify({
        tag_name: 'v9.9.9',
        html_url: 'https://github.com/owner/nai-studio/releases/tag/v9.9.9',
        assets: [{
          name: 'nai-studio.zip',
          browser_download_url: 'https://github.com/owner/nai-studio/releases/download/v9.9.9/nai-studio.zip',
          digest: null,
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('github.com/owner/nai-studio/releases/download/v9.9.9/nai-studio.zip')) {
      return new Response(new Uint8Array(zipBuf), { status: 200, headers: { 'Content-Type': 'application/zip' } });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;

  const applied = await applyGithubUpdate(dir, 'owner/nai-studio');
  assert.equal(applied.updatedTo, '9.9.9');
  assert.equal(await readFile(path.join(dir, 'README.md'), 'utf8'), 'updated');
});
