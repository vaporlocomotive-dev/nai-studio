import assert from 'node:assert/strict';
import test from 'node:test';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { exportStudioBackup, restoreStudioBackup } from '../src/server/backup.js';
import { acquireServerLock } from '../src/server/index.js';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';

test('replace restore drains in-flight tick inside chooseAccount so pre-replace activeAccountId does not reappear', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r13-restore-drain-'));
  const backupPath = path.join(dir, 'backup.zip');
  const store = new Store(path.join(dir, 'data'), Buffer.alloc(32, 131));
  const png = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#224466ff' } }).png().toBuffer();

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

  // Export clean empty studio with secrets flag so replace restore replaces accounts table cleanly
  const ws = createWriteStream(backupPath);
  await exportStudioBackup(studio, ws, { appVersion: '0.3.11', includeSecrets: true });
  await new Promise<void>((resolve, reject) => { ws.on('finish', resolve); ws.on('error', reject); ws.end(); });

  // Add account & queue a job so tick() suspends inside chooseAccount -> checkAccount -> subscription()
  const acct = store.addAccount('PreReplace', 'token-prereplace-123456');
  store.setMeta('activeAccountId', acct.id);
  const proj = studio.createProject({ name: 'Char', exportName: 'Char', characterTags: '1girl' });
  studio.updatePreset(proj.id, proj.presets[0]!.id, { prompt: 'smile' });
  studio.enqueue({ projectIds: [proj.id], presetIds: [proj.presets[0]!.id] });

  const tickPromise = studio.tick();
  await subStartedPromise;

  // Start replace restore while tick() is still in flight; release subscription shortly after so waitUntilIdle drains it
  const restorePromise = restoreStudioBackup(studio, backupPath, { mode: 'replace', applySettings: true, restoreSecrets: true });
  setTimeout(() => releaseSub(), 60);
  await restorePromise;
  await tickPromise;

  assert.equal(store.meta<string>('activeAccountId'), null, 'pre-replace activeAccountId must not reappear after replace restore');
  assert.equal(store.accounts().length, 0);
});

test('acquireServerLock reclaims stale lock atomically and blocks concurrent second lock', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-r13-lock-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  // Seed a stale lock with an unreachable dead PID
  await writeFile(path.join(dir, 'server.lock'), JSON.stringify({ pid: 99999999, instance: 'dead' }), 'utf8');

  const release = acquireServerLock(dir);
  release();

  // When a live different PID (parent process) holds server.lock, acquiring must fail
  await writeFile(path.join(dir, 'server.lock'), JSON.stringify({ pid: process.ppid, instance: 'live-parent' }), 'utf8');
  assert.throws(() => acquireServerLock(dir), /이미 실행 중/);

  // When another process already holds server.lock.reclaim during stale recovery, acquiring must fail
  await writeFile(path.join(dir, 'server.lock'), JSON.stringify({ pid: 99999999, instance: 'dead' }), 'utf8');
  await writeFile(path.join(dir, 'server.lock.reclaim'), 'other-reclaimer', 'utf8');
  assert.throws(() => acquireServerLock(dir), /이미 실행 중/);
});
