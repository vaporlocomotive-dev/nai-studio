import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { link, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { createApp } from '../src/server/index.js';
import { exportStudioBackup } from '../src/server/backup.js';
import { getAssetForEdit } from '../src/server/codex-repair.js';
import { Store } from '../src/server/store.js';
import { Studio, StudioError } from '../src/server/studio.js';
import { applyUpdateZipBuffer } from '../src/server/updater.js';

async function replaceWithHardlink(t: test.TestContext, target: string, dest: string): Promise<boolean> {
  await unlink(dest);
  try {
    await link(target, dest);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (['EPERM', 'EXDEV', 'EMLINK'].includes(code)) {
      t.skip(`Hardlink creation unavailable on this host (${code})`);
      return false;
    }
    throw err;
  }
}

test('hardlinked asset files are rejected by studio.export, exportStudioBackup, getAssetForEdit, and /assets-store', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-pr31-hardlink-'));
  const store = new Store(path.join(dir, 'data'), Buffer.alloc(32, 31));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { automationToken: 'pr31-audit-token' });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await studio.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const png = await sharp({ create: { width: 16, height: 16, channels: 4, background: '#224466ff' } }).png().toBuffer();
  const outsideFile = path.join(dir, 'outside-secret.png');
  await writeFile(outsideFile, png);

  const proj = studio.createProject({ name: 'HardlinkPaths', exportName: 'HardlinkPaths' });
  const asset = await studio.saveAsset(proj.id, proj.presets[0]!.id, png, 'imported', 'ok.png', true);
  const diskPath = studio.assetPath(asset.id);

  if (!(await replaceWithHardlink(t, outsideFile, diskPath))) return;

  // studio.export rejects hardlinks without leaking disk paths
  await assert.rejects(
    () => studio.export({ projectIds: [proj.id] }),
    err => err instanceof StudioError && err.status === 403 && /허용되지 않은 에셋 파일 경로/.test(err.message) && !err.message.includes(store.assetsDir),
  );

  // getAssetForEdit rejects hardlinks (protects HTTP MCP get_asset_for_edit)
  await assert.rejects(
    () => getAssetForEdit(studio, { assetId: asset.id }),
    err => err instanceof StudioError && err.status === 403 && /허용되지 않은 이미지 경로/.test(err.message) && !err.message.includes(store.assetsDir),
  );

  // /assets-store rejects hardlinks with 404
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const res = await fetch(`${base}${asset.url}`);
  assert.equal(res.status, 404);

  // exportStudioBackup excludes hardlinked assets with a sanitized warning
  const backupPath = path.join(dir, 'backup.zip');
  const ws = createWriteStream(backupPath);
  const backupResult = await exportStudioBackup(studio, ws, { appVersion: '0.3.11' });
  ws.end();
  await once(ws, 'finish');
  assert.ok(backupResult.warnings.some(w => /허용되지 않은 이미지 경로/.test(w) && !w.includes(store.assetsDir)));
  const zip = new AdmZip(backupPath);
  assert.equal(zip.getEntries().some(e => e.entryName.startsWith('assets/')), false);
});

test('applyUpdateZipBuffer rejects hardlinked destination files without modifying the link target', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-pr31-updater-hardlink-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const outsideFile = path.join(dir, 'outside.txt');
  await writeFile(outsideFile, 'OUTSIDE-ORIGINAL', 'utf8');
  const appDir = path.join(dir, 'app');
  const zip = new AdmZip();
  zip.addFile('README.md', Buffer.from('OVERWRITTEN', 'utf8'));
  const targetPath = path.join(appDir, 'README.md');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(appDir, { recursive: true });
  await writeFile(targetPath, 'TEMP', 'utf8');

  if (!(await replaceWithHardlink(t, outsideFile, targetPath))) return;

  assert.throws(
    () => applyUpdateZipBuffer(zip.toBuffer(), appDir),
    /하드링크/,
  );
  assert.equal(await readFile(outsideFile, 'utf8'), 'OUTSIDE-ORIGINAL');
});
