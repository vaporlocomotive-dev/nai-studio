import assert from 'node:assert/strict';
import test from 'node:test';
import { link, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Store } from '../src/server/store.js';
import { Studio, StudioError } from '../src/server/studio.js';
import { createStudioMcpServer } from '../src/server/mcp-server.js';
import { applyGithubUpdate } from '../src/server/updater.js';
import type { Job } from '../src/shared/types.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('exportFolderBundle rejects non-regular/symlink asset files and still skips ENOENT', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r15-bundle-asset-'));
  const store = new Store(path.join(dir, 'data'), Buffer.alloc(32, 151));
  const studio = new Studio(store, { startWorker: false });
  t.after(async () => { await studio.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#112233ff' } }).png().toBuffer();
  const folder = studio.createFolder({ name: 'R15Folder' });
  const proj = studio.createProject({ name: 'BundleGuard', exportName: 'BundleGuard', folderId: folder.id });
  const presetAsset = await studio.saveAsset(proj.id, proj.presets[0]!.id, png, 'imported', 'ok.png', true);
  const presetDiskPath = studio.assetPath(presetAsset.id);

  // Missing file (ENOENT) should still be skipped cleanly.
  await unlink(presetDiskPath);
  const skippedBundle = await studio.exportFolderBundle(folder.id);
  const skippedZip = new AdmZip(skippedBundle.buffer);
  assert.equal(skippedZip.getEntries().some(e => e.entryName.includes('/images/')), false);

  // Non-regular directory at preset asset path must fail with 403 StudioError instead of being skipped.
  await mkdir(presetDiskPath);
  await assert.rejects(
    () => studio.exportFolderBundle(folder.id),
    err => err instanceof StudioError && err.status === 403 && /허용되지 않은 에셋 파일 경로/.test(err.message),
  );
  await rm(presetDiskPath, { recursive: true, force: true });

  // Reference asset replaced with a directory must also fail with 403 StudioError.
  const refAsset = await studio.saveAsset(proj.id, null, png, 'reference', 'ref.png', false);
  studio.updateProject(proj.id, {
    references: [{ assetId: refAsset.id, enabled: true, strength: 1, fidelity: 1, mode: 'character' }],
  });
  const refDiskPath = studio.assetPath(refAsset.id);
  await unlink(refDiskPath);
  await mkdir(refDiskPath);
  await assert.rejects(
    () => studio.exportFolderBundle(folder.id),
    err => err instanceof StudioError && err.status === 403 && /허용되지 않은 에셋 파일 경로/.test(err.message),
  );
  await rm(refDiskPath, { recursive: true, force: true });

  // Symlink pointing outside assetsDir must never be zipped into the folder bundle.
  const outsideFile = path.join(dir, 'secret.txt');
  await writeFile(outsideFile, 'TOP-SECRET-DATA', 'utf8');
  try {
    await symlink(outsideFile, refDiskPath);
    await assert.rejects(
      () => studio.exportFolderBundle(folder.id),
      err => err instanceof StudioError && err.status === 403 && /허용되지 않은 에셋 파일 경로/.test(err.message),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
  }
});

test('addReferencesFromAssets rejects non-regular asset files with 403 StudioError', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r15-addref-'));
  const store = new Store(path.join(dir, 'data'), Buffer.alloc(32, 152));
  const studio = new Studio(store, { startWorker: false });
  t.after(async () => { await studio.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#223344ff' } }).png().toBuffer();
  const proj = studio.createProject({ name: 'RefGuard', exportName: 'RefGuard' });
  const asset = await studio.saveAsset(proj.id, proj.presets[0]!.id, png, 'imported', 'ok.png', true);
  const diskPath = studio.assetPath(asset.id);
  await unlink(diskPath);
  await mkdir(diskPath);

  await assert.rejects(
    () => studio.addReferencesFromAssets(proj.id, { assetIds: [asset.id] }),
    err => err instanceof StudioError && err.status === 403 && /허용되지 않은 에셋 파일 경로/.test(err.message),
  );
});

test('tick rejects non-regular reference asset files without leaking disk paths', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r15-tick-ref-'));
  const store = new Store(path.join(dir, 'data'), Buffer.alloc(32, 153));
  let providerCalls = 0;
  const studio = new Studio(store, {
    startWorker: false,
    subscription: async () => ({ active: true, tier: 3, quota: 100, unavailable: false, anlas: 1000 }),
    generate: async () => { providerCalls++; throw new Error('Should not call generate'); },
  });
  t.after(async () => { await studio.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  store.addAccount('Acc', 'pst-test-token-1234567890');
  const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#334455ff' } }).png().toBuffer();
  const proj = studio.createProject({ name: 'TickRefGuard', exportName: 'TickRefGuard', characterTags: '1girl' });
  const preset = proj.presets[0]!;
  studio.updatePreset(proj.id, preset.id, { prompt: 'smile' });
  const refAsset = await studio.saveAsset(proj.id, null, png, 'reference', 'ref.png', false);
  studio.updateProject(proj.id, {
    references: [{ assetId: refAsset.id, enabled: true, strength: 1, fidelity: 1, mode: 'character' }],
  });

  const diskPath = studio.assetPath(refAsset.id);
  await unlink(diskPath);
  await mkdir(diskPath);

  studio.enqueue({ projectIds: [proj.id], presetIds: [preset.id], confirmReferenceAnlas: true });
  await studio.tick();

  assert.equal(providerCalls, 0);
  const job = store.list<Job>('jobs')[0]!;
  assert.equal(job.status, 'failed');
  assert.match(job.error ?? '', /허용되지 않은 에셋 파일 경로/);
  assert.equal((job.error ?? '').includes(store.assetsDir), false);
  assert.equal((job.error ?? '').includes('EISDIR'), false);
});

test('tick sanitizes ENOENT errors for missing reference assets without leaking disk paths', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r15-tick-enoent-'));
  const store = new Store(path.join(dir, 'data'), Buffer.alloc(32, 154));
  let providerCalls = 0;
  const studio = new Studio(store, {
    startWorker: false,
    subscription: async () => ({ active: true, tier: 3, quota: 100, unavailable: false, anlas: 1000 }),
    generate: async () => { providerCalls++; throw new Error('Should not call generate'); },
  });
  t.after(async () => { await studio.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  store.addAccount('Acc', 'pst-test-token-1234567890');
  const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#445566ff' } }).png().toBuffer();
  const proj = studio.createProject({ name: 'TickEnoentGuard', exportName: 'TickEnoentGuard', characterTags: '1girl' });
  const preset = proj.presets[0]!;
  studio.updatePreset(proj.id, preset.id, { prompt: 'smile' });
  const refAsset = await studio.saveAsset(proj.id, null, png, 'reference', 'ref.png', false);
  studio.updateProject(proj.id, {
    references: [{ assetId: refAsset.id, enabled: true, strength: 1, fidelity: 1, mode: 'character' }],
  });

  await unlink(studio.assetPath(refAsset.id));

  studio.enqueue({ projectIds: [proj.id], presetIds: [preset.id], confirmReferenceAnlas: true });
  await studio.tick();

  assert.equal(providerCalls, 0);
  const job = store.list<Job>('jobs')[0]!;
  assert.equal(job.status, 'failed');
  assert.match(job.error ?? '', /에셋 파일을 찾을 수 없습니다/);
  assert.equal((job.error ?? '').includes(store.assetsDir), false);
  assert.equal((job.error ?? '').includes('ENOENT'), false);
});

test('readVerifiedAssetFile rejects hardlinked asset files pointing outside assetsDir', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r15-hardlink-'));
  const store = new Store(path.join(dir, 'data'), Buffer.alloc(32, 155));
  const studio = new Studio(store, { startWorker: false });
  t.after(async () => { await studio.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#556677ff' } }).png().toBuffer();
  const outsideFile = path.join(dir, 'outside-secret.png');
  await writeFile(outsideFile, png);

  const folder = studio.createFolder({ name: 'HardlinkFolder' });
  const proj = studio.createProject({ name: 'HardlinkGuard', exportName: 'HardlinkGuard', folderId: folder.id });
  const asset = await studio.saveAsset(proj.id, proj.presets[0]!.id, png, 'imported', 'ok.png', true);
  const diskPath = studio.assetPath(asset.id);
  await unlink(diskPath);
  try {
    await link(outsideFile, diskPath);
  } catch (err) {
    if (['EPERM', 'EXDEV', 'EMLINK'].includes((err as NodeJS.ErrnoException).code ?? '')) {
      t.skip(`Hardlink creation unavailable on this host (${(err as NodeJS.ErrnoException).code})`);
      return;
    }
    throw err;
  }

  await assert.rejects(
    () => studio.exportFolderBundle(folder.id),
    err => err instanceof StudioError && err.status === 403 && /허용되지 않은 에셋 파일 경로/.test(err.message),
  );
  await assert.rejects(
    () => studio.addReferencesFromAssets(proj.id, { assetIds: [asset.id] }),
    err => err instanceof StudioError && err.status === 403 && /허용되지 않은 에셋 파일 경로/.test(err.message),
  );
});

test('applyGithubUpdate fails closed on missing, empty, malformed, or unsupported digest', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r15-updater-digest-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ version: '0.3.11' }), 'utf8');

  const zip = new AdmZip();
  zip.addFile('README.md', Buffer.from('hello', 'utf8'));
  const zipBuf = zip.toBuffer();

  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  const badDigests: Array<string | null | undefined> = [
    undefined,
    null,
    '',
    '   ',
    'sha512:deadbeef',
    'sha256:not-64-hex',
    'md5:0000',
  ];
  for (const badDigest of badDigests) {
    let zipDownloaded = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('api.github.com/repos/owner/nai-studio/releases/latest')) {
        const asset: Record<string, unknown> = {
          name: 'nai-studio.zip',
          browser_download_url: 'https://github.com/owner/nai-studio/releases/download/v9.9.9/nai-studio.zip',
        };
        if (badDigest !== undefined) asset.digest = badDigest;
        return new Response(JSON.stringify({
          tag_name: 'v9.9.9',
          html_url: 'https://github.com/owner/nai-studio/releases/tag/v9.9.9',
          assets: [asset],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('github.com/owner/nai-studio/releases/download/v9.9.9/nai-studio.zip')) {
        zipDownloaded = true;
        return new Response(new Uint8Array(zipBuf), { status: 200, headers: { 'Content-Type': 'application/zip' } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    await assert.rejects(
      () => applyGithubUpdate(dir, 'owner/nai-studio'),
      /무결성/,
      `Expected bad/missing digest ${JSON.stringify(badDigest)} to be rejected`,
    );
    assert.equal(zipDownloaded, false, `Should reject ${JSON.stringify(badDigest)} before downloading zip`);
  }
});

test('createStudioMcpServer reports package.json version', async t => {
  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')) as { version: string };
  const server = createStudioMcpServer(async () => ({ content: [{ type: 'text', text: '{}' }] }));
  const client = new Client({ name: 'r15-version-check', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  assert.equal(client.getServerVersion()?.version, pkg.version);
});

test('README documents V5 Precise Reference and on-demand guide modules accurately', async () => {
  const readme = await readFile(path.join(ROOT, 'README.md'), 'utf8');
  assert.equal(readme.includes('현재 Precise Reference는 V4.5에서 지원합니다'), false);
  assert.equal(readme.includes('guideModules'), false);
  assert.equal(readme.includes('태그·눈매·표현 작성 가이드'), false);
  assert.match(readme, /availableModules/);
  assert.match(readme, /read_module/);
});
