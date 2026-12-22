import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { once } from 'node:events';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { cleanupOrphanedRestoreArtifacts, restoreStudioBackup } from '../src/server/backup.js';
import { createApp } from '../src/server/index.js';
import { LlmAgentManager } from '../src/server/llm-agent.js';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { DEFAULT_SETTINGS, type Asset, type Project, type ProjectFolder, type StylePreset } from '../src/shared/types.js';
import { mechanicalPlan } from './helpers.js';

const automationToken = 'backup-test-automation-secret-never-real';

async function makeStudioServer(t: TestContext, keyByte: number) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-backup-test-'));
  const store = new Store(dir, Buffer.alloc(32, keyByte));
  const studio = new Studio(store, {
    startWorker: false,
    generate: async () => { throw new Error('Backup test must not generate'); },
    subscription: async () => ({ active: true, tier: 3, quota: 90, unavailable: false, anlas: 100 }),
  });
  const server = createApp(studio, { automationToken }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => { server.close(err => err ? reject(err) : resolve()); server.closeAllConnections(); });
    await studio.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const { csrfToken } = await (await fetch(`${base}/api/session`)).json() as { csrfToken: string };
  async function apiJson<T = unknown>(route: string, method = 'GET', body?: unknown, expectedStatus = 200): Promise<T> {
    const res = await fetch(`${base}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    assert.equal(res.status, expectedStatus, `${method} ${route} -> ${res.status}: ${text}`);
    return JSON.parse(text) as T;
  }

  return { dir, store, studio, base, csrfToken, apiJson };
}

test('full studio backup round-trip restores settings, styles, modules, risu presets, LLM profiles, folders, projects, assets, and snapshots', async t => {
  const src = await makeStudioServer(t, 11);
  const dst = await makeStudioServer(t, 22);

  const naiToken = 'pst-source-secret-novelai-token-123456';
  const llmApiKey = 'sk-source-secret-llm-key-abcdef';

  const account = await src.apiJson<{ id: string }>('/api/accounts', 'POST', { name: 'SrcAccount', token: naiToken }, 201);
  const llmProfile = await src.apiJson<{ id: string }>('/api/llm/profiles', 'POST', {
    name: 'OpenAI Main',
    provider: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4.1',
    apiKey: llmApiKey,
    isDefault: true,
  }, 201);

  await src.apiJson('/api/settings', 'POST', {
    model: 'v5-full',
    stylePrompt: 'source-artist-style',
    qualityPrompt: 'source-quality',
    suffixPrompt: 'source-suffix',
    negativePrompt: 'source-negative',
    addQualityTags: true,
    allowAiStyleEdit: true,
    allowMcpAgentCall: true,
    agentSystemPrompt: 'Always reply crisply in Korean.',
    width: 1024,
    height: 1024,
  });

  const style = await src.apiJson<StylePreset>('/api/styles', 'POST', {
    name: 'My Style 1',
    stylePrompt: 'watercolor, soft lighting',
    qualityPrompt: 'masterpiece',
    suffixPrompt: '',
    negativePrompt: 'lowres',
    generation: { model: 'v5-full', width: 1024, height: 1024 },
  });

  const customMod = await src.apiJson<{ id: string }>('/api/modules', 'POST', {
    name: 'Custom Framing Lore',
    description: 'Custom test module',
    content: 'Use expressive angles.',
    enabled: true,
  }, 201);
  await src.apiJson('/api/modules/builtin-design-workflow', 'PATCH', {
    content: `${src.store.get<{ content: string }>('modules', 'builtin-design-workflow')!.content}\n# Custom note`,
  });

  const risuList = await src.apiJson<Array<{ id: string }>>('/api/llm/risu-presets');
  assert.ok(risuList.length > 0);
  await src.apiJson(`/api/llm/risu-presets/${risuList[0]!.id}`, 'PATCH', {
    enabled: true,
    variables: { test_var: 'custom-val' },
  });

  const folder = await src.apiJson<ProjectFolder>('/api/folders', 'POST', { name: 'Main Cast' }, 201);
  await src.apiJson(`/api/folders/${folder.id}/style`, 'POST', { stylePresetId: style.id, overwriteExisting: true });

  const project = await src.apiJson<Project>('/api/projects', 'POST', {
    name: '백업 테스트 캐릭터',
    exportName: 'backup_char',
    folderId: folder.id,
    sheet: '짧은 검은 머리와 은색 눈.',
  }, 201);

  const plan = mechanicalPlan(src.studio.project(project.id), src.studio.resolveProjectSettings(src.studio.project(project.id)));
  const planned = await fetch(`${src.base}/automation/apply_character_plan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${automationToken}` },
    body: JSON.stringify(plan),
  }).then(async r => { assert.equal(r.status, 200); return await r.json() as Project; });

  await src.apiJson(`/api/projects/${project.id}/presets/${planned.presets[0]!.id}`, 'PATCH', {
    framing: 'cowboy shot',
    background: 'pastel blue background',
    width: 832,
    height: 1216,
    seed: 777123,
    detachCharacterDesign: true,
    interpretation: '차분하게 웃으며 시선을 맞춘다.',
  });

  const imgSelected = await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 220, g: 50, b: 80, alpha: 1 } } }).png().toBuffer();
  const imgHistory = await sharp({ create: { width: 12, height: 12, channels: 4, background: { r: 30, g: 180, b: 80, alpha: 1 } } }).png().toBuffer();
  const imgRef = await sharp({ create: { width: 14, height: 14, channels: 4, background: { r: 40, g: 90, b: 230, alpha: 1 } } }).png().toBuffer();

  const histAsset = await src.studio.saveAsset(project.id, planned.presets[0]!.id, imgHistory, 'generated', 'hist.png', false);
  const selAsset = await src.studio.saveAsset(project.id, planned.presets[0]!.id, imgSelected, 'generated', 'selected.png', true);
  const refAsset = await src.studio.saveAsset(project.id, null, imgRef, 'reference', 'ref.png', false);
  await src.apiJson(`/api/projects/${project.id}`, 'PATCH', {
    references: [{ assetId: refAsset.id, enabled: true, strength: 1.5, fidelity: 0.8, mode: 'character&style', preferSameOutfit: false }],
  });
  await src.apiJson(`/api/projects/${project.id}/snapshots`, 'POST', { label: '수동 체크포인트' }, 201);

  // Destination has an existing account that should remain when backup omits secrets
  const dstAcc = await dst.apiJson<{ id: string }>('/api/accounts', 'POST', { name: 'DestAcct', token: 'pst-dest-keep-me-99999999' }, 201);

  // Export default (includeSecrets: false, includeHistoryAssets: true)
  const expRes = await fetch(`${src.base}/api/backup/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': src.csrfToken },
    body: JSON.stringify({ includeSecrets: false, includeHistoryAssets: true, theme: 'dark' }),
  });
  assert.equal(expRes.status, 200);
  const zipBuf = Buffer.from(await expRes.arrayBuffer());
  const zip = new AdmZip(zipBuf);
  const manifestText = zip.readAsText('studio-backup.json');
  assert.ok(!manifestText.includes(naiToken), 'Default backup must not include NovelAI token');
  assert.ok(!manifestText.includes(llmApiKey), 'Default backup must not include LLM API key');
  const manifest = JSON.parse(manifestText) as { includesSecrets: boolean; assets: unknown[]; accounts?: unknown[]; llmProfiles: Array<{ apiKey?: string }> };
  assert.equal(manifest.includesSecrets, false);
  assert.equal(manifest.accounts, undefined);
  assert.equal(manifest.llmProfiles[0]!.apiKey, undefined);
  assert.equal(manifest.assets.length, 3);

  // Restore into dst with replace mode
  const restoreRes = await fetch(`${dst.base}/api/backup/restore`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/zip',
      'x-studio-csrf': dst.csrfToken,
      'x-restore-mode': 'replace',
    },
    body: new Uint8Array(zipBuf),
  });
  const restoreBody = await restoreRes.json() as { ok: boolean; theme: string; counts: Record<string, number> };
  assert.equal(restoreRes.status, 200, JSON.stringify(restoreBody));
  assert.equal(restoreBody.ok, true);
  assert.equal(restoreBody.theme, 'dark');
  assert.equal(restoreBody.counts.projects, 1);
  assert.equal(restoreBody.counts.assets, 3);

  assert.equal(dst.store.settings.stylePrompt, 'source-artist-style');
  assert.equal(dst.store.settings.agentSystemPrompt, 'Always reply crisply in Korean.');
  assert.equal(dst.store.settings.allowMcpAgentCall, true);
  assert.equal(dst.store.get<StylePreset>('styles', style.id)?.name, 'My Style 1');
  assert.equal(dst.store.get<{ content: string }>('modules', customMod.id)?.content, 'Use expressive angles.');
  assert.match(dst.store.get<{ content: string }>('modules', 'builtin-design-workflow')!.content, /# Custom note/);
  assert.equal(dst.store.getRisuPreset(risuList[0]!.id)?.variables.test_var, 'custom-val');
  assert.equal(dst.store.getLlmProfile(llmProfile.id)?.keyHint, '(키 없음)');
  assert.equal(dst.store.accounts().length, 1);
  assert.equal(dst.store.token(dstAcc.id), 'pst-dest-keep-me-99999999');

  const restoredProj = dst.studio.project(project.id);
  assert.equal(restoredProj.folderId, folder.id);
  assert.equal(restoredProj.stylePresetId, style.id);
  assert.ok(restoredProj.design?.concept);
  assert.ok(restoredProj.characterNaturalLanguage);
  assert.equal(restoredProj.presets[0]!.framing, 'cowboy shot');
  assert.equal(restoredProj.presets[0]!.background, 'pastel blue background');
  assert.equal(restoredProj.presets[0]!.seed, 777123);
  assert.equal(restoredProj.presets[0]!.detachCharacterDesign, true);
  assert.equal(restoredProj.presets[0]!.resultAssetId, selAsset.id);
  assert.equal(restoredProj.references[0]!.assetId, refAsset.id);
  assert.equal(restoredProj.references[0]!.preferSameOutfit, false);

  assert.deepEqual(await readFile(dst.studio.assetPath(selAsset.id)), imgSelected);
  assert.deepEqual(await readFile(dst.studio.assetPath(histAsset.id)), imgHistory);
  assert.deepEqual(await readFile(dst.studio.assetPath(refAsset.id)), imgRef);
  assert.ok(dst.studio.listProjectSnapshots(project.id).some(s => s.label === '수동 체크포인트'));
  assert.equal(dst.store.paused, true);
  void account;
});

test('cross-vault backup with includeSecrets=true migrates NovelAI tokens and LLM API keys across different encryption keys', async t => {
  const src = await makeStudioServer(t, 33);
  const dst = await makeStudioServer(t, 77);

  const naiToken = 'pst-cross-os-migrate-token-xyz';
  const llmKey = 'sk-ant-cross-os-secret-key-123';
  const acc = await src.apiJson<{ id: string }>('/api/accounts', 'POST', { name: 'MigrateAcct', token: naiToken }, 201);
  const prof = await src.apiJson<{ id: string }>('/api/llm/profiles', 'POST', {
    name: 'Claude',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-4-20250514',
    apiKey: llmKey,
    isDefault: true,
  }, 201);

  const expRes = await fetch(`${src.base}/api/backup/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': src.csrfToken },
    body: JSON.stringify({ includeSecrets: true }),
  });
  assert.equal(expRes.status, 200);
  const zipBuf = Buffer.from(await expRes.arrayBuffer());

  const res = await fetch(`${dst.base}/api/backup/restore`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/zip',
      'x-studio-csrf': dst.csrfToken,
      'x-restore-mode': 'replace',
      'x-restore-secrets': '1',
    },
    body: new Uint8Array(zipBuf),
  });
  assert.equal(res.status, 200, await res.text());
  assert.equal(dst.store.token(acc.id), naiToken);
  assert.equal(dst.store.llmApiKey(prof.id), llmKey);
  assert.equal(dst.store.meta('activeAccountId'), acc.id);
});

test('merge mode preserves unrelated projects, merges same-name folders, checkpoints collisions, and respects applySettings=false', async t => {
  const src = await makeStudioServer(t, 41);
  const dst = await makeStudioServer(t, 42);

  await src.apiJson('/api/settings', 'POST', { stylePrompt: 'backup-style' });
  const srcFolder = await src.apiJson<ProjectFolder>('/api/folders', 'POST', { name: 'SharedFolder' }, 201);
  const srcProj = await src.apiJson<Project>('/api/projects', 'POST', { name: 'Hero', folderId: srcFolder.id, sheet: 'new sheet' }, 201);

  await dst.apiJson('/api/settings', 'POST', { stylePrompt: 'keep-my-style' });
  const dstFolder = await dst.apiJson<ProjectFolder>('/api/folders', 'POST', { name: 'sharedfolder' }, 201);
  const keepProj = await dst.apiJson<Project>('/api/projects', 'POST', { name: 'LocalOnly', folderId: dstFolder.id }, 201);
  // Colliding project ID in dst
  dst.store.put<Project>('projects', { ...srcProj, name: 'Hero (Old Local)', sheet: 'old sheet', folderId: dstFolder.id });

  const zipBuf = Buffer.from(await (await fetch(`${src.base}/api/backup/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': src.csrfToken },
    body: JSON.stringify({}),
  })).arrayBuffer());

  const res = await fetch(`${dst.base}/api/backup/restore`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/zip',
      'x-studio-csrf': dst.csrfToken,
      'x-restore-mode': 'merge',
      'x-restore-settings': '0',
    },
    body: new Uint8Array(zipBuf),
  });
  assert.equal(res.status, 200, await res.text());

  assert.equal(dst.store.settings.stylePrompt, 'keep-my-style');
  assert.equal(dst.store.list<ProjectFolder>('folders').length, 1);
  assert.equal(dst.studio.project(keepProj.id).name, 'LocalOnly');
  const merged = dst.studio.project(srcProj.id);
  assert.equal(merged.sheet, 'new sheet');
  assert.equal(merged.folderId, dstFolder.id);
  const snaps = dst.studio.listProjectSnapshots(srcProj.id);
  assert.ok(snaps.some(s => s.source === 'checkpoint' && s.project.sheet === 'old sheet'));
});

test('merge restore resumes a previously running queue while replace restore keeps it paused', async t => {
  const src = await makeStudioServer(t, 91);
  const dst = await makeStudioServer(t, 92);
  await src.apiJson('/api/projects', 'POST', { name: 'MergeQueueState' }, 201);
  await dst.apiJson('/api/projects', 'POST', { name: 'LocalQueueState' }, 201);
  const zipBuf = Buffer.from(await (await fetch(`${src.base}/api/backup/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': src.csrfToken },
    body: JSON.stringify({}),
  })).arrayBuffer());

  dst.studio.resume();
  assert.equal(dst.store.paused, false);
  const mergeRes = await fetch(`${dst.base}/api/backup/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip', 'x-studio-csrf': dst.csrfToken, 'x-restore-mode': 'merge', 'x-restore-settings': '0' },
    body: new Uint8Array(zipBuf),
  });
  assert.equal(mergeRes.status, 200, await mergeRes.clone().text());
  assert.equal(dst.store.paused, false, 'merge restore must not leave a previously running queue paused');

  dst.studio.resume();
  const replaceRes = await fetch(`${dst.base}/api/backup/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip', 'x-studio-csrf': dst.csrfToken, 'x-restore-mode': 'replace' },
    body: new Uint8Array(zipBuf),
  });
  assert.equal(replaceRes.status, 200, await replaceRes.clone().text());
  assert.equal(dst.store.paused, true, 'replace restore keeps the queue paused');
});

test('includeHistoryAssets=false excludes unselected history images and snapshots while keeping active and reference assets', async t => {
  const src = await makeStudioServer(t, 51);
  const p = await src.apiJson<Project>('/api/projects', 'POST', { name: 'TrimHistory' }, 201);
  const pngA = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#f00' } }).png().toBuffer();
  const pngB = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#0f0' } }).png().toBuffer();
  const pngR = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#00f' } }).png().toBuffer();
  await src.studio.saveAsset(p.id, p.presets[0]!.id, pngA, 'generated', 'old.png', false);
  const cur = await src.studio.saveAsset(p.id, p.presets[0]!.id, pngB, 'generated', 'cur.png', true);
  const ref = await src.studio.saveAsset(p.id, null, pngR, 'reference', 'ref.png', false);
  await src.apiJson(`/api/projects/${p.id}`, 'PATCH', {
    references: [{ assetId: ref.id, enabled: true, strength: 1, fidelity: 1, mode: 'character' }],
  });

  const zipBuf = Buffer.from(await (await fetch(`${src.base}/api/backup/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': src.csrfToken },
    body: JSON.stringify({ includeHistoryAssets: false }),
  })).arrayBuffer());

  const manifest = JSON.parse(new AdmZip(zipBuf).readAsText('studio-backup.json')) as { assets: Asset[]; snapshots: unknown[] };
  assert.deepEqual(manifest.assets.map(a => a.id).sort(), [cur.id, ref.id].sort());
  assert.equal(manifest.snapshots.length, 0);
});

test('failed restore in replace mode is atomic and backup routes enforce CSRF and stay excluded from MCP', async t => {
  const src = await makeStudioServer(t, 61);
  const dst = await makeStudioServer(t, 62);

  const p = await src.apiJson<Project>('/api/projects', 'POST', { name: 'AssetProj' }, 201);
  const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#abc' } }).png().toBuffer();
  const asset = await src.studio.saveAsset(p.id, p.presets[0]!.id, png, 'imported', 'ok.png', true);

  await dst.apiJson('/api/settings', 'POST', { stylePrompt: 'must-survive' });
  const keepProj = await dst.apiJson<Project>('/api/projects', 'POST', { name: 'Survive' }, 201);
  const keepAsset = await dst.studio.saveAsset(keepProj.id, keepProj.presets[0]!.id, png, 'imported', 'keep.png', true);

  // Security: CSRF required, Content-Type enforced, & MCP/automation blocked
  assert.equal((await fetch(`${dst.base}/api/backup/export`, { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await fetch(`${dst.base}/api/backup/restore`, { method: 'POST', body: new Uint8Array(Buffer.from('123')) })).status, 403);
  assert.equal((await fetch(`${dst.base}/api/backup/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': dst.csrfToken },
    body: '{}',
  })).status, 415);
  assert.equal((await fetch(`${dst.base}/automation/backup_export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${automationToken}` },
    body: '{}',
  })).status, 403);

  // Tamper backup ZIP to replace the image with invalid bytes
  const rawZip = Buffer.from(await (await fetch(`${src.base}/api/backup/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': src.csrfToken },
    body: JSON.stringify({}),
  })).arrayBuffer());
  const badZip = new AdmZip(rawZip);
  badZip.updateFile(`assets/${asset.id}.png`, Buffer.from('not-a-valid-png-image'));
  const badBuf = badZip.toBuffer();

  const failRes = await fetch(`${dst.base}/api/backup/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip', 'x-studio-csrf': dst.csrfToken, 'x-restore-mode': 'replace' },
    body: new Uint8Array(badBuf),
  });
  assert.equal(failRes.status, 400);

  // Duplicate asset.id and duplicate archivePath must be rejected before staging/mutation
  const baseManifest = JSON.parse(new AdmZip(rawZip).readAsText('studio-backup.json')) as { assets: Array<Record<string, unknown>> };
  const dupIdZip = new AdmZip(rawZip);
  dupIdZip.updateFile('studio-backup.json', Buffer.from(JSON.stringify({
    ...baseManifest,
    assets: [baseManifest.assets[0], baseManifest.assets[0]],
  })));
  const dupIdRes = await fetch(`${dst.base}/api/backup/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip', 'x-studio-csrf': dst.csrfToken, 'x-restore-mode': 'replace' },
    body: new Uint8Array(dupIdZip.toBuffer()),
  });
  assert.equal(dupIdRes.status, 400);

  const dupPathZip = new AdmZip(rawZip);
  dupPathZip.updateFile('studio-backup.json', Buffer.from(JSON.stringify({
    ...baseManifest,
    assets: [
      baseManifest.assets[0],
      { ...baseManifest.assets[0], id: '11111111-1111-4111-8111-111111111111' },
    ],
  })));
  const dupPathRes = await fetch(`${dst.base}/api/backup/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip', 'x-studio-csrf': dst.csrfToken, 'x-restore-mode': 'replace' },
    body: new Uint8Array(dupPathZip.toBuffer()),
  });
  assert.equal(dupPathRes.status, 400);

  // Existing destination state and disk assets must remain 100% intact
  assert.equal(dst.store.settings.stylePrompt, 'must-survive');
  assert.equal(dst.studio.project(keepProj.id).name, 'Survive');
  assert.deepEqual(await readFile(dst.studio.assetPath(keepAsset.id)), png);
  const dataEntries = await readdir(dst.store.dataDir);
  assert.ok(!dataEntries.some(name => name.startsWith('restore-stage-')), 'Temp staging directory must be cleaned up');
});

test('folder full-backup ZIP exports and restores via /api/import with design, presets, selected images, references, and style', async t => {
  const src = await makeStudioServer(t, 71);
  const dst = await makeStudioServer(t, 72);

  const style = await src.apiJson<StylePreset>('/api/styles', 'POST', {
    name: 'FolderStyle',
    stylePrompt: 'painterly, warm',
    qualityPrompt: 'high quality',
    suffixPrompt: '',
    negativePrompt: 'blurry',
    generation: { model: 'v5-full', width: 1024, height: 1024 },
  });
  const folder = await src.apiJson<ProjectFolder>('/api/folders', 'POST', { name: 'BundleTest' }, 201);
  await src.apiJson(`/api/folders/${folder.id}/style`, 'POST', { stylePresetId: style.id, overwriteExisting: true });

  const proj = await src.apiJson<Project>('/api/projects', 'POST', {
    name: '번들 캐릭터',
    exportName: 'bundle_char',
    folderId: folder.id,
    sheet: '금발과 붉은 스카프.',
  }, 201);
  const plan = mechanicalPlan(src.studio.project(proj.id), src.studio.resolveProjectSettings(src.studio.project(proj.id)));
  const planned = await fetch(`${src.base}/automation/apply_character_plan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${automationToken}` },
    body: JSON.stringify(plan),
  }).then(async r => await r.json() as Project);

  await src.apiJson(`/api/projects/${proj.id}/presets/${planned.presets[0]!.id}`, 'PATCH', {
    framing: 'full body',
    background: 'starry sky',
    seed: 9988,
    detachCharacterDesign: true,
  });

  const selPng = await sharp({ create: { width: 10, height: 10, channels: 4, background: '#f59' } }).png().toBuffer();
  const refPng = await sharp({ create: { width: 10, height: 10, channels: 4, background: '#3af' } }).png().toBuffer();
  await src.studio.saveAsset(proj.id, planned.presets[0]!.id, selPng, 'generated', 'neutral.png', true);
  const refAsset = await src.studio.saveAsset(proj.id, null, refPng, 'reference', 'ref.png', false);
  await src.apiJson(`/api/projects/${proj.id}`, 'PATCH', {
    references: [{ assetId: refAsset.id, enabled: true, strength: 2.0, fidelity: 0.7, mode: 'outfit' }],
  });

  const bundleRes = await fetch(`${src.base}/api/folders/${folder.id}/export-bundle`);
  assert.equal(bundleRes.status, 200);
  const bundleBuf = Buffer.from(await bundleRes.arrayBuffer());

  const form = new FormData();
  form.append('files', new Blob([new Uint8Array(bundleBuf)], { type: 'application/zip' }), 'BundleTest-full-backup.zip');
  const impRes = await fetch(`${dst.base}/api/import`, {
    method: 'POST',
    headers: { 'x-studio-csrf': dst.csrfToken },
    body: form,
  });
  assert.equal(impRes.status, 200);
  const imported = await impRes.json() as { projects: Project[]; styles: StylePreset[]; warnings: string[] };
  assert.equal(imported.projects.length, 1, imported.warnings.join('\n'));
  assert.equal(imported.styles.length, 1);
  assert.equal(imported.styles[0]!.name, 'FolderStyle');

  const restored = imported.projects[0]!;
  assert.equal(restored.name, '번들 캐릭터');
  assert.ok(restored.design?.concept);
  assert.ok(restored.characterNaturalLanguage);
  assert.equal(restored.presets[0]!.framing, 'full body');
  assert.equal(restored.presets[0]!.background, 'starry sky');
  assert.equal(restored.presets[0]!.seed, 9988);
  assert.equal(restored.presets[0]!.detachCharacterDesign, true);
  assert.ok(restored.presets[0]!.resultAssetId, 'Folder bundle import must select preset image');
  assert.deepEqual(await readFile(dst.studio.assetPath(restored.presets[0]!.resultAssetId!)), selPng);
  assert.equal(restored.references.length, 1);
  assert.equal(restored.references[0]!.mode, 'outfit');
  assert.equal(restored.references[0]!.strength, 2.0);
  assert.deepEqual(await readFile(dst.studio.assetPath(restored.references[0]!.assetId)), refPng);
});

test('folder bundle import preserves an intentionally empty preset list instead of seeding default emotions', async t => {
  const src = await makeStudioServer(t, 73);
  const dst = await makeStudioServer(t, 74);
  const folder = await src.apiJson<ProjectFolder>('/api/folders', 'POST', { name: 'EmptyPresetBundle' }, 201);
  const proj = await src.apiJson<Project>('/api/projects', 'POST', { name: '프리셋 없음', folderId: folder.id }, 201);
  await src.apiJson(`/api/projects/${proj.id}/presets/delete`, 'POST', { all: true });
  assert.equal(src.studio.project(proj.id).presets.length, 0);

  const bundleRes = await fetch(`${src.base}/api/folders/${folder.id}/export-bundle`);
  assert.equal(bundleRes.status, 200);
  const bundleBuf = Buffer.from(await bundleRes.arrayBuffer());
  const form = new FormData();
  form.append('files', new Blob([new Uint8Array(bundleBuf)], { type: 'application/zip' }), 'EmptyPresetBundle-full-backup.zip');
  const impRes = await fetch(`${dst.base}/api/import`, {
    method: 'POST',
    headers: { 'x-studio-csrf': dst.csrfToken },
    body: form,
  });
  assert.equal(impRes.status, 200);
  const imported = await impRes.json() as { projects: Project[]; warnings: string[] };
  assert.equal(imported.projects.length, 1, imported.warnings.join('\n'));
  assert.equal(imported.projects[0]!.presets.length, 0, 'explicit empty presets must stay empty');
});

test('restore hardening: secret stripping, llmAgent reset, builtin spoofing, blocks validation, duplicate snapshots, theme gating, and concurrency lock', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-backup-harden-'));
  const store = new Store(dir, Buffer.alloc(32, 33));
  const studio = new Studio(store, { startWorker: false });
  const llmAgent = new LlmAgentManager({ retryDelaysMs: [5] });
  const server = createApp(studio, { automationToken, llmAgent }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => { server.close(err => err ? reject(err) : resolve()); server.closeAllConnections(); });
    await studio.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const { csrfToken } = await (await fetch(`${base}/api/session`)).json() as { csrfToken: string };
  const restoreZip = async (buf: Buffer, headers: Record<string, string> = {}) => fetch(`${base}/api/backup/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip', 'x-studio-csrf': csrfToken, ...headers },
    body: new Uint8Array(buf),
  });
  const makeZip = (manifest: Record<string, unknown>) => {
    const z = new AdmZip();
    z.addFile('studio-backup.json', Buffer.from(JSON.stringify(manifest), 'utf8'));
    return z.toBuffer();
  };

  const ts = new Date().toISOString();
  const existingProfile = store.restoreLlmProfile({
    id: 'shared-prof',
    name: 'LocalOpenAI',
    provider: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4.1',
    keyHint: '(키 없음)',
    maxTurns: 4,
    isDefault: true,
    createdAt: ts,
    updatedAt: ts,
    apiKey: 'sk-local-keep-9999',
  });
  assert.equal(store.llmApiKey(existingProfile.id), 'sk-local-keep-9999');

  const proj = studio.createProject({ name: 'DupSnap', sheet: 'test' });
  const snap = {
    id: 'dup-snap-1',
    projectId: proj.id,
    folderId: null,
    batchId: null,
    source: 'checkpoint',
    label: '중복 테스트',
    createdAt: ts,
    project: { ...proj, presets: proj.presets, references: [] },
  };

  // Start a slow in-memory LLM run so replace must abort and purge it without resurrection
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (u.startsWith(base)) return origFetch(input, init);
    return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  const liveRun = llmAgent.startRun(studio, { profileId: existingProfile.id, mode: 'chat', instruction: 'wait forever' });
  assert.equal(llmAgent.listRuns(studio).length, 1);

  // 1. Replace with x-restore-secrets: 0 must NOT overwrite local API key,
  //    must tolerate duplicate snapshot IDs, strip spoofed builtin:true, and clear llmAgent runs
  const replaceZip = makeZip({
    format: 'nyoru-studio-backup',
    version: 1,
    createdAt: ts,
    includesSecrets: true,
    theme: 'warm',
    settings: DEFAULT_SETTINGS,
    styles: [],
    modules: [{ id: 'fake-mod', name: 'Spoof', description: '', content: 'x', enabled: true, builtin: true, createdAt: ts, updatedAt: ts }],
    risuPresets: [{ id: 'fake-risu', name: 'SpoofRisu', builtin: true, enabled: true, controls: [], variables: {}, blocks: [{ type: 'plain', role: 'system', text: 'ok' }], createdAt: ts, updatedAt: ts }],
    llmProfiles: [{
      id: 'shared-prof',
      name: 'LocalOpenAI',
      provider: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4.1',
      keyHint: '••••1111',
      maxTurns: 4,
      isDefault: true,
      createdAt: ts,
      updatedAt: ts,
      apiKey: 'sk-backup-must-ignore-1111',
    }],
    folders: [],
    projects: [proj],
    assets: [],
    snapshots: [snap, snap],
  });
  const repRes = await restoreZip(replaceZip, { 'x-restore-mode': 'replace', 'x-restore-secrets': '0' });
  assert.equal(repRes.status, 200, await repRes.clone().text());
  const repBody = await repRes.json() as { appliedSecrets: boolean; theme: string | null };
  assert.equal(repBody.appliedSecrets, false);
  assert.equal(repBody.theme, 'warm');
  assert.equal(store.llmApiKey('shared-prof'), 'sk-local-keep-9999');
  assert.equal(store.get<{ builtin?: boolean }>('modules', 'fake-mod')?.builtin, false);
  assert.equal(store.getRisuPreset('fake-risu')?.builtin, false);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(llmAgent.listRuns(studio).length, 0);
  assert.equal(store.getLlmRun(liveRun.id), undefined);

  // 2. Merge with applySettings:false and includesSecrets:false carrying smuggled apiKey must drop apiKey and return theme:null
  const mergeZip = makeZip({
    format: 'nyoru-studio-backup',
    version: 1,
    createdAt: ts,
    includesSecrets: false,
    theme: 'dark',
    settings: DEFAULT_SETTINGS,
    styles: [],
    modules: [],
    risuPresets: [],
    llmProfiles: [{
      id: 'smuggled-prof',
      name: 'Smuggled',
      provider: 'openai-compatible',
      baseUrl: 'https://api.smuggled.example/v1',
      model: 'gpt-test',
      keyHint: '••••0000',
      maxTurns: 4,
      isDefault: false,
      createdAt: ts,
      updatedAt: ts,
      apiKey: 'sk-smuggled-must-not-store',
    }],
    folders: [],
    projects: [],
    assets: [],
    snapshots: [],
  });
  const mergeRes = await restoreZip(mergeZip, { 'x-restore-mode': 'merge', 'x-restore-settings': '0', 'x-restore-secrets': '1' });
  assert.equal(mergeRes.status, 200, await mergeRes.clone().text());
  const mergeBody = await mergeRes.json() as { theme: string | null; appliedSecrets: boolean };
  assert.equal(mergeBody.appliedSecrets, false);
  assert.equal(mergeBody.theme, null);
  assert.equal(store.llmApiKey('smuggled-prof'), '');

  // 2b. Malformed preset shapes (invalid emotion key or non-64-multiple dimensions) are rejected.
  const invalidPresetBase = {
    format: 'nyoru-studio-backup', version: 1, createdAt: ts, includesSecrets: false,
    settings: DEFAULT_SETTINGS, styles: [], modules: [], risuPresets: [], llmProfiles: [], folders: [], assets: [], snapshots: [],
  };
  const badKeyZip = makeZip({ ...invalidPresetBase, projects: [{ ...proj, presets: [{ ...proj.presets[0]!, key: 'Bad:Key' }] }] });
  assert.equal((await restoreZip(badKeyZip)).status, 400);
  const badWidthZip = makeZip({ ...invalidPresetBase, projects: [{ ...proj, presets: [{ ...proj.presets[0]!, width: 100 }] }] });
  assert.equal((await restoreZip(badWidthZip)).status, 400);

  // 3. Non-string risu block text is rejected by schema
  const badBlocksZip = makeZip({
    format: 'nyoru-studio-backup',
    version: 1,
    createdAt: ts,
    includesSecrets: false,
    settings: DEFAULT_SETTINGS,
    styles: [],
    modules: [],
    risuPresets: [{ id: 'bad-risu', name: 'Bad', enabled: false, controls: [], variables: {}, blocks: [{ type: 'plain', role: 'system', text: 123 }], createdAt: ts, updatedAt: ts }],
    llmProfiles: [],
    folders: [],
    projects: [],
    assets: [],
    snapshots: [],
  });
  assert.equal((await restoreZip(badBlocksZip)).status, 400);

  // 4. Concurrent restore returns 409 Conflict
  const slowStream = new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new Uint8Array(mergeZip);
      const mid = Math.floor(bytes.length / 2);
      controller.enqueue(bytes.slice(0, mid));
      setTimeout(() => {
        controller.enqueue(bytes.slice(mid));
        controller.close();
      }, 120);
    },
  });
  const req1 = origFetch(`${base}/api/backup/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip', 'x-studio-csrf': csrfToken, 'x-restore-mode': 'merge', 'x-restore-settings': '0' },
    body: slowStream,
    duplex: 'half',
  } as RequestInit);
  await new Promise(resolve => setTimeout(resolve, 25));
  const req2 = await restoreZip(mergeZip, { 'x-restore-mode': 'merge', 'x-restore-settings': '0' });
  assert.equal(req2.status, 409);
  assert.equal((await req1).status, 200);
});

test('importing a nyoru-studio-backup ZIP via /api/import skips raw archive persistence and blocks asset amplification', async t => {
  const dst = await makeStudioServer(t, 44);
  const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#22cc88' } }).png().toBuffer();
  const foreignPng = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#cc2288' } }).png().toBuffer();
  const assetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const foreignAssetId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const ts = new Date().toISOString();

  const z = new AdmZip();
  z.addFile(`assets/${assetId}.png`, png);
  z.addFile(`assets/${foreignAssetId}.png`, foreignPng);
  z.addFile('studio-backup.json', Buffer.from(JSON.stringify({
    format: 'nyoru-studio-backup',
    version: 1,
    createdAt: ts,
    includesSecrets: true,
    settings: DEFAULT_SETTINGS,
    accounts: [{ id: 'acc-1', name: 'Secret', enabled: true, priority: 0, token: 'pst-plaintext-secret-token-9999' }],
    styles: [],
    modules: [],
    risuPresets: [],
    llmProfiles: [],
    folders: [],
    projects: [{
      id: 'proj-a',
      name: 'OwnedChar',
      exportName: 'owned',
      sheet: 'test',
      characterTags: '',
      negativeTags: '',
      presets: [
        { id: 'p1', key: 'neutral', label: '평온', prompt: 'smile', negativePrompt: '', enabled: true, resultAssetId: assetId, revision: 1, suppressed: false },
        { id: 'p2', key: 'happy', label: '기쁨', prompt: 'grin', negativePrompt: '', enabled: true, resultAssetId: assetId, revision: 1, suppressed: false },
        { id: 'p3', key: 'sad', label: '슬픔', prompt: 'frown', negativePrompt: '', enabled: true, resultAssetId: foreignAssetId, revision: 1, suppressed: false },
      ],
      references: [],
      revision: 1,
      createdAt: ts,
      updatedAt: ts,
    }],
    assets: [
      { id: assetId, projectId: 'proj-a', presetId: 'p1', filename: 'a.png', mime: 'image/png', width: 8, height: 8, size: png.length, createdAt: ts, kind: 'generated', url: `/assets-store/${assetId}.png`, archivePath: `assets/${assetId}.png` },
      { id: foreignAssetId, projectId: 'proj-b', presetId: 'px', filename: 'foreign.png', mime: 'image/png', width: 8, height: 8, size: foreignPng.length, createdAt: ts, kind: 'generated', url: `/assets-store/${foreignAssetId}.png`, archivePath: `assets/${foreignAssetId}.png` },
    ],
    snapshots: [],
  }), 'utf8'));

  const form = new FormData();
  form.append('files', new Blob([new Uint8Array(z.toBuffer())], { type: 'application/zip' }), 'secret-backup.zip');
  const res = await fetch(`${dst.base}/api/import`, {
    method: 'POST',
    headers: { 'x-studio-csrf': dst.csrfToken },
    body: form,
  });
  assert.equal(res.status, 200);
  const body = await res.json() as { projects: Project[] };
  assert.equal(body.projects.length, 1);
  // Raw backup ZIP containing plaintext secret must NOT be saved in data/imports/
  const importsFiles = await readdir(dst.store.importsDir);
  assert.equal(importsFiles.length, 0, `expected no persisted raw archive, got: ${importsFiles.join(', ')}`);
  // Only the single owned image should be imported (duplicate preset ref & cross-project asset blocked)
  assert.equal(dst.store.list<Asset>('assets').length, 1);

  // Empty projectId / missing id must not match, and exceeding totalEmittedBytes must reject instead of falling through
  const bigBuf = randomBytes(6 * 1024 * 1024);
  const ampId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const ampZip = new AdmZip();
  ampZip.addFile(`assets/${ampId}.png`, bigBuf);
  const repeatedProjects = Array.from({ length: 90 }, (_, i) => ({
    id: 'proj-amp',
    name: `Amp-${i}`,
    exportName: `amp_${i}`,
    sheet: 'test',
    characterTags: '',
    negativeTags: '',
    presets: [{ id: 'p1', key: 'neutral', label: '평온', prompt: 'smile', negativePrompt: '', enabled: true, resultAssetId: ampId, revision: 1, suppressed: false }],
    references: [],
    revision: 1,
    createdAt: ts,
    updatedAt: ts,
  }));
  // Also include a project omitting id matching an asset omitting projectId
  const orphanId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  ampZip.addFile(`assets/${orphanId}.png`, png);
  ampZip.addFile('studio-backup.json', Buffer.from(JSON.stringify({
    format: 'nyoru-studio-backup',
    version: 1,
    createdAt: ts,
    includesSecrets: false,
    settings: DEFAULT_SETTINGS,
    styles: [],
    modules: [],
    risuPresets: [],
    llmProfiles: [],
    folders: [],
    projects: [
      { name: 'NoId', exportName: 'noid', sheet: 'test', presets: [{ id: 'p0', key: 'neutral', label: '평온', prompt: 'smile', resultAssetId: orphanId }], references: [] },
      ...repeatedProjects,
    ],
    assets: [
      { id: orphanId, filename: 'orphan.png', mime: 'image/png', width: 8, height: 8, size: png.length, createdAt: ts, kind: 'generated', url: `/assets-store/${orphanId}.png`, archivePath: `assets/${orphanId}.png` },
      { id: ampId, projectId: 'proj-amp', presetId: 'p1', filename: 'big.png', mime: 'image/png', width: 8, height: 8, size: bigBuf.length, createdAt: ts, kind: 'generated', url: `/assets-store/${ampId}.png`, archivePath: `assets/${ampId}.png` },
    ],
    snapshots: [],
  }), 'utf8'));

  const ampForm = new FormData();
  ampForm.append('files', new Blob([new Uint8Array(ampZip.toBuffer())], { type: 'application/zip' }), 'amp-backup.zip');
  const ampRes = await fetch(`${dst.base}/api/import`, {
    method: 'POST',
    headers: { 'x-studio-csrf': dst.csrfToken },
    body: ampForm,
  });
  assert.equal(ampRes.status, 200);
  const ampBody = await ampRes.json() as { projects: Project[]; styles: StylePreset[]; warnings: string[] };
  assert.equal(ampBody.projects.length, 0);
  assert.equal(ampBody.styles.length, 0);
  assert.ok(ampBody.warnings.some(w => w.includes('허용 한도')), `expected limit warning, got: ${ampBody.warnings.join(' | ')}`);
  assert.equal(dst.store.list<Asset>('assets').length, 1);
  assert.equal((await readdir(dst.store.importsDir)).length, 0);
});

test('POST /api/backup/restore accepts small single-packet buffered ZIP and rejects empty or aborted bodies cleanly', async t => {
  const dst = await makeStudioServer(t, 88);
  const port = Number(new URL(dst.base).port);
  const ts = new Date().toISOString();
  const z = new AdmZip();
  z.addFile('studio-backup.json', Buffer.from(JSON.stringify({
    format: 'nyoru-studio-backup',
    version: 1,
    createdAt: ts,
    includesSecrets: false,
    settings: DEFAULT_SETTINGS,
    styles: [],
    modules: [],
    risuPresets: [],
    llmProfiles: [],
    folders: [],
    projects: [],
    assets: [],
    snapshots: [],
  }), 'utf8'));
  const zipBuf = z.toBuffer();

  const sendRaw = async (body: Buffer, contentLength = body.length, destroyEarly = false): Promise<string> => {
    const sock = net.createConnection(port, '127.0.0.1');
    await once(sock, 'connect');
    const head = Buffer.from(
      `POST /api/backup/restore HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${port}\r\n` +
      `Content-Type: application/zip\r\n` +
      `Content-Length: ${contentLength}\r\n` +
      `x-studio-csrf: ${dst.csrfToken}\r\n` +
      `x-restore-mode: merge\r\n` +
      `x-restore-settings: 0\r\n` +
      `Connection: close\r\n\r\n`,
      'ascii',
    );
    const packet = Buffer.concat([head, body]);
    sock.write(packet);
    if (destroyEarly) {
      await new Promise(resolve => setTimeout(resolve, 25));
      sock.destroy();
      return '';
    }
    const chunks: Buffer[] = [];
    for await (const chunk of sock) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  };

  const waitForEmptyImports = async (label: string) => {
    let remaining: string[] = [];
    for (let i = 0; i < 40; i++) {
      remaining = await readdir(dst.store.importsDir);
      if (remaining.length === 0) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(remaining.length, 0, `${label} leaked temp files: ${remaining.join(', ')}`);
  };

  // 1. Valid small ZIP sent in a single TCP packet (where Node may set req.complete=true before reading) must succeed.
  // Run multiple attempts to cover single-packet buffering timing across platforms.
  for (let i = 0; i < 3; i++) {
    const okRes = await sendRaw(zipBuf);
    assert.match(okRes, /^HTTP\/1\.1 200 /, `attempt ${i + 1}: ${okRes}`);
    assert.ok(okRes.includes('"ok":true'), `attempt ${i + 1}: ${okRes}`);
  }
  await waitForEmptyImports('single-packet valid restore');

  // 2. Empty body must fail cleanly with HTTP 400.
  const emptyRes = await sendRaw(Buffer.alloc(0));
  assert.match(emptyRes, /^HTTP\/1\.1 400 /, emptyRes);
  await waitForEmptyImports('empty body restore');

  // 3. Aborted/truncated body must fail without leaving temp files or holding the restore lock.
  await sendRaw(zipBuf.subarray(0, 16), zipBuf.length, true);
  await waitForEmptyImports('aborted upload');

  // Lock must have been released after abort.
  const afterAbortRes = await sendRaw(zipBuf);
  assert.match(afterAbortRes, /^HTTP\/1\.1 200 /, afterAbortRes);
  await waitForEmptyImports('post-abort valid restore');
});

test('cleanupOrphanedRestoreArtifacts sweeps orphan staging dirs/temp zips safely and failed replace preserves paused/jobs/llmRuns', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-backup-orphan-'));
  const store = new Store(dir, Buffer.alloc(32, 55));
  const studio = new Studio(store, { startWorker: false });
  const llmAgent = new LlmAgentManager({ retryDelaysMs: [5] });
  t.after(async () => {
    await studio.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Orphan cleanup removes matching dirs/files, ignores unrelated items, and skips symlinks
  const orphanStage = path.join(dir, 'restore-stage-stale-123');
  const unrelatedDir = path.join(dir, 'keep-dir');
  const orphanZip = path.join(store.importsDir, 'restore-deadbeef0123.zip');
  const unrelatedFile = path.join(store.importsDir, 'keep.zip');
  await mkdir(orphanStage, { recursive: true });
  await mkdir(unrelatedDir, { recursive: true });
  await writeFile(path.join(orphanStage, 'tmp.png'), 'x');
  await writeFile(orphanZip, 'zip');
  await writeFile(unrelatedFile, 'keep');

  const outsideTarget = await mkdtemp(path.join(os.tmpdir(), 'nai-backup-keep-ext-'));
  t.after(() => rm(outsideTarget, { recursive: true, force: true }));
  const stageLink = path.join(dir, 'restore-stage-symlink');
  let linkCreated = false;
  try {
    await symlink(outsideTarget, stageLink, process.platform === 'win32' ? 'junction' : 'dir');
    linkCreated = true;
  } catch { /* ignore if OS blocks */ }

  const swept = await cleanupOrphanedRestoreArtifacts(dir, store.importsDir);
  assert.equal(swept.removedDirs, 1);
  assert.equal(swept.removedFiles, 1);
  assert.deepEqual((await readdir(store.importsDir)).sort(), ['keep.zip']);
  assert.ok((await readdir(dir)).includes('keep-dir'));
  if (linkCreated) {
    assert.ok((await readdir(outsideTarget)).length === 0);
    assert.ok((await readdir(dir)).includes('restore-stage-symlink'));
  }

  // 2. Failed replace restore must preserve wasPaused=false, active jobs, and llmAgent runs
  const ts = new Date().toISOString();
  const prof = store.addLlmProfile({
    name: 'KeepRun', provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: 'sk-keep',
  });
  store.saveLlmRun({
    id: 'run-keep-1', mode: 'chat', profileId: prof.id, profileName: prof.name, model: prof.model, status: 'completed',
    startedAt: ts, instruction: 'hi', allowQueueGeneration: false, concurrency: 1,
    targetProjectIds: [], completedProjectIds: [], failedProjectIds: [], resumable: false,
    totalProjects: 0, completedProjects: 0, failedProjects: 0,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, steps: [], reply: 'ok',
  });
  const proj = studio.createProject({ name: 'KeepProj', characterTags: '1girl' });
  studio.updatePreset(proj.id, proj.presets[0]!.id, { prompt: 'smile' });
  studio.enqueue({ projectIds: [proj.id], presetIds: [proj.presets[0]!.id] });
  store.paused = false;

  const missingAssetZip = path.join(dir, 'bad-replace.zip');
  const badZ = new AdmZip();
  badZ.addFile('studio-backup.json', Buffer.from(JSON.stringify({
    format: 'nyoru-studio-backup', version: 1, createdAt: ts, includesSecrets: false,
    settings: DEFAULT_SETTINGS, styles: [], modules: [], risuPresets: [], llmProfiles: [],
    folders: [], projects: [], snapshots: [],
    assets: [{
      id: '99999999-9999-4999-8999-999999999999', projectId: proj.id, presetId: null,
      filename: 'missing.png', mime: 'image/png', width: 8, height: 8, size: 10, createdAt: ts,
      kind: 'imported', url: '/assets-store/99999999-9999-4999-8999-999999999999.png',
      archivePath: 'assets/99999999-9999-4999-8999-999999999999.png',
    }],
  }), 'utf8'));
  await writeFile(missingAssetZip, badZ.toBuffer());

  await assert.rejects(() => restoreStudioBackup(studio, missingAssetZip, { mode: 'replace', llmAgent }));
  assert.equal(store.paused, false);
  assert.equal(store.list('jobs').length, 1);
  assert.equal(llmAgent.listRuns(studio).length, 1);
});
