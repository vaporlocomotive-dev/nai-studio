import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { applyGithubUpdate, assertTrustedGithubReleaseAssetUrl } from '../src/server/updater.js';

test('assertTrustedGithubReleaseAssetUrl pins release downloads to configured repo on github.com', () => {
  assert.doesNotThrow(() =>
    assertTrustedGithubReleaseAssetUrl('https://github.com/owner/nai-studio/releases/download/v1.0.0/app.zip', 'owner/nai-studio'),
  );
  assert.throws(() =>
    assertTrustedGithubReleaseAssetUrl('https://github.com/other/repo/releases/download/v1.0.0/app.zip', 'owner/nai-studio'),
  );
  assert.throws(() =>
    assertTrustedGithubReleaseAssetUrl('https://raw.github.com/owner/nai-studio/releases/download/v1.0.0/app.zip', 'owner/nai-studio'),
  );
  assert.throws(() =>
    assertTrustedGithubReleaseAssetUrl('https://gist.github.com/owner/nai-studio/releases/download/v1.0.0/app.zip', 'owner/nai-studio'),
  );
});

test('applyGithubUpdate rejects release zip whose SHA-256 digest does not match metadata', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r12-updater-digest-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ version: '0.3.11' }), 'utf8');

  const zip = new AdmZip();
  zip.addFile('README.md', Buffer.from('hello', 'utf8'));
  const zipBuf = zip.toBuffer();

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('api.github.com/repos/owner/nai-studio/releases/latest')) {
      return new Response(JSON.stringify({
        tag_name: 'v9.9.9',
        html_url: 'https://github.com/owner/nai-studio/releases/tag/v9.9.9',
        assets: [{
          name: 'nai-studio.zip',
          browser_download_url: 'https://github.com/owner/nai-studio/releases/download/v9.9.9/nai-studio.zip',
          digest: `sha256:${'0'.repeat(64)}`,
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('github.com/owner/nai-studio/releases/download/v9.9.9/nai-studio.zip')) {
      return new Response(new Uint8Array(zipBuf), { status: 200, headers: { 'Content-Type': 'application/zip' } });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  await assert.rejects(
    () => applyGithubUpdate(dir, 'owner/nai-studio'),
    /무결성\(SHA-256\)/,
  );
});

test('studio.export rejects symlinked asset files pointing outside assetsDir', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r12-export-symlink-'));
  const store = new Store(path.join(dir, 'data'), Buffer.alloc(32, 121));
  const studio = new Studio(store, { startWorker: false });
  t.after(async () => { await studio.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  const png = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#445566ff' } }).png().toBuffer();
  const outsideFile = path.join(dir, 'outside.png');
  await writeFile(outsideFile, png);

  const proj = studio.createProject({ name: 'Symlink Export', exportName: 'SymExport' });
  const asset = await studio.saveAsset(proj.id, proj.presets[0]!.id, png, 'imported', 'ok.png', true);
  const assetDiskPath = studio.assetPath(asset.id);
  await unlink(assetDiskPath);
  try {
    await symlink(outsideFile, assetDiskPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('Symlink creation requires elevated privileges on this Windows host');
      return;
    }
    throw err;
  }

  await assert.rejects(
    () => studio.export({ projectIds: [proj.id] }),
    /허용되지 않은 에셋 파일 경로/,
  );
});
